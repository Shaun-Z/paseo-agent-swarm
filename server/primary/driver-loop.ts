import type { KernelClient, KernelV03Connection } from "../kernel-client";
import { KernelClientError } from "../kernel-client";
import { AttachmentManager, EffectsBlocked, type DriverAttachment } from "./attachment";
import { ContentBundles } from "./content-bundles";
import type { DrainHost } from "./drain";
import type { EffectGate } from "./effect-gate";
import { runEffect } from "./effect-step";
import type { FenceStore } from "./fence-store";
import type { WorkerGeneration } from "./generation";
import { IntentExecutor } from "./intent-executor";
import { MessageExecutor } from "./message-executor";

type Client = Pick<KernelClient, "openV03" | "close">;
/** `waiting` tries again by itself. `blocked` does too, but usually needs somebody or something else to change first. */
export type LoopStatus = { state: "connecting" | "running" | "waiting" | "blocked" | "stopped"; reason?: string; since: number };
export type DriverLoopInput = {
  fence: FenceStore; gate: EffectGate; worker: WorkerGeneration; host: DrainHost;
  /** Fresh clients for every connection. `wake` belongs to the Driver client's events. */
  connect(wake: () => void): Promise<{ operator: Client; driver: Client }>;
  /** One line for each change of state, never for each attempt. */
  log(line: string): void;
  now?: () => number;
};

const idleMs = 5_000;
const firstRetryMs = 1_000;
const maximumRetryMs = 30_000;
/** These do not pass with time alone. */
const blocking = new Set(["pending_effect", "outcome_unknown", "unresolved_effect", "fence_changed", "authority_changed", "stale_worker",
  "invalid_driver_connection", "release_pending", "release_owner_unknown"]);

function reasonOf(error: unknown) {
  if (error instanceof EffectsBlocked) return error.reason;
  if (!(error instanceof KernelClientError)) return "driver_loop_failed";
  // The kernel went away, or closed the connection instead of answering. What it did with the request is unknown either way.
  return error.reason ?? (error.code === "protocol_error" ? "kernel_unavailable" : error.code);
}

class Backoff {
  #delay = 0;
  until = 0;
  constructor(private readonly now: () => number) {}
  fail() {
    this.#delay = Math.min(maximumRetryMs, this.#delay * 2 || firstRetryMs);
    this.until = this.now() + this.#delay;
  }
  reset() { this.#delay = this.until = 0; }
}

/**
 * Does the kernel's work for one switched Swarm: one effect at a time, over its own Driver connection. While the kernel has
 * nothing queued, a pass is one kernel request and reads nothing from Paseo.
 */
export class DriverLoop {
  #status: LoopStatus;
  #stopping = false;
  #finished = Promise.resolve();
  #woken = false;
  #wake?: () => void;
  #close?: () => void;
  readonly #now: () => number;

  constructor(private readonly input: DriverLoopInput) {
    this.#now = input.now ?? Date.now;
    this.#status = { state: "stopped", since: this.#now() };
  }

