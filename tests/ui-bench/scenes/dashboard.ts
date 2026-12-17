import type { Scene } from "../scenes";
import { agents, ago, feed, isoAgo, paseo, read } from "../data";

type Options = Parameters<typeof read>[1];
const dashboard = (count: number, options: Options = {}, extra: { feed?: object; tabState?: unknown; timeline?: (agentId: string) => unknown[]; move?: object } = {}) => () => ({
  paseo: paseo({ agents: agents(count), timeline: extra.timeline }), tabState: extra.tabState,
  rpc: { "research.backup.move": extra.move ?? { status: "refused", reason: "running" }, "research.read": read(count, options), "research.feed": extra.feed ?? feed(), "research.live-sync": { synced: true },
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
const stopped: Options = { members: { reviewer: { status: "unavailable", outage: { state: "unavailable", reason: "usage_limit", forMs: minutes(18), retryAfterMs: minutes(130), waiting: 2 } } } };
const ready: Options = { members: { reviewer: { onBackup: { since: isoAgo(320), reason: "usage_limit", retryAfterMs: 0 }, pending: true } } };
const quota: Options = { members: { reviewer: { quotaGap: "old" }, frontend: { quotaGap: "byHand" }, docs: { quotaGap: "none" } } };
const longNames: Options = { team: { workspace: "Checkout release with saved payment methods for returning customers", members: [
  ["lead", "Release Lead and Coordinator of All Payment Teams", "lead"], ["backend", "Backend Engineer for Payments and Settlements", "backend"],
  ["frontend", "Frontend-Engineer-for-Checkout-and-Accessibility", "frontend"], ["docs", "Schreiberin der Zahlungsverkehrsdokumentation", "frontend"],
].map(([id, name, roleId]) => ({ id, name, roleId, launchSnapshot: { provider: "claude", model: "claude-opus-5-5" } })) },
  members: { docs: { status: "unavailable", outage: { state: "unavailable", reason: "runtime_lost", forMs: minutes(12) } } } };
const subagents = () => ["Find every test that uses the old cart fixture", "Compare the error rate of both flows", "Read the gateway logs"].map((description, index) => ({
  seqStart: index + 1, seqEnd: index + 1, seq: index + 1, timestamp: isoAgo(9 - index * 3), item: { type: "tool_call", callId: `sub-${index}`, name: "Agent", status: index === 2 ? "running" : "completed", detail: { type: "sub_agent", subAgentType: "explore", description } } }));
const map = { click: "overview.openMap" };
const events = [
  { eventId: "e1", kind: "member-unavailable", at: isoAgo(44), memberId: "frontend", agentId: "agent-frontend", reason: "usage_limit" },
  { eventId: "e2", kind: "member-moved", at: isoAgo(30), memberId: "reviewer", agentId: "agent-reviewer", to: "backup", reason: "usage_limit", automatic: true, percentLeft: 8, window: "5-hour window" },
  { eventId: "e3", kind: "generated-member-spawned", at: isoAgo(21), memberId: "cart-tests", agentId: "agent-cart-tests", parentMemberId: "lead", parentAgentId: "agent-lead", depth: 1 },
  { eventId: "e4", kind: "generated-member-refused", at: isoAgo(8), memberId: "lead", agentId: "agent-lead", reasons: ["count", "rate"] },
];
const inFeed = [{ click: "feedTitle" }];
export const dashboardScenes: Record<string, Scene> = {
  "dashboard-none": { surface: "panel:agent-dashboard", data: () => ({ paseo: paseo(), rpc: { "research.read": { ...read(3), file: null, team: null, members: [], identities: {} }, "research.feed": { teamId: null, messages: [] } } }) },
  "dashboard-broken-file": { surface: "panel:agent-dashboard", data: () => ({ paseo: paseo(), rpc: { "research.read": { ...read(3), file: null, team: null, members: [], identities: {}, errors: [".agents/swarms/checkout-release.yaml: members.2.roleId: unknown role"] }, "research.feed": { teamId: null, messages: [] } } }) },
  "dashboard-3": { surface: "panel:agent-dashboard", data: dashboard(3) },
  "dashboard-8": { surface: "panel:agent-dashboard", data: dashboard(8) },
  "dashboard-20": { surface: "panel:agent-dashboard", data: dashboard(17, { spawned: 3 }) },
  "dashboard-spawned": { surface: "panel:agent-dashboard", data: dashboard(5, { spawned: 3 }) },
  "dashboard-outage": { surface: "panel:agent-dashboard", data: dashboard(8, outage) },
  "dashboard-backup": { surface: "panel:agent-dashboard", data: dashboard(8, backup) },
  "dashboard-quiet": { surface: "panel:agent-dashboard", data: dashboard(3, {}, { feed: { teamId: "checkout-release", messages: [], events: [] } }) },
  "dashboard-stopped": { surface: "panel:agent-dashboard", data: dashboard(5, stopped) },
  "dashboard-ready": { surface: "panel:agent-dashboard", data: dashboard(5, ready) },
  "dashboard-quota": { surface: "panel:agent-dashboard", data: dashboard(8, quota) },
  "dashboard-asks": { surface: "panel:agent-dashboard", data: dashboard(5, stopped, { move: { status: "confirm", provider: "opencode", percentLeft: 4 } }), steps: [{ click: "backup.switch" }] },
  "dashboard-long": { surface: "panel:agent-dashboard", data: dashboard(4, longNames) },
  "dashboard-menu": { surface: "panel:agent-dashboard", data: dashboard(8), steps: [{ click: "screen.actionsFor", values: { name: "Checkout release" }, menu: true }] },
  "dashboard-range": { surface: "panel:agent-dashboard", data: dashboard(3), steps: [{ click: "research.messageRange.24h", menu: true }] },
  "member": { surface: "panel:agent-dashboard", data: dashboard(8), steps: [{ label: "Release Lead" }] },
  "member-backup": { surface: "panel:agent-dashboard", data: dashboard(8, backup), steps: [{ label: "Security Reviewer" }] },
  "member-spawned": { surface: "panel:agent-dashboard", data: dashboard(5, { spawned: 3 }, { timeline: agentId => agentId === "agent-cart-tests" ? subagents() : [] }), steps: [{ label: "Cart regression tests" }] },
  "map-3": { surface: "panel:agent-dashboard", data: dashboard(3), steps: [map] },
  "map-8": { surface: "panel:agent-dashboard", data: dashboard(8), steps: [map] },
  "map-20": { surface: "panel:agent-dashboard", data: dashboard(17, { spawned: 3 }), steps: [map] },
  "map-outage": { surface: "panel:agent-dashboard", data: dashboard(8, outage), steps: [map] },
  "map-long": { surface: "panel:agent-dashboard", data: dashboard(4, longNames), steps: [map] },
  "map-selected": { surface: "panel:agent-dashboard", data: dashboard(8, backup), steps: [map, { click: "research.constellation.selectMember", values: { member: "Security Reviewer" } }] },
  "feed": { surface: "panel:agent-dashboard", data: dashboard(8, {}, { feed: { ...feed(24), events } }), steps: inFeed },
  "feed-empty": { surface: "panel:agent-dashboard", data: dashboard(3, {}, { feed: { teamId: "checkout-release", messages: [], events: [] } }), steps: inFeed },
  "feed-threads": { surface: "panel:agent-dashboard", data: dashboard(8, {}, { feed: feed(24) }), steps: [...inFeed, { click: "research.feed.modeThreads", starts: true }] },
  "feed-kernel-silent": { surface: "panel:agent-dashboard", data: dashboard(8, { extra: { kernel: { state: "unavailable", confirmedAt: ago(26) } } }, { feed: { ...feed(), kernel: { state: "unavailable", confirmedAt: ago(26) } } }), steps: inFeed },
  "popover": { surface: "popover", data: dashboard(8, outage) },
  "popover-3": { surface: "popover", data: dashboard(3, { members: { reviewer: { status: "missing", agentId: null } } }) },
  "popover-20": { surface: "popover", data: dashboard(17, { spawned: 3 }) },
  "popover-long": { surface: "popover", data: dashboard(4, longNames) },
};
