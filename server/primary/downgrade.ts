import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { decodeObject, FRAME_MAX, serializeObject } from "../kernel-client/framing";
import { downgradeCliV03 } from "../kernel-client/wire-v03";
import { privateRead, privateWrite } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import type { FenceScope, FenceStore } from "./fence-store";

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

function verifyOfflineRecord(bytes: Uint8Array, receipt: Receipt, scope: FenceScope, request: DowngradeRequest) {
  const result = readBoundary(downgradeCliV03.handback_record, bytes, offlineRecordLimit);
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
    const value = readBoundary(downgradeCliV03.handback_record,
      Buffer.from(await privateRead(offlineRecordPath(fence, handbackId), offlineRecordLimit)), offlineRecordLimit);
    if (value.handback.header.handback_id === handbackId && value.handback_digest === handbackDigest &&
        digestHandback(value.handback) === handbackDigest) return value;
  } catch { /* Reported below. */ }
  throw new EffectsBlocked("saved_handback_invalid");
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

