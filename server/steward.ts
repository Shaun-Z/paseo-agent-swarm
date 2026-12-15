import { defineAgentTool, type AgentToolContext, type AgentToolDefinition, type PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { createHash } from "node:crypto";
import { realpath, unlink } from "./guarded-files";
import { join } from "node:path";
import { z } from "zod";
import { canonical, LaunchSchema, PackageResearchTeamSchema, ProjectPathSchema, ResearchTeamSchema, type Member, type ResearchTeam } from "../shared/research-team";
import { DRAFTER_LABEL, draftLaunchIssues, SwarmDraftSchema, type SwarmDraft } from "../shared/swarm-draft";
import { MAX_STEWARD_FILE_BYTES, STEWARD_OF_KEY, ProposeChangeInputSchema, STEWARD_CONTEXT_TOOL, STEWARD_PROPOSE_CHANGE_TOOL, STEWARD_SUBMIT_DRAFT_TOOL, StewardChangeRecordSchema,
  StewardDraftRecordSchema, stewardChangeFile, stewardDraftFile, type researchStewardApproveRpc, type researchStewardDiscardRpc, type researchStewardEditRpc,
  type researchStewardReadRpc, type researchStewardStartRpc, type researchStewardStopRpc, type StewardChangeRecord, type StewardChangeView } from "../shared/steward";
import { isAgyProvider, withContinuousDefaults } from "../shared/continuous-launch";
import { backupAllowsMore } from "../shared/member-backup";
import { providerCatalogEntries } from "../shared/provider-catalog";
import { proposalSecretIssues, utf8Bytes } from "../shared/swarm-proposal";
import { swarmPackageDirectory } from "../shared/swarm-paths";
import { launchCatalog } from "./launch-catalog";
import { readProjectModelGuide } from "./model-guide";
import { projectFileInfo, projectImportText, writeProjectFile } from "./project-files";
import { applyResearchUnlocked, atomic, readResearch, researchContext, withProjectWriteLock } from "./research-team";
import { existingRuntimeFile } from "./swarm-paths";
import { projectOf } from "./team-directory";
import { parseTeamConfig, serializeTeamConfig } from "./team-config";
import { readResearchRuntimeFile } from "./team-runtime";
import { runtimeFile } from "../shared/research-team";
import { readStoredCreateDraft } from "./create-draft-store";
import { observedDefinitionChange, shadowRuntime } from "./shadow/runtime";

type Api = PluginHandlerContext["paseo"];
type Launch = Member["launchSnapshot"];
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const targetKeyOf = (target: { workspaceId: string } | { projectId: string }) => "workspaceId" in target ? `workspace:${target.workspaceId}` : `project:${target.projectId}`;

// ---------------------------------------------------------------- instructions

export const STEWARD_TITLE = "Swarm steward";
export function stewardSystemPrompt() {
  return [
    "## Swarm steward",
    "You are the Steward of a Paseo agent swarm: the user's configuration assistant, watching the whole swarm from outside it. You are not a swarm member. Members do not message you and you do not message them; you work only with the user in this conversation.",
    "Your job is to turn the user's requests into swarm configuration: Roles and their prompts, members with their provider/model/mode/thinking, and the Orchestrator. Adding or removing members, or changing who talks to whom, usually also needs the affected Role prompts updated; do that in the same change.",
    `Always call ${STEWARD_CONTEXT_TOOL} first and again before each change: it tells you whether the swarm is still being created or already saved, and shows the current definition, prompts, member status, any change awaiting review (including the user's own edits), and the selectable host models.`,
    `While the swarm is being created, call ${STEWARD_SUBMIT_DRAFT_TOOL} with a complete draft. It fills the user's editor; the user applies it.`,
    `Once the swarm is saved, call ${STEWARD_PROPOSE_CHANGE_TOOL} with the complete new definition and the full text of every prompt file you change. The user reviews, edits and approves it in the Agent Swarm panel; nothing changes before that. A new proposal replaces the pending one, so build on the user's edits you see in the context.`,
    "Never modify, create or delete files yourself, and never start or message agents. You may read the Project to understand it. Use only selectable host routes and their exact mode and thinking IDs. Do not invent scope beyond the user's request and the Workspace evidence. Do not include credentials.",
    "Keep chat replies short: say what you proposed and what the user should check.",
  ].join("\n\n");
}
export function stewardDraftingPrompt(goal: string) {
  return [
    "First inspect the Workspace read-only: README and docs, top-level structure, build and manifest files, languages and frameworks, existing tests and CI, and any existing agent or prompt files. Read only what is needed to understand the work.",
    "Combine the Workspace findings with the user's task brief to draft a complete version 2 Swarm, including an Orchestrator Role and member. If Workspace context conflicts with the brief, the user's brief wins. Give every Role responsibilities and prompt text. In rationale, briefly identify the specific Workspace facts and brief points that shaped this draft.",
    "If Workspace evidence and the brief provide too little information to determine the purpose, keep the draft minimal and state that limitation in rationale. Do not invent scope.",
    `Do not propose grants, spawn policies, file paths or provider feature values. Submit the draft with ${STEWARD_SUBMIT_DRAFT_TOOL}, then stay available: the user may ask you to revise it.`,
    goal.trim() ? `Task brief: ${goal}` : "Task brief: none supplied. Infer the purpose from the Workspace and explain the supporting Workspace facts in rationale.",
  ].join("\n\n");
}

// ---------------------------------------------------------------- binding

async function runtimeOf(root: string, teamId: string) {
  const file = await existingRuntimeFile(root, teamId) ?? runtimeFile(teamId);
  return { file, runtime: await readResearchRuntimeFile(root, file).catch(() => null) };
}
export async function boundSteward(root: string, teamId: string, workspaceId: string) {
  const { runtime } = await runtimeOf(root, teamId);
  return runtime?.workspaceId === workspaceId ? runtime.steward?.agentId : undefined;
}
async function writeStewardBinding(root: string, teamId: string, workspaceId: string, agentId: string | undefined) {
  const { file, runtime } = await runtimeOf(root, teamId);
  if (!runtime || runtime.workspaceId !== workspaceId) throw new Error("Apply the swarm in this Workspace before binding a Steward.");
  const { steward: _steward, ...rest } = runtime;
  await atomic(join(root, file), JSON.stringify(agentId ? { ...rest, steward: { agentId } } : rest, null, 2) + "\n");
}

/** Called by Apply while creating a swarm: the drafting session becomes the swarm's Steward. */
export async function adoptSteward(paseo: Api, root: string, teamId: string, workspaceId: string, agentId: string, targetKey: string) {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!agent || agent.archivedAt || agent.workspaceId !== workspaceId || agent.labels[DRAFTER_LABEL] !== targetKey) return false;
  await writeStewardBinding(root, teamId, workspaceId, agentId);
  return true;
}

