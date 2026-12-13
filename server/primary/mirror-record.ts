import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { missing, privateDirectory, privateRead, privateWrite } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import type { FenceStore } from "./fence-store";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const ref = z.string().min(1).max(512);
const member = z.strictObject({ memberId: ref, agentId: ref });
const named = z.strictObject({ memberId: ref.optional(), agentId: ref.optional(), usedBy: ref.optional() });
const left = z.strictObject({ memberId: ref.optional(), generation: z.int().min(1).optional(), agentId: ref.optional(),
  intentId: ref, replayKey: ref, candidates: z.array(ref) });
const record = z.strictObject({
  format: z.literal(1), handbackDigest: digest, done: z.boolean(),
  definition: z.strictObject({ file: ref, before: digest, after: digest, text: z.string(), changes: z.array(z.string()),
    spawningStopped: z.boolean(), unpublishedApply: z.boolean(), aliasesWrittenOut: z.boolean() }),
  sessions: z.strictObject({
    archive: z.array(z.strictObject({ agentId: ref, memberId: ref.optional(), generation: z.int().min(1).optional(), replayKeys: z.array(ref) })),
    runtimeRemovals: z.array(member), receipts: z.array(z.strictObject({ key: ref, memberId: ref })),
    mayStillRun: z.array(left), unexplained: z.array(named), inUse: z.array(named), mislabelled: z.array(named), withoutReceipt: z.array(named),
  }),
  /** Local evidence that could not be read. */
  lost: z.array(z.string()),
});
/** What one hand-back writes to the native side. Once `done`, it is the result for the user and nothing is written again. */
export type MirrorRecord = z.infer<typeof record>;

const limit = 32 * 1024 * 1024;
const recordName = /^native-mirror-[a-f0-9]{64}\.json$/;
const recordPath = (fence: FenceStore, handbackDigest: string) =>
  join(fence.directory, `native-mirror-${digest.parse(handbackDigest).slice(7)}.json`);

async function read(path: string) {
  try { return record.parse(JSON.parse(await privateRead(path, limit))); }
  catch (error) {
    if (missing(error)) return undefined;
    throw new EffectsBlocked("mirror_record_damaged");
  }
}

export const readMirrorRecord = (fence: FenceStore, handbackDigest: string) => read(recordPath(fence, handbackDigest));

export async function saveMirrorRecord(fence: FenceStore, value: MirrorRecord) {
  await privateDirectory(fence.directory);
  await privateWrite(recordPath(fence, value.handbackDigest), JSON.stringify(record.parse(value)), true);
}

/** Whether a finished hand-back confirmed that the session of this attempt is archived or gone. */
export async function archivedByMirror(fence: FenceStore, replayKey: string, agentId: string) {
  for (const name of await readdir(fence.directory)) {
    if (!recordName.test(name)) continue;
    // A damaged result proves nothing, so the receipt stays.
    const saved = await read(join(fence.directory, name)).catch(() => undefined);
    if (saved?.done && saved.sessions.archive.some(item => item.agentId === agentId && item.replayKeys.includes(replayKey))) return true;
  }
  return false;
}

/** What the last finished hand-back left to the user. */
export async function lastMirrorRecord(fence: FenceStore) {
  const names = (await readdir(fence.directory)).filter(name => recordName.test(name));
  const files = await Promise.all(names.map(async name => ({ path: join(fence.directory, name), at: (await lstat(join(fence.directory, name))).mtimeMs })));
  const newest = files.sort((left, right) => right.at - left.at)[0];
  const saved = newest && await read(newest.path);
  return saved?.done ? saved : undefined;
}
