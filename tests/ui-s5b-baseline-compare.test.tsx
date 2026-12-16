// @vitest-environment jsdom
/// <reference lib="dom" />
// UI-S5b baseline comparison: fixed inputs from ui/s5b/baseline-98be4ea.json (S5a product tree fa5d56c9) on the S5b UI.
// Every request and payload stays equal (except the approved questions before Stop, Discard and Archive); approved label/layout changes follow spec 1.18.
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessibilityInfo } from "react-native";
import { mockComposers, mockPaseo, mockRpc, mockSettings, renderClient, translate } from "./helpers/render-client";
import { StewardPanel } from "../client/StewardPanel";
import { SwarmProposals } from "../client/SwarmProposals";
import { TeamHeaderPopover } from "../client/TeamHeaderButton";
import { TeamScreen } from "../client/TeamScreen";
import { AgentDashboardView, DEFAULT_STATE, useDashboardData, type DashboardState } from "../client/AgentDashboard";
import { InfoTipHost } from "../client/InfoTipHost";
import { KitProvider, type KitColors } from "../client/kit/theme";
import { en } from "../shared/messages";

vi.setConfig({ testTimeout: 30000 });

const colors: KitColors = {
  surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#18181b", foregroundMuted: "#71717a",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#16a34a", statusWarning: "#d97706", statusDanger: "#dc2626",
};
const t = translate;
const calls: Array<{ name: string; input: unknown }> = [];
const answers = new Map<string, unknown>();
const shown = (ui: React.ReactElement, compact = false) => renderClient(<KitProvider colors={colors} compact={compact}><InfoTipHost>{ui}</InfoTipHost></KitProvider>);
const initPaseo = (overrides: object = {}) => {
  mockPaseo.mockReturnValue({
    agents: { subscribe: () => () => {}, list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }),
      ref: () => ({ timeline: { refetch: async () => ({ entries: [] }), subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) }, archive: async () => ({}) }) },
    projects: { subscribe: () => () => {} }, workspaces: { subscribe: () => () => {}, list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }) },
    providers: { subscribe: () => () => {}, snapshot: async () => ({ entries: [{ provider: "test", label: "Test", enabled: true, status: "ready", modes: [{ id: "auto", label: "Auto" }], models: [{ id: "m", label: "Model M", isSelectable: true }] }] }),
      listFeatures: async () => ({ provider: "test/m", requestId: "f", fetchedAt: "", error: null, features: [] }) },
    observeEvents: () => ({ subscribe: () => {}, release: () => {} }), composers: () => [], ...overrides,
  });
};
const setupRpc = (map: Record<string, unknown> = {}) => {
  calls.length = 0;
  answers.clear();
  for (const [key, value] of Object.entries(map)) answers.set(key, value);
  mockRpc.mockImplementation(async (name, input) => {
    calls.push({ name, input: JSON.parse(JSON.stringify(input ?? null)) });
    if (answers.has(name)) {
      const found = answers.get(name);
      return typeof found === "function" ? (found as (input: unknown) => unknown)(input) : found;
    }
    if (name === "research.steward.read") return { steward: null, change: null };
    if (name === "research.steward.stop") return { warnings: [] };
    throw new Error(`Unexpected RPC ${name}`);
  });
};
const callsOf = (name: string) => calls.filter(call => call.name === name).map(call => call.input);
const attrs = (el: Element) => ({ label: el.getAttribute("aria-label"), disabled: el.getAttribute("aria-disabled"), selected: el.getAttribute("aria-selected"), expanded: el.getAttribute("aria-expanded") });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const waitFetched = async (view: ReturnType<typeof renderClient>) => { await waitFor(() => expect(view.queryClient.isFetching()).toBe(0)); };

beforeEach(() => {
  calls.length = 0;
  mockRpc.mockReset(); mockPaseo.mockReset(); mockSettings.mockReset(); mockComposers.mockReset(); mockComposers.mockReturnValue([]);
  initPaseo();
  mockSettings.mockReturnValue({ status: "ready", values: { launch: { provider: "test", model: "m", modeId: "auto" } }, revision: "1", saving: false, saveError: null, save: vi.fn(async () => true), reset: async () => true, reload: async () => {} });
  vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);
});
afterEach(() => vi.restoreAllMocks());

