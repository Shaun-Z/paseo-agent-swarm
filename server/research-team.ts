import { teamForWorkspaceTitle } from "./team-workspaces";
import { checkQuotaReadings, wakeSwitches } from "./backup-auto";
import { activeLaunch, conditionsApplied, onBackup, readResearchRuntime, readResearchRuntimeFile, withActiveLaunches } from "./team-runtime";
export { readResearchRuntime, readResearchRuntimeFile } from "./team-runtime";
import { clearStoredCreateDraft } from "./create-draft-store";
import { writeDraftPrompts } from "./draft-prompt-writes";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, realpath, rename, unlink, writeFile } from "./guarded-files";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import { workspaceLabel } from "../shared/apply-plan";
import { LABEL } from "../shared/cleanup";
import { providerCatalogEntries } from "../shared/provider-catalog";
import { AgentProfileSchema, canonical, CONFIG_LABEL, MEMBER_LABEL, memberPrompt, PackageResearchTeamSchema, ProjectPathSchema, ResearchIdSchema, ResearchTeamSchema, runtimeFile, TEAM_LABEL, validateResearch, type ResearchTeam } from "../shared/research-team";
import { HintIdSchema, HintRoleIdsSchema, researchDismissHintRpc, type HintId, type researchApplyRpc, type researchExportRpc, type researchLoadRpc, type researchReadRpc, type researchResetRpc, type researchLiveSyncRpc } from "../shared/research-rpc";
import { rolesWithSpawnGrant } from "../shared/swarm-grants";
import { launchCatalog } from "./launch-catalog";
import { seedProjectModelGuide } from "./model-guide";
import { projectOf, projectTeamWorkspaces, teamFileErrors, teamFileFor, type Project } from "./team-directory";
import { allPages } from "./pagination";
import { sessionSettingsDiffer, sessionSettingsOf } from "../shared/member-settings";
import { memberSessionStatus } from "../shared/member-status";
import { isTeamConfigFile, parseTeamConfig, serializeCommentedConfig, serializeTeamConfig } from "./team-config";
import { PROMPT_STORE, RECORD_STORE, promptIgnoreWrite, recordIgnoreWrite } from "./prompt-storage";
import { assertNoPendingMigration } from "./migration-guard";
import { ensureTeamStorage, teamEnvironment } from "./team-environment";
import { rebaseTeamStoragePath, TEAM_STORAGE_ROOTS, teamStoragePathParts } from "../shared/team-storage";
import { hintPreferencesFile, isManagedDefinition, RUNTIME_ROOTS, swarmPackageDirectory } from "../shared/swarm-paths";
import { existingRuntimeFile, resolveTeamStorageRoot } from "./swarm-paths";
import { projectFileInfo, projectImportText, writeProjectFile } from "./project-files";
import { teamConcurrencyStatus } from "./team-messenger";
import { automaticContinue } from "./member-continue";
import { asideSessions, movesOrNone } from "./member-moves";
import { quotaGap } from "./member-backup";
import { kernelOutageViews, outageViews } from "./member-outage";
import { kernelConcurrency, kernelSide } from "./kernel-messages";
import type { SwitchedSwarm, SwitchedSwarms } from "./primary/switched";
import { ApplySessionConflictError, GeneratedStartupError, generatedHarnessName, generatedHarnessVersion } from "./generated-providers";
import { activeGenerated, effectiveGenerated, GENERATED_LABEL, generatedApprovalState, generatedHash, generatedKey, promotedSession, reserveGeneratedSession, spawnRateStatus, type GeneratedIntent } from "./generated-layer";
import { recordSpawnPlacement } from "./generated-events";
import { observedDefinitionChange, observeNative, observedEffect, shadowRuntime } from "./shadow/runtime";
import { assertNativeOwned, nativeFence } from "./shadow/native-guard";
import { digest, livePolicyProjection } from "./shadow/policy";
import { DRAFTER_LABEL, DRAFTER_TEMP_LABEL } from "../shared/swarm-draft";
import { handoffPrompt, handoffTranscript, liveSettingsChange, liveSettingsMatch, memberFingerprint, optionsPatch, sessionBaseline, writeHandoff, type LiveSettings } from "./session-sync";
import type { RuntimeMember } from "./team-runtime";
import { STEWARD_OF_KEY, stewardDraftFile } from "../shared/steward";

type Api = PluginHandlerContext["paseo"];
type Target = { workspaceId: string } | { projectId: string };
const queues = new Map<string, Promise<unknown>>();
export async function exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  queues.set(key, next);
  try { return await next; } finally { if (queues.get(key) === next) queues.delete(key); }
}
export async function withProjectWriteLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  return exclusive(`project:${await realpath(root)}`, work);
}
const allAgents = (paseo: Api) => allPages(cursor => paseo.agents.list({ filter: { includeArchived: true, includeBackground: true }, page: { limit: 100, cursor } }));
const allWorkspaces = (paseo: Api) => allPages(cursor => paseo.workspaces.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
async function hasAppliedTeam(project: Project, teamId: string, workspaces: Awaited<ReturnType<typeof allWorkspaces>>, entries: Awaited<ReturnType<typeof allAgents>>): Promise<boolean> {
  const workspaceIds = new Set(workspaces.filter(workspace => workspace.projectId === project.id).map(workspace => workspace.id));
  if (entries.some(({ agent }) => !agent.archivedAt && agent.workspaceId && workspaceIds.has(agent.workspaceId) && agent.labels[TEAM_LABEL] === teamId)) return true;
  return !!await existingRuntimeFile(project.root, teamId);
}
export async function atomic(file: string, text: string, overwrite = true) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, { encoding: "utf8", mode: 0o600 });
    if (overwrite) await rename(temp, file);
    else {
      try { await link(temp, file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === "EEXIST") throw new Error(`Destination ${file} already exists. Enable overwrite to replace it.`);
        throw error;
      }
    }
  }
  finally { await unlink(temp).catch(() => {}); }
}
async function ignoreRuntime(root: string) {
  await writeProjectFile(root, ".agents/.runtime/.gitignore", "*\n", false);
}
export async function readPrompt(root: string, path: string): Promise<string> {
  if (isAbsolute(path)) throw new Error(`Prompt path must be project-relative: ${path}`);
  const [base, file] = await Promise.all([realpath(root), realpath(join(root, path))]);
  const rel = relative(base, file);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error(`Prompt is outside the project: ${path}`);
  return readFile(file, "utf8");
}
export async function compiled(root: string, team: ResearchTeam, file: string, copies?: ReadonlyMap<string, Buffer>, generated?: ReturnType<typeof effectiveGenerated>) {
  const canonicalRoot = await realpath(root);
  const store = await resolveTeamStorageRoot(canonicalRoot, team.id, [...copies?.keys() ?? []]);
  const env = teamEnvironment(canonicalRoot, team.id, store);
  const runtime = await existingRuntimeFile(canonicalRoot, team.id) ?? runtimeFile(team.id);
  const directory = swarmPackageDirectory(file);
  const prompt = async (path: string, generatedRole = false) => {
    const hash = generatedRole ? generated?.promptHashes.get(path) : undefined;
    if (hash) {
      const contents = await projectImportText(canonicalRoot, path);
      if (contents === null || generatedHash(contents) !== hash) throw new Error(`The generated prompt differs from the host approval: ${path}`);
      return contents;
    }
    const destination = directory ? `${directory}/${ProjectPathSchema.parse(path)}` : path;
    if (directory && !copies?.has(path) && !await projectFileInfo(canonicalRoot, destination)) throw new Error(`Required package prompt is missing: ${destination}`);
    return copies?.get(path)?.toString("utf8") ?? readPrompt(root, destination);
  };
  let promptTeam = team;
  if (directory && team.recordFiles) {
    const records = team.recordFiles.map(path => `${directory}/${ProjectPathSchema.parse(path)}`);
    await Promise.all(records.map(path => projectFileInfo(canonicalRoot, path)));
    promptTeam = { ...team, recordFiles: records };
  }
  const common = (await Promise.all(team.commonPromptFiles.map(path => prompt(path)))).join("\n\n");
  const roles = new Map(await Promise.all(team.roles.map(async role => [
    role.id, (await Promise.all(role.promptFiles.map(path => prompt(path, generated?.roleIds.has(role.id))))).join("\n\n"),
  ] as const)));
  return new Map(team.members.map(member => {
    const provenance = generated?.launch.get(member.id);
    const systemPrompt = memberPrompt(promptTeam, member, file, common, roles.get(member.roleId)!, runtime, !!provenance);
    const generatedProvenance = provenance ? { key: provenance.key, member: provenance.member } : undefined;
    const fingerprintFor = (config: typeof member.launchSnapshot) => memberFingerprint(config, systemPrompt, env, generatedProvenance);
    return [member.id, { systemPrompt, fingerprint: fingerprintFor(member.launchSnapshot), fingerprintFor }];
  }));
}

