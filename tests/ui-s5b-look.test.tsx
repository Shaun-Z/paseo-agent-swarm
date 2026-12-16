// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { AccessibilityInfo } from "react-native";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockComposers, mockPaseo, mockRpc, renderClient, translate as t } from "./helpers/render-client";
import { InfoTipHost } from "../client/InfoTipHost";
import { KitProvider, type KitColors } from "../client/kit/theme";
import { StewardPanel } from "../client/StewardPanel";
import { SwarmProposals } from "../client/SwarmProposals";
import { AgentDashboardView, DEFAULT_STATE, useDashboardData, type DashboardState } from "../client/AgentDashboard";
import { TeamHeaderPopover } from "../client/TeamHeaderButton";
import { everyAgent, read } from "./ui-bench/data";

const colors: KitColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const shown = (ui: React.ReactElement, compact = false) => renderClient(<KitProvider colors={colors} compact={compact}><InfoTipHost>{ui}</InfoTipHost></KitProvider>);
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const off = (name: string) => button(name).getAttribute("aria-disabled") === "true";
const sent = (name: string) => mockRpc.mock.calls.filter(call => call[0] === name).map(call => call[1]);

beforeEach(() => {
  vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
});

describe("Steward", () => {
  const change = { revision: 2, editedBy: "steward", updatedAt: "2026-12-15T08:00:00.000Z", summary: "Add a reviewer", rationale: "You asked for it", file: "swarm.yaml", currentDefinitionText: "a: 1\n", definitionText: "a: 2\n",
    files: [{ path: "prompts/new.md", text: "Read it.\n", current: null }], outline: [{ kind: "changed", subject: "backup", id: "reviewer", allowsMore: true }], issues: [] as string[], stale: false };
  const steward = { agentId: "agent-steward", status: "idle", title: "Steward" };
  const open = async (answer: object) => {
    mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} }, providers: { snapshot: async () => ({ entries: [] }), listFeatures: async () => ({ features: [] }), subscribe: () => () => {} } });
    mockRpc.mockImplementation(async name => name === "research.steward.read" ? answer : name === "research.steward.stop" ? { warnings: [] } : {});
    const view = shown(<StewardPanel workspaceId="wks" cwd="/project" onOpenAgent={() => {}} onApplied={() => {}} />);
    await screen.findByText(t("steward.title"));
    await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
    return view;
  };
  const order = () => document.body.textContent!;

  it("puts a change that waits first, and the Steward first without one", async () => {
    const view = await open({ steward, change });
    expect(order().indexOf(t("steward.change", { revision: 2 }))).toBeLessThan(order().indexOf(t("steward.about")));
    expect(screen.queryByText(t("steward.noChange"))).toBeNull();
    view.unmount();
    await open({ steward, change: null });
    expect(order().indexOf(t("steward.about"))).toBeLessThan(order().indexOf(t("steward.noChange")));
  });

  it("asks before it discards, and sends the same request as before", async () => {
    await open({ steward, change });
    fireEvent.click(button(t("steward.discard")));
    const dialog = screen.getByRole("dialog", { name: t("steward.discardTitle", { revision: 2 }) });
    expect(within(dialog).getByText(t("steward.discardBody"))).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: t("review.cancel") }));
    expect(sent("research.steward.change.discard")).toEqual([]);
    fireEvent.click(button(t("steward.discard")));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: t("steward.discard") }));
    await waitFor(() => expect(sent("research.steward.change.discard")).toEqual([{ workspaceId: "wks", revision: 2 }]));
  });

  it("asks before it stops, and says that a change stays only when one waits", async () => {
    const view = await open({ steward, change: null });
    fireEvent.click(button(t("steward.stop")));
    expect(screen.queryByText(t("steward.stopKeeps"))).toBeNull();
    expect(sent("research.steward.stop")).toEqual([]);
    view.unmount();
    await open({ steward, change });
    fireEvent.click(button(t("steward.stop")));
    expect(screen.getByText(t("steward.stopKeeps"))).toBeDefined();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: t("steward.stop") }));
    await waitFor(() => expect(sent("research.steward.stop")).toEqual([{ workspaceId: "wks" }]));
  });

  it("shows what stops an approval and what allows more while every file is closed", async () => {
    await open({ steward, change: { ...change, stale: true, issues: ["members.2: unknown role"] } });
    for (const text of [t("steward.stale"), t("steward.issues"), "members.2: unknown role", t("steward.offStale"), t("backup.allowsMore")]) expect(screen.getByText(text)).toBeDefined();
    expect(off(t("steward.approve"))).toBe(true);
    expect(screen.queryByText("a: 2")).toBeNull();
  });

  it("keeps what the user types when a new revision arrives", async () => {
    const view = await open({ steward, change });
    fireEvent.click(button(t("steward.edit")));
    fireEvent.change(screen.getByRole("textbox", { name: "prompts/new.md" }), { target: { value: "My own text" } });
    act(() => { view.queryClient.setQueryData(["research", "steward", "wks"], { steward, change: { ...change, revision: 3, files: [{ path: "prompts/new.md", text: "Other text", current: null }] } }); });
    await screen.findByText(t("steward.change", { revision: 3 }));
    expect((screen.getByRole("textbox", { name: "prompts/new.md" }) as unknown as { value: string }).value).toBe("My own text");
  });

  it("says what is missing beside Start Steward", async () => {
    await open({ steward: null, change: null });
    expect(off(t("steward.start"))).toBe(true);
    expect(screen.getByText(t("steward.needsProvider"))).toBeDefined();
  });
});

