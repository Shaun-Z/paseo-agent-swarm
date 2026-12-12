import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, open, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { z } from "zod";
import { downgradeCliV03 } from "../../server/kernel-client/wire-v03";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { contentDigest } from "../../server/primary/content-bundles";
import { consumeOfflineDowngrade, digestHandback, offlineConsumerOperationId, offlineRecordLimit, type DowngradeRequest, type OfflineDowngradeCli } from "../../server/primary/downgrade";
import { OfflineDowngradeFiles } from "../../server/primary/downgrade-files";
import { EffectGate } from "../../server/primary/effect-gate";
import { PrimaryTransition } from "../../server/primary/transition";
import { FenceStore } from "../../server/primary/fence-store";
import { fakeKernel, signedHello } from "../kernel-client/fake-kernel";
import { offlineFixtures } from "../kernel-client/wire-v03-fixtures";
import { enrolmentFixture } from "./enrolment-fixture";

const operatorId = "op_00000000000000000000000001";
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const digest = (value: Record<string, unknown>) => contentDigest(serializeObject(value, FRAME_MAX, true));

type Handback = z.output<typeof downgradeCliV03.handback_record>["handback"];

async function fixture(fill?: (handback: Handback) => void, existingKernelHome?: string) {
  const root = await mkdtemp(join(tmpdir(), "offline-downgrade-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const kernelHome = existingKernelHome ?? join(root, "kernel");
  if (!existingKernelHome) await mkdir(kernelHome, { mode: 0o700 });
  const installation = randomUUID();
  const { transition_id: _transition, ...saved } = structuredClone(offlineFixtures.record.handback.header);
  const header: z.output<typeof downgradeCliV03.handback_record>["handback"]["header"] = saved;
  const request: DowngradeRequest = {
    swarm_id: header.swarm_id, operation_id: saved.operation_id, native_mode: "shadow",
    expected_mode_revision: 1, expected_policy_revision: 1, expected_lineage_revision: 1,
    expected_placement_revision: 1, expected_driver_epoch: 1,
  };
  const before = { before: 1, after: 1 };
  header.revisions = { policy_revision: before, lineage_revision: before, placement_revision: before,
    mode_revision: { before: 1, after: 2 }, driver_epoch: { before: 1, after: 2 } };
  const handback: Handback = { ...structuredClone(offlineFixtures.record.handback), header };
  fill?.(handback);
  const { handback_digest: _old, ...storedHeader } = header;
  const handbackDigest = fill ? digestHandback(handback) : digest({ ...handback, header: storedHeader });
  header.handback_digest = handbackDigest;
  const receipt = { format: 1, receipt_id: header.handback_id, swarm_id: header.swarm_id,
    operation_id: request.operation_id, handback_digest: handbackDigest };
  const record = { format: 1, handback, handback_digest: handbackDigest, consumed: null as null | {
    consumed_at_ms: number; consumer_operation_id: string;
  } };
  const scope = { installation, kernelHome, projectRef: "fixture", nodeId: header.node_id, swarmId: header.swarm_id };
  const enrolment = enrolmentFixture(scope);
  const fence = new FenceStore(root, scope, enrolment.control, () => 100);
  const revisions = { control: 1, mode: 1, driver: 1, worker: 1, placement: 1, policy: 1, lineage: 1 };
  await fence.initialize("kernel_primary", revisions);
  await fence.advance(1, { phase: "requested", operatorId, plan: {
    operationId: request.operation_id, target: "shadow", expected: revisions, approvalExpiresAt: 1000,
    paramsDigest: digest({ method: "swarm.downgrade", params: request }), policyDigest: handbackDigest,
    lineageDigest: handbackDigest, differencesDigest: handbackDigest,
  } });
  await fence.advance(2, { phase: "blocking", barrier: { closedAt: 100, deadline: 200 } });
  await fence.advance(3, { phase: "settling", settlement: { manifestDigest: handbackDigest, quiescenceProof: handbackDigest, dispositions: [] } });
  await fence.advance(4, { phase: "awaiting_receipt" });

  const stopAndQuiesce = vi.fn(async () => true);
  const downgrade = vi.fn<OfflineDowngradeCli["downgrade"]>(async () => ({ receipt: bytes(receipt), record: bytes(record) }));
  const consume = vi.fn<OfflineDowngradeCli["consume"]>(async (_scope, _receipt, consumer_operation_id) => {
    record.consumed = { consumed_at_ms: 100, consumer_operation_id };
    header.consumed = record.consumed;
    return bytes(record);
  });
  const run = (input: unknown = request) => consumeOfflineDowngrade(fence, 5, input, stopAndQuiesce, { downgrade, consume });
  return { record, receipt, request, fence, enrolment, stopAndQuiesce, downgrade, consume, run };
}

it("quiesces the Driver, verifies the receipt and record, and reuses the consume ID after a lost reply", { timeout: 15_000 }, async () => {
  const x = await fixture();
  const commit = x.consume.getMockImplementation()!;
  x.consume.mockImplementationOnce(async (...args) => { await commit(...args); throw new Error("fixture lost reply"); });
  await expect(x.run()).rejects.toThrow("fixture lost reply");
  await expect(x.run()).resolves.toMatchObject({ handback_digest: x.receipt.handback_digest, consumed: x.record.consumed });
  expect(x.stopAndQuiesce.mock.invocationCallOrder[0]).toBeLessThan(x.downgrade.mock.invocationCallOrder[0]!);
  expect(x.consume.mock.calls[0]).toEqual(x.consume.mock.calls[1]);
  await expect(x.fence.read()).resolves.toMatchObject({ phase: "awaiting_receipt" });
});

it("validates the request and refuses to call the CLI without Driver quiescence", { timeout: 15_000 }, async () => {
  const x = await fixture();
  await expect(x.run({ ...x.request, expected_mode_revision: "1" })).rejects.toMatchObject({ reason: "invalid_downgrade_request" });
  await expect(x.run({ ...x.request, expected_mode_revision: 2 })).rejects.toMatchObject({ reason: "fence_changed" });
  expect(x.stopAndQuiesce).not.toHaveBeenCalled();
  x.stopAndQuiesce.mockResolvedValueOnce(false);
  await expect(x.run()).rejects.toMatchObject({ reason: "driver_not_quiesced" });
  expect(x.downgrade).not.toHaveBeenCalled();
  expect(x.consume).not.toHaveBeenCalled();
});

it.each(["invalid receipt", "foreign receipt", "invalid record", "changed record", "foreign consumer"])(
  "fails closed before consume for %s", { timeout: 15_000 }, async sample => {
    const x = await fixture();
    switch (sample) {
      case "invalid receipt": x.receipt.format = 2; break;
      case "foreign receipt": x.receipt.operation_id = "foreign"; break;
      case "invalid record": x.record.format = 2; break;
      case "changed record": x.record.handback.header.committed_at_ms++; break;
      case "foreign consumer":
        x.record.consumed = { consumed_at_ms: 100, consumer_operation_id: "foreign" };
        x.record.handback.header.consumed = x.record.consumed;
        break;
    }
    const reason = sample.startsWith("invalid") ? "invalid_handback" :
      sample === "foreign consumer" ? "handback_already_consumed" : "handback_mismatch";
    await expect(x.run()).rejects.toMatchObject({ reason });
    expect(x.consume).not.toHaveBeenCalled();
    await expect(x.fence.read()).resolves.toMatchObject({ phase: "awaiting_receipt" });
  },
);

const allowTestStorage = async () => true;

async function fileFixture(fill?: (handback: Handback) => void, kernelHome?: string) {
  const x = await fixture(fill, kernelHome);
  const directory = join(x.fence.directory, `offline-handback-${contentDigest(x.request.operation_id).slice(7)}`);
  await mkdir(directory, { mode: 0o700 });
  const save = (name: string, value: unknown) => writeFile(join(directory, name), bytes(value), { mode: 0o600 });
  const request = { format: 1, operator: operatorId, kind: "operation", method: "swarm.downgrade", params: x.request };
  await save("request.json", request);
  await save("receipt.json", x.receipt);
  await save("handback.json", x.record);
  const consumed = { consumed_at_ms: 100, consumer_operation_id: offlineConsumerOperationId(x.fence.scope, x.request.operation_id) };
  await save("consumed.json", { ...x.record, consumed, handback: { ...x.record.handback, header: { ...x.record.handback.header, consumed } } });
  const files = new OfflineDowngradeFiles(x.fence, operatorId, allowTestStorage);
  const run = () => consumeOfflineDowngrade(x.fence, 5, x.request, x.stopAndQuiesce, files);
  return { ...x, directory, files, save, run, consumed };
}

it("reads and verifies the human-produced downgrade and consumption files without a process", { timeout: 15_000 }, async () => {
  const x = await fileFixture();
  await expect(x.run()).resolves.toMatchObject({ consumed: x.consumed });
  await expect(x.run()).resolves.toMatchObject({ consumed: x.consumed });
});

it("keeps the planner offline fence closed when the human CLI produces no verified consumption record",
  { timeout: 15_000 }, async () => {
    const peer = await fakeKernel({
      discovery: { versions: ["0.3"] },
      hello(frame, connection) {
        connection.reply({ id: frame.id, result: signedHello(frame.params as Parameters<typeof signedHello>[0], {
          version: "0.3", node_id: offlineFixtures.record.handback.header.node_id,
        }) });
      },
      auth(frame, connection) {
        connection.reply({ id: frame.id, result: { principal: { kind: "operator", id: operatorId }, scopes: [] } });
      },
    });
    const x = await fileFixture(undefined, peer.home);
    const operator = await peer.client({ versions: ["0.3"], role: "operator" }).openV03();
    const gate = new EffectGate();
    let quiesced = false;
    const planner = new PrimaryTransition(x.fence, gate, () => quiesced);
    const checkpoint = await x.fence.read();
    const artifact = join(x.directory, "consumed.json");
    const consumed = await readFile(artifact);
    await rm(artifact);
    await expect(planner.offline(operator, 5, x.request)).rejects.toMatchObject({ reason: "driver_not_quiesced" });
    quiesced = true;
    await expect(planner.offline(operator, 5, x.request)).rejects.toMatchObject({ reason: "unsafe_handback_files" });
    await expect(x.fence.read()).resolves.toEqual(checkpoint);
    await writeFile(artifact, consumed, { mode: 0o600, flag: "wx" });
    await expect(planner.offline(operator, 5, x.request)).resolves.toMatchObject({ consumed: x.consumed });
    await expect(x.fence.read()).resolves.toEqual(checkpoint);
    await expect(gate.pending(x.fence)).resolves.toBeUndefined();
    expect(peer.received[0]!.frames.map(frame => frame.method)).toEqual(["hello", "auth"]);
  },
);

it("reconciles an offline hand-back by its pinned row without reading the missing Workspace", { timeout: 15_000 }, async () => {
  const record = { authority: "native", native_mode: "shadow", mode_revision: 2, driver_epoch: 2, worker_generation: 1, placement_revision: 1 };
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(frame, connection) {
      connection.reply({ id: frame.id, result: signedHello(frame.params as Parameters<typeof signedHello>[0], {
        version: "0.3", node_id: offlineFixtures.record.handback.header.node_id,
      }) });
    },
    auth(frame, connection) {
      connection.reply({ id: frame.id, result: { principal: { kind: "operator", id: operatorId }, scopes: [] } });
    },
    request(frame, connection) {
      if (frame.method !== "swarm.mode.get") throw new Error(`Unexpected request ${frame.method}`);
      connection.reply({ id: frame.id, result: { record, policy_revision: 1, lineage_revision: 1 } });
    },
  });
  const x = await fileFixture(undefined, peer.home);
  x.enrolment.ports.placement.read.mockRejectedValue(new Error("The Workspace is missing."));
  const operator = await peer.client({ versions: ["0.3"], role: "operator" }).openV03();
  const planner = new PrimaryTransition(x.fence, new EffectGate(), () => true, x.enrolment.ports);
  await expect(planner.recover(operator)).resolves.toEqual({ state: "blocked", reason: "offline_receipt_required" });

  // A driver that attached after the reviewed request makes the saved evidence insufficient.
  record.driver_epoch = 3;
  await expect(planner.reconcileOffline(operator, 5, x.request)).rejects.toMatchObject({ reason: "authority_changed" });
  record.driver_epoch = 2;
  const reconciling = await planner.reconcileOffline(operator, 5, x.request);
  expect(reconciling).toMatchObject({ phase: "reconciling", receipt: { offline: {
    handbackId: x.receipt.receipt_id, handbackDigest: x.receipt.handback_digest, consumerOperationId: x.consumed.consumer_operation_id,
  } } });
  await expect(planner.recover(operator)).resolves.toEqual({ state: "reconciling", record: reconciling });
  await expect(planner.finish(operator, reconciling.revision, async () => true)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
  expect(x.enrolment.row()).toMatchObject({ workspaceId: "workspace", placementRevision: 4, modeRevision: 8 });
  expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  expect(x.enrolment.ports.placement.read).not.toHaveBeenCalled();
});

it("refuses a foreign operator, a shared file, and a symlink at the offline boundary", { timeout: 15_000 }, async () => {
  const x = await fileFixture();
  const other = new OfflineDowngradeFiles(x.fence, "op_00000000000000000000000002", allowTestStorage);
  await expect(other.downgrade(x.fence.scope, x.request)).rejects.toMatchObject({ reason: "invalid_downgrade_request" });
  const nonlocal = new OfflineDowngradeFiles(x.fence, operatorId, async paths => {
    expect(paths.every(path => path.startsWith("/proc/self/fd/"))).toBe(true);
    return false;
  });
  await expect(nonlocal.downgrade(x.fence.scope, x.request)).rejects.toMatchObject({ reason: "unsafe_handback_files" });
  const path = join(x.directory, "handback.json");
  await chmod(path, 0o644);
  await expect(x.run()).rejects.toMatchObject({ reason: "unsafe_handback_files" });
  await rm(path);
  await symlink(join(x.directory, "consumed.json"), path);
  await expect(x.run()).rejects.toMatchObject({ reason: "unsafe_handback_files" });
});

async function padRecord(path: string, record: unknown, size: number) {
  const json = bytes(record);
  await writeFile(path, json);
  const file = await open(path, "a");
  try {
    const spaces = Buffer.alloc(64 * 1024, 0x20);
    for (let left = size - json.length; left > 0; left -= spaces.length) {
      await file.writeFile(spaces.subarray(0, left));
    }
  } finally { await file.close(); }
}

it("accepts a valid record at the byte cap and refuses the next byte before decoding", { timeout: 15_000 }, async () => {
  const x = await fileFixture();
  const path = join(x.directory, "handback.json");
  await padRecord(path, x.record, offlineRecordLimit);
  await expect(x.run()).resolves.toMatchObject({ consumed: x.consumed });
  await truncate(path, offlineRecordLimit + 1);
  await expect(x.run()).rejects.toMatchObject({ reason: "unsafe_handback_files" });
});

it.skipIf(process.env.SWARM_P316D1_MEMORY !== "1")(
  "measures peak RSS while verifying a 20 MiB offline record", { timeout: 30_000 }, async () => {
    const x = await fileFixture(handback => {
      // Near-cap lineage: each canonical grants value is below the kernel's 8 KiB limit.
      const scope = Array.from({ length: 121 }, (_, i) => `member-${i.toString().padStart(3, "0")}-${"x".repeat(53)}`);
      const member = handback.lineage[0]!;
      handback.lineage = Array.from({ length: 1791 }, (_, index) => ({
        ...member, generation: index + 1, grants: [{ capability: "team.message", scope }],
      }));
      const intent = handback.intents[0]!;
      handback.intents = Array.from({ length: 2815 }, (_, index) => ({
        ...intent, intent_id: `int_${index.toString(16).toUpperCase().padStart(26, "0")}`, replay_key: `intent-${index}-${"x".repeat(100)}`,
      }));
      handback.deliveries = Array.from({ length: 4096 }, (_, index) => ({
        delivery_id: `dlv_${index.toString(16).toUpperCase().padStart(26, "0")}`,
        message_id: { swarm_id: handback.header.swarm_id, origin_node: handback.header.node_id, origin_seq: index + 1 },
        from_member_id: "lead", to_member_id: member.member_id,
        state: { before: "uncertain", after: "uncertain" }, outcome_unknown: true,
      }));
    });
    const recordBytes = 20 * 1024 * 1024;
    expect(bytes(x.record).byteLength).toBeGreaterThan(15 * 1024 * 1024);
    await padRecord(join(x.directory, "handback.json"), x.record, recordBytes);
    const beforeKiB = process.resourceUsage().maxRSS;
    await expect(x.run()).resolves.toMatchObject({ consumed: x.consumed });
    const peakKiB = process.resourceUsage().maxRSS;
    console.info(JSON.stringify({ recordBytes, beforeKiB, peakKiB, increaseKiB: peakKiB - beforeKiB }));
  },
);