/** How every session of a configured member is created. */
export function memberSession(team: ResearchTeam, member: ResearchTeam["members"][number], prompt: { systemPrompt: string; fingerprint: string }, handoff?: string) {
  const { provider, model, ...settings } = member.launchSnapshot;
  const labels: Record<string, string> = { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: member.id, [CONFIG_LABEL]: prompt.fingerprint, role: member.roleId,
    ...(member.id === team.orchestratorMemberId ? { [LABEL]: "orchestrator" } : {}) };
  return { config: { provider: `${provider}/${model}`, ...settings, systemPrompt: handoff ? `${prompt.systemPrompt}\n\n${handoff}` : prompt.systemPrompt },
    title: member.name ?? member.id, labels };
}

async function planStorageMigration(root: string, team: ResearchTeam, originId: string) {
  const copies = new Map<string, Buffer>();
  const records = new Set(team.recordFiles);
  const files = new Set([...team.commonPromptFiles, ...team.roles.flatMap(role => role.promptFiles), ...records]);
  for (const file of files) {
    const owner = teamStoragePathParts(file);
    if (owner?.teamId.toLowerCase() !== team.id.toLowerCase() || await projectFileInfo(root, file)) continue;
    let source: string | undefined;
    for (const store of [owner.root, ...TEAM_STORAGE_ROOTS.filter(root => root !== owner.root)]) {
      const candidate = rebaseTeamStoragePath(file, team.id, originId, store);
      if (await projectFileInfo(root, candidate)) { source = candidate; break; }
    }
    if (!source) {
      // Records are optional at Apply time. Storage bootstrap can seed PROJECT_STATE.md.
      if (records.has(file)) continue;
      throw new Error(`Required prompt is missing: ${file}`);
    }
    copies.set(file, await readFile(join(root, source)));
  }
  return copies;
}
/**
 * Whether a session runs `fingerprint`. Its runtime entry is authoritative once written: an in-place update
 * moves it past the create label, and an unconfirmed or rejected update keeps it behind.
 */
function inSync(entry: RuntimeMember | undefined | false | null, label: string | undefined, fingerprint: string | undefined) {
  if (!fingerprint) return false;
  return entry ? entry.fingerprint === fingerprint && !entry.pendingFingerprint : label === fingerprint;
}
function candidates(entries: Awaited<ReturnType<typeof allAgents>>, workspaceId: string, teamId: string, memberId: string) {
  return entries.map(entry => entry.agent).filter(agent => !agent.archivedAt && agent.workspaceId === workspaceId && agent.labels[TEAM_LABEL] === teamId && agent.labels[MEMBER_LABEL] === memberId);
}
export async function researchContext(target: Target, paseo: Api, lockedProject?: Project) {
  const project = lockedProject ?? await projectOf(paseo, target);
  const workspaces = await allWorkspaces(paseo);
  const workspace = "workspaceId" in target ? workspaces.find(entry => entry.id === target.workspaceId && entry.projectId === project.id && !entry.archivingAt) : undefined;
  if ("workspaceId" in target && !workspace) throw new Error("Workspace is not active in this project");
  const resolution = await projectTeamWorkspaces(project, paseo, workspaces);
  const { listing } = resolution;
  const own = workspace ? resolution.byWorkspaceId.get(workspace.id) : undefined;
  return { project, workspaces, workspace, listing, own, resolution };
}
const SpawnRolesDismissalSchema = z.object({ hintId: z.literal("spawn-roles"), roleIds: HintRoleIdsSchema });
type StoredHintDismissal = Exclude<HintId, "spawn-roles"> | z.infer<typeof SpawnRolesDismissalSchema>;

function spawnRoleIds(team: ResearchTeam) {
  return rolesWithSpawnGrant(team.roles).map(role => role.id).sort();
}

