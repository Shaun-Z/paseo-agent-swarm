import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout, clearTimeout } from "node:timers";
import { KernelClientError } from "../kernel-client";
import { isShadowed, type ControlStore, type Enrolment, type NativeScope } from "./control-store";
import type { KernelAccess } from "./kernel";
import { missing, privateRead, privateWrite } from "./private-files";

export type Operation = "direct_send" | "capped_send" | "drain" | "expiry" | "agent_open" | "agent_turn" | "agent_archive" |
  "spawn" | "spawn_approval" | "terminate" | "model_guide" | "apply" | "reset" | "reconnect" | "restore" | "feed" | "status";
export type Stage = "submit" | "enqueue" | "drain" | "handoff" | "expiry" | "outcome";
export type Outcome = "allow" | "deny" | "queued" | "expired" | "uncertain" | "handed_off" | "error";
type Atom = string | number | boolean | undefined;
type Value = Atom | Value[] | { [key: string]: Value };
export type ObservationData = { [key: string]: Value };
type Fact = "session_bound" | "session_epoch" | "turn" | "archive" | "occupancy" | "snapshot" | "definition_drift" | "placement_retired";
type Body = { kind: "stage"; attempt_id: string; operation: Operation; stage: Stage; policy_revision: number; native: { outcome: Outcome; cause?: string }; data: ObservationData } |
  { kind: "fact"; fact: Fact; data: ObservationData };
type Observation = Body & { observation_id: string; observed_at: number; capture: { run_id: string; ordinal: number } };
type Window = NonNullable<Enrolment["window"]>;
type Entry = { enrolment: Enrolment; window: Window; size: number; observation: Observation };
type Drop = { windowId: string; at: number; end: number; count: number; reason: string; id: string };

const local = { count: 1024, bytes: 4 * 1024 * 1024, swarmCount: 128, swarmBytes: 512 * 1024, observation: 8192, maxAge: 300_000 };
const sensitiveKeys = new Set(["body", "summary", "thread_title", "token", "secret", "labels", "prompt"]);

// Copy a small projection so a caller can never reuse a mutable native object after capture.
function projection(value: ObservationData, limit: number) {
  let size = 512;
  const copy = (input: Value, depth: number): Value => {
    if (size > limit || depth > 8) throw new Error();
    if (typeof input === "string") {
      size += input.length * 3 + 2;
      return input;
    }
    if (typeof input === "number" || typeof input === "boolean" || input === undefined) { size += 24; return input; }
    if (Array.isArray(input)) {
      if (input.length > 256) throw new Error();
      return input.map(item => copy(item, depth + 1));
    }
    const entries: [string, Value][] = [];
    for (const [key, item] of Object.entries(input)) {
      if (sensitiveKeys.has(key)) throw new Error();
      if (item === undefined) continue;
      size += key.length * 3 + 5;
      entries.push([key, copy(item, depth + 1)]);
    }
    return Object.fromEntries(entries);
  };
  const data = copy(value, 0) as ObservationData;
  if (size > limit) throw new Error();
  return { data, size };
}

export class ObserverQueue {
  #items: Entry[] = [];
  #queuedBytes = 0;
  #perSwarm = new Map<string, { count: number; bytes: number }>();
  #untrusted = new Map<string, number>();
  #runs = new Map<string, { id: string; windowId: string; ordinal: number }>();
  #drops = new Map<string, Drop>();
  #retryGap?: Drop;
  #counters = new Map<string, Map<string, number>>();
  #admissions = new Map<string, { windowId: string; count: number }>();
  #timer?: NodeJS.Timeout;
  #closed = false;
  #working = false;
  #backoff = 250;
  #health = "idle";
  #lastReceipt?: number;
  #restoration?: Promise<void>;
  #lastCheckpoint = 0;
  #dirty = false;

  constructor(private readonly store: ControlStore, private readonly kernel: KernelAccess,
    private readonly limits = local, private readonly now = Date.now,
    private readonly verifyBaseline?: (item: Enrolment) => Promise<boolean | "pending">) {}

