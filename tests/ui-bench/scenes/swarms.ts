import type { Scene } from "../scenes";
import { agents, agentsOfTwoProjects, everyAgent, isoAgo, manyAgents, manyProjects, paseo, projects, type Json } from "../data";

const noDrafts = { drafts: [], staleDrafts: [], warnings: [] };
const data = (list: object[], extra: Json = {}) => () => ({ paseo: paseo({ agents: list.length ? agents(8) : [] }), rpc: { "research.create-draft.list": noDrafts, "team.projects": list, ...extra } });
const drafts = {
  drafts: [{ target: { workspaceId: "w5" }, projectId: "proj-docs", projectName: "handbook", workspace: "Main", teamId: "handbook-refresh", updatedAt: isoAgo(95) }],
  staleDrafts: [{ projectId: "proj-mobile", projectName: "mobile-app", workspaceId: "wks_0f2c91d7", updatedAt: isoAgo(60 * 24 * 9) }],
  warnings: [{ projectId: "proj-api", path: "/home/dev/projects/services/internal/billing-api/.agents/.runtime/paseo-agent-swarm/create-drafts/w4.json", message: "Unexpected end of JSON input" }],
};
const more = (name: string) => ({ click: "screen.actionsFor", values: { name } });
const preview = () => ({ "team.delete-preview": {
  sessions: { count: 8, memberIds: ["lead", "backend", "reviewer", "frontend", "docs", "search", "mobile", "data"] }, configPaths: [".agents/swarms/checkout-release.yaml"],
  recordPaths: [".agents/paseo-agent-swarm/checkout-release/"], externalPaths: ["prompts/common.md", "prompts/backend.md"],
  workspaces: [{ id: "wks_bench", title: "Checkout release", otherAgentCount: 2, available: true }] } });
/** The agent cards: a tree with sub-agents, every state and solo agents. */
const cards = (count: number, steps: Scene["steps"] = [], density?: "brief" | "detailed", archiveFails = false, shown = count > 12 ? manyAgents : everyAgent): Scene => ({ surface: "screen:team",
  data: () => ({ rpc: { "research.create-draft.list": noDrafts, "team.projects": projects() }, paseo: paseo({ agents: shown(count), archiveFails,
    timeline: agentId => agentId !== "t-api" && agentId !== "t-docs" ? [] : ["Find every test that uses the old cart fixture", "Compare the error rate of both flows", "Read the gateway logs"].map((description, index) => ({
      seqStart: index + 1, seqEnd: index + 1, seq: index + 1, timestamp: isoAgo(9 - index), item: { type: "tool_call", callId: `sub-${agentId}-${index}`, name: "Agent", status: index === 2 && agentId === "t-api" ? "running" : "completed", detail: { type: "sub_agent", subAgentType: "explore", description } } })) }) }),
  steps: [{ click: "screen.allAgents", values: { count: count > 12 ? count : 11 } }, ...density ? [{ click: "density.label", starts: true }, { click: `density.${density}` }] : [], ...steps] });
const stuck = more("Update the lock file"), archive = { click: "archiveAgent" };
export const swarmsScenes: Record<string, Scene> = {
  "agents-brief": cards(12, [], "brief"),
  "agents-brief-open": cards(12, [{ click: "subagentCount_other", values: { count: 2 } }], "brief"),
  "agents-normal": cards(12),
  "agents-detailed": cards(12, [], "detailed"),
  "agents-closed": cards(12, [{ click: "showClosed" }]),
  "agents-menu": cards(12, [{ click: "showClosed" }, more("Survey of the gateway")]),
  "agents-archive": cards(12, [stuck, archive]),
  "agents-archive-failed": cards(12, [stuck, archive, archive], undefined, true),
  "agents-projects": cards(12, [], undefined, false, agentsOfTwoProjects),
  "agents-40": cards(40),
  "agents-40-brief": cards(40, [], "brief"),
  "swarms-empty": { surface: "screen:team", data: data([]) },
  "swarms-several": { surface: "screen:team", data: data(projects()) },
  "swarms-warning": { surface: "screen:team", data: data(projects("warning"), { "research.create-draft.list": drafts }) },
  "swarms-agents": { surface: "screen:team", data: data(projects()), steps: [{ click: "screen.allAgents", values: { count: 8 } }] },
  "swarms-menu": { surface: "screen:team", data: data(projects()), steps: [more("Search relevance")] },
  "swarms-delete": { surface: "screen:team", data: data(projects(), preview()), steps: [more("Checkout release"), { click: "screen.deleteYes" }] },
  "swarms-delete-open": { surface: "screen:team", data: data(projects(), preview()), steps: [more("Checkout release"), { click: "screen.deleteYes" }, { click: "screen.deleteKeepRecords" }, { click: "screen.deleteArchiveWorkspace" }, { click: "screen.deleteConfigs" }] },
  "swarms-reconnect": { surface: "screen:team", data: data(projects("warning")), steps: [{ click: "screen.reconnect" }] },
  "swarms-discard": { surface: "screen:team", data: data(projects("warning"), { "research.create-draft.list": drafts }), steps: [{ click: "createDraft.discard" }] },
  "swarms-none": { surface: "screen:team", data: data(projects().map(project => ({ ...project, teams: [] }))) },
  "swarms-none-error": { surface: "screen:team", data: data(projects("warning").map(project => ({ ...project, teams: [], bindingWarnings: [], titleConflicts: [] }))) },
  "swarms-menu-lower": { surface: "screen:team", data: data(manyProjects(12)), steps: [more("Release 12")] },
  "swarms-many": { surface: "screen:team", data: data(manyProjects()) },
  "swarms-many-menu": { surface: "screen:team", data: data(manyProjects()), steps: [{ click: "screen.newTeam" }] },
};