async function readHintDismissals(root: string, teamId: string) {
  const dismissals = new Map<HintId, StoredHintDismissal>();
  const source = await projectImportText(root, hintPreferencesFile(teamId));
  if (source === null) return dismissals;
  let entries: unknown;
  try { entries = JSON.parse(source); }
  catch (error) { if (error instanceof SyntaxError) return dismissals; throw error; }
  if (!Array.isArray(entries)) return dismissals;
  for (const entry of entries) {
    if (typeof entry === "string") {
      const id = HintIdSchema.safeParse(entry).data;
      // The old spawn-roles string has no record of which Roles were dismissed.
      if (id && id !== "spawn-roles") dismissals.set(id, id);
      continue;
    }
    const condition = SpawnRolesDismissalSchema.safeParse(entry).data;
    if (condition && !dismissals.has(condition.hintId)) dismissals.set(condition.hintId, condition);
  }
  return dismissals;
}
export async function dismissResearchHint(input: RpcInput<typeof researchDismissHintRpc>, { paseo }: PluginHandlerContext) {
  const { workspaceId, teamId, hintId, roleIds } = researchDismissHintRpc.input.parse(input);
  const project = await projectOf(paseo, { workspaceId });
  return withProjectWriteLock(project.root, async () => {
    const { own, listing } = await researchContext({ workspaceId }, paseo, project);
    if (!own || own.team.id !== teamId || teamFileErrors(listing, own.file).length) {
      throw new Error("The Workspace no longer has the requested swarm.");
    }
    const dismissal: StoredHintDismissal = hintId === "spawn-roles" ? { hintId, roleIds: roleIds! } : hintId;
    const dismissed = await readHintDismissals(project.root, teamId);
    if (canonical(dismissed.get(hintId)) !== canonical(dismissal)) {
      dismissed.set(hintId, dismissal);
      await ignoreRuntime(project.root);
      await writeProjectFile(project.root, hintPreferencesFile(teamId), JSON.stringify([...dismissed.values()]) + "\n");
    }
    return { hintId };
  });
}
export async function readResearch(target: RpcInput<typeof researchReadRpc>, { paseo }: PluginHandlerContext, kernel?: SwitchedSwarms): Promise<RpcOutput<typeof researchReadRpc>> {
  const { project, workspaces, workspace, listing, own, resolution } = await researchContext(target, paseo);
  const errors = [...listing.errors];
  let profiles: z.infer<typeof AgentProfileSchema>[] = [];
  try {
    const config = await paseo.config.get();
    for (const profile of config.config.agentProfiles ?? []) {
      const parsed = AgentProfileSchema.safeParse(profile);
      if (parsed.success) profiles.push(parsed.data);
    }
  } catch (error) { errors.push(`Could not read Agent Profiles: ${String(error)}`); }
  const team = own?.team ?? null;
  const bindings: Record<string, string> = {};
  const identities: Record<string, string> = {};
  const members: RpcOutput<typeof researchReadRpc>["members"] = [];
  let generatedMembers: ResearchTeam["members"] = [];
  let teamIdEditable = false;
  let dismissedHints: HintId[] | undefined;
  let concurrencyStatus: RpcOutput<typeof researchReadRpc>["concurrencyStatus"];
  let rateStatus: RpcOutput<typeof researchReadRpc>["spawnRateStatus"];
  let unreadableOutages: string | undefined;
  let continues: boolean | undefined;
  let kernelState: RpcOutput<typeof researchReadRpc>["kernel"];
  let switched: SwitchedSwarm | undefined;
  if (team && workspace && own) {
    try {
      const dismissed = await readHintDismissals(project.root, team.id);
      dismissedHints = [...dismissed.values()].flatMap(dismissal => {
        if (typeof dismissal === "string") return [dismissal];
        return canonical(dismissal.roleIds) === canonical(spawnRoleIds(team)) ? [dismissal.hintId] : [];
      });
    }
    catch (error) { errors.push(`Could not read hint preferences: ${String(error)}`); }
    const entries = await allAgents(paseo);
    try { teamIdEditable = !await hasAppliedTeam(project, team.id, workspaces, entries); }
    catch (error) { errors.push(`Could not verify whether the swarm has been applied: ${String(error)}`); }
    let effective = team;
    let generated: ReturnType<typeof effectiveGenerated> | undefined;
    try {
      const { active, history } = await generatedApprovalState(await realpath(project.root), project.id, team, workspace.id);
      generated = effectiveGenerated(team, active);
      rateStatus = spawnRateStatus(team.spawnPolicy?.rate, history, Date.now());
      effective = generated.team;
      generatedMembers = generated.members;
      const { swarm, unavailable } = await kernelSide(kernel, paseo, { projectId: project.id, workspaceId: workspace.id, teamId: team.id, definition: own.file });
      switched = swarm;
      if (swarm || unavailable) ({ status: concurrencyStatus, kernel: kernelState } = await kernelConcurrency(swarm));
      else concurrencyStatus = await teamConcurrencyStatus({ root: await realpath(project.root), projectId: project.id,
        workspaceId: workspace.id, teamId: team.id }, paseo, generated, entries.map(entry => entry.agent)).catch(() => ({ available: false, providers: [] }));
    } catch (error) { errors.push(String(error)); }
    const belongs = (agent: Awaited<ReturnType<typeof allAgents>>[number]["agent"]) => {
      const memberId = agent.labels[MEMBER_LABEL];
      if (!memberId) return false;
      const approval = generated?.launch.get(memberId);
      return (agent.labels[GENERATED_LABEL] === approval?.key && (!approval || approval.sessions.get(agent.id) === memberId)) ||
        (!!generated && !!promotedSession(generated, workspace.id, memberId, agent));
    };
    for (const { agent } of entries) if (agent.workspaceId === workspace.id && agent.labels[TEAM_LABEL] === team.id &&
      effective.members.some(member => member.id === agent.labels[MEMBER_LABEL]) && belongs(agent)) identities[agent.id] = agent.labels[MEMBER_LABEL]!;
    let runtime: Awaited<ReturnType<typeof readResearchRuntime>> = null;
    try {
      const saved = await readResearchRuntime(project.root, team.id);
      if (saved?.workspaceId === workspace.id) { runtime = saved; Object.assign(bindings, saved.bindings); }
    } catch (error) { errors.push(`Member directory: ${String(error)}`); }
    let prompts: Awaited<ReturnType<typeof compiled>> | undefined;
    try { prompts = await compiled(project.root, withActiveLaunches(effective, runtime), own.file, undefined, generated); } catch (error) { errors.push(String(error)); }
    // An open client pushes every update listed here, so a swarm under kernel control lists none.
    const listUpdates = !runtime?.members.some(entry => entry.pendingFingerprint) ||
      !await nativeFence(paseo, { projectId: project.id, workspaceId: workspace.id, teamId: team.id, definition: own.file });
    const fromFile = async () => outageViews({ root: await realpath(project.root), projectId: project.id, workspaceId: workspace.id, teamId: team.id },
      memberId => runtime?.members.find(entry => entry.id === memberId)?.agentId);
    const fenced = !!kernelState || !!await nativeFence(paseo, { projectId: project.id, workspaceId: workspace.id, teamId: team.id, definition: own.file });
    const outages = await (fenced ? kernelOutageViews(switched, fromFile) : fromFile()).catch(() => undefined);
    unreadableOutages = outages?.unreadable;
    continues = await automaticContinue({ root: await realpath(project.root), projectId: project.id, workspaceId: workspace.id, teamId: team.id });
    const moves = await movesOrNone({ root: await realpath(project.root), projectId: project.id, workspaceId: workspace.id, teamId: team.id });
    const aside = asideSessions(moves, runtime?.members);
    for (const member of effective.members) {
      const agents = candidates(entries, workspace.id, team.id, member.id).filter(agent => belongs(agent) && !aside.has(agent.id));
      const bound = runtime?.members.find(entry => entry.id === member.id)?.agentId;
      const agent = agents.find(candidate => candidate.id === bound) ??
        agents.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || a.id.localeCompare(b.id))[0];
      const staleSessionIds = agents.filter(candidate => candidate.id !== agent?.id).map(candidate => candidate.id);
      const orchestratorLabelMismatch = (agent?.labels[LABEL] === "orchestrator") !== (member.id === team.orchestratorMemberId);
      const fingerprint = prompts?.get(member.id)?.fingerprint;
      const promotion = agent && generated && promotedSession(generated, workspace.id, member.id, agent);
      const fingerprintMatches = promotion
        ? promotion.item.oldFingerprint === agent.labels[CONFIG_LABEL] && promotion.item.newFingerprint === fingerprint &&
          // A promoted session starts without a backup launch, and adding one later changes nothing that the session runs with.
          promotion.item.specConfigHash === generatedHash([{ ...member, backup: undefined }, effective.roles.find(role => role.id === member.roleId)])
        : inSync(agent && runtime?.members.find(entry => entry.id === member.id && entry.agentId === agent.id), agent?.labels[CONFIG_LABEL], fingerprint);
      const pending = !!agent && (orchestratorLabelMismatch || !fingerprint || !fingerprintMatches);
      const spawnParentMemberId = generated?.launch.get(member.id)?.parent?.memberId;
      const entry = agent && runtime?.members.find(candidate => candidate.id === member.id && candidate.agentId === agent.id);
      const liveUpdate = listUpdates && entry && entry.pendingFingerprint && entry.pendingSettings && Object.keys(entry.pendingSettings).length
        ? { memberId: member.id, agentId: entry.agentId, fingerprint: entry.pendingFingerprint, settings: entry.pendingSettings } : undefined;
      const outage = agent && outages?.views.get(member.id);
      const status = memberSessionStatus(agent);
      const backup = onBackup(member, runtime), away = moves?.away.find(item => item.memberId === member.id), moving = moves?.find(member.id)?.to;
      // Only where the condition would act. The other states have their own texts.
      const gap = agent && !fenced && !backup && !moving && member.backup?.when?.quota && conditionsApplied(member, runtime) ? quotaGap(agent.provider) : undefined;
      members.push({ id: member.id, agentId: agent?.id ?? null, pending,
        // A member that runs or asks something is shown as such. Its record stays until the turn ends.
        status: outage?.state === "unavailable" && status !== "running" && status !== "question" ? "unavailable" : status,
        ...(outage ? { outage } : {}),
        ...(backup ? { onBackup: { since: backup.since, ...(away && { reason: away.reason,
          ...(away.readyAt !== undefined && { retryAfterMs: Math.max(0, away.readyAt - Date.now()) }) }) } } : {}),
        ...(moving ? { moving } : {}),
        ...(member.backup?.when && !conditionsApplied(member, runtime) ? { conditionsNotApplied: true as const } : {}),
        ...(gap ? { quotaGap: gap } : {}),
        sessionSettings: agent ? sessionSettingsOf(agent) : null, settingsChanged: !!agent && sessionSettingsDiffer(activeLaunch(member, runtime), agent),
        error: null, ...(staleSessionIds.length ? { staleSessionIds } : {}),
        ...(liveUpdate ? { liveUpdate } : {}),
        ...(spawnParentMemberId ? { spawnParentMemberId } : {}) });
    }
  }
  return { project, titleConflicts: resolution.titleConflicts, bindingWarnings: resolution.bindingWarnings, workspace: workspace ? workspaceLabel(workspace) : null, file: own?.file ?? null, team, generatedMembers, teamIdEditable, profiles, bindings, identities, members, errors,
    ...(unreadableOutages ? { unreadableOutages } : {}),
    ...(continues !== undefined && { automaticContinue: continues }),
    ...(dismissedHints?.length ? { dismissedHints } : {}),
    ...(rateStatus ? { spawnRateStatus: rateStatus } : {}),
    ...(concurrencyStatus ? { concurrencyStatus } : {}), ...(kernelState ? { kernel: kernelState } : {}) };
}
/** Apply using a context read under the caller's Project write lock. */
export type AppliedPlacement = { member_id: string; agent_ref: string; provider: string; live: boolean };
export async function applyResearchUnlocked(context: Awaited<ReturnType<typeof researchContext>>, team: ResearchTeam, bindings: Record<string, string>, paseo: Api, options: { resetId?: string; storageOriginId?: string;
  /** The user has confirmed this definition, with "all" also its conditions for a switch to a backup. Reset, a restore and a spawn only use it. */
  consent?: "definition" | "all"; approval?: GeneratedIntent; seedModelGuide?: boolean; archiveStaleSessions?: boolean;
  observePlacement?: (members: AppliedPlacement[]) => void; observeDefinition?: (digest: string, previousDigest?: string) => void;
  /** Prompt text to compile with in place of the files on disk, keyed by definition path. */
  promptOverrides?: ReadonlyMap<string, Buffer>;
  /** Runs after every refusal check and before Apply writes or changes anything. */
  beforeWrite?: () => Promise<void> } = {}) {
  const { project, workspaces, workspace, listing, own, resolution } = context;
  const { resetId, storageOriginId, approval } = options;
  const key = (value: string) => value.trim().toLowerCase();
  const sameWorkspace = workspace ? own : listing.teams.find(entry => key(entry.team.id) === key(team.id) &&
    [entry.team.workspace, resolution.byTeamFile.get(entry.file) && workspaceLabel(resolution.byTeamFile.get(entry.file)!)].some(title => title && key(title) === key(team.workspace))) ??
    listing.teams.find(entry => resolution.matchByFile.get(entry.file) !== "binding" && key(entry.team.workspace) === key(team.workspace));
  const matchingWorkspaces = workspaces.filter(entry => entry.projectId === project.id && !entry.archivingAt &&
    !resolution.byWorkspaceId.has(entry.id) && key(workspaceLabel(entry)) === key(team.workspace));
  if (!workspace && !sameWorkspace && matchingWorkspaces.length > 1) throw new Error("Multiple Workspaces have this title. Open the intended Workspace and Apply there.");
  const activeWorkspace = workspace ?? (sameWorkspace && resolution.byTeamFile.get(sameWorkspace.file)) ?? matchingWorkspaces[0];
  // A Project-level Apply finds its Workspace by title, which may belong to another, protected swarm.
  await assertNativeOwned(paseo, { projectId: project.id, workspaceId: activeWorkspace?.id, teamId: team.id, definition: sameWorkspace?.file });
  if (activeWorkspace) {
    const currentTitle = workspaceLabel(activeWorkspace);
    if (key(team.workspace) !== key(currentTitle) && (!sameWorkspace || key(team.workspace) !== key(sameWorkspace.team.workspace))) {
      throw new Error(`Swarm workspace must match the current Workspace (${currentTitle}). Reload the configuration or rename the Workspace in Paseo first.`);
    }
    team = { ...team, workspace: currentTitle };
  }
  const inPackage = !!(sameWorkspace && swarmPackageDirectory(sameWorkspace.file));
  team = (inPackage ? PackageResearchTeamSchema : ResearchTeamSchema).parse(team);
  if (listing.teams.some(entry => entry.file !== sameWorkspace?.file && key(entry.team.id) === key(team.id))) throw new Error(`Swarm ID ${team.id} already belongs to another Workspace. Choose a different Team ID or open its bound Workspace.`);
  const errors = sameWorkspace ? teamFileErrors(listing, sameWorkspace.file) : listing.errors;
  if (errors.length) throw new Error(errors.join("\n"));
  let originId = sameWorkspace ? undefined : storageOriginId;
  let entries: Awaited<ReturnType<typeof allAgents>> | undefined;
  if (sameWorkspace && sameWorkspace.team.id !== team.id) {
    if (sameWorkspace.team.id.toLowerCase() === team.id.toLowerCase()) throw new Error(`Swarm ID ${team.id} differs only by case from the saved ID ${sameWorkspace.team.id}. Use the saved spelling.`);
    entries = await allAgents(paseo);
    if (await hasAppliedTeam(project, sameWorkspace.team.id, workspaces, entries)) throw new Error(`Cannot rename Swarm ID ${sameWorkspace.team.id} after the swarm has been applied.`);
    originId = sameWorkspace.team.id;
  }
  const root = await realpath(project.root);
  await assertNoPendingMigration(root, project.id, team.id);
  const spec = team;
  const approved = activeWorkspace ? await activeGenerated(root, project.id, team, activeWorkspace.id) : [];
  const spawnIntents = new Map(approved.filter(entry => entry.intent.parent).map(entry => [entry.key, entry.intent]));
  const restoring = approval && approved.some(entry => entry.key === generatedKey(approval));
  const generated = effectiveGenerated(team, approval && !restoring
    ? [...approved, { key: generatedKey(approval), intent: approval, status: "applying", removed: [], sessions: new Map() }] : approved);
  team = generated.team;
  const snapshot = await launchCatalog(paseo.providers, root, team.members.flatMap(member => [member.launchSnapshot.provider, ...member.backup ? [member.backup.launch.provider] : []]));
  const problems = validateResearch(team, providerCatalogEntries(snapshot));
  if (problems.length) throw new Error(problems.join("\n"));
  // The backup launch is checked with the same code as the primary one.
  const featureErrors = await Promise.all(team.members.flatMap(member => [[member.id, member.launchSnapshot] as const,
    ...member.backup ? [[`${member.id} (backup)`, member.backup.launch] as const] : []]).map(async ([name, launch]) => {
    const { provider, model, modeId, thinkingOptionId, featureValues } = launch;
    if (!featureValues || !Object.keys(featureValues).length) return null;
    const result = await paseo.providers.listFeatures({ provider: `${provider}/${model}`, modeId, thinkingOptionId, featureValues, cwd: project.root });
    return result.error ? `${name}: ${result.error}` : null;
  }));
  const invalidFeatures = featureErrors.filter(Boolean);
  if (invalidFeatures.length) throw new Error(invalidFeatures.join("\n"));
  entries ??= await allAgents(paseo);
  const file = sameWorkspace?.file ?? teamFileFor(team, [], listing.names);
  const copies = !inPackage && originId && originId.toLowerCase() !== team.id.toLowerCase()
    ? await planStorageMigration(root, team, originId)
    : undefined;
  const sources = options.promptOverrides?.size ? new Map([...copies ?? [], ...options.promptOverrides]) : copies;
  let leadWorkspace: (typeof workspaces)[number] | undefined = activeWorkspace;
  const runtime = await existingRuntimeFile(root, team.id) ?? runtimeFile(team.id);
  let previous: Awaited<ReturnType<typeof readResearchRuntimeFile>> = null;
  try {
    const saved = await readResearchRuntimeFile(root, runtime);
    if (saved?.workspaceId === leadWorkspace?.id) previous = saved;
  } catch (error) { if (!(error instanceof SyntaxError) && !(error instanceof z.ZodError)) throw error; }
  // The next look finishes or ends such a move within seconds. Until then nobody can say which launch is the active one.
  const unfinished = workspace && (await movesOrNone({ root, projectId: project.id, workspaceId: workspace.id, teamId: team.id }))?.open.find(move => !move.moved);
  if (unfinished) throw new Error(`The move of ${unfinished.memberId} to its ${unfinished.to} launch has not finished. Try again in a few seconds.`);
  // From here on every launch is the active one, so an Apply leaves a member on its backup. `spec` is what gets saved.
  team = withActiveLaunches(team, previous);
  let prompts = await compiled(root, team, file, sources, generated);
  const backupState = (member: ResearchTeam["members"][number]) => {
    const state = onBackup(member, previous);
    const before = previous?.members.find(entry => entry.id === member.id);
    const applied = options.consent === "all" ? member.backup : before?.appliedBackup;
    // Of the saved launch, also while the member works on its backup.
    const fingerprint = !options.consent ? before?.appliedFingerprint
      : member.backup && prompts.get(member.id)?.fingerprintFor(spec.members.find(({ id }) => id === member.id)!.launchSnapshot);
    return { ...(state && { onBackup: state }), ...(applied && { appliedBackup: applied }), ...(fingerprint && { appliedFingerprint: fingerprint }) };
  };
  const staleSessions = new Set<string>();
  if (leadWorkspace) {
    const candidateWorkspaceId = leadWorkspace.id;
    for (const member of team.members) {
      const current = candidates(entries, leadWorkspace.id, team.id, member.id);
      const expected = generated.launch.get(member.id);
      if (current.length > 1) {
        const bound = previous?.members.filter(entry => entry.id === member.id) ?? [];
        if (!options.archiveStaleSessions || expected || bound.length !== 1 ||
            current.filter(agent => agent.id === bound[0].agentId).length !== 1) {
          throw new ApplySessionConflictError("Multiple", member.id);
        }
        for (const agent of current) if (agent.id !== bound[0].agentId) staleSessions.add(agent.id);
      }
      if (current.some(agent => !promotedSession(generated, candidateWorkspaceId, member.id, agent) &&
        (agent.labels[GENERATED_LABEL] !== expected?.key || (expected && expected.sessions.get(agent.id) !== member.id)))) {
        throw new ApplySessionConflictError("Conflicting", member.id);
      }
    }
    if (approval && !candidates(entries, leadWorkspace.id, team.id, team.orchestratorMemberId).length) throw new Error("Apply the saved configuration before approving generated members.");
  }
  if (!leadWorkspace) {
    const created = await paseo.workspaces.create({ title: team.workspace, source: { kind: "directory", path: project.root, projectId: project.id } });
    leadWorkspace = (await paseo.workspaces.ref(created.id).refresh()) ?? undefined;
    if (!leadWorkspace) throw new Error("Created workspace is not available");
  }
  // Project-root prompt paths are unambiguous only in this shared checkout.
  const workspacePath = leadWorkspace.workspaceDirectory;
  if (workspacePath && await realpath(workspacePath) !== root) throw new Error("Research swarms require a workspace in the Project checkout");
  const workspaceId = leadWorkspace.id;
  // Validate every member before archiving. On failure, leave the definition and runtime binding intact.
  const needsHandoff = (member: ResearchTeam["members"][number], agent: ReturnType<typeof candidates>[number]) =>
    agent.provider !== member.launchSnapshot.provider || (agent.labels[LABEL] === "orchestrator") !== (member.id === team.orchestratorMemberId);
  if (!approval) for (const member of team.members) {
    if (member.id === resetId || generated.launch.has(member.id)) continue;
    const agent = candidates(entries, workspaceId, team.id, member.id).find(candidate => !staleSessions.has(candidate.id));
    if (agent && needsHandoff(member, agent) && agent.status === "running") {
      throw new Error(`${member.id} is running a turn. Wait for it to finish or stop it, then Apply again to move it to its new session.`);
    }
  }
  await options.beforeWrite?.();
  for (const agentId of staleSessions) {
    const { archivedAt } = await paseo.agents.ref(agentId).archive();
    if (!archivedAt) throw new Error(`Could not archive stale session ${agentId}.`);
    entries = entries.map(entry => entry.agent.id === agentId ? { ...entry, agent: { ...entry.agent, archivedAt } } : entry);
  }
  let destinationAppeared = false;
  // Keep completed create-only copies if a later Apply step fails. A retry reuses them.
  for (const [path, contents] of copies ?? []) {
    if (!await writeProjectFile(root, path, contents, false)) destinationAppeared = true;
  }
  if (destinationAppeared) prompts = await compiled(root, team, file, options.promptOverrides, generated);
  const env = await ensureTeamStorage(project.root, team.id);
  const boundEntry = (member: ResearchTeam["members"][number], agent: { id: string; labels: Record<string, string> }): RuntimeMember => {
    // Its backup state comes from the definition being applied: a saved record outlives a backup that this Apply removes.
    const { onBackup: _saved, appliedBackup: _applied, appliedFingerprint: _fingerprint, ...entry } = previous?.members.find(entry => entry.id === member.id && entry.agentId === agent.id) ??
      { id: member.id, agentId: agent.id, fingerprint: agent.labels[CONFIG_LABEL] ?? "" } as RuntimeMember;
    return { ...entry, ...backupState(member) };
  };
  const savedLaunch = new Map(sameWorkspace?.team.members.map(member => [member.id, activeLaunch(member, previous)]) ?? []);
  const liveUpdates: { memberId: string; agentId: string; fingerprint: string; settings: LiveSettings }[] = [];
  const handoffs: { memberId: string; agentId: string; path: string }[] = [];
  const optionFailures: { memberId: string; error: string }[] = [];
  const reloads: string[] = [], reloadFailures: string[] = [];
  const directory = { workspaceId, bindings: Object.fromEntries(team.members.filter(member => bindings[member.id] ?? previous?.bindings[member.id]).map(member => [member.id, bindings[member.id] ?? previous!.bindings[member.id]!])), members: team.members.flatMap((member): RuntimeMember[] => { const agent = candidates(entries, workspaceId, team.id, member.id)[0]; return agent ? [boundEntry(member, agent)] : []; }),
    ...(previous?.steward ? { steward: previous.steward } : {}) };
  if (!inPackage && [...team.commonPromptFiles, ...team.roles.flatMap(role => role.promptFiles)].some(path => path.startsWith(`${PROMPT_STORE}/`))) {
    const ignore = await promptIgnoreWrite(project.root);
    if (ignore) await atomic(join(project.root, ignore.file), ignore.text);
  }
  if (!inPackage && team.recordFiles?.some(path => path.startsWith(`${RECORD_STORE}/`))) {
    const ignore = await recordIgnoreWrite(project.root);
    if (ignore) await atomic(join(project.root, ignore.file), ignore.text);
  }
  await ignoreRuntime(project.root);
  if (!approval) {
    const source = sameWorkspace ? await readFile(join(project.root, file), "utf8") : undefined;
    const workspaceOnly = source !== undefined && sameWorkspace && spec.workspace !== sameWorkspace.team.workspace &&
      canonical({ ...spec, workspace: sameWorkspace.team.workspace }) === canonical(sameWorkspace.team);
    let text: string;
    if (workspaceOnly) {
      const raw = parseTeamConfig(file, source);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("The swarm definition changed while applying. Reload and try again.");
      text = serializeCommentedConfig(file, { ...raw, workspace: spec.workspace }, source, undefined, true);
    } else text = serializeTeamConfig(file, spec, source);
    await atomic(join(project.root, file), text);
    options.observeDefinition?.(digest(text), source === undefined ? undefined : digest(source));
  }
  const guideWarning = options.seedModelGuide ? await seedProjectModelGuide(root) : undefined;
  await atomic(join(root, runtime), JSON.stringify(directory, null, 2) + "\n");
  if (!approval) for (const { agent } of entries) if (!agent.archivedAt && agent.workspaceId === workspaceId && agent.labels[TEAM_LABEL] === team.id && !team.members.some(member => member.id === agent.labels[MEMBER_LABEL])) await paseo.agents.ref(agent.id).archive();
  // Save routing after each successful create so partial failure is recoverable.
  for (const member of team.members) {
    if (approval && !approval.members.some(entry => entry.id === member.id)) continue;
    const prompt = prompts.get(member.id)!;
    directory.members = directory.members.filter(entry => entry.id !== member.id);
    let agent: ReturnType<typeof candidates>[number] | undefined = candidates(entries, workspaceId, team.id, member.id)[0];
    const extra = generated.launch.get(member.id);
    const profile = extra?.member.profile;
    if ((!approval || restoring) && (!agent || member.id === resetId) && profile && profile.provider !== "claude") {
      if (await generatedHarnessVersion(paseo, profile.provider) !== profile.version) {
        throw new Error(`The provider version changed for generated member ${member.id}. Remove the member and approve a replacement.`);
      }
    }
    if (member.id === resetId && agent) { await paseo.agents.ref(agent.id).archive(); agent = undefined; }
    let handoff: string | undefined;
    let synced: RuntimeMember | undefined;
    if (agent && !approval && !extra && !promotedSession(generated, workspaceId, member.id, agent)) {
      const bound = boundEntry(member, agent);
      if (inSync(previous?.members.find(entry => entry.id === member.id && entry.agentId === agent!.id), agent.labels[CONFIG_LABEL], prompt.fingerprint)) synced = bound;
      else if (needsHandoff(member, agent)) {
        const path = await writeHandoff(project.root, team.id, member.id, await handoffTranscript(paseo, agent.id, agent.provider));
        handoff = handoffPrompt(path, agent.provider);
        if (!(await paseo.agents.ref(agent.id).archive()).archivedAt) throw new Error(`Could not archive the previous session of ${member.id}.`);
        handoffs.push({ memberId: member.id, agentId: agent.id, path });
        agent = undefined;
      } else {
        // Same provider: keep the conversation. The prompt is re-appended on reopen; options are applied here and
        // model, mode and thinking go through the client composer. Compare with what the session runs, never with
        // the definition on disk: Load, hand edits and Git import may already hold the new launch.
        const baseline = savedLaunch.get(member.id);
        const applied = bound.appliedLaunch;
        const promptChanged = bound.appliedPrompt !== undefined ? bound.appliedPrompt !== prompt.systemPrompt
          : ![applied, baseline, member.launchSnapshot].some(launch => launch && prompt.fingerprintFor(launch) === bound.fingerprint);
        const settings = liveSettingsChange(sessionBaseline(applied, member.launchSnapshot, agent), member.launchSnapshot);
        // A host that does not report options gives no evidence of a difference beyond the recorded launch.
        const actualOptions = agent.options ?? applied?.featureValues ?? {};
        const targetOptions = member.launchSnapshot.featureValues ?? {};
        // Snapshot options include config.json defaults and the agent's own picks: only keys this swarm set are removed.
        const patch = optionsPatch(actualOptions, targetOptions, Object.keys(applied?.featureValues ?? {}));
        let optionsApplied = true;
        if (patch) {
          try { await paseo.agents.ref(agent.id).setOptions(patch); }
          catch (error) { optionsApplied = false; optionFailures.push({ memberId: member.id, error: error instanceof Error ? error.message : String(error) }); }
        }
        const running = agent.status === "running";
        const base = applied ?? { ...member.launchSnapshot, ...sessionBaseline(undefined, member.launchSnapshot, agent) };
        const appliedLaunch = { ...base, featureValues: optionsApplied ? member.launchSnapshot.featureValues : applied?.featureValues };
        if (!appliedLaunch.featureValues || !Object.keys(appliedLaunch.featureValues).length) delete appliedLaunch.featureValues;
        const current = !settings && optionsApplied;
        synced = { id: member.id, agentId: agent.id, fingerprint: current ? prompt.fingerprint : bound.fingerprint,
          ...(promptChanged || bound.appliedPrompt !== undefined ? { appliedPrompt: promptChanged ? prompt.systemPrompt : bound.appliedPrompt } : {}),
          ...(settings ? { pendingFingerprint: prompt.fingerprint, pendingSettings: settings } : {}),
          ...(promptChanged && running ? { reloadPending: true } : bound.reloadPending ? { reloadPending: true } : {}),
          appliedLaunch: current ? member.launchSnapshot : appliedLaunch };
        if (settings) liveUpdates.push({ memberId: member.id, agentId: agent.id, fingerprint: prompt.fingerprint, settings });
        if (promptChanged && !running) reloads.push(agent.id);
      }
    }
    if (!agent) {
      const session = memberSession(team, member, prompt, handoff);
      const agentId = extra ? await reserveGeneratedSession(root, project.id, team.id, extra.key, member.id) : undefined;
      const handle = await paseo.workspaces.ref(workspaceId).agents.create({
        ...session,
        config: { ...session.config, ...(extra ? { options: extra.member.options, mcpServers: {} } : {}) },
        env: extra ? { ...env, ...extra.member.env } : env,
        ...(agentId ? { agentId } : {}),
        idempotencyKey: agentId ?? (resetId === member.id || handoff ? randomUUID() : `${project.id}:${workspaceId}:${team.id}:${member.id}:${prompt.fingerprint}:${entries.filter(entry => entry.agent.labels[TEAM_LABEL] === team.id && entry.agent.labels[MEMBER_LABEL] === member.id && entry.agent.archivedAt).map(entry => entry.agent.id).sort().join(",")}`),
        labels: { ...session.labels, ...(extra ? { [GENERATED_LABEL]: extra.key } : {}) },
      }).catch(error => {
        if (profile && profile.provider !== "claude") {
          throw new GeneratedStartupError(member.id, generatedHarnessName(profile.provider), error);
        }
        throw error;
      });
      if (agentId && handle.id !== agentId) throw new Error("The host did not honor the generated session reservation.");
      directory.members.push({ id: member.id, agentId: handle.id, fingerprint: prompt.fingerprint, appliedLaunch: member.launchSnapshot, ...backupState(member) });
    } else directory.members.push({ ...synced ?? boundEntry(member, agent), ...backupState(member) });
    await atomic(join(root, runtime), JSON.stringify(directory, null, 2) + "\n");
    if (agent && reloads.at(-1) === agent.id) {
      // The open hook reads the runtime written above and appends the updated prompt.
      try { await paseo.agents.ref(agent.id).reload(); } catch { reloadFailures.push(member.id); }
    }
    const spawnIntent = !approval && extra && spawnIntents.get(extra.key);
    if (spawnIntent) {
      const { agentId } = directory.members.at(-1)!;
      await recordSpawnPlacement(root, extra.key, spawnIntent, member.id, agent ?? { id: agentId });
    }
  }
  const coordinator = directory.members.find(member => member.id === team.orchestratorMemberId)!;
  // A member that is out can have got its conditions, or a session that matches the definition, only now.
  const scope = { root: await realpath(root), projectId: project.id, workspaceId, teamId: team.id };
  wakeSwitches(scope, paseo);
  void checkQuotaReadings(scope, paseo, team);
  if (options.observePlacement) options.observePlacement(directory.members.map(member => ({ member_id: member.id,
    agent_ref: member.agentId, provider: team.members.find(candidate => candidate.id === member.id)!.launchSnapshot.provider, live: true })));
  return { workspaceId, workspace: workspaceLabel(leadWorkspace), orchestratorAgentId: coordinator.agentId, file: join(project.root, file),
    emptyPromptRoles: team.roles.filter(role => !role.promptFiles.length).map(role => role.name),
    ...(guideWarning ? { warnings: [guideWarning] } : {}), ...(staleSessions.size ? { staleSessionsArchived: [...staleSessions] } : {}),
    ...(liveUpdates.length ? { liveUpdates } : {}), ...(optionFailures.length ? { optionFailures } : {}), ...(handoffs.length ? { handoffs } : {}),
    ...(reloadFailures.length ? { reloadFailures } : {}) };
}
type ApplyApproval = { sourceDigest: string; policyDigest: string; file: string; projectId: string;
  observePlacement?: (members: AppliedPlacement[]) => void; observeDefinition?: (digest: string) => void };
