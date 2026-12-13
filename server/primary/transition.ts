import { KernelClientError, type KernelV03Connection, type KernelV03Params, type KernelV03Result } from "../kernel-client";
import { FRAME_MAX, serializeObject } from "../kernel-client/framing";
import { wireV03 } from "../kernel-client/wire-v03";
import { EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import { saveDefinitionCopy } from "./definition-copies";
import { consumeOfflineDowngrade, consumeUnplannedDowngrade, offlineReceipt, readOfflineSavedRecord, saveOfflineRecord } from "./downgrade";
import { OfflineDowngradeFiles } from "./downgrade-files";
import type { EffectGate } from "./effect-gate";
import { assertNativeReady, readMovedWorkspace, SwitchRefused, type EnrolmentPorts, type NativeReader, type RowWrite } from "./enrolment";
import { maximumNativeSeq, switchOutcome, type FencePlan, type FenceRecord, type FenceStore } from "./fence-store";
import { finishImportedMembers, saveImportedMembers } from "./generated-sessions";
import { consumeOnlineHandback } from "./online-handback";
import { readPendingNativeTransition, SettlementLane, type NativeSettlementAdapter, type SettlementItem,
  type SettlementTime } from "./settlement";
import { canonical, PackageResearchTeamSchema, ResearchTeamSchema } from "../../shared/research-team";
import { swarmPackageDirectory } from "../../shared/swarm-paths";
import type { Enrolment } from "../shadow/control-store";
import { projectSpawnPolicy } from "../shadow/policy";
import { parseTeamConfig } from "../team-config";

/** The reviewed binding set and operation ID are known before the kernel allocates a transition ID. */
export function transitionCommitPlanDigest(params: Omit<KernelV03Params<"swarm.mode.commit">, "transition_id">) {
  return contentDigest(serializeObject({ method: "swarm.mode.commit", params }, FRAME_MAX, true));
}

// These client-side failures do not show whether the kernel received or committed the request.
const unanswered = new Set(["kernel_unavailable", "request_timeout", "client_closed", "protocol_error", "internal"]);
const refused = (error: unknown) => error instanceof KernelClientError && !unanswered.has(error.code);

/**
 * A window that already confirmed a live settings update may still push it, and gives up after 15 seconds.
 * Nothing new can start once the row is protected, so begin waits this long after that.
 */
export const nativeQuietMs = 30_000;

class DefinitionChanged extends EffectsBlocked {
  constructor() {
    super("definition_changed");
    this.message = "The definition changed since the accepted baseline. Accept a new baseline, then start the switch again.";
  }
}

class MessageNumbersRefused extends EffectsBlocked {
  constructor(reason: "message_numbers_unreadable" | "message_numbers_exhausted" | "message_numbers_changed", cause?: unknown) {
    super(reason);
    this.cause = cause;
    this.message = {
      message_numbers_unreadable: "The message numbers of this Swarm cannot be read from feed.jsonl or the message queue. Make both readable, then start the switch again.",
      message_numbers_exhausted: `This Swarm has used message numbers above ${maximumNativeSeq}, and the kernel accepts no higher one. It cannot be switched.`,
      message_numbers_changed: "The message numbers of this Swarm changed after the switch was reviewed. Abort the switch, then start it again.",
    }[reason];
  }
}

type AboveLimit = ReturnType<typeof projectSpawnPolicy>["aboveLimit"];
/** The kernel would refuse or limit spawns differently from this definition. The user repairs it before the switch. */
export class SpawnPolicyRefused extends EffectsBlocked {
  constructor(readonly aboveLimit: AboveLimit = []) {
    super(aboveLimit.length ? "spawn_policy_limit" : "spawn_policy_outdated");
    this.message = aboveLimit.length
      ? `The kernel cannot hold these spawn settings: ${aboveLimit.map(({ setting, value, limit }) =>
        `spawnPolicy.${setting} is ${value}, and the kernel allows at most ${limit}`).join("; ")}. Lower them, accept a new baseline, then start the switch again.`
      : "The accepted baseline does not contain the current spawn settings. Accept a new baseline, then start the switch again.";
  }
}

/**
 * An accepted definition can still lack its spawn settings in the kernel: they are above a limit, or an older plugin sent it.
 * Without `accepted`, this checks only the limits.
 */
export function assertSpawnPolicy(file: string, text: string, accepted?: KernelV03Result<"policy.get">["policy"]) {
  let projected: ReturnType<typeof projectSpawnPolicy>;
  try { projected = projectSpawnPolicy((swarmPackageDirectory(file) ? PackageResearchTeamSchema : ResearchTeamSchema).parse(parseTeamConfig(file, text))); }
  catch { throw new EffectsBlocked("native_unverified"); }
  if (projected.aboveLimit.length) throw new SpawnPolicyRefused(projected.aboveLimit);
  if (accepted && canonical(accepted.spawn_policy ?? null) !== canonical(projected.spawnPolicy)) throw new SpawnPolicyRefused();
}

/** The highest native message number, if the kernel can continue after it. */
export async function assertNativeSeq(native: Pick<NativeReader, "lastSeq">, row: Readonly<Enrolment>) {
  const last = await native.lastSeq(row).catch(error => { throw new MessageNumbersRefused("message_numbers_unreadable", error); });
  if (last > maximumNativeSeq) throw new MessageNumbersRefused("message_numbers_exhausted");
  return last;
}

/** Compose the host fence, manifest and hand-back checks on the same gate as the Driver. */
export class PrimaryTransition {
  // Only this process knows when it witnessed the protection. A restart waits in full again.
  #quietFrom?: number;

  constructor(private readonly fence: FenceStore, private readonly gate: EffectGate,
    private readonly driverQuiesced: () => boolean, private readonly enrolment?: EnrolmentPorts) {}

  /** Call this once the protected row is witnessed. `restart` is for a row that was protected just now. */
  startQuietPeriod(restart = false) {
    const now = this.#ports().native.now();
    return this.#quietFrom = restart ? now : this.#quietFrom ?? now;
  }

  /** How long begin would still refuse. No lock is held meanwhile, and the local preflight can be cancelled. */
  quietRemaining() {
    return Math.max(0, this.startQuietPeriod() + nativeQuietMs - this.#ports().native.now());
  }

  /**
   * The number for `plan.lastNativeSeq` and `last_native_seq`. Read it once the row is protected, because only then does
   * it stay the same, and before the human approves begin, because the approval covers it.
   */
  async lastNativeSeq() {
    const row = await this.#assertPlacement();
    return this.#ports().native.exclusive(row, () => this.#readLastSeq(row));
  }

  /**
   * Everything that begin names about the native side, read in one exclusive section. The protected row keeps it from
   * changing afterwards.
   */
  async freezeNative<T>(read: (row: Readonly<Enrolment>) => Promise<T>) {
    const row = await this.#assertPlacement();
    return this.#ports().native.exclusive(row, async () => ({ row, lastNativeSeq: await this.#readLastSeq(row), frozen: await read(row) }));
  }

  #readLastSeq(row: Readonly<Enrolment>) { return assertNativeSeq(this.#ports().native, row); }

  async #assertLastSeq(row: Readonly<Enrolment>, plan: FencePlan) {
    if (await this.#readLastSeq(row) !== plan.lastNativeSeq) throw new MessageNumbersRefused("message_numbers_changed");
  }

  async plan(connection: KernelV03Connection, revision: number, plan: FencePlan, barrier: { closedAt: number; deadline: number }) {
    return this.#exclusive(connection, async () => {
      const local = await this.#local(connection, revision);
      if (local.phase !== "stable" || local.release) throw new EffectsBlocked("fence_changed");
      const { row } = await this.fence.enrolment();
      const { record, policy_revision, lineage_revision } = await connection.request("swarm.mode.get", { swarm_id: this.fence.scope.swarmId });
      const primary = local.mode === "kernel_primary";
      // `native_mode` is only the last recorded switch. The enrolment holds the local Off/Shadow selection.
      if (record.transition || (record.authority === "kernel") !== primary ||
          (primary && (record.placement?.project_ref !== row.projectId || record.placement.workspace_ref !== row.workspaceId)) ||
          record.mode_revision !== plan.expected.mode ||
          policy_revision !== plan.expected.policy || lineage_revision !== plan.expected.lineage ||
          record.placement_revision !== plan.expected.placement || record.driver_epoch !== plan.expected.driver ||
          record.worker_generation !== plan.expected.worker) throw new EffectsBlocked("authority_changed");
      if ((plan.lastNativeSeq === undefined) !== primary) throw new EffectsBlocked("transition_changed");
      if (primary) {
        // The kernel holds this digest exact from begin to commit.
        if ((await connection.request("policy.get", { swarm_id: this.fence.scope.swarmId })).digest !== plan.policyDigest) {
          throw new EffectsBlocked("authority_changed");
        }
      } else {
        await this.#assertPlacement();
        this.startQuietPeriod();
      }
      const requested = await this.fence.advance(revision, { phase: "requested", plan, operatorId: connection.session.principal.id });
      return this.fence.advance(requested.revision, { phase: "blocking", barrier });
    });
  }

  begin(connection: KernelV03Connection, revision: number, params: KernelV03Params<"swarm.mode.begin">) {
    return this.#exclusive(connection, async () => {
      const local = await this.#local(connection, revision);
      if (!this.driverQuiesced() || local.phase !== "blocking") throw new EffectsBlocked("fence_changed");
      const { plan, barrier } = local;
      if (params.swarm_id !== this.fence.scope.swarmId || params.operation_id !== plan.operationId ||
          params.expected_mode_revision !== plan.expected.mode || params.expected_policy_revision !== plan.expected.policy ||
          params.expected_lineage_revision !== plan.expected.lineage || params.expected_placement_revision !== plan.expected.placement ||
          params.expected_driver_epoch !== plan.expected.driver || params.host.control_revision !== plan.expected.control ||
          params.host.barrier.closed_at_ms !== barrier.closedAt || params.last_native_seq !== plan.lastNativeSeq ||
          !params.host.barrier.workers_quiesced || Date.now() >= Math.min(barrier.deadline, plan.approvalExpiresAt) ||
          (plan.target === "kernel_primary" ? params.to !== "kernel" || params.resulting_policy_digest !== plan.policyDigest
            : params.to !== "native" || params.native_mode !== plan.target)) throw new EffectsBlocked("transition_changed");
      const cutover = plan.target === "kernel_primary";
      const row = cutover ? await this.#assertPlacement() : (await this.fence.enrolment()).row;
      if (cutover && (params.placement?.project_ref !== row.projectId || params.placement.workspace_ref !== row.workspaceId)) {
        throw new EffectsBlocked("transition_changed");
      }
      // This process may still hold the request, or an earlier one may have committed it.
      // Only the same begin can continue from there, whatever changed since.
      if (!await this.fence.mayHaveBegun(plan.operationId, connection.session.instanceId) &&
          !await this.#beginReceipt(connection, plan.operationId)) {
        if (cutover && this.quietRemaining() > 0) throw new EffectsBlocked("quiet_period");
        const { native, mirror, review } = this.#ports();
        return native.exclusive(row, async () => {
          if (cutover) {
            await assertNativeReady(native, row, "pending and settings");
            await this.#acceptedDefinition(connection, row);
            await this.#assertLastSeq(row, plan);
            // Last, because the checks above explain their reason better. This one also finds what only the host knows.
            const { index, row: current } = await this.fence.enrolment();
            const reasons = await review(index, current);
            if (reasons.length) throw new SwitchRefused(reasons);
          } else await mirror.check(this.fence, connection, row);
          return this.#begin(connection, revision, params);
        });
      }
      return this.#begin(connection, revision, params);
    });
  }

  /** Find before the approval what would stop a hand-back. The kernel stays in charge, and `begin` repeats this. */
  async checkHandback(connection: KernelV03Connection) {
    this.#assertOperator(connection);
    const { row } = await this.fence.enrolment();
    await this.#ports().mirror.check(this.fence, connection, row);
    return row;
  }

  /** The definition file must still be the exact text whose policy the kernel holds, including its spawn settings. */
  async #acceptedDefinition(connection: KernelV03Connection, row: Readonly<Enrolment>) {
    const { digest, policy, revision } = await connection.request("policy.get", { swarm_id: this.fence.scope.swarmId });
    const text = await this.#definition(row);
    if (contentDigest(text) !== digest) throw new DefinitionChanged();
    assertSpawnPolicy(row.definition, text, policy);
    return { policy, revision, text };
  }

  async #definition(row: Readonly<Enrolment>) {
    try { return await this.#ports().native.definition(row); }
    catch { throw new EffectsBlocked("native_unverified"); }
  }

  async #begin(connection: KernelV03Connection, revision: number, params: KernelV03Params<"swarm.mode.begin">) {
    const { instanceId } = connection.session;
    const first = await this.fence.recordBegin(params.operation_id, instanceId);
    await this.#local(connection, revision);
    try { return await connection.request("swarm.mode.begin", params); }
    catch (error) {
      if (first && refused(error)) await this.fence.forgetBegin(params.operation_id, instanceId);
      throw error;
    }
  }

  async settleNative(connection: KernelV03Connection, revision: number, begin: KernelV03Result<"swarm.mode.begin">,
    answered: SettlementTime, items: readonly SettlementItem[], adapter: NativeSettlementAdapter, stillFenced: () => boolean,
    quiescenceProof: string) {
    this.#assertOperator(connection);
    await this.#local(connection, revision);
    if (!stillFenced() || await this.gate.pending(this.fence)) throw new EffectsBlocked("fence_changed");
    const lane = new SettlementLane(this.fence, begin.transition_id, this.gate);
    await lane.freeze(connection, begin, answered, items);
    if (!(await lane.drain(connection, adapter, stillFenced)).complete) throw new EffectsBlocked("settlement_incomplete");
    const { manifestDigest, dispositions } = await lane.submit(connection, stillFenced);
    return this.#exclusive(connection, async () => {
      await this.#local(connection, revision);
      if (!stillFenced()) throw new EffectsBlocked("fence_changed");
      return this.fence.advance(revision, { phase: "settling", settlement: { manifestDigest, quiescenceProof,
        dispositions: dispositions.map(({ item_ref, kind, disposition }) => ({ itemRef: item_ref, kind, disposition })),
      } });
    });
  }

  /** The durable outcome of every frozen item of a switch, for the native records and the user. */
  settledItems(connection: KernelV03Connection, transitionId: string) {
    this.#assertOperator(connection);
    return new SettlementLane(this.fence, transitionId, this.gate).outcomes(connection);
  }

  /** The answer to begin, if the kernel has one. */
  beginReceipt(connection: KernelV03Connection, operationId: string) {
    this.#assertOperator(connection);
    return this.#beginReceipt(connection, operationId);
  }

  prepareHandback(connection: KernelV03Connection, revision: number, quiescenceProof: string) {
    return this.#exclusive(connection, async () => {
      const local = await this.#local(connection, revision);
      if (local.phase !== "blocking" || local.mode !== "kernel_primary" ||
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
      const local = await this.#local(connection, revision);
      if (local.phase !== "settling" || local.mode !== "kernel_primary" ||
          local.plan.target === "kernel_primary" || !this.driverQuiesced()) throw new EffectsBlocked("fence_changed");
      await readPendingNativeTransition(this.fence, connection, revision);
      return this.fence.advance(revision, { phase: "awaiting_receipt" });
    });
  }

  commit(connection: KernelV03Connection, revision: number, params: KernelV03Params<"swarm.mode.commit">) {
    return this.#exclusive(connection, async () => {
      const local = await this.#local(connection, revision);
      const { transition_id, ...reviewed } = params;
      const paramsDigest = contentDigest(serializeObject({ method: "swarm.mode.commit", params }, FRAME_MAX, true));
      if ((local.phase !== "settling" && local.phase !== "awaiting_receipt") ||
          local.plan.operationId !== params.operation_id ||
          local.plan.paramsDigest !== transitionCommitPlanDigest(reviewed) ||
          (local.phase === "awaiting_receipt" &&
            (local.commitRequest?.transitionId !== transition_id || local.commitRequest.paramsDigest !== paramsDigest))) {
        throw new EffectsBlocked("fence_changed");
      }
      let drainDeadline: number | undefined;
      if (local.plan.target !== "kernel_primary") {
        const verified = await readPendingNativeTransition(this.fence, connection, revision);
        if (verified.begin.transition_id !== params.transition_id) throw new EffectsBlocked("transition_changed");
        drainDeadline = verified.begin.drain_deadline_ms;
      } else {
        const { record } = await connection.request("swarm.mode.get", { swarm_id: this.fence.scope.swarmId });
        if (record.transition?.phase !== "fencing_in" || record.transition.transition_id !== params.transition_id ||
            record.transition.operation_id !== local.plan.operationId) throw new EffectsBlocked("transition_changed");
        // A later hand-back compares the file with this copy, so no cutover may commit without it.
        const { row } = await this.fence.enrolment();
        await this.#ports().native.exclusive(row, async () => {
          await this.#assertLastSeq(row, local.plan);
          const { policy, revision: policyRevision, text } = await this.#acceptedDefinition(connection, row);
          await saveDefinitionCopy(this.fence, { revision: policyRevision, file: row.definition,
            origin: { kind: "cutover", operationId: params.operation_id } }, text);
          // A member that is missing from a later record was terminated only if it is in this list.
          await saveImportedMembers(this.fence, params.operation_id, policy.members.filter(member => member.parent_member_id)
            .map(({ member_id }) => {
              const agentId = params.bindings?.find(item => item.member_id === member_id)?.binding.agent_id;
              return { memberId: member_id, ...(agentId && { agentId }) };
            }));
          if (await this.#definition(row) !== text) throw new DefinitionChanged();
        });
      }
      // Persist the original operation before asking the kernel. Read its committed receipt
      // on a later connection if the reply is lost.
      if (local.phase === "settling") {
        await this.fence.advance(revision, { phase: "awaiting_receipt", commitRequest: { transitionId: transition_id, paramsDigest } });
      }
      await this.#local(connection, local.phase === "settling" ? revision + 1 : revision);
      if (drainDeadline !== undefined && Date.now() < drainDeadline &&
          (await connection.request("swarm.status", { swarm_id: this.fence.scope.swarmId })).attached) {
        // A worker in another process may have read the fence before it left `blocking`. Every worker attaches before it
        // reads, so the kernel still shows that one here. The deadline only ends this wait: claims expire before a native
        // call starts, so a call may still be running after it. Quiescence of another worker needs its own proof.
        throw new EffectsBlocked("driver_not_quiesced");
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

  /** Verify, save and consume the record of an online hand-back. The result is the source for the native mirror. */
  consumeHandback(connection: KernelV03Connection, revision: number) {
    return this.#exclusive(connection, async () => {
      await this.#local(connection, revision);
      return consumeOnlineHandback(this.fence, connection, revision);
    });
  }

  finish(connection: KernelV03Connection, revision: number,
    verifyMirror: (record: Readonly<Extract<FenceRecord, { phase: "reconciling" }>>) => Promise<boolean>) {
    return this.#exclusive(connection, async () => {
      let local = await this.#local(connection, revision);
      let verify = verifyMirror;
      if (local.phase === "reconciling") {
        if (local.plan.target !== "kernel_primary") {
          const { mirror, native } = this.#ports();
          // A retry repeats the same consume, so the mirror is never checked before consumption has succeeded.
          const record = "result" in local.receipt ? await consumeOnlineHandback(this.fence, connection, local.revision)
            : await readOfflineSavedRecord(this.fence, local.receipt.offline);
          const { row } = await this.fence.enrolment();
          const { policyDigest } = local.plan;
          // The native path is still closed for everyone else. It opens only with `#release` below.
          await native.exclusive(row, () => mirror.apply(this.fence, row, record, policyDigest));
          verify = async current => await mirror.verify(this.fence, record) && await verifyMirror(current);
          if (!local.publication) local = await this.fence.declarePublication(local.revision, connection, verify);
          if (local.publication?.select) await this.#publish(connection, local, local.publication.select);
        } else {
          await finishImportedMembers(this.fence, local.plan.operationId, local.plan.expected.policy,
            async () => (await connection.request("lineage.get", { swarm_id: this.fence.scope.swarmId })).members);
        }
        local = await this.fence.finish(local.revision, connection, verify);
      }
      return this.#release(connection, local);
    });
  }

  /** Close the kernel transition. Local admission stays closed until `cancel` verifies the result. */
  abort(connection: KernelV03Connection, revision: number, reason: string) {
    return this.#exclusive(connection, async () => {
      // The row may have changed. Its Operator can still close the kernel side.
      const local = await this.fence.inspect();
      if (local.revision !== revision || !("plan" in local) || local.phase === "reconciling" ||
          local.binding?.operatorId !== connection.session.principal.id) throw new EffectsBlocked("fence_changed");
      const { operationId, expected } = local.plan;
      const swarm = { swarm_id: this.fence.scope.swarmId };
      const { record } = await connection.request("swarm.mode.get", swarm);
      const begin = await this.#beginReceipt(connection, operationId);
      if (record.mode_revision !== expected.mode || !begin) throw new EffectsBlocked("transition_changed");
      if (record.transition) {
        if (record.transition.transition_id !== begin.transition_id) throw new EffectsBlocked("transition_changed");
        await connection.request("swarm.mode.abort", { transition_id: begin.transition_id,
          operation_id: `abort:${contentDigest(operationId).slice(7)}`, reason });
      }
      const after = await connection.request("swarm.mode.get", swarm);
      if (after.record.transition || after.record.mode_revision !== expected.mode ||
          after.record.authority !== record.authority) throw new EffectsBlocked("transition_changed");
    });
  }

  /** Reopen a switch only after proving that the kernel authority did not change and cannot change from this operation. */
  cancel(connection: KernelV03Connection, revision: number) {
    return this.#exclusive(connection, async () => this.#cancel(connection, await this.#local(connection, revision)));
  }

  async #cancel(connection: KernelV03Connection, local: FenceRecord) {
    if (local.phase === "reconciling") throw new EffectsBlocked("fence_changed");
    if (local.phase === "stable" && local.release) return this.#release(connection, local);
    const primary = local.mode === "kernel_primary";
    if (!primary) this.#ports();

    const expected = "plan" in local ? local.plan.expected : local.revisions;
    const swarm = { swarm_id: this.fence.scope.swarmId };
    if ("plan" in local && local.phase !== "requested" && !await this.#beginReceipt(connection, local.plan.operationId) &&
        await this.fence.mayHaveBegun(local.plan.operationId, connection.session.instanceId)) {
      // This kernel process may still hold the request. Retry the same begin and then abort it.
      throw new EffectsBlocked("begin_unresolved");
    }
    // Read authority after the receipt lookup so a late begin cannot fall between the two.
    const { record } = await connection.request("swarm.mode.get", swarm);
    // While the kernel is in charge, it alone moves the Swarm. Such a move also outlives an aborted hand-back.
    const moved = primary && record.placement_revision > expected.placement;
    if (record.transition || (record.authority === "kernel") !== primary || record.mode_revision !== expected.mode ||
        (record.placement_revision !== expected.placement && !moved)) throw new EffectsBlocked("transition_changed");
    if (local.phase === "stable" && primary && !moved) return local;
    const workspaceId = moved ? await this.#acceptedWorkspace(record.placement) : primary ? undefined : await this.#movedWorkspace();
    const stable = await this.fence.advance(local.revision, { phase: "cancel_preflight", closed: true,
      operatorId: connection.session.principal.id, ...(workspaceId && { workspaceId }), ...(moved && { placement: record.placement_revision }) });
    return this.#release(connection, stable);
  }

  /**
   * Continue after `swarm adopt`, or after a downgrade in the terminal. The kernel answers no lookup for an
   * earlier Operator, so its record decides: cancel what never committed, or reconcile what did. Call `finish` if this
   * returns a reconciling record. Nothing that was approved earlier is sent again. With an open switch of its own, the
   * same Operator may only use this for a downgrade, because every other answer is still within its reach.
   */
  takeOver(connection: KernelV03Connection, revision: number): Promise<FenceRecord> {
    return this.#exclusive(connection, async () => {
      const local = await this.fence.read();
      const adopted = local.phase !== "stable" && local.binding?.operatorId !== connection.session.principal.id;
      if (local.revision !== revision || !this.driverQuiesced()) throw new EffectsBlocked("fence_changed");
      const authority = await connection.request("swarm.mode.get", { swarm_id: this.fence.scope.swarmId });
      const outcome = switchOutcome(authority, local);
      if (local.phase !== "stable" && !adopted && outcome?.kind !== "downgraded") throw new EffectsBlocked("fence_changed");
      if (outcome?.kind === "unchanged") return this.#cancel(connection, local);
      // A downgrade that this host already consumed keeps its saved record.
      if (outcome?.kind === "committed" || (local.phase === "reconciling" && "offline" in local.receipt)) {
        return this.fence.adoptCommitted(revision, connection);
      }
      const { native_mode: target } = authority.record;
      if (outcome?.kind !== "downgraded") throw new EffectsBlocked("transition_changed");
      const { record, plan } = await consumeUnplannedDowngrade(this.fence, connection, outcome.before, outcome.handback, target);
      if ("plan" in local && local.mode !== "kernel_primary") {
        // The cutover committed, but this host never finished it. The mirror needs its list of generated members.
        await finishImportedMembers(this.fence, local.plan.operationId, local.plan.expected.policy,
          async () => record.handback.lineage.filter(member => member.state !== "terminated"));
      }
      await saveOfflineRecord(this.fence, record);
      return this.fence.acceptUnplanned(revision, connection, plan, offlineReceipt(record));
    });
  }

  offline(connection: KernelV03Connection, revision: number, request: unknown) {
    return this.#exclusive(connection, () => this.#consumeOffline(connection, revision, request));
  }

  /** Bind the consumed CLI record to the restarted kernel's authority. `finish` then publishes the row. */
  reconcileOffline(connection: KernelV03Connection, revision: number, request: unknown) {
    return this.#exclusive(connection, async () => {
      const record = await this.#consumeOffline(connection, revision, request);
      await saveOfflineRecord(this.fence, record);
      return this.fence.acceptOffline(revision, connection, offlineReceipt(record));
    });
  }

  async #consumeOffline(connection: KernelV03Connection, revision: number, request: unknown) {
    await this.#local(connection, revision);
    // The awaiting-receipt fence closes admission. This callback verifies our
    // own Driver path has no in-flight Reset. It makes no claim about Paseo sessions.
    return consumeOfflineDowngrade(this.fence, revision, request, async () => this.driverQuiesced(),
      new OfflineDowngradeFiles(this.fence, connection.session.principal.id));
  }

  /** Re-read the bound row and checkpoint. Only the Operator that started a transition may continue it. */
  async #local(connection: KernelV03Connection, revision: number) {
    const local = await this.fence.read();
    if (local.revision !== revision || (local.phase !== "stable" &&
        local.binding?.operatorId !== connection.session.principal.id)) throw new EffectsBlocked("fence_changed");
    return local;
  }

  #ports() {
    if (!this.enrolment) throw new EffectsBlocked("enrolment_not_wired");
    return this.enrolment;
  }

  async #movedWorkspace() {
    const { index, row } = await this.fence.enrolment();
    return readMovedWorkspace(this.#ports().placement, index, row);
  }

  /** The kernel's new placement counts only once the native side has saved the same Workspace. */
  async #acceptedWorkspace(placement: KernelV03Result<"swarm.mode.get">["record"]["placement"]) {
    const workspaceId = await this.#movedWorkspace();
    const { row } = await this.fence.enrolment();
    if (placement?.project_ref !== row.projectId || placement.workspace_ref !== (workspaceId ?? row.workspaceId)) {
      throw new EffectsBlocked("placement_changed");
    }
    return workspaceId;
  }

  async #assertPlacement() {
    if (await this.#movedWorkspace()) throw new EffectsBlocked("placement_changed");
    return (await this.fence.enrolment()).row;
  }

  async #beginReceipt(connection: KernelV03Connection, operationId: string) {
    const found = await connection.request("operation.lookup", { method: "swarm.mode.begin", operation_id: operationId });
    if (found.status === "absent") return;
    const result = wireV03["swarm.mode.begin"].result.safeParse(found.result);
    if (!result.success) throw new EffectsBlocked("transition_changed");
    return result.data;
  }

  async #publish(connection: KernelV03Connection, local: FenceRecord, write: RowWrite) {
    if (!local.binding) throw new EffectsBlocked("binding_missing");
    await this.#ports().writer.publish(local.binding.key, write, connection.session.principal.id);
    await this.fence.read();
  }

  /** The stable fence is already published. A crash before this write keeps admission closed until a retry. */
  async #release(connection: KernelV03Connection, local: FenceRecord) {
    if (local.phase !== "stable" || !local.release) return local;
    await this.fence.read();
    if (!this.fence.released(local)) await this.#publish(connection, local, local.release);
    this.#quietFrom = undefined;
    return this.fence.advance(local.revision, { phase: "released" });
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
