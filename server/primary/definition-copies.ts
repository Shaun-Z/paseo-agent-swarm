import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { missing, privateDirectory, privateRead, privateWrite } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import { ContentBundles, contentDigest } from "./content-bundles";
import type { FenceStore } from "./fence-store";

const entry = z.strictObject({
  format: z.literal(1),
  /** The policy revision this definition was committed on. At most one commit succeeds for each. */
  revision: z.int().min(0),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  file: z.string().min(1).max(1024),
  origin: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("cutover"), operationId: z.string().min(1).max(512) }),
    // An Apply through the kernel. Its files are published later, or never.
    z.strictObject({ kind: z.literal("publish"), replayKey: z.string().min(1).max(512) }),
  ]),
});
type Entry = z.infer<typeof entry>;
export type DefinitionCopy = Pick<Entry, "digest" | "file"> & { text: string };
const entryName = /^definition-copy-[a-f0-9]{64}\.json$/;

/** Save the exact accepted text before the kernel commits its policy. A repeat writes nothing new. */
export async function saveDefinitionCopy(fence: FenceStore, accepted: Pick<Entry, "revision" | "file" | "origin">, text: string) {
  const digest = await new ContentBundles(fence.root).put("definition", text);
  const value = entry.parse({ format: 1, revision: accepted.revision, digest, file: accepted.file, origin: accepted.origin });
  const bytes = JSON.stringify(value);
  const path = join(fence.directory, `definition-copy-${contentDigest(bytes).slice(7)}.json`);
  await privateDirectory(fence.directory);
  await privateWrite(path, bytes, false).catch(async error => {
    if (error.code !== "EEXIST" || await privateRead(path, 8192) !== bytes) throw error;
  });
  return digest;
}

/** The exact text behind a committed plugin digest, or undefined when it was never saved. */
export async function approvedDefinition(fence: FenceStore, digest: string): Promise<string | undefined> {
  try { return await new ContentBundles(fence.root).read("definition", digest); }
  catch (error) {
    if (missing(error)) return undefined;
    throw new EffectsBlocked("definition_copy_damaged");
  }
}

async function copyRecords(fence: FenceStore): Promise<Entry[]> {
  await privateDirectory(fence.directory);
  const entries: Entry[] = [];
  for (const name of await readdir(fence.directory)) {
    if (!entryName.test(name)) continue;
    try {
      const bytes = await privateRead(join(fence.directory, name), 8192);
      if (name !== `definition-copy-${contentDigest(bytes).slice(7)}.json`) throw new Error("The copy record changed.");
      entries.push(entry.parse(JSON.parse(bytes)));
    } catch { throw new EffectsBlocked("definition_copy_damaged"); }
  }
  return entries;
}

/** The plugin digest that this switch to the kernel committed, or undefined if its copy was never saved. */
export async function cutoverDefinition(fence: FenceStore, operationId: string): Promise<string | undefined> {
  return (await copyRecords(fence)).find(({ origin }) => origin.kind === "cutover" && origin.operationId === operationId)?.digest;
}

const publishedPath = (fence: FenceStore, replayKey: string) => join(fence.directory, `definition-published-${contentDigest(replayKey).slice(7)}.json`);

/** Keep the proof that a `publish` is done. Call this only after the kernel confirmed it. */
export async function markPublished(fence: FenceStore, replayKey: string) {
  await privateWrite(publishedPath(fence, replayKey), JSON.stringify({ format: 1, replayKey }), false).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
}

export async function wasPublished(fence: FenceStore, replayKey: string) {
  return privateRead(publishedPath(fence, replayKey), 8192).then(() => true, error => {
    if (missing(error)) return false;
    throw new EffectsBlocked("definition_copy_damaged");
  });
}

/**
 * The definitions that reached the Project since the last cutover, newest first: the cutover copy, and every later one
 * whose `publish` is proved done.
 * An uncertain publish counts as not published. A cutover that never committed leaves a harmless copy: the next
 * one commits on the same revision with the same text, or on a higher revision.
 */
export async function publishedDefinitions(fence: FenceStore, publishDone: (replayKey: string) => boolean | Promise<boolean>): Promise<DefinitionCopy[]> {
  const entries = await copyRecords(fence);
  entries.sort((left, right) => right.revision - left.revision);
  const found: Entry[] = [];
  let cutover: number | undefined;
  for (const item of entries) {
    if (cutover !== undefined && item.revision < cutover) break;
    if (item.origin.kind === "publish" && !await publishDone(item.origin.replayKey)) continue;
    const same = found.find(other => other.revision === item.revision);
    if (same && (same.digest !== item.digest || same.file !== item.file)) throw new EffectsBlocked("definition_copy_damaged");
    if (!same) found.push(item);
    if (item.origin.kind === "cutover") cutover = item.revision;
  }
  return Promise.all(found.map(async ({ digest, file }) => {
    const text = await approvedDefinition(fence, digest);
    // The record proves that this text was saved once. Do not treat its loss like a Swarm without a copy.
    if (text === undefined) throw new EffectsBlocked("definition_copy_damaged");
    return { digest, file, text };
  }));
}

export async function publishedDefinition(...args: Parameters<typeof publishedDefinitions>): Promise<DefinitionCopy | undefined> {
  return (await publishedDefinitions(...args))[0];
}
