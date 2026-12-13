import { randomUUID } from "node:crypto";
import { z } from "zod";
import { KernelClientError } from "../kernel-client";
import { wireV03 } from "../kernel-client/wire-v03";
import { ApprovalEnded, approvalWaitMs } from "../shadow/kernel-approval";
import { EffectsBlocked } from "./attachment";
import type { Authority } from "./authority";
import { contentDigest } from "./content-bundles";
import type { DrainResult } from "./drain";
import { switchOutcome, type FenceRecord } from "./fence-store";
import { readSwarmView } from "./paseo-adapter";
import { ownedByAnother } from "./kernel-period";
import { answered, approved, askApproval, reasonOf, RunFile, unconfirmed, undo, wait, type CutoverHost, type RunInput } from "./switch-run";
import { transitionCommitPlanDigest } from "./transition";

const drainMs = 60_000;
/** Enough for one complete pass, so that saved outcomes are still reported. */
const unreachableDrainMs = 5_000;
/** From the approval to the last moment for begin. Until then, the Driver loop ends and the native side is checked again. */
const beginMs = 60_000;
const retryMs = 2_000;

/** What the human approved. The fence keeps only its digests, and the same begin has to be repeated after a lost answer. */
const runFile = z.strictObject({ format: z.literal(1), approveBefore: z.int().min(0), begin: wireV03["swarm.mode.begin"].params, ending: z.string().optional() });
type Run = z.infer<typeof runFile>;
const runsOf = ({ fence }: Pick<RunInput, "fence">) => new RunFile(fence, "handback-run.json", runFile);

/** `handback` names the kernel's record, from which the native side was aligned. */
export type HandbackResult = { state: "returned"; handback?: { id: string; digest: string } } | { state: "cancelled"; reason: string };

const handbackOf = (local: FenceRecord): Extract<HandbackResult, { state: "returned" }>["handback"] => {
  if (local.phase !== "reconciling") return;
  if ("offline" in local.receipt) return { id: local.receipt.offline.handbackId, digest: local.receipt.offline.handbackDigest };
  const { handback_id: id, handback_digest: digest } = local.receipt.result;
  return id && digest ? { id, digest } : undefined;
};

/**
 * Check a hand-back and have it approved while the kernel goes on delivering. Nothing is closed or changed here, so whatever
 * ends this leaves the kernel in charge. A change in between, for example of the members, makes the approval useless.
 */
export async function approveHandback(input: RunInput & { nativeMode?: "off" | "shadow"; driver(): Promise<string> }): Promise<Run | { cancelled: string }> {
  const { fence, planner, connection } = input;
  const local = await fence.read();
  if (local.phase !== "stable" || local.mode !== "kernel_primary" || local.release) throw new EffectsBlocked("fence_changed");
  input.progress({ step: "checking" });
  const row = await planner.checkHandback(connection);
  const swarm = { swarm_id: fence.scope.swarmId };
  const { record, policy_revision, lineage_revision } = await connection.request("swarm.mode.get", swarm);
  const { members } = await readSwarmView(swarm.swarm_id, params => connection.request("swarm.status", params), async () => new Map());
  // A Driver that cannot connect delivers nothing either, but a later one may. Only a known other owner shortens the wait.
  const unreachable = await input.driver().then(id => ownedByAnother(fence, id, record.mode_revision,
    members.flatMap(member => member.session ?? [])), () => false);
  const now = Date.now();
  const begin: Run["begin"] = { ...swarm, operation_id: `handback:${randomUUID()}`, to: "native", native_mode: input.nativeMode ?? row.mode,
    expected_mode_revision: record.mode_revision, expected_policy_revision: policy_revision, expected_lineage_revision: lineage_revision,
    expected_placement_revision: record.placement_revision, expected_driver_epoch: record.driver_epoch,
    drain_timeout_ms: unreachable ? unreachableDrainMs : drainMs,
    // The approval covers these values. The loop has ended when begin is sent, and the kernel refuses new messages from then on.
    host: { control_revision: fence.controlRevision(), worker_ref: input.workerRef, barrier: { closed_at_ms: now, workers_quiesced: true } } };
  try { await askApproval(input, begin, now + approvalWaitMs); }
  catch (error) {
    if (error instanceof ApprovalEnded && error.reason !== "stopped") return { cancelled: error.reason };
    throw error;
  }
  return { format: 1, approveBefore: Date.now() + beginMs, begin };
}

export type HandbackRunInput = RunInput & {
  /** A new hand-back that the human has approved. Without it, this only continues an open one. */
  run?: Run;
  /** Deliver what the manifest still holds. */
  drain(revision: number): Promise<DrainResult>;
};

/**
 * Give one Swarm back to Paseo, or continue an interrupted hand-back. Ends with the hand-back, or with the kernel in charge as
 * before. If it throws, the Swarm stays closed and the next call continues where this one stopped. The Driver loop has ended.
 */