describe("UI-S5b baseline compare: Steward", () => {
  const change = {
    revision: 4, editedBy: "steward", updatedAt: "2026-12-15T10:00:00.000Z", summary: "Add a tester role", rationale: "The user asked for tests.",
    file: ".agents/swarms/demo.yaml", currentDefinitionText: "name: old\nline: removed\nsame", definitionText: "name: new\nline: added\nsame",
    files: [{ path: "prompts/test.md", text: "New prompt", current: null }, { path: "prompts/old.md", text: "Changed new", current: "Changed old" }],
    outline: [
      { kind: "added", subject: "role", id: "tester", detail: "Tester role" },
      { kind: "changed", subject: "member", id: "coder", detail: "launch changed" },
      { kind: "removed", subject: "orchestrator", id: "old" },
      { kind: "backup", subject: "backup", id: "coder", backup: { launch: { provider: "test", model: "m" }, when: { failure: { usageLimitOver: 180 }, quota: { remainingAtMost: 10 } } }, allowsMore: true },
    ],
    issues: ["Issue one", "Issue two"], stale: true,
  };
  it("keeps read/start/save/open/stop requests and disabled conditions, with Stop behind the approved question", async () => {
    // No launch: Start disabled, read {workspaceId}.
    setupRpc({});
    mockSettings.mockReturnValue({ status: "ready", values: {}, revision: "1", saving: false, saveError: null, save: vi.fn(async () => true), reset: async () => true, reload: async () => {} });
    let view = shown(<StewardPanel workspaceId="wks" cwd="/project" onOpenAgent={vi.fn()} onApplied={vi.fn()} />);
    await screen.findByText(t("steward.none"));
    await waitFetched(view);
    expect(button(t("steward.start")).getAttribute("aria-disabled")).toBe("true");
    expect(callsOf("research.steward.read")).toEqual([{ workspaceId: "wks" }]);
    view.unmount();
    // Valid launch: save then exact start payload, then open the returned conversation.
    const save = vi.fn(async () => true);
    mockSettings.mockReturnValue({ status: "ready", values: { launch: { provider: "test", model: "m", modeId: "auto" } }, revision: "1", saving: false, saveError: null, save, reset: async () => true, reload: async () => {} });
    setupRpc({ "research.steward.start": { agentId: "agent-steward" } });
    const open = vi.fn();
    view = shown(<StewardPanel workspaceId="wks" cwd="/project" onOpenAgent={open} onApplied={vi.fn()} />);
    await screen.findByText(t("steward.none"));
    await waitFetched(view);
    fireEvent.click(button(t("steward.start")));
    await waitFor(() => expect(callsOf("research.steward.start")).toEqual([{ workspaceId: "wks", launch: { provider: "test", model: "m", modeId: "auto" } }]));
    expect(save).toHaveBeenCalledWith({ launch: { provider: "test", model: "m", modeId: "auto" } }, "1");
    expect(open.mock.calls).toEqual([["agent-steward"]]);
    view.unmount();
    // Running: open conversation; Stop asks first and sends the baseline payload after confirm; warnings render.
    setupRpc({ "research.steward.read": { steward: { agentId: "agent-steward", status: "running", title: "Steward" }, change: null }, "research.steward.stop": { warnings: ["Could not archive the old session."] } });
    view = shown(<StewardPanel workspaceId="wks" cwd="/project" onOpenAgent={open} onApplied={vi.fn()} />);
    await screen.findByText(t("research.status.running"));
    await waitFetched(view);
    open.mockClear();
    fireEvent.click(button(t("steward.open")));
    expect(open).toHaveBeenCalledWith("agent-steward");
    fireEvent.click(button(t("steward.stop")));
    const dialog = await screen.findByRole("dialog", { name: t("steward.stopTitle") });
    expect(callsOf("research.steward.stop")).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: t("steward.stop") }));
    await waitFor(() => expect(callsOf("research.steward.stop")).toEqual([{ workspaceId: "wks" }]));
    expect(await screen.findByText("Could not archive the old session.")).toBeDefined();
  });
  it("keeps every change value, condition and edit/approve/discard payload, with Discard behind the approved question", async () => {
    setupRpc({
      "research.steward.read": { steward: { agentId: "agent-steward", status: "running", title: "Steward" }, change },
      "research.steward.change.edit": { revision: 5 },
      "research.steward.change.approve": { workspaceId: "wks", orchestratorAgentId: "a", file: ".agents/swarms/demo.yaml" },
      "research.steward.change.discard": {},
    });
    const view = shown(<StewardPanel workspaceId="wks" cwd="/project" onOpenAgent={vi.fn()} onApplied={vi.fn()} />);
    await screen.findByText(t("steward.change", { revision: 4 }));
    await waitFetched(view);
    const body = document.body.textContent ?? "";
    for (const baselineText of [
      t("steward.change", { revision: 4 }), "Add a tester role", "The user asked for tests.", t("steward.bySteward"),
      new Date(change.updatedAt).toLocaleString(), t("steward.stale"), t("steward.issues"), "Issue one", "Issue two",
      t("steward.added"), t("steward.changed"), t("steward.removed"), "Role", "tester", "Tester role", "Member", "coder", "launch changed",
      "Orchestrator", "old", "Backup launch", "After a usage limit, if the reset is later than 180; remaining quota at most 10%",
      t("backup.allowsMore"), t("steward.newFile"), t("steward.refine"),
    ]) expect(body, baselineText).toContain(baselineText);
    expect(button(t("steward.approve")).getAttribute("aria-disabled")).toBe("true");
    expect(button(t("steward.edit")).getAttribute("aria-disabled")).not.toBe("true");
    expect(button(t("steward.discard")).getAttribute("aria-disabled")).not.toBe("true");
    // Edit: same baseline payload including untouched files; cancel restores.
    fireEvent.click(button(t("steward.edit")));
    const def = screen.getByRole("textbox", { name: t("steward.definition", { file: change.file }) });
    fireEvent.change(def, { target: { value: "edited definition text" } });
    fireEvent.change(screen.getByRole("textbox", { name: "prompts/test.md" }), { target: { value: "Edited prompt" } });
    fireEvent.click(button(t("steward.saveEdits")));
    await waitFor(() => expect(callsOf("research.steward.change.edit")).toEqual([{
      workspaceId: "wks", revision: 4, definitionText: "edited definition text",
      files: [{ path: "prompts/test.md", text: "Edited prompt" }, { path: "prompts/old.md", text: "Changed new" }],
    }]));
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    fireEvent.click(button(t("steward.edit")));
    fireEvent.change(screen.getByRole("textbox", { name: "prompts/old.md" }), { target: { value: "Temp" } });
    fireEvent.click(button(t("steward.cancelEdit")));
    expect(screen.queryByDisplayValue("Temp")).toBeNull();
    // Discard: question first; cancel sends nothing; confirm sends the baseline payload.
    fireEvent.click(button(t("steward.discard")));
    const discardDialog = await screen.findByRole("dialog", { name: t("steward.discardTitle", { revision: 4 }) });
    fireEvent.click(within(discardDialog).getByRole("button", { name: t("review.cancel") }));
    expect(callsOf("research.steward.change.discard")).toEqual([]);
    fireEvent.click(button(t("steward.discard")));
    fireEvent.click(within(await screen.findByRole("dialog", { name: t("steward.discardTitle", { revision: 4 }) })).getByRole("button", { name: t("steward.discard") }));
    await waitFor(() => expect(callsOf("research.steward.change.discard")).toEqual([{ workspaceId: "wks", revision: 4 }]));
    view.unmount();
    // Valid change: Approve sends the baseline payload.
    setupRpc({
      "research.steward.read": { steward: { agentId: "agent-steward", status: "running", title: "Steward" }, change: { ...change, stale: false, issues: [] } },
      "research.steward.change.approve": { workspaceId: "wks", orchestratorAgentId: "a", file: ".agents/swarms/demo.yaml" },
    });
    shown(<StewardPanel workspaceId="wks" cwd="/project" onOpenAgent={vi.fn()} onApplied={vi.fn()} />);
    await screen.findByText(t("steward.change", { revision: 4 }));
    fireEvent.click(button(t("steward.approve")));
    await waitFor(() => expect(callsOf("research.steward.change.approve")).toEqual([{ workspaceId: "wks", revision: 4 }]));
  });
});

