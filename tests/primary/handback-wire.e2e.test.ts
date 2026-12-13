// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/handback-wire.e2e.test.ts
import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { KernelClientError, type KernelV03Connection, type KernelV03Params } from "../../server/kernel-client";
import { AttachmentManager, type DriverAttachment } from "../../server/primary/attachment";
import { ContentBundles, contentDigest } from "../../server/primary/content-bundles";
import { approvedDefinition } from "../../server/primary/definition-copies";
import type { DrainHost } from "../../server/primary/drain";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { saveGeneratedSession } from "../../server/primary/generated-sessions";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { ManagedPrimary } from "../../server/primary/managed";
import { onlineConsumerOperationId } from "../../server/primary/online-handback";
import { hostClock } from "../../server/primary/settlement";
import { PrimaryTransition, transitionCommitPlanDigest } from "../../server/primary/transition";
import { operatorPtySkipReason, runKernelPty } from "../kernel-client/operator-pty";
import { enrolmentFixture, fixtureDefinition } from "./enrolment-fixture";
import { approve, baselineFixture, binary, controlDirectory, digest, leaseTtlMs, placement, policy } from "./kernel-fixture";
import { liveSessions, nativeSide } from "./mirror-fixture";

const minimumFrame = 16 * 1024;
const memberCount = 80;