describe("Proposals", () => {
  const entry = (more: object = {}) => ({ modelId: "m-1", vendor: "Maker", strengths: ["coding"], weaknesses: [], verifiedAt: "2026-12-01", costTier: { value: 2, basis: "cited", sourceIndexes: [0] }, speedTier: { value: 3, basis: "inferred" },
    sources: [{ title: "Price list", url: "https://example.com/prices" }], routes: [{ provider: "pi", model: "m-1" }], ...more });
  it("shows every value of a changed model before and after, and marks only what differs", async () => {
    mockRpc.mockResolvedValue({ proposals: [{ kind: "model-guide", id: "p", status: "pending", changes: [{ kind: "changed", before: entry(), after: entry({ costTier: { value: 4, basis: "cited", sourceIndexes: [0] }, notes: "New note" }) }] }] });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.title"));
    expect(screen.getByText("2 / 5 · Cited [1]")).toBeDefined();
    expect(screen.getByText("4 / 5 · Cited [1]")).toBeDefined();
    expect(screen.getAllByText("3 / 5 · Inferred")).toHaveLength(2);
    expect(screen.getByText("New note")).toBeDefined();
    expect(screen.getByText(t("modelGuide.none"))).toBeDefined();
    // The word of the model, the cost and the note.
    expect(screen.getAllByText(t("modelGuide.changed"))).toHaveLength(3);
    expect(screen.getAllByRole("link")).toHaveLength(2);
  });

  it.each([
    { name: "a new route", before: ["m-1", "m-9"], after: ["m-1", "m-2", "m-9"], order: ["m-1", "m-2", "m-9"] },
    { name: "a new first route", before: ["m-1"], after: ["m-2", "m-1"], order: ["m-2", "m-1"] },
    { name: "a new route in place of a removed one", before: ["m-1"], after: ["m-2"], order: ["m-2", "m-1"] },
  ])("keeps $name with the other routes", async ({ before, after, order }) => {
    const of = (models: string[]) => entry({ routes: models.map(model => ({ provider: "pi", model })) });
    mockRpc.mockResolvedValue({ proposals: [{ kind: "model-guide", id: "p", status: "pending", changes: [{ kind: "changed", before: of(before), after: of(after) }] }] });
    const { container } = shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />);
    await screen.findByText(t("modelGuide.title"));
    const text = container.textContent!, places = [...order.map(model => `${t("modelGuide.route")} pi/${model}`), t("modelGuide.strengths", { tags: "" }).split(" · ")[0]!, t("modelGuide.sources")].map(word => text.indexOf(word));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  it("shows an equal value once on a narrow page, and every value that differs twice", async () => {
    mockRpc.mockResolvedValue({ proposals: [{ kind: "model-guide", id: "p", status: "pending", changes: [{ kind: "changed", before: entry(), after: entry({ costTier: { value: 4, basis: "cited", sourceIndexes: [0] }, notes: "New note" }) }] }] });
    shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />, true);
    await screen.findByText(t("modelGuide.title"));
    for (const text of ["2 / 5 · Cited [1]", "4 / 5 · Cited [1]", "3 / 5 · Inferred", "New note", t("modelGuide.none"), "Maker", "coding"]) expect(screen.getAllByText(text)).toHaveLength(1);
    expect(screen.getAllByText(t("modelGuide.changed"))).toHaveLength(3);
    expect(screen.getAllByText(t("modelGuide.before"))).toHaveLength(2);
    expect(screen.getAllByText(t("modelGuide.after"))).toHaveLength(2);
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });
});