/** Agy needs its permission and tool-sharing controls on to work without a person approving each call. */
export async function continuousLaunch(paseo: Api, cwd: string, launch: Launch): Promise<Launch> {
  if (!isAgyProvider(launch.provider)) return launch;
  try {
    const catalog = await launchCatalog(paseo.providers, cwd, [launch.provider]);
    const modes = providerCatalogEntries(catalog).find(entry => entry.provider === launch.provider)?.modes;
    const features = await paseo.providers.listFeatures({ provider: `${launch.provider}/${launch.model}`, modeId: launch.modeId, thinkingOptionId: launch.thinkingOptionId, cwd });
    return withContinuousDefaults(launch, features.error ? undefined : features.features, modes);
  } catch { return launch; }
}

// ---------------------------------------------------------------- tool scope

type Scope = { paseo: Api; agentId: string; workspaceId: string; targetKey: string };
type Mode =
  | { kind: "drafting"; project: Awaited<ReturnType<typeof projectOf>>; root: string }
  | { kind: "steward"; project: Awaited<ReturnType<typeof projectOf>>; root: string; context: Awaited<ReturnType<typeof researchContext>>; own: NonNullable<Awaited<ReturnType<typeof researchContext>>["own"]> };
const denied = { isError: true, text: "Only the Steward session started from this swarm's Agent Swarm panel can use this tool." };

async function stewardMode(scope: Scope, context: AgentToolContext): Promise<Mode | { kind: "denied"; text: string }> {
  if (context.agent.id !== scope.agentId || context.agent.workspaceId !== scope.workspaceId) return { kind: "denied", text: denied.text };
  const agent = (await scope.paseo.agents.ref(scope.agentId).refresh())?.agent;
  if (!agent || agent.archivedAt || agent.labels[DRAFTER_LABEL] !== scope.targetKey) return { kind: "denied", text: denied.text };
  const project = await projectOf(scope.paseo, { workspaceId: scope.workspaceId });
  const root = await realpath(project.root);
  const workspaceContext = await researchContext({ workspaceId: scope.workspaceId }, scope.paseo, project);
  const own = workspaceContext.own;
  if (!own) return { kind: "drafting", project, root };
  if (await boundSteward(root, own.team.id, scope.workspaceId) !== scope.agentId) {
    return { kind: "denied", text: "This swarm is saved but this session is not its Steward. Start the Steward from the swarm's Agent Swarm panel." };
  }
  return { kind: "steward", project, root, context: workspaceContext, own };
}

