import type { PluginHookContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { PROJECT_STATE_TEMPLATE, TEAM_PROMPTS_ENV, TEAM_STATE_ENV, teamProjectState, teamPromptsDirectory, teamStateDirectory, type TeamStorageRoot } from "../shared/team-storage";
import { projectFileInfo, projectImportText, writeProjectFile } from "./project-files";
import { teamIgnoreWrite } from "./prompt-storage";
import { projectOf, projectTeams, resolveProjectTeam } from "./team-directory";
import { createTeamSendMessageTool, teamMessengerPrompt } from "./team-messenger";
import { workspaceLabel } from "../shared/apply-plan";
import { resolveTeamStorageRoot } from "./swarm-paths";
import { activeGenerated, effectiveGenerated, GENERATED_LABEL, pendingPiOpen } from "./generated-layer";

import { createSwarmProposeMembersTool, SWARM_PROPOSAL_TOOL, swarmProposalPrompt } from "./swarm-proposals";
import { createSwarmModelGuideTool, createSwarmProposeModelGuideTool, MODEL_GUIDE_TOOL, PROPOSE_MODEL_GUIDE_TOOL } from "./model-guide";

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
export async function teamSessionEnvironment({ request }: { request: PluginSessionOpenRequest }, { paseo }: PluginHookContext) {
  if (request.purpose !== "interactive" || !request.workspaceId) return;
  try {
    const agent = (await paseo.agents.ref(request.agentId).refresh())?.agent;
    if (agent && (agent.archivedAt || agent.workspaceId !== request.workspaceId)) return;
    // Paseo opens newly created agents before registration and passes their create labels here.
    const labels = agent?.labels ?? (request.reason === "create" ? request.labels : undefined);
    const teamId = labels?.[TEAM_LABEL], memberId = labels?.[MEMBER_LABEL];
    if (!teamId || !memberId) return;
    const project = await projectOf(paseo, { workspaceId: request.workspaceId });
    const workspace = await paseo.workspaces.ref(request.workspaceId).refresh();
    if (!workspace || workspace.archivingAt || workspace.projectId !== project.id) return;
    const root = await realpath(project.root);
    if (await realpath(request.cwd) !== root || await realpath(workspace.workspaceDirectory) !== root) return;
    const { own, errors } = resolveProjectTeam(await projectTeams(project), teamId);
    if (errors.length) throw new Error(errors.join("\n"));
    if (!own) throw new Error("The team or member is no longer configured.");
    const { file } = own;
    const entries = await activeGenerated(root, project.id, own.team, request.workspaceId);
    const key = labels?.[GENERATED_LABEL];
    if (key && request.reason === "create" && request.provider === "pi" && !entries.some(entry => entry.key === key)) {
      const pending = await pendingPiOpen(root, project.id, own.team, request.workspaceId, key, request.agentId, memberId);
      if (pending) entries.push(pending);
    }
    const generated = effectiveGenerated(own.team, entries);
    const team = generated.team, approved = generated.launch.get(memberId);
    if (labels?.[GENERATED_LABEL] && (!approved || approved.sessions.get(request.agentId) !== memberId)) return;
    if (!team.members.some(member => member.id === memberId) || labels?.[GENERATED_LABEL] !== approved?.key) {
      throw new Error("The team or member is no longer configured.");
    }
    if (workspaceLabel(workspace).trim().toLowerCase() !== team.workspace.trim().toLowerCase()) throw new Error("The team definition does not match the Workspace title.");
    // Apply can open a session while holding the Project write lock, so this hook must stay outside it.
    const env: Record<string, string> = { ...await ensureTeamStorage(project.root, team.id), ...approved?.member.env };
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
      ensureStorage: ensureTeamStorage,
    });
    const isOrchestrator = memberId === team.orchestratorMemberId;
    const scope = {
      projectRoot: project.root, workspaceId: request.workspaceId, teamId: team.id,
      senderMemberId: memberId, senderAgentId: request.agentId, paseo,
    };
    const orchestratorTools = isOrchestrator ? [
      createSwarmProposeMembersTool(scope), createSwarmModelGuideTool(scope), createSwarmProposeModelGuideTool(scope),
    ] : [];
    const ownedTools = [tool.name, SWARM_PROPOSAL_TOOL, MODEL_GUIDE_TOOL, PROPOSE_MODEL_GUIDE_TOOL];
    return {
      ...request,
      env: { ...request.env, ...env },
      tools: [...request.tools.filter(existing => !ownedTools.includes(existing.name)), tool, ...orchestratorTools],
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), teamMessengerPrompt(team, memberId, !approved), ...(isOrchestrator ? [swarmProposalPrompt] : [])],
    };
  } catch (error) {
    console.warn(`Could not initialize team tools for agent ${request.agentId}: ${String(error)}`);
  }
}