export async function handBack(input: HandbackRunInput): Promise<HandbackResult> {
  const { fence, planner, connection } = input;
  const runs = runsOf(input);
  const local = await fence.read();
  if (local.phase === "stable" && local.mode !== "kernel_primary") {
    if (!local.release) throw new EffectsBlocked("fence_changed");
    // Only the row is still closed.
    await planner.finish(connection, local.revision, async () => true);
    await runs.remove();
    return { state: "returned" };
  }
  if (local.phase !== "stable" && local.plan.target === "kernel_primary") throw new EffectsBlocked("fence_changed");
  let run = input.run ?? await runs.read();
  if (local.phase !== "stable" && run?.begin.operation_id !== local.plan.operationId) run = undefined;
  const committed = local.phase === "reconciling" || (local.phase === "awaiting_receipt" &&
    (await planner.recover(connection)).state === "reconciling");
  if (run?.ending && !committed) return giveUp(input, runs, run, run.ending);
  try {
    if (local.phase === "stable") {
      if (!input.run) throw new EffectsBlocked("switch_interrupted");
      await plan(input, runs, input.run);
    }
    const handback = await move(input, run);
    await runs.remove();
    return { state: "returned", ...(handback && { handback }) };
  } catch (error) {
    if (input.stop.aborted || (!input.cancel.aborted && !answered(error))) throw error;
    const now = await fence.inspect();
    // The commit may have been sent, so only the kernel's record can say how this ends.
    if (now.phase === "reconciling" || (now.phase === "awaiting_receipt" && reasonOf(error) !== "handback_restart_required") || (now.phase === "stable" && now.mode !== "kernel_primary")) throw error;
    return giveUp(input, runs, run, input.cancel.aborted ? "cancelled" : reasonOf(error));
  }
}

async function plan({ fence, planner, connection }: HandbackRunInput, runs: RunFile<Run>, run: Run) {
  const { begin, approveBefore } = run;
  const { digest: policyDigest } = await connection.request("policy.get", { swarm_id: fence.scope.swarmId });
  // The plan names this file only by its digests, so the file comes first.
  await runs.save(run);
  await planner.plan(connection, (await fence.read()).revision, {
    operationId: begin.operation_id, target: begin.native_mode!, approvalExpiresAt: approveBefore, policyDigest,
    expected: { control: begin.host.control_revision, mode: begin.expected_mode_revision, driver: begin.expected_driver_epoch,
      worker: (await connection.request("swarm.mode.get", { swarm_id: fence.scope.swarmId })).record.worker_generation,
      placement: begin.expected_placement_revision, policy: begin.expected_policy_revision, lineage: begin.expected_lineage_revision },
    paramsDigest: transitionCommitPlanDigest({ operation_id: begin.operation_id }),
    lineageDigest: contentDigest(JSON.stringify(begin.expected_lineage_revision)), differencesDigest: contentDigest("[]"),
  }, { closedAt: begin.host.barrier.closed_at_ms, deadline: approveBefore });
}

async function move(input: HandbackRunInput, run: Run | undefined) {
  const { fence, planner, connection } = input;
  let local = await fence.read();
  if (local.phase === "requested") throw new EffectsBlocked("switch_interrupted");
  if (local.phase === "blocking") {
    const { plan: { operationId }, revision } = local;
    const begun = await planner.beginReceipt(connection, operationId) ?? await (async () => {
      if (!run) throw new EffectsBlocked("switch_interrupted");
      const { begin, approveBefore } = run;
      return approved(input, begin, approveBefore, async () => {
        if (input.cancel.aborted) throw new ApprovalEnded("cancelled");
        return planner.begin(connection, revision, begin);
      });
    })();
    await drain(input, revision, begun.drain_deadline_ms);
    local = await planner.prepareHandback(connection, revision, contentDigest(JSON.stringify({ operationId, worker: input.workerRef })));
  }
  if (local.phase === "settling" || local.phase === "awaiting_receipt") {
    if (input.cancel.aborted && local.phase === "settling") throw new ApprovalEnded("cancelled");
    await commit(input, local);
    local = await fence.read();
  }
  if (local.phase !== "reconciling") throw new EffectsBlocked("fence_changed");
  input.progress({ step: "finishing" });
  const handback = handbackOf(local);
  await planner.finish(connection, local.revision, async () => true);
  return handback;
}