async function catalogSummary(paseo: Api, root: string) {
  const catalog = await launchCatalog(paseo.providers, root).catch(() => undefined);
  return catalog ? providerCatalogEntries(catalog).filter(entry => entry.enabled && entry.status === "ready").map(entry => ({
    provider: entry.provider, modes: entry.modes, models: entry.models?.filter(model => model.isSelectable !== false) })) : "Provider catalog unavailable.";
}
async function guideSummary(root: string) {
  const guide = await readProjectModelGuide(root).then(value => JSON.stringify(value ?? {})).catch(() => "Project model guide unavailable; do not invent model knowledge.");
  return guide.length > 32 * 1024 ? `${guide.slice(0, 32 * 1024)}\n(truncated)` : guide;
}
const cap = (text: string, limit = 64 * 1024) => text.length > limit ? `${text.slice(0, limit)}\n(truncated)` : text;

/** Project-relative path of a prompt file as written in the definition. */
function promptLocation(definitionFile: string, path: string) {
  const packageDirectory = swarmPackageDirectory(definitionFile);
  const normalized = ProjectPathSchema.parse(path);
  return packageDirectory ? `${packageDirectory}/${normalized}` : normalized;
}
const promptPaths = (team: Pick<ResearchTeam, "commonPromptFiles" | "roles">) => [...new Set([...team.commonPromptFiles, ...team.roles.flatMap(role => role.promptFiles)])];

async function stewardContext(scope: Scope, mode: Exclude<Mode, { kind: "denied" }>) {
  const agent = (await scope.paseo.agents.ref(scope.agentId).refresh())?.agent;
  const shared = { hostCatalog: await catalogSummary(scope.paseo, mode.root), modelGuide: await guideSummary(mode.root) };
  if (mode.kind === "drafting") {
    const target = scope.targetKey.startsWith("workspace:") ? { workspaceId: scope.targetKey.slice(10) } : { projectId: scope.targetKey.slice(8) };
    const record = await readStoredCreateDraft(mode.root, target).catch(() => null);
    const submitted = await readDraftRecord(mode.root, scope.agentId);
    const editor = record?.state.draft;
    return { mode: "drafting", taskBrief: typeof agent?.metadata?.goal === "string" ? agent.metadata.goal : "",
      editorDraft: editor ? { id: editor.id, workspace: editor.workspace, goal: editor.goal, orchestratorMemberId: editor.orchestratorMemberId, commonPromptText: editor.commonPromptText,
        roles: editor.roles.map(role => ({ id: role.id, name: role.name, promptText: role.promptText })),
        members: editor.members.map(member => ({ id: member.id, name: member.name, roleId: member.roleId, launch: member.launchSnapshot })) } : null,
      lastSubmittedRevision: submitted?.revision ?? null, ...shared };
  }
  const { own, root } = mode;
  const definitionText = await projectImportText(root, own.file) ?? "";
  const prompts: { path: string; text: string | null }[] = [];
  for (const path of promptPaths(own.team)) prompts.push({ path, text: await projectImportText(root, promptLocation(own.file, path)).then(text => text === null ? null : cap(text, 32 * 1024)) });
  const state = await readResearch({ workspaceId: scope.workspaceId }, { paseo: scope.paseo }).catch(() => null);
  const change = await readChangeRecord(root, own.team.id);
  return { mode: "steward", definitionFile: own.file, definitionText: cap(definitionText), prompts,
    members: state?.members.map(member => ({ id: member.id, status: member.status, pendingUpdate: member.pending, session: member.sessionSettings })) ?? [],
    pendingChange: change && change.workspaceId === scope.workspaceId ? { revision: change.revision, editedBy: change.editedBy, summary: change.summary, definition: change.definition,
      files: change.files.map(file => ({ path: file.path, text: cap(file.text, 32 * 1024) })) } : null, ...shared };
}

// ---------------------------------------------------------------- drafts (creation)

async function readDraftRecord(root: string, agentId: string) {
  const text = await projectImportText(root, stewardDraftFile(agentId)).catch(() => null);
  if (text === null) return null;
  const parsed = StewardDraftRecordSchema.safeParse(JSON.parse(text));
  return parsed.success ? parsed.data : null;
}
export async function stewardDraft(root: string, agentId: string) { return readDraftRecord(root, agentId); }
export async function removeStewardDraft(root: string, agentId: string) {
  const file = stewardDraftFile(agentId);
  if (await projectFileInfo(root, file)) await unlink(join(root, file));
}

