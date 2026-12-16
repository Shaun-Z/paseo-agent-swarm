// Made-up swarms, sessions and messages. No value here comes from a real host.
import type { z } from "zod";
import type { RpcOutput } from "@getpaseo/plugin";
import { PackageResearchTeamSchema } from "../../shared/research-team";
import type { teamProjectsRpc, researchFeedRpc, researchReadRpc, MemberStateSchema } from "../../shared/research-rpc";

export type ReadState = RpcOutput<typeof researchReadRpc>;
export type Feed = RpcOutput<typeof researchFeedRpc>;
export type Projects = RpcOutput<typeof teamProjectsRpc>;
type MemberState = z.input<typeof MemberStateSchema>;
export type Json = Record<string, unknown>;

export const now = () => Date.now();
export const ago = (minutes: number) => now() - minutes * 60_000;
export const isoAgo = (minutes: number) => new Date(ago(minutes)).toISOString();

const roles = [
  { id: "lead", name: "Release Lead", promptFiles: ["prompts/lead.md"] },
  { id: "backend", name: "Backend Engineer", promptFiles: ["prompts/backend.md"] },
  { id: "frontend", name: "Frontend Engineer", promptFiles: ["prompts/frontend.md", "prompts/design-system.md"] },
  { id: "reviewer", name: "Security Reviewer", promptFiles: ["prompts/security-review.md"], grants: [{ capability: "files.read" }, { capability: "team.message", scope: "*" }] },
  { id: "docs", name: "Documentation Writer", promptFiles: [] },
];
const people: Array<[id: string, name: string, role: string, provider: string, model: string]> = [
  ["lead", "Release Lead", "lead", "claude", "claude-opus-5-5"],
  ["backend", "Backend Engineer", "backend", "codex", "gpt-6.2-sol"],
  ["reviewer", "Security Reviewer", "reviewer", "codex", "gpt-6.2-sol"],
  ["frontend", "Frontend Engineer", "frontend", "claude", "claude-sonnet-5-5"],
  ["docs", "Documentation Writer", "docs", "opencode", "deepseek/deepseek-flash"],
  ["search", "Search and Indexing Specialist", "backend", "pi", "qwen4-coder"],
  ["mobile", "Mobile Engineer", "frontend", "claude", "claude-sonnet-5-5"],
  ["data", "Data Migration Engineer", "backend", "codex", "gpt-6.2-sol"],
  ["qa", "Test Engineer", "reviewer", "opencode", "deepseek/deepseek-flash"],
  ["infra", "Infrastructure", "backend", "claude", "claude-haiku-5-5"],
  ["api", "API Designer", "backend", "codex", "gpt-6.2-sol"],
  ["i18n", "Translations", "docs", "pi", "qwen4-coder"],
  ["perf", "Performance", "reviewer", "claude", "claude-sonnet-5-5"],
  ["a11y", "Accessibility", "frontend", "opencode", "deepseek/deepseek-flash"],
  ["support", "Support Liaison", "docs", "claude", "claude-haiku-5-5"],
  ["billing", "Billing", "backend", "codex", "gpt-6.2-sol"],
  ["design", "Product Design", "frontend", "claude", "claude-opus-5-5"],
];
const modes: Record<string, string> = { claude: "acceptEdits", codex: "auto", opencode: "build", pi: "default" };
const launch = (provider: string, model: string) => ({ provider, model, modeId: modes[provider], ...(provider === "pi" ? {} : { thinkingOptionId: "high" }) });

