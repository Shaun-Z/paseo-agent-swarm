import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { KernelClientError, type KernelV03Connection } from "../kernel-client";
import { decodeObject, FRAME_MAX, serializeObject } from "../kernel-client/framing";
import { downgradeCliV03 } from "../kernel-client/wire-v03";
import { privateRead, privateWrite } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import type { FencePlan, FenceScope, FenceStore, OfflineReceipt } from "./fence-store";
import { readHandback } from "./online-handback";

export type DowngradeRequest = z.output<typeof downgradeCliV03.downgrade_request>;
type Receipt = z.output<typeof downgradeCliV03.downgrade_receipt>;
/** One record shape for both hand-back paths. Their acceptance rules are separate. */
export type HandbackRecord = z.output<typeof downgradeCliV03.handback_record>;
export const offlineRecordLimit = 32 * FRAME_MAX;
export const offlineReceiptLimit = 4 * 1024;

/** Implemented by the pinned CLI boundary. It may resume the same durable request. */
export interface OfflineDowngradeCli {
  downgrade(scope: Readonly<FenceScope>, request: Readonly<DowngradeRequest>): Promise<{ receipt: Uint8Array; record: Uint8Array }>;
  consume(scope: Readonly<FenceScope>, receipt: Readonly<Receipt>, consumerOperationId: string): Promise<Uint8Array>;
}

export function readBoundary<T>(codec: z.ZodType<T>, bytes: Uint8Array, limit: number): T {
  if (bytes.byteLength > limit) throw new EffectsBlocked("invalid_handback");
  try { return codec.parse(decodeObject(bytes)); }
  catch { throw new EffectsBlocked("invalid_handback"); }
}

/** A kernel before P3-36 wrote the record. Without the number, Paseo would use message numbers twice. */
export class HandbackNumberMissing extends EffectsBlocked {
  constructor() {
    super("handback_number_missing");
    this.message = "An earlier kernel version wrote this hand-back record without the number of the last message (last_origin_seq). Paseo would use message numbers twice, so the Swarm stays closed.";
  }
}

export function readHandbackRecord(bytes: Uint8Array): HandbackRecord {
  try { return readBoundary(downgradeCliV03.handback_record, bytes, offlineRecordLimit); }
  catch (error) {
    if (withoutNumber(bytes)) throw new HandbackNumberMissing();
    throw error;
  }
}

function withoutNumber(bytes: Uint8Array) {
  const shape = z.looseObject({ handback: z.looseObject({ header: z.looseObject({ handback_id: z.string() }) }) });
  try { return !("last_origin_seq" in shape.parse(decodeObject(bytes)).handback.header); }
  catch { return false; }
}

export function digestHandback({ deliveries, header, intents, lineage, policy }: HandbackRecord["handback"]) {
  const { handback_digest: _digest, consumed: _consumed, ...storedHeader } = header;
  const hash = createHash("sha256");
  const canonical = (value: Record<string, unknown>) => serializeObject(value, FRAME_MAX, true);
  function list(key: string, items: Record<string, unknown>[]) {
    hash.update(`"${key}":[`);
    for (const [index, item] of items.entries()) {
      if (index) hash.update(",");
      hash.update(canonical(item));
    }
    hash.update("],");
  }
  hash.update("{");
  list("deliveries", deliveries);
  hash.update(`"header":${canonical(storedHeader)},`);
  list("intents", intents);
  list("lineage", lineage);
  hash.update(`"policy":${canonical(policy)}}`);
  return "sha256:" + hash.digest("hex");
}

const verifyOfflineRecord = (bytes: Uint8Array, receipt: Receipt, scope: FenceScope, request: DowngradeRequest) =>
  checkOfflineRecord(readHandbackRecord(bytes), receipt, scope, request);

function checkOfflineRecord(result: HandbackRecord, receipt: Receipt, scope: FenceScope, request: DowngradeRequest) {
  const { header } = result.handback;
  const { revisions } = header;
  const consumed = result.consumed;
  const consumptionMatches = header.consumed && consumed
    ? header.consumed.consumer_operation_id === consumed.consumer_operation_id &&
      header.consumed.consumed_at_ms === consumed.consumed_at_ms
    : header.consumed === undefined && consumed === null;
  if (!consumptionMatches || !header.offline || header.transition_id || header.handback_id !== receipt.receipt_id || header.node_id !== scope.nodeId ||
      header.swarm_id !== request.swarm_id || header.operation_id !== request.operation_id ||
      result.handback_digest !== receipt.handback_digest || header.handback_digest !== receipt.handback_digest ||
      revisions.mode_revision.before !== request.expected_mode_revision || revisions.mode_revision.after !== request.expected_mode_revision + 1 ||
      revisions.policy_revision.before !== request.expected_policy_revision || revisions.policy_revision.after !== request.expected_policy_revision ||
      revisions.lineage_revision.before !== request.expected_lineage_revision ||
      revisions.placement_revision.before !== request.expected_placement_revision ||
      revisions.placement_revision.after !== request.expected_placement_revision ||
      revisions.driver_epoch.before !== request.expected_driver_epoch || revisions.driver_epoch.after !== request.expected_driver_epoch + 1 ||
      digestHandback(result.handback) !== receipt.handback_digest) throw new EffectsBlocked("handback_mismatch");
  return result;
}

