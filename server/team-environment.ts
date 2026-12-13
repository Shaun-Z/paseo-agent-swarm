import { DRAFTER_LABEL } from "../shared/swarm-draft";
import { createSpawnMemberTool, createTerminateMemberTool } from "./swarm-spawn";
import { allowsSwarmTool, canProposeModelGuide, canReadModelGuide, memberRole } from "../shared/swarm-grants";
import { generatedCodexPaseoTools, SWARM_SPAWN_TOOL, SWARM_TERMINATE_TOOL } from "../shared/swarm-spawn";
import type { PluginHookContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { mkdir, realpath } from "./guarded-files";
import { join, resolve } from "node:path";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { PROJECT_STATE_TEMPLATE, TEAM_PROMPTS_ENV, TEAM_STATE_ENV, teamProjectState, teamPromptsDirectory, teamStateDirectory, type TeamStorageRoot } from "../shared/team-storage";
import { projectFileInfo, projectImportText, writeProjectFile } from "./project-files";
import { teamIgnoreWrite } from "./prompt-storage";
import { projectOf, projectTeams, teamFileErrors } from "./team-directory";
import { createTeamSendMessageTool, teamMessengerPrompt } from "./team-messenger";
import { KERNEL_MESSAGING_PROMPT } from "./kernel-messages";
import { nativeFence } from "./shadow/native-guard";
import type { SwitchedSwarms } from "./primary/switched";
import { workspaceLabel } from "../shared/apply-plan";
import { resolveTeamWorkspaces } from "./team-workspaces";
import { resolveTeamStorageRoot } from "./swarm-paths";
import { codexLaunchWrap, codexSandbox } from "./codex-startup";
import { activeGenerated, effectiveGenerated, GENERATED_LABEL, generatedCodexStartupFile, generatedStore, pendingGeneratedOpen, promotedSession } from "./generated-layer";

import { SWARM_PROPOSAL_TOOL, swarmProposalPrompt } from "./swarm-proposals";
import { readResearchRuntime } from "./team-runtime";
import { createStewardTools } from "./steward";
import { STEWARD_TOOLS } from "../shared/steward";
import { updatedInstructionsPrompt } from "./session-sync";
import { createSwarmModelGuideTool, createSwarmProposeModelGuideTool, MODEL_GUIDE_TOOL, PROPOSE_MODEL_GUIDE_TOOL } from "./model-guide";
import { nativeOutcome, shadowRuntime } from "./shadow/runtime";

/** Appended on open for Roles with swarm.spawn; not part of the prompt fingerprint. */
export const SPAWN_GUIDANCE = [
  "## Spawning generated members",
  "Your Role grants swarm.spawn, so you can start generated Swarm members with swarm_spawn_member. No user approval is needed; the user follows each spawn in the Agent dashboard.",
  "Prefer configured members first: delegate to an idle member whose Role fits. Spawn when it helps the work: it splits into independent parts that can run in parallel, every suitable member is busy, or it needs a specialty no configured member has.",
  "Give each generated member a focused Role prompt and only the grants it needs, and choose a selectable provider/model route. It starts idle: send it a concrete task with the relevant files and the result you expect, then coordinate with it like any member.",
  "A request outside the Swarm's spawn limits is refused with its reason; adjust the request or continue with existing members. Call swarm_terminate_member when a generated member's work is done.",
  "Choose swarm_spawn_member over your provider's own subagents when the helper should keep working across turns, be reachable by other members, or be terminated through the Swarm.",
].join("\n\n");
const emptyState = "# Project State\n\n## Current objective\n\n## Decisions\n\n## Progress and evidence\n\n## Blockers\n\n## Next actions\n";
export function teamEnvironment(root: string, teamId: string, store: TeamStorageRoot) {
  return { [TEAM_STATE_ENV]: resolve(root, teamStateDirectory(teamId, store)), [TEAM_PROMPTS_ENV]: resolve(root, teamPromptsDirectory(teamId, store)) };
}
/** Seed only a missing working copy. Templates and existing progress are never modified. */
export async function ensureTeamStorage(projectRoot: string, teamId: string) {
  const root = await realpath(projectRoot);
  const store = await resolveTeamStorageRoot(root, teamId);
  const state = teamProjectState(teamId, store), prompts = teamPromptsDirectory(teamId, store);
  await projectFileInfo(root, `${prompts}/.directory-check`);
  await mkdir(join(root, prompts), { recursive: true });
  const ignore = await teamIgnoreWrite(root, store);
  if (ignore) await writeProjectFile(root, ignore.file, ignore.text);
  if (!await projectFileInfo(root, state)) {
    const template = await projectImportText(root, PROJECT_STATE_TEMPLATE) ?? emptyState;
    await writeProjectFile(root, state, template, false);
  }
  return teamEnvironment(root, teamId, store);
}

/** Refresh plugin-owned env, messenger tool, and launch-only prompt on interactive open. */
export async function teamSessionEnvironment({ request }: { request: PluginSessionOpenRequest }, { paseo }: PluginHookContext,
  kernel?: SwitchedSwarms) {
  if (request.purpose !== "interactive" || !request.workspaceId) return;
  let generatedCodex = false;
  try {
    const agent = (await paseo.agents.ref(request.agentId).refresh())?.agent;
    if (agent && (agent.archivedAt || agent.workspaceId !== request.workspaceId)) return;
    // Paseo opens newly created agents before registration and passes their create labels here.
    const labels = agent?.labels ?? (request.reason === "create" ? request.labels : undefined);
    const stewardKey = labels?.[DRAFTER_LABEL];
    if (stewardKey) {
      // The Steward is never a member: it gets only its own configuration tools, no messaging or member env.
      const tools = createStewardTools({ paseo, agentId: request.agentId, workspaceId: request.workspaceId, targetKey: stewardKey });
      return { ...request, tools: [...request.tools.filter(existing => !(STEWARD_TOOLS as readonly string[]).includes(existing.name)), ...tools] };
    }
    const teamId = labels?.[TEAM_LABEL], memberId = labels?.[MEMBER_LABEL];
    if (!teamId || !memberId) return;
    generatedCodex = request.provider === "codex" && Boolean(labels?.[GENERATED_LABEL]);
    const project = await projectOf(paseo, { workspaceId: request.workspaceId });
    const workspace = await paseo.workspaces.ref(request.workspaceId).refresh();
    if (!workspace || workspace.archivingAt || workspace.projectId !== project.id) return;
    const root = await realpath(project.root);
    if (await realpath(request.cwd) !== root || await realpath(workspace.workspaceDirectory) !== root) return;
    const listing = await projectTeams(project);
    const configured = listing.teams.find(entry => entry.team.id === teamId);
    const relevantTitles = new Set([workspaceLabel(workspace), configured?.team.workspace].filter((title): title is string => !!title).map(title => title.trim().toLowerCase()));
    // Session open is a hot path: only look up foreign bindings that could claim this title.
    const resolution = await resolveTeamWorkspaces(project, listing, [workspace], async (id, entry) => {
      if (!relevantTitles.has(entry.team.workspace.trim().toLowerCase())) return undefined;
      const candidate = await paseo.workspaces.ref(id).refresh();
      return candidate?.id === id ? candidate : undefined;
    });
    const own = resolution.byWorkspaceId.get(request.workspaceId);
    const errors = own ? teamFileErrors(resolution.listing, own.file) : resolution.listing.errors;
    if (errors.length) throw new Error(errors.join("\n"));
    if (!own || own.team.id !== teamId) throw new Error("The swarm or member is no longer configured for this Workspace.");
    const { file } = own;
    const entries = await activeGenerated(root, project.id, own.team, request.workspaceId);
    const key = labels?.[GENERATED_LABEL];
    const committedApproval = key && entries.some(entry => entry.key === key);
    if (key && request.reason === "create" && (request.provider === "pi" || request.provider === "codex") && !committedApproval) {
      const pending = await pendingGeneratedOpen(root, project.id, own.team, request.workspaceId, key, request.agentId, memberId, request.provider);
      if (pending) entries.push(pending);
    }
    const generated = effectiveGenerated(own.team, entries);
    const team = generated.team, approved = generated.launch.get(memberId);
    const promoted = agent && promotedSession(generated, request.workspaceId, memberId, agent);
    const providerProfile = approved?.member ?? promoted?.member;
    if (labels?.[GENERATED_LABEL] && !promoted && (!approved || approved.sessions.get(request.agentId) !== memberId)) return;
    if (!team.members.some(member => member.id === memberId) || (!promoted && labels?.[GENERATED_LABEL] !== approved?.key)) {
      throw new Error("The swarm or member is no longer configured.");
    }
    // Apply can open a session while holding the Project write lock, so this hook must stay outside it.
    const env: Record<string, string> = { ...await ensureTeamStorage(project.root, team.id), ...providerProfile?.env };
    const tool = createTeamSendMessageTool({
      projectRoot: project.root,
      projectId: project.id,
      projectName: project.name,
      workspaceId: request.workspaceId,
      teamId: team.id,
      teamFile: file,
      senderMemberId: memberId,
      senderAgentId: request.agentId,
      generatedKey: approved?.key,
      paseo,
      kernel,
      ensureStorage: ensureTeamStorage,
    });
    const isOrchestrator = memberId === team.orchestratorMemberId;
    const scope = {
      projectRoot: project.root, workspaceId: request.workspaceId, teamId: team.id,
      senderMemberId: memberId, senderAgentId: request.agentId, paseo,
    };
    const role = memberRole(team, memberId);
    const mayProposeGuide = canProposeModelGuide(role, isOrchestrator);
    const guideTools = [
      ...(canReadModelGuide(role, isOrchestrator) ? [createSwarmModelGuideTool(scope)] : []),
      ...(mayProposeGuide ? [createSwarmProposeModelGuideTool(scope)] : []),
    ];
    const maySpawn = allowsSwarmTool(role, "swarm.spawn");
    const lifecycleTools = [
      ...(maySpawn ? [createSpawnMemberTool({ ...scope, kernel })] : []),
      ...(maySpawn || isOrchestrator ? [createTerminateMemberTool({ ...scope, kernel })] : []),
    ];
    const ownedTools = [tool.name, SWARM_PROPOSAL_TOOL, MODEL_GUIDE_TOOL, PROPOSE_MODEL_GUIDE_TOOL, SWARM_SPAWN_TOOL, SWARM_TERMINATE_TOOL];
    let wrap = request.wrap;
    let messaging = true;
    if (request.provider === "codex" && providerProfile?.profile?.provider === "codex" &&
        "sandbox_mode" in providerProfile.options && providerProfile.options.sandbox_mode) {
      if (wrap) throw new Error("The Codex sandbox gate cannot share another launch wrap.");
      const store = request.reason === "create" ? await generatedStore(root, project.id, team.id, true) : undefined;
      const receipt = store && key && generatedCodexStartupFile(store, key, request.agentId);
      if (store && receipt) await projectFileInfo(store.home, receipt);
      const observation = store && receipt ? join(store.home, receipt) : undefined;
      messaging = providerProfile.grants.some(grant => grant.capability === "team.message");
      const enabled = generatedCodexPaseoTools(providerProfile.grants);
      wrap = codexLaunchWrap(codexSandbox(providerProfile.options.sandbox_mode), observation, enabled.length ? request.agentId : undefined,
        enabled.length ? enabled : undefined);
    }
    // Apply may have updated this conversation's prompt in place; the creation prompt stays saved on the agent.
    const runtime = await readResearchRuntime(project.root, team.id).catch(() => null);
    const applied = runtime?.workspaceId === request.workspaceId
      ? runtime.members.find(entry => entry.id === memberId && entry.agentId === request.agentId)?.appliedPrompt : undefined;
    const custody = { projectId: project.id, workspaceId: request.workspaceId, teamId: team.id };
    const shadow = shadowRuntime(paseo);
    const placement = shadow?.control.enrolled(custody);
    if (placement && agent && (!key || committedApproval)) shadow?.observer.fact(custody, "session_bound", { member_id: memberId, agent_ref: request.agentId,
      provider: request.provider, generation: placement.placementRevision });
    nativeOutcome(paseo, custody, "agent_open", "allow", { member_id: memberId, agent_ref: request.agentId,
      provider: request.provider, wake_source: "open", placement_known: true });
    // Every call checks again who is in charge. This only decides what the session reads at its start.
    const managed = !!await nativeFence(paseo, { ...custody, definition: file });
    // Without this record, the session is reloaded once more. It never stops a session from opening.
    if (managed) await kernel?.opened(paseo, { ...custody, definition: file }, request.agentId).catch(() => {});
    return {
      ...request,
      ...(wrap ? { wrap } : {}),
      env: { ...request.env, ...env },
      tools: [...request.tools.filter(existing => !ownedTools.includes(existing.name)), ...(messaging ? [tool] : []), ...guideTools, ...lifecycleTools],
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []).filter(prompt => prompt !== swarmProposalPrompt && prompt !== KERNEL_MESSAGING_PROMPT), ...(applied ? [updatedInstructionsPrompt(applied)] : []), ...(messaging ? [teamMessengerPrompt(team, memberId, !approved && !managed)] : []),
        ...(mayProposeGuide && !managed ? ["Use swarm_propose_model_guide to propose sourced Project model guide additions for human review when you discover them during a task."] : []),
        ...(maySpawn && !managed ? [SPAWN_GUIDANCE] : []),
        ...(managed ? [KERNEL_MESSAGING_PROMPT] : [])],
    };
  } catch (error) {
    if (generatedCodex) throw new Error("The generated Codex sandbox could not be verified.");
    console.warn(`Could not initialize swarm tools for agent ${request.agentId}: ${String(error)}`);
  }
}
