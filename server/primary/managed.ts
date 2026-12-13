import { KernelClientError, type KernelClient, type KernelV03Connection, type KernelV03Params } from "../kernel-client";
import { AttachmentManager, EffectsBlocked, sessionBindingKey } from "./attachment";
import { ContentBundles, contentDigest } from "./content-bundles";
import { assertDetached, drainManifest, type DrainHost } from "./drain";
import { DriverLoop, type DriverLoopInput } from "./driver-loop";
import type { EffectGate } from "./effect-gate";
import type { EnrolmentPorts } from "./enrolment";
import type { FenceStore } from "./fence-store";
import type { WorkerGeneration } from "./generation";
import { IntentExecutor, type IntentTarget, type NativeIntentAdapter } from "./intent-executor";
import { JournalRetention } from "./journal-retention";
import { requestReset } from "./reset";
import { runningSessions, stopMembers, type StopRequest } from "./stop";
import { PrimaryTransition } from "./transition";

export type ResetHost = {
  target: IntentTarget;
  native: NativeIntentAdapter;
};

export class ManagedPrimary {
  #resetting = false;
  #draining = false;
  #loop?: DriverLoop;
  readonly transition: PrimaryTransition;
  readonly #retention: JournalRetention;

  constructor(private readonly fence: FenceStore, private readonly gate: EffectGate, enrolment?: EnrolmentPorts) {
    this.transition = new PrimaryTransition(fence, gate, () => !this.#resetting && !this.#draining && !this.serving, enrolment);
    this.#retention = new JournalRetention(gate);
  }

  get serving() { return !!this.#loop && this.#loop.status.state !== "stopped"; }

  get loopStatus() { return this.#loop?.status; }

  /** Start the daily work of a switched Swarm. Nothing calls this before activation. */
  serve(input: Omit<DriverLoopInput, "fence" | "gate">) {
    if (this.serving) return;
    if (this.#resetting || this.#draining) throw new EffectsBlocked(this.#draining ? "drain_in_progress" : "reset_in_progress");
    this.#loop = new DriverLoop({ ...input, fence: this.fence, gate: this.gate });
    this.#loop.start();
  }

  wake() { this.#loop?.wake(); }

  /** See `DriverLoop.send`. Without a running loop, nothing can reach the kernel. */
  async send(params: KernelV03Params<"message.send">, limitMs: number) {
    if (!this.#loop || !this.serving) throw new EffectsBlocked("kernel_unavailable");
    return this.#loop.send(params, limitMs);
  }

  /** See `DriverLoop.terminate`. */
  async terminate(params: KernelV03Params<"member.terminate"> & { scope: "one" }, limitMs: number) {
    if (!this.#loop || !this.serving) throw new EffectsBlocked("kernel_unavailable");
    return this.#loop.terminate(params, limitMs);
  }

  /** For the plugin's cleanup: never longer than the limit, and without proof. */
  async stopServing(limitMs: number) { return await this.#loop?.stop(limitMs) ?? true; }

  /** Before a hand-back or a Reset: the loop has ended, and the kernel shows no attached Driver. */
  async quiesce(operator: KernelV03Connection, limitMs: number) {
    if (!await this.stopServing(limitMs)) throw new EffectsBlocked("driver_not_quiesced");
    // After a downgrade in the terminal, the kernel answers no Driver of this Swarm any more and refuses to show its status.
    await assertDetached(operator, this.fence.scope.swarmId).catch(error => {
      if (!(error instanceof KernelClientError) || error.reason !== "not_kernel_primary") throw error;
    });
  }

  async reset(operator: KernelV03Connection, driver: KernelV03Connection, worker: WorkerGeneration,
    memberId: string, host: ResetHost) {
    if (this.#resetting) throw new EffectsBlocked("reset_in_progress");
    if (this.#draining) throw new EffectsBlocked("drain_in_progress");
    if (this.serving) throw new EffectsBlocked("driver_loop_running");
    this.#resetting = true;
    try { return await this.#reset(operator, driver, worker, memberId, host); }
    finally { this.#resetting = false; }
  }

  /** Run between `begin` and `prepareHandback`. Call it again after a lost connection or with a newer worker. */
  async drain(operator: KernelV03Connection, driver: Pick<KernelClient, "openV03" | "close">, worker: WorkerGeneration,
    revision: number, host: DrainHost, signal?: AbortSignal) {
    if (this.#resetting || this.#draining) throw new EffectsBlocked(this.#draining ? "drain_in_progress" : "reset_in_progress");
    if (this.serving) throw new EffectsBlocked("driver_loop_running");
    this.#draining = true;
    try { return await drainManifest({ fence: this.fence, gate: this.gate, operator, driver, worker, revision, host, signal }); }
    finally { this.#draining = false; }
  }

  /** Allowed at any time, also while a drain, a Reset or a native effect is running. */
  stop(operator: KernelV03Connection, request: StopRequest, operationId: string) {
    return stopMembers(this.fence, operator, request, operationId);
  }

  runningSessions(operator: KernelV03Connection) { return runningSessions(this.fence, operator); }

  async #reset(operator: KernelV03Connection, driver: KernelV03Connection, worker: WorkerGeneration,
    memberId: string, host: ResetHost) {
    const fence = await this.fence.read();
    const { target, native } = host;
    const member = target.member;
    const session = member?.session;
    if (fence.phase !== "stable" || fence.mode !== "kernel_primary" || !member || !session || !member.binding ||
        member.id !== memberId || target.projectRef !== this.fence.scope.projectRef ||
        target.placementRevision !== fence.revisions.placement || target.policyRevision < fence.revisions.policy ||
        operator.signal.aborted || operator.session.principal.kind !== "operator" ||
        operator.session.nodeId !== this.fence.scope.nodeId || operator.kernelHome !== this.fence.scope.kernelHome ||
        driver.signal.aborted || driver.kernelHome !== this.fence.scope.kernelHome) throw new EffectsBlocked("target_changed");

    const original = await this.gate.pending(this.fence);
    let intentId: string | undefined;
    const executor = new IntentExecutor(this.fence, this.gate, new ContentBundles(this.fence.root), native,
      intent => intent.intent_id === intentId && intent.kind === "reset" ? target : undefined);
    if (original) {
      await executor.recover(driver);
      throw new EffectsBlocked("pending_effect");
    }

    await this.#retention.compact(this.fence, driver);
    const attachment = await this.gate.withSwarms([this.fence.scope.swarmId], async () => {
      if ((await this.fence.read()).revision !== fence.revision || await this.gate.pending(this.fence)) {
        throw new EffectsBlocked("fence_changed");
      }
      const attached = await new AttachmentManager(worker, this.fence.scope.nodeId, async () => driver)
        .attach(this.fence.scope.swarmId, fence.revisions.mode);
      await attached.checkAuthority(target.placementRevision);
      const key = contentDigest(JSON.stringify([this.fence.scope.swarmId, member.id, member.generation, sessionBindingKey(session)]));
      const reset = await requestReset(operator, {
        swarm_id: this.fence.scope.swarmId, member_id: memberId, expected_session: session,
        operation_id: `reset:${key.slice(7)}`, replay_key: `reset:${key.slice(7)}`,
      });
      if (reset.status !== "queued") throw new EffectsBlocked(reset.reason);
      intentId = reset.intentId;
      return attached;
    });
    const completion = await executor.runNext(attachment);
    if (completion.state !== "completed" || completion.intentId !== intentId || !completion.binding) {
      throw new EffectsBlocked("reset_incomplete");
    }
    return { agentId: completion.binding.agent_id };
  }
}