/** Validate a submitted draft the same way the editor and Apply will. */
async function validateDraft(paseo: Api, root: string, draft: SwarmDraft) {
  if (proposalSecretIssues(draft).length) throw new Error("The draft contains possible secrets. Remove credentials and submit again.");
  const team = { version: 2, id: "draft", workspace: "draft", commonPromptFiles: [], roles: draft.roles.map(role => ({ id: role.id, name: role.name, promptFiles: [] })),
    members: draft.members.map(member => ({ id: member.id, name: member.name, roleId: member.roleId, launchSnapshot: member.launch })), orchestratorMemberId: draft.orchestratorMemberId };
  const checked = ResearchTeamSchema.safeParse(team);
  const structural = checked.success ? [] : checked.error.issues.filter(issue => issue.path[0] !== "members" || issue.path[2] !== "launchSnapshot");
  if (structural.length) throw new Error(structural.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("\n"));
  const catalog = await launchCatalog(paseo.providers, root).catch(() => undefined);
  const members = await Promise.all(draft.members.map(async member => ({ ...member, launch: await continuousLaunch(paseo, root, member.launch) })));
  const launchIssues = catalog ? draft.members.flatMap(member => draftLaunchIssues(member.launch, catalog).map(field => ({ memberId: member.id, field }))) : [];
  return { draft: { ...draft, members }, launchIssues };
}

// ---------------------------------------------------------------- changes (saved swarm)

async function readChangeRecord(root: string, teamId: string): Promise<StewardChangeRecord | null> {
  const text = await projectImportText(root, stewardChangeFile(teamId));
  if (text === null) return null;
  return StewardChangeRecordSchema.parse(JSON.parse(text));
}
async function writeChangeRecord(root: string, record: StewardChangeRecord) {
  await writeProjectFile(root, stewardChangeFile(record.teamId), JSON.stringify(record, null, 2) + "\n");
}

type Own = NonNullable<Awaited<ReturnType<typeof researchContext>>["own"]>;
type ChangeCheck = { team?: ResearchTeam; issues: string[] };
/** Every problem that blocks approval; an empty list means Apply will accept the change. */
async function checkChange(paseo: Api, root: string, own: Own, change: Pick<StewardChangeRecord, "definition" | "files">): Promise<ChangeCheck> {
  const issues: string[] = [];
  const inPackage = !!swarmPackageDirectory(own.file);
  const parsed = (inPackage ? PackageResearchTeamSchema : ResearchTeamSchema).safeParse(change.definition);
  if (!parsed.success) return { issues: parsed.error.issues.map(issue => `${issue.path.join(".") || "definition"}: ${issue.message}`) };
  const team = parsed.data;
  if (team.id !== own.team.id) issues.push(`id must stay ${own.team.id}.`);
  if (team.workspace.trim().toLowerCase() !== own.team.workspace.trim().toLowerCase()) issues.push(`workspace must stay ${own.team.workspace}.`);
  const referenced = new Set(promptPaths(team));
  const seen = new Set<string>();
  for (const file of change.files) {
    const path = ProjectPathSchema.safeParse(file.path);
    if (!path.success) { issues.push(`${file.path}: use a relative path inside the Project.`); continue; }
    if (seen.has(path.data)) issues.push(`${file.path}: listed twice.`);
    seen.add(path.data);
    if (!referenced.has(file.path) && !referenced.has(path.data)) issues.push(`${file.path}: not a prompt file of the changed definition.`);
    if (utf8Bytes(file.text) > MAX_STEWARD_FILE_BYTES) issues.push(`${file.path}: larger than 512 KiB.`);
  }
  if (proposalSecretIssues({ definition: change.definition, files: change.files }).length) issues.push("The change contains possible secrets. Remove credentials first.");
  for (const path of referenced) {
    if (seen.has(path) || change.files.some(file => file.path === path)) continue;
    if (await projectImportText(root, promptLocation(own.file, path)) === null) issues.push(`${path}: missing; include its text in the change.`);
  }
  const catalog = await launchCatalog(paseo.providers, root).catch(() => undefined);
  if (catalog) for (const member of team.members) {
    for (const field of draftLaunchIssues(member.launchSnapshot, catalog)) issues.push(`${member.id}: ${field} is not available on this host.`);
    // The backup launch is checked with the same code as the primary one.
    if (member.backup) for (const field of draftLaunchIssues(member.backup.launch, catalog)) issues.push(`${member.id} (backup): ${field} is not available on this host.`);
  }
  return { team, issues };
}

async function changeBase(root: string, own: Own, files: { path: string }[]) {
  const definition = digest(await projectImportText(root, own.file) ?? "");
  const entries = await Promise.all(files.map(async file => {
    const text = await projectImportText(root, promptLocation(own.file, file.path));
    return [file.path, text === null ? null : digest(text)] as const;
  }));
  return { definition, files: Object.fromEntries(entries) };
}
async function isStale(root: string, own: Own, change: StewardChangeRecord) {
  const now = await changeBase(root, own, change.files);
  return now.definition !== change.base.definition || change.files.some(file => (change.base.files[file.path] ?? null) !== (now.files[file.path] ?? null));
}

