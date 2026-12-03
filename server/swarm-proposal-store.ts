import { realpath } from "node:fs/promises";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { teamStateDirectory } from "../shared/team-storage";
import { researchContext } from "./research-team";
import { resolveTeamStorageRoot } from "./swarm-paths";
import { projectOf, teamFileErrors, type Project } from "./team-directory";

export type OrchestratorToolScope = {
  projectRoot: string; workspaceId: string; teamId: string; senderMemberId: string; senderAgentId: string;
  paseo: AgentToolContext["paseo"];
};

export async function toolProject(scope: OrchestratorToolScope, { agent }: AgentToolContext) {
  if (agent.id !== scope.senderAgentId || agent.workspaceId !== scope.workspaceId) return;
  const project = await projectOf(scope.paseo, { workspaceId: scope.workspaceId });
  const root = await realpath(project.root);
  if (root !== await realpath(scope.projectRoot)) return;
  return { ...project, root };
}

export async function currentOrchestrator(scope: OrchestratorToolScope, project: Project) {
  const { listing, own } = await researchContext({ workspaceId: scope.workspaceId }, scope.paseo, project);
  const agent = (await scope.paseo.agents.ref(scope.senderAgentId).refresh())?.agent;
  if (!own || teamFileErrors(listing, own.file).length || own.team.id !== scope.teamId ||
    own.team.orchestratorMemberId !== scope.senderMemberId || !agent || agent.archivedAt ||
    agent.workspaceId !== scope.workspaceId || agent.labels[TEAM_LABEL] !== scope.teamId ||
    agent.labels[MEMBER_LABEL] !== scope.senderMemberId) return;
  return own.team;
}

export async function proposalDirectory(root: string, id: string) {
  return `${teamStateDirectory(id, await resolveTeamStorageRoot(root, id))}/proposals`;
}