export async function applyResearch({ team: input, bindings, storageOriginId, promptWrites, stewardAgentId, ...requested }: RpcInput<typeof researchApplyRpc>, { paseo }: PluginHandlerContext,
  approval?: ApplyApproval): Promise<RpcOutput<typeof researchApplyRpc>> {
  const team = PackageResearchTeamSchema.parse(input);
  const origin = ResearchIdSchema.optional().parse(storageOriginId);
  const project = await projectOf(paseo, requested);
  return withProjectWriteLock(project.root, async () => {
    // Renaming the Steward's Workspace and writing draft prompts come before the shared Apply check. A Project-level
    // Apply selects by title, so also check each Workspace and unbound definition that its title could select.
    let context = await researchContext(requested, paseo, project);
    await assertNativeOwned(paseo, { projectId: project.id, workspaceId: context.workspace?.id, teamId: team.id, definition: context.own?.file });
    if (!context.workspace) {
      const key = (value: string) => value.trim().toLowerCase();
      for (const entry of context.workspaces) if (entry.projectId === project.id && !entry.archivingAt && key(workspaceLabel(entry)) === key(team.workspace)) {
        await assertNativeOwned(paseo, { projectId: project.id, workspaceId: entry.id });
      }
      for (const entry of context.listing.teams) {
        if (context.resolution.matchByFile.get(entry.file) !== "binding" && key(entry.team.workspace) === key(team.workspace)) {
          await assertNativeOwned(paseo, { projectId: project.id, teamId: entry.team.id, definition: entry.file });
        }
      }
    }
    // A project-level Steward drafted in its own temporary Workspace; that Workspace becomes the swarm's.
    const target: Target = !approval && stewardAgentId && "projectId" in requested
      ? await adoptStewardWorkspace(paseo, project, requested, stewardAgentId, team.workspace) ?? requested : requested;
    if (target !== requested) context = await researchContext(target, paseo, project);
    const existing = context.own?.team;
    if (approval) {
      const source = existing && context.own?.file === approval.file && context.project.id === approval.projectId &&
        await projectImportText(project.root, context.own.file);
      if (typeof source !== "string" || digest(source) !== approval.sourceDigest) {
        throw new Error("The saved Swarm changed after the host approved Apply.");
      }
    }
    // Existing policy is managed independently. A stale editor draft cannot undo Stop All.
    const spec = existing ? { ...team, spawnPolicy: existing.spawnPolicy, concurrency: existing.concurrency } : team;
    if (approval && (!context.workspace || (await livePolicyProjection(spec, project, context.workspace.id, paseo)).policyDigest !== approval.policyDigest)) {
      throw new Error("The effective Policy changed after approval.");
    }
    if (promptWrites?.length) {
      if (existing || (!context.workspace && teamForWorkspaceTitle(context.resolution, team.workspace))) throw new Error("Prompt text can be applied only when creating a new swarm.");
      const validated = ResearchTeamSchema.parse(team);
      const file = teamFileFor(validated, [], context.listing.names);
      await writeDraftPrompts(project.root, validated, promptWrites, [file, runtimeFile(team.id), ...context.listing.teams.map(entry => entry.file)]);
    }
    const result = await applyResearchUnlocked(context, spec, bindings, paseo, { storageOriginId: origin,
      // The operator confirms the saved file for the kernel. That dialog shows no conditions, so it does not put them into force.
      consent: approval ? "definition" : "all", seedModelGuide: true,
      archiveStaleSessions: true, observePlacement: approval?.observePlacement, observeDefinition: approval?.observeDefinition });
    if (!approval && context.workspace) {
      const scope = { projectId: project.id, workspaceId: context.workspace.id, teamId: spec.id };
      shadowRuntime(paseo)?.observer.gap(scope, "apply_without_approval");
      observedDefinitionChange(paseo, scope, "other");
    }
    if (!approval && stewardAgentId && !existing) {
      const bound = await bindStewardAfterCreate(paseo, project.root, spec.id, result.workspaceId, stewardAgentId, requested).catch(() => false);
      if (!bound) result.warnings = [...result.warnings ?? [], "steward-not-adopted"];
    }
    try {
      await clearStoredCreateDraft(project.root, requested);
      if (target !== requested) await clearStoredCreateDraft(project.root, target);
      await clearStoredCreateDraft(project.root, { workspaceId: result.workspaceId });
    } catch {
      // Apply has committed; report cleanup separately rather than misreporting a failed Apply.
      result.warnings = [...result.warnings ?? [], "create-draft-cleanup-failed"];
    }
    return result;
  });
}

