import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { KernelClientError, type KernelV03Connection, type KernelV03Params, type KernelV03Result } from "../kernel-client";
import { FRAME_MAX, serializeObject } from "../kernel-client/framing";
import { wireV03 } from "../kernel-client/wire-v03";
import type { ApprovalStore } from "../shadow/approvals";
import { missing, privateDirectory, privateRead, privateWrite, syncDirectory } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import { ReleaseBlocked, type ReleaseTarget } from "./effect-release";
import type { EffectGate, EffectMarker, EffectResolution } from "./effect-gate";
import type { FenceScope, FenceStore } from "./fence-store";

const budgetMs = 60_000;
const pageSize = 256;
const maximumItems = 16_384;
const waitingPollMs = 1_000;
const finalAnswerMs = 1_000;
const manifestLimit = 32 * 1024 * 1024;
const number = z.int().min(0);
const ref = z.string().min(1).max(256);
const opaque = ref.regex(/^[A-Za-z0-9._:-]+$/);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const scopeSchema = z.strictObject({
  installation: z.string(), projectRef: z.string(), nodeId: z.string(), swarmId: z.string(), kernelHome: z.string(),
});
const timing = z.strictObject({ boot: opaque, wallMs: number, monotonicMs: number });
const wireItem = wireV03["swarm.mode.settle"].params.shape.items.element;
export const frozenItem = z.strictObject({
  item_ref: wireItem.shape.item_ref, kind: wireItem.shape.kind,
  state: z.enum(["queued", "direct_pending", "sending", "accepted", "uncertain", "pending_proposal", "reserved"]),
  originalId: ref, requestKey: ref, workspaceRef: opaque, sourceRevision: number,
  deadlineMs: number.optional(), evidence: ref.optional(),
  /** Items with the same queue keep their order. Different queues do not wait for each other. */
  queue: ref.optional(),
  /** One recipient that cannot work does not hold up the others of its queue. */
  recipient: ref.optional(),
});
const manifest = z.strictObject({
  scope: scopeSchema, operatorId: ref, transitionId: ref, operationId: ref, fenceRevision: number, controlRevision: number,
  manifestDigest: digest, closedAtMs: number, sample: timing, cutoffMs: number, cutoffMonotonicMs: number,
  items: z.array(frozenItem).max(maximumItems),
});
const record = wireItem.extend({
  at: number, reason: z.enum(["native_handoff", "accepted_before_barrier", "deadline", "native_unattempted",
    "native_outcome_unknown", "prior_uncertainty", "proposal_retired", "reservation_verified", "reservation_cleaned",
    "reservation_unverified"]),
  evidence: ref.optional(), blocksCutover: z.boolean(),
});
const observation = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("accepted"), evidence: ref }),
  z.strictObject({ state: z.literal("not_attempted"), evidence: ref }),
  z.strictObject({ state: z.literal("prepared"), evidence: ref }),
  z.strictObject({ state: z.literal("ready"), evidence: ref }),
  z.strictObject({ state: z.literal("cleaned"), evidence: ref }),
  z.strictObject({ state: z.literal("unknown"), evidence: ref.optional() }),
  // Proof that nothing was sent yet. The item may still be sent within its time.
  // `held`: because of the recipient, not because the queue is full.
  z.strictObject({ state: z.literal("waiting"), evidence: ref, held: z.literal(true).optional() }),
]);
export type SettlementItem = z.infer<typeof frozenItem>;
type Manifest = z.infer<typeof manifest>;
type Record = z.infer<typeof record>;
export type SettlementObservation = z.infer<typeof observation>;
export type SettlementTime = z.infer<typeof timing>;
type SettleParams = KernelV03Params<"swarm.mode.settle">;
type SettleResult = KernelV03Result<"swarm.mode.settle">;

