import type { Scene } from "../scenes";
import { agents, isoAgo, paseo, projects, type Json } from "../data";

const noDrafts = { drafts: [], staleDrafts: [], warnings: [] };
const data = (list: object[], extra: Json = {}) => () => ({ paseo: paseo({ agents: list.length ? agents(8) : [] }), rpc: { "research.create-draft.list": noDrafts, "team.projects": list, ...extra } });
const drafts = {
  drafts: [{ target: { workspaceId: "w5" }, projectId: "proj-docs", projectName: "handbook", workspace: "Main", teamId: "handbook-refresh", updatedAt: isoAgo(95) }],
  staleDrafts: [{ projectId: "proj-mobile", projectName: "mobile-app", workspaceId: "wks_0f2c91d7", updatedAt: isoAgo(60 * 24 * 9) }],
  warnings: [{ projectId: "proj-api", path: "/home/dev/projects/services/internal/billing-api/.agents/.runtime/paseo-agent-swarm/create-drafts/w4.json", message: "Unexpected end of JSON input" }],
};
export const swarmsScenes: Record<string, Scene> = {
  "swarms-empty": { surface: "screen:team", data: data([]) },
  "swarms-several": { surface: "screen:team", data: data(projects()) },
  "swarms-warning": { surface: "screen:team", data: data(projects("warning"), { "research.create-draft.list": drafts }) },
  "swarms-agents": { surface: "screen:team", data: data(projects()), steps: [{ click: "screen.allAgents", values: { count: 8 } }] },
  "swarms-delete": { surface: "screen:team", data: data(projects(), { "team.delete-preview": {
    sessions: { count: 8, memberIds: ["lead", "backend", "reviewer", "frontend", "docs", "search", "mobile", "data"] }, configPaths: [".agents/swarms/checkout-release.yaml"],
    recordPaths: [".agents/paseo-agent-swarm/checkout-release/"], externalPaths: ["prompts/common.md", "prompts/backend.md"],
    workspaces: [{ id: "wks_bench", title: "Checkout release", otherAgentCount: 2, available: true }] } }), steps: [{ click: "screen.deleteTeam" }] },
};