export function offlineConsumerOperationId(scope: Readonly<FenceScope>, operationId: string) {
  return "handback:" + contentDigest(JSON.stringify([scope.installation, operationId])).slice(7);
}

async function readOfflineEvidence(cli: OfflineDowngradeCli, scope: Readonly<FenceScope>, request: DowngradeRequest) {
  const output = await cli.downgrade(scope, request);
  const receipt = Object.freeze(readBoundary(downgradeCliV03.downgrade_receipt, output.receipt, offlineReceiptLimit));
  if (receipt.swarm_id !== request.swarm_id || receipt.operation_id !== request.operation_id) {
    throw new EffectsBlocked("handback_mismatch");
  }
  return { receipt, consumed: verifyOfflineRecord(output.record, receipt, scope, request).consumed };
}

const offlineRecordPath = (fence: FenceStore, handbackId: string) =>
  join(fence.directory, `offline-record-${contentDigest(handbackId).slice(7)}.json`);

/** Keep the verified record, so that the native mirror does not depend on the files of the CLI. */
export async function saveOfflineRecord(fence: FenceStore, value: HandbackRecord) {
  await privateWrite(offlineRecordPath(fence, value.handback.header.handback_id), JSON.stringify(value), true);
}

export async function readOfflineSavedRecord(fence: FenceStore, { handbackId, handbackDigest }: { handbackId: string; handbackDigest: string }) {
  try {
    const value = readHandbackRecord(Buffer.from(await privateRead(offlineRecordPath(fence, handbackId), offlineRecordLimit)));
    if (value.handback.header.handback_id === handbackId && value.handback_digest === handbackDigest &&
        digestHandback(value.handback) === handbackDigest) return value;
  } catch (error) { if (error instanceof HandbackNumberMissing) throw error; }
  throw new EffectsBlocked("saved_handback_invalid");
}

export const offlineReceipt = ({ handback: { header }, handback_digest, consumed }: HandbackRecord): OfflineReceipt => ({
  handbackId: header.handback_id, handbackDigest: handback_digest, consumerOperationId: consumed!.consumer_operation_id,
  revisions: { mode: header.revisions.mode_revision.after, driver: header.revisions.driver_epoch.after,
    placement: header.revisions.placement_revision.after, policy: header.revisions.policy_revision.after,
    lineage: header.revisions.lineage_revision.after },
});

/**
 * Read, verify and consume a downgrade that no local plan names, from the running kernel. Every before-value comes from
 * the record, so the caller has to compare `mode_revision` with its own fence.
 */