export function team(count: number, extra: Json = {}) {
  const members = people.slice(0, count).map(([id, name, roleId, provider, model]) => ({ id, name, roleId, launchSnapshot: launch(provider, model),
    ...(id === "reviewer" && { backup: { launch: launch("opencode", "deepseek/deepseek-flash"),
      when: { failure: { usageLimitOver: "2h", signedOutAfter: "10m", runtimeLostAfter: "10m" }, quota: { remainingAtMost: 10, resetsLaterThan: "2h" } } } }) }));
  return PackageResearchTeamSchema.parse({
    version: 2, id: "checkout-release", workspace: "Checkout release", goal: "Ship the new checkout with saved payment methods. Keep the old flow until the error rate is proven lower.",
    commonPromptFiles: ["prompts/common.md"], orchestratorMemberId: "lead", roles: roles.filter(role => members.some(member => member.roleId === role.id)), members, ...extra,
  });
}
export const memberState = (id: string, status: string, extra: Partial<MemberState> = {}): MemberState => {
  const [, , , provider, model] = people.find(person => person[0] === id) ?? ["", "", "", "claude", "claude-sonnet-5-5"];
  return { id, agentId: `agent-${id}`, status, pending: false, error: null, settingsChanged: false,
    sessionSettings: { provider, model, modeId: modes[provider] ?? null, thinkingOptionId: provider === "pi" ? null : "high", effectiveThinkingOptionId: provider === "pi" ? null : "high" }, ...extra };
};

export const spawned = [
  { id: "cart-tests", name: "Cart regression tests", roleId: "generated-cart-tests", launchSnapshot: launch("claude", "claude-haiku-5-5") },
  { id: "log-survey", name: "Survey of checkout error logs", roleId: "generated-log-survey", launchSnapshot: launch("pi", "qwen4-coder") },
  { id: "fixture-data", name: "Fixture data", roleId: "generated-fixture-data", launchSnapshot: launch("opencode", "deepseek/deepseek-flash") },
];
const statuses = ["running", "running", "idle", "idle", "running", "idle", "unread", "question", "idle", "idle", "running", "idle", "idle", "idle", "idle", "running", "idle"];

export function read(count: number, options: { spawned?: number; members?: Record<string, Partial<MemberState>>; extra?: Partial<ReadState>; team?: Json } = {}): ReadState {
  const definition = team(count, options.team);
  const generated = spawned.slice(0, options.spawned ?? 0);
  const states = [
    ...definition.members.map((member, index) => memberState(member.id, statuses[index] ?? "idle", options.members?.[member.id])),
    ...generated.map((member, index) => memberState(member.id, index === 0 ? "running" : "idle", { spawnParentMemberId: index === 2 ? "backend" : "lead",
      sessionSettings: { provider: member.launchSnapshot.provider, model: member.launchSnapshot.model, modeId: null, thinkingOptionId: null, effectiveThinkingOptionId: null } })),
  ];
  return {
    project: project(), workspace: definition.workspace, file: ".agents/swarms/checkout-release.yaml", team: definition, profiles, bindings: {},
    identities: Object.fromEntries(states.map(state => [state.agentId!, state.id])), members: states as ReadState["members"], errors: [],
    ...(generated.length && { generatedMembers: generated }), automaticContinue: false,
    concurrencyStatus: { available: true, providers: [{ provider: "claude", running: 2, queued: 0 }, { provider: "codex", running: 1, queued: 2 }] },
    spawnRateStatus: { windowMinutes: 60, maxSpawns: 10, used: generated.length, nextAvailableAt: null }, ...options.extra,
  };
}
export const project = () => ({ id: "proj-shop", name: "storefront", root: "/home/dev/projects/storefront" });
export const noTeam = (): ReadState => ({ project: project(), workspace: "Checkout release", file: null, team: null, profiles, bindings: {}, identities: {}, members: [], errors: [] });
export const profiles: ReadState["profiles"] = [
  { id: "profile-deep", name: "Deep work", provider: "claude", model: "claude-opus-5-5", modeId: "acceptEdits", thinkingOptionId: "high" },
  { id: "profile-cheap", name: "Cheap and fast", provider: "opencode", model: "deepseek/deepseek-flash", modeId: "build" },
];

