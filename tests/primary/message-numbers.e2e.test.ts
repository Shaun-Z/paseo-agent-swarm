// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/message-numbers.e2e.test.ts
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { KernelV03Params, KernelV03Result } from "../../server/kernel-client";
import { AttachmentManager } from "../../server/primary/attachment";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { hostClock } from "../../server/primary/settlement";
import { transitionCommitPlanDigest } from "../../server/primary/transition";
import { operatorPtySkipReason } from "../kernel-client/operator-pty";
import { approve, binary, digest } from "./kernel-fixture";
import { nativeSide } from "./mirror-fixture";
import { nativeMessaging } from "./native-fixture";
import { drain, native, spawning, spawningSource } from "./switched-fixture";

type Session = KernelV03Result<"swarm.mode.commit">["sessions"][number]["session"];
type MessageId = KernelV03Result<"message.send">["message_id"];

/** One Swarm whose native messages go through the real tool and ledger, and whose switches go through the real kernel. */
async function swarm() {
  const paseo = await nativeMessaging();
  const x = await native(spawningSource, spawning);
  await initializeWorkerGenerations(x.root, x.scope.installation);
  const side = nativeSide(spawningSource);
  Object.assign(side.native, { receipts: [], runtime: ["lead", "worker"] });
  side.native.sessions.clear();
  for (const memberId of ["lead", "worker"]) side.native.sessions.set(`agent-${memberId}`, { state: "live", teamId: "team", memberId });
  const writeNumber = (_row: unknown, lastSeq: number) => paseo.writer.continueNumbers(paseo.row, lastSeq);
  side.writer.continueNumbers = writeNumber;
  const { ports } = x.enrolment;
  ports.native.lastSeq.mockImplementation(paseo.last);
  Object.assign(ports, { mirror: side.open() });
  const ledger = () => readFile(paseo.file, "utf8");

  let period = 0;
  /** Protect the row, review, approve and commit, as the plugin will do it. */
  async function toKernel() {
    const operation_id = `to-kernel-${++period}`;
    x.enrolment.edit(row => { row.primaryFence = true; });
    const { fence, planner } = x.open();
    const last_native_seq = await planner.lastNativeSeq();
    const { record, policy_revision, lineage_revision } = await x.operator.request("swarm.mode.get", x.swarm);
    const expected = { control: x.enrolment.revision(), mode: record.mode_revision, driver: record.driver_epoch, worker: record.worker_generation,
      placement: record.placement_revision, policy: policy_revision, lineage: lineage_revision };
    const sample = hostClock().sample();
    const { policy_digest } = await x.operator.request("policy.get", x.swarm);
    const begin: KernelV03Params<"swarm.mode.begin"> = { ...x.begin, operation_id, last_native_seq, resulting_policy_digest: policy_digest,
      expected_mode_revision: expected.mode, expected_policy_revision: expected.policy, expected_lineage_revision: expected.lineage,
      expected_placement_revision: expected.placement, expected_driver_epoch: expected.driver,
      host: { control_revision: expected.control, worker_ref: "numbers", barrier: { closed_at_ms: sample.wallMs, workers_quiesced: true } } };
    const commit = { operation_id, bindings: ["lead", "worker"].map(member_id =>
      ({ member_id, driver_id: x.driverId, binding: { kind: "paseo" as const, agent_id: `agent-${member_id}` } })) };
    const blocking = await planner.plan(x.operator, (await fence.read()).revision, { operationId: operation_id, target: "kernel_primary", expected,
      approvalExpiresAt: sample.wallMs + 60_000, paramsDigest: transitionCommitPlanDigest(commit), policyDigest: policy_digest,
      lineageDigest: digest, differencesDigest: digest, lastNativeSeq: last_native_seq }, { closedAt: sample.wallMs, deadline: sample.wallMs + 60_000 });
    await approve(x, "swarm.mode.begin", begin, x.passphrase);
    const begun = await planner.begin(x.operator, blocking.revision, begin);
    const unexpected = async () => { throw new Error("Nothing waits on the native side."); };
    const settled = await planner.settleNative(x.operator, blocking.revision, begun, sample, [], { lookup: unexpected, execute: unexpected }, () => true, digest);
    const committed = await planner.commit(x.operator, settled.revision, { ...commit, transition_id: begun.transition_id });
    if (committed.state !== "reconciling" || !("result" in committed.record.receipt)) throw new Error("The cutover did not commit.");
    const { sessions } = committed.record.receipt.result;
    await planner.finish(x.operator, committed.record.revision, async () => true);

    // The kernel takes messages only while a Driver is attached, so each period gets one of its own.
    const worker = (await WorkerGeneration.start(x.root, x.enrolment.control()))!;
    const client = x.openDriver();
    const { record: { mode_revision } } = await x.operator.request("swarm.mode.get", x.swarm);
    const attachment = await new AttachmentManager(worker, x.scope.nodeId, () => client.openV03()).attach(x.swarm.swarm_id, mode_revision);
    const from = sessions.find(item => item.member_id === "lead")!.session as Session;
    return { close: () => client.close(), send: async (summary: string, reply_to?: MessageId) => (await attachment.request("message.send", { ...x.swarm, from,
      to: "worker", idempotency_key: summary, thread_id: "numbers", summary, body: "Disposable fixture message", ...(reply_to && { reply_to }) })).message_id };
  }

  /** Commit a hand-back. The messages that nobody delivered expire at its deadline. */
  async function toNative() {
    const { planner, settling, begun, commit } = await drain(x, 1_000, `to-native-${period}`);
    await delay(Math.max(0, begun.drain_deadline_ms - Date.now()) + 50);
    const committed = await planner.commit(x.operator, settling.revision, commit);
    if (committed.state !== "reconciling") throw new Error(`The hand-back ended ${committed.state}.`);
    const { revision } = committed.record;
    return { finish: () => x.open().planner.finish(x.operator, revision, async () => true) };
  }
  const kernelMessage = async (message_id: MessageId) => (await x.operator.request("message.get", { message_id })).message;
  return { ...paseo, x, side, writeNumber, ledger, toKernel, toNative, kernelMessage };
}

