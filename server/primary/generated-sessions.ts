import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { missing, privateDirectory, privateRead, privateWrite } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import type { FenceStore } from "./fence-store";

const revision = z.int().min(0);
const imported = z.strictObject({
  memberId: z.string().min(1).max(128),
  /** Absent for a member that was imported without a live session. */
  agentId: z.string().min(1).max(128).optional(),
});
const session = imported.extend({
  /** Absent only if the member was already terminated when the cutover finished. */
  generation: z.int().min(1).optional(),
});
const importFile = z.strictObject({ format: z.literal(1), members: z.array(imported).max(256) });
const periodFile = z.strictObject({ format: z.literal(1), revision, sessions: z.array(session).max(256) });
const boundFile = z.strictObject({ format: z.literal(1), revision, session: session.required() });

export type ImportedMember = z.infer<typeof imported>;
/** One exact generated member that the kernel has held since the last cutover. A member ID alone can be reused. */
export type GeneratedSession = z.infer<typeof session>;

const limit = 256 * 1024;
const periodName = /^generated-period-(\d+)\.json$/;
const importPath = (fence: FenceStore, operationId: string) =>
  join(fence.directory, `generated-import-${contentDigest(operationId).slice(7)}.json`);

async function writeOnce(path: string, value: object) {
  const bytes = JSON.stringify(value);
  await privateWrite(path, bytes, false).catch(async error => {
    if (error.code !== "EEXIST" || await privateRead(path, limit) !== bytes) throw error;
  });
}

async function read<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  try { return schema.parse(JSON.parse(await privateRead(path, limit))); }
  catch { throw new EffectsBlocked("generated_list_damaged"); }
}

/** Save the generated members of a cutover before its commit. The commit parameters are not kept anywhere else. */
export async function saveImportedMembers(fence: FenceStore, operationId: string, members: readonly ImportedMember[]) {
  await privateDirectory(fence.directory);
  await writeOnce(importPath(fence, operationId), importFile.parse({ format: 1, members }));
}

/**
 * Add the generations that the kernel assigned at the cutover. Call this before the fence becomes stable: until then no
 * Driver can attach, so a live member with the same ID is the imported one. The first complete list stays.
 */
export async function finishImportedMembers(fence: FenceStore, operationId: string, policyRevision: number,
  lineage: () => Promise<readonly { member_id: string; generation: number }[]>) {
  const path = join(fence.directory, `generated-period-${revision.parse(policyRevision)}.json`);
  const { members } = await read(importPath(fence, operationId), importFile);
  const live = members.length ? await lineage() : [];
  const sessions = members.map(member => {
    const generation = live.find(item => item.member_id === member.memberId)?.generation;
    return { ...member, ...(generation !== undefined && { generation }) };
  });
  await privateWrite(path, JSON.stringify(periodFile.parse({ format: 1, revision: policyRevision, sessions })), false).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
}

async function currentPeriod(fence: FenceStore) {
  const names = await readdir(fence.directory).catch(error => {
    if (missing(error)) return [];
    throw error;
  });
  const latest = names.flatMap(name => periodName.exec(name)?.[1] ?? []).map(Number).sort((left, right) => right - left)[0];
  if (latest === undefined) return undefined;
  const period = await read(join(fence.directory, `generated-period-${latest}.json`), periodFile);
  if (period.revision !== latest) throw new EffectsBlocked("generated_list_damaged");
  return { names, period };
}

const boundPrefix = (policyRevision: number) => `generated-bound-${policyRevision}-`;

/** Call this whenever the kernel binds a session for a generated member, before the session may work. */
export async function saveGeneratedSession(fence: FenceStore, bound: Required<GeneratedSession>) {
  const current = await currentPeriod(fence);
  if (!current) throw new EffectsBlocked("generated_list_missing");
  const value = boundFile.parse({ format: 1, revision: current.period.revision, session: bound });
  await writeOnce(join(fence.directory, `${boundPrefix(current.period.revision)}${contentDigest(bound.agentId).slice(7)}.json`), value);
}

/** Every generated session since the last cutover, or undefined if no cutover saved its list. */
export async function generatedSessions(fence: FenceStore): Promise<GeneratedSession[] | undefined> {
  const current = await currentPeriod(fence);
  if (!current) return undefined;
  const { names, period } = current;
  const sessions = [...period.sessions];
  for (const name of names.filter(item => item.startsWith(boundPrefix(period.revision)) && item.endsWith(".json"))) {
    const bound = await read(join(fence.directory, name), boundFile);
    if (bound.revision !== period.revision) throw new EffectsBlocked("generated_list_damaged");
    sessions.push(bound.session);
  }
  return sessions;
}