type CatalogEntries = ReturnType<typeof providerCatalogEntries>;
function outline(current: ResearchTeam, next: Record<string, unknown>, entries: CatalogEntries = []): StewardChangeView["outline"] {
  const parsed = PackageResearchTeamSchema.safeParse(next);
  if (!parsed.success) return [];
  const team = parsed.data, result: StewardChangeView["outline"] = [];
  const launch = (value: Launch) => [value.provider, value.model, value.modeId, value.thinkingOptionId].filter(Boolean).join(" / ");
  for (const member of team.members) {
    const before = current.members.find(entry => entry.id === member.id);
    if (!before) result.push({ kind: "added", subject: "member", id: member.id, detail: `${member.roleId} · ${launch(member.launchSnapshot)}` });
    else if (canonical({ ...before, backup: undefined }) !== canonical({ ...member, backup: undefined })) result.push({ kind: "changed", subject: "member", id: member.id,
      detail: before.roleId !== member.roleId ? `${before.roleId} → ${member.roleId}` : canonical(before.launchSnapshot) !== canonical(member.launchSnapshot) ? `${launch(before.launchSnapshot)} → ${launch(member.launchSnapshot)}` : undefined });
  }
  for (const member of current.members) if (!team.members.some(entry => entry.id === member.id)) result.push({ kind: "removed", subject: "member", id: member.id });
  // A backup launch gets its own line, so that a permission the backup adds is never hidden in a member change.
  for (const member of team.members) {
    const before = current.members.find(entry => entry.id === member.id)?.backup;
    if (canonical(before) === canonical(member.backup)) continue;
    result.push(member.backup
      ? { kind: before ? "changed" : "added", subject: "backup", id: member.id, detail: launch(member.backup.launch), backup: member.backup,
        allowsMore: backupAllowsMore(entries, member.launchSnapshot, member.backup.launch) }
      : { kind: "removed", subject: "backup", id: member.id });
  }
  for (const role of team.roles) {
    const before = current.roles.find(entry => entry.id === role.id);
    if (!before) result.push({ kind: "added", subject: "role", id: role.id, detail: role.name });
    else if (canonical(before) !== canonical(role)) result.push({ kind: "changed", subject: "role", id: role.id });
  }
  for (const role of current.roles) if (!team.roles.some(entry => entry.id === role.id)) result.push({ kind: "removed", subject: "role", id: role.id });
  if (team.orchestratorMemberId !== current.orchestratorMemberId) result.push({ kind: "changed", subject: "orchestrator", id: team.orchestratorMemberId, detail: `${current.orchestratorMemberId} → ${team.orchestratorMemberId}` });
  const rest = (value: ResearchTeam) => canonical({ ...value, members: [], roles: [], orchestratorMemberId: "" });
  if (rest(team) !== rest(current)) result.push({ kind: "changed", subject: "settings", id: team.id });
  return result;
}

// ---------------------------------------------------------------- tools