const skip = !binary ? "set SWARM_KERNEL_BIN to a kernel executable" : operatorPtySkipReason;
describe.skipIf(!!skip)(`Message numbers across switches${skip ? ` (skipped: ${skip})` : ""}`, { timeout: 90_000 }, () => {
  it("uses no number twice in two full rounds, and every reply still names the right message", async () => {
    const s = await swarm();
    expect([await s.send("native one"), await s.send("native two")]).toEqual([true, true]);

    const first = await s.toKernel();
    const three = await first.send("kernel three");
    const four = await first.send("kernel four", three);
    expect([three.origin_seq, four.origin_seq]).toEqual([3, 4]);
    // The kernel has no message 2, so a reply there cannot end at another message.
    await expect(first.send("wrong", { ...three, origin_seq: 2 })).rejects.toThrow();
    first.close();
    await expect((await s.toNative()).finish()).resolves.toMatchObject({ phase: "stable", mode: "shadow" });

    await expect(s.send("wrong", "#3")).resolves.toBe(false);
    expect([await s.send("native five", "#2"), await s.send("native six", "#5")]).toEqual([true, true]);

    const second = await s.toKernel();
    const seven = await second.send("kernel seven", three);
    expect(seven.origin_seq).toBe(7);
    second.close();
    await (await s.toNative()).finish();
    await expect(s.send("native eight", "#1")).resolves.toBe(true);

    // Both sides show their own messages. The lines of the hand-backs are no messages.
    expect(await s.feed()).toEqual([[1, "native one", undefined], [2, "native two", undefined], [5, "native five", 2], [6, "native six", 5],
      [8, "native eight", 1]]);
    const kernel = await Promise.all([three, four, seven].map(s.kernelMessage));
    expect(kernel.map(message => [message.message_id.origin_seq, message.summary, message.reply_to?.origin_seq])).toEqual(
      [[3, "kernel three", undefined], [4, "kernel four", 3], [7, "kernel seven", 3]]);
  });

  it("writes the last number after a crash behind the kernel's commit, before any native message can be sent", async () => {
    const s = await swarm();
    await s.send("native one");
    const period = await s.toKernel();
    expect((await period.send("kernel two")).origin_seq).toBe(2);
    period.close();
    const before = await s.ledger();
    const { finish } = await s.toNative();

    // Two attempts fail, before and after the line is written. The row stays protected, so nothing native can be sent.
    s.side.writer.continueNumbers = async () => { throw new Error("fixture crash"); };
    await expect(finish()).rejects.toThrow("fixture crash");
    expect(await s.ledger()).toBe(before);
    expect(s.x.enrolment.row()).toMatchObject({ primaryFence: true });
    s.side.writer.continueNumbers = async (row, lastSeq) => { await s.writeNumber(row, lastSeq); throw new Error("fixture crash"); };
    await expect(finish()).rejects.toThrow("fixture crash");
    const line = '{"seq":2,"status":"kernel-handback"}\n';
    expect(await s.ledger()).toBe(before + line);
    expect(s.x.enrolment.row()).toMatchObject({ primaryFence: true });

    s.side.writer.continueNumbers = s.writeNumber;
    await expect(finish()).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(await s.ledger()).toBe(before + line);
    expect(s.x.enrolment.row()).not.toHaveProperty("primaryFence");
    await expect(s.send("native three")).resolves.toBe(true);
    expect((await s.feed()).map(([seq]) => seq)).toEqual([1, 3]);
  });
});
