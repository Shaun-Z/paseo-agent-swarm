import { join } from "node:path";
import { KernelClientError, type KernelV03Connection, type KernelV03Result } from "../kernel-client";
import { FRAME_MAX, serializeObject } from "../kernel-client/framing";
import { missing, privateRead, privateWrite } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import { digestHandback, HandbackNumberMissing, offlineRecordLimit, readHandbackRecord, type HandbackRecord } from "./downgrade";
import type { FenceRecord, FenceScope, FenceStore } from "./fence-store";

type Page = KernelV03Result<"swarm.handback.get">;
type Handback = HandbackRecord["handback"];
type Header = Handback["header"];
type Part = keyof Handback;
type ListPart = "lineage" | "intents" | "deliveries";
type Reconciling = Extract<FenceRecord, { phase: "reconciling" }>;

// SPEC §14.10 bounds each list and the canonical bytes of all three. The header and policy fit one frame each.
const maximumItems = { lineage: 1_791, intents: 2_815, deliveries: 4_096 } as const;
const maximumListBytes = 20_157_763;

/** The committed receipt of an online hand-back. An offline one has no commit request and follows its own rules. */
export function onlineReceipt(record: Readonly<Reconciling>) {
  if (record.plan.target === "kernel_primary" || !("result" in record.receipt) || !record.commitRequest) throw new EffectsBlocked("fence_changed");
  const { result } = record.receipt;
  if (!result.handback_id || !result.handback_digest) throw new EffectsBlocked("handback_mismatch");
  return { result, handbackId: result.handback_id, handbackDigest: result.handback_digest, transitionId: record.commitRequest.transitionId };
}
type Receipt = ReturnType<typeof onlineReceipt>;

/** Stable across restarts of this installation. Its label keeps it apart from every offline consumer. */
export function onlineConsumerOperationId(scope: Readonly<FenceScope>, transitionId: string) {
  return "handback-online:" + contentDigest(JSON.stringify([scope.installation, scope.swarmId, transitionId])).slice(7);
}

/** Every `before` is the reviewed plan, frozen at begin. Every `after` is the commit receipt. */
export function matchesOnlineHeader(header: Readonly<Header>, scope: Readonly<FenceScope>, { plan }: Readonly<Reconciling>,
  { result, handbackId, handbackDigest, transitionId }: Receipt) {
  const { expected } = plan;
  const { revisions } = header;
  const moved = (value: { before: number; after: number }, before: number, after: number) =>
    value.before === before && value.after === after;
  return !header.offline && header.operation_id === undefined && header.transition_id === transitionId &&
    header.handback_id === handbackId && header.handback_digest === handbackDigest &&
    header.swarm_id === scope.swarmId && header.node_id === scope.nodeId &&
    moved(revisions.mode_revision, expected.mode, result.mode_revision) &&
    moved(revisions.policy_revision, expected.policy, result.policy_revision) &&
    moved(revisions.lineage_revision, expected.lineage, result.lineage_revision) &&
    moved(revisions.placement_revision, expected.placement, expected.placement) &&
    moved(revisions.driver_epoch, expected.driver, result.driver_epoch);
}

export async function readHandback(scope: Readonly<Pick<FenceScope, "swarmId">>, connection: KernelV03Connection,
  { handbackId, handbackDigest }: Pick<Receipt, "handbackId" | "handbackDigest">): Promise<Handback> {
  const read = async (part: Part, cursor?: string): Promise<Page> => {
    const page = await connection.request("swarm.handback.get", {
      swarm_id: scope.swarmId, handback_id: handbackId, part, ...(cursor && { cursor }),
    }).catch(error => {
      // The kernel answered but cannot serve its own record. A retry may never succeed, so name the cause.
      if (error instanceof KernelClientError && ["internal", "corrupt_store"].includes(error.code)) {
        throw new EffectsBlocked("handback_unreadable");
      }
      if (part === "header" && error instanceof KernelClientError && error.code === "conflict" && !error.reason) throw new HandbackNumberMissing();
      throw error;
    });
    if (!(part in page) || page.handback_digest !== handbackDigest) throw new EffectsBlocked("handback_mismatch");
    return page;
  };
  const [first, second] = [await read("header"), await read("policy")];
  if (!("header" in first) || !("policy" in second)) throw new EffectsBlocked("handback_mismatch");

  let listBytes = 0;
  const list = async <P extends ListPart>(part: P) => {
    const items: Handback[ListPart][number][] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await read(part, cursor);
      if ("header" in page || "policy" in page) throw new EffectsBlocked("handback_mismatch");
      const rows = "lineage" in page ? page.lineage : "intents" in page ? page.intents : page.deliveries;
      if (items.length + rows.length > maximumItems[part]) throw new EffectsBlocked("handback_too_large");
      for (const row of rows) {
        listBytes += Buffer.byteLength(serializeObject(row, FRAME_MAX, true));
        if (listBytes > maximumListBytes) throw new EffectsBlocked("handback_too_large");
        items.push(row);
      }
      cursor = page.next_cursor;
      if (cursor && (!rows.length || cursors.has(cursor))) throw new EffectsBlocked("handback_mismatch");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return items as Handback[P];
  };
  return { header: first.header, policy: second.policy,
    lineage: await list("lineage"), intents: await list("intents"), deliveries: await list("deliveries") };
}

