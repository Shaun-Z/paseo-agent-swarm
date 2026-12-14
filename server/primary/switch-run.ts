import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { SwitchReason } from "../../shared/kernel-rpc";
import { KernelClientError, type KernelV03Connection, type KernelV03Params } from "../kernel-client";
import { FRAME_MAX, serializeObject } from "../kernel-client/framing";
import { wireV03 } from "../kernel-client/wire-v03";
import { ApprovalEnded, approvalGiven, approvalWaitMs, interruptedApproval, requestApproval, type ApprovalPlace } from "../shadow/kernel-approval";
import { missing, privateDirectory, privateRead, privateWrite, syncDirectory } from "../shadow/private-files";
import type { Enrolment } from "../shadow/control-store";
import { EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import { SwitchRefused } from "./enrolment";
import type { FenceStore } from "./fence-store";
import type { OfflineCommand } from "./offline-kernel";
import { SessionReloads } from "./session-reload";
import { startKernelPeriod } from "./kernel-period";
import { frozenItem, hostClock, settlementManifestDigest, type NativeSettlementAdapter, type SettlementItem, type SettlementLane } from "./settlement";
import { transitionCommitPlanDigest, type PrimaryTransition } from "./transition";

/** How long waiting messages may still be delivered after begin. The plan outlives the approval by as much. */
const drainMs = 60_000;
const quietPollMs = 1_000;
const runLimit = 32 * 1024 * 1024;

const beginParams = wireV03["swarm.mode.begin"].params;
const commitParams = wireV03["swarm.mode.commit"].params.omit({ transition_id: true });
/**
 * Everything that the human approved, before the kernel hears of it. The fence keeps only digests, so a restart needs
 * this file to continue.
 */
const runFile = z.strictObject({
  format: z.literal(1), startedAt: z.int().min(0),
  /** Without an approval until then, the switch is cancelled. A restart does not extend it. */
  approveBefore: z.int().min(0),
  begin: beginParams, commit: commitParams, items: z.array(frozenItem),
  /** The user accepted that the reloads after the switch end background commands. Otherwise each reload waits for them. */
  endBackgroundWork: z.boolean().optional(),
  /** Set before the switch is given up, so that a restart goes on with that and not with the switch. */
  ending: z.string().optional(),
});
type Run = z.infer<typeof runFile>;

/** One file for each Swarm and direction, beside its fence. Only a started run that has not ended has one. */
export class RunFile<T extends object> {
  constructor(private readonly fence: Pick<FenceStore, "directory">, private readonly name: string, private readonly shape: z.ZodType<T>) {}

  get #path() { return join(this.fence.directory, this.name); }

  async read(): Promise<T | undefined> {
    let text: string;
    try { text = await privateRead(this.#path, runLimit); }
    catch (error) {
      if (missing(error)) return;
      throw error;
    }
    // Without a readable file, a switch that has not committed is cancelled, and a committed one can still finish.
    try { return this.shape.parse(JSON.parse(text)); }
    catch { return undefined; }
  }

  async save(run: T) {
    await privateDirectory(this.fence.directory);
    await privateWrite(this.#path, JSON.stringify(this.shape.parse(run)), true);
  }

  async remove() {
    await unlink(this.#path).catch(error => { if (!missing(error)) throw error; });
    await syncDirectory(this.fence.directory);
  }
}

/** The native side of one switch. */
export interface CutoverHost {
  /** What the native path has not finished. Runs in an exclusive section of the protected Swarm. */
  freeze(row: Readonly<Enrolment>): Promise<SettlementItem[]>;
  /** The bound session of every member. */
  sessions(row: Readonly<Enrolment>): Promise<{ memberId: string; agentId: string }[]>;
  /** `givenUp`: these messages do not wait for a recipient that cannot work. */
  adapter(row: Readonly<Enrolment>, stillFenced: () => boolean, givenUp?: ReadonlySet<number>): Promise<NativeSettlementAdapter>;
  /** Write the outcomes to the native records and return what did not certainly arrive. It can be repeated. */
  close(row: Readonly<Enrolment>, settled: Awaited<ReturnType<SettlementLane["outcomes"]>>): Promise<LostMessage[]>;
}
export type LostMessage = { seq: number; from: string; to: string; summary: string; outcome: "not_sent" | "uncertain" };

export type SwitchStep =
  | { step: "checking" | "closing" | "moving" | "finishing" | "cancelling" }
  /** Messages and session changes that were waiting in the kernel are still carried out until then. */
  | { step: "draining"; until: number }
  /** No kernel runs, and the plugin reads its ledger with this command. Each one has a time limit. */
  | { step: "reading"; command: OfflineCommand }
  | { step: "approving"; command: string; expiresAt: number };
export type SwitchResult =
  | { state: "switched"; messages: LostMessage[] }
  | { state: "cancelled"; reason: string; reasons?: readonly SwitchReason[] };

/** What a run in either direction needs. */
export type RunInput = {
  fence: FenceStore; planner: PrimaryTransition; connection: KernelV03Connection; approvals: ApprovalPlace; workerRef: string;
  /** The user gives up. Until the commit is sent, nothing changes hands. */
  cancel: AbortSignal;
  /** The plugin ends. The next start continues. */
  stop: AbortSignal;
  progress(step: SwitchStep): void;
};
export type SwitchRunInput = RunInput & {
  host: CutoverHost;
  /** Proves that the Driver token works and returns the Driver that will own the sessions. */
  driver(): Promise<string>;
  /** Whether this process still holds the protected Swarm. */
  stillFenced(): boolean;
  endBackgroundWork?: boolean;
  /** The numbers of the messages that the user gives up, because their recipients cannot work. After a restart, they wait until the end of the drain. */
  givenUp?: ReadonlySet<number>;
  confirmedDifferences: NonNullable<KernelV03Params<"swarm.mode.begin">["confirmed_differences"]>;
  /** Continue what an earlier call left behind, and start nothing new. */
  resume?: boolean;
};

export const needsApproval = (error: unknown) => error instanceof KernelClientError && error.reason === "approval_required";
// The kernel's answer is unknown after these, so the switch stays open and continues later.
const unanswered = new Set(["kernel_unavailable", "request_timeout", "client_closed", "protocol_error", "internal"]);
export const answered = (error: unknown) => error instanceof EffectsBlocked ? error.reason !== "begin_unresolved" && error.reason !== "pending_effect"
  : error instanceof ApprovalEnded || (error instanceof KernelClientError && !unanswered.has(error.code));
export const unconfirmed = () => new KernelClientError("kernel_unavailable", "The kernel has not confirmed the switch yet.");
export const reasonOf = (error: unknown) => error instanceof EffectsBlocked || error instanceof ApprovalEnded ? error.reason
  : error instanceof KernelClientError ? error.reason ?? error.code : "failed";

/**
 * Move one protected Swarm to the kernel, or continue an interrupted move. Ends with the switch, or with the Swarm back at
 * Paseo. If it throws, the Swarm stays closed and the next call continues where this one stopped.
 */
export async function switchToKernel(input: SwitchRunInput): Promise<SwitchResult> {
  const { fence } = input;
  const runs = new RunFile(fence, "switch-run.json", runFile);
  let run = await runs.read();
  const local = await fence.read();
  if (local.phase === "stable") {
    if (local.mode === "kernel_primary" || local.release) throw new EffectsBlocked("fence_changed");
    // Nothing was planned with this file, so the human approved nothing.
    if (run) await runs.remove();
    run = undefined;
  } else if (local.plan.target !== "kernel_primary") throw new EffectsBlocked("fence_changed");
  else if (run && run.begin.operation_id !== local.plan.operationId) run = undefined;
  // A commit whose answer was lost can still have been first. Then the switch has happened, and it has to be finished.
  const committed = local.phase === "reconciling" || (local.phase === "awaiting_receipt" &&
    (await input.planner.recover(input.connection)).state === "reconciling");
  if (run?.ending && !committed) return giveUp(input, runs, run, run.ending);

  try {
    if (local.phase === "stable") {
      if (input.resume) throw new EffectsBlocked("switch_interrupted");
      run = await prepare(input, runs);
    }
    const messages = await move(input, run);
    await runs.remove();
    return { state: "switched", messages };
  } catch (error) {
    if (input.stop.aborted) throw error;
    // Stop All can end the switch from the side. The Swarm is then already back at Paseo.
    const now = await fence.inspect();
    if (now.phase === "stable" && now.mode !== "kernel_primary" && !now.release && !await protectedStill(fence)) {
      await runs.remove();
      return { state: "cancelled", reason: "stopped" };
    }
    if (!input.cancel.aborted && !answered(error)) throw error;
    // The commit may have been sent, so only the kernel's record can say how this ends.
    if (now.phase === "reconciling" || now.phase === "awaiting_receipt" && !["plan_expired", "switch_interrupted"].includes(reasonOf(error))) throw error;
    return giveUp(input, runs, run, input.cancel.aborted ? "cancelled" : reasonOf(error), error);
  }
}

const protectedStill = (fence: FenceStore) => fence.enrolment().then(() => true, error => {
  if (error instanceof EffectsBlocked) return false;
  throw error;
});

export async function wait(ms: number, { cancel, stop }: Pick<RunInput, "cancel" | "stop">) {
  const signal = AbortSignal.any([cancel, stop]);
  await delay(ms, undefined, { signal }).catch(() => {});
  if (signal.aborted) throw new ApprovalEnded(stop.aborted ? "stopped" : "cancelled");
}

/** Begin refuses until every send and update that started before the protection has ended. A restart waits in full again. */
async function quiet(input: SwitchRunInput) {
  for (let left = input.planner.quietRemaining(); left > 0; left = input.planner.quietRemaining()) {
    await wait(Math.min(left, quietPollMs), input);
  }
}

async function prepare(input: SwitchRunInput, runs: RunFile<Run>) {
  const { fence, planner, connection, host } = input;
  const swarm = { swarm_id: fence.scope.swarmId };
  input.progress({ step: "closing" });
  await quiet(input);
  const driver = await input.driver();
  const { row, lastNativeSeq, frozen: { items, sessions } } = await planner.freezeNative(async current =>
    ({ items: await host.freeze(current), sessions: await host.sessions(current) }));
  const [{ record, policy_revision, lineage_revision }, accepted] = await Promise.all([
    connection.request("swarm.mode.get", swarm), connection.request("policy.get", swarm)]);
  const { policy } = accepted;
  const imported = policy.members.filter(member => member.parent_member_id).map(member => member.member_id);
  const resulting = contentDigest(serializeObject({ ...policy, members: policy.members.filter(member => !member.parent_member_id) }, FRAME_MAX, true));
  const agents = new Map(sessions.map(({ memberId, agentId }) => [memberId, agentId]));
  const expected = { control: fence.controlRevision(), mode: record.mode_revision, driver: record.driver_epoch, worker: record.worker_generation,
    placement: record.placement_revision, policy: policy_revision, lineage: lineage_revision };
  const startedAt = Date.now(), approveBefore = startedAt + approvalWaitMs, deadline = approveBefore + drainMs;
  const operationId = `switch:${randomUUID()}`;
  const run: Run = {
    format: 1, startedAt, approveBefore, items, ...(input.endBackgroundWork && { endBackgroundWork: true }),
    begin: {
      ...swarm, operation_id: operationId, to: "kernel", expected_mode_revision: expected.mode, expected_policy_revision: expected.policy,
      expected_lineage_revision: expected.lineage, expected_placement_revision: expected.placement, expected_driver_epoch: expected.driver,
      drain_timeout_ms: drainMs,
      host: { control_revision: expected.control, worker_ref: input.workerRef, barrier: { closed_at_ms: startedAt, workers_quiesced: true } },
      manifest_digest: settlementManifestDigest(items), manifest_count: items.length,
      placement: { project_ref: row.projectId, workspace_ref: row.workspaceId }, import: imported, parentless_generated: [],
      resulting_policy_digest: resulting, confirmed_differences: input.confirmedDifferences, drivers: [driver], last_native_seq: lastNativeSeq,
    },
    commit: { operation_id: operationId, bindings: policy.members.flatMap(({ member_id }) => {
      const agent_id = agents.get(member_id);
      return agent_id ? [{ member_id, driver_id: driver, binding: { kind: "paseo" as const, agent_id } }] : [];
    }) },
  };
  // The plan names this file only by its digests, so the file comes first.
  await runs.save(run);
  await planner.plan(connection, (await fence.read()).revision, {
    operationId, target: "kernel_primary", expected, approvalExpiresAt: deadline, paramsDigest: transitionCommitPlanDigest(run.commit),
    policyDigest: resulting, lineageDigest: contentDigest(JSON.stringify(imported)),
    differencesDigest: contentDigest(JSON.stringify(input.confirmedDifferences)), lastNativeSeq,
  }, { closedAt: startedAt, deadline });
  return run;
}

/** Begin once the human has approved exactly this request. The first try also tells whether an approval is needed. */
async function approvedBegin(input: SwitchRunInput, { begin, approveBefore }: Run, revision: number) {
  const { planner, connection } = input;
  const earlier = await planner.beginReceipt(connection, begin.operation_id);
  if (earlier) return earlier;
  return approved(input, begin, approveBefore, async () => {
    await quiet(input);
    // Begin itself does not need the Driver. Without a working token, the switched Swarm could deliver nothing.
    if (await input.driver() !== begin.drivers?.[0]) throw new EffectsBlocked("driver_changed");
    if (input.cancel.aborted) throw new ApprovalEnded("cancelled");
    return planner.begin(connection, revision, begin);
  });
}

/** Send begin, and ask the human for an approval if the kernel wants one. */
export async function approved<T>(input: RunInput, begin: KernelV03Params<"swarm.mode.begin">, approveBefore: number, attempt: () => Promise<T>) {
  // A restart can find a switch whose time is over. It must not begin, also with a late approval.
  if (Date.now() >= approveBefore) throw new ApprovalEnded("expired");
  await (await interruptedApproval(input.approvals.directory, begin.operation_id))?.discard();
  try { return await attempt(); }
  catch (error) { if (!needsApproval(error)) throw error; }
  await askApproval(input, begin, approveBefore);
  return attempt();
}

/** Wait until the human has approved exactly this begin in the terminal. */
export async function askApproval({ approvals, connection, cancel, stop, progress }: RunInput, begin: KernelV03Params<"swarm.mode.begin">, approveBefore: number) {
  const request = await requestApproval(approvals, { operator: connection.session.principal.id, kind: "operation", method: "swarm.mode.begin", params: begin });
  const expiresAt = Math.min(request.expiresAt, approveBefore);
  progress({ step: "approving", command: request.command, expiresAt });
  try { await approvalGiven({ ...request, expiresAt }, cancel, stop); }
  catch (error) {
    // After a stop, the file proves that the kernel has nothing.
    if (!(error instanceof ApprovalEnded) || error.reason !== "stopped") await request.discard();
    throw error;
  }
  await request.discard();
}

async function move(input: SwitchRunInput, run: Run | undefined) {
  const { fence, planner, connection, host } = input;
  let local = await fence.read();
  if (local.phase === "requested") throw new EffectsBlocked("switch_interrupted");
  const held = () => input.stillFenced() && !input.cancel.aborted && !input.stop.aborted;
  if (local.phase === "blocking") {
    if (!run) throw new EffectsBlocked("switch_interrupted");
    const begun = await approvedBegin(input, run, local.revision);
    const answeredAt = hostClock().sample();
    input.progress({ step: "moving" });
    const { row } = await fence.enrolment();
    const { closedAt } = local.barrier;
    local = await planner.settleNative(connection, local.revision, begun, answeredAt, run.items, await host.adapter(row, held, input.givenUp),
      held, contentDigest(JSON.stringify({ closedAt, worker: input.workerRef })));
  }
  if (local.phase === "settling" || local.phase === "awaiting_receipt") {
    if (input.cancel.aborted && local.phase === "settling") throw new ApprovalEnded("cancelled");
    input.progress({ step: "moving" });
    const recovered = local.phase === "awaiting_receipt" ? await planner.recover(connection) : undefined;
    if (recovered?.state === "blocked") {
      throw recovered.reason === "unavailable" ? unconfirmed() : new EffectsBlocked(recovered.reason);
    }
    if (recovered?.state === "approval_required") throw new EffectsBlocked("plan_expired");
    if (recovered?.state !== "reconciling") {
      if (!run) throw new EffectsBlocked("switch_interrupted");
      const transition_id = local.phase === "awaiting_receipt" ? local.commitRequest?.transitionId
        : (await planner.beginReceipt(connection, run.begin.operation_id))?.transition_id;
      if (!transition_id) throw new EffectsBlocked("transition_changed");
      const committed = await planner.commit(connection, local.revision, { ...run.commit, transition_id });
      if (committed.state !== "reconciling") throw unconfirmed();
    }
    local = await fence.read();
  }
  if (local.phase !== "reconciling" || !local.commitRequest) throw new EffectsBlocked("fence_changed");
  input.progress({ step: "finishing" });
  const settled = await planner.settledItems(connection, local.commitRequest.transitionId);
  const { row } = await fence.enrolment();
  if ("result" in local.receipt) await startKernelPeriod(fence, run?.begin.drivers?.[0], local.plan.lastNativeSeq, local.receipt.result);
  if ("result" in local.receipt) await new SessionReloads(fence).start(local.receipt.result.mode_revision, await host.sessions(row), run?.endBackgroundWork);
  let messages: LostMessage[] = [];
  // Only after this does the Swarm count as switched, so a later hand-back never finds a message that may be sent again.
  await planner.finish(connection, local.revision, async () => {
    messages = await host.close(row, settled);
    return true;
  });
  return messages;
}

/** Return the Swarm to Paseo. The kernel must prove first that the switch did not happen and cannot happen any more. */
async function giveUp(input: SwitchRunInput, runs: RunFile<Run>, run: Run | undefined, reason: string, cause?: unknown): Promise<SwitchResult> {
  await undo(input, runs, run, reason);
  return { state: "cancelled", reason, ...(cause instanceof SwitchRefused && { reasons: cause.reasons }) };
}

/** Close the open transition and leave the Swarm where it was. Throws if the kernel cannot prove that nothing has changed hands. */
export async function undo<T extends { begin: KernelV03Params<"swarm.mode.begin">; ending?: string }>(input: RunInput, runs: RunFile<T>,
  run: T | undefined, reason: string) {
  const { fence, planner, connection } = input;
  input.progress({ step: "cancelling" });
  if (run && !run.ending) await runs.save({ ...run, ending: reason });
  const local = await fence.inspect();
  if (local.phase !== "stable") {
    const { record } = await connection.request("swarm.mode.get", { swarm_id: fence.scope.swarmId });
    if (record.transition) await planner.abort(connection, local.revision, reason);
  }
  await planner.cancel(connection, (await fence.read()).revision);
  if (run) await (await interruptedApproval(input.approvals.directory, run.begin.operation_id))?.discard();
  await runs.remove();
}