export async function consumeUnplannedDowngrade(fence: FenceStore, connection: KernelV03Connection, before: number,
  reference: { handback_id: string; handback_digest: string }, target: "off" | "shadow",
): Promise<{ record: HandbackRecord; plan: FencePlan }> {
  const { scope } = fence;
  const handback = await readHandback(scope, connection, { handbackId: reference.handback_id, handbackDigest: reference.handback_digest });
  const { header } = handback;
  const { mode_revision, policy_revision, lineage_revision, placement_revision, driver_epoch } = header.revisions;
  const request = downgradeCliV03.downgrade_request.safeParse({ swarm_id: scope.swarmId, operation_id: header.operation_id, native_mode: target,
    expected_mode_revision: before, expected_policy_revision: policy_revision.before, expected_lineage_revision: lineage_revision.before,
    expected_placement_revision: placement_revision.before, expected_driver_epoch: driver_epoch.before });
  if (!request.success) throw new EffectsBlocked("handback_mismatch");
  const consumerOperationId = offlineConsumerOperationId(scope, request.data.operation_id);
  if (header.consumed && header.consumed.consumer_operation_id !== consumerOperationId) throw new EffectsBlocked("handback_already_consumed");
  const value = (consumed: NonNullable<typeof header.consumed> | undefined): HandbackRecord => ({ format: 1,
    handback: { ...handback, header: { ...header, ...(consumed && { consumed }) } }, handback_digest: reference.handback_digest, consumed: consumed ?? null });
  const receipt: Receipt = { format: 1, receipt_id: reference.handback_id, swarm_id: scope.swarmId, operation_id: request.data.operation_id,
    handback_digest: reference.handback_digest };
  checkOfflineRecord(value(header.consumed), receipt, scope, request.data);
  const current = await connection.request("swarm.mode.get", { swarm_id: scope.swarmId });
  const { digest: policyDigest } = await connection.request("policy.get", { swarm_id: scope.swarmId });
  const consumed = await connection.request("swarm.handback.consume", { swarm_id: scope.swarmId, handback_id: reference.handback_id,
    handback_digest: reference.handback_digest, consumer_operation_id: consumerOperationId }).catch(error => {
    if (error instanceof KernelClientError && error.reason === "already_consumed") throw new EffectsBlocked("handback_already_consumed");
    if (error instanceof KernelClientError && error.reason === "digest_differs") throw new EffectsBlocked("handback_mismatch");
    throw error;
  });
  if (consumed.handback_id !== reference.handback_id || consumed.handback_digest !== reference.handback_digest ||
      consumed.consumer_operation_id !== consumerOperationId) throw new EffectsBlocked("handback_mismatch");
  const record = value({ consumed_at_ms: consumed.consumed_at_ms, consumer_operation_id: consumerOperationId });
  const digest = (method: string, params: Record<string, unknown>) => contentDigest(serializeObject({ method, params }, FRAME_MAX, true));
  return { record, plan: { operationId: request.data.operation_id, paramsDigest: digest("swarm.downgrade", request.data), target,
    approvalExpiresAt: header.committed_at_ms, policyDigest, lineageDigest: reference.handback_digest,
    // The human approved this in the terminal, so the plugin has no differences to confirm.
    differencesDigest: contentDigest("[]"),
    expected: { control: fence.controlRevision(), mode: before, driver: driver_epoch.before, worker: current.record.worker_generation,
      placement: placement_revision.before, policy: policy_revision.before, lineage: lineage_revision.before } } };
}

/** Collect verified hand-back evidence with admission closed. Publication remains a separate reconciliation step. */
export async function consumeOfflineDowngrade(fence: FenceStore, revision: number, input: unknown,
  stopAndQuiesceDriver: (scope: Readonly<FenceScope>) => Promise<boolean>, cli: OfflineDowngradeCli,
) {
  const decoded = downgradeCliV03.downgrade_request.safeParse(input);
  if (!decoded.success) throw new EffectsBlocked("invalid_downgrade_request");
  const request = Object.freeze(decoded.data);
  const verifyFence = async () => {
    const record = await fence.read();
    if (record.revision !== revision || record.phase !== "awaiting_receipt" || record.mode !== "kernel_primary" ||
        record.plan.target !== request.native_mode || fence.scope.swarmId !== request.swarm_id ||
        record.plan.operationId !== request.operation_id ||
        record.plan.expected.mode !== request.expected_mode_revision || record.plan.expected.policy !== request.expected_policy_revision ||
        record.plan.expected.lineage !== request.expected_lineage_revision || record.plan.expected.placement !== request.expected_placement_revision ||
        record.plan.expected.driver !== request.expected_driver_epoch ||
        record.plan.paramsDigest !== contentDigest(serializeObject({ method: "swarm.downgrade", params: request }, FRAME_MAX, true))) {
      throw new EffectsBlocked("fence_changed");
    }
  };
  await verifyFence();
  if (!await stopAndQuiesceDriver(fence.scope).catch(() => false)) throw new EffectsBlocked("driver_not_quiesced");
  await verifyFence();

  const { receipt, consumed } = await readOfflineEvidence(cli, fence.scope, request);
  // Stable across retries in this installation, including loss of the consume reply.
  const consumerOperationId = offlineConsumerOperationId(fence.scope, request.operation_id);
  if (consumed && consumed.consumer_operation_id !== consumerOperationId) {
    throw new EffectsBlocked("handback_already_consumed");
  }
  await verifyFence();
  const result = verifyOfflineRecord(await cli.consume(fence.scope, receipt, consumerOperationId), receipt, fence.scope, request);
  if (result.consumed?.consumer_operation_id !== consumerOperationId) throw new EffectsBlocked("handback_mismatch");
  await verifyFence();
  return result;
}

