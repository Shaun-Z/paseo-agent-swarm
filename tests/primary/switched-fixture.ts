import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import type { KernelClientOptions, KernelV03Params } from "../../server/kernel-client";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { AttachmentManager, type DriverAttachment } from "../../server/primary/attachment";
import { contentDigest } from "../../server/primary/content-bundles";
import type { DrainHost } from "../../server/primary/drain";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { hostClock } from "../../server/primary/settlement";
import { PrimaryTransition, transitionCommitPlanDigest } from "../../server/primary/transition";
import { runKernelPty } from "../kernel-client/operator-pty";
import { enrolmentFixture, fixtureDefinition } from "./enrolment-fixture";
import { approve, baselineFixture, controlDirectory, digest, leaseTtlMs, placement, policy } from "./kernel-fixture";

/** In the layout of the YAML writer, so that a hand-back changes only the one value. */
export const spawningSource = `version: 2
id: team
workspace: fixture
orchestratorMemberId: lead
roles:
  - { id: member, name: Member, grants: [ { capability: swarm.spawn }, { capability: team.message } ] }
members:
  - { id: lead, roleId: member, launchSnapshot: { provider: claude, model: big } }
  - { id: worker, roleId: member, launchSnapshot: { provider: claude, model: big } }
spawnPolicy:
  # the limits of this Project
  autoApprove: true # spawn freely
  maxGeneratedMembers: 4
  maxDepth: 2
  allowedProviders: [ claude ]
`;
export const spawning: typeof policy = { ...policy, roles: [{ role_id: "member", grants: [{ capability: "swarm.spawn" }, { capability: "team.message" }] }],
  spawn_policy: { auto_approve: true, max_generated_members: 4, max_depth: 2, allowed_providers: ["claude"] } };

/** A disposable Swarm that is registered with the kernel and still native. */
export async function native(text = fixtureDefinition, approved = policy, leaseMs = leaseTtlMs) {
  const x = await baselineFixture(approved, contentDigest(text), leaseMs);
  const passphrase = randomBytes(24).toString("base64url");
  await runKernelPty(x.binary, x.home, ["operator", "passphrase", "set", "--id", x.operatorId],
    ["New passphrase: ", "Repeat the new passphrase: "], passphrase);
  const root = await controlDirectory();
  const scope = { installation: randomUUID(), swarmId: x.swarm.swarm_id, projectRef: placement.project_ref,
    nodeId: x.driver.session.nodeId, kernelHome: x.home };
  const enrolment = enrolmentFixture(scope, { workspaceId: placement.workspace_ref, mode: "off" });
  enrolment.ports.native.definition.mockResolvedValue(text);
  enrolment.ports.native.lastSeq.mockResolvedValue(x.begin.last_native_seq!);
  const open = () => {
    const fence = new FenceStore(root, scope, enrolment.control);
    return { fence, planner: new PrimaryTransition(fence, new EffectGate(), () => true, enrolment.ports) };
  };
  const { record, policy_revision, lineage_revision } = x.mode;
  const baseline = await open().fence.initialize(record.native_mode, { control: 1, mode: record.mode_revision, driver: record.driver_epoch,
    worker: record.worker_generation, placement: record.placement_revision, policy: policy_revision, lineage: lineage_revision });
  return { ...x, passphrase, enrolment, scope, root, open, baseline };
}

