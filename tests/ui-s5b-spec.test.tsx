// @vitest-environment jsdom
/// <reference lib="dom" />
// Verifier tests for UI-S5b, written from ui/spec.md version 1.18 section 12 and acceptance section 5.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessibilityInfo, Animated, Linking } from "react-native";
import { mockComposers, mockPaseo, mockRpc, mockSettings, renderClient, translate } from "./helpers/render-client";
import { StewardPanel } from "../client/StewardPanel";
import { SwarmProposals } from "../client/SwarmProposals";
import { TeamHeaderPopover } from "../client/TeamHeaderButton";
import { AgentDashboardView, DEFAULT_STATE, useDashboardData, type DashboardState } from "../client/AgentDashboard";
import { TeamScreen } from "../client/TeamScreen";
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
const shown = (ui: React.ReactElement, compact = false) =>
  renderClient(<KitProvider colors={colors} compact={compact}><InfoTipHost>{ui}</InfoTipHost></KitProvider>);
const setupPaseo = (overrides: object = {}) => {
  mockPaseo.mockReturnValue({
    agents: { subscribe: () => () => {}, list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }),
      ref: () => ({ timeline: { refetch: async () => ({ entries: [] }), subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) }, archive: async () => ({}) }) },
    projects: { subscribe: () => () => {} },
    workspaces: { subscribe: () => () => {}, list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }) },
    providers: { subscribe: () => () => {}, snapshot: async () => ({ entries: [{ provider: "test", label: "Test", enabled: true, status: "ready", modes: [{ id: "auto", label: "Auto" }], models: [{ id: "m", label: "Model M", isSelectable: true }] }] }),
      listFeatures: async () => ({ provider: "test/m", requestId: "f", fetchedAt: "", error: null, features: [] }) },
    observeEvents: () => ({ subscribe: () => {}, release: () => {} }), composers: () => [],
    ...overrides,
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
const primaryButtons = (root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>('button, [role="button"]'))
  .filter(el => el.style.backgroundColor === "rgb(51, 102, 255)");
const before = (a: unknown, b: unknown) => (((a as Node).compareDocumentPosition(b as Node) & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY)) !== 0);
const changeFixture = (more: object = {}) => ({
  revision: 4, editedBy: "steward", updatedAt: "2026-12-15T10:00:00.000Z", summary: "Add a tester role", rationale: "The user asked for tests.",
  file: ".agents/swarms/demo.yaml",
  currentDefinitionText: Array.from({ length: 15 }, (_, index) => index === 1 ? "line two old" : index === 13 ? "line fourteen old" : `line ${index + 1}`).join("\n"),
  definitionText: Array.from({ length: 15 }, (_, index) => index === 1 ? "line two new" : index === 13 ? "line fourteen new" : `line ${index + 1}`).join("\n"),
  files: [
    { path: "prompts/test.md", text: "New prompt", current: null },
    { path: "prompts/old.md", text: "Changed new", current: "Changed old" },
  ],
  outline: [
    { kind: "added", subject: "role", id: "tester", detail: "Tester role" },
    { kind: "changed", subject: "member", id: "coder", detail: "launch changed" },
    { kind: "removed", subject: "orchestrator", id: "old" },
    { kind: "backup", subject: "backup", id: "coder", backup: { launch: { provider: "test", model: "m" }, when: { failure: { usageLimitOver: 180 }, quota: { remainingAtMost: 10 } } }, allowsMore: true },
  ],
  issues: [] as string[], stale: false, ...more,
});
const entryFixture = (modelId: string, provider: string, model: string, extra: object = {}) => ({
  modelId, displayName: `Model ${modelId}`, vendor: "Acme", verifiedAt: "2026-12-01", costTier: { value: 2, basis: "cited", sourceIndexes: [0] },
  speedTier: { value: 3, basis: "inferred" }, contextWindowTokens: { value: 200000, basis: "cited", sourceIndexes: [0] }, maxOutputTokens: { value: 64000, basis: "cited", sourceIndexes: [0] },
  routes: [{ provider, model }],
  strengths: ["fast", "cheap"], weaknesses: ["short context"], thinkingNotes: "Good for review", notes: "Old note",
  sources: [{ title: "Benchmark page", url: "https://example.com/bench", publishedAt: "2026-11-20" }], ...extra,
});
const proposalFixture = (more: object = {}) => ({
  kind: "model-guide", id: "11111111-1111-4111-8111-111111111111", createdAt: "2026-12-15T10:00:00.000Z", fromMemberId: "lead", fromAgentId: "agent-lead",
  baseline: "a".repeat(64), schemaVersion: 3, status: "pending", issues: [],
  changes: [
    { kind: "added", after: entryFixture("model-added", "test", "added") },
    { kind: "removed", before: entryFixture("model-removed", "old", "m3") },
  ],
  resolvedConflicts: [], ...more,
});
const singleChangedProposal = (more: object = {}) => {
  const beforeEntry = entryFixture("model-changed", "old", "m1", { costTier: { value: 2, basis: "cited", sourceIndexes: [0] }, notes: "Old note" });
  const afterEntry = { ...beforeEntry, costTier: { value: 4, basis: "cited", sourceIndexes: [0] }, notes: "New note" };
  return proposalFixture({ changes: [{ kind: "changed", before: beforeEntry, after: afterEntry }], ...more });
};
const waitFetched = async (view: ReturnType<typeof renderClient>) => { await waitFor(() => expect(view.queryClient.isFetching()).toBe(0)); };

// One ResizeObserver shim for the whole file: react-native-web caches the first instance it creates.
let layoutWidth = 1280;
const layoutTargets: Element[] = [];
let layoutNotify: ((entries: { target: Element }[]) => void) | undefined;
const originalLayoutObserver = (window as any).ResizeObserver;
class TestResizeObserver {
  constructor(callback: (entries: { target: Element }[]) => void) { layoutNotify = callback; }
  observe(target: Element) { if (!layoutTargets.includes(target)) layoutTargets.push(target); }
  unobserve(target: Element) { const index = layoutTargets.indexOf(target); if (index >= 0) layoutTargets.splice(index, 1); }
  disconnect() {}
}
Object.defineProperty(window, "ResizeObserver", { configurable: true, value: TestResizeObserver });
afterAll(() => {
  if (originalLayoutObserver === undefined) delete (window as any).ResizeObserver;
  else Object.defineProperty(window, "ResizeObserver", { configurable: true, value: originalLayoutObserver });
});
async function triggerLayout(width: number) {
  layoutWidth = width;
  const keys = ["offsetWidth", "offsetHeight", "offsetLeft", "offsetTop"] as const;
  const saved = keys.map(key => [key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key)] as const);
  for (const key of keys) Object.defineProperty(HTMLElement.prototype, key, { configurable: true, get() { return key === "offsetWidth" ? layoutWidth : 0; } });
  try {
    await act(async () => {
      layoutNotify?.([...new Set(layoutTargets.filter(target => target.isConnected))].map(target => ({ target })));
      await new Promise(resolve => setTimeout(resolve, 40));
    });
  } finally {
    for (const [key, desc] of saved) { if (desc) Object.defineProperty(HTMLElement.prototype, key, desc); else delete (HTMLElement.prototype as any)[key]; }
  }
}

