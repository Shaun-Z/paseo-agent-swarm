import type { KernelV03Connection, KernelV03Params, KernelV03Result } from "../kernel-client";
import { FRAME_MAX, serializeObject } from "../kernel-client/framing";
import { EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import { consumeOfflineDowngrade } from "./downgrade";
import { OfflineDowngradeFiles } from "./downgrade-files";
import type { EffectGate } from "./effect-gate";
import type { FencePlan, FenceRecord, FenceStore } from "./fence-store";
import { readPendingNativeTransition, SettlementLane, type NativeSettlementAdapter, type SettlementItem,
  type SettlementTime } from "./settlement";

/** The reviewed binding set and operation ID are known before the kernel allocates a transition ID. */
export function transitionCommitPlanDigest(params: Omit<KernelV03Params<"swarm.mode.commit">, "transition_id">) {
  return contentDigest(serializeObject({ method: "swarm.mode.commit", params }, FRAME_MAX, true));
}

/** Compose the host fence, manifest and hand-back checks on the same gate as the Driver. */
export class PrimaryTransition {
  constructor(private readonly fence: FenceStore, private readonly gate: EffectGate,
    private readonly driverQuiesced: () => boolean) {}

  async plan(connection: KernelV03Connection, revision: number, plan: FencePlan, barrier: { closedAt: number; deadline: number }) {
    return this.#exclusive(connection, async () => {
      const local = await this.fence.read();
      if (local.revision !== revision || local.phase !== "stable") throw new EffectsBlocked("fence_changed");
      const { record, policy_revision, lineage_revision } = await connection.request("swarm.mode.get", { swarm_id: this.fence.scope.swarmId });
      const mode = record.authority === "kernel" ? "kernel_primary" : record.native_mode;
      if (record.transition || mode !== local.mode || record.mode_revision !== plan.expected.mode ||
          policy_revision !== plan.expected.policy || lineage_revision !== plan.expected.lineage ||
          record.placement_revision !== plan.expected.placement || record.driver_epoch !== plan.expected.driver ||
          record.worker_generation !== plan.expected.worker) throw new EffectsBlocked("authority_changed");
      const requested = await this.fence.advance(revision, { phase: "requested", plan });
      return this.fence.advance(requested.revision, { phase: "blocking", barrier });
    });
  }

  begin(connection: KernelV03Connection, revision: number, params: KernelV03Params<"swarm.mode.begin">) {
    return this.#exclusive(connection, async () => {
      const local = await this.fence.read();
      if (!this.driverQuiesced() || local.revision !== revision || local.phase !== "blocking") throw new EffectsBlocked("fence_changed");
      const { plan, barrier } = local;
      if (params.swarm_id !== this.fence.scope.swarmId || params.operation_id !== plan.operationId ||
          params.expected_mode_revision !== plan.expected.mode || params.expected_policy_revision !== plan.expected.policy ||
          params.expected_lineage_revision !== plan.expected.lineage || params.expected_placement_revision !== plan.expected.placement ||
          params.expected_driver_epoch !== plan.expected.driver || params.host.control_revision !== this.fence.controlRevision() ||
          params.host.control_revision !== plan.expected.control || params.host.barrier.closed_at_ms !== barrier.closedAt ||
          !params.host.barrier.workers_quiesced || Date.now() >= Math.min(barrier.deadline, plan.approvalExpiresAt) ||
          (plan.target === "kernel_primary" ? params.to !== "kernel" || params.resulting_policy_digest !== plan.policyDigest
            : params.to !== "native" || params.native_mode !== plan.target)) throw new EffectsBlocked("transition_changed");
      return connection.request("swarm.mode.begin", params);
    });
  }

  async settleNative(connection: KernelV03Connection, revision: number, begin: KernelV03Result<"swarm.mode.begin">,
    barrier: SettlementTime, items: readonly SettlementItem[], adapter: NativeSettlementAdapter, stillFenced: () => boolean,
    quiescenceProof: string) {
    this.#assertOperator(connection);
    const local = await this.fence.read();
    if (local.revision !== revision || !stillFenced() || await this.gate.pending(this.fence)) throw new EffectsBlocked("fence_changed");
    const lane = new SettlementLane(this.fence, begin.transition_id, this.gate);
    await lane.freeze(connection, begin, barrier, items);
    if (!(await lane.drain(connection, adapter, stillFenced)).complete) throw new EffectsBlocked("settlement_incomplete");
    const { manifestDigest, dispositions } = await lane.submit(connection, stillFenced);
    return this.#exclusive(connection, async () => {
      if (!stillFenced()) throw new EffectsBlocked("fence_changed");
      return this.fence.advance(revision, { phase: "settling", settlement: { manifestDigest, quiescenceProof,
        dispositions: dispositions.map(({ item_ref, kind, disposition }) => ({ itemRef: item_ref, kind, disposition })),
      } });
    });
  }

  prepareHandback(connection: KernelV03Connection, revision: number, quiescenceProof: string) {
    return this.#exclusive(connection, async () => {
      const local = await this.fence.read();
      if (local.revision !== revision || local.phase !== "blocking" || local.mode !== "kernel_primary" ||
          local.plan.target === "kernel_primary" || !this.driverQuiesced()) throw new EffectsBlocked("fence_changed");
      const { begin } = await readPendingNativeTransition(this.fence, connection, revision, "blocking");
      if (!this.driverQuiesced()) throw new EffectsBlocked("driver_not_quiesced");
      // Local dispositions are only the host's native-to-kernel settlement submissions.
      // For a downgrade, the kernel decides outcomes and records them in the hand-back.
      return this.fence.advance(revision, { phase: "settling", settlement: {
        manifestDigest: begin.manifest_digest, quiescenceProof, dispositions: [],
      } });
    });
  }

  awaitOfflineReceipt(connection: KernelV03Connection, revision: number) {
    return this.#exclusive(connection, async () => {
      const local = await this.fence.read();
      if (local.revision !== revision || local.phase !== "settling" || local.mode !== "kernel_primary" ||
          local.plan.target === "kernel_primary" || !this.driverQuiesced()) throw new EffectsBlocked("fence_changed");
      await readPendingNativeTransition(this.fence, connection, revision);
      return this.fence.advance(revision, { phase: "awaiting_receipt" });
    });
  }

  commit(connection: KernelV03Connection, revision: number, params: KernelV03Params<"swarm.mode.commit">) {
    return this.#exclusive(connection, async () => {
      const local = await this.fence.read();
      const { transition_id, ...reviewed } = params;
      const paramsDigest = contentDigest(serializeObject({ method: "swarm.mode.commit", params }, FRAME_MAX, true));
      if (local.revision !== revision || (local.phase !== "settling" && local.phase !== "awaiting_receipt") ||
          local.plan.operationId !== params.operation_id || local.plan.expected.control !== this.fence.controlRevision() ||
          local.plan.paramsDigest !== transitionCommitPlanDigest(reviewed) ||
          (local.phase === "awaiting_receipt" &&
            (local.commitRequest?.transitionId !== transition_id || local.commitRequest.paramsDigest !== paramsDigest))) {
        throw new EffectsBlocked("fence_changed");
      }
      if (local.plan.target !== "kernel_primary") {
        const verified = await readPendingNativeTransition(this.fence, connection, revision);
        if (verified.begin.transition_id !== params.transition_id) throw new EffectsBlocked("transition_changed");
      } else {
        const { record } = await connection.request("swarm.mode.get", { swarm_id: this.fence.scope.swarmId });
        if (record.transition?.phase !== "fencing_in" || record.transition.transition_id !== params.transition_id ||
            record.transition.operation_id !== local.plan.operationId) throw new EffectsBlocked("transition_changed");
      }
      // Persist the original operation before asking the kernel. Read its committed receipt
      // on a later connection if the reply is lost.
      if (local.phase === "settling") {
        await this.fence.advance(revision, { phase: "awaiting_receipt", commitRequest: { transitionId: transition_id, paramsDigest } });
      }
      await connection.request("swarm.mode.commit", params);
      return this.fence.recover(connection);
    });
  }

  readManifest(connection: KernelV03Connection, revision: number) {
    return this.#exclusive(connection, () => readPendingNativeTransition(this.fence, connection, revision));
  }

  recover(connection: KernelV03Connection) {
    return this.#exclusive(connection, () => this.fence.recover(connection));
  }

  finish(connection: KernelV03Connection, revision: number,
    verifyMirror: (record: Readonly<Extract<FenceRecord, { phase: "reconciling" }>>) => Promise<boolean>) {
    return this.#exclusive(connection, () => this.fence.finish(revision, connection, verifyMirror));
  }

  offline(connection: KernelV03Connection, revision: number, request: unknown) {
    // The awaiting-receipt fence closes admission. This callback verifies our
    // own Driver path has no in-flight Reset. It makes no claim about Paseo sessions.
    return this.#exclusive(connection, () => consumeOfflineDowngrade(this.fence, revision, request, async () => this.driverQuiesced(),
      new OfflineDowngradeFiles(this.fence, connection.session.principal.id)));
  }

  #assertOperator(connection: KernelV03Connection) {
    if (connection.signal.aborted || connection.session.version !== "0.3" ||
        connection.session.principal.kind !== "operator" || connection.session.nodeId !== this.fence.scope.nodeId ||
        connection.kernelHome !== this.fence.scope.kernelHome) throw new EffectsBlocked("invalid_operator_connection");
  }

  #exclusive<T>(connection: KernelV03Connection, work: () => Promise<T>) {
    this.#assertOperator(connection);
    return this.gate.withSwarms([this.fence.scope.swarmId], async () => {
      this.#assertOperator(connection);
      if (await this.gate.pending(this.fence)) throw new EffectsBlocked("pending_effect");
      return work();
    });
  }
}