export function createStewardTools(scope: Scope): AgentToolDefinition[] {
  return [
    defineAgentTool({ name: STEWARD_CONTEXT_TOOL, title: "Read the swarm for the Steward",
      description: "Return whether the swarm is being created or already saved, with the current definition, prompt texts, member status, any change awaiting review (including the user's edits), the selectable host models and the Project model guide.",
      input: z.object({}).default({}),
      async execute(_input, context) {
        try {
          const mode = await stewardMode(scope, context);
          if (mode.kind === "denied") return { isError: true, text: mode.text };
          return { text: JSON.stringify(await stewardContext(scope, mode)) };
        } catch (error) { return { isError: true, text: `Could not read the swarm: ${error instanceof Error ? error.message : String(error)}` }; }
      } }),
    defineAgentTool({ name: STEWARD_SUBMIT_DRAFT_TOOL, title: "Submit a swarm draft",
      description: "While the swarm is being created, submit a complete draft: Roles with prompt text, members with provider/model and optional mode/thinking IDs, the Orchestrator member, optional common prompt text and a short rationale. It fills the user's editor for review. Submit again to revise.",
      input: SwarmDraftSchema,
      async execute(input, context) {
        try {
          const mode = await stewardMode(scope, context);
          if (mode.kind === "denied") return { isError: true, text: mode.text };
          if (mode.kind !== "drafting") return { isError: true, text: `The swarm is already saved. Use ${STEWARD_PROPOSE_CHANGE_TOOL} for changes.` };
          const { draft, launchIssues } = await validateDraft(scope.paseo, mode.root, input);
          const agent = (await scope.paseo.agents.ref(scope.agentId).refresh())?.agent;
          const previous = await readDraftRecord(mode.root, scope.agentId);
          const record = StewardDraftRecordSchema.parse({ version: 1, agentId: scope.agentId, revision: (previous?.revision ?? 0) + 1, submittedAt: new Date().toISOString(),
            goal: typeof agent?.metadata?.goal === "string" ? agent.metadata.goal : "", draft, launchIssues });
          await writeProjectFile(mode.root, stewardDraftFile(scope.agentId), JSON.stringify(record, null, 2) + "\n");
          return { text: `Draft revision ${record.revision} submitted to the user's editor.${launchIssues.length ? ` Unavailable launch choices for the user to fix: ${launchIssues.map(issue => `${issue.memberId}.${issue.field}`).join(", ")}.` : ""}` };
        } catch (error) { return { isError: true, text: error instanceof Error ? error.message : String(error) }; }
      } }),
    defineAgentTool({ name: STEWARD_PROPOSE_CHANGE_TOOL, title: "Propose a swarm change",
      description: "For a saved swarm, propose the complete new version 2 definition (same id and workspace) plus the full text of each prompt file you change or add. Spawn policy and concurrency stay as saved. The user reviews, edits and approves it in the Agent Swarm panel; a new proposal replaces the pending one.",
      input: ProposeChangeInputSchema,
      async execute(input, context) {
        try {
          const mode = await stewardMode(scope, context);
          if (mode.kind === "denied") return { isError: true, text: mode.text };
          if (mode.kind !== "steward") return { isError: true, text: `The swarm is still being created. Use ${STEWARD_SUBMIT_DRAFT_TOOL}.` };
          return await withProjectWriteLock(mode.root, async () => {
            const { root, own } = mode;
            const definition = { ...input.definition };
            // New agy launches start unattended-capable; unchanged members keep their saved values.
            const members = Array.isArray(definition.members) ? definition.members : [];
            definition.members = await Promise.all(members.map(async (member: unknown) => {
              const parsed = z.object({ id: z.string(), launchSnapshot: LaunchSchema, backup: z.object({ launch: LaunchSchema }).loose().optional() }).loose().safeParse(member);
              if (!parsed.success) return member;
              const saved = own.team.members.find(entry => entry.id === parsed.data.id);
              const { backup } = parsed.data;
              // A new backup launch, or one with another provider, gets the same agy defaults as a primary launch.
              const filledBackup = backup && saved?.backup?.launch.provider !== backup.launch.provider
                ? { ...backup, launch: await continuousLaunch(scope.paseo, root, backup.launch) } : backup;
              const primary = saved && saved.launchSnapshot.provider === parsed.data.launchSnapshot.provider
                ? parsed.data.launchSnapshot : await continuousLaunch(scope.paseo, root, parsed.data.launchSnapshot);
              if (primary === parsed.data.launchSnapshot && filledBackup === backup) return member;
              return { ...parsed.data, launchSnapshot: primary, ...(filledBackup ? { backup: filledBackup } : {}) };
            }));
            const check = await checkChange(scope.paseo, root, own, { definition, files: input.files });
            const blocking = check.issues.filter(issue => !/is not available on this host\.$/.test(issue));
            if (!check.team || blocking.length) return { isError: true, text: `The change was not saved:\n${check.issues.join("\n")}` };
            const previous = await readChangeRecord(root, own.team.id).catch(() => null);
            const now = new Date().toISOString();
            await writeChangeRecord(root, { version: 1, teamId: own.team.id, workspaceId: scope.workspaceId, agentId: scope.agentId,
              revision: (previous?.revision ?? 0) + 1, createdAt: previous?.createdAt ?? now, updatedAt: now, editedBy: "steward",
              summary: input.summary, ...(input.rationale ? { rationale: input.rationale } : {}), definition, files: input.files,
              base: await changeBase(root, own, input.files) });
            return { text: `Change revision ${(previous?.revision ?? 0) + 1} is waiting for the user's review in the Agent Swarm panel.${check.issues.length ? `\nThe user must fix: ${check.issues.join("; ")}` : ""}` };
          });
        } catch (error) { return { isError: true, text: `Could not save the change: ${error instanceof Error ? error.message : String(error)}` }; }
      } }),
  ];
}

// ---------------------------------------------------------------- RPCs

async function savedContext(workspaceId: string, paseo: Api) {
  const project = await projectOf(paseo, { workspaceId });
  const root = await realpath(project.root);
  return { project, root };
}
async function ownOf(workspaceId: string, paseo: Api, project: Awaited<ReturnType<typeof projectOf>>) {
  const context = await researchContext({ workspaceId }, paseo, project);
  if (!context.own) throw new Error("This Workspace has no saved swarm.");
  return { context, own: context.own };
}

/** Modes of the providers that a proposal's backups and their members use; empty when the host cannot say. */
async function backupCatalog(paseo: Api, root: string, definition: Record<string, unknown>): Promise<CatalogEntries> {
  const team = PackageResearchTeamSchema.safeParse(definition);
  const providers = team.success ? team.data.members.flatMap(member => member.backup ? [member.launchSnapshot.provider, member.backup.launch.provider] : []) : [];
  if (!providers.length) return [];
  return providerCatalogEntries(await launchCatalog(paseo.providers, root, providers).catch(() => undefined));
}