const lines: Array<[from: string, to: string, tag: string, thread: string, summary: string, body: string]> = [
  ["lead", "backend", "task", "saved-cards", "Build the API for saved payment methods", "TASK CHK-12\n\nGoal: a customer can store up to five payment methods.\n\nAcceptance criteria\n1. `POST /payment-methods` rejects a sixth one with 409.\n2. No card number is written to a log."],
  ["backend", "lead", "question", "saved-cards", "Should an expired card count towards the limit of five?", "The old flow hides expired cards but keeps them. If they count, a customer can be blocked by cards that they cannot see."],
  ["lead", "backend", "decision", "saved-cards", "Expired cards do not count", "They stay stored for refunds, but they are outside the limit."],
  ["lead", "frontend", "task", "checkout-form", "Rebuild the payment step with the new form components", "Use the components of the design system. Keep the old step behind the flag `checkout_v1`."],
  ["frontend", "docs", "update", "checkout-form", "The new step has three states that the guide should show", "Empty, one saved card, and a rejected card. Pictures are in `docs/assets/checkout`."],
  ["backend", "reviewer", "report", "saved-cards", "HANDOFF_TO_TEST: saved payment methods are ready for review", "Changed files: `server/payment/methods.ts`, `server/payment/limits.ts` and their tests.\n\nRun `npm test -- payment`. All 48 tests pass."],
  ["reviewer", "backend", "blocker", "saved-cards", "The card token is readable in the request log of the gateway", "Reproduction: send a request with `?token=` in the address. The gateway logs the whole address, so the token lands in `access.log`."],
  ["backend", "reviewer", "update", "saved-cards", "Fixed: the token moved into the body, and the log filter has a test", "The address no longer contains a token. `gateway/log-filter.test.ts` fails if somebody adds one again."],
  ["reviewer", "lead", "report", "saved-cards", "Passed: saved payment methods, 48 tests, 9 attacks tried", "All acceptance criteria hold on commit 4f2a91c."],
  ["docs", "lead", "update", "checkout-form", "The guide for the new checkout is ready to read", "It is in `docs/checkout.md`. The old guide links to it."],
];
export function feed(count = lines.length): Feed {
  const seqOf = new Map<string, number>();
  return { teamId: "checkout-release", events: [], messages: Array.from({ length: count }, (_, index) => {
    const [from, to, tag, thread, summary, body] = lines[index % lines.length]!;
    const seq = index + 1, replyToSeq = seqOf.get(thread);
    seqOf.set(thread, seq);
    return { seq, deliveryId: `d-${seq}`, threadId: thread, threadTitle: thread === "saved-cards" ? "Saved payment methods" : "New payment step", ...(replyToSeq && { replyToSeq }),
      fromMemberId: from, fromAgentId: `agent-${from}`, toMemberId: to, toAgentId: `agent-${to}`, tag: tag as "task", summary, body,
      timestamp: ago((count - index) * 11 + 3), deliveryStatus: index === count - 1 ? "queued" as const : "delivered" as const };
  }) };
}