  get status(): Readonly<LoopStatus> { return this.#status; }

  /** A turn ended, or the kernel has news. This never shortens the wait after a failure. */
  readonly wake = () => {
    this.#woken = true;
    this.#wake?.();
  };

  start() {
    if (this.#status.state !== "stopped") throw new EffectsBlocked("driver_loop_running");
    this.#stopping = false;
    this.#set("connecting");
    this.#finished = this.#run().finally(() => this.#set("stopped"));
  }

  /**
   * Start no further effect, and let a running one finish. False means that a native call is still running at the limit. Its
   * marker stays, and the next worker settles it.
   */
  async stop(limitMs: number): Promise<boolean> {
    this.#stopping = true;
    this.wake();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), limitMs); });
    try { return await Promise.race([this.#finished.then(() => true), limit]); }
    finally {
      clearTimeout(timer);
      this.#close?.();
    }
  }

  #set(state: LoopStatus["state"], reason?: string, detail?: string) {
    if (this.#status.state === state && this.#status.reason === reason) return;
    this.#status = { state, ...(reason && { reason }), since: this.#now() };
    this.input.log(`Swarm ${this.input.fence.scope.swarmId}: kernel delivery ${state}${reason ? ` (${reason})` : ""}${detail ? `: ${detail}` : ""}`);
  }

  #pause(reason: string, detail?: string) { this.#set(blocking.has(reason) ? "blocked" : "waiting", reason, detail); }

  /** Wait up to `ms`. A wake ends only a wait that is not a retry delay. */
  async #rest(ms: number, wakeable: boolean) {
    const until = this.#now() + ms;
    while (!this.#stopping && !(wakeable && this.#woken) && this.#now() < until) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>(resolve => {
        this.#wake = resolve;
        timer = setTimeout(resolve, Math.min(until - this.#now(), 0x7fffffff));
      });
      clearTimeout(timer);
      this.#wake = undefined;
    }
  }

  async #run() {
    const retry = new Backoff(this.#now);
    while (!this.#stopping) {
      try { await this.#connected(retry); }
      catch (error) {
        const reason = reasonOf(error);
        if (this.#stopping) return;
        // An unexpected error has no reason of its own, so the log has to name it.
        this.#pause(reason, reason === "driver_loop_failed" && error instanceof Error ? error.message : undefined);
        // A newer worker has the Swarm now. This one must never take it back.
        if (reason === "stale_worker") return this.#rest(Infinity, false);
      }
      if (this.#stopping) return;
      retry.fail();
      await this.#rest(retry.until - this.#now(), false);
    }
  }

  async #connected(retry: Backoff) {
    const { fence, worker } = this.input;
    const record = await fence.read();
    if (record.phase !== "stable" || record.mode !== "kernel_primary" || record.release) throw new EffectsBlocked("fence_changed");
    const clients = await this.input.connect(this.wake);
    let attachment: DriverAttachment | undefined;
    const close = this.#close = () => {
      attachment?.revoke("driver_stopped");
      clients.driver.close();
      clients.operator.close();
    };
    try {
      if (this.#stopping) return;
      const [operator, driver] = [await clients.operator.openV03(), await clients.driver.openV03()];
      const { capabilities } = driver.session;
      if (capabilities.includes("idempotent_deliver") || capabilities.includes("idempotent_lifecycle")) {
        // The kernel would queue an uncertain item again, and this loop would send it a second time.
        throw new EffectsBlocked("invalid_driver_connection");
      }
      attachment = await new AttachmentManager(worker, fence.scope.nodeId, async () => driver, undefined, this.#now)
        .attach(fence.scope.swarmId, record.revisions.mode);
      await this.#serve(attachment, operator, driver, retry);
    } finally {
      close();
      this.#close = undefined;
    }
  }

  async #serve(attachment: DriverAttachment, operator: KernelV03Connection, driver: KernelV03Connection, retry: Backoff) {
    const { fence, gate, host } = this.input;
    const executors = {
      intent: new IntentExecutor(fence, gate, new ContentBundles(fence.root), host.intents, host.target),
      message: new MessageExecutor(fence, gate, host.messages),
    };
    const recover = async () => await executors.intent.recover(driver) || await executors.message.recover(attachment, operator) ||
      await executors.message.settleUnknown(attachment, operator);
    if (!await recover()) throw new EffectsBlocked("pending_effect");
    const kinds = { intent: new Backoff(this.#now), message: new Backoff(this.#now) };
    const reasons: Partial<Record<keyof typeof kinds, string>> = {};
    let restMs = firstRetryMs;

    while (!this.#stopping) {
      attachment.assertLive();
      this.#woken = false;
      const { record, providers, intents } = await attachment.request("swarm.status", { swarm_id: attachment.swarmId });
      // Anyone may read the status, so an idle loop would not notice otherwise that another worker has replaced it.
      if (record.driver_epoch !== attachment.driverEpoch) throw new EffectsBlocked("epoch_advanced");
      const work = { intent: intents.pending > 0, message: providers.some(provider => provider.queued > 0) };
      for (const kind of ["intent", "message"] as const) if (!work[kind]) delete reasons[kind], kinds[kind].reset();
      const due = (["intent", "message"] as const).filter(kind => work[kind] && this.#now() >= kinds[kind].until);
      let progressed = false;
      if (due.length) {
        // The kernel decides about a free provider slot from this report.
        const sessions = await host.occupancy();
        if (sessions.length) await attachment.request("driver.occupancy", { sessions });
      }
      for (const kind of due) {
        if (this.#stopping) return;
        const step = await runEffect(executors[kind], { fence, gate, attachment, recover });
        if (step.state === "idle") continue;
        if (step.state === "blocked") throw new EffectsBlocked(step.reason);
        if (step.state === "settled") {
          delete reasons[kind];
          kinds[kind].reset();
          progressed = true;
        } else {
          reasons[kind] = step.reason;
          kinds[kind].fail();
        }
      }
      // Only a whole pass proves that the connection is of use.
      retry.reset();
      const reason = reasons.intent ?? reasons.message;
      if (reason) this.#pause(reason);
      else this.#set("running");
      if (progressed) {
        restMs = firstRetryMs;
        continue;
      }
      // Work without a lease waits for a free provider or a session. Every look at it reads all sessions, so look less often.
      restMs = this.#woken ? firstRetryMs : Math.min(idleMs, work.intent || work.message ? restMs * 2 : idleMs);
      await this.#rest(restMs, true);
    }
  }
}