/** The kernel decides at the commit what becomes of the rest. Nothing is sent again later. */
async function drain(input: HandbackRunInput, revision: number, until: number) {
  input.progress({ step: "draining", until });
  for (;;) {
    let reason = "driver_unavailable";
    try {
      const result = await input.drain(revision);
      if (input.stop.aborted || input.cancel.aborted) throw new ApprovalEnded(input.stop.aborted ? "stopped" : "cancelled");
      if (!("reason" in result)) return;
      reason = result.reason;
    } catch (error) {
      if (error instanceof ApprovalEnded || (error instanceof EffectsBlocked && ["fence_changed", "transition_changed", "manifest_mismatch"].includes(error.reason))) throw error;
      if (error instanceof EffectsBlocked) ({ reason } = error);
      // Without a Driver nothing more is delivered, and the kernel's deadline ends the wait.
    }
    // The Swarm has moved meanwhile. The kernel refuses this commit for good.
    if (reason === "handback_restart_required") throw new EffectsBlocked(reason);
    const left = until - Date.now();
    if (left <= 0) return;
    await wait(Math.min(left, retryMs), input);
  }
}

async function commit(input: HandbackRunInput, local: Extract<FenceRecord, { phase: "settling" | "awaiting_receipt" }>) {
  const { fence, planner, connection } = input;
  input.progress({ step: "moving" });
  const operation_id = local.plan.operationId;
  let transition_id = local.phase === "awaiting_receipt" ? local.commitRequest?.transitionId : undefined;
  if (local.phase === "awaiting_receipt") {
    const recovered = await planner.recover(connection);
    if (recovered.state === "reconciling") return;
    if (recovered.state === "blocked") throw recovered.reason === "unavailable" ? unconfirmed() : new EffectsBlocked(recovered.reason);
    // `approval_required` only says that the plan is old. The human approved begin, and the kernel asks for nothing more.
  } else transition_id = (await planner.beginReceipt(connection, operation_id))?.transition_id;
  if (!transition_id) throw new EffectsBlocked("transition_changed");
  for (;;) {
    try {
      const committed = await planner.commit(connection, (await fence.read()).revision, { operation_id, transition_id });
      if (committed.state !== "reconciling") throw unconfirmed();
      return;
    } catch (error) {
      // Both end with the kernel's deadline at the latest: work that is still open, and a Driver of another process.
      const early = error instanceof KernelClientError ? error.reason === "drain_pending" : error instanceof EffectsBlocked && error.reason === "driver_not_quiesced";
      const { record } = early ? await connection.request("swarm.mode.get", { swarm_id: fence.scope.swarmId }) : { record: undefined };
      if (!record?.transition || Date.now() > record.transition.drain_deadline_ms + drainMs) throw error;
      await wait(retryMs, { stop: input.stop, cancel: new AbortController().signal });
    }
  }
}

async function giveUp(input: HandbackRunInput, runs: RunFile<Run>, run: Run | undefined, reason: string): Promise<HandbackResult> {
  await undo(input, runs, run, reason);
  return { state: "cancelled", reason };
}

/**
 * Before a run continues: accept what only the kernel's record can still say. That is a switch of an earlier Operator, or a
 * downgrade in the terminal. Returns what is open then. The user has asked for this, because it ends what the fence had saved.
 */
export async function settleAuthority({ fence, planner, connection }: Pick<RunInput, "fence" | "planner" | "connection">,
  host: Pick<CutoverHost, "close">): Promise<FenceRecord> {
  const local = await fence.read();
  const foreign = local.phase !== "stable" && local.binding?.operatorId !== connection.session.principal.id;
  if (local.phase === "reconciling" && !foreign && ("offline" in local.receipt || local.plan.target !== "kernel_primary")) return local;
  const outcome = switchOutcome(await connection.request("swarm.mode.get", { swarm_id: fence.scope.swarmId }), local);
  if (!foreign && outcome?.kind !== "downgraded") return local;
  if (outcome?.kind === "downgraded" && "plan" in local && local.plan.target === "kernel_primary" && "commitRequest" in local && local.commitRequest) {
    // This host never finished the switch, so its queue still shows messages that the settlement had already delivered.
    const { row } = await fence.enrolment();
    await host.close(row, await planner.settledItems(connection, local.commitRequest.transitionId));
  }
  return planner.takeOver(connection, local.revision);
}

/**
 * Finish a downgrade in the terminal while no kernel can run. The user has asked for this. It can be repeated after every
 * failure: until the native side has everything, the Swarm stays closed.
 */
export async function finishOffline(input: Pick<RunInput, "fence" | "planner" | "progress"> & { kernel: Authority }): Promise<HandbackResult> {
  const { fence, planner, kernel } = input;
  let local = await fence.read();
  // After the last step, only the row can still be closed.
  if (local.phase !== "stable" || local.mode === "kernel_primary") local = await planner.takeOverOffline(kernel, local.revision);
  else if (!local.release) throw new EffectsBlocked("fence_changed");
  const handback = handbackOf(local);
  input.progress({ step: "finishing" });
  await planner.finish(kernel, local.revision, async () => true);
  await runsOf(input).remove();
  return { state: "returned", ...(handback && { handback }) };
}
