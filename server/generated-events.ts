import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { GeneratedFeedEventSchema, type GeneratedFeedEvent } from "../shared/swarm-spawn";
import { generatedHash, type GeneratedIntent } from "./generated-layer";
import { projectFileInfo, projectImportText, writeProjectFile } from "./project-files";
import { proposalDirectory } from "./swarm-proposal-store";

async function eventDirectory(root: string, teamId: string) {
  const directory = (await proposalDirectory(root, teamId)).replace(/\/proposals$/, "/generated-events");
  await projectFileInfo(root, `${directory}/.directory-check`);
  return directory;
}

export async function recordGeneratedEvent(root: string, teamId: string, event: GeneratedFeedEvent) {
  const directory = await eventDirectory(root, teamId);
  await writeProjectFile(root, `${directory}/${event.eventId}.json`, JSON.stringify(event) + "\n", false);
}

export async function recordSpawnPlacement(root: string, key: string, intent: GeneratedIntent, memberId: string,
  agent: { id: string; createdAt?: string | null }) {
  const { parent, teamId, approvedAt } = intent;
  if (!parent) return;
  const directory = await eventDirectory(root, teamId);
  // Preserve the original spawn event ID. Every new session under this receipt gets its own restore event.
  const spawnedId = generatedHash([key, memberId, "spawned"]);
  const source = await projectImportText(root, `${directory}/${spawnedId}.json`);
  const initial = source === null ? null : GeneratedFeedEventSchema.parse(JSON.parse(source));
  if (initial?.agentId === agent.id) return;
  const restored = initial !== null;
  const event: GeneratedFeedEvent = {
    kind: restored ? "generated-member-restored" : "generated-member-spawned",
    eventId: restored ? generatedHash([key, memberId, agent.id, "restored"]) : spawnedId,
    at: restored ? agent.createdAt ?? new Date().toISOString() : approvedAt,
    memberId, agentId: agent.id, byMemberId: parent.memberId,
    parentMemberId: parent.memberId, parentAgentId: parent.agentId, depth: parent.depth,
  };
  await writeProjectFile(root, `${directory}/${event.eventId}.json`, JSON.stringify(event) + "\n", false);
}

export async function readGeneratedEvents(root: string, teamId: string) {
  const directory = await eventDirectory(root, teamId);
  const files = await readdir(join(root, directory), { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const events: GeneratedFeedEvent[] = [];
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    const text = await projectImportText(root, `${directory}/${file.name}`);
    if (!text) continue;
    try {
      const result = GeneratedFeedEventSchema.safeParse(JSON.parse(text));
      if (result.success) events.push(result.data);
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  return events.sort((a, b) => a.at.localeCompare(b.at) || a.eventId.localeCompare(b.eventId));
}