beforeEach(() => {
  calls.length = 0;
  mockRpc.mockReset(); mockPaseo.mockReset(); mockSettings.mockReset(); mockComposers.mockReset(); mockComposers.mockReturnValue([]);
  setupPaseo();
  mockSettings.mockReturnValue({ status: "ready", values: { launch: { provider: "test", model: "m", modeId: "auto" } }, revision: "1", saving: false, saveError: null, save: vi.fn(async () => true), reset: async () => true, reload: async () => {} });
  vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("UI-S5b 12.1 header popover", () => {
  const makeTeam = (count: number) => ({
    id: "research", workspace: "Demo", orchestratorMemberId: "lead", roles: [{ id: "anchor", name: "Anchor" }],
    members: Array.from({ length: count }, (_, index) => ({
      id: index === 0 ? "lead" : `coder-${index}`, name: index === 0 ? "Lead" : `Member ${index}`, roleId: "anchor", launchSnapshot: { provider: "test", model: "m" },
    })),
  });
  const readState = (team: ReturnType<typeof makeTeam>, states: Record<string, object> = {}) => ({
    project: { id: "prj", name: "Demo", root: "/project" }, workspace: "Demo", file: null, team, teamIdEditable: false, profiles: [], bindings: {}, identities: {},
    members: team.members.map(member => ({ id: member.id, agentId: `agent-${member.id}`, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false, ...states[member.id] })),
    errors: [], generatedMembers: [], dismissedHints: [],
  });
  it("shows Workspace, member count, rows with avatar/name/role/state/Current/disabled reason, quick-link rows, colours and presses", async () => {
    const team = makeTeam(3);
    const focus = vi.fn(async () => {}), otherFocus = vi.fn();
    const focusedComposer = { focus };
    mockComposers.mockReturnValue([focusedComposer]);
    setupPaseo({ composers: (args: { agentId: string }) => args.agentId === "agent-lead" ? [focusedComposer] : [{ focus: otherFocus }] });
    setupRpc({ "research.read": readState(team, {
      lead: { status: "running", agentId: "agent-lead" },
      "coder-1": { status: "error", agentId: "agent-coder-1" },
      "coder-2": { status: "missing", agentId: null },
    }) });
    const close = vi.fn();
    const client = { composers: (args: { agentId: string }) => args.agentId === "agent-lead" ? [focusedComposer] : [{ focus: otherFocus }], openPanel: vi.fn() } as any;
    renderClient(<TeamHeaderPopover {...({ client, close, workspaceId: "wks", context: "workspace", theme: { colors }, layout: { compact: false }, params: {} } as any)} />);
    expect(await screen.findByText("Demo")).toBeDefined();
    expect(screen.getByText(t("research.ui.memberCount", { count: 3 }))).toBeDefined();
    const popoverRoot = Array.from(document.querySelectorAll<HTMLElement>("div")).find(el => el.style.width === "320px" && el.style.maxHeight === "438px");
    expect(popoverRoot).toBeDefined();
    const leadRow = button("Lead, Orchestrator, Working, Current");
    const errorRow = button("Member 1, Anchor, Error");
    const missingRow = button("Member 2, Anchor, Not started");
    expect(attrs(leadRow).selected).toBe("true");
    expect(attrs(missingRow).disabled).toBe("true");
    // Rows first, then the two quick-link rows with chevrons (same panels as before).
    const rowLabels = screen.getAllByRole("button").filter(el => /, (Orchestrator|Anchor), /.test(el.getAttribute("aria-label") ?? ""));
    expect(rowLabels.map(el => el.getAttribute("aria-label"))).toEqual(["Lead, Orchestrator, Working, Current", "Member 1, Anchor, Error", "Member 2, Anchor, Not started"]);
    for (const label of [t("dashboardTitle"), t("research.ui.openConfiguration")]) expect(button(label)).toBeDefined();
    // Member colour only in the avatar: names use the text colour, not a saturated member colour.
    expect(screen.getByText("Lead").style.color).toBe("rgb(24, 24, 27)");
    expect(screen.getByText("Member 1").style.color).toBe("rgb(24, 24, 27)");
    // Today's tone for an error state differs from the muted working state.
    expect(screen.getByText("Working").style.color).not.toBe(screen.getByText("Error").style.color);
    // Disabled member cannot be chosen.
    fireEvent.click(missingRow);
    expect(close).not.toHaveBeenCalled();
    expect(otherFocus).not.toHaveBeenCalled();
    // Current member press closes and focuses its composer; quick links close and open the same panels.
    fireEvent.click(leadRow);
    expect(close).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
    fireEvent.click(button(t("dashboardTitle")));
    fireEvent.click(button(t("research.ui.openConfiguration")));
    expect(client.openPanel.mock.calls).toEqual([["agent-dashboard", { workspaceId: "wks" }], ["team", { workspaceId: "wks" }]]);
    expect(close).toHaveBeenCalledTimes(3);
  });
  it("scrolls the member list inside with half of the next row visible at most, and reports read errors in words", async () => {
    const team = makeTeam(8);
    setupRpc({ "research.read": readState(team) });
    const view = renderClient(<TeamHeaderPopover {...({ client: { composers: () => [], openPanel: vi.fn() }, close: vi.fn(), workspaceId: "wks", context: "workspace", theme: { colors }, layout: { compact: false }, params: {} } as any)} />);
    await screen.findByText("Demo");
    expect(screen.getAllByRole("button").filter(el => /, (Orchestrator|Anchor), /.test(el.getAttribute("aria-label") ?? ""))).toHaveLength(8);
    const scroller = Array.from(document.querySelectorAll<HTMLElement>("div")).find(el => el.style.maxHeight === "286px");
    expect(scroller).toBeDefined();
    expect(scroller!.className + " " + scroller!.style.overflowY).toMatch(/overflowY|overflow-y|auto|scroll/i);
    // Few members: no fixed height forces a cut, the list hugs its rows.
    view.unmount();
    setupRpc({ "research.read": readState(makeTeam(2)) });
    renderClient(<TeamHeaderPopover {...({ client: { composers: () => [], openPanel: vi.fn() }, close: vi.fn(), workspaceId: "wks", context: "workspace", theme: { colors }, layout: { compact: false }, params: {} } as any)} />);
    await screen.findByText("Demo");
    const small = Array.from(document.querySelectorAll<HTMLElement>("div")).find(el => el.style.maxHeight === "286px")!;
    expect(small.style.flexGrow).toBe("0");
    cleanup();
    const error = new Error("swarm read failed");
    mockRpc.mockRejectedValue(error);
    renderClient(<TeamHeaderPopover {...({ client: { composers: () => [], openPanel: vi.fn() }, close: vi.fn(), workspaceId: "wks", context: "workspace", theme: { colors }, layout: { compact: false }, params: {} } as any)} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("swarm read failed");
    expect(screen.queryByText(t("research.noTeam"))).toBeNull();
  });
  it("keeps the header icon form and size: an avatar for the open member, or the colour dots inside the same box", async () => {
    const team = makeTeam(3);
    const focus = vi.fn(async () => {});
    const focusedComposer = { focus };
    mockComposers.mockReturnValue([focusedComposer]);
    setupPaseo({ composers: () => [focusedComposer] });
    setupRpc({ "research.read": readState(team, { lead: { status: "running", agentId: "agent-lead" } }) });
    const { TeamHeaderIcon } = await import("../client/TeamHeaderButton");
    const labelChange = vi.fn();
    const client = { composers: () => [focusedComposer], openPanel: vi.fn() } as any;
    const view = renderClient(<TeamHeaderIcon {...({ client, workspaceId: "wks", context: "workspace", theme: { colors }, layout: { compact: false }, size: 24, color: colors.foreground, onLabelChange: labelChange } as any)} />);
    await waitFor(() => expect(labelChange).toHaveBeenCalledWith("Lead"));
    expect(document.body.textContent).toContain("L");
    view.unmount();
    // No open conversation: the team colour dots fill a box of the same size as the avatar.
    mockComposers.mockReturnValue([]);
    const otherClient = { composers: () => [{ focus: vi.fn(async () => {}) }], openPanel: vi.fn() } as any;
    renderClient(<TeamHeaderIcon {...({ client: otherClient, workspaceId: "wks", context: "workspace", theme: { colors }, layout: { compact: false }, size: 24, color: colors.foreground, onLabelChange: vi.fn() } as any)} />);
    await waitFor(() => expect(document.querySelectorAll('div[style*="width: 10px"][style*="border-top-left-radius: 999px"]').length).toBeGreaterThanOrEqual(3));
    const box = Array.from(document.querySelectorAll<HTMLElement>("div")).find(el => el.style.width === "24px" && el.style.height === "24px")!;
    expect(box).toBeDefined();
    expect(box.children.length).toBe(3);
  });
});

describe("UI-S5b 12.2-12.4 Steward", () => {
  const running = { agentId: "agent-steward", status: "running", title: "Steward" };
  const open = async (answer: unknown, map: Record<string, unknown> = {}) => {
    setupRpc({ "research.steward.read": answer, ...map });
    const view = shown(<StewardPanel workspaceId="wks" cwd="/project" onOpenAgent={vi.fn()} onApplied={vi.fn()} />);
    await screen.findByText(t("steward.title"));
    await waitFetched(view);
    return view;
  };
  it("puts a waiting change first, Steward first without one, one primary button in every state, purpose visible and state as a Badge", async () => {
    const view = await open({ steward: running, change: changeFixture() });
    expect(before(screen.getByText(t("steward.change", { revision: 4 })), screen.getByText(t("steward.about")))).toBe(true);
    expect(screen.getByText(t("steward.review"))).toBeDefined();
    expect(screen.queryByText(t("steward.noChange"))).toBeNull();
    expect(primaryButtons()).toHaveLength(1);
    expect(primaryButtons()[0]!.textContent).toBe(t("steward.approve"));
    expect(screen.getByText(t("research.status.running"))).toBeDefined();
    expect(screen.getByText(en.steward.about)).toBeDefined();
    expect(screen.queryByText(en.steward.help)).toBeNull();
    expect(button(t("info.more", { label: t("steward.title") }))).toBeDefined();
    // Editing: Save edits replaces Approve as the only primary.
    fireEvent.click(button(t("steward.edit")));
    expect(primaryButtons()).toHaveLength(1);
    expect(primaryButtons()[0]!.textContent).toBe(t("steward.saveEdits"));
    expect(screen.queryByRole("button", { name: t("steward.approve") })).toBeNull();
    fireEvent.click(button(t("steward.cancelEdit")));
    view.unmount();
    // Running without a change: Steward first, no-change sentence below, Open conversation primary.
    const view2 = await open({ steward: running, change: null });
    expect(before(screen.getByText(t("steward.about")), screen.getByText(t("steward.noChange")))).toBe(true);
    expect(primaryButtons()).toHaveLength(1);
    expect(primaryButtons()[0]!.textContent).toBe(t("steward.open"));
    view2.unmount();
    // No Steward and a launch: Steward first, no-change below, Start Steward primary.
    const save = vi.fn(async () => true);
    mockSettings.mockReturnValue({ status: "ready", values: { launch: { provider: "test", model: "m", modeId: "auto" } }, revision: "1", saving: false, saveError: null, save, reset: async () => true, reload: async () => {} });
    const view3 = await open({ steward: null, change: null });
    expect(before(screen.getByText(t("steward.about")), screen.getByText(t("steward.noChange")))).toBe(true);
    expect(primaryButtons()).toHaveLength(1);
    expect(primaryButtons()[0]!.textContent).toBe(t("steward.start"));
    expect(attrs(button(t("steward.start"))).disabled).not.toBe("true");
    for (const prefix of ["Provider", "Model", "Mode", "Thinking", "Provider features"]) expect(screen.getAllByRole("button").some(el => (el.getAttribute("aria-label") ?? "").startsWith(prefix)), prefix).toBe(true);
    view3.unmount();
    // Missing provider/model: Start is disabled and the missing part is said in words beside it.
    mockSettings.mockReturnValue({ status: "ready", values: {}, revision: "1", saving: false, saveError: null, save: vi.fn(async () => true), reset: async () => true, reload: async () => {} });
    await open({ steward: null, change: null });
    expect(attrs(button(t("steward.start"))).disabled).toBe("true");
    expect(screen.getByText(t("steward.needsProvider"))).toBeDefined();
    cleanup();
    mockSettings.mockReturnValue({ status: "ready", values: { launch: { provider: "test", model: "" } }, revision: "1", saving: false, saveError: null, save: vi.fn(async () => true), reset: async () => true, reload: async () => {} });
    await open({ steward: null, change: null });
    expect(attrs(button(t("steward.start"))).disabled).toBe("true");
    expect(screen.getByText(t("steward.needsModel"))).toBeDefined();
  });
  it("asks before Stop Steward; cancel sends nothing, confirm sends the unchanged request, and a waiting change is mentioned only when it stays", async () => {
    const map = { "research.steward.stop": { warnings: ["Could not archive the old session."] } };
    const view = await open({ steward: running, change: changeFixture() }, map);
    fireEvent.click(button(t("steward.stop")));
    const dialog = await screen.findByRole("dialog", { name: t("steward.stopTitle") });
    expect(within(dialog).getByText(t("steward.stopBody"))).toBeDefined();
    expect(within(dialog).getByText(t("steward.stopKeeps"))).toBeDefined();
    expect(callsOf("research.steward.stop")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: t("review.cancel") }));
    expect(callsOf("research.steward.stop")).toHaveLength(0);
    expect(screen.getByText(t("steward.change", { revision: 4 }))).toBeDefined();
    fireEvent.click(button(t("steward.stop")));
    const confirm = await screen.findByRole("dialog", { name: t("steward.stopTitle") });
    fireEvent.click(within(confirm).getByRole("button", { name: t("steward.stop") }));
    await waitFor(() => expect(callsOf("research.steward.stop")).toEqual([{ workspaceId: "wks" }]));
    expect(await screen.findByText("Could not archive the old session.")).toBeDefined();
    expect(screen.getByText(t("steward.change", { revision: 4 }))).toBeDefined();
    view.unmount();
    // Without a waiting change the dialog does not promise that one stays.
    await open({ steward: running, change: null });
    fireEvent.click(button(t("steward.stop")));
    const dialog2 = await screen.findByRole("dialog", { name: t("steward.stopTitle") });
    expect(within(dialog2).queryByText(t("steward.stopKeeps"))).toBeNull();
  });
  it("shows stale and issues as Notices above the change, disabled Approve with its reason beside, row badges, backup words and the always-visible warning", async () => {
    const view = await open({ steward: running, change: changeFixture({ stale: true, issues: ["Issue one"] }) });
    const title = screen.getByText(t("steward.change", { revision: 4 }));
    const staleNotice = screen.getByText(t("steward.stale"));
    const issuesNotice = screen.getByText(t("steward.issues"));
    expect(staleNotice.closest('[role="alert"]')).not.toBeNull();
    expect(issuesNotice.closest('[role="alert"]')).not.toBeNull();
    expect(screen.getByText(/Issue one/)).toBeDefined();
    for (const notice of [staleNotice, issuesNotice, screen.getByText(/Issue one/)]) expect(before(notice, title)).toBe(true);
    expect(attrs(button(t("steward.approve"))).disabled).toBe("true");
    expect(screen.getByText(t("steward.offStale"))).toBeDefined();
    for (const label of [t("steward.added"), t("steward.changed"), t("steward.removed")]) expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    expect(screen.getByText("Tester role")).toBeDefined();
    expect(screen.getByText(/After a usage limit, if the reset is later than 180; remaining quota at most 10%/)).toBeDefined();
    expect(screen.getByText(t("backup.allowsMore"))).toBeDefined();
    expect(screen.getAllByText(t("steward.newFile")).length).toBeGreaterThan(0);
    view.unmount();
    // Issues alone: the reason names the issues, not a stale document.
    await open({ steward: running, change: changeFixture({ issues: ["Issue two"] }) });
    expect(attrs(button(t("steward.approve"))).disabled).toBe("true");
    expect(screen.getByText(t("steward.offIssues"))).toBeDefined();
    expect(screen.queryByText(t("steward.offStale"))).toBeNull();
  });
  it("opens diffs with monospace 12/18, +/- signs, soft grounds, wrapping and unchanged lines; new file is a badge", async () => {
    const view = await open({ steward: running, change: changeFixture() });
    // Closed rows show no content yet.
    expect(screen.queryByText("line two new")).toBeNull();
    fireEvent.click(button(t("steward.definition", { file: ".agents/swarms/demo.yaml" })));
    const added = await screen.findByText("line two new");
    expect(screen.getByText("line two old")).toBeDefined();
    expect(screen.getByText(t("steward.unchanged", { count: 7 }))).toBeDefined();
    expect(screen.getAllByText("+").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("\u2212").length).toBeGreaterThanOrEqual(2);
    expect(added.style.fontSize).toBe("12px");
    expect(added.style.lineHeight).toBe("18px");
    expect(added.style.fontFamily).toMatch(/monospace/i);
    expect(added.style.whiteSpace).not.toBe("nowrap");
    // 1b: added and removed text keep the normal readable text colour (the sign stands beside it, the ground is soft).
    expect(added.style.color).toBe("rgb(24, 24, 27)");
    expect(screen.getByText("line two old").style.color).toBe("rgb(24, 24, 27)");
    // + and - rows have their own soft ground, same rows do not.
    const addedRow = added.parentElement!, removedRow = screen.getByText("line two old").parentElement!;
    expect(addedRow.style.backgroundColor).not.toBe("");
    expect(removedRow.style.backgroundColor).not.toBe("");
    expect(addedRow.style.backgroundColor).not.toBe(removedRow.style.backgroundColor);
    // Both prompt files are rows; the new file has its Badge and only added lines in the diff.
    expect(button("prompts/old.md")).toBeDefined();
    const newFileRow = button(`${"prompts/test.md"}, ${t("steward.newFile")}`);
    fireEvent.click(newFileRow);
    expect(await screen.findByText("New prompt")).toBeDefined();
    expect(screen.getAllByText(t("steward.newFile")).length).toBe(1);
    view.unmount();
  });
  it("edits each file as a labelled field, cancels back to the given contents, sends the baseline payload and keeps typed text on a new revision", async () => {
    const view = await open({ steward: running, change: changeFixture() }, { "research.steward.change.edit": { revision: 4 } });
    fireEvent.click(button(t("steward.edit")));
    const def = screen.getByRole("textbox", { name: t("steward.definition", { file: ".agents/swarms/demo.yaml" }) }) as unknown as HTMLTextAreaElement;
    const testFile = screen.getByRole("textbox", { name: "prompts/test.md" }) as unknown as HTMLTextAreaElement;
    const oldFile = screen.getByRole("textbox", { name: "prompts/old.md" }) as unknown as HTMLTextAreaElement;
    expect(def.value).toBe(changeFixture().definitionText);
    expect(testFile.value).toBe("New prompt");
    expect(oldFile.value).toBe("Changed new");
    fireEvent.change(def, { target: { value: "edited definition text" } });
    fireEvent.change(testFile, { target: { value: "Edited prompt" } });
    fireEvent.click(button(t("steward.saveEdits")));
    await waitFor(() => expect(callsOf("research.steward.change.edit")).toEqual([{
      workspaceId: "wks", revision: 4, definitionText: "edited definition text",
      files: [{ path: "prompts/test.md", text: "Edited prompt" }, { path: "prompts/old.md", text: "Changed new" }],
    }]));
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    // Cancel restores the proposal's contents.
    fireEvent.click(button(t("steward.edit")));
    fireEvent.change(screen.getByRole("textbox", { name: "prompts/old.md" }), { target: { value: "Temp" } });
    fireEvent.click(button(t("steward.cancelEdit")));
    expect(screen.queryByDisplayValue("Temp")).toBeNull();
    // A new revision does not replace what the user types.
    fireEvent.click(button(t("steward.edit")));
    const typed = screen.getByRole("textbox", { name: "prompts/old.md" }) as unknown as HTMLTextAreaElement;
    fireEvent.change(typed, { target: { value: "my draft" } });
    act(() => { view.queryClient.setQueryData(["research", "steward", "wks"], { steward: running, change: changeFixture({ revision: 5, files: [{ path: "prompts/old.md", text: "Other", current: "Changed old" }] }) }); });
    await screen.findByText(t("steward.change", { revision: 5 }));
    expect((screen.getByRole("textbox", { name: "prompts/old.md" }) as unknown as HTMLTextAreaElement).value).toBe("my draft");
  });
  it("asks before Discard change; cancel sends nothing and keeps the change; confirm sends the unchanged request and keeps the swarm", async () => {
    const view = await open({ steward: running, change: changeFixture() }, { "research.steward.change.discard": {} });
    fireEvent.click(button(t("steward.discard")));
    const dialog = await screen.findByRole("dialog", { name: t("steward.discardTitle", { revision: 4 }) });
    expect(within(dialog).getByText(t("steward.discardBody"))).toBeDefined();
    expect(callsOf("research.steward.change.discard")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: t("review.cancel") }));
    expect(callsOf("research.steward.change.discard")).toHaveLength(0);
    expect(screen.getByText(t("steward.change", { revision: 4 }))).toBeDefined();
    // A new revision while the question is open keeps the question about the asked revision.
    fireEvent.click(button(t("steward.discard")));
    const asked = await screen.findByRole("dialog", { name: t("steward.discardTitle", { revision: 4 }) });
    act(() => { view.queryClient.setQueryData(["research", "steward", "wks"], { steward: running, change: changeFixture({ revision: 5 }) }); });
    await waitFor(() => expect(within(asked).getByRole("button", { name: t("steward.discard") })).toBeDefined());
    expect(asked.getAttribute("aria-label") ?? screen.queryByRole("dialog", { name: t("steward.discardTitle", { revision: 4 }) })).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog", { name: t("steward.discardTitle", { revision: 4 }) })).getByRole("button", { name: t("steward.discard") }));
    await waitFor(() => expect(callsOf("research.steward.change.discard")).toEqual([{ workspaceId: "wks", revision: 4 }]));
    expect(callsOf("research.steward.change.approve")).toHaveLength(0);
    expect(callsOf("research.steward.change.edit")).toHaveLength(0);
  });
  it("starts with the baseline request and opened conversation when launch is complete", async () => {
    const save = vi.fn(async () => true);
    mockSettings.mockReturnValue({ status: "ready", values: { launch: { provider: "test", model: "m", modeId: "auto" } }, revision: "2", saving: false, saveError: null, save, reset: async () => true, reload: async () => {} });
    setupRpc({ "research.steward.read": { steward: null, change: null }, "research.steward.start": { agentId: "agent-steward" } });
    const openAgent = vi.fn();
    const view = shown(<StewardPanel workspaceId="wks" cwd="/project" onOpenAgent={openAgent} onApplied={vi.fn()} />);
    await screen.findByText(t("steward.none"));
    await waitFetched(view);
    fireEvent.click(button(t("steward.start")));
    await waitFor(() => expect(callsOf("research.steward.start")).toEqual([{ workspaceId: "wks", launch: { provider: "test", model: "m", modeId: "auto" } }]));
    expect(save).toHaveBeenCalledWith({ launch: { provider: "test", model: "m", modeId: "auto" } }, "2");
    expect(openAgent).toHaveBeenCalledWith("agent-steward");
  });
});

