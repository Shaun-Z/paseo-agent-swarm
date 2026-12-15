import type { Scene } from "../scenes";
import { agents, ago, feed, isoAgo, paseo, read } from "../data";

type Options = Parameters<typeof read>[1];
const dashboard = (count: number, options: Options = {}, extra: { feed?: object; tabState?: unknown } = {}) => () => ({
  paseo: paseo({ agents: agents(count) }), tabState: extra.tabState,
  rpc: { "research.read": read(count, options), "research.feed": extra.feed ?? feed(), "research.live-sync": { synced: true },
    "team.projects": [{ id: "proj-shop", name: "storefront", root: "/home/dev/projects/storefront", workspaces: [{ id: "wks_bench", title: "Checkout release" }], errors: [],
      teams: [{ file: ".agents/swarms/checkout-release.yaml", goal: "", orchestratorWorkspace: "Checkout release", workspaceId: "wks_bench", roles: 5, members: count }] }] },
});
const minutes = (count: number) => count * 60_000;
const outage: Options = { members: {
  frontend: { status: "unavailable", outage: { state: "unavailable", reason: "usage_limit", forMs: minutes(42), retryAfterMs: minutes(130), continues: "planned" } },
  docs: { status: "unavailable", outage: { state: "unavailable", reason: "signed_out", forMs: minutes(12) } },
  search: { status: "error", error: "Pi process exited with code 1", outage: { state: "probing", reason: "runtime_lost", forMs: minutes(3), canContinue: true } },
} };
const backup: Options = { members: { reviewer: { onBackup: { since: isoAgo(75), reason: "usage_limit", retryAfterMs: minutes(95) },
  sessionSettings: { provider: "opencode", model: "deepseek/deepseek-flash", modeId: "build", thinkingOptionId: "high", effectiveThinkingOptionId: "high" } } } };
const events = [
  { eventId: "e1", kind: "member-unavailable", at: isoAgo(44), memberId: "frontend", agentId: "agent-frontend", reason: "usage_limit" },
  { eventId: "e2", kind: "member-moved", at: isoAgo(30), memberId: "reviewer", agentId: "agent-reviewer", to: "backup", reason: "usage_limit", automatic: true, percentLeft: 8, window: "5-hour window" },
  { eventId: "e3", kind: "generated-member-spawned", at: isoAgo(21), memberId: "cart-tests", agentId: "agent-cart-tests", parentMemberId: "lead", parentAgentId: "agent-lead", depth: 1 },
  { eventId: "e4", kind: "generated-member-refused", at: isoAgo(8), memberId: "lead", agentId: "agent-lead", reasons: ["count", "rate"] },
];
const inFeed = [{ click: "feedTitle" }];
export const dashboardScenes: Record<string, Scene> = {
  "dashboard-none": { surface: "panel:agent-dashboard", data: () => ({ paseo: paseo(), rpc: { "research.read": { ...read(3), file: null, team: null, members: [], identities: {} }, "research.feed": { teamId: null, messages: [] } } }) },
  "dashboard-3": { surface: "panel:agent-dashboard", data: dashboard(3) },
  "dashboard-8": { surface: "panel:agent-dashboard", data: dashboard(8) },
  "dashboard-20": { surface: "panel:agent-dashboard", data: dashboard(17, { spawned: 3 }) },
  "dashboard-spawned": { surface: "panel:agent-dashboard", data: dashboard(5, { spawned: 3 }) },
  "dashboard-outage": { surface: "panel:agent-dashboard", data: dashboard(8, outage) },
  "dashboard-backup": { surface: "panel:agent-dashboard", data: dashboard(8, backup) },
  "dashboard-quiet": { surface: "panel:agent-dashboard", data: dashboard(3, {}, { feed: { teamId: "checkout-release", messages: [], events: [] } }) },
  "constellation-selected": { surface: "panel:agent-dashboard", data: dashboard(8, backup), steps: [{ click: "research.constellation.selectMember", values: { member: "Security Reviewer" } }] },
  "constellation-full": { surface: "panel:agent-dashboard", data: dashboard(17, { spawned: 3 }), steps: [{ click: "research.constellation.expand" }] },
  "constellation-full-selected": { surface: "panel:agent-dashboard", data: dashboard(8, backup), steps: [{ click: "research.constellation.expand" }, { click: "research.constellation.selectMember", values: { member: "Security Reviewer" } }] },
  "feed": { surface: "panel:agent-dashboard", data: dashboard(8, {}, { feed: { ...feed(24), events } }), steps: inFeed },
  "feed-empty": { surface: "panel:agent-dashboard", data: dashboard(3, {}, { feed: { teamId: "checkout-release", messages: [], events: [] } }), steps: inFeed },
  "feed-threads": { surface: "panel:agent-dashboard", data: dashboard(8, {}, { feed: feed(24) }), steps: [...inFeed, { click: "research.feed.modeThreads", starts: true }] },
  "feed-kernel-silent": { surface: "panel:agent-dashboard", data: dashboard(8, { extra: { kernel: { state: "unavailable", confirmedAt: ago(26) } } }, { feed: { ...feed(), kernel: { state: "unavailable", confirmedAt: ago(26) } } }), steps: inFeed },
  "popover": { surface: "popover", data: dashboard(8, outage) },
};