describe("UI-S5b baseline compare: Proposals", () => {
  const entry = (modelId: string, provider: string, model: string, extra: object = {}) => ({
    modelId, displayName: `Model ${modelId}`, vendor: "Vendor", verifiedAt: "2026-12-01", costTier: { value: 2, basis: "cited", sourceIndexes: [0] },
    speedTier: { value: 3, basis: "inferred" }, contextWindowTokens: { value: 200000, basis: "cited", sourceIndexes: [0] }, maxOutputTokens: { value: 64000, basis: "cited", sourceIndexes: [0] },
    routes: [{ provider, model, costTier: { value: 4, basis: "cited", sourceIndexes: [0] } }],
    strengths: ["fast", "cheap"], weaknesses: ["short context"], thinkingNotes: "Good for review", notes: "Note text",
    sources: [{ title: "Benchmark page", url: "https://example.com/bench", publishedAt: "2026-11-20" }], ...extra,
  });
  const proposal = (status: string, id = "11111111-1111-4111-8111-111111111111") => ({
    kind: "model-guide", id, createdAt: "2026-12-15T10:00:00.000Z", fromMemberId: "lead", fromAgentId: "agent-lead", baseline: "a".repeat(64), schemaVersion: 3, status, issues: [],
    changes: [
      { kind: "added", after: entry("model-added", "test", "added") },
      { kind: "changed", before: entry("model-changed", "old", "m1"), after: entry("model-changed", "new", "m2") },
      { kind: "removed", before: entry("model-removed", "old", "m3") },
    ],
    resolvedConflicts: [{ modelId: "model-added", rows: [entry("model-added", "test", "added"), entry("model-added", "alt", "added2")] }],
    settingsChange: {
      before: { staleAfterDays: 90, ignoredRoutes: [{ provider: "old", model: "x", reason: "old reason" }] },
      after: { staleAfterDays: 120, ignoredRoutes: [{ provider: "new", model: "y", reason: "new reason" }] },
    },
  });
  it("keeps every proposal value, request and condition from the baseline; stale/outdated, error mapping, conflicts and empty", async () => {
    setupRpc({
      "research.proposals": { proposals: [proposal("pending")], migrationConflicts: [{ modelId: "conflict-model", rows: [entry("conflict-model", "legacy", "v1"), entry("conflict-model", "legacy2", "v2")] }] },
      "research.model-guide.review": { status: "approved" },
    });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.pending"));
    const body = document.body.textContent ?? "";
    for (const baselineText of [
      t("modelGuide.pending"), "Added", "model-added", "Changed", "model-changed", "Removed", "model-removed",
      "model-changed", "old/m1", "new/m2", "Route overrides", "Cost tier", "2 / 5", "4 / 5", "Speed tier", "3 / 5",
      "Context window", "200000 tokens", "Maximum output", "64000 tokens", "Reviewed", "2026-12-01", "Verified", "Inferred", "Cited",
      "fast, cheap", "short context", "Thinking", "Good for review", "Note text", "Sources", "Benchmark page", "2026-11-20",
      "Conflicting legacy model entries", "conflict-model", "Legacy model entries this proposal resolves", "old/x", "old reason", "new/y", "new reason",
      "Stale after 90 days", "Stale after 120 days", "Ignored routes (1)",
    ]) expect(body, baselineText).toContain(baselineText);
    expect(callsOf("research.proposals")).toEqual([{ workspaceId: "wks" }]);
    fireEvent.click(button(t("modelGuide.approve")));
    await waitFor(() => expect(callsOf("research.model-guide.review")).toEqual([{ workspaceId: "wks", proposalId: "11111111-1111-4111-8111-111111111111", decision: "approve" }]));
    expect(await screen.findByText(t("modelGuide.approved"))).toBeDefined();
    cleanup();
    setupRpc({ "research.proposals": { proposals: [proposal("stale", "22222222-2222-4222-8222-222222222222")], migrationConflicts: [] }, "research.model-guide.review": { status: "rejected" } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.outdated"));
    expect(screen.getByText(t("modelGuide.stale"))).toBeDefined();
    expect(screen.queryByRole("button", { name: t("modelGuide.approve") })).toBeNull();
    fireEvent.click(button(t("modelGuide.reject")));
    await waitFor(() => expect(callsOf("research.model-guide.review")).toEqual([{ workspaceId: "wks", proposalId: "22222222-2222-4222-8222-222222222222", decision: "reject" }]));
    cleanup();
    setupRpc({ "research.proposals": { proposals: [proposal("needs-resubmission", "33333333-3333-4333-8333-333333333333")], migrationConflicts: [] } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.legacy"));
    expect(screen.queryByRole("button", { name: t("modelGuide.approve") })).toBeNull();
    expect(button(t("modelGuide.reject"))).toBeDefined();
    cleanup();
    setupRpc({ "research.proposals": { proposals: [proposal("pending", "44444444-4444-4444-8444-444444444444")], migrationConflicts: [] }, "research.model-guide.review": () => { throw new Error("changed since proposal"); } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.pending"));
    fireEvent.click(button(t("modelGuide.approve")));
    expect(await screen.findByText(t("modelGuide.stale"))).toBeDefined();
    cleanup();
    setupRpc({ "research.proposals": { proposals: [], migrationConflicts: [] } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    expect(await screen.findByText(t("proposals.empty"))).toBeDefined();
    const emptyText = document.body.textContent ?? "";
    for (const key of ["emptyHow", "emptyGuide", "emptySpawn", "emptySteward"] as const) expect(emptyText).toContain(t(`proposals.${key}`));
  });
});

describe("UI-S5b baseline compare: popover", () => {
  it("keeps title/count/rows/Current/disabled and the exact focus/openPanel targets; Swarm settings replaces the old small button row", async () => {
    const team = { id: "research", workspace: "Demo", orchestratorMemberId: "lead", roles: [{ id: "anchor", name: "Anchor" }], members: [
      { id: "lead", name: "Lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } },
      { id: "coder-a", name: "Ada", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } },
      { id: "coder-b", name: "Bob", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } },
    ] };
    const focus = vi.fn(async () => {});
    const otherFocus = vi.fn();
    const focusedComposer = { focus };
    mockComposers.mockReturnValue([focusedComposer]);
    const client = { composers: (args: { agentId: string }) => args.agentId === "agent-lead" ? [focusedComposer] : [{ focus: otherFocus }], openPanel: vi.fn() } as any;
    initPaseo({ composers: (args: { agentId: string }) => args.agentId === "agent-lead" ? [focusedComposer] : [{ focus: otherFocus }] });
    setupRpc({ "research.read": {
      project: { id: "prj", name: "Demo", root: "/project" }, workspace: "Demo", file: null, team, teamIdEditable: false, profiles: [], bindings: {}, identities: {},
      members: [
        { id: "lead", agentId: "agent-lead", status: "running", pending: false, error: null, sessionSettings: null, settingsChanged: false },
        { id: "coder-a", agentId: "agent-a", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
        { id: "coder-b", agentId: null, status: "missing", pending: false, error: null, sessionSettings: null, settingsChanged: false },
      ], errors: [], generatedMembers: [], dismissedHints: [],
    } });
    const close = vi.fn();
    renderClient(<TeamHeaderPopover {...({ client, close, workspaceId: "wks", context: "workspace", theme: { colors }, layout: { compact: false }, params: {} } as any)} />);
    await screen.findByText("Demo");
    expect(screen.getByText("3 members")).toBeDefined();
    expect(callsOf("research.read")).toEqual([{ workspaceId: "wks" }]);
    // Baseline rows: Lead Orchestrator Working Current; Ada Anchor Idle; Bob Anchor Not started disabled.
    const lead = button("Lead, Orchestrator, Working, Current");
    expect(attrs(lead).selected).toBe("true");
    expect(button("Ada, Anchor, Idle")).toBeDefined();
    const bob = button("Bob, Anchor, Not started");
    expect(attrs(bob).disabled).toBe("true");
    // Approved old-new: both quick rows with chevrons; Swarm settings opens the same "team" panel.
    expect(button(t("dashboardTitle"))).toBeDefined();
    expect(button(t("research.ui.openConfiguration"))).toBeDefined();
    fireEvent.click(lead);
    expect(close).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
    fireEvent.click(bob);
    expect(close).toHaveBeenCalledTimes(1);
    fireEvent.click(button(t("dashboardTitle")));
    fireEvent.click(button(t("research.ui.openConfiguration")));
    expect(client.openPanel.mock.calls).toEqual([["agent-dashboard", { workspaceId: "wks" }], ["team", { workspaceId: "wks" }]]);
    expect(close).toHaveBeenCalledTimes(3);
  });
});

describe("UI-S5b baseline compare: All agents", () => {
  const archiveCalls: string[] = [];
  const agents = () => [
    { id: "a-lead", workspaceId: "w1", provider: "test", model: "m", title: "Release Lead", status: "running", labels: { "paseo-agent-team.team": "research", role: "Anchor" }, archivedAt: null, createdAt: "2026-12-15T09:00:00.000Z" },
    { id: "a-worker", workspaceId: "w1", provider: "test", model: "m", title: "Backend Engineer", status: "idle", labels: { "paseo.parent-agent-id": "a-lead", role: "Coder" }, archivedAt: null, createdAt: "2026-12-15T09:10:00.000Z" },
    { id: "a-error", workspaceId: "w1", provider: "test", model: "m", title: "Broken Agent", status: "error", labels: { "paseo.parent-agent-id": "a-lead", role: "Tester" }, archivedAt: null, createdAt: "2026-12-15T09:20:00.000Z" },
    { id: "a-closed", workspaceId: "w1", provider: "test", model: "m", title: "Closed Agent", status: "closed", labels: { "paseo.parent-agent-id": "a-lead", role: "Coder" }, archivedAt: "2026-12-15T09:30:00.000Z", createdAt: "2026-12-15T09:25:00.000Z" },
    { id: "a-solo", workspaceId: "w1", provider: "test", model: "m", title: "Solo Worker", status: "idle", labels: {}, archivedAt: null, createdAt: "2026-12-15T09:40:00.000Z" },
  ].map(agent => ({ agent }));
  const timestamps = [{ seqStart: 1, timestamp: "2026-12-15T09:05:00.000Z", item: { type: "tool_call", callId: "sub-1", name: "agent", status: "completed", detail: { type: "sub_agent", subAgentType: "explore", description: "Provider Subagent One" } } }];
  it("keeps the baseline trees/order/filters/densities/hide/archive/open actions and requests", async () => {
    archiveCalls.length = 0;
    const subscription = { release: async () => {} }, none = () => () => {};
    mockPaseo.mockReturnValue({
      projects: { subscribe: none },
      workspaces: { subscribe: none, list: async () => ({ entries: [{ id: "w1", title: "Alpha" }], pageInfo: { hasMore: false }, subscription }) },
      agents: { subscribe: none, list: async () => ({ entries: agents(), pageInfo: { hasMore: false }, subscription }),
        ref: (id: string) => ({ timeline: { refetch: async () => ({ entries: id === "a-lead" ? timestamps : [] }), subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) }, archive: async () => { archiveCalls.push(id); return {}; } }) },
      providers: { subscribe: none, snapshot: async () => ({ entries: [{ provider: "test", label: "Test", enabled: true, status: "ready", modes: [{ id: "auto", label: "Auto" }], models: [{ id: "m", label: "Model M", isSelectable: true }] }] }), listFeatures: async () => ({ features: [], error: null }) },
      observeEvents: () => ({ subscribe: () => {}, release: async () => {} }),
    });
    setupRpc({
      "team.projects": [{ id: "shop", name: "shop", root: "/project", workspaces: [{ id: "w1", title: "Alpha" }], teams: [{ file: ".agents/swarms/alpha.yaml", orchestratorWorkspace: "Alpha", workspaceId: "w1", roles: 1, members: 3 }], errors: [] }],
      "research.create-draft.list": { drafts: [], staleDrafts: [], warnings: [] },
    });
    const openAgent = vi.fn();
    renderClient(<TeamScreen theme={{ colors }} host={{ id: "host", label: "Host" }} layout={{ compact: false, platform: "web" } as any} params={{} as any} navigation={{ openAgent, openWorkspace: vi.fn() } as any} openTeamPanel={vi.fn()} openPanel={vi.fn()} />);
    fireEvent.click(await screen.findByRole("tab", { name: /^All agents/ }));
    await screen.findByText("Release Lead");
    await waitFor(() => expect(screen.getAllByRole("tab").map(el => el.textContent)).toEqual(["Swarms", "All agents 4", "All 2", "Working 1", "Awaiting 1", "Idle 2"]));
    const densityButton = () => screen.getByRole("button", { name: new RegExp(`^${t("density.label")}:`) });
    const cardLabels = () => screen.queryAllByLabelText(/^(Release Lead|Backend Engineer|Broken Agent|Closed Agent|Solo Worker|Provider Subagent One)(,|$)/).map(el => (el.getAttribute("aria-label") ?? "").split(",")[0]!);
    const baseline = {
      normal: ["Release Lead", "Provider Subagent One", "Backend Engineer", "Broken Agent", "Solo Worker"],
      brief: ["Release Lead", "Backend Engineer", "Broken Agent", "Solo Worker"],
      detailed: ["Release Lead", "Provider Subagent One", "Backend Engineer", "Broken Agent", "Solo Worker"],
      working: ["Release Lead", "Provider Subagent One", "Backend Engineer", "Broken Agent"],
      idle: ["Release Lead", "Provider Subagent One", "Backend Engineer", "Broken Agent", "Solo Worker"],
    };
    expect(cardLabels()).toEqual(baseline.normal);
    expect(screen.queryByRole("button", { name: t("subagentCount", { count: 1 }) })).not.toBeNull();
    // Brief has the +1 fold; opening it shows the provider subagent as in the baseline.
    fireEvent.click(densityButton());
    fireEvent.click((await screen.findAllByRole("menuitemradio")).find(el => el.textContent === t("density.brief"))!);
    await waitFor(() => expect(densityButton().textContent).toBe(`${t("density.label")}: ${t("density.brief")}`));
    expect(cardLabels()).toEqual(baseline.brief);
    const toggle = button(t("subagentCount", { count: 1 }));
    expect(toggle.textContent).toContain("+1");
    expect(attrs(toggle).expanded).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => expect(cardLabels()).toContain("Provider Subagent One"));
    // Filters same card sets.
    fireEvent.click(screen.getByRole("tab", { name: /^Working/ }));
    await waitFor(() => expect(cardLabels()).toEqual(baseline.working));
    fireEvent.click(screen.getByRole("tab", { name: /^Idle/ }));
    await waitFor(() => expect(cardLabels()).toEqual(baseline.idle));
    fireEvent.click(screen.getAllByRole("tab").find(el => /^All \d+$/.test(el.textContent ?? ""))!);
    await waitFor(() => expect(cardLabels()).toEqual(baseline.idle));
    // Detailed returns the open subagent list.
    fireEvent.click(densityButton());
    fireEvent.click((await screen.findAllByRole("menuitemradio")).find(el => el.textContent === t("density.detailed"))!);
    await waitFor(() => expect(cardLabels()).toEqual(baseline.detailed));
    // Show closed reveals Closed Agent; hide it from this list, restore hidden appears.
    fireEvent.click(screen.getByRole("switch", { name: t("showClosed") }));
    expect(await screen.findByLabelText(`Closed Agent, ${t("agentArchived")}, m`)).toBeDefined();
    fireEvent.click(button(t("screen.actionsFor", { name: "Closed Agent" })));
    fireEvent.click(await screen.findByRole("menuitem", { name: t("hideAgent") }));
    await waitFor(() => expect(button(t("restoreHidden", { count: 1 }))).toBeDefined());
    expect(cardLabels()).not.toContain("Closed Agent");
    // Archive conversation asks first, then calls the same Paseo archive request; failure shows on the card.
    fireEvent.click(button(t("screen.actionsFor", { name: "Broken Agent" })));
    fireEvent.click(await screen.findByRole("menuitem", { name: t("archiveAgent") }));
    const dialog = await screen.findByRole("dialog", { name: t("archiveTitle", { name: "Broken Agent" }) });
    fireEvent.click(within(dialog).getByRole("button", { name: t("review.cancel") }));
    expect(archiveCalls).toEqual([]);
    fireEvent.click(button(t("screen.actionsFor", { name: "Broken Agent" })));
    fireEvent.click(await screen.findByRole("menuitem", { name: t("archiveAgent") }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: t("archiveTitle", { name: "Broken Agent" }) })).getByRole("button", { name: t("archiveAgent") }));
    await waitFor(() => expect(archiveCalls).toEqual(["a-error"]));
    // Pressing a tree card opens the same agent.
    fireEvent.click(button("Release Lead, Working, m"));
    expect(openAgent.mock.calls).toEqual([[{ agentId: "a-lead" }]]);
    // Solo agents heading sentence case as before.
    expect(screen.getByRole("heading", { name: t("soloAgents") })).toBeDefined();
  });
});