function verifyRecord(value: HandbackRecord, scope: Readonly<FenceScope>, record: Readonly<Reconciling>, receipt: Receipt) {
  if (value.handback_digest !== receipt.handbackDigest || !matchesOnlineHeader(value.handback.header, scope, record, receipt) ||
      digestHandback(value.handback) !== receipt.handbackDigest) throw new EffectsBlocked("handback_mismatch");
  return value;
}

function savedPath(fence: FenceStore, { handbackId }: Receipt) {
  return join(fence.directory, `online-handback-${contentDigest(handbackId).slice(7)}.json`);
}

/** The local copy is the source for the native mirror, so it is verified in full on every read. */
async function readSaved(fence: FenceStore, record: Readonly<Reconciling>, receipt: Receipt): Promise<HandbackRecord | "missing" | "damaged"> {
  try {
    const bytes = Buffer.from(await privateRead(savedPath(fence, receipt), offlineRecordLimit));
    const saved = readHandbackRecord(bytes);
    if (saved.consumed || saved.handback.header.consumed) return "damaged";
    return verifyRecord(saved, fence.scope, record, receipt);
  } catch (error) { return missing(error) ? "missing" : "damaged"; }
}

/**
 * Save the verified record, then consume it. The fence stays closed throughout, and nothing native may start before this
 * returns. A retry repeats the same consume, so a lost reply needs no separate recovery.
 */
export async function consumeOnlineHandback(fence: FenceStore, connection: KernelV03Connection, revision: number) {
  const reconciling = async () => {
    const record = await fence.read();
    if (record.revision !== revision || record.phase !== "reconciling") throw new EffectsBlocked("fence_changed");
    return record;
  };
  const record = await reconciling();
  const receipt = onlineReceipt(record);
  const consumerOperationId = onlineConsumerOperationId(fence.scope, receipt.transitionId);

  const save = async (replace: boolean) => {
    const handback = await readHandback(fence.scope, connection, receipt);
    const { consumed, ...header } = handback.header;
    const value = verifyRecord({ format: 1, handback: { ...handback, header }, handback_digest: receipt.handbackDigest, consumed: null },
      fence.scope, record, receipt);
    if (consumed && consumed.consumer_operation_id !== consumerOperationId) throw new EffectsBlocked("handback_already_consumed");
    await reconciling();
    // Replacing renames a new file over the name, so a link there is never followed.
    await privateWrite(savedPath(fence, receipt), JSON.stringify(value), replace).catch(error => {
      if (replace || error.code !== "EEXIST") throw error;
    });
    // Use the durable bytes, also when another attempt saved them first.
    const saved = await readSaved(fence, record, receipt);
    if (typeof saved === "string") throw new EffectsBlocked("saved_handback_invalid");
    return saved;
  };
  let verified = await readSaved(fence, record, receipt);
  if (verified === "missing") verified = await save(false);
  else if (verified === "damaged") {
    // The kernel keeps the committed record unchanged, and the fence holds its digest.
    verified = await save(true).catch(error => {
      if (error instanceof EffectsBlocked && ["handback_already_consumed", "fence_changed", "handback_number_missing"].includes(error.reason)) throw error;
      throw new EffectsBlocked("saved_handback_invalid");
    });
  }

  await reconciling();
  const result = await connection.request("swarm.handback.consume", {
    swarm_id: fence.scope.swarmId, handback_id: receipt.handbackId, handback_digest: receipt.handbackDigest,
    consumer_operation_id: consumerOperationId,
  }).catch(error => {
    if (error instanceof KernelClientError && error.reason === "already_consumed") throw new EffectsBlocked("handback_already_consumed");
    if (error instanceof KernelClientError && error.reason === "digest_differs") throw new EffectsBlocked("handback_mismatch");
    throw error;
  });
  if (result.handback_id !== receipt.handbackId || result.handback_digest !== receipt.handbackDigest ||
      result.consumer_operation_id !== consumerOperationId) throw new EffectsBlocked("handback_mismatch");
  await reconciling();
  return verified;
}

/** Whether the kernel still reports the verified record as consumed by this hand-back. */
export async function onlineHandbackConsumed(scope: Readonly<FenceScope>, connection: KernelV03Connection, record: Readonly<Reconciling>) {
  const receipt = onlineReceipt(record);
  const page = await connection.request("swarm.handback.get", {
    swarm_id: scope.swarmId, handback_id: receipt.handbackId, part: "header",
  });
  if (!("header" in page) || page.handback_digest !== receipt.handbackDigest ||
      !matchesOnlineHeader(page.header, scope, record, receipt)) throw new EffectsBlocked("handback_mismatch");
  const { consumed } = page.header;
  if (consumed && consumed.consumer_operation_id !== onlineConsumerOperationId(scope, receipt.transitionId)) {
    throw new EffectsBlocked("handback_already_consumed");
  }
  return consumed !== undefined;
}