const circle = (color: string) => `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="9" fill="${color}"/></svg>`;
const choice = (id: string, label: string) => ({ id, label });
const efforts = [choice("low", "Low"), choice("medium", "Medium"), choice("high", "High")];
const entry = (provider: string, label: string, color: string, models: [string, string][], modeList: [string, string, boolean?][]) => ({
  provider, label, enabled: true, status: "ready", iconSvg: circle(color), defaultModeId: modeList[0]![0],
  modes: modeList.map(([id, text, unattended]) => ({ id, label: text, isUnattended: unattended ?? false })),
  models: models.map(([id, text]) => ({ id, label: text, isSelectable: true, thinkingOptions: provider === "pi" ? [] : efforts, defaultThinkingOptionId: provider === "pi" ? undefined : "medium" })),
});
export const providers = [
  entry("claude", "Claude", "#d97757", [["claude-opus-5-5", "Opus 5.5"], ["claude-sonnet-5-5", "Sonnet 5.5"], ["claude-haiku-5-5", "Haiku 5.5"]], [["default", "Ask before edits"], ["acceptEdits", "Accept edits"], ["bypassPermissions", "Bypass permissions", true]]),
  entry("codex", "Codex", "#6b7280", [["gpt-6.2-sol", "GPT-6.2 Sol"]], [["auto", "Auto"], ["full-access", "Full access", true]]),
  entry("opencode", "OpenCode", "#3b82f6", [["deepseek/deepseek-flash", "DeepSeek Flash"]], [["build", "Build"], ["plan", "Plan"]]),
  entry("pi", "Pi", "#8b5cf6", [["qwen4-coder", "Qwen 4 Coder"]], [["default", "Default"]]),
];
const agentOf = (id: string, title: string, provider: string, model: string, status: string, extra: Json = {}) => ({
  id, title, provider, model, status, workspaceId: "wks_bench", currentModeId: modes[provider] ?? null, thinkingOptionId: "high", effectiveThinkingOptionId: "high",
  labels: {}, archivedAt: null, requiresAttention: false, attentionReason: null, createdAt: isoAgo(600), updatedAt: isoAgo(4), ...extra,
});
/** The sessions of a Project with trees of three levels and every state that a card can show. */
export const everyAgent = () => {
  const under = (id: string) => ({ parentAgentId: id });
  const asks = (attentionReason: string) => ({ requiresAttention: true, attentionReason });
  return [
    agentOf("t-lead", "Release Lead", "claude", "claude-opus-5-5", "running", { labels: { "workspace-agents": "orchestrator" } }),
    agentOf("t-api", "Payment API #4F2A", "codex", "gpt-6.2-sol", "running", { ...under("t-lead"), labels: { role: "Backend" } }),
    agentOf("t-tests", "Write the tests for expired cards and for refunds of cards that were removed", "opencode", "deepseek/deepseek-flash", "idle", { ...under("t-api"), ...asks("finished"), thinkingOptionId: null, effectiveThinkingOptionId: null }),
    agentOf("t-form", "Checkout form", "claude", "claude-sonnet-5-5", "idle", { ...under("t-lead"), ...asks("permission"), labels: { role: "Frontend" } }),
    agentOf("t-logs", "Log survey", "pi", "qwen4-coder", "error", { ...under("t-lead"), ...asks("error") }),
    agentOf("t-docs", "Guide", "claude", "claude-haiku-5-5", "idle", under("t-lead")),
    agentOf("t-plan", "Plan the migration", "codex", "gpt-6.2-sol", "idle"),
    agentOf("t-data", "Copy old cards", "codex", "gpt-6.2-sol", "running", under("t-plan")),
    agentOf("t-solo", "Explain the build", "claude", "claude-haiku-5-5", "idle"),
    agentOf("t-stuck", "Update the lock file", "pi", "qwen4-coder", "error"),
    agentOf("t-old", "Old price import", "opencode", "deepseek/deepseek-flash", "closed"),
    agentOf("t-gone", "Survey of the gateway", "claude", "claude-haiku-5-5", "closed", { archivedAt: isoAgo(90) }),
  ] as ReturnType<typeof agents>;
};
/** The same agents, with one tree in a second project. */
export const agentsOfTwoProjects = () => everyAgent().map(agent => agent.id === "t-plan" || agent.id === "t-data" ? { ...agent, workspaceId: "w4" } : agent);
export const manyAgents = (count: number) => Array.from({ length: count }, (_, index) => agentOf(`many-${index}`, `${people[index % people.length]![1]} ${index + 1}`, people[index % people.length]![3], people[index % people.length]![4], index % 3 ? "idle" : "running",
  index % 8 ? { parentAgentId: `many-${index % 8 < 5 ? index - index % 8 : index - 4}` } : {})) as ReturnType<typeof agents>;
export const agents = (count: number) => people.slice(0, count).map(([id, name, , provider, model], index) => agentOf(`agent-${id}`, name, provider, model, statuses[index] === "running" ? "running" : "idle", {
  labels: { "paseo-agent-team.team": "checkout-release", "paseo-agent-team.member": id, ...(id === "lead" && { "workspace-agents": "orchestrator" }) },
  ...(id === "mobile" && { requiresAttention: true, attentionReason: "permission" }) }));