function transferPath(root: string, path: string) {
  const file = path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(root, path);
  if (!isTeamConfigFile(file)) throw new Error("Choose a .json, .yaml or .yml configuration file");
  return file;
}

async function resolveExportParent(directory: string): Promise<string> {
  try { return await realpath(directory); }
  catch (error) {
    const parent = dirname(directory);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === directory) throw error;
    return join(await resolveExportParent(parent), basename(directory));
  }
}

/** Shared by file and Git imports; source bindings survive only unchanged launch snapshots. */
export async function researchDefinitionWrites(root: string, projectId: string, workspaceId: string | undefined, file: string, before: ResearchTeam | null, team: ResearchTeam, source?: string) {
  await assertNoPendingMigration(root, projectId, team.id);
  if (workspaceId) effectiveGenerated(team, await activeGenerated(await realpath(root), projectId, team, workspaceId));
  const writes = [{ file, text: serializeTeamConfig(file, team, source) }];
  const runtime = await existingRuntimeFile(root, team.id);
  const saved = runtime ? await readResearchRuntimeFile(root, runtime) : null;
  if (runtime && workspaceId && saved?.workspaceId === workspaceId) {
    const bindings = Object.fromEntries(Object.entries(saved.bindings).filter(([id]) => {
      const old = before?.members.find(member => member.id === id), next = team.members.find(member => member.id === id);
      return old && next && canonical(old.launchSnapshot) === canonical(next.launchSnapshot);
    }));
    if (canonical(bindings) !== canonical(saved.bindings)) writes.unshift({ file: runtime, text: JSON.stringify({ ...saved, bindings }, null, 2) + "\n" });
  }
  return writes;
}

