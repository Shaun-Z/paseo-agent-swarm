// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/handback-wire.e2e.test.ts
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { KernelClientError, type KernelV03Connection, type KernelV03Params } from "../../server/kernel-client";
import { contentDigest } from "../../server/primary/content-bundles";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { onlineConsumerOperationId } from "../../server/primary/online-handback";
import { hostClock } from "../../server/primary/settlement";
import { PrimaryTransition, transitionCommitPlanDigest } from "../../server/primary/transition";
import { operatorPtySkipReason, runKernelPty } from "../kernel-client/operator-pty";
import { enrolmentFixture } from "./enrolment-fixture";
import { approve, baselineFixture, binary, digest, leaseTtlMs, placement, policy } from "./kernel-fixture";

const minimumFrame = 16 * 1024;
const memberCount = 80;

/** A disposable Swarm that the production planner has switched to the kernel. No Driver ever attaches to it. */
async function cutover() {
  const x = await baselineFixture();
  const { operator } = x;
  const passphrase = randomBytes(24).toString("base64url");
  await runKernelPty(x.binary, x.home, ["operator", "passphrase", "set", "--id", x.operatorId],
    ["New passphrase: ", "Repeat the new passphrase: "], passphrase);
  const root = join(x.home, "plugin-control");
  await mkdir(root, { mode: 0o700 });
  const scope = { installation: randomUUID(), swarmId: x.swarm.swarm_id, projectRef: placement.project_ref,
    nodeId: x.driver.session.nodeId, kernelHome: x.home };
  const enrolment = enrolmentFixture(scope, { workspaceId: placement.workspace_ref, mode: "off" });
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
  return { ...x, passphrase, enrolment, scope, open };
}
type Cutover = Awaited<ReturnType<typeof cutover>>;

/** Begin the drain and stop at `settling`, with every revision taken from one live review. */
async function drain(x: Cutover, drainTimeoutMs: number) {
  const { operator, swarm } = x;
  const { fence, planner } = x.open();
  const mode = await operator.request("swarm.mode.get", swarm);
  const { record } = mode;
  const expected = { control: x.enrolment.revision(), mode: record.mode_revision, driver: record.driver_epoch, worker: record.worker_generation,
    placement: record.placement_revision, policy: mode.policy_revision, lineage: mode.lineage_revision };
  const closedAt = Date.now();
  // The kernel refuses `bindings` in a commit toward native, even an empty list.
  const commit = { operation_id: "fixture-hand-back" };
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
  const settling = await planner.prepareHandback(operator, blocked.revision, digest);
  return { fence, planner, expected, begun, settling, commit: { ...commit, transition_id: begun.transition_id } };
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