const request: Record<string, string> = { lead: "Prepare the release notes for the new checkout and ask everybody for open points.", backend: "Move the card token out of the request address." };
/** Only what the plugin's client calls. A missing part fails loudly in the picture's report. */
export function paseo(options: { agents?: ReturnType<typeof agents>; timeline?: (agentId: string) => unknown[]; workspaces?: Json[]; archiveFails?: boolean } = {}) {
  const off = () => {};
  const list = options.agents ?? [];
  const timeline = (id: string) => {
    const text = request[id.replace("agent-", "")];
    const entries = options.timeline?.(id) ?? (text ? [{ seqStart: 1, seqEnd: 1, seq: 1, timestamp: isoAgo(25), item: { type: "user_message", text, messageId: `m-${id}` } }] : []);
    return { agentId: id, epoch: "1", entries, startCursor: null, endCursor: { epoch: "1", seq: entries.length }, hasOlder: false, hasNewer: false };
  };
  const subscription = { release: async () => {} };
  return {
    agents: {
      subscribe: () => off, list: async (query?: { filter?: { includeArchived?: boolean } }) => ({ entries: list.filter(agent => !agent.archivedAt || query?.filter?.includeArchived).map(agent => ({ agent })), subscription, pageInfo: { hasMore: false } }),
      ref: (id: string) => ({ archive: async () => { if (options.archiveFails) throw new Error("The host did not answer."); }, timeline: { refetch: async () => timeline(id), subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) } }),
    },
    workspaces: { subscribe: () => off, list: async () => ({ entries: options.workspaces ?? [{ id: "wks_bench", title: "Checkout release", name: "Checkout release", projectId: "proj-shop" }], subscription }) },
    projects: { subscribe: () => off },
    providers: { subscribe: () => off, snapshot: async () => ({ entries: providers }), listFeatures: async () => ({ provider: "claude", requestId: "f", fetchedAt: isoAgo(1), error: null, features: [] }) },
    observeEvents: () => ({ subscribe: () => {}, release: async () => {} }),
  };
}

/** Twelve projects, the first ones with a swarm, and names that need much room. */
export const manyProjects = (swarms = 5): Projects => ["storefront", "billing-api", "handbook", "mobile-app", "warehouse-forecasting-and-replenishment", "search", "identity", "partner-portal", "analytics", "design-system", "support-tools", "infrastructure"].map((name, index) => ({
  id: `proj-${index}`, name, root: `/home/dev/projects/${index % 3 ? "" : "services/internal/europe/"}${name}`, errors: [], workspaces: [{ id: index ? `w${index}` : "wks_bench", title: "Main" }],
  teams: index >= swarms ? [] : [{ file: `.agents/swarms/${name}.yaml`, goal: index === 1 ? "" : "Keep the old flow until the error rate is proven lower, and write down every decision so that the next release can be planned without asking again who decided what.",
    orchestratorWorkspace: index === 4 ? "Quarterly forecasting, replenishment and supplier communication overhaul" : `Release ${index + 1}`, workspaceId: index ? `w${index}` : "wks_bench", roles: 4, members: 4 + index }],
}));
export function projects(kind: "several" | "warning" = "several"): Projects {
  const swarm = (file: string, goal: string, title: string, workspaceId: string | null, members: number) => ({ file: `.agents/swarms/${file}.yaml`, goal, orchestratorWorkspace: title, workspaceId, roles: Math.min(members, 5), members });
  return [
    { id: "proj-shop", name: "storefront", root: "/home/dev/projects/storefront", errors: [], workspaces: [{ id: "wks_bench", title: "Checkout release" }, { id: "w2", title: "Search relevance" }, { id: "w3", title: "Spring cleaning" }],
      teams: [swarm("checkout-release", "Ship the new checkout with saved payment methods. Keep the old flow until the error rate is proven lower.", "Checkout release", "wks_bench", 8),
        swarm("search-relevance", "Better ranking for short queries", "Search relevance", "w2", 4)] },
    { id: "proj-api", name: "billing-api", root: "/home/dev/projects/services/internal/billing-api", workspaces: [{ id: "w4", title: "Invoice export" }],
      errors: kind === "warning" ? [".agents/swarms/tax-rules.yaml: members.2.roleId: unknown role"] : [],
      ...(kind === "warning" && { bindingWarnings: ["/home/dev/projects/services/internal/billing-api/.agents/.runtime/paseo-agent-swarm/invoice-export.json"] }),
      teams: [swarm("invoice-export", "Export invoices in the format of the tax office", "Invoice export", kind === "warning" ? null : "w4", 3)] },
    { id: "proj-docs", name: "handbook", root: "/home/dev/projects/handbook", errors: [], workspaces: [{ id: "w5", title: "Main" }], teams: [] },
    { id: "proj-mobile", name: "mobile-app", root: "/home/dev/projects/mobile-app", errors: [], workspaces: [], teams: [] },
  ];
}