/** Replace configuration in a Workspace or validate a host file into a Project draft. */
export async function loadResearch({ path, ...target }: RpcInput<typeof researchLoadRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchLoadRpc>> {
  const project = await projectOf(paseo, target);
  return withProjectWriteLock(project.root, async () => {
    const sourceFile = transferPath(project.root, path);
    const source = await readFile(sourceFile, "utf8");
    const value = parseTeamConfig(sourceFile, source);
    if ("projectId" in target) return { file: sourceFile, team: ResearchTeamSchema.parse(value) };
    const { workspace, listing, own } = await researchContext(target, paseo, project);
    if (listing.errors.length) throw new Error(listing.errors.join("\n"));
    const directory = own && swarmPackageDirectory(own.file);
    const schema = directory ? PackageResearchTeamSchema : ResearchTeamSchema;
    const incoming = schema.parse(value);
    const team = schema.parse({ ...incoming, id: own?.team.id ?? incoming.id, workspace: workspaceLabel(workspace!) });
    if (listing.teams.some(entry => entry.file !== own?.file && entry.team.id.toLowerCase() === team.id.toLowerCase())) throw new Error(`Swarm ID ${team.id} already belongs to another Workspace`);
    if (!own && listing.teams.some(entry => entry.team.workspace.trim().toLowerCase() === team.workspace.trim().toLowerCase())) {
      throw new Error("Another swarm definition still uses this Workspace title. Apply its renamed Workspace first, then Load again; no files were changed.");
    }
    const file = own?.file ?? teamFileFor(team, [], listing.names);
    await assertNativeOwned(paseo, { projectId: project.id, workspaceId: target.workspaceId, teamId: team.id, definition: file });
    if (directory) {
      const paths = [...team.commonPromptFiles, ...team.roles.flatMap(role => role.promptFiles), ...team.recordFiles ?? []];
      await Promise.all(paths.map(path => projectFileInfo(project.root, `${directory}/${ProjectPathSchema.parse(path)}`)));
    }
    const comments = directory ? await readFile(join(project.root, file), "utf8") : /\.ya?ml$/i.test(sourceFile) ? source : undefined;
    for (const write of await researchDefinitionWrites(project.root, project.id, target.workspaceId, file, own?.team ?? null, team, comments)) await atomic(join(project.root, write.file), write.text);
    observedDefinitionChange(paseo, { projectId: project.id, workspaceId: target.workspaceId, teamId: team.id }, "load");
    return { file: join(project.root, file), team };
  });
}

/** Export only the saved definition, never host-local routing or an editor draft. */
export async function exportResearch({ workspaceId, path, overwrite }: RpcInput<typeof researchExportRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchExportRpc>> {
  const project = await projectOf(paseo, { workspaceId });
  return withProjectWriteLock(project.root, async () => {
    const { listing, own } = await researchContext({ workspaceId }, paseo, project);
    if (listing.errors.length) throw new Error(listing.errors.join("\n"));
    if (!own) throw new Error("Save the Workspace swarm configuration before exporting");
    if (swarmPackageDirectory(own.file)) throw new Error("Export is not supported for Swarm packages. Copy the package directory manually.");
    const file = transferPath(project.root, path);
    const parent = await resolveExportParent(dirname(file));
    const locations = [relative(project.root, file), relative(await realpath(project.root), join(parent, basename(file)))];
    if (locations.some(location => {
      const rel = location.replace(/\\/g, "/").toLowerCase();
      return isManagedDefinition(rel) || RUNTIME_ROOTS.some(root => rel.startsWith(`${root}/`));
    })) throw new Error("Choose an export destination outside this Project's active swarm configuration and runtime locations");
    const source = await readFile(join(project.root, own.file), "utf8");
    const team = ResearchTeamSchema.parse(parseTeamConfig(own.file, source));
    const sameFormat = /\.json$/i.test(file) === /\.json$/i.test(own.file);
    const text = sameFormat ? source : serializeTeamConfig(file, team);
    await atomic(file, text, overwrite);
    return { file };
  });
}
export async function resetResearchMember({ workspaceId, memberId }: RpcInput<typeof researchResetRpc>, { paseo }: PluginHandlerContext,
  primary?: import("./primary/runtime").PrimaryRuntime): Promise<RpcOutput<typeof researchResetRpc>> {
  const managed = await primary?.beforeReset(workspaceId, paseo, memberId);
  if (managed) return managed;
  const project = await projectOf(paseo, { workspaceId });
  return withProjectWriteLock(project.root, async () => {
    const context = await researchContext({ workspaceId }, paseo, project);
    const { own } = context;
    if (!own) throw new Error("Unknown swarm member");
    const generated = await activeGenerated(await realpath(project.root), project.id, own.team, workspaceId);
    const scope = { projectId: project.id, workspaceId, teamId: own.team.id };
    const observe = observeNative(paseo, scope, "reset");
    let runtimeProvider: string | undefined;
    if (!effectiveGenerated(own.team, generated).team.members.some(member => member.id === memberId)) {
      observe?.("submit", "deny", { member_id: memberId, result: "refused" });
      throw new Error("Unknown swarm member");
    }
    return observedEffect(observe, { member_id: memberId, result: "unchanged" }, async () => {
      await applyResearchUnlocked(context, own.team, {}, paseo, { resetId: memberId });
      const directory = await readResearchRuntime(project.root, own.team.id);
      const bound = directory!.members.find(member => member.id === memberId)!;
      runtimeProvider = bound.appliedLaunch?.provider;
      return { agentId: bound.agentId };
    }, value => {
      const shadow = shadowRuntime(paseo), placement = shadow?.control.enrolled(scope);
      const provider = runtimeProvider ?? effectiveGenerated(own.team, generated).team.members.find(member => member.id === memberId)?.launchSnapshot.provider;
      if (placement && provider) shadow?.observer.fact(scope, "session_bound", { member_id: memberId, agent_ref: value.agentId,
        provider, generation: placement.placementRevision });
      return { member_id: memberId, result: "changed", new_agent_ref: value.agentId };
    });
  });
}

/**
 * The client changed a session's model, mode or thinking through its composer. Record it once the agent
 * snapshot shows the target; options the provider rejected during Apply keep the member pending.
 */
export async function confirmLiveSync({ workspaceId, memberId, agentId, fingerprint }: RpcInput<typeof researchLiveSyncRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchLiveSyncRpc>> {
  const project = await projectOf(paseo, { workspaceId });
  return withProjectWriteLock(project.root, async () => {
    const { own } = await researchContext({ workspaceId }, paseo, project);
    if (!own) throw new Error("The Workspace no longer has a swarm.");
    const root = await realpath(project.root);
    const file = await existingRuntimeFile(root, own.team.id);
    const runtime = file ? await readResearchRuntimeFile(root, file) : null;
    const entry = runtime?.workspaceId === workspaceId ? runtime.members.find(candidate => candidate.id === memberId && candidate.agentId === agentId) : undefined;
    if (!file || !runtime || !entry || entry.pendingFingerprint !== fingerprint) return { synced: false };
    const team = withActiveLaunches(own.team, runtime);
    const prompts = await compiled(root, team, own.file);
    const member = team.members.find(candidate => candidate.id === memberId);
    if (!member || prompts.get(memberId)?.fingerprint !== fingerprint) return { synced: false };
    const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
    const target = entry.pendingSettings ?? {};
    if (!agent || agent.archivedAt || !liveSettingsMatch(target, agent)) return { synced: false };
    const { pendingFingerprint: _pending, pendingSettings: _settings, ...rest } = entry;
    const appliedLaunch = { ...entry.appliedLaunch ?? member.launchSnapshot, ...target };
    // Options are applied by Apply; a rejected patch left them behind and Apply or Reset must resolve it.
    const optionsInSync = canonical(appliedLaunch.featureValues ?? {}) === canonical(member.launchSnapshot.featureValues ?? {});
    const next = { ...rest, appliedLaunch, ...(optionsInSync ? { fingerprint } : {}) };
    runtime.members = runtime.members.map(candidate => candidate === entry ? next : candidate);
    await atomic(join(root, file), JSON.stringify(runtime, null, 2) + "\n");
    return { synced: optionsInSync };
  });
}

/** Reload a member whose prompt changed while it was running, once its turn ends. */
export async function reloadAfterTurn(agent: { id: string; workspaceId: string | null }, paseo: Api) {
  if (!agent.workspaceId) return;
  const snapshot = (await paseo.agents.ref(agent.id).refresh())?.agent;
  const teamId = snapshot?.labels[TEAM_LABEL], memberId = snapshot?.labels[MEMBER_LABEL];
  if (!snapshot || snapshot.archivedAt || !teamId || !memberId || snapshot.status === "running") return;
  const project = await projectOf(paseo, { workspaceId: agent.workspaceId });
  const root = await realpath(project.root);
  await withProjectWriteLock(root, async () => {
    const file = await existingRuntimeFile(root, teamId);
    const runtime = file ? await readResearchRuntimeFile(root, file) : null;
    const entry = runtime?.workspaceId === agent.workspaceId ? runtime.members.find(candidate => candidate.id === memberId && candidate.agentId === agent.id) : undefined;
    if (!file || !runtime || !entry?.reloadPending) return;
    // A new turn may have started while this waited for the lock. Its own end retries the reload.
    const current = (await paseo.agents.ref(agent.id).refresh())?.agent;
    if (!current || current.archivedAt || current.status === "running") return;
    // Keep the marker while the kernel controls the swarm. A switch also refuses to begin while it is set.
    if (await nativeFence(paseo, { projectId: project.id, workspaceId: runtime.workspaceId, teamId })) return;
    const { reloadPending: _pending, ...rest } = entry;
    runtime.members = runtime.members.map(candidate => candidate === entry ? rest : candidate);
    await atomic(join(root, file), JSON.stringify(runtime, null, 2) + "\n");
    // Reload under the lock, as Apply does, so no one can see the marker gone before the reload has finished.
    await paseo.agents.ref(agent.id).reload();
  });
}

const createKey = (target: Target) => "workspaceId" in target ? `workspace:${target.workspaceId}` : `project:${target.projectId}`;
/** The temporary Workspace of a project-level Steward, renamed to the swarm's title and no longer temporary. */
async function adoptStewardWorkspace(paseo: Api, project: Project, target: { projectId: string }, agentId: string, title: string): Promise<Target | undefined> {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!agent || agent.archivedAt || !agent.workspaceId || agent.labels[DRAFTER_LABEL] !== createKey(target)) return undefined;
  const workspace = await paseo.workspaces.ref(agent.workspaceId).refresh();
  if (!workspace || workspace.archivingAt || workspace.projectId !== project.id || workspace.metadata?.[DRAFTER_LABEL] !== createKey(target) ||
      await realpath(workspace.workspaceDirectory) !== await realpath(project.root)) return undefined;
  if (workspaceLabel(workspace) !== title.trim()) await paseo.workspaces.ref(workspace.id).setTitle(title.trim());
  return { workspaceId: workspace.id };
}
async function bindStewardAfterCreate(paseo: Api, projectRoot: string, teamId: string, workspaceId: string, agentId: string, requested: Target) {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!agent || agent.archivedAt || agent.workspaceId !== workspaceId || agent.labels[DRAFTER_LABEL] !== createKey(requested)) return false;
  const root = await realpath(projectRoot);
  const file = await existingRuntimeFile(root, teamId) ?? runtimeFile(teamId);
  const runtime = await readResearchRuntimeFile(root, file);
  if (!runtime || runtime.workspaceId !== workspaceId) return false;
  await atomic(join(root, file), JSON.stringify({ ...runtime, steward: { agentId } }, null, 2) + "\n");
  // The submitted draft is now the saved definition, so a copy that cannot be removed is never read again.
  const draft = stewardDraftFile(agentId);
  await projectFileInfo(root, draft).then(info => info ? unlink(join(root, draft)) : undefined).catch(() => {});
  // Best effort: the drafting markers no longer mean "temporary".
  await paseo.workspaces.ref(workspaceId).setMetadata({ [DRAFTER_LABEL]: null }).catch(() => {});
  await paseo.agents.ref(agentId).setMetadata({ [DRAFTER_TEMP_LABEL]: false, [STEWARD_OF_KEY]: teamId }).catch(() => {});
  return true;
}
