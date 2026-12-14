import type { KernelClient, KernelV03Connection, KernelV03Params, KernelV03Result } from "../kernel-client";
import { KernelClientError } from "../kernel-client";
import { AttachmentManager, CredentialRejected, EffectsBlocked, openAs, type DriverAttachment } from "./attachment";
import { ContentBundles } from "./content-bundles";
import { memberRows, type DrainHost, type Members } from "./drain";
import type { EffectGate } from "./effect-gate";
import { recoverEffect, runEffect } from "./effect-step";
import type { FenceStore } from "./fence-store";
import type { WorkerGeneration } from "./generation";
import { IntentExecutor } from "./intent-executor";
import { MessageExecutor } from "./message-executor";
import { committedStop, unanswered } from "./stop";

type Client = Pick<KernelClient, "openV03" | "close">;
/** `waiting` tries again by itself. `blocked` does too, but usually needs somebody or something else to change first. */
export type LoopStatus = { state: "connecting" | "running" | "waiting" | "blocked" | "stopped"; reason?: string; since: number };
export type DriverLoopInput = {
  fence: FenceStore; gate: EffectGate; worker: WorkerGeneration; host: DrainHost;
  /** Fresh clients for every connection. `wake` belongs to the Driver client's events. */
  connect(wake: () => void): Promise<{ operator: Client; driver: Client }>;
  /** Work that must not run beside an effect, such as reloading a session. Called when the kernel has nothing to do. */
  maintain?(attachment: DriverAttachment): Promise<unknown>;
  /** Tell the user and the members what they have to know of the last status. Called after every pass without an effect. */
  notice?(seen: { members: Members; queued: number }): Promise<unknown>;
  /** One line for each change of state, never for each attempt. */
  log(line: string): void;
  now?: () => number;
};

