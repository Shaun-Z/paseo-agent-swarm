import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { realpath } from "node:fs/promises";
import { canonical, type Member } from "../shared/research-team";
import { teamStateDirectory } from "../shared/team-storage";
import { writeProjectFile } from "./project-files";
import { resolveTeamStorageRoot } from "./swarm-paths";
import { createHash } from "node:crypto";

type Api = PluginHandlerContext["paseo"];
type Launch = Member["launchSnapshot"];

/** Same digest Apply has always written to the config label. */
export function memberFingerprint(config: Launch, systemPrompt: string, env: Record<string, string>, generated?: unknown) {
  return createHash("sha256").update(canonical({ config, systemPrompt, env, ...(generated ? { generated } : {}) })).digest("hex");
}

/** Prompt text appended on every interactive open after Apply changed an existing session's prompt. */
export function updatedInstructionsPrompt(systemPrompt: string) {
  return [
    "## Updated swarm instructions",
    "The swarm configuration changed after this conversation started. The instructions below are current: where they differ from your original system prompt, follow these. Keep the conversation and work so far.",
    "",
    systemPrompt,
  ].join("\n");
}

/** Launch fields the client must push through the running agent's composer. Provider never changes here. */
export type LiveSettings = { model?: string; modeId?: string; thinkingOptionId?: string; options?: Record<string, unknown> };
export function liveSettingsChange(previous: Launch | undefined, next: Launch, session: { model: string | null; modeId: string | null; thinkingOptionId: string | null }): LiveSettings | null {
  const change: LiveSettings = {};
  const changed = <K extends "model" | "modeId" | "thinkingOptionId">(key: K) =>
    next[key] !== undefined && (previous ? previous[key] !== next[key] : session[key] !== next[key]);
  if (changed("model")) change.model = next.model;
  if (changed("modeId")) change.modeId = next.modeId;
  if (changed("thinkingOptionId")) change.thinkingOptionId = next.thinkingOptionId;
  const before = previous?.featureValues ?? {}, after = next.featureValues ?? {};
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(key => canonical(before[key] ?? null) !== canonical(after[key] ?? null));
  if (previous && keys.length) change.options = Object.fromEntries(keys.map(key => [key, after[key] ?? null]));
  return Object.keys(change).length ? change : null;
}

type TimelineItem = { type?: string; text?: string; name?: string; status?: string; message?: string };
const HANDOFF_LIMIT = 96 * 1024;

/** A bounded, read-only transcript of the previous session's latest turns. */
export async function handoffTranscript(paseo: Api, agentId: string, provider: string): Promise<string> {
  let entries: readonly unknown[] = [];
  try {
    const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 400, wholeTurns: true });
    entries = (page as { entries?: readonly unknown[] }).entries ?? [];
  } catch {
    // An unreadable timeline still leaves the previous session ID for the member to inspect.
  }
  const lines: string[] = [];
  for (const raw of entries) {
    const item = (raw as { item?: TimelineItem } | null)?.item;
    if (!item) continue;
    if (item.type === "user_message" && item.text?.trim()) lines.push(`### User\n${item.text.trim()}`);
    else if (item.type === "assistant_message" && item.text?.trim()) lines.push(`### Assistant\n${item.text.trim()}`);
    else if (item.type === "tool_call" && item.name) lines.push(`- tool \`${item.name}\`${item.status ? ` (${item.status})` : ""}`);
  }
  let body = lines.join("\n\n");
  if (Buffer.byteLength(body, "utf8") > HANDOFF_LIMIT) {
    body = Buffer.from(body, "utf8").subarray(-HANDOFF_LIMIT).toString("utf8").replace(/^[^\n]*\n/, "");
    body = `(Earlier turns omitted.)\n\n${body}`;
  }
  return [`# Session handoff`, "", `Previous session: ${agentId} (${provider}).`, "", body || "(No readable turns.)", ""].join("\n");
}

export async function writeHandoff(projectRoot: string, teamId: string, memberId: string, text: string) {
  const root = await realpath(projectRoot);
  const store = await resolveTeamStorageRoot(root, teamId);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = `${teamStateDirectory(teamId, store)}/handoffs/${memberId}-${stamp}.md`;
  await writeProjectFile(root, path, text, false);
  return path;
}

export function handoffPrompt(path: string, previousProvider: string) {
  return [
    "## Session handoff",
    `This member's previous conversation ran on ${previousProvider} and was replaced because the swarm changed its provider. ${path} (Project-relative) holds the transcript of its latest turns.`,
    "Read it before you reply to the next request, then continue that work as the same member. Do not start new work until you receive a request.",
  ].join("\n");
}
