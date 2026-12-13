import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { realpath } from "./guarded-files";
import { canonical, type Member } from "../shared/research-team";
import { isDefaultThinking, sessionSettingsOf, type AgentSettings } from "../shared/member-settings";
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
export type LiveSettings = { model?: string; modeId?: string; thinkingOptionId?: string };
type ObservedAgent = AgentSettings & { options?: Record<string, unknown> | null };
const fieldsOf = (settings: LiveSettings) => ({ model: settings.model, modeId: settings.modeId, thinkingOptionId: settings.thinkingOptionId });

/**
 * What the session runs with. `applied` is the launch recorded at create or on a confirmed sync. Without it
 * (runtimes written before it existed) the observed snapshot is used, and a value the session does not
 * report counts as matching rather than as a change.
 */
export function sessionBaseline(applied: Launch | undefined, next: Launch, agent: ObservedAgent): LiveSettings {
  if (applied) return fieldsOf(applied);
  const observed = sessionSettingsOf(agent);
  const thinking = agent.thinkingOptionId ?? (isDefaultThinking(next.thinkingOptionId) ? null : observed.effectiveThinkingOptionId);
  return { model: observed.model ?? next.model, modeId: observed.modeId ?? next.modeId, thinkingOptionId: thinking ?? next.thinkingOptionId };
}
const sameThinking = (a: string | null | undefined, b: string | null | undefined) => a === b || (isDefaultThinking(a) && isDefaultThinking(b));
export function liveSettingsChange(baseline: LiveSettings, next: Launch): LiveSettings | null {
  const change: LiveSettings = {};
  if (next.model !== undefined && baseline.model !== next.model) change.model = next.model;
  if (next.modeId !== undefined && baseline.modeId !== next.modeId) change.modeId = next.modeId;
  if (next.thinkingOptionId !== undefined && !sameThinking(baseline.thinkingOptionId, next.thinkingOptionId)) change.thinkingOptionId = next.thinkingOptionId;
  return Object.keys(change).length ? change : null;
}
/** Whether the agent snapshot runs `target`. A value the snapshot does not report does not match. */
export function liveSettingsMatch(target: LiveSettings, agent: ObservedAgent) {
  const observed = sessionSettingsOf(agent);
  return (target.model === undefined || observed.model === target.model) &&
    (target.modeId === undefined || observed.modeId === target.modeId) &&
    (target.thinkingOptionId === undefined || sameThinking(agent.thinkingOptionId, target.thinkingOptionId) ||
      (!isDefaultThinking(target.thinkingOptionId) && observed.effectiveThinkingOptionId === target.thinkingOptionId));
}
/**
 * The patch that makes the session's own options equal the saved feature values. Keys the swarm set before
 * (`removable`) and no longer sets are removed with `null`; other keys, such as `config.json` defaults, stay.
 */
export function optionsPatch(actual: Record<string, unknown>, target: Record<string, unknown>, removable: Iterable<string>): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(target)) if (canonical(actual[key] ?? null) !== canonical(value ?? null)) patch[key] = value ?? null;
  for (const key of removable) if (!(key in target) && key in actual) patch[key] = null;
  return Object.keys(patch).length ? patch : null;
}

export type SessionWork = { memberId: string; agentId: string; provider: string; backgroundWork?: number };
/**
 * The members' live sessions with the shells and watchers that a reload would end. Without a count, Paseo reports nothing for
 * the session: there may be none, or its provider does not report them.
 */
export async function sessionsWithBackgroundWork(paseo: Api, members: readonly { id: string; agentId: string }[]): Promise<SessionWork[]> {
  return (await Promise.all(members.map(async ({ id, agentId }) => {
    const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (!agent || agent.archivedAt) return [];
    const { backgroundWork } = agent;
    return [{ memberId: id, agentId, provider: agent.provider, ...(backgroundWork && { backgroundWork: backgroundWork.count }) }];
  }))).flat();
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
