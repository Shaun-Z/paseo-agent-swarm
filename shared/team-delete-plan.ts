import { workspaceLabel } from "./apply-plan";
import { MEMBER_LABEL, TEAM_LABEL, type ResearchTeam } from "./research-team";
import { TEAM_STORAGE_ROOTS, teamStateDirectory } from "./team-storage";

type Workspace = Parameters<typeof workspaceLabel>[0] & {
  projectId: string;
  archivingAt?: string | null;
  workspaceKind?: string;
};
type Agent = {
  id: string;
  workspaceId?: string | null;
  archivedAt?: string | null;
  labels: Record<string, string>;
};

export function workspaceSkipReason(workspace: Pick<Workspace, "archivingAt" | "workspaceKind">): string | undefined {
  if (workspace.archivingAt) return "Workspace is already archived or archiving.";
  if (workspace.workspaceKind === "worktree") return "Paseo may remove a managed worktree when it is archived.";
}

export function buildTeamDeleteScope(
  projectId: string,
  team: ResearchTeam,
  workspaces: readonly Workspace[],
  agents: readonly Agent[],
  runtimeWorkspaceIds: string | readonly string[] = [],
) {
  const titleKey = (title: string) => title.trim().toLowerCase();
  const projectWorkspaces = workspaces.filter(workspace => workspace.projectId === projectId);
  const projectWorkspaceIds = new Set(projectWorkspaces.map(workspace => workspace.id));
  const live = agents.filter(agent => !agent.archivedAt && agent.workspaceId && projectWorkspaceIds.has(agent.workspaceId));
  const members = live.flatMap(agent => {
    const memberId = agent.labels[MEMBER_LABEL];
    return agent.labels[TEAM_LABEL] === team.id && memberId ? [{ agentId: agent.id, memberId }] : [];
  });
  const memberAgents = new Set(members.map(member => member.agentId));
  const runtimeIds = new Set(typeof runtimeWorkspaceIds === "string" ? [runtimeWorkspaceIds] : runtimeWorkspaceIds);
  const candidates = projectWorkspaces.filter(workspace => runtimeIds.has(workspace.id) || titleKey(workspaceLabel(workspace)) === titleKey(team.workspace))
    .map(workspace => {
      const reason = workspaceSkipReason(workspace);
      return {
        id: workspace.id, title: workspaceLabel(workspace), available: !reason, reason,
        otherAgentCount: live.filter(agent => agent.workspaceId === workspace.id && !memberAgents.has(agent.id)).length,
      };
    });
  for (const id of runtimeIds) {
    if (!workspaces.some(workspace => workspace.id === id)) {
      candidates.push({ id, title: team.workspace, available: false, reason: "Workspace is missing or already archived.", otherAgentCount: 0 });
    }
  }

  const namespaces = TEAM_STORAGE_ROOTS.map(root => `${teamStateDirectory(team.id, root)}/`);
  const references = [...team.commonPromptFiles, ...team.roles.flatMap(role => role.promptFiles), ...(team.recordFiles ?? [])];
  const externalPaths = [...new Set(references.filter(path => !namespaces.some(namespace => path.startsWith(namespace))))].sort();
  return { members, workspaces: candidates, externalPaths };
}