/** The production planner has settled a switch to the kernel. Only the commit is missing. */
export async function settleCutover(text = fixtureDefinition, approved = policy, leaseMs = leaseTtlMs) {
  const { baseline, ...x } = await native(text, approved, leaseMs);
  const { operator, passphrase } = x;
  const { planner } = x.open();
  const sample = hostClock().sample();
  const imported = approved.members.filter(member => member.parent_member_id).map(member => member.member_id);
  const begin = { ...x.begin, ...(imported.length && { import: imported, resulting_policy_digest: contentDigest(serializeObject(
    { ...approved, members: approved.members.filter(member => !member.parent_member_id) }, FRAME_MAX, true)) }), host: { ...x.begin.host, barrier: { ...x.begin.host.barrier, closed_at_ms: sample.wallMs } } };
  const commit = { operation_id: begin.operation_id, bindings: imported.map(member_id =>
    ({ member_id, driver_id: x.driverId, binding: { kind: "paseo" as const, agent_id: `agent-${member_id}` } })) };
  const blocking = await planner.plan(operator, baseline.revision, {
    operationId: begin.operation_id, target: "kernel_primary", expected: baseline.revisions, approvalExpiresAt: sample.wallMs + 60_000,
    paramsDigest: transitionCommitPlanDigest(commit), policyDigest: begin.resulting_policy_digest!, lineageDigest: digest, differencesDigest: digest,
    lastNativeSeq: begin.last_native_seq!,
  }, { closedAt: sample.wallMs, deadline: sample.wallMs + 60_000 });
  await approve(x, "swarm.mode.begin", begin, passphrase);
  const transition = await planner.begin(operator, blocking.revision, begin);
  const unexpected = async () => { throw new Error("The empty fixture cannot invoke settlement effects."); };
  const settled = await planner.settleNative(operator, blocking.revision, transition, sample, [], { lookup: unexpected, execute: unexpected }, () => true, digest);
  return { ...x, settled, commit: { ...commit, transition_id: transition.transition_id } };
}

/** The production planner has committed a switch to the kernel, and this host has not finished it. */
export async function commitCutover(...args: Parameters<typeof settleCutover>) {
  const { settled, commit, ...x } = await settleCutover(...args);
  const committed = await x.open().planner.commit(x.operator, settled.revision, commit);
  if (committed.state !== "reconciling") throw new Error(`The fixture cutover ended ${committed.state}.`);
  return { ...x, committed: committed.record };
}

/** The production planner has switched this Swarm to the kernel. No Driver ever attaches to it. */
export async function cutover(...args: Parameters<typeof commitCutover>) {
  const { committed, ...x } = await commitCutover(...args);
  await x.open().planner.finish(x.operator, committed.revision, async () => true);
  return x;
}
export type Cutover = Awaited<ReturnType<typeof cutover>>;

/** Begin the drain with every revision taken from one live review. Nothing is delivered yet. */
export async function startDrain(x: Cutover, drainTimeoutMs: number, operationId = "fixture-hand-back") {
  const { operator, swarm } = x;
  const { fence, planner } = x.open();
  const mode = await operator.request("swarm.mode.get", swarm);
  const { record } = mode;
  const expected = { control: x.enrolment.revision(), mode: record.mode_revision, driver: record.driver_epoch, worker: record.worker_generation,
    placement: record.placement_revision, policy: mode.policy_revision, lineage: mode.lineage_revision };
  const closedAt = Date.now();
  // The kernel refuses `bindings` in a commit toward native, even an empty list.
  const commit = { operation_id: operationId };
  const begin: KernelV03Params<"swarm.mode.begin"> = {
    ...swarm, operation_id: commit.operation_id, to: "native", native_mode: "shadow",
    expected_mode_revision: expected.mode, expected_policy_revision: expected.policy, expected_lineage_revision: expected.lineage,
    expected_placement_revision: expected.placement, expected_driver_epoch: expected.driver, drain_timeout_ms: drainTimeoutMs,
    host: { control_revision: expected.control, worker_ref: "hand-back-fixture", barrier: { closed_at_ms: closedAt, workers_quiesced: true } },
  };
  const blocked = await planner.plan(operator, (await fence.read()).revision, {
    operationId: commit.operation_id, target: "shadow", expected, approvalExpiresAt: closedAt + 60_000,
    paramsDigest: transitionCommitPlanDigest(commit), policyDigest: (await operator.request("policy.get", swarm)).digest,
    lineageDigest: digest, differencesDigest: digest,
  }, { closedAt, deadline: closedAt + 60_000 });
  await approve(x, "swarm.mode.begin", begin, x.passphrase);
  const begun = await planner.begin(operator, blocked.revision, begin);
  return { fence, planner, expected, begun, revision: blocked.revision, commit: { ...commit, transition_id: begun.transition_id } };
}

/** Begin the drain and stop at `settling`, without a Driver. */
export async function drain(x: Cutover, drainTimeoutMs: number, operationId?: string) {
  const started = await startDrain(x, drainTimeoutMs, operationId);
  return { ...started, settling: await started.planner.prepareHandback(x.operator, started.revision, digest) };
}