  health() { return { connection: this.#health, lastReceipt: this.#lastReceipt }; }
  counters(key: string) { return Object.fromEntries(this.#counters.get(key) ?? []); }
  active(scope: NativeScope) { return !this.#closed && isShadowed(this.store.enrolled(scope)); }
  instrumented(item: Enrolment, windowId: string) {
    const value = this.#admissions.get(item.key);
    return value?.windowId === windowId ? value.count : undefined;
  }
  distrust(item: Enrolment) { this.#untrusted.set(item.key, item.baselineRevision); }

  async restore() {
    if (this.#closed) return;
    if (this.#restoration) return this.#restoration;
    const snapshot = this.store.snapshot();
    if (snapshot.state !== "ready" || !snapshot.index.enrolments.some(item => isShadowed(item) && !item.retired)) return;
    this.#restoration = this.#readCheckpoint(snapshot.index.enrolments);
    await this.#restoration;
    // A flush before the first eligible restore may have left a dirty checkpoint pending.
    await this.#checkpoint();
  }

  async #readCheckpoint(enrolments: readonly Enrolment[]) {
    try {
      const source = await privateRead(join(this.store.paths.control, "capture-checkpoint.json"), 256 * 1024);
      const prior: unknown = JSON.parse(source);
      if (!prior || typeof prior !== "object" || !("counters" in prior) || !Array.isArray(prior.counters)) throw new Error();
      for (const item of enrolments) {
        const row = prior.counters.find(record => Array.isArray(record) && record[0] === item.key);
        if (!row || !Array.isArray(row[1])) continue;
        const current = this.#counters.get(item.key) ?? new Map<string, number>();
        for (const [reason, count] of row[1].filter((value: unknown) => Array.isArray(value) && value.length === 2).slice(0, 32)) {
          if (typeof reason === "string" && /^[a-z_]{1,60}$/.test(reason) && Number.isSafeInteger(count) && count > 0)
            current.set(reason, (current.get(reason) ?? 0) + count);
        }
        this.#counters.set(item.key, current);
      }
      if (!("clean" in prior) || prior.clean !== true) {
        for (const item of enrolments) if (isShadowed(item) && !item.retired) this.#drop(item, item.window?.id, "restart_unknown_tail", this.now());
      }
    } catch (error) {
      if (!missing(error)) for (const item of enrolments) if (isShadowed(item) && !item.retired) this.#drop(item, item.window?.id, "checkpoint_unavailable", this.now());
    }
  }

  async #checkpoint(clean = false) {
    if (!this.#restoration) return;
    await this.#restoration;
    if (!clean && (this.#closed || !this.#dirty)) return;
    if (!clean && this.now() - this.#lastCheckpoint < 1_000) return;
    this.#lastCheckpoint = this.now();
    this.#dirty = false;
    const counters: [string, [string, number][]][] = [];
    let remaining = 255 * 1024;
    for (const [key, counts] of [...this.#counters].reverse()) {
      const row: [string, [string, number][]] = [key, [...counts]];
      remaining -= Buffer.byteLength(JSON.stringify(row)) + 1;
      if (remaining <= 0) break;
      counters.push(row);
    }
    try { await privateWrite(join(this.store.paths.control, "capture-checkpoint.json"), JSON.stringify({ clean, counters }), true); }
    catch { this.#dirty = true; }
  }

  attempt(scope: NativeScope, operation: Operation) {
    const enrolled = this.store.enrolled(scope);
    if (!enrolled || !isShadowed(enrolled) || this.#closed) return;
    const id = randomUUID();
    return (stage: Stage, outcome: Outcome, data: ObservationData = {}, observedAt = this.now(), cause?: string) => this.#offer(enrolled, {
      kind: "stage", attempt_id: id, operation, stage, policy_revision: enrolled.baselineRevision, native: { outcome, ...(cause === undefined ? {} : { cause }) }, data,
    }, observedAt);
  }

  fact(scope: NativeScope, fact: Fact, data: ObservationData) {
    const enrolled = this.store.enrolled(scope);
    if (enrolled && isShadowed(enrolled)) this.#offer(enrolled, { kind: "fact", fact, data });
  }

  captureFact(enrolled: Enrolment, fact: Fact) {
    return (data: ObservationData) => this.#offer(enrolled, { kind: "fact", fact, data });
  }

  gap(scope: NativeScope, reason: string, count = 1) {
    const enrolled = this.store.enrolled(scope);
    if (enrolled && isShadowed(enrolled)) this.#drop(enrolled, enrolled.window?.id, reason, this.now(), count);
  }

  #offer(enrolled: Enrolment, body: Body, at = this.now()) {
    if (this.#closed) return;
    const current = this.store.enrolment(enrolled.key);
    const window = enrolled.window;
    if (!window || !enrolled.baselineTrusted || this.#untrusted.get(enrolled.key) === enrolled.baselineRevision || !current || !isShadowed(current) ||
        current.pendingBaseline || current.pendingWindow ||
        current.window?.id !== window.id || current.modeRevision !== enrolled.modeRevision || current.baselineRevision !== enrolled.baselineRevision) {
      this.#drop(enrolled, window?.id, window ? "revision_changed" : "baseline_missing", at);
      return;
    }
    if (body.kind === "stage" && ((body.operation === "direct_send" && body.stage === "handoff" && body.native.outcome === "handed_off") ||
      (body.operation === "capped_send" && body.stage === "enqueue" && body.native.outcome === "queued"))) {
      const previous = this.#admissions.get(enrolled.key);
      this.#admissions.set(enrolled.key, { windowId: window.id, count: (previous?.windowId === window.id ? previous.count : 0) + 1 });
    }
    const run = this.#runs.get(enrolled.key);
    let stream = run?.windowId === window.id ? run : undefined;
    // The run ID is local and remains unchanged through an IPC reconnect.
    if (!stream) {
      stream = { id: randomUUID(), windowId: window.id, ordinal: 0 };
      this.#runs.set(enrolled.key, stream);
    }
    const capture = { run_id: stream.id, ordinal: stream.ordinal++ };
    try {
      const projected = projection(body.data, this.limits.observation);
      const usage = this.#perSwarm.get(enrolled.key) ?? { bytes: 0, count: 0 };
      const reason = this.#items.length >= this.limits.count ? "daemon_queue_count" :
        this.#queuedBytes + projected.size > this.limits.bytes ? "daemon_queue_bytes" :
        usage.count >= this.limits.swarmCount ? "swarm_queue_count" :
        usage.bytes + projected.size > this.limits.swarmBytes ? "swarm_queue_bytes" : undefined;
      if (reason) { this.#drop(enrolled, window.id, reason, at); return; }
      const observation = { ...body, data: projected.data, observed_at: at, observation_id: randomUUID(), capture };
      this.#items.push({ enrolment: enrolled, window, size: projected.size, observation });
      this.#dirty = true;
      this.#queuedBytes += projected.size;
      this.#perSwarm.set(enrolled.key, { bytes: usage.bytes + projected.size, count: usage.count + 1 });
      this.#schedule(0);
    } catch { this.#drop(enrolled, window.id, "plugin_stage_size", at); }
  }

  #drop(enrolled: Enrolment, windowId: string | undefined, reason: string, at: number, count = 1) {
    const counters = this.#counters.get(enrolled.key) ?? new Map<string, number>();
    const key = (counters.size >= 32 && !counters.has(reason)) ? "other" : reason;
    counters.set(key, (counters.get(key) ?? 0) + count);
    this.#dirty = true;
    this.#counters.set(enrolled.key, counters);
    const gapKey = `${enrolled.key}:${key}`;
    if (windowId && (this.#drops.size < 1024 || this.#drops.has(gapKey))) {
      const prior = this.#drops.get(gapKey);
      this.#drops.set(gapKey, { id: randomUUID(), windowId, reason: key, at: prior?.windowId === windowId ? prior.at : at,
        end: at, count: (prior?.windowId === windowId ? prior.count : 0) + count });
      this.#schedule(0);
    }
  }

  #shift() {
    const item = this.#items.shift();
    if (!item) return;
    this.#queuedBytes -= item.size;
    const usage = this.#perSwarm.get(item.enrolment.key)!;
    usage.count--;
    usage.bytes -= item.size;
    if (!usage.count) this.#perSwarm.delete(item.enrolment.key);
    return item;
  }

  #schedule(delay: number) {
    if (this.#closed || this.#working || this.#timer) return;
    this.#timer = (setTimeout(() => {
      this.#timer = undefined;
      void this.flush();
    }, delay) as unknown as NodeJS.Timeout).unref();
  }

  async flush() {
    if (this.#working || this.#closed || (!this.#items.length && !this.#drops.size && !this.#retryGap)) return;
    this.#working = true;
    let delay = 0;
    try {
      await this.#checkpoint();
      for (let item = this.#items[0]; item; item = this.#items[0]) {
        if (this.now() - item.observation.observed_at <= this.limits.maxAge) break;
        this.#shift();
        this.#drop(item.enrolment, item.window.id, "plugin_queue_age", item.observation.observed_at);
      }
      const snapshot = this.store.snapshot();
      if (snapshot.state !== "ready" || !snapshot.index.credentials) { delay = 1_000; return; }
      const client = await this.kernel.observer(snapshot.index.credentials);
      if (this.#closed) return;
      const item = this.#items[0];
      if (item) {
        const stage = item.observation;
        const drift = stage.kind === "fact" && stage.fact === "definition_drift";
        const current = this.store.enrolment(item.enrolment.key);
        if (!current || !isShadowed(current) || current.retired || current.pendingWindow || current.pendingBaseline || (!drift && this.#untrusted.get(current.key) === current.baselineRevision) ||
            current.window?.id !== item.window.id ||
            current.modeRevision !== item.enrolment.modeRevision) {
          this.#shift();
          this.#drop(item.enrolment, undefined, "revision_changed", stage.observed_at);
        } else {
          const baseline = drift || !this.verifyBaseline || await this.verifyBaseline(current);
          if (baseline === "pending" || this.store.enrolment(item.enrolment.key) !== current) {
            // Retain capture order while the native placement changes or the control index refreshes.
            delay = baseline === "pending" ? 250 : 5;
          } else if (!baseline) {
            this.#shift();
            this.#drop(item.enrolment, item.window.id, "definition_unverified", stage.observed_at);
          } else if (Buffer.byteLength(JSON.stringify(stage)) > this.limits.observation) {
            this.#shift();
            this.#drop(item.enrolment, item.window.id, "plugin_stage_size", stage.observed_at);
          } else {
            const result = await client.request("shadow.submit", { window_id: item.window.id, observations: [stage] });
            this.#shift();
            const row = Array.isArray(result.results) ? result.results[0] : undefined;
            if (row?.observation_id !== stage.observation_id || (row.status !== "recorded" && row.status !== "duplicate")) {
              const reason = typeof row?.reason === "string" && /^[a-z_]{1,32}$/.test(row.reason) ? row.reason : "response";
              this.#drop(item.enrolment, undefined, `kernel_${reason}`, stage.observed_at);
            }
          }
        }
      } else {
        const next = this.#drops.entries().next().value;
        const gap = this.#retryGap ?? next?.[1];
        if (!gap) return;
        if (!this.#retryGap && next) this.#drops.delete(next[0]);
        this.#retryGap = gap;
        const reason = gap.reason === "baseline_missing" ? gap.reason : gap.reason.includes("queue") ? "queue_overflow" : "other";
        try {
          await client.request("shadow.gap", { window_id: gap.windowId, gap_id: gap.id, reason, count: gap.count, from: Math.min(gap.at, gap.end), to: Math.max(gap.at, gap.end) });
        } catch (error) {
          if (!(error instanceof KernelClientError) || !["not_found", "invalid_params", "conflict"].includes(error.code)) throw error;
        }
        this.#retryGap = undefined;
      }
      this.#lastReceipt = this.now();
      this.#health = "connected";
      this.#backoff = 250;
    } catch (error) {
      this.#health = error instanceof KernelClientError ? error.code : "kernel_unavailable";
      const item = this.#items[0];
      if (item && error instanceof KernelClientError && ["not_found", "invalid_params", "forbidden"].includes(error.code)) {
        this.#shift();
        this.#drop(item.enrolment, undefined, `kernel_${error.code}`, item.observation.observed_at);
      }
      delay = this.#backoff + Math.floor(Math.random() * 100);
      this.#backoff = Math.min(30_000, this.#backoff * 2);
    } finally {
      this.#working = false;
      if (this.#items.length || this.#drops.size || this.#retryGap) this.#schedule(delay || 5);
    }
  }

  async close() {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    for (const item of this.#items) this.#drop(item.enrolment, undefined, "worker_closed", item.observation.observed_at);
    this.#items = [];
    this.#drops.clear();
    this.#retryGap = undefined;
    await this.#checkpoint(true);
  }
}