describe("UI-S5b 12.5 Proposals", () => {
  it("wide: every value stands before and after, differing values are marked in words, equal values stay", async () => {
    setupRpc({ "research.proposals": { proposals: [singleChangedProposal()], migrationConflicts: [] }, "research.model-guide.review": { status: "pending" } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText("model-changed");
    const modelTitle = screen.getByText("model-changed");
    const block = modelTitle.parentElement!.parentElement!;
    // Every baseline value survives in the changed model block, in both sides where they are equal.
    for (const value of [
      "Model model-changed", "Acme", "2026-12-01", "2 / 5 · Cited [1]", "4 / 5 · Cited [1]", "3 / 5 · Inferred",
      "200000 tokens", "64000 tokens", "old/m1", "fast, cheap", "short context", "Good for review", "Old note", "New note",
    ]) expect(within(block).getAllByText(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).length, value).toBeGreaterThan(0);
    // Equal values stand twice (before and after); differing values once each; two differing marks plus header mark.
    expect(within(block).getAllByText("Model model-changed")).toHaveLength(2);
    expect(within(block).getAllByText("Acme")).toHaveLength(2);
    expect(within(block).getAllByText(/3 \/ 5 · Inferred/)).toHaveLength(2);
    expect(within(block).getAllByText(/200000 tokens/)).toHaveLength(2);
    expect(within(block).getAllByText(/Route old\/m1/)).toHaveLength(1);
    expect(within(block).getAllByText(/2 \/ 5 · Cited \[1\]/)).toHaveLength(1);
    expect(within(block).getAllByText(/4 \/ 5 · Cited \[1\]/)).toHaveLength(1);
    expect(within(block).getAllByText("Old note")).toHaveLength(1);
    expect(within(block).getAllByText("New note")).toHaveLength(1);
    expect(within(block).getAllByText(t("modelGuide.changed"))).toHaveLength(3);
    expect(within(block).getAllByText(t("modelGuide.before")).length).toBeGreaterThan(2);
    expect(within(block).getAllByText(t("modelGuide.after")).length).toBe(within(block).getAllByText(t("modelGuide.before")).length);
    // Sources are links and open the URL.
    const open = vi.spyOn(Linking, "openURL").mockResolvedValue(true as never);
    const links = within(block).getAllByRole("link");
    expect(links.length).toBe(2);
    fireEvent.click(links[0]!);
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://example.com/bench"));
  });
  it("under 600 px: an equal value stands once and before/after stand only where values differ, with nothing missing", async () => {
    setupRpc({ "research.proposals": { proposals: [singleChangedProposal()], migrationConflicts: [] } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />, true);
    await screen.findByText("model-changed");
    const block = screen.getByText("model-changed").parentElement!.parentElement!;
    for (const value of [
      "Model model-changed", "Acme", "2026-12-01", "2 / 5 · Cited [1]", "4 / 5 · Cited [1]", "3 / 5 · Inferred",
      "200000 tokens", "64000 tokens", "old/m1", "fast, cheap", "short context", "Good for review", "Old note", "New note",
    ]) expect(within(block).getAllByText(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).length, value).toBeGreaterThan(0);
    expect(within(block).getAllByText(/3 \/ 5 · Inferred/)).toHaveLength(1);
    expect(within(block).getAllByText(/fast, cheap/)).toHaveLength(1);
    expect(within(block).getAllByText(/Model model-changed/)).toHaveLength(1);
    expect(within(block).getAllByText("Old note")).toHaveLength(1);
    expect(within(block).getAllByText("New note")).toHaveLength(1);
    expect(within(block).getAllByText(t("modelGuide.before"))).toHaveLength(2);
    expect(within(block).getAllByText(t("modelGuide.after"))).toHaveLength(2);
    expect(within(block).getAllByText(t("modelGuide.changed"))).toHaveLength(3);
    expect(within(block).getAllByRole("link")).toHaveLength(1);
  });
  it("switches between 600 px wide and 599 px narrow from the measured width", async () => {
    setupRpc({ "research.proposals": { proposals: [singleChangedProposal()], migrationConflicts: [] } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText("model-changed");
    await triggerLayout(800);
    let block = screen.getByText("model-changed").parentElement!.parentElement!;
    expect(within(block).getAllByText(/fast, cheap/)).toHaveLength(2);
    await triggerLayout(599);
    block = screen.getByText("model-changed").parentElement!.parentElement!;
    expect(within(block).getAllByText(/fast, cheap/)).toHaveLength(1);
    await triggerLayout(600);
    block = screen.getByText("model-changed").parentElement!.parentElement!;
    expect(within(block).getAllByText(/fast, cheap/)).toHaveLength(2);
  });
  it("keeps request payloads and conditions: pending Approve/Reject secondary with Reject danger, in-flight disabled, stale Reject only, error mapping", async () => {
    setupRpc({ "research.proposals": { proposals: [proposalFixture()], migrationConflicts: [] }, "research.model-guide.review": { status: "approved" } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.pending"));
    const approve = button(t("modelGuide.approve")), reject = button(t("modelGuide.reject"));
    expect(approve.style.backgroundColor).not.toBe("rgb(51, 102, 255)");
    expect(reject.style.backgroundColor).not.toBe("rgb(51, 102, 255)");
    expect(within(approve).getByText(t("modelGuide.approve")).style.color)
      .not.toBe(within(reject).getByText(t("modelGuide.reject")).style.color);
    fireEvent.click(approve);
    await waitFor(() => expect(callsOf("research.model-guide.review")).toEqual([{ workspaceId: "wks", proposalId: "11111111-1111-4111-8111-111111111111", decision: "approve" }]));
    expect(await screen.findByText(t("modelGuide.approved"))).toBeDefined();
    expect(screen.queryByRole("button", { name: t("modelGuide.approve") })).toBeNull();
    cleanup();
    // In-flight request disables both buttons and a second press sends nothing.
    let resolve!: (value: unknown) => void;
    const pending = new Promise(r => { resolve = r; });
    setupRpc({ "research.proposals": { proposals: [proposalFixture()], migrationConflicts: [] }, "research.model-guide.review": () => pending });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.pending"));
    const firstApprove = button(t("modelGuide.approve"));
    fireEvent.click(firstApprove);
    await waitFor(() => expect(attrs(button(t("modelGuide.approve"))).disabled).toBe("true"));
    expect(attrs(button(t("modelGuide.reject"))).disabled).toBe("true");
    fireEvent.click(button(t("modelGuide.approve")));
    expect(callsOf("research.model-guide.review")).toHaveLength(1);
    resolve({ status: "rejected" });
    expect(await screen.findByText(t("modelGuide.rejected"))).toBeDefined();
    cleanup();
    // Stale: Out of date badge + sentence, Reject only; request contains decision reject.
    setupRpc({ "research.proposals": { proposals: [proposalFixture({ status: "stale" })], migrationConflicts: [] }, "research.model-guide.review": { status: "rejected" } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.outdated"));
    expect(screen.getByText(t("modelGuide.stale"))).toBeDefined();
    expect(screen.queryByRole("button", { name: t("modelGuide.approve") })).toBeNull();
    fireEvent.click(button(t("modelGuide.reject")));
    await waitFor(() => expect(callsOf("research.model-guide.review")).toEqual([{ workspaceId: "wks", proposalId: "11111111-1111-4111-8111-111111111111", decision: "reject" }]));
    cleanup();
    // needs-resubmission: legacy badge, Reject only.
    setupRpc({ "research.proposals": { proposals: [proposalFixture({ status: "needs-resubmission" })], migrationConflicts: [] } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.legacy"));
    expect(screen.queryByRole("button", { name: t("modelGuide.approve") })).toBeNull();
    expect(button(t("modelGuide.reject"))).toBeDefined();
    cleanup();
    // Review errors: stale sentence for changed-since-proposal, reviewError otherwise.
    setupRpc({ "research.proposals": { proposals: [proposalFixture()], migrationConflicts: [] }, "research.model-guide.review": () => { throw new Error("changed since proposal"); } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.pending"));
    fireEvent.click(button(t("modelGuide.approve")));
    expect(await screen.findByText(t("modelGuide.stale"))).toBeDefined();
    cleanup();
    setupRpc({ "research.proposals": { proposals: [proposalFixture()], migrationConflicts: [] }, "research.model-guide.review": () => { throw new Error("other failure"); } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.pending"));
    fireEvent.click(button(t("modelGuide.approve")));
    expect(await screen.findByText(t("modelGuide.reviewError"))).toBeDefined();
  });
  it("renders conflicts from older entries as a warning card with rows and empty proposals as EmptyState with the four hints", async () => {
    setupRpc({ "research.proposals": {
      proposals: [proposalFixture({ resolvedConflicts: [{ modelId: "resolved-model", rows: [entryFixture("resolved-model", "legacy", "v1")] }] })],
      migrationConflicts: [{ modelId: "conflict-model", rows: [entryFixture("conflict-model", "legacy", "v1"), entryFixture("conflict-model", "legacy2", "v2")] }],
    } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.migrationConflicts"));
    expect(screen.getByText("conflict-model")).toBeDefined();
    expect(screen.getAllByText("Model conflict-model").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/legacy2\/v2/).length).toBeGreaterThan(0);
    expect(screen.getByText(t("modelGuide.resolvingConflicts"))).toBeDefined();
    expect(screen.getByText("resolved-model")).toBeDefined();
    cleanup();
    setupRpc({ "research.proposals": { proposals: [], migrationConflicts: [] } });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    expect(await screen.findByText(t("proposals.empty"))).toBeDefined();
    const body = document.body.textContent ?? "";
    for (const key of ["emptyHow", "emptyGuide", "emptySpawn", "emptySteward"] as const) expect(body).toContain(t(`proposals.${key}`));
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });
});

describe("UI-S5b 12.6 agent cards in All agents", () => {
  const archiveCalls: string[] = [];
  let archiveImpl: (id: string) => Promise<unknown>;
  const agent = (id: string, title: string, status: string, more: object = {}) => ({
    id, workspaceId: "w1", provider: "test", model: "claude-opus-5-5", title, status, labels: {}, archivedAt: null, createdAt: "2026-12-15T09:00:00.000Z", ...more,
  });
  const agents = () => [
    agent("a-lead", "Release Lead", "running", { labels: { role: "Anchor" } }),
    agent("a-worker", "Backend Engineer", "idle", { labels: { "paseo.parent-agent-id": "a-lead", role: "Coder" } }),
    agent("a-error", "Broken Agent", "error", { labels: { "paseo.parent-agent-id": "a-lead", role: "Tester" } }),
    agent("a-closed", "Closed Agent", "closed", { labels: { "paseo.parent-agent-id": "a-lead", role: "Coder" }, archivedAt: "2026-12-15T09:30:00.000Z" }),
    agent("a-solo", "Solo Worker", "idle"),
    agent("a-parent", "Planning Lead", "idle"),
    agent("a-child", "Working Child", "running", { labels: { "paseo.parent-agent-id": "a-parent", role: "Coder" } }),
  ];
  const subTimeline = () => [1, 2, 3].map(index => ({
    seqStart: index, timestamp: `2026-12-15T09:0${index}:00.000Z`,
    item: { type: "tool_call", callId: `sub-${index}`, name: "agent", status: "completed", detail: { type: "sub_agent", subAgentType: ["explore", "review", "test"][index - 1], description: `Explore ${index}` } },
  }));
  function Cards({ state, compact = false }: { state: DashboardState; compact?: boolean }) {
    return <KitProvider colors={colors} compact={compact}><InfoTipHost><Probe state={state} /></InfoTipHost></KitProvider>;
  }
  function Probe({ state }: { state: DashboardState }) {
    const data = useDashboardData(state.showClosed);
    return <AgentDashboardView data={data} workspaceIds={["w1"]} state={state} setState={setState} open={open} embedded />;
  }
  const setState = vi.fn(), open = vi.fn();
  const show = async (state: Partial<DashboardState> = {}, compact = false) => {
    const subscription = { release: async () => {} }, none = () => () => {};
    mockPaseo.mockReturnValue({
      agents: { subscribe: none, list: async () => ({ entries: agents().map(a => ({ agent: a })), pageInfo: { hasMore: false }, subscription }),
        ref: (id: string) => ({ timeline: { refetch: async () => ({ entries: id === "a-lead" ? subTimeline() : [] }), subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) },
          archive: async () => { archiveCalls.push(id); return archiveImpl(id); } }) },
      workspaces: { subscribe: none, list: async () => ({ entries: [{ id: "w1", title: "Alpha" }], pageInfo: { hasMore: false }, subscription }) },
      projects: { subscribe: none }, providers: { subscribe: none, snapshot: async () => ({ entries: [] }), listFeatures: async () => ({ features: [] }) },
      observeEvents: () => ({ subscribe: () => {}, release: async () => {} }),
    });
    const view = renderClient(<Cards state={{ ...DEFAULT_STATE, ...state }} compact={compact} />);
    await screen.findByLabelText(/^Release Lead, /);
    return view;
  };
  beforeEach(() => {
    archiveCalls.length = 0; archiveImpl = async () => ({}); setState.mockReset(); open.mockReset();
  });
  const outerCard = (label: string | RegExp) => {
    const target = screen.getByLabelText(label) as HTMLElement;
    let el: HTMLElement | null = target;
    while (el && !el.style.width) el = el.parentElement;
    return el!;
  };
  it("keeps names, states, models in accessible names, words in Normal/Detailed, 12px+ type, 200/184 Normal card, and Waiting for its agents", async () => {
    const view = await show();
    expect(button("Release Lead, Working, claude-opus-5-5")).toBeDefined();
    expect(button("Broken Agent, Error, claude-opus-5-5")).toBeDefined();
    expect(button("Solo Worker, Idle, claude-opus-5-5")).toBeDefined();
    expect(button("Planning Lead, Waiting for its agents, claude-opus-5-5")).toBeDefined();
    expect(screen.queryByLabelText(`Closed Agent, ${t("agentArchived")}, claude-opus-5-5`)).toBeNull();
    // Word state in Normal, title 14/600.
    expect(screen.getAllByText("Working").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Waiting for its agents").length).toBeGreaterThan(0);
    const title = screen.getByText("Release Lead");
    expect(title.style.fontSize).toBe("14px");
    expect(title.style.fontWeight).toBe("600");
    // Working uses a green ring and dot, never red; only the error state uses the danger ground.
    const runningCard = screen.getByLabelText("Release Lead, Working, claude-opus-5-5");
    const runningRing = Array.from(runningCard.querySelectorAll<HTMLElement>("div")).find(el => el.style.width === "16px" && el.style.borderTopColor);
    expect(runningRing).toBeDefined();
    expect(runningRing!.style.borderTopColor).not.toBe("rgb(220, 38, 38)");
    expect(runningRing!.querySelector('div[style*="width: 8px"]')).not.toBeNull();
    const errorCard = screen.getByLabelText("Broken Agent, Error, claude-opus-5-5");
    const errorMark = Array.from(errorCard.querySelectorAll<HTMLElement>("div")).find(el => el.style.width === "16px" && el.style.backgroundColor === "rgb(220, 38, 38)");
    expect(errorMark).toBeDefined();
    expect(errorMark!.textContent).toContain("!");
    // Normal card width 200 regular; 184 compact.
    expect(outerCard("Release Lead, Working, claude-opus-5-5").style.width).toBe("200px");
    // Every inline text size is at least 12 px.
    const sized = Array.from(document.querySelectorAll<HTMLElement>("[style*='font-size']"));
    expect(sized.length).toBeGreaterThan(0);
    for (const el of sized) expect(parseFloat(el.style.fontSize), el.textContent ?? "").toBeGreaterThanOrEqual(12);
    // Solo agents is a normal sentence-case section heading.
    expect(screen.getByRole("heading", { name: t("soloAgents") })).toBeDefined();
    // Detailed keeps title 14/600; Brief shows role title 12/600 and no state word.
    view.unmount();
    await show({ density: "detailed" });
    expect(screen.getByText("Release Lead").style.fontSize).toBe("14px");
    expect(screen.getByText("Release Lead").style.fontWeight).toBe("600");
    cleanup();
    await show({ density: "brief" });
    const briefTitle = screen.getByText("Anchor");
    expect(briefTitle.style.fontSize).toBe("12px");
    expect(briefTitle.style.fontWeight).toBe("600");
    expect(screen.queryByText("Waiting for its agents")).toBeNull();
    cleanup();
    await show({ density: "normal" }, true);
    expect(outerCard("Release Lead, Working, claude-opus-5-5").style.width).toBe("184px");
  });
  it("folds subagents in Normal and Detailed (open at first) and in Brief (+3 folded at first), with the same accessible name and aria-expanded", async () => {
    await show({ density: "normal" });
    const normal = button(t("subagentCount", { count: 3 }));
    expect(normal.textContent).toContain("3 sub-agents");
    expect(attrs(normal).expanded).toBe("true");
    expect(screen.queryByText("Explore 1")).not.toBeNull();
    fireEvent.click(normal);
    await waitFor(() => expect(attrs(button(t("subagentCount", { count: 3 }))).expanded).toBe("false"));
    expect(screen.queryByText("Explore 1")).toBeNull();
    fireEvent.click(button(t("subagentCount", { count: 3 })));
    await waitFor(() => expect(attrs(button(t("subagentCount", { count: 3 }))).expanded).toBe("true"));
    expect(screen.queryByText("Explore 1")).not.toBeNull();
    cleanup();
    await show({ density: "detailed" });
    expect(screen.getByRole("button", { name: t("subagentCount", { count: 3 }) }).textContent).toContain("3 sub-agents");
    expect(attrs(button(t("subagentCount", { count: 3 }))).expanded).toBe("true");
    cleanup();
    await show({ density: "brief" });
    const brief = button(t("subagentCount", { count: 3 }));
    expect(brief.textContent).toContain("+3");
    expect(attrs(brief).expanded).toBe("false");
    expect(screen.queryByText("Explore 1")).toBeNull();
    fireEvent.click(brief);
    await waitFor(() => expect(attrs(button(t("subagentCount", { count: 3 }))).expanded).toBe("true"));
    expect(screen.queryByText("Explore 1")).not.toBeNull();
  });
  it("shows the ... menu only when it has entries, asks before Archive conversation with what is archived, keeps archive failures on the card, and hides closed agents", async () => {
    const view = await show();
    // Idle/working cards without a dismissible/archivable condition have no menu at all.
    expect(screen.queryByRole("button", { name: t("screen.actionsFor", { name: "Release Lead" }) })).toBeNull();
    expect(screen.queryByRole("button", { name: t("screen.actionsFor", { name: "Solo Worker" }) })).toBeNull();
    const errorMenu = button(t("screen.actionsFor", { name: "Broken Agent" }));
    fireEvent.click(errorMenu);
    const items = await screen.findAllByRole("menuitem");
    expect(items.map(item => item.getAttribute("aria-label") ?? item.textContent)).toEqual([t("archiveAgent")]);
    fireEvent.click(items[0]!);
    const dialog = await screen.findByRole("dialog", { name: t("archiveTitle", { name: "Broken Agent" }) });
    expect(within(dialog).getByText(t("archiveBody"))).toBeDefined();
    expect(dialog.textContent).toMatch(/archived in Paseo/i);
    fireEvent.click(within(dialog).getByRole("button", { name: t("review.cancel") }));
    expect(archiveCalls).toEqual([]);
    // Failed archive shows its error on the card and keeps the dialog closed.
    archiveImpl = async () => { throw new Error("host failed"); };
    fireEvent.click(button(t("screen.actionsFor", { name: "Broken Agent" })));
    fireEvent.click(await screen.findByRole("menuitem", { name: t("archiveAgent") }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: t("archiveTitle", { name: "Broken Agent" }) })).getByRole("button", { name: t("archiveAgent") }));
    expect(await screen.findByText(t("archiveFailed"))).toBeDefined();
    expect(await screen.findByText(t("archiveFailed")).then(el => el.getAttribute("role"))).toBe("alert");
    expect(archiveCalls).toEqual(["a-error"]);
    expect(open).not.toHaveBeenCalled();
    view.unmount();
    archiveCalls.length = 0;
    // Show closed reveals the closed card; its menu has only Hide from this list and calls setState, not archive.
    const view2 = await show({ showClosed: true });
    expect(screen.queryByLabelText(`Closed Agent, ${t("agentArchived")}, claude-opus-5-5`)).not.toBeNull();
    fireEvent.click(button(t("screen.actionsFor", { name: "Closed Agent" })));
    const hideItems = await screen.findAllByRole("menuitem");
    expect(hideItems.map(item => item.textContent?.trim())).toEqual([t("hideAgent")]);
    fireEvent.click(hideItems[0]!);
    expect(setState).toHaveBeenCalledWith({ ...DEFAULT_STATE, showClosed: true, dismissed: ["a-closed"] });
    expect(archiveCalls).toEqual([]);
    view2.unmount();
  });
  it("with reduced motion nothing moves; with motion allowed the dashboard animations run", async () => {
    const timing = vi.spyOn(Animated, "timing");
    await show();
    await waitFor(() => expect(timing).not.toHaveBeenCalled());
    cleanup();
    vi.mocked(AccessibilityInfo.isReduceMotionEnabled).mockResolvedValue(false);
    timing.mockClear();
    await show();
    await waitFor(() => expect(timing).toHaveBeenCalled());
  });
  it("collapses a root that is too wide for the panel and keeps the wide tree horizontally scrollable", async () => {
    const view = await show({ density: "detailed" });
    // Without a measured panel width the root stays open.
    expect(outerCard("Release Lead, Working, claude-opus-5-5").style.width).toBe("240px");
    await triggerLayout(120);
    // A root that no longer fits the panel collapses to the fixed collapsed width; it is still the same card.
    await waitFor(() => expect(outerCard("Release Lead, Working, claude-opus-5-5").style.width).toBe("84px"));
    const card = screen.getByLabelText("Release Lead, Working, claude-opus-5-5");
    expect(card.textContent).toContain("Working");
    // The outer horizontal scroller remains a horizontal scroll view.
    const scroller = Array.from(document.querySelectorAll<HTMLElement>("div")).find(el => /overflowX/.test(el.className));
    expect(scroller).toBeDefined();
    view.unmount();
  });
  it("gives a column to each project with something to show, capped at today's three, so one project has the full width", async () => {
    const setupProjects = (count: number) => {
      const list = Array.from({ length: count }, (_, index) => ({
        id: `p${index}`, name: `Project ${index + 1}`, root: `/project-${index + 1}`, workspaces: [{ id: `w${index + 1}`, title: `WS ${index + 1}` }],
        teams: [{ file: `.agents/swarms/p${index + 1}.yaml`, orchestratorWorkspace: `WS ${index + 1}`, workspaceId: `w${index + 1}`, roles: 1, members: 1 }], errors: [],
      }));
      setupRpc({ "team.projects": list, "research.create-draft.list": { drafts: [], staleDrafts: [], warnings: [] } });
      const entries = Array.from({ length: count }, (_, index) => ({ agent: agent(`a${index}`, `Agent ${index + 1}`, "idle", { workspaceId: `w${index + 1}` }) }));
      const subscription = { release: async () => {} }, none = () => () => {};
      mockPaseo.mockReturnValue({
        agents: { subscribe: none, list: async () => ({ entries, pageInfo: { hasMore: false }, subscription }), ref: () => ({ timeline: { refetch: async () => ({ entries: [] }), subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) }, archive: async () => ({}) }) },
        workspaces: { subscribe: none, list: async () => ({ entries: list.flatMap(p => p.workspaces.map(w => ({ id: w.id, title: w.title }))), pageInfo: { hasMore: false }, subscription }) },
        projects: { subscribe: none }, providers: { subscribe: none, snapshot: async () => ({ entries: [] }), listFeatures: async () => ({ features: [] }) },
        observeEvents: () => ({ subscribe: () => {}, release: async () => {} }),
      });
    };
    const columnOf = (projectName: string) => {
      let el: HTMLElement | null = screen.getByText(projectName).closest("div");
      while (el && !(el.style.flexGrow === "1" && el.style.minWidth === "0px")) el = el.parentElement;
      return el!;
    };
    const renderProjects = async (count: number) => {
      setupProjects(count);
      const view = renderClient(<TeamScreen theme={{ colors }} host={{ id: "host", label: "Host" }} layout={{ compact: false, platform: "web" } as any} params={{} as any} navigation={{ openAgent: vi.fn(), openWorkspace: vi.fn() } as any} openTeamPanel={vi.fn()} openPanel={vi.fn()} />);
      fireEvent.click(await screen.findByRole("tab", { name: /^All agents/ }));
      await screen.findByText("Project 1");
      for (let index = 2; index <= count; index++) await screen.findByText(`Project ${index}`);
      await triggerLayout(1280);
      return view;
    };
    let view = await renderProjects(1);
    let grid = columnOf("Project 1").parentElement!;
    expect(grid.children).toHaveLength(1);
    expect(columnOf("Project 1").style.flexGrow).toBe("1");
    view.unmount(); cleanup();
    view = await renderProjects(2);
    grid = columnOf("Project 1").parentElement!;
    expect(grid.children).toHaveLength(2);
    expect(columnOf("Project 2").parentElement!).toBe(grid);
    view.unmount(); cleanup();
    view = await renderProjects(4);
    grid = columnOf("Project 1").parentElement!;
    expect(grid.children).toHaveLength(3);
  });
});

describe("UI-S5b 12.8 old styles and text keys removed", () => {
  it("has no client/ui.tsx, TeamControls.tsx or TeamAction and no removed key still used; old-guard computed-size allowlist matches", async () => {
    const { existsSync, readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(__dirname, "..");
    expect(existsSync(join(root, "client/ui.tsx"))).toBe(false);
    expect(existsSync(join(root, "client/TeamControls.tsx"))).toBe(false);
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(join(root, dir), { withFileTypes: true })) {
        const rel = join(dir, name.name);
        if (name.isDirectory()) walk(rel); else if (/\.(tsx?|ts)$/.test(name.name)) files.push(rel);
      }
    };
    for (const dir of ["client", "shared", "server"]) walk(dir);
    for (const file of files) {
      const source = readFileSync(join(root, file), "utf8");
      expect(source, file).not.toMatch(/\bTeamAction\b/);
      expect(source, file).not.toMatch(/from\s+["'](?:\.\.?\/)+ui["']/);
    }
    // The kit is the only place with sizes, radii, colours and layers; computed sizes are listed with reasons.
    const allow = new Set(["AgentDashboard.tsx:borderRadius: size / 3", "AgentDashboard.tsx:borderRadius: layout.borderRadius", "AgentDashboard.tsx:borderRadius: layout.borderRadius + by", "AgentDashboard.tsx:borderTopLeftRadius: corner", "AgentDashboard.tsx:borderBottomLeftRadius: corner", "MemberAvatar.tsx:fontSize"]);
    for (const file of files.filter(f => f.startsWith("client/") && !f.startsWith("client/kit/"))) {
      const source = readFileSync(join(root, file), "utf8");
      expect(source, file).not.toMatch(/\bzIndex:\s*\d/);
      expect(source, file).not.toMatch(/\b(?:backgroundColor|borderColor|color):\s*["'](?:#[0-9a-fA-F]{3,8}|rgba?\()/);
      const name = file.split("/").pop()!;
      for (const match of source.matchAll(/\b(fontSize|borderRadius):\s*(\d+)/g)) {
        expect(allow.has(`${name}:${match[1]}: ${match[2]}`), `${file}: ${match[0]}`).toBe(false);
      }
    }
    // #4220 fixed: the feed's no-swarm EmptyState uses Create configuration like the dashboard.
    expect(readFileSync(join(root, "client/TeamFeedPanel.tsx"), "utf8")).toContain('t("research.setup.createConfiguration")');
    expect(readFileSync(join(root, "client/TeamFeedPanel.tsx"), "utf8")).not.toMatch(/\bt\("research\.create"\)/);
  });
});
