import { join } from "node:path";
import { readFile } from "./guarded-files";
import { StructuredFeedMessageSchema, type StructuredFeedMessage } from "../shared/team-feed";
import { teamKernelFeedFile } from "../shared/team-storage";
import { projectFileInfo, writeProjectFile } from "./project-files";
import { exclusive } from "./research-team";
import { resolveTeamStorageRoot } from "./swarm-paths";

type Saved = { version: string; messages: readonly StructuredFeedMessage[] };
/** The Feed is read every few seconds and this file changes only after a hand-back, so it is parsed once. */
const parsed = new Map<string, Saved>();
const maximumParsed = 16;

async function read(root: string, rel: string): Promise<readonly StructuredFeedMessage[]> {
  const path = join(root, rel);
  const info = await projectFileInfo(root, rel);
  if (!info) {
    parsed.delete(path);
    return [];
  }
  const version = `${info.ino}:${info.size}:${info.mtimeMs}`;
  const known = parsed.get(path);
  if (known?.version === version) return known.messages;
  const messages = (await readFile(path, "utf8")).split("\n").flatMap(line => {
    if (!line.trim()) return [];
    // A damaged line hides only its own message.
    try { return [StructuredFeedMessageSchema.parse(JSON.parse(line))]; } catch { return []; }
  }).sort((left, right) => left.seq - right.seq);
  parsed.delete(path);
  parsed.set(path, { version, messages });
  for (const oldest of parsed.keys()) if (parsed.size > maximumParsed) parsed.delete(oldest);
  return messages;
}

/** Stands for a session that the plugin does not know. The kernel names only members. */
export const unknownSession = (memberId: string) => `kernel:${memberId}`;

/**
 * The plugin knows only the sessions that the members have now. The copy was made when the Swarm came back, so its sessions are the ones
 * that really had the message. A member that has ended has none now, and one that was handed off or reset has another.
 */
function savedSession(saved: readonly StructuredFeedMessage[]) {
  const found = new Map(saved.map(message => [message.deliveryId, message]));
  return <Now extends string | undefined>(deliveryId: string, side: "from" | "to", now: Now): Now | string => {
    const before = found.get(deliveryId);
    const session = before?.[`${side}AgentId`];
    return before && session && session !== unknownSession(before[`${side}MemberId`]) ? session : now;
  };
}

const withSavedSessions = (saved: readonly StructuredFeedMessage[], messages: readonly StructuredFeedMessage[]) => {
  const session = savedSession(saved);
  return messages.map(message => ({ ...message, fromAgentId: session(message.deliveryId, "from", message.fromAgentId),
    toAgentId: session(message.deliveryId, "to", message.toAgentId) }));
};

/** For messages of the kernel, whenever something is read from them. Looks at the whole copy. A damaged one changes nothing. */
export async function keepSavedSessions(root: string, teamId: string, messages: readonly StructuredFeedMessage[]) {
  return withSavedSessions(await readCopy(root, teamId).catch(() => []), messages);
}

/** The session that had this message, if the copy says so. */
export async function savedRecipients(root: string, teamId: string) {
  const session = savedSession(await readCopy(root, teamId).catch(() => []));
  return (deliveryId: string, now: string | undefined) => session(deliveryId, "to", now);
}

const readCopy = async (root: string, teamId: string) => read(root, teamKernelFeedFile(teamId, await resolveTeamStorageRoot(root, teamId)));

/** The newest saved messages of the time under the kernel, or the ones before a number. Nobody else reads this file. */
export async function readKernelFeed(root: string, teamId: string, limit: number, before = Infinity) {
  const messages = (await readCopy(root, teamId)).filter(message => message.seq < before);
  return { messages: messages.slice(-limit), older: Math.max(0, messages.length - limit) };
}

/**
 * Keep what the kernel has delivered, so that it stays visible without the kernel. The kernel's newer state of a message wins,
 * except for its sessions, and a message that the kernel has deleted since stays. A crash leaves the earlier file.
 */
export async function saveKernelFeed(root: string, teamId: string, messages: readonly StructuredFeedMessage[]) {
  const rel = teamKernelFeedFile(teamId, await resolveTeamStorageRoot(root, teamId));
  await exclusive(`${root}:${teamId}:feed-kernel`, async () => {
    const saved = await read(root, rel);
    const merged = new Map([...saved, ...withSavedSessions(saved, messages)].map(message => [message.deliveryId, message]));
    if (!merged.size) return;
    const lines = [...merged.values()].sort((left, right) => left.seq - right.seq).map(message => JSON.stringify(message));
    await writeProjectFile(root, rel, `${lines.join("\n")}\n`);
  });
}

/** The saved messages that the hand-back left as uncertain. */
export async function uncertainKernelMessages(root: string, teamId: string) {
  return (await readCopy(root, teamId)).filter(message => message.deliveryStatus === "uncertain");
}

/** The user has settled this message, and the kernel has ended it as failed. */
export async function settleKernelMessage(root: string, teamId: string, deliveryId: string) {
  const message = (await uncertainKernelMessages(root, teamId)).find(item => item.deliveryId === deliveryId);
  if (message) await saveKernelFeed(root, teamId, [{ ...message, deliveryStatus: "failed" }]);
}