describe("header popover", () => {
  it("names the role and the state, and a member without a conversation cannot be chosen", async () => {
    const focus = vi.fn(async () => {}), close = vi.fn(), client = { composers: () => [{ focus }], openPanel: vi.fn() };
    mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: [] }) }, agents: { subscribe: () => () => {} } });
    mockRpc.mockResolvedValue(read(3, { members: { reviewer: { status: "missing", agentId: null } } }));
    mockComposers.mockReturnValue([]);
    const props = { client, close, theme: { colors }, layout: { compact: false }, context: "agent", agentId: "agent-backend", workspaceId: "wks" } as unknown as Parameters<typeof TeamHeaderPopover>[0];
    renderClient(<TeamHeaderPopover {...props} />);
    const current = await screen.findByRole("button", { name: ["Backend Engineer", "Backend Engineer", t("research.status.running"), t("research.header.active")].join(", ") });
    expect(current.getAttribute("aria-selected")).toBe("true");
    const missing = button(`Security Reviewer, Security Reviewer, ${t("research.status.missing")}`);
    expect(missing.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(missing);
    expect(focus).not.toHaveBeenCalled();
    fireEvent.click(current);
    expect(close).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
    fireEvent.click(button(t("research.ui.openConfiguration")));
    expect(client.openPanel).toHaveBeenCalledWith("team", { workspaceId: "wks" });
  });
});

describe("agent cards", () => {
  const archive = vi.fn(async (_id: string) => {}), setState = vi.fn(), open = vi.fn();
  function Cards({ state }: { state: DashboardState }) {
    return <AgentDashboardView data={useDashboardData(state.showClosed)} workspaceIds={["wks_bench"]} state={state} setState={setState} open={open} embedded />;
  }
  const show = async (state: Partial<DashboardState> = {}) => {
    const subscription = { release: async () => {} }, none = () => () => {};
    mockPaseo.mockReturnValue({
      agents: { subscribe: none, list: async () => ({ entries: everyAgent().map(agent => ({ agent })), subscription }), ref: (id: string) => ({ archive: () => archive(id), timeline: { refetch: async () => ({ entries: [] }) } }) },
      workspaces: { subscribe: none, list: async () => ({ entries: [], subscription }) }, projects: { subscribe: none },
      providers: { subscribe: none, snapshot: async () => ({ entries: [] }) }, observeEvents: () => ({ subscribe: () => {}, release: async () => {} }),
    });
    shown(<Cards state={{ ...DEFAULT_STATE, ...state }} />);
    await screen.findByRole("button", { name: /^Release Lead/ });
  };
  beforeEach(() => { archive.mockReset(); archive.mockResolvedValue(undefined); setState.mockReset(); open.mockReset(); });

  it.each(["brief", "normal", "detailed"] as const)("gives every card its name, state and model in %s", async density => {
    await show({ density });
    for (const name of ["Release Lead, Working, claude-opus-5-5", "Checkout form, Waiting for you, claude-sonnet-5-5", "Log survey, Error, qwen4-coder", "Guide, Idle, claude-haiku-5-5", "Plan the migration, Waiting for its agents, gpt-6.2-sol"]) expect(button(name)).toBeDefined();
    const word = screen.queryByText(t("research.status.question"));
    if (density === "brief") expect(word).toBeNull(); else expect(word).not.toBeNull();
  });

  it("archives only after the question, and tells a failure on the card", async () => {
    await show();
    expect(screen.queryByRole("button", { name: t("screen.actionsFor", { name: "Guide" }) })).toBeNull();
    const ask = async () => {
      fireEvent.click(button(t("screen.actionsFor", { name: "Log survey" })));
      fireEvent.click(await screen.findByRole("menuitem", { name: t("archiveAgent") }));
      return screen.getByRole("dialog", { name: t("archiveTitle", { name: "Log survey" }) });
    };
    fireEvent.click(within(await ask()).getByRole("button", { name: t("review.cancel") }));
    expect(archive).not.toHaveBeenCalled();
    archive.mockRejectedValue(new Error("no"));
    fireEvent.click(within(await ask()).getByRole("button", { name: t("archiveAgent") }));
    expect(await screen.findByText(t("archiveFailed"))).toBeDefined();
    expect(archive.mock.calls).toEqual([["t-logs"]]);
    expect(open).not.toHaveBeenCalled();
  });

  it("hides a closed agent from the list only", async () => {
    await show({ showClosed: true });
    fireEvent.click(button(t("screen.actionsFor", { name: "Old price import" })));
    fireEvent.click(await screen.findByRole("menuitem", { name: t("hideAgent") }));
    expect(setState).toHaveBeenCalledWith({ ...DEFAULT_STATE, showClosed: true, dismissed: ["t-old"] });
    expect(archive).not.toHaveBeenCalled();
  });
});