export interface SettlementClock {
  sample(): SettlementTime;
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

export function hostClock(): SettlementClock {
  let boot: string | undefined;
  return {
    sample() {
      boot ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return { boot, wallMs: Date.now(), monotonicMs: Number(process.hrtime.bigint() / 1_000_000n) };
    },
    wait: (ms, signal) => sleep(ms, undefined, { signal }),
  };
}

function sameScope(left: FenceScope, right: FenceScope) {
  return left.installation === right.installation && left.swarmId === right.swarmId && left.projectRef === right.projectRef &&
    left.nodeId === right.nodeId && left.kernelHome === right.kernelHome;
}

function pinnedOperator(fence: FenceStore, connection: KernelV03Connection) {
  if (connection.signal.aborted || connection.session.version !== "0.3" || connection.session.principal.kind !== "operator" ||
      connection.session.nodeId !== fence.scope.nodeId || connection.kernelHome !== fence.scope.kernelHome) {
    throw new Error("Settlement requires a pinned Operator connection.");
  }
  return connection.session.principal.id;
}

export function settlementManifestDigest(items: readonly Pick<SettlementItem, "item_ref" | "kind">[]) {
  const identities = items.map(({ item_ref, kind }) => ({ item_ref, kind })).sort((left, right) =>
    left.item_ref < right.item_ref ? -1 : left.item_ref > right.item_ref ? 1 : 0);
  // Opaque refs are ASCII, so this is both byte order and code-unit order.
  return "sha256:" + hash(JSON.stringify(identities));
}

type BeginResult = KernelV03Result<"swarm.mode.begin">;
type ManifestPage = KernelV03Result<"swarm.mode.manifest">;
type FrozenKernelItem = Extract<ManifestPage["items"][number], { state_at_begin: string }>;

// SPEC §14.9/§14.10 bounds the frozen delivery and intent sets separately.
const maximumNativeManifest = 4_096 + 1_791;

/** Verify the full frozen item set. Current states are observations from separate reads. */
export async function readNativeTransitionManifest(fence: FenceStore, connection: KernelV03Connection, begin: BeginResult) {
  connection.signal.throwIfAborted();
  pinnedOperator(fence, connection);
  const { revision } = await fence.read();
  const { transition_id, manifest_digest, manifest_count } = begin;
  if (begin.phase !== "draining_out" || manifest_count > maximumNativeManifest) throw new EffectsBlocked("manifest_mismatch");

  const items: FrozenKernelItem[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let restarted = false;
  for (;;) {
    let page: ManifestPage;
    try {
      page = await connection.request("swarm.mode.manifest", {
        swarm_id: fence.scope.swarmId, transition_id, ...(cursor && { cursor }),
      });
    } catch (error) {
      if (!cursor || restarted || !(error instanceof KernelClientError) || error.code !== "invalid_params") throw error;
      restarted = true;
      cursor = undefined;
      items.length = 0;
      cursors.clear();
      continue;
    }
    if ((await fence.read()).revision !== revision) throw new EffectsBlocked("fence_changed");
    if (connection.signal.aborted ||
        page.transition_id !== transition_id || page.to !== "native" || page.phase !== "draining_out" ||
        page.manifest_digest !== manifest_digest || page.manifest_count !== manifest_count || page.recorded !== undefined ||
        items.length + page.items.length > manifest_count) throw new EffectsBlocked("manifest_mismatch");
    for (const item of page.items) {
      if (!("state_at_begin" in item) || (items.length && items[items.length - 1]!.item_ref >= item.item_ref)) {
        throw new EffectsBlocked("manifest_mismatch");
      }
      items.push(item);
    }
    cursor = page.next_cursor;
    if (!cursor) break;
    if (!page.items.length || cursors.has(cursor)) throw new EffectsBlocked("manifest_mismatch");
    cursors.add(cursor);
  }

  if (items.length !== manifest_count || settlementManifestDigest(items) !== manifest_digest) {
    throw new EffectsBlocked("manifest_mismatch");
  }
  return items;
}

/** Resume a draining-out transition from its original begin result before doing hand-back work. */
export async function readPendingNativeTransition(fence: FenceStore, connection: KernelV03Connection, revision: number,
  phase: "blocking" | "settled" = "settled") {
  pinnedOperator(fence, connection);
  const record = await fence.read();
  const scope = { swarm_id: fence.scope.swarmId };
  const validPhase = phase === "blocking" ? record.phase === "blocking" :
    record.phase === "settling" || record.phase === "awaiting_receipt";
  if (record.revision !== revision || record.mode !== "kernel_primary" || !validPhase ||
      !("plan" in record) || record.plan.target === "kernel_primary") throw new EffectsBlocked("fence_changed");

  const live = await connection.request("swarm.mode.get", scope);
  const transition = live.record.transition;
  if (live.record.authority !== "kernel" || live.record.mode_revision !== record.plan.expected.mode ||
      transition?.phase !== "draining_out" || transition.operation_id !== record.plan.operationId) {
    throw new EffectsBlocked("transition_changed");
  }
  // The commit repeats begin's placement revision, so the kernel refuses every retry. This hand-back needs an abort, then
  // a `cancel` that adopts the new placement, and a new begin.
  if (live.record.placement_revision !== record.plan.expected.placement) throw new EffectsBlocked("handback_restart_required");
  const lookup = await connection.request("operation.lookup", { method: "swarm.mode.begin", operation_id: record.plan.operationId });
  const begin = lookup.status === "committed" ? wireV03["swarm.mode.begin"].result.safeParse(lookup.result) : undefined;
  if (!begin?.success || begin.data.transition_id !== transition.transition_id ||
      begin.data.drain_deadline_ms !== transition.drain_deadline_ms ||
      ("settlement" in record && begin.data.manifest_digest !== record.settlement.manifestDigest)) throw new EffectsBlocked("manifest_mismatch");

  const items = await readNativeTransitionManifest(fence, connection, begin.data);
  if ((await fence.read()).revision !== revision) throw new EffectsBlocked("fence_changed");
  return { begin: begin.data, items };
}

async function optionalRead(path: string, limit: number) {
  return privateRead(path, limit).catch(error => { if (missing(error)) return undefined; throw error; });
}

async function publishOnce(path: string, value: object) {
  const bytes = JSON.stringify(value);
  await privateWrite(path, bytes, false).catch(async error => {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    if (await privateRead(path, Math.max(16 * 1024, Buffer.byteLength(bytes))) !== bytes) {
      throw new Error("The durable settlement record conflicts with another result.", { cause: error });
    }
  });
}

export interface NativeSettlementAdapter {
  /** Check the original delivery or reservation. An empty inbox is not evidence of no attempt. */
  lookup(item: Readonly<SettlementItem>, signal: AbortSignal): Promise<SettlementObservation>;
  /** Apply the existing native checks, then use the original key and approved reservation. */
  execute(item: Readonly<SettlementItem>, signal: AbortSignal): Promise<SettlementObservation>;
}

/** The legacy-side settlement ledger for one already-open kernel transition. */
export class SettlementLane {
  readonly directory: string;

  constructor(readonly fence: FenceStore, transitionId: string, private readonly gate: EffectGate,
    private readonly clock = hostClock()) {
    if (!/^trn_[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(transitionId)) throw new Error("Invalid settlement transition.");
    this.directory = join(fence.directory, `settlement-${transitionId}`);
    this.transitionId = transitionId;
  }

  readonly transitionId: string;

  /**
   * `answered` is when this host first knew the answer to begin. The drain starts there and not at the barrier, because the
   * human approves begin while the native path is already closed. The first call saves the cutoff; no later call moves it.
   */
  async freeze(connection: KernelV03Connection, begin: KernelV03Result<"swarm.mode.begin">,
    answered: SettlementTime, input: readonly SettlementItem[]) {
    return this.gate.withSwarms([this.fence.scope.swarmId], async () => {
      const operatorId = pinnedOperator(this.fence, connection);
      const local = await this.fence.read();
      const sample = timing.parse(answered);
      if (local.phase !== "blocking" || local.mode === "kernel_primary" || local.plan.target !== "kernel_primary" ||
          sample.wallMs < local.barrier.closedAt || begin.phase !== "fencing_in" || begin.transition_id !== this.transitionId) {
        throw new Error("The native fence does not match the settlement barrier.");
      }
      const items = z.array(frozenItem).max(maximumItems).parse(input).sort((left, right) =>
        left.item_ref < right.item_ref ? -1 : left.item_ref > right.item_ref ? 1 : 0);
      const expectedKind = (item: SettlementItem) => item.state === "pending_proposal" ? item.kind === "spawn_proposal"
        : item.state === "reserved" ? item.kind === "spawn_reservation" || item.kind === "session_reservation"
        : item.kind === "message" || (item.state === "uncertain" && (item.kind === "archive_batch" || item.kind === "other"));
      if (items.some((item, index) => !expectedKind(item) || items[index - 1]?.item_ref === item.item_ref ||
          ((item.state === "accepted" || item.state === "queued") && !item.evidence)) ||
          begin.manifest_count !== items.length || begin.manifest_digest !== settlementManifestDigest(items)) {
        throw new Error("The frozen settlement items do not match the approved manifest.");
      }
      const cutoffMs = Math.min(sample.wallMs + budgetMs, local.barrier.deadline, local.plan.approvalExpiresAt, begin.drain_deadline_ms);
      // An answer that arrives after the deadline leaves no time to deliver anything. Every waiting item is then given up.
      const cutoff = Math.max(sample.wallMs, cutoffMs);
      const value = manifest.parse({
        scope: this.fence.scope, operatorId, transitionId: this.transitionId, operationId: local.plan.operationId,
        fenceRevision: local.revision, controlRevision: this.fence.controlRevision(), manifestDigest: begin.manifest_digest,
        closedAtMs: local.barrier.closedAt, sample, cutoffMs: cutoff, cutoffMonotonicMs: sample.monotonicMs + cutoff - sample.wallMs, items,
      });
      if (Buffer.byteLength(JSON.stringify(value)) > manifestLimit) throw new Error("The settlement manifest is too large.");
      await privateDirectory(this.fence.directory);
      await mkdir(this.directory, { mode: 0o700 }).catch(error => {
        if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      });
      await privateDirectory(this.directory);
      await syncDirectory(this.fence.directory);
      const saved = await this.#saved();
      if (saved) {
        const { sample, cutoffMs, cutoffMonotonicMs } = saved;
        if (JSON.stringify(manifest.parse({ ...value, sample, cutoffMs, cutoffMonotonicMs })) !== JSON.stringify(saved)) {
          throw new Error("The durable settlement record conflicts with another result.");
        }
      } else await publishOnce(join(this.directory, "manifest.json"), value);
      return { cutoffMs: (saved ?? value).cutoffMs, manifestDigest: value.manifestDigest, count: items.length };
    });
  }

  async #saved() {
    const bytes = await optionalRead(join(this.directory, "manifest.json"), manifestLimit);
    return bytes === undefined ? undefined : manifest.parse(JSON.parse(bytes));
  }

  /** `finished` reads what a committed switch settled, also for the Operator that took the Swarm over afterwards. */
  async #load(connection: KernelV03Connection, finished = false) {
    const principal = pinnedOperator(this.fence, connection);
    await privateDirectory(this.directory);
    const value = await this.#saved();
    if (!value || !sameScope(value.scope, this.fence.scope) || (!finished && value.operatorId !== principal) ||
        value.transitionId !== this.transitionId || value.manifestDigest !== settlementManifestDigest(value.items) ||
        value.cutoffMs - value.sample.wallMs !== value.cutoffMonotonicMs - value.sample.monotonicMs ||
        value.sample.wallMs < value.closedAtMs || value.cutoffMs < value.sample.wallMs || value.cutoffMs - value.sample.wallMs > budgetMs ||
        value.items.some((item, index) => index > 0 && value.items[index - 1].item_ref >= item.item_ref)) {
      throw new Error("The frozen settlement manifest is invalid or belongs to another scope.");
    }
    return value;
  }

  async #checkFence(value: Manifest, connection: KernelV03Connection) {
    const local = await this.fence.read();
    if ((local.phase !== "blocking" && local.phase !== "settling") || local.plan.operationId !== value.operationId ||
        local.revision < value.fenceRevision || this.fence.controlRevision() < value.controlRevision ||
        local.barrier.closedAt !== value.closedAtMs ||
        Math.max(value.sample.wallMs, Math.min(local.barrier.deadline, local.plan.approvalExpiresAt)) < value.cutoffMs) throw new Error("The settlement fence changed.");
    const { record: kernel } = await connection.request("swarm.mode.get", { swarm_id: this.fence.scope.swarmId });
    if (kernel.authority !== "native" || kernel.transition?.phase !== "fencing_in" ||
        kernel.transition.transition_id !== value.transitionId || kernel.mode_revision !== local.plan.expected.mode ||
        Math.max(value.sample.wallMs, kernel.transition.drain_deadline_ms) < value.cutoffMs) throw new Error("The kernel settlement fence changed.");
  }