/** Bind both members and queue messages for `worker` through a Driver that is gone before the drain begins. */
export async function queueMessages(x: Cutover, count: number, approved = x.policy,
  more?: (attachment: DriverAttachment, sessions: ReadonlyMap<string, { session_id: string; epoch: number }>) => Promise<void>) {
  const { operator, swarm } = x;
  await initializeWorkerGenerations(x.root, x.scope.installation);
  const worker = (await WorkerGeneration.start(x.root, x.enrolment.control()))!;
  const create: KernelV03Params<"policy.commit"> = {
    ...swarm, expected_revision: (await operator.request("swarm.mode.get", swarm)).policy_revision, operation_id: "fixture-create-members",
    policy: approved, digest: approved === x.policy ? x.digest : contentDigest(JSON.stringify(approved)),
    plan: approved.members.map(({ member_id }) => ({ action: "create", member_id, launch_digest: digest, prompt_digest: digest,
      replay_key: `create-${member_id}` })),
  };
  await approve(x, "policy.commit", create, x.passphrase);
  await operator.request("policy.commit", create);
  const mode = await operator.request("swarm.mode.get", swarm);
  const before = x.openDriver();
  const attachment = await new AttachmentManager(worker, x.scope.nodeId, () => before.openV03()).attach(swarm.swarm_id, mode.record.mode_revision);
  const sessions = new Map<string, { session_id: string; epoch: number }>();
  for (const intent of (await attachment.request("driver.intents", { ...swarm, max: 2 })).intents) {
    const bound = await attachment.request("session.bind", { ...swarm, member_id: intent.member_id!, intent_id: intent.intent_id,
      binding: { kind: "paseo", agent_id: `agent-${intent.member_id}` }, operation_id: `bind-${intent.member_id}` });
    sessions.set(intent.member_id!, bound.session);
  }
  for (let index = 1; index <= count; index++) {
    await attachment.request("message.send", { ...swarm, from: sessions.get("lead")!, to: "worker", idempotency_key: `queued-${index}`,
      thread_id: "drain", summary: `Queued message ${index}`, body: "Disposable fixture message" });
  }
  await more?.(attachment, sessions);
  before.close();
  return { worker, sessions };
}

/** The Operator is lost for good. A new one takes the Swarm over in the terminal and gets its own Driver. */
export async function adopt(x: Cutover) {
  const { kernel, swarm } = x;
  const operator = await kernel.createOperator();
  const driver = await kernel.createDriver(operator);
  const passphrase = randomBytes(24).toString("base64url");
  await runKernelPty(x.binary, x.home, ["operator", "passphrase", "set", "--id", operator.principalId],
    ["New passphrase: ", "Repeat the new passphrase: "], passphrase);
  await kernel.stop();
  await expect(kernel.revoke(x.operatorId)).resolves.toMatchObject({ revoked: true, orphaned_swarms: [swarm.swarm_id] });
  const output = join(x.home, "adopted.json");
  await runKernelPty(x.binary, x.home, ["swarm", "adopt", "--operator", operator.principalId, "--swarm", swarm.swarm_id],
    ["Passphrase: "], passphrase, output);
  const adopted = JSON.parse(await readFile(output, "utf8"));
  expect(adopted).toMatchObject({ adopted: true, ...swarm, operator: operator.principalId, previous_operator: x.operatorId,
    granted: [driver.principalId] });
  await kernel.start();
  const openOperator = () => kernel.client("operator", operator.token, { versions: ["0.3"] }).openV03();
  const next: Cutover = { ...x, passphrase, operatorId: operator.principalId, driverId: driver.principalId, openOperator,
    operator: await openOperator(),
    operatorToken: operator.token, driverToken: driver.token,
    openDriver: (onEvent?: KernelClientOptions["onEvent"]) =>
      kernel.client("driver", driver.token, { versions: ["0.3"], capabilities: ["lifecycle"], onEvent }) };
  return { adopted, next };
}

/** An idle `worker` session and no intents. */
export function drainHost(session: { session_id: string; epoch: number }, send: DrainHost["messages"]["send"]): DrainHost {
  const unexpected = async () => { throw new Error("The fixture has no intents to run."); };
  return {
    messages: { verify: async () => true, send, find: async () => undefined }, target: () => undefined,
    intents: { verify: unexpected, execute: unexpected, lookup: unexpected },
    occupancy: async () => [{ session, state: "idle" }],
  };
}