export async function readSteward({ workspaceId }: RpcInput<typeof researchStewardReadRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchStewardReadRpc>> {
  const { project, root } = await savedContext(workspaceId, paseo);
  const { own } = await ownOf(workspaceId, paseo, project);
  const agentId = await boundSteward(root, own.team.id, workspaceId);
  const agent = agentId ? (await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent : undefined;
  const steward = agent && !agent.archivedAt ? { agentId: agent.id, status: agent.status, title: agent.title ?? null } : null;
  let change: StewardChangeRecord | null = null;
  try { change = await readChangeRecord(root, own.team.id); }
  catch (error) { return { steward, change: null, changeError: `${stewardChangeFile(own.team.id)}: ${error instanceof Error ? error.message : String(error)}` }; }
  if (!change || change.workspaceId !== workspaceId) return { steward, change: null };
  const source = await projectImportText(root, own.file) ?? "";
  let definitionText: string;
  try { definitionText = serializeTeamConfig(own.file, change.definition as ResearchTeam, source); }
  catch { definitionText = JSON.stringify(change.definition, null, 2); }
  const check = await checkChange(paseo, root, own, change);
  return { steward, change: {
    revision: change.revision, editedBy: change.editedBy, updatedAt: change.updatedAt, summary: change.summary, ...(change.rationale ? { rationale: change.rationale } : {}),
    file: own.file, definitionText, currentDefinitionText: source,
    files: await Promise.all(change.files.map(async file => ({ path: file.path, text: file.text, current: await projectImportText(root, promptLocation(own.file, file.path)).catch(() => null) }))),
    outline: [...outline(own.team, change.definition, await backupCatalog(paseo, root, change.definition)), ...change.files.map(file => ({ kind: "changed" as const, subject: "file" as const, id: file.path }))],
    issues: check.issues, stale: await isStale(root, own, change),
  } };
}

export async function startSteward({ workspaceId, launch }: RpcInput<typeof researchStewardStartRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchStewardStartRpc>> {
  const { project, root } = await savedContext(workspaceId, paseo);
  return withProjectWriteLock(root, async () => {
    const { own } = await ownOf(workspaceId, paseo, project);
    const existing = await boundSteward(root, own.team.id, workspaceId);
    const live = existing ? (await paseo.agents.ref(existing).refresh().catch(() => null))?.agent : undefined;
    if (live && !live.archivedAt) throw new Error("This swarm already has a Steward. Open its conversation or stop it first.");
    const catalog = await launchCatalog(paseo.providers, root, [launch.provider]);
    if (draftLaunchIssues(launch, catalog).length) throw new Error("Choose an available provider, model, mode and thinking option for the Steward, then try again.");
    const { provider, model, ...settings } = await continuousLaunch(paseo, root, launch);
    const handle = await paseo.workspaces.ref(workspaceId).agents.create({
      config: { provider: `${provider}/${model}`, ...settings, systemPrompt: stewardSystemPrompt() },
      title: STEWARD_TITLE, labels: { [DRAFTER_LABEL]: targetKeyOf({ workspaceId }) }, metadata: { goal: own.team.goal ?? "", [STEWARD_OF_KEY]: own.team.id },
    });
    await writeStewardBinding(root, own.team.id, workspaceId, handle.id);
    return { agentId: handle.id };
  });
}

export async function stopSteward({ workspaceId }: RpcInput<typeof researchStewardStopRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchStewardStopRpc>> {
  const { project, root } = await savedContext(workspaceId, paseo);
  return withProjectWriteLock(root, async () => {
    const { own } = await ownOf(workspaceId, paseo, project);
    const agentId = await boundSteward(root, own.team.id, workspaceId);
    const warnings: string[] = [];
    if (agentId) {
      const agent = (await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent;
      if (agent && !agent.archivedAt && !(await paseo.agents.ref(agentId).archive()).archivedAt) warnings.push(`Could not archive the Steward ${agentId}. Archive its conversation manually.`);
      await writeStewardBinding(root, own.team.id, workspaceId, undefined);
    }
    return { warnings };
  });
}

export async function editStewardChange({ workspaceId, revision, definitionText, files }: RpcInput<typeof researchStewardEditRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchStewardEditRpc>> {
  const { project, root } = await savedContext(workspaceId, paseo);
  return withProjectWriteLock(root, async () => {
    const { own } = await ownOf(workspaceId, paseo, project);
    const change = await readChangeRecord(root, own.team.id);
    if (!change || change.workspaceId !== workspaceId || change.revision !== revision) throw new Error("The change was replaced. Review the latest revision.");
    let definition: unknown;
    try { definition = parseTeamConfig(own.file, definitionText); }
    catch (error) { throw new Error(`The definition is not valid ${/\.json$/i.test(own.file) ? "JSON" : "YAML"}: ${error instanceof Error ? error.message : String(error)}`); }
    if (!definition || typeof definition !== "object" || Array.isArray(definition)) throw new Error("The definition must be an object.");
    for (const file of files) if (utf8Bytes(file.text) > MAX_STEWARD_FILE_BYTES) throw new Error(`${file.path}: larger than 512 KiB.`);
    // Edits keep the original base, so a concurrent edit of the saved swarm still shows as stale.
    const added = files.filter(file => !(file.path in change.base.files));
    const base = added.length ? { ...change.base, files: { ...change.base.files, ...(await changeBase(root, own, added)).files } } : change.base;
    const next = { ...change, revision: change.revision + 1, updatedAt: new Date().toISOString(), editedBy: "user" as const,
      definition: definition as Record<string, unknown>, files, base };
    await writeChangeRecord(root, next);
    return { revision: next.revision };
  });
}

export async function discardStewardChange({ workspaceId, revision }: RpcInput<typeof researchStewardDiscardRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchStewardDiscardRpc>> {
  const { project, root } = await savedContext(workspaceId, paseo);
  return withProjectWriteLock(root, async () => {
    const { own } = await ownOf(workspaceId, paseo, project);
    const change = await readChangeRecord(root, own.team.id).catch(() => null);
    if (change && change.workspaceId === workspaceId && change.revision !== revision) throw new Error("The change was replaced. Review the latest revision.");
    const file = stewardChangeFile(own.team.id);
    if (await projectFileInfo(root, file)) await unlink(join(root, file));
    return {};
  });
}

export async function approveStewardChange({ workspaceId, revision }: RpcInput<typeof researchStewardApproveRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchStewardApproveRpc>> {
  const { project, root } = await savedContext(workspaceId, paseo);
  return withProjectWriteLock(root, async () => {
    const { context, own } = await ownOf(workspaceId, paseo, project);
    const change = await readChangeRecord(root, own.team.id);
    if (!change || change.workspaceId !== workspaceId || change.revision !== revision) throw new Error("The change was replaced. Review the latest revision.");
    if (await isStale(root, own, change)) throw new Error("The saved swarm or a prompt file changed after this proposal. Ask the Steward to propose it again.");
    const check = await checkChange(paseo, root, own, change);
    if (!check.team || check.issues.length) throw new Error(check.issues.join("\n"));
    // Spawn policy and concurrency are managed separately and never come from a proposal.
    const team = { ...check.team, spawnPolicy: own.team.spawnPolicy, concurrency: own.team.concurrency };
    // Apply compiles the proposed prompts from memory and writes them only after all of its refusals passed, so a
    // refused approve changes no file and the same revision can be approved later.
    const overrides = new Map(change.files.map(file => [ProjectPathSchema.parse(file.path), Buffer.from(file.text, "utf8")]));
    const definitionBefore = await projectImportText(root, own.file);
    const written: { location: string; before: string | null; text: string }[] = [];
    let applyStarted = false;
    const writePrompts = async () => {
      applyStarted = true;
      for (const file of change.files) {
        const location = promptLocation(own.file, file.path);
        written.push({ location, before: await projectImportText(root, location), text: file.text });
        await writeProjectFile(root, location, file.text);
      }
    };
    let result: Awaited<ReturnType<typeof applyResearchUnlocked>>;
    try { result = await applyResearchUnlocked(context, team, {}, paseo, { consent: "all", archiveStaleSessions: true, promptOverrides: overrides, beforeWrite: writePrompts }); }
    catch (error) {
      // Last resort for a failure after the prompts were written but before the definition was: put back each
      // prompt that still holds the proposed text. Once the definition changed, sessions follow it and stay.
      // The read below refuses symlinks. A prompt that cannot be put back stays visible in the pending change's
      // review, so report the Apply error.
      if (written.length && await projectImportText(root, own.file).catch(() => undefined) === definitionBefore) {
        for (const entry of written.reverse()) {
          if (await projectImportText(root, entry.location).catch(() => undefined) !== entry.text) continue;
          if (entry.before === null) await unlink(join(root, entry.location)).catch(() => {});
          else await writeProjectFile(root, entry.location, entry.before).catch(() => {});
        }
      }
      throw error;
    } finally {
      if (applyStarted) {
        const scope = { projectId: project.id, workspaceId, teamId: own.team.id };
        shadowRuntime(paseo)?.observer.gap(scope, "apply_without_approval");
        observedDefinitionChange(paseo, scope, "other");
      }
    }
    try {
      const file = stewardChangeFile(own.team.id);
      if (await projectFileInfo(root, file)) await unlink(join(root, file));
    } catch {
      // The change is applied; report cleanup separately rather than misreporting a failed approval.
      result.warnings = [...result.warnings ?? [], "steward-change-cleanup-failed"];
    }
    return result;
  });
}