/** In the layout of the YAML writer, so that a hand-back changes only the one value. */
const spawningSource = `version: 2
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
const spawning: typeof policy = { ...policy, roles: [{ role_id: "member", grants: [{ capability: "swarm.spawn" }, { capability: "team.message" }] }],
  spawn_policy: { auto_approve: true, max_generated_members: 4, max_depth: 2, allowed_providers: ["claude"] } };

/** A disposable Swarm that the production planner has switched to the kernel. No Driver ever attaches to it. */
async function cutover(text = fixtureDefinition, approved = policy) {
  const x = await baselineFixture(approved, contentDigest(text));
  const { operator } = x;
  const passphrase = randomBytes(24).toString("base64url");
  await runKernelPty(x.binary, x.home, ["operator", "passphrase", "set", "--id", x.operatorId],
    ["New passphrase: ", "Repeat the new passphrase: "], passphrase);
  const root = await controlDirectory();
  const scope = { installation: randomUUID(), swarmId: x.swarm.swarm_id, projectRef: placement.project_ref,
    nodeId: x.driver.session.nodeId, kernelHome: x.home };
  const enrolment = enrolmentFixture(scope, { workspaceId: placement.workspace_ref, mode: "off" });
  enrolment.ports.native.definition.mockResolvedValue(text);
  const open = () => {
    const fence = new FenceStore(root, scope, enrolment.control);
    return { fence, planner: new PrimaryTransition(fence, new EffectGate(), () => true, enrolment.ports) };
  };
  const { fence, planner } = open();
  const { record, policy_revision, lineage_revision } = x.mode;
  const baseline = await fence.initialize(record.native_mode, { control: 1, mode: record.mode_revision, driver: record.driver_epoch,
    worker: record.worker_generation, placement: record.placement_revision, policy: policy_revision, lineage: lineage_revision });
  const sample = hostClock().sample();
  const begin = { ...x.begin, host: { ...x.begin.host, barrier: { ...x.begin.host.barrier, closed_at_ms: sample.wallMs } } };
  const commit = { operation_id: begin.operation_id, bindings: [] };
  const blocking = await planner.plan(operator, baseline.revision, {
    operationId: begin.operation_id, target: "kernel_primary", expected: baseline.revisions, approvalExpiresAt: sample.wallMs + 60_000,
    paramsDigest: transitionCommitPlanDigest(commit), policyDigest: begin.resulting_policy_digest!, lineageDigest: digest, differencesDigest: digest,
  }, { closedAt: sample.wallMs, deadline: sample.wallMs + 60_000 });
  await approve(x, "swarm.mode.begin", begin, passphrase);
  const transition = await planner.begin(operator, blocking.revision, begin);
  const native = async () => { throw new Error("The empty fixture cannot invoke settlement effects."); };
  const settled = await planner.settleNative(operator, blocking.revision, transition, sample, [], { lookup: native, execute: native }, () => true, digest);
  const committed = await planner.commit(operator, settled.revision, { ...commit, transition_id: transition.transition_id });
  if (committed.state !== "reconciling") throw new Error(`The fixture cutover ended ${committed.state}.`);
  await planner.finish(operator, committed.record.revision, async () => true);
  return { ...x, passphrase, enrolment, scope, root, open };
}
type Cutover = Awaited<ReturnType<typeof cutover>>;

/** Begin the drain with every revision taken from one live review. Nothing is delivered yet. */
async function startDrain(x: Cutover, drainTimeoutMs: number, operationId = "fixture-hand-back") {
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
async function drain(x: Cutover, drainTimeoutMs: number) {
  const started = await startDrain(x, drainTimeoutMs);
  return { ...started, settling: await started.planner.prepareHandback(x.operator, started.revision, digest) };
}

/** Bind both members and queue messages for `worker` through a Driver that is gone before the drain begins. */
async function queueMessages(x: Cutover, count: number, approved = x.policy,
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
async function adopt(x: Cutover) {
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
    openDriver: () => kernel.client("driver", driver.token, { versions: ["0.3"], capabilities: ["lifecycle"] }) };
  return { adopted, next };
}

/** An idle `worker` session and no intents. */
function drainHost(session: { session_id: string; epoch: number }, send: DrainHost["messages"]["send"]): DrainHost {
  const unexpected = async () => { throw new Error("The fixture has no intents to run."); };
  return {
    messages: { verify: async () => true, send, find: async () => undefined }, target: () => undefined,
    intents: { verify: unexpected, execute: unexpected, lookup: unexpected },
    occupancy: async () => [{ session, state: "idle" }],
  };
}

const skip = !binary ? "set SWARM_KERNEL_BIN to a kernel executable" : operatorPtySkipReason;
describe.skipIf(!!skip)(`Online hand-back over the kernel 0.3 socket${skip ? ` (skipped: ${skip})` : ""}`, () => {
  it("commits, verifies and consumes a hand-back with nothing to drain", async () => {
    const x = await cutover();
    const { planner, expected, begun, settling, commit } = await drain(x, 60_000);
    expect(begun.manifest_count).toBe(0);
    const committed = await planner.commit(x.operator, settling.revision, commit);
    if (committed.state !== "reconciling") throw new Error(`The hand-back ended ${committed.state}.`);
    const record = await planner.consumeHandback(x.operator, committed.record.revision);
    expect(record.handback).toMatchObject({ policy, lineage: [], intents: [], deliveries: [],
      header: { offline: false, transition_id: begun.transition_id, revisions: {
        mode_revision: { before: expected.mode, after: expected.mode + 1 }, driver_epoch: { before: expected.driver, after: expected.driver + 1 },
        placement_revision: { before: expected.placement, after: expected.placement } } } });
    expect(record.handback.header).not.toHaveProperty("operation_id");
    await expect(planner.finish(x.operator, committed.record.revision, async () => true)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  }, 60_000);

  it("delivers the queued messages during the drain and hands them back as delivered", async () => {
    const x = await cutover();
    const { operator } = x;
    const { worker, sessions } = await queueMessages(x, 2);

    const { fence, begun, commit, revision } = await startDrain(x, 60_000);
    expect(begun.manifest_count).toBe(2);
    const managed = new ManagedPrimary(fence, new EffectGate(Date.now, worker), x.enrolment.ports);
    const send = vi.fn<DrainHost["messages"]["send"]>(async () => ({ kind: "handed_off", evidence: "fixture-accepted" }));
    const drained = managed.drain(operator, x.openDriver(), worker, revision, drainHost(sessions.get("worker")!, send));
    await expect(drained).resolves.toEqual({ state: "drained", open: [], uncertain: [], failed: [], dropped: [], unlisted: [] });
    expect(send.mock.calls.map(([command]) => [command.message.summary, command.recipient.binding.agent_id])).toEqual(
      [["Queued message 1", "agent-worker"], ["Queued message 2", "agent-worker"]]);

    // Nothing is left, so the commit goes out long before the deadline.
    const settling = await managed.transition.prepareHandback(operator, revision, digest);
    const committed = await managed.transition.commit(operator, settling.revision, commit);
    expect(Date.now()).toBeLessThan(begun.drain_deadline_ms);
    if (committed.state !== "reconciling") throw new Error(`The hand-back ended ${committed.state}.`);
    const { handback } = await managed.transition.consumeHandback(operator, committed.record.revision);
    expect(handback.deliveries.map(item => item.state)).toEqual(Array(2).fill({ before: "queued", after: "handed_off" }));
    expect(send).toHaveBeenCalledTimes(2);
  }, 60_000);

  it("stops every generated member during the drain, names their sessions and ends them in the native files and sessions", async () => {
    const x = await cutover(spawningSource, spawning);
    const side = nativeSide(spawningSource);
    Object.assign(x.enrolment.ports, { mirror: side.open() });
    const start = (memberId: string) => { side.native.sessions.set(`agent-${memberId}`, { state: "live", teamId: "team", memberId }); };
    side.native.sessions.clear();
    ["lead", "worker", "helper-a"].forEach(start);
    Object.assign(side.native, { receipts: ["helper-a"], runtime: ["lead", "worker", "helper-a"] });
    const { operator, swarm } = x;
    const bundles = new ContentBundles(x.root);
    const launch = { launch_digest: await bundles.put("launch", "{}"), prompt_digest: await bundles.put("prompt", "Fixture prompt") };
    // `helper-a` has a session and a waiting message. The create of `helper-b` is still pending when the drain begins.
    const { worker, sessions } = await queueMessages(x, 1, spawning, async (attachment, bound) => {
      const from = bound.get("lead")!;
      const spawn = (member_id: string) => attachment.request("member.spawn", { ...swarm, parent: from, member_id, provider: "claude", grants: [],
        request_digest: digest, ...launch, replay_key: `spawn-${member_id}`, operation_id: `spawn-${member_id}` });
      await expect(spawn("helper-a")).resolves.toMatchObject({ outcome: "admitted" });
      const [create] = (await attachment.request("driver.intents", { ...swarm, max: 1 })).intents;
      await attachment.request("session.bind", { ...swarm, member_id: "helper-a", intent_id: create.intent_id,
        binding: { kind: "paseo", agent_id: "agent-helper-a" }, operation_id: "bind-helper-a" });
      const { members } = await operator.request("lineage.get", swarm);
      await saveGeneratedSession(x.open().fence, { memberId: "helper-a", agentId: "agent-helper-a", generation: members[0]!.generation });
      await attachment.request("message.send", { ...swarm, from, to: "helper-a", idempotency_key: "to-helper-a", thread_id: "drain",
        summary: "Message to a helper", body: "Disposable fixture message" });
      await expect(spawn("helper-b")).resolves.toMatchObject({ outcome: "admitted" });
    });

    const { fence, begun, commit, revision, expected } = await startDrain(x, 60_000);
    expect(begun.manifest_count).toBe(3);
    const managed = new ManagedPrimary(fence, new EffectGate(Date.now, worker), x.enrolment.ports);
    // Stop All needs no passphrase, so nothing here asks for an approval.
    const stop = () => managed.stop(operator, { scope: "stop_all" }, "fixture-stop");
    let stopped: Awaited<ReturnType<typeof stop>> | undefined;
    const send = vi.fn<DrainHost["messages"]["send"]>(async () => ({ kind: "handed_off", evidence: "fixture-accepted" }));
    const execute = vi.fn<DrainHost["intents"]["execute"]>(async () => {
      stopped = await stop();
      start("helper-b");
      side.created.set("spawn-helper-b", "agent-helper-b");
      return { kind: "bound", binding: { kind: "paseo", agent_id: "agent-helper-b" }, ready: true, evidence: "fixture-created" };
    });
    const host: DrainHost = { ...drainHost(sessions.get("worker")!, send),
      target: intent => ({ policyRevision: expected.policy, placementRevision: expected.placement, projectRef: placement.project_ref,
        workspaceRef: placement.workspace_ref, member: { id: intent.member_id!, generation: intent.generation } }),
      intents: { verify: async () => true, execute, lookup: async () => ({ state: "not_attempted" }) } };
    const drained = await managed.drain(operator, x.openDriver(), worker, revision, host);
    expect(drained).toMatchObject({ state: "drained", open: [], uncertain: [], unlisted: [],
      failed: [{ kind: "intent", reason: "superseded" }], dropped: [{ kind: "message", state: "expired" }] });
    expect(send.mock.calls.map(([command]) => command.recipient.binding.agent_id)).toEqual(["agent-worker"]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(stopped?.terminated.map(item => [item.member_id, item.reason]).sort()).toEqual([["helper-a", "stop_all"], ["helper-b", "stop_all"]]);
    // The create had not returned yet, so its agent ID was still unknown.
    expect(stopped?.running?.map(item => [item.memberId, item.agentId]).sort()).toEqual([["helper-a", "agent-helper-a"], ["helper-b", undefined]]);

    // A repeat returns the first result. A new operation after a restart ends nobody, and the list is still complete.
    const agents = [["helper-a", "agent-helper-a"], ["helper-b", "agent-helper-b"]];
    const repeated = await stop();
    expect(repeated.terminated).toEqual(stopped?.terminated);
    expect(repeated.running?.map(item => [item.memberId, item.agentId]).sort()).toEqual(agents);
    const restarted = new ManagedPrimary(x.open().fence, new EffectGate(), x.enrolment.ports);
    const again = await restarted.stop(operator, { scope: "stop_all" }, "fixture-stop-again");
    expect(again.terminated).toEqual([]);
    expect(again.running?.map(item => [item.memberId, item.agentId]).sort()).toEqual(agents);

    const settling = await managed.transition.prepareHandback(operator, revision, digest);
    const committed = await managed.transition.commit(operator, settling.revision, commit);
    if (committed.state !== "reconciling") throw new Error(`The hand-back ended ${committed.state}.`);
    // The kernel no longer ends members, but still proves that this stop took effect.
    await expect(stop()).resolves.toEqual({ terminated: stopped?.terminated, running: undefined });
    await expect(managed.stop(operator, { scope: "stop_all" }, "too-late")).rejects.toMatchObject({ reason: "handback_unfinished" });
    const { handback } = await managed.transition.consumeHandback(operator, committed.record.revision);
    expect(handback.policy).toEqual({ ...spawning, spawn_policy: { ...spawning.spawn_policy, auto_approve: false } });
    // Stop All raises the policy revision and keeps the plugin digest, so the copy from the cutover is still the right one.
    const { digest: accepted } = await operator.request("policy.get", swarm);
    expect(accepted).toBe(x.digest);
    await expect(approvedDefinition(fence, accepted)).resolves.toBe(spawningSource);
    const { policy_revision, lineage_revision } = handback.header.revisions;
    expect(policy_revision).toMatchObject({ before: expected.policy, after: expected.policy + 1 });
    expect(lineage_revision.after).toBeGreaterThan(expected.lineage);
    expect(handback.intents.filter(item => item.kind !== "create").map(item => [item.kind, item.binding?.agent_id, item.state.after, item.reason]).sort())
      .toEqual([["archive", "agent-helper-a", "failed", "switch_abandoned"], ["cleanup", undefined, "failed", "switch_abandoned"]]);

    // Stop in the middle of the native changes. Another worker finishes them from disk.
    expect(side.log).toEqual([]);
    side.crash.at = 3;
    await expect(managed.transition.finish(operator, committed.record.revision, async () => true)).rejects.toThrow("fixture crash");
    expect(x.enrolment.row()).toMatchObject({ primaryFence: true });
    await expect(x.open().planner.finish(operator, committed.record.revision, async () => true)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
    expect([...side.log].sort()).toEqual(["archive agent-helper-a", "archive agent-helper-b", "definition", "receipts", "receipts", "runtime"]);
    expect(liveSessions(side)).toEqual(["agent-lead", "agent-worker"]);
    expect(side.native).toMatchObject({ text: spawningSource.replace("autoApprove: true", "autoApprove: false"), receipts: [], runtime: ["lead", "worker"] });
  }, 60_000);

  it("returns a message of a Swarm that never switched but shares the Driver credential", async () => {
    const x = await cutover();
    const { operator } = x;
    // The Operator has a passphrase by now, so each of these writes needs its approval.
    const register: KernelV03Params<"swarm.register"> = { locator: "foreign-project", team_id: "foreign", operation_id: "foreign-register",
      registration: { project_ref: "foreign-project", workspace_ref: "foreign-workspace", team_title: "Foreign fixture" } };
    await approve(x, "swarm.register", register, x.passphrase);
    const foreign = { swarm_id: (await operator.request("swarm.register", register)).swarm_id };
    const baseline: KernelV03Params<"policy.commit"> = { ...foreign, expected_revision: 0, digest, policy, operation_id: "foreign-baseline" };
    await approve(x, "policy.commit", baseline, x.passphrase);
    await operator.request("policy.commit", baseline);
    const other = x.openDriver();
    const connection = await other.openV03();
    const bind = (member_id: string) => connection.request("session.bind", { ...foreign, member_id,
      binding: { kind: "paseo", agent_id: `foreign-${member_id}` }, operation_id: `foreign-bind-${member_id}` });
    const { session: from } = await bind("lead");
    await bind("worker");
    // It is admitted first, so the kernel offers it before this Swarm's own message.
    const { message_id, delivery_id } = await connection.request("message.send", { ...foreign, from, to: "worker", idempotency_key: "foreign",
      thread_id: "foreign", summary: "Foreign message", body: "Disposable fixture message" });
    other.close();
    const { worker, sessions } = await queueMessages(x, 1);

    const { fence, begun, revision } = await startDrain(x, 60_000);
    expect(begun.manifest_count).toBe(1);
    const before = await operator.request("message.get", { message_id });
    expect(before.message.delivery).toMatchObject({ state: "queued", outcome_unknown: false });
    const send = vi.fn<DrainHost["messages"]["send"]>(async () => ({ kind: "handed_off", evidence: "fixture-accepted" }));
    const managed = new ManagedPrimary(fence, new EffectGate(Date.now, worker), x.enrolment.ports);
    const drained = managed.drain(operator, x.openDriver(), worker, revision, drainHost(sessions.get("worker")!, send));
    await expect(drained).resolves.toMatchObject({ state: "stalled", reason: "foreign_delivery", open: [{ kind: "message", state: "queued" }],
      uncertain: [], failed: [], unlisted: [{ item_ref: delivery_id, reason: "foreign_delivery" }] });
    expect(send).not.toHaveBeenCalled();
    expect((await operator.request("message.get", { message_id })).message).toEqual(before.message);
  }, 60_000);

  it("hands back a Swarm that another operator adopted, and names the message for the earlier Driver's session as expired", async () => {
    const x = await cutover();
    const { swarm } = x;
    const { worker, sessions } = await queueMessages(x, 1);
    const stable = await x.open().fence.read();
    expect(stable).toMatchObject({ phase: "stable", mode: "kernel_primary" });

    const { adopted, next } = await adopt(x);
    expect(adopted).toMatchObject({ authority: "kernel", mode_revision: stable.revisions.mode });
    expect(adopted).not.toHaveProperty("closed_transition");
    const before = await next.operator.request("swarm.mode.get", swarm);
    expect(before).toMatchObject({ record: { authority: "kernel", mode_revision: stable.revisions.mode } });
    expect(before).not.toHaveProperty("last_handback");

    const { fence, begun, commit, revision, expected } = await startDrain(next, 5_000);
    expect(begun.manifest_count).toBe(1);
    const managed = new ManagedPrimary(fence, new EffectGate(Date.now, worker), x.enrolment.ports);
    const send = vi.fn<DrainHost["messages"]["send"]>();
    // The old session still runs, but the kernel leases its messages only to the revoked Driver.
    const drained = await managed.drain(next.operator, next.openDriver(), worker, revision, drainHost(sessions.get("worker")!, send));
    expect(drained).toMatchObject({ state: "deadline", open: [{ kind: "message", state: "queued" }], uncertain: [], failed: [], dropped: [], unlisted: [] });
    expect(send).not.toHaveBeenCalled();

    const settling = await managed.transition.prepareHandback(next.operator, revision, digest);
    const committed = await managed.transition.commit(next.operator, settling.revision, commit);
    if (committed.state !== "reconciling") throw new Error(`The hand-back ended ${committed.state}.`);
    const { handback, handback_digest } = await managed.transition.consumeHandback(next.operator, committed.record.revision);
    expect(handback.deliveries.map(item => [item.state, item.reason])).toEqual([[{ before: "queued", after: "expired" }, "switch_abandoned"]]);
    await expect(managed.transition.finish(next.operator, committed.record.revision, async () => true))
      .resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
    await expect(next.operator.request("swarm.mode.get", swarm)).resolves.toMatchObject({
      record: { authority: "native", mode_revision: expected.mode + 1 }, last_handback: { handback_id: handback.header.handback_id, handback_digest } });
  }, 60_000);

  it("restarts a hand-back after the Swarm moved to another Workspace in between", async () => {
    const x = await cutover();
    const { operator, swarm } = x;
    const { worker } = await queueMessages(x, 0);
    const restore: KernelV03Params<"policy.commit"> = { ...swarm, operation_id: "fixture-restore", digest: x.digest, policy: x.policy,
      expected_revision: (await operator.request("swarm.mode.get", swarm)).policy_revision, plan: [],
      workspace: { project_ref: placement.project_ref, replay_key: "fixture-workspace" } };
    await approve(x, "policy.commit", restore, x.passphrase);
    await operator.request("policy.commit", restore);
    const first = await startDrain(x, 60_000);
    expect(first.begun.manifest_count).toBe(1);

    // This plugin refuses the intent during a drain. An older worker of the same host could still complete it.
    const old = x.openDriver();
    const attachment = await new AttachmentManager(worker, x.scope.nodeId, () => old.openV03()).attach(swarm.swarm_id, first.expected.mode);
    const [intent] = (await attachment.request("driver.intents", { ...swarm, max: 1 })).intents;
    expect(intent).toMatchObject({ kind: "workspace" });
    await expect(attachment.request("driver.intent_report", { intent_id: intent!.intent_id, lease_epoch: intent!.lease_epoch,
      outcome: { kind: "done", placement: { ...placement, workspace_ref: "moved-workspace" } } })).resolves.toEqual({ state: "done" });
    old.close();
    await expect(first.planner.prepareHandback(operator, first.revision, digest)).rejects.toMatchObject({ reason: "handback_restart_required" });

    await first.planner.abort(operator, first.revision, "The Workspace changed.");
    await expect(first.planner.cancel(operator, first.revision)).rejects.toMatchObject({ reason: "placement_changed" });
    x.enrolment.saved.workspaceId = "moved-workspace";
    await expect(first.planner.cancel(operator, first.revision)).resolves.toMatchObject({ phase: "stable", mode: "kernel_primary",
      revisions: { placement: first.expected.placement + 1 } });
    expect(x.enrolment.row()).toMatchObject({ workspaceId: "moved-workspace", primaryFence: true });

    const second = await startDrain(x, 60_000, "second-hand-back");
    const settling = await second.planner.prepareHandback(operator, second.revision, digest);
    const committed = await second.planner.commit(operator, settling.revision, second.commit);
    if (committed.state !== "reconciling") throw new Error(`The hand-back ended ${committed.state}.`);
    await expect(second.planner.finish(operator, committed.record.revision, async () => true)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).toMatchObject({ workspaceId: "moved-workspace" });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  }, 60_000);

  it("finishes a hand-back after the Operator's token was rotated in the middle of it", async () => {
    const x = await cutover();
    const { worker, sessions } = await queueMessages(x, 1);
    const { fence, begun, commit, revision } = await startDrain(x, 60_000);
    const { principalId, token } = await x.kernel.rotateOperator(x.operatorId);
    expect(principalId).toBe(x.operatorId);
    // The kernel closes the old connection. The error depends on whether that close or the request is first.
    await expect(x.operator.request("swarm.mode.get", x.swarm)).rejects.toBeInstanceOf(KernelClientError);

    // The same Operator goes on with the new token. The rotation deleted its passphrase, and nothing here needs one.
    const operator = await x.kernel.client("operator", token, { versions: ["0.3"] }).openV03();
    const managed = new ManagedPrimary(fence, new EffectGate(Date.now, worker), x.enrolment.ports);
    const send = vi.fn<DrainHost["messages"]["send"]>(async () => ({ kind: "handed_off", evidence: "fixture-accepted" }));
    await expect(managed.drain(operator, x.openDriver(), worker, revision, drainHost(sessions.get("worker")!, send)))
      .resolves.toMatchObject({ state: "drained" });
    expect(send).toHaveBeenCalledTimes(1);
    const settling = await managed.transition.prepareHandback(operator, revision, digest);
    const committed = await managed.transition.commit(operator, settling.revision, commit);
    expect(Date.now()).toBeLessThan(begun.drain_deadline_ms);
    if (committed.state !== "reconciling") throw new Error(`The hand-back ended ${committed.state}.`);
    await expect(managed.transition.finish(operator, committed.record.revision, async () => true))
      .resolves.toMatchObject({ phase: "stable", mode: "shadow" });
  }, 60_000);

  it.each(["open", "committed"] as const)("continues after `swarm adopt` when the earlier hand-back is %s", async state => {
    const x = await cutover();
    const { swarm } = x;
    const { revision, begun, commit, planner, expected } = await startDrain(x, 60_000);
    if (state === "committed") {
      const settling = await planner.prepareHandback(x.operator, revision, digest);
      const lost: KernelV03Connection = { ...x.operator, async request(method, params) {
        const result = await x.operator.request(method, params);
        if (method === "swarm.mode.commit") throw new KernelClientError("kernel_unavailable", "The fixture lost the commit reply.");
        return result;
      } };
      await expect(planner.commit(lost, settling.revision, commit)).rejects.toMatchObject({ code: "kernel_unavailable" });
    }
    const { adopted, next } = await adopt(x);
    expect(adopted.closed_transition).toEqual(state === "open" ? { transition_id: begun.transition_id, to: "native", phase: "draining_out",
      operation_id: commit.operation_id } : undefined);

    const { fence, planner: restarted } = x.open();
    await expect(restarted.recover(next.operator)).resolves.toEqual({ state: "blocked", reason: "foreign_operator" });
    const taken = await restarted.takeOver(next.operator, (await fence.read()).revision);
    let last = taken;
    if (state === "open") {
      expect(taken).toMatchObject({ phase: "stable", mode: "kernel_primary", binding: { operatorId: next.operatorId } });
      const second = await startDrain(next, 60_000, "second-hand-back");
      const settling = await second.planner.prepareHandback(next.operator, second.revision, digest);
      const committed = await second.planner.commit(next.operator, settling.revision, second.commit);
      if (committed.state !== "reconciling") throw new Error(`The hand-back ended ${committed.state}.`);
      last = committed.record;
    } else expect(taken).toMatchObject({ phase: "reconciling", receipt: { adopted: true, result: { mode_revision: expected.mode + 1 } } });
    await expect(x.open().planner.finish(next.operator, last.revision, async () => true)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
    const { record, last_handback } = await next.operator.request("swarm.mode.get", swarm);
    expect(record).toMatchObject({ authority: "native", mode_revision: expected.mode + 1 });
    await expect(next.operator.request("swarm.handback.get", { ...swarm, handback_id: last_handback!.handback_id, part: "header" }))
      .resolves.toMatchObject({ header: { consumed: { consumer_operation_id: expect.any(String) } } });
  }, 60_000);

  it("lets the new Driver complete the create, reset and rebind that a revoked Driver left behind", async () => {
    const x = await cutover();
    const { operator, swarm } = x;
    const { worker, sessions } = await queueMessages(x, 1);
    const bundles = new ContentBundles(x.root);
    const launch = { launch_digest: await bundles.put("launch", "{}"), prompt_digest: await bundles.put("prompt", "Fixture prompt") };
    const larger: typeof policy = { ...policy, members: [...policy.members, { member_id: "extra", role_id: "member", provider: "claude" }] };
    const apply: KernelV03Params<"policy.commit"> = { ...swarm, operation_id: "fixture-apply", policy: larger,
      digest: contentDigest(JSON.stringify(larger)), expected_revision: (await operator.request("swarm.mode.get", swarm)).policy_revision,
      plan: [{ action: "create", member_id: "extra", ...launch, replay_key: "inherited-create" },
        { action: "reset", member_id: "lead", expected_session: sessions.get("lead")!, ...launch, replay_key: "inherited-reset" }] };
    await approve(x, "policy.commit", apply, x.passphrase);
    await operator.request("policy.commit", apply);
    const move: KernelV03Params<"placement.change"> = { ...swarm, operation_id: "fixture-move",
      expected_placement_revision: (await operator.request("swarm.mode.get", swarm)).record.placement_revision,
      placement: { ...placement, workspace_ref: "moved-workspace" },
      rebind: [{ member_id: "worker", expected_session: sessions.get("worker")!, replay_key: "inherited-rebind" }] };
    await approve(x, "placement.change", move, x.passphrase);
    const { placement_revision } = await operator.request("placement.change", move);

    const { next } = await adopt(x);
    x.enrolment.saved.workspaceId = "moved-workspace";
    await expect(x.open().planner.takeOver(next.operator, (await x.open().fence.read()).revision)).resolves.toMatchObject({
      phase: "stable", mode: "kernel_primary", revisions: { placement: placement_revision }, binding: { operatorId: next.operatorId } });

    const { fence, begun, commit, revision, expected } = await startDrain(next, 60_000);
    expect(begun.manifest_count).toBe(4);
    const managed = new ManagedPrimary(fence, new EffectGate(Date.now, worker), x.enrolment.ports);
    const send = vi.fn<DrainHost["messages"]["send"]>(async () => ({ kind: "handed_off", evidence: "fixture-accepted" }));
    // A create and a reset start a session. A rebind keeps the native one.
    const agent = (kind: string, memberId: string) => kind === "rebind" ? `agent-${memberId}` : `next-${memberId}`;
    const execute = vi.fn<DrainHost["intents"]["execute"]>(async ({ intent }) => ({ kind: "bound", ready: true, evidence: "fixture-bound",
      binding: { kind: "paseo", agent_id: agent(intent.kind, intent.member_id!) } }));
    const host: DrainHost = { messages: { verify: async () => true, send, find: async () => undefined }, occupancy: async () => [],
      target: intent => ({ policyRevision: expected.policy, placementRevision: expected.placement, projectRef: placement.project_ref,
        workspaceRef: "moved-workspace", member: { id: intent.member_id!, generation: intent.generation, ...(intent.expected_session && {
          session: intent.expected_session, binding: { kind: "paseo", agent_id: `agent-${intent.member_id}` } }) } }),
      intents: { verify: async () => true, execute, lookup: async () => ({ state: "not_attempted" }) } };
    await expect(managed.drain(next.operator, next.openDriver(), worker, revision, host)).resolves.toEqual(
      { state: "drained", open: [], uncertain: [], failed: [], dropped: [], unlisted: [] });
    expect(execute.mock.calls.map(([{ intent }]) => [intent.kind, intent.member_id]).sort())
      .toEqual([["create", "extra"], ["rebind", "worker"], ["reset", "lead"]]);
    // The rebind gives `worker` a session of the new Driver, so the waiting message can leave too.
    expect(send.mock.calls.map(([command]) => command.recipient.binding.agent_id)).toEqual(["agent-worker"]);

    const settling = await managed.transition.prepareHandback(next.operator, revision, digest);
    const committed = await managed.transition.commit(next.operator, settling.revision, commit);
    if (committed.state !== "reconciling") throw new Error(`The hand-back ended ${committed.state}.`);
    const { handback } = await managed.transition.consumeHandback(next.operator, committed.record.revision);
    expect(handback.intents.map(item => [item.kind, item.state.after]).sort()).toEqual([["create", "done"], ["rebind", "done"], ["reset", "done"]]);
    expect(handback.deliveries.map(item => item.state.after)).toEqual(["handed_off"]);
  }, 60_000);

  it("settles unleased work at the deadline without a Driver, and recovers a lost consume reply across a kernel restart", async () => {
    const x = await cutover();
    const { operator, swarm } = x;
    const members = Array.from({ length: memberCount }, (_, index) => ({ member_id: index ? `member-${index}` : "lead", role_id: "member", provider: "claude" }));
    const larger = { ...policy, members };
    const create: KernelV03Params<"policy.commit"> = {
      ...swarm, expected_revision: (await operator.request("swarm.mode.get", swarm)).policy_revision, operation_id: "fixture-create-members",
      policy: larger, digest: contentDigest(JSON.stringify(larger)),
      plan: members.map(({ member_id }) => ({ action: "create", member_id, launch_digest: digest, prompt_digest: digest, replay_key: `create-${member_id}` })),
    };
    await approve(x, "policy.commit", create, x.passphrase);
    const { intents } = await operator.request("policy.commit", create);
    expect(intents).toHaveLength(memberCount);

    const { fence, planner, begun, settling, commit } = await drain(x, 15_000);
    expect(begun.manifest_count).toBe(memberCount);
    expect(Date.now()).toBeLessThan(begun.drain_deadline_ms);
    await expect(planner.commit(operator, settling.revision, commit)).rejects.toMatchObject({ code: "conflict", reason: "drain_pending" });
    const waiting = await fence.read();
    expect(waiting.phase).toBe("awaiting_receipt");

    // The smallest frame makes the real kernel page the record.
    await x.kernel.stop();
    await writeFile(join(x.home, "config.json"), JSON.stringify({ format: 1, lease_ttl_ms: leaseTtlMs, max_frame: minimumFrame }), { mode: 0o600 });
    await x.kernel.start();
    await delay(Math.max(0, begun.drain_deadline_ms - Date.now() + 1));
    const second = await x.openOperator();
    const committed = await planner.commit(second, waiting.revision, commit);
    if (committed.state !== "reconciling") throw new Error(`The hand-back ended ${committed.state}.`);

    const pages: string[] = [];
    const interrupted: KernelV03Connection = { ...second, async request(method, params) {
      if (method === "swarm.handback.get") pages.push((params as unknown as KernelV03Params<"swarm.handback.get">).part);
      const result = await second.request(method, params);
      if (method === "swarm.handback.consume") {
        await x.kernel.stop("SIGKILL");
        throw new KernelClientError("kernel_unavailable", "The fixture lost the consume reply.");
      }
      return result;
    } };
    const mirror = vi.fn(async () => true);
    await expect(planner.finish(interrupted, committed.record.revision, mirror)).rejects.toMatchObject({ code: "kernel_unavailable" });
    expect(mirror).not.toHaveBeenCalled();
    expect(pages.filter(part => part === "intents").length).toBeGreaterThan(1);
    expect((await readdir(fence.directory)).filter(name => name.startsWith("online-handback-"))).toHaveLength(1);
    expect(await fence.read()).toEqual(committed.record);

    await x.kernel.start();
    const third = await x.openOperator();
    const restarted = x.open();
    await expect(restarted.planner.recover(third)).resolves.toEqual(committed);
    const { handback } = await restarted.planner.consumeHandback(third, committed.record.revision);
    expect(handback.policy).toEqual(larger);
    expect(handback.deliveries).toEqual([]);
    expect(handback.intents.map(item => item.intent_id).sort()).toEqual(intents!.map(item => item.intent_id).sort());
    for (const intent of handback.intents) {
      expect(intent).toMatchObject({ kind: "create", state: { before: "pending", after: "failed" }, reason: "switch_abandoned", outcome_unknown: false });
    }
    const { handback_id, handback_digest } = handback.header;
    await expect(third.request("swarm.handback.get", { ...swarm, handback_id, part: "header" })).resolves.toMatchObject({
      header: { consumed: { consumer_operation_id: onlineConsumerOperationId(x.scope, begun.transition_id) } },
    });
    await expect(third.request("swarm.handback.consume", { ...swarm, handback_id, handback_digest, consumer_operation_id: "another-consumer" }))
      .rejects.toMatchObject({ code: "conflict", reason: "already_consumed" });
    await expect(restarted.planner.finish(third, committed.record.revision, mirror)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  }, 100_000);
});