const idleMs = 5_000;
const firstRetryMs = 1_000;
const maximumRetryMs = 30_000;
const sendRetryMs = 250;
/** So many looks in a row that only find messages for a session that reloads come quickly. Then the wait grows as for any other refusal. */
const quickLooks = 6;
/** These do not pass with time alone. */
const blocking = new Set(["pending_effect", "outcome_unknown", "unresolved_effect", "fence_changed", "authority_changed", "stale_worker",
  "invalid_driver_connection", "credential_rejected", "release_pending", "release_owner_unknown"]);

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
  fail(maximumMs = maximumRetryMs) {
    this.#delay = Math.min(maximumMs, this.#delay * 2 || firstRetryMs);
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
  #attachment?: DriverAttachment;
  /** Why the last `maintain` failed. Each reason is logged once, until a pass works again. */
  #maintainFailed?: string;
  #noticeFailed?: string;
  readonly #onAttached = new Set<() => void>();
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

  /**
   * Give a member's message to the kernel, which takes it only from the attached connection. After a lost answer this asks
   * again with the same idempotency key, so it never makes a second message. `outcome_unknown` means that the kernel may have
   * the message. Every other error means that it does not.
   */
  async send(params: KernelV03Params<"message.send">, limitMs: number) {
    const admitted = await this.#ask("message.send", params, limitMs);
    this.wake();
    return admitted;
  }

  /** End a member for another member. `outcome_unknown` means that it may have ended: ask again with the same operation ID. */
  async terminate(params: KernelV03Params<"member.terminate"> & { scope: "one" }, limitMs: number) {
    const ended = await this.#ask("member.terminate", params, limitMs, async attachment => {
      const found = await attachment.request("operation.lookup", { method: "member.terminate", operation_id: params.operation_id });
      return committedStop(found, params);
    });
    this.wake();
    return ended;
  }

  async #ask<M extends "message.send" | "member.terminate">(method: M, params: KernelV03Params<M>, limitMs: number,
    committed?: (attachment: DriverAttachment) => Promise<KernelV03Result<M> | undefined>): Promise<KernelV03Result<M>> {
    const until = this.#now() + limitMs;
    let mayHaveIt = false;
    for (;;) {
      const attachment = await this.#attached(until);
      if (!attachment) throw new EffectsBlocked(mayHaveIt ? "outcome_unknown" : "kernel_unavailable");
      try { return await attachment.request(method, params); }
      catch (error) {
        if (error instanceof KernelClientError && !unanswered.has(error.code)) {
          if (!mayHaveIt) throw error;
          // The kernel can check the session, the grants and an open switch before it looks for a repeated request (SPEC §7.1).
          // So a refusal says nothing about an earlier request without an answer.
          const earlier = await committed?.(attachment).catch(() => undefined);
          if (earlier) return earlier;
          throw new EffectsBlocked("outcome_unknown");
        }
        // Also when the attachment was lost: that can happen after the kernel answered.
        mayHaveIt = true;
        await new Promise(resolve => setTimeout(resolve, Math.min(sendRetryMs, Math.max(0, until - this.#now()))));
      }
    }
  }

  /** The live attachment, or undefined if there is none before `until`. */
  async #attached(until: number) {
    while (!this.#stopping && this.#now() < until) {
      if (this.#attachment && !this.#attachment.signal.aborted) return this.#attachment;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let attached!: () => void;
      await new Promise<void>(resolve => {
        this.#onAttached.add(attached = resolve);
        timer = setTimeout(resolve, until - this.#now());
      });
      clearTimeout(timer);
      this.#onAttached.delete(attached);
    }
  }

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

  /** A failure here is never worth the connection: the next pass tries again, and messages go on. */
  async #maintain(attachment: DriverAttachment) {
    try {
      await this.input.maintain?.(attachment);
      this.#maintainFailed = undefined;
    } catch (error) {
      // The loop itself reports a connection that is gone.
      if (attachment.signal.aborted) return;
      const reason = reasonOf(error);
      const cause = reason === "driver_loop_failed" ? String(error).replace(/\s+/g, " ").slice(0, 300) : reason;
      if (this.#maintainFailed !== cause) this.input.log(`Swarm ${this.input.fence.scope.swarmId}: the open session reloads cannot be checked (${cause})`);
      this.#maintainFailed = cause;
    }
  }

  /** A notice that fails is late, and nothing else. */
  async #notice(seen: { members: Members; queued: number }) {
    try {
      await this.input.notice?.(seen);
      this.#noticeFailed = undefined;
    } catch (error) {
      const cause = String(error).replace(/\s+/g, " ").slice(0, 300);
      if (this.#noticeFailed !== cause) this.input.log(`Swarm ${this.input.fence.scope.swarmId}: notices are late (${cause})`);
      this.#noticeFailed = cause;
    }
  }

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
        this.#pause(reason, error instanceof CredentialRejected ? `${error.role} token`
          : reason === "driver_loop_failed" && error instanceof Error ? error.message : undefined);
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
      const [operator, driver] = [await openAs("operator", clients.operator), await openAs("driver", clients.driver)];
      const { capabilities } = driver.session;
      if (capabilities.includes("idempotent_deliver") || capabilities.includes("idempotent_lifecycle")) {
        // The kernel would queue an uncertain item again, and this loop would send it a second time.
        throw new EffectsBlocked("invalid_driver_connection");
      }
      attachment = await new AttachmentManager(worker, fence.scope.nodeId, async () => driver, undefined, this.#now)
        .attach(fence.scope.swarmId, record.revisions.mode);
      this.#attachment = attachment;
      for (const attached of this.#onAttached) attached();
      await this.#serve(attachment, operator, driver, retry);
    } finally {
      close();
      this.#close = this.#attachment = undefined;
    }
  }

  async #serve(attachment: DriverAttachment, operator: KernelV03Connection, driver: KernelV03Connection, retry: Backoff) {
    const { fence, gate, host } = this.input;
    const executors = {
      intent: new IntentExecutor(fence, gate, new ContentBundles(fence.root), host.intents, host.target),
      message: new MessageExecutor(fence, gate, host.messages),
    };
    const recover = () => recoverEffect({ intents: executors.intent, messages: executors.message, attachment, driver, operator });
    if (!await recover()) throw new EffectsBlocked("pending_effect");
    const kinds = { intent: new Backoff(this.#now), message: new Backoff(this.#now) };
    const reasons: Partial<Record<keyof typeof kinds, string>> = {};
    let restMs = firstRetryMs, heldLooks = 0;

    while (!this.#stopping) {
      attachment.assertLive();
      this.#woken = false;
      const status = await attachment.request("swarm.status", { swarm_id: attachment.swarmId });
      const { record, providers, intents } = status;
      // Anyone may read the status, so an idle loop would not notice otherwise that another worker has replaced it.
      if (record.driver_epoch !== attachment.driverEpoch) throw new EffectsBlocked("epoch_advanced");
      const members = attachment.availability ? await memberRows(attachment.swarmId, params => attachment.request("swarm.status", params), status) : [];
      // Nothing can be done for a member that cannot work. While the kernel tests one, its messages are work.
      const held = members.reduce((sum, { availability }) => sum + (availability?.state === "unavailable" ? availability.held : 0), 0);
      const queued = providers.reduce((sum, row) => sum + row.queued, 0);
      const work = { intent: intents.pending > 0, message: queued > held };
      for (const kind of ["intent", "message"] as const) if (!work[kind]) delete reasons[kind], kinds[kind].reset();
      const due = (["intent", "message"] as const).filter(kind => work[kind] && this.#now() >= kinds[kind].until);
      let progressed = false;
      // The kernel decides about a free provider slot from this report.
      let sessions = due.length ? await host.occupancy() : [];
      // It has to know of a failed turn before it hears that the session is idle, also when nothing is due.
      if (host.availability && attachment.availability) sessions = await host.availability(attachment, members, sessions, this.#now());
      if (sessions.length) await attachment.request("driver.occupancy", { sessions });
      for (const kind of due) {
        if (this.#stopping) return;
        const step = await runEffect(executors[kind], { fence, gate, attachment, recover });
        if (step.state === "idle") continue;
        if (step.state === "blocked") throw new EffectsBlocked(step.reason);
        if (step.state === "settled") {
          delete reasons[kind];
          kinds[kind].reset();
          if (kind === "message") heldLooks = 0;
          progressed = true;
        } else {
          reasons[kind] = step.reason;
          // Only one session is closed, so a message for another one must not wait long.
          kinds[kind].fail(step.reason === "session_reloading" && heldLooks++ < quickLooks ? idleMs : undefined);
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
      if (this.#stopping) return;
      await this.#maintain(attachment);
      await this.#notice({ members, queued });
      // Work without a lease waits for a free provider or a session. Every look at it reads all sessions, so look less often.
      restMs = this.#woken ? firstRetryMs : Math.min(idleMs, work.intent || work.message ? restMs * 2 : idleMs);
      await this.#rest(restMs, true);
    }
  }
}