  async #remaining(value: Manifest, deadlineMs?: number) {
    const elapsedMarker = join(this.directory, "cutoff.json");
    if (await optionalRead(elapsedMarker, 1024) !== undefined) return 0;
    const current = this.clock.sample();
    if (current.boot !== value.sample.boot || current.monotonicMs < value.sample.monotonicMs ||
        current.monotonicMs >= value.cutoffMonotonicMs || current.wallMs >= value.cutoffMs) {
      // A wall jump past cutoff or a new boot closes this budget permanently.
      await publishOnce(elapsedMarker, { closed: true });
      return 0;
    }
    const itemCutoff = deadlineMs ?? value.cutoffMs;
    const itemMonotonic = value.sample.monotonicMs + itemCutoff - value.sample.wallMs;
    return Math.max(0, Math.min(value.cutoffMonotonicMs - current.monotonicMs,
      itemMonotonic - current.monotonicMs, itemCutoff - current.wallMs));
  }

  #withinDeadline(value: Manifest, deadlineMs = value.cutoffMs) {
    const current = this.clock.sample();
    const wallLimit = Math.min(deadlineMs, value.cutoffMs);
    return current.boot === value.sample.boot && current.monotonicMs >= value.sample.monotonicMs &&
      current.wallMs < wallLimit && current.monotonicMs < value.sample.monotonicMs + wallLimit - value.sample.wallMs;
  }

  #at(value: Manifest) {
    const current = this.clock.sample();
    return Math.max(current.wallMs, value.sample.wallMs + (current.boot === value.sample.boot
      ? Math.max(0, current.monotonicMs - value.sample.monotonicMs) : value.cutoffMs - value.sample.wallMs));
  }

  async #within(value: Manifest, item: SettlementItem, work: (signal: AbortSignal) => Promise<SettlementObservation>) {
    const left = await this.#remaining(value, item.deadlineMs);
    if (!left) return;
    const controller = new AbortController();
    const running = work(controller.signal).then(result => observation.parse(result));
    try {
      const result = await Promise.race([this.clock.wait(left, controller.signal).then(() => undefined), running]);
      if (result) return result;
      // Nothing may start after the abort. A call that is already running gets a moment to say what it did.
      controller.abort();
      return await Promise.race([running, sleep(finalAnswerMs, undefined)]);
    } finally { controller.abort(); }
  }

  async #settleItem(value: Manifest, item: SettlementItem, attempted: boolean, connection: KernelV03Connection,
    adapter: NativeSettlementAdapter, stillFenced: () => boolean, held: () => void) {
    const outcome = (disposition: Record["disposition"], reason: Record["reason"], evidence?: string, blocksCutover = false) =>
      record.parse({ item_ref: item.item_ref, kind: item.kind, disposition, reason, at: this.#at(value),
        ...(evidence !== undefined && { evidence }), blocksCutover });

    if (item.state === "accepted") return outcome("left_native", "accepted_before_barrier", item.evidence);
    if (item.state === "uncertain") return outcome("uncertain", "prior_uncertainty", item.evidence, item.kind !== "message");
    if (item.state === "pending_proposal") return outcome("superseded", "proposal_retired", item.evidence);
    const reservation = item.state === "reserved";
    const attemptPath = join(this.directory, `attempt-${hash(item.item_ref)}.json`);
    let evidence: SettlementObservation | undefined;
    if (attempted || item.state !== "queued") {
      evidence = await this.#within(value, item, signal => adapter.lookup(structuredClone(item), signal))
        .catch(() => ({ state: "unknown" } as const));
    }
    // A power failure can lose the write that came before a send, so a record of "not sent yet" counts only in the same boot.
    if (evidence?.state === "waiting" && this.clock.sample().boot !== value.sample.boot) evidence = { state: "unknown" };
    const mayStart = () => item.state === "queued" ? !attempted || evidence?.state === "waiting"
      : reservation && !attempted && evidence?.state === "prepared";
    while (mayStart() && stillFenced() && await this.#remaining(value, item.deadlineMs)) {
      if (evidence?.state === "waiting") {
        const left = await this.#remaining(value, item.deadlineMs);
        await this.clock.wait(Math.min(waitingPollMs, left), new AbortController().signal);
        if (!stillFenced() || !await this.#remaining(value, item.deadlineMs)) break;
      }
      await this.#checkFence(value, connection);
      // The marker of the first try also covers the later ones.
      let acquired = attempted;
      if (!attempted) try {
        await privateWrite(attemptPath, JSON.stringify({ at: this.#at(value), originalId: item.originalId, requestKey: item.requestKey }), false);
        acquired = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
        attempted = true;
        evidence = { state: "unknown" };
      }
      if (acquired) {
        let invoked = false;
        const result = await this.#within(value, item, async signal => {
          if (!stillFenced() || !this.#withinDeadline(value, item.deadlineMs)) {
            return { state: "not_attempted", evidence: "local_fence_closed" };
          }
          invoked = true;
          return adapter.execute(structuredClone(item), signal);
        }).catch(() => ({ state: "unknown" } as const));
        if (!result && !invoked) evidence = { state: "not_attempted", evidence: "local_cutoff" };
        else if (!result) evidence = { state: "unknown" };
        else evidence = result;
        attempted = true;
        if (evidence.state === "waiting" && evidence.held) held();
      }
    }
    if (reservation) {
      if (evidence?.state === "ready") return outcome("left_native", "reservation_verified", evidence.evidence);
      if (evidence?.state === "cleaned") return outcome("cleaned", "reservation_cleaned", evidence.evidence);
      return outcome("uncertain", "reservation_unverified", evidence?.evidence, true);
    }
    if (evidence?.state === "accepted") return outcome("delivered", "native_handoff", evidence.evidence);
    if (evidence?.state === "not_attempted") return outcome("abandoned", "native_unattempted", evidence.evidence);
    if (item.state === "queued" && (!attempted || evidence?.state === "waiting")) {
      return outcome("abandoned", "deadline", evidence?.evidence ?? item.evidence);
    }
    return outcome("uncertain", "native_outcome_unknown", evidence?.evidence);
  }

  async #outcome(item: SettlementItem) {
    const bytes = await optionalRead(this.#recordPath(item), 16 * 1024);
    if (!bytes) return;
    const saved = record.parse(JSON.parse(bytes));
    if (saved.item_ref !== item.item_ref || saved.kind !== item.kind) throw new Error("A settlement disposition does not match its manifest entry.");
    return saved;
  }

  #recordPath(item: SettlementItem) { return join(this.directory, `item-${hash(item.item_ref)}.json`); }

  async drain(connection: KernelV03Connection, adapter: NativeSettlementAdapter, stillFenced: () => boolean) {
    return this.gate.withSwarms([this.fence.scope.swarmId], async () => {
      const value = await this.#load(connection);
      await this.#checkFence(value, connection);
      if (!stillFenced()) throw new Error("The old worker has not been fenced.");
      const records: Record[] = [];
      const queues = new Map<string | undefined, SettlementItem[]>();
      for (const item of value.items) {
        const queue = queues.get(item.queue);
        if (queue) queue.push(item);
        else queues.set(item.queue, [item]);
      }
      const settle = async (item: SettlementItem, held: () => void) => {
        let entry = await this.#outcome(item);
        if (!entry) {
          if (!stillFenced()) throw new Error("The old worker has not been fenced.");
          const attempt = await optionalRead(join(this.directory, `attempt-${hash(item.item_ref)}.json`), 16 * 1024);
          entry = await this.#settleItem(value, item, attempt !== undefined, connection, adapter, stillFenced, held);
          if (!stillFenced()) throw new Error("The old worker has not been fenced.");
          await publishOnce(this.#recordPath(item), entry);
        }
        records.push(entry);
      };
      const settled = await Promise.allSettled([...queues.values()].map(async items => {
        // The items for a recipient that cannot work, in their order. Only items after them in the queue can pass them.
        const aside = new Map<string, Promise<void>>();
        const inOrder = async () => {
          for (const item of items) {
            const { recipient } = item;
            const before = recipient !== undefined && aside.get(recipient);
            if (before) {
              const after = before.then(() => settle(item, () => {}));
              // Its failure is reported below.
              after.catch(() => {});
              aside.set(recipient, after);
              continue;
            }
            await new Promise<void>((resolve, reject) => {
              const running = settle(item, () => {
                if (recipient === undefined || aside.has(recipient)) return;
                aside.set(recipient, running);
                resolve();
              });
              running.then(resolve, reject);
            });
          }
        };
        const main = await Promise.allSettled([inOrder()]);
        const failed = [...main, ...await Promise.allSettled(aside.values())].find(result => result.status === "rejected");
        if (failed) throw failed.reason;
      }));
      // Every queue has ended here, so no native call outlives the lock of this drain.
      const failed = settled.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
      return { complete: records.every(row => !row.blocksCutover) && stillFenced(), count: records.length };
    });
  }

  async submit(connection: KernelV03Connection, stillFenced: () => boolean) {
    return this.gate.withSwarms([this.fence.scope.swarmId], async () => {
      const value = await this.#load(connection);
      await this.#checkFence(value, connection);
      const items: SettleParams["items"] = [];
      for (const frozen of value.items) {
        const entry = await this.#outcome(frozen);
        if (!entry || entry.blocksCutover || !stillFenced()) throw new Error("Settlement is incomplete.");
        const { item_ref, kind, disposition } = entry;
        items.push({ item_ref, kind, disposition });
      }
      let total = 0;
      for (let offset = 0; offset < items.length; offset += pageSize) {
        const params = {
          transition_id: this.transitionId, operation_id: `settle:${this.transitionId}:${offset}`,
          items: items.slice(offset, offset + pageSize),
        };
        const paramsDigest = "sha256:" + hash(serializeObject({ method: "swarm.mode.settle", params }, FRAME_MAX, true));
        const path = join(this.directory, `page-${offset}.json`);
        const bytes = await optionalRead(path, 16 * 1024);
        let result: SettleResult;
        if (bytes) {
          const saved = z.strictObject({ paramsDigest: digest, result: wireV03["swarm.mode.settle"].result }).parse(JSON.parse(bytes));
          if (saved.paramsDigest !== paramsDigest) throw new Error("The submitted settlement page changed.");
          result = saved.result;
        } else {
          if (!stillFenced()) throw new Error("The old worker has not been fenced.");
          result = await connection.request("swarm.mode.settle", params);
          validatePage(result, params.items.length, items.length);
          await publishOnce(path, { paramsDigest, result });
        }
        validatePage(result, params.items.length, items.length);
        total = Math.max(total, result.total);
      }
      if (total !== items.length) throw new Error("The kernel settlement count does not match the manifest.");
      return { manifestDigest: value.manifestDigest, count: total, dispositions: items };
    });
  }

  /** Every frozen item with its durable outcome. Throws while one is missing, so that nobody closes the native side too early. */
  async outcomes(connection: KernelV03Connection) {
    const value = await this.#load(connection, true);
    return Promise.all(value.items.map(async item => {
      const entry = await this.#outcome(item);
      if (!entry) throw new Error("Settlement is incomplete.");
      return { item, outcome: entry };
    }));
  }

  async list(connection: KernelV03Connection, kind: "abandoned" | "uncertain", limit = 50, cursor?: string) {
    if (!Number.isInteger(limit) || limit < 1 || limit > pageSize) throw new Error("Invalid settlement page size.");
    const value = await this.#load(connection);
    const rows: Record[] = [];
    let resolved = 0;
    let abandoned = 0;
    let uncertain = 0;
    let blocked = 0;
    for (const item of value.items) {
      const entry = await this.#outcome(item);
      if (!entry) continue;
      resolved++;
      if (entry.blocksCutover) blocked++;
      if (entry.disposition === "abandoned") abandoned++;
      if (entry.disposition === "uncertain") uncertain++;
      if (entry.disposition === kind) rows.push(entry);
    }
    const prefix = `${this.transitionId}:${kind}:${resolved}:`;
    const suffix = cursor?.startsWith(prefix) ? cursor.slice(prefix.length) : undefined;
    const offset = suffix && /^[0-9]+$/.test(suffix) ? Number(suffix) : cursor === undefined ? 0 : NaN;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > rows.length) throw new Error("The settlement list cursor is stale.");
    return { rows: rows.slice(offset, offset + limit), abandoned, uncertain, unresolved: value.items.length - resolved, blocked,
      ...(offset + limit < rows.length && { nextCursor: prefix + (offset + limit) }) };
  }
}

function validatePage(result: SettleResult, size: number, maximum: number) {
  if (result.recorded + result.duplicates !== size || result.total < size || result.total > maximum) {
    throw new Error("The kernel did not confirm the settlement page.");
  }
}

type MarkerDecision = "uncertain" | "abandoned";
export type MarkerApproval = { scope: FenceScope; journalId: string; actor: string; reason: string } &
  ({ disposition: MarkerDecision; releaseOwner?: never } | { disposition: "resume_release"; releaseOwner: ReleaseTarget });

/** Trusted host adapter: hold host exclusion through work and prove this exact
 *  finalizer cannot resume file I/O. If its identity is missing, prove all
 *  possible finalizers for this marker stopped. A stopped kernel or socket is insufficient. */
export type ExclusiveReleaseHost = {
  withStoppedFinalizer: (owner: Readonly<ReleaseTarget>, work: (evidence: string) => Promise<boolean>) => Promise<boolean>;
};

export type MarkerEvidence = { state: "accepted" | "not_attempted"; operationId: string; requestKey: string; evidence: string } |
  { state: "unknown" };

/** Host approval receipts are single-use and bound to the exact unresolved marker. */
export class PendingMarkerSettlement {
  constructor(private readonly fence: FenceStore, private readonly gate: EffectGate,
    private readonly approvals: ApprovalStore<MarkerApproval>,
    private readonly quiesced: (pending: Readonly<EffectMarker>) => Promise<boolean>,
    private readonly exclusiveHost?: ExclusiveReleaseHost) {}

  async resolveNative(journalId: string, lookup: (original: Readonly<EffectMarker>) => Promise<MarkerEvidence>) {
    return this.gate.resolvePending(this.fence, journalId, async pending => {
      if (!await this.quiesced(pending)) return;
      const proof = await lookup(pending);
      if (proof.state === "unknown" || proof.operationId !== pending.operationId || proof.requestKey !== pending.requestKey) return;
      return { source: "native", disposition: proof.state === "accepted" ? "accepted" : "abandoned", evidence: proof.evidence };
    });
  }

  resume(journalId: string) {
    return this.gate.resumeResolution(this.fence, journalId, this.quiesced);
  }

  /** Startup repair resumes an existing decision before asking for another one. */
  async repair() {
    let journalId: string | undefined;
    try {
      this.fence.controlRevision();
      const pending = await this.gate.pending(this.fence);
      if (!pending) {
        await syncDirectory(this.fence.directory);
        return { state: "clear" } as const;
      }
      journalId = pending.journalId;
      if (!await this.gate.hasPendingResolution(this.fence, pending)) {
        await this.gate.checkReleaseQuiescence(this.fence, pending);
        return { state: "decision_needed", journalId } as const;
      }
      if (await this.resume(journalId)) return { state: "resumed" } as const;
      return { state: "blocked", journalId } as const;
    } catch (error) {
      const reason = error instanceof EffectsBlocked ? error.reason : error instanceof Error ? error.message : String(error);
      return { state: "blocked", ...(journalId && { journalId }), reason,
        ...(error instanceof ReleaseBlocked && error.owner) } as const;
    }
  }

  async #pendingForDecision() {
    this.fence.controlRevision();
    const pending = await this.gate.pending(this.fence);
    if (pending) {
      if (await this.gate.hasPendingResolution(this.fence, pending)) {
        throw new Error("Resume the durable pending effect decision before starting another approval.");
      }
      await this.gate.checkReleaseQuiescence(this.fence, pending);
    }
    return pending;
  }

  async prepare(connection: KernelV03Connection, disposition: MarkerDecision, reason: string, commitment: string) {
    const actor = pinnedOperator(this.fence, connection);
    const current = await this.#pendingForDecision();
    if (!current || !["uncertain", "abandoned"].includes(disposition) || !ref.safeParse(reason).success) {
      throw new Error("The pending effect decision is invalid.");
    }
    return this.approvals.prepare({ scope: this.fence.scope, journalId: current.journalId, actor, disposition, reason },
      commitment, this.fence.scope.installation, this.fence.controlRevision());
  }

  async resolveApproved(connection: KernelV03Connection, approvalId: string, continuation: string) {
    const actor = pinnedOperator(this.fence, connection);
    const revision = this.fence.controlRevision();
    const pending = await this.#pendingForDecision();
    if (!pending) throw new Error("There is no pending effect for this approval.");
    const { payload } = await this.approvals.consume(approvalId, continuation, this.fence.scope.installation, revision);
    if (payload.disposition === "resume_release" || actor !== payload.actor ||
        !sameScope(payload.scope, this.fence.scope) || payload.journalId !== pending.journalId) {
      throw new Error("The approval belongs to another scope or pending effect.");
    }
    return this.gate.resolvePending(this.fence, payload.journalId, async pending => {
      if (!await this.quiesced(pending) || this.fence.controlRevision() !== revision ||
          pinnedOperator(this.fence, connection) !== actor) return;
      return { source: "operator", disposition: payload.disposition, actor, approvalId, reason: payload.reason } satisfies EffectResolution;
    });
  }

  /** For the user's click while no kernel can run. `quiesced` has to prove that the kernel has given the Swarm back. */
  recordUnverified(journalId: string, reason: string) {
    return this.gate.resolvePending(this.fence, journalId, async pending =>
      await this.quiesced(pending) ? { source: "unverified", disposition: "uncertain", reason } : undefined);
  }

  async prepareReleaseRecovery(connection: KernelV03Connection, reason: string, commitment: string) {
    const actor = pinnedOperator(this.fence, connection);
    const revision = this.fence.controlRevision();
    const pending = await this.gate.pending(this.fence);
    if (!this.exclusiveHost || !pending || !ref.safeParse(reason).success ||
        !await this.gate.hasPendingResolution(this.fence, pending)) {
      throw new Error("There is no pending release eligible for host-exclusive recovery.");
    }
    const releaseOwner = await this.gate.releaseTarget(this.fence, pending);
    if (!releaseOwner || this.fence.controlRevision() !== revision) {
      throw new Error("The pending release changed.");
    }
    return this.approvals.prepare({ scope: this.fence.scope, journalId: pending.journalId, actor, reason,
      disposition: "resume_release", releaseOwner }, commitment, this.fence.scope.installation, revision);
  }

  async resolveReleaseRecovery(connection: KernelV03Connection, approvalId: string, continuation: string) {
    const actor = pinnedOperator(this.fence, connection);
    const revision = this.fence.controlRevision();
    const host = this.exclusiveHost;
    if (!host) return false;
    const { payload } = await this.approvals.consume(approvalId, continuation, this.fence.scope.installation, revision);
    if (payload.disposition !== "resume_release" || payload.actor !== actor || !sameScope(payload.scope, this.fence.scope)) {
      throw new Error("The approval does not authorize this host-exclusive release.");
    }
    return this.gate.resumeResolution(this.fence, payload.journalId, this.quiesced, {
      expected: payload.releaseOwner,
      underHostExclusion: async (owner, finish) => {
        let finished = false;
        await host.withStoppedFinalizer(structuredClone(owner), async evidence => {
          if (!ref.safeParse(evidence).success || this.fence.controlRevision() !== revision ||
              pinnedOperator(this.fence, connection) !== actor) return false;
          await privateWrite(join(this.fence.directory, `release-recovery-${approvalId}.json`),
            JSON.stringify({ ...payload, approvalId, evidence, controlRevision: revision, at: Date.now() }), false);
          finished = await finish();
          return finished;
        });
        return finished;
      },
    });
  }
}
