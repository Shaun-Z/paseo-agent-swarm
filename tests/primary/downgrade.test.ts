import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { z } from "zod";
import { downgradeCliV03 } from "../../server/kernel-client/wire-v03";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { contentDigest } from "../../server/primary/content-bundles";
import { consumeOfflineDowngrade, type DowngradeRequest, type OfflineDowngradeCli } from "../../server/primary/downgrade";
import { FenceStore } from "../../server/primary/fence-store";
import type { ControlSnapshot } from "../../server/shadow/control-store";
import { offlineFixtures } from "../kernel-client/wire-v03-fixtures";

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
const digest = (value: Record<string, unknown>) => contentDigest(serializeObject(value, FRAME_MAX, true));

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "offline-downgrade-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const kernelHome = join(root, "kernel");
  await mkdir(kernelHome, { mode: 0o700 });
  const installation = randomUUID();
  const control = (): ControlSnapshot => ({ state: "ready", index: {
    format: 1, installation, revision: 1, changedAt: 0, operationId: installation, action: "fixture", enrolments: [],
  } });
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
  const handback = { ...structuredClone(offlineFixtures.record.handback), header };
  const { handback_digest: _old, ...storedHeader } = header;
  const handbackDigest = digest({ ...handback, header: storedHeader });
  header.handback_digest = handbackDigest;
  const receipt = { format: 1, receipt_id: header.handback_id, swarm_id: header.swarm_id,
    operation_id: request.operation_id, handback_digest: handbackDigest };
  const record = { format: 1, handback, handback_digest: handbackDigest, consumed: null as null | {
    consumed_at_ms: number; consumer_operation_id: string;
  } };
  const fence = new FenceStore(root, { installation, kernelHome, projectRef: "fixture", nodeId: header.node_id,
    swarmId: header.swarm_id }, control, () => 100);
  const revisions = { control: 1, mode: 1, driver: 1, worker: 1, placement: 1, policy: 1, lineage: 1 };
  await fence.initialize("kernel_primary", revisions);
  await fence.advance(1, { phase: "requested", plan: {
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
  return { record, receipt, request, fence, stopAndQuiesce, downgrade, consume, run };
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
