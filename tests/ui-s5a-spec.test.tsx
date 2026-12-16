// @vitest-environment jsdom
// Verifier spec tests for UI-S5a (spec v1.17 section 11, with sections 2, 3, 5).
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockCopyText, renderClient, translate } from "./helpers/render-client";
import { TeamFeedPanel, DEFAULT_FEED_STATE, type FeedTabState, type OverviewFeedFilter } from "../client/TeamFeedPanel";
import { FeedMessageRow } from "../client/feed/FeedMessageRow";
import { KernelPanelLink } from "../client/KernelNotice";
import { InfoTipHost } from "../client/InfoTipHost";
import { kitPalette, KitProvider } from "../client/kit/theme";
import { parseRgb } from "../shared/color";
import { buildMemberVisuals } from "../shared/member-identity";
import { overviewWindow } from "../shared/team-overview";
import { USER_PARTICIPANT } from "../shared/team-history";
import { en } from "../shared/messages";
import type { FeedMessage, FeedThread } from "../shared/team-feed";

vi.setConfig({ testTimeout: 30000 });
const colors = {
  surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#18181b", foregroundMuted: "#71717a",
  accent: "#20744a", accentForeground: "#ffffff", statusSuccess: "#16a34a", statusWarning: "#d97706", statusDanger: "#dc2626",
};
const t = translate;
const f = (key: string, values?: Record<string, unknown>) => translate(`research.feed.${key}`, values);
const now = Date.now();
const minute = 60_000;
const hour = 60 * minute;
const team: any = { version: 2, id: "research", workspace: "Demo", goal: "", commonPromptFiles: [], orchestratorMemberId: "lead", roles: [],
  members: [
    { id: "lead", name: "Lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } },
    { id: "coder-a", name: "Ada", roleId: "coder", launchSnapshot: { provider: "test", model: "m" } },
    { id: "coder-b", name: "Bob", roleId: "coder", launchSnapshot: { provider: "test", model: "m" } },
  ] };
const data: any = { team, generatedMembers: [], errors: [], identities: { "agent-lead": "lead", "agent-coder-a": "coder-a", "agent-coder-b": "coder-b" },
  members: [
    { id: "lead", agentId: "agent-lead", status: "running", sessionSettings: { provider: "test" } },
    { id: "coder-a", agentId: "agent-coder-a", status: "idle", sessionSettings: { provider: "test" } },
    { id: "coder-b", agentId: "agent-coder-b", status: "idle", sessionSettings: { provider: "test" } },
  ] };
const baseMessage = (overrides: Partial<FeedMessage> & Pick<FeedMessage, "id" | "summary">): FeedMessage => ({
  kind: "message", from: "coder-a", to: "coder-b", agentId: "agent-coder-a", memberId: "coder-a",
  timestamp: now - hour, sequence: 1, body: overrides.summary, truncated: false, tags: [], fileCount: 0, structured: false, ...overrides,
});
const messages: FeedMessage[] = [
  baseMessage({ id: "user-1", kind: "user", from: USER_PARTICIPANT, to: "lead", agentId: "agent-lead", memberId: "lead", timestamp: now - 6 * hour, summary: "User asks for release", body: "Please plan the release", sequence: 1 }),
  baseMessage({ id: "old-pair", timestamp: now - 2 * hour, summary: "Older handoff note", body: "Older handoff body", sequence: 2 }),
  baseMessage({ id: "msg-1", shortId: "#1", seqNumber: 1, from: "lead", to: "coder-a", agentId: "agent-lead", memberId: "lead", timestamp: now - 90 * minute, summary: "Plan the release", body: "Plan the release body", tags: ["task"], fileCount: 2, structured: true, sequence: 3 }),
  baseMessage({ id: "msg-2", shortId: "#2", seqNumber: 2, from: "lead", to: "coder-b", agentId: "agent-lead", memberId: "lead", timestamp: now - 60 * minute, summary: "Check tests", body: "Run the tests", sequence: 4 }),
  baseMessage({ id: "orch-1", kind: "orchestrator_reply", from: "lead", to: "coder-a", agentId: "agent-lead", memberId: "lead", timestamp: now - 50 * minute, summary: "Orchestrator note", body: "Orchestrator note body", sequence: 5 }),
  baseMessage({ id: "asst-1", kind: "assistant", from: "coder-a", to: undefined, timestamp: now - 40 * minute, summary: "Local assistant note", body: "Local assistant body", sequence: 6 }),
  baseMessage({ id: "event-1", kind: "event", from: "lead", to: undefined, agentId: "agent-lead", memberId: "lead", timestamp: now - 30 * minute, summary: "Member joined event", body: "Member joined body", sequence: 7 }),
  baseMessage({ id: "thread-1", seqNumber: 8, shortId: "#8", timestamp: now - 25 * minute, summary: "Thread root question", body: "Thread root body", tags: ["question"], threadId: "qa-thread", threadExplicit: true, sequence: 8 }),
  baseMessage({ id: "infer-1", timestamp: now - 20 * minute, summary: "Inferred peer reply", body: "Inferred peer body", replyToId: "msg-2", citeConfidence: "inferred", sequence: 9 }),
  baseMessage({ id: "thread-2", seqNumber: 10, shortId: "#10", from: "coder-b", to: "coder-a", agentId: "agent-coder-b", memberId: "coder-b", timestamp: now - 15 * minute, summary: "Thread reply blocked", body: "Thread reply blocked body", tags: ["blocker"], threadId: "qa-thread", threadExplicit: true, replyToId: "thread-1", citeConfidence: "exact", sequence: 10 }),
  baseMessage({ id: "quote-1", shortId: "#11", seqNumber: 11, from: "coder-a", to: "lead", timestamp: now - 10 * minute, summary: "Answer with quote", body: "Quoted answer body", replyToId: "msg-1", citeConfidence: "exact", sequence: 11 }),
];
const threadTitles = new Map([["qa-thread", "QA handoff"]]);
const states: FeedTabState[] = [];
const filterLog: string[] = [];
const openAgent = vi.fn();

function Panel({ items = messages, filter = null, onState, kernelValue = undefined, historyExtra = {}, teamValue = team, compact = false, errors = [] }: {
  items?: FeedMessage[]; filter?: OverviewFeedFilter | null; onState?: (state: FeedTabState) => void; kernelValue?: any; historyExtra?: object; teamValue?: any; compact?: boolean; errors?: string[];
}) {
  const [state, setState] = useState<FeedTabState>({ ...DEFAULT_FEED_STATE });
  const [activeFilter, setActiveFilter] = useState<OverviewFeedFilter | null>(filter);
  const update = (next: FeedTabState) => { const clean = JSON.parse(JSON.stringify(next)); states.push(clean); setState(next); onState?.(next); };
  return <KitProvider colors={colors as any} compact={compact}><InfoTipHost><TeamFeedPanel workspaceId="wks" navigation={{ openAgent } as any}
    data={{ ...data, team: teamValue, errors }} history={{ pages: [], loading: false, liveErrors: [], unavailable: [], retry: vi.fn(), ...historyExtra } as any}
    team={teamValue} source={{ merged: teamValue ? { orderedMessages: items, threadTitles } : null, kernel: kernelValue, loading: false, updatedAt: now } as any}
    filterWindow={overviewWindow(activeFilter?.timeRange ?? "all", now)} feedState={state} onFeedStateChange={update} overviewFilter={activeFilter}
    onClearOverviewFilter={() => { filterLog.push("clear-overview"); setActiveFilter(null); }}
    onClearOverviewRange={() => { filterLog.push("clear-range"); setActiveFilter(current => current && ({ ...current, timeRange: "all" })); }}
    openConfiguration={vi.fn()} /></InfoTipHost></KitProvider>;
}
const findButton = (name: RegExp | string) => screen.getAllByRole("button").find(el => typeof name === "string" ? el.textContent?.includes(name) || el.getAttribute("aria-label") === name : name.test(el.getAttribute("aria-label") ?? "") || name.test(el.textContent ?? ""));
const menuOf = async (label: RegExp) => {
  fireEvent.click(screen.getByRole("button", { name: label }));
  return within(await screen.findByRole("menu"));
};
const owns = (text: string) => screen.queryAllByText(text, { exact: true }).some(el => !el.closest("[role='button']"));
const memberButton = () => screen.getByRole("button", { name: /^Member: / });
const viewButton = () => screen.getByRole("button", { name: /^View$/ });

beforeEach(() => { mockCopyText.mockReset(); openAgent.mockReset(); states.length = 0; filterLog.length = 0; });

describe("11.1-11.2 toolbar, View menu, member menu and active filters", () => {
  it("uses tabs with today's counts, always-visible search with Clear search, one Member menu, and View menu whose stored FeedTabState equals the base", async () => {
    renderClient(<Panel />);
    expect(screen.getAllByRole("tab").map(tab => tab.textContent)).toEqual([t("research.feed.modeChannel"), `${t("research.feed.modeThreads")} 2`, `${t("research.feed.modeAll")} 9`]);
    // Search is always visible; clear button appears with text.
    const search = screen.getByLabelText(f("searchPlaceholder")) as unknown as HTMLInputElement;
    expect(search).toBeDefined();
    expect(screen.queryByLabelText(t("research.ui.filters"))).toBeNull();
    fireEvent.change(search, { target: { value: "blocked" } });
    fireEvent.click(screen.getByRole("button", { name: f("clearSearch") }));
    expect((screen.getByLabelText(f("searchPlaceholder")) as unknown as HTMLInputElement).value).toBe("");
    expect(states.every(state => JSON.stringify(state) === JSON.stringify(DEFAULT_FEED_STATE))).toBe(true);
    // Member menu: member button named "Member: <chosen>", entries All participants, Lead (crown mark), Ada, Bob in order, chosen checked.
    const memberMenu = await menuOf(/^Member:/);
    const memberOptions = memberMenu.getAllByRole("menuitemradio");
    const memberNames = memberOptions.map(option => option.getAttribute("aria-label") ?? option.textContent ?? "");
    expect(memberNames.join(" ")).toMatch(/All participants[\s\S]*Lead[\s\S]*Ada[\s\S]*Bob/);
    expect(memberOptions[0]!.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(memberOptions.find(option => /Ada/.test(option.getAttribute("aria-label") ?? option.textContent ?? ""))!);
    expect(memberButton().getAttribute("aria-label")).toBe(`${t("research.feed.member")}: Ada`);
    expect(states.every(state => JSON.stringify(state) === JSON.stringify(DEFAULT_FEED_STATE))).toBe(true);
    const memberAgain = await menuOf(/^Member:/);
    expect(memberAgain.getAllByRole("menuitemradio").find(option => /Ada/.test(option.getAttribute("aria-label") ?? option.textContent ?? ""))!.getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    // View menu: named View with sliders icon (not More actions); Cozy/Compact radios; three toggle checkboxes with check marks.
    expect(screen.queryByRole("button", { name: /More actions/i })).toBeNull();
    const viewMenu = await menuOf(/^View$/);
    expect(screen.getByRole("menu", { name: f("view") })).toBeDefined();
    const radios = viewMenu.getAllByRole("menuitemradio").map(option => option.getAttribute("aria-label") ?? option.textContent);
    const checks = viewMenu.getAllByRole("menuitemcheckbox").map(option => option.getAttribute("aria-label") ?? option.textContent);
    expect(radios).toEqual([f("densityNormal"), f("densityCompact")]);
    expect(checks).toEqual([f("showOrchestratorReplies"), f("showAllReplies"), f("showEvents")]);
    expect(viewMenu.getAllByRole("menuitemradio")[0]!.getAttribute("aria-checked")).toBe("true");
    expect(viewMenu.getAllByRole("menuitemcheckbox").map(el => el.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    const setToggle = async (label: string) => {
      const menu = await menuOf(/^View$/);
      fireEvent.click(menu.getAllByRole("menuitemcheckbox").find(el => (el.getAttribute("aria-label") ?? el.textContent ?? "").startsWith(label))!);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    };
    const setDensity = async (label: string) => {
      const menu = await menuOf(/^View$/);
      fireEvent.click(menu.getAllByRole("menuitemradio").find(el => (el.getAttribute("aria-label") ?? el.textContent ?? "").startsWith(label))!);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    };
    await setDensity(f("densityCompact"));
    expect(states.at(-1)).toEqual({ ...DEFAULT_FEED_STATE, density: "compact" });
    await setDensity(f("densityNormal"));
    expect(states.at(-1)).toEqual(DEFAULT_FEED_STATE);
    await setToggle(f("showOrchestratorReplies"));
    expect(states.at(-1)).toEqual({ ...DEFAULT_FEED_STATE, showOrchestratorReplies: false });
    await setToggle(f("showAllReplies"));
    expect(states.at(-1)).toEqual({ ...DEFAULT_FEED_STATE, showOrchestratorReplies: false, showAllReplies: true });
    await setToggle(f("showEvents"));
    expect(states.at(-1)).toEqual({ ...DEFAULT_FEED_STATE, showOrchestratorReplies: false, showAllReplies: true, showEvents: true });
    // Mode tab changes mode; view messages same as baseline.
    fireEvent.click(screen.getByRole("tab", { name: `${t("research.feed.modeThreads")} 2` }));
    expect(states.at(-1)?.mode).toBe("threads");
    expect(screen.getByText("QA handoff")).toBeDefined();
    cleanup();
    // 380 layout: three tabs, search and both menus usable.
    states.length = 0;
    renderClient(<Panel compact />);
    expect(screen.getAllByRole("tab").length).toBe(3);
    expect(screen.getByLabelText(f("searchPlaceholder"))).toBeDefined();
    expect(memberButton()).toBeDefined();
    expect(viewButton()).toBeDefined();
  });

  it("shows dashboard pair/time range as worded X buttons below the toolbar, clears only what each clears, and dashboard member as chosen in Member", async () => {
    renderClient(<Panel filter={{ kind: "pair", from: "coder-a", to: "coder-b", timeRange: "24h" }} />);
    const pair = t("research.feed.clearFilter", { filter: t("overview.fromTo", { from: "Ada", to: "Bob" }) });
    const range = t("research.messageRange.clear", { range: t("research.messageRange.24h") });
    const pairChip = screen.getByRole("button", { name: pair });
    const rangeChip = screen.getByRole("button", { name: range });
    expect(pairChip.textContent).toContain("Ada to Bob");
    expect(rangeChip.textContent).toContain(`Last ${t("research.messageRange.24h")}`);
    expect(owns("User asks for release")).toBe(false);
    // Active filter line is below toolbar and above the list.
    const toolbar = screen.getByRole("tablist");
    expect(toolbar.compareDocumentPosition(pairChip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(rangeChip);
    expect(filterLog).toEqual(["clear-range"]);
    expect(screen.queryByRole("button", { name: range })).toBeNull();
    expect(screen.getByRole("button", { name: pair })).toBeDefined();
    expect(owns("Older handoff note")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: pair }));
    expect(filterLog).toEqual(["clear-range", "clear-overview"]);
    expect(owns("User asks for release")).toBe(true);
    cleanup();
    filterLog.length = 0;
    renderClient(<Panel />);
    expect(screen.queryByRole("button", { name: new RegExp(t("research.feed.clearFilter").split("{{")[0]!) })).toBeNull();
    // Dashboard member filter shows Bob chosen; choosing Ada clears overview and replaces member.
    cleanup();
    renderClient(<Panel filter={{ kind: "member", memberId: "coder-b", timeRange: "24h" }} />);
    expect(memberButton().getAttribute("aria-label")).toBe(`${t("research.feed.member")}: Bob`);
    const menu = await menuOf(/^Member:/);
    expect(menu.getAllByRole("menuitemradio").find(o => /Bob/.test(o.getAttribute("aria-label") ?? o.textContent ?? ""))!.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(menu.getAllByRole("menuitemradio").find(o => /Ada/.test(o.getAttribute("aria-label") ?? o.textContent ?? ""))!);
    expect(filterLog).toContain("clear-overview");
    expect(owns("Older handoff note")).toBe(true);
    expect(owns("Plan the release")).toBe(true);
    expect(owns("Check tests")).toBe(false);
  });
});

describe("11.4 notices above the list", () => {
  it("shows kernel unavailable with complete text and age, Kernel panel action, errors, history unavailable and Try again as Notice cards outside the list scroll, capped at half height", () => {
    const openKernel = vi.fn();
    const retry = vi.fn();
    renderClient(<KernelPanelLink.Provider value={openKernel}><KitProvider colors={colors as any} compact={false}><InfoTipHost>
      <TeamFeedPanel workspaceId="wks" navigation={{ openAgent } as any} data={{ ...data, errors: ["Data read warning"] }}
        history={{ pages: [], loading: false, liveErrors: [{ agentId: "agent-coder-a", memberId: "coder-a", error: "Timeline failed" }], unavailable: [{ agentId: "old", memberId: "coder-b" }], retry } as any}
        team={team} source={{ merged: { orderedMessages: messages, threadTitles }, kernel: { state: "unavailable", confirmedAt: 123 }, loading: false, updatedAt: now } as any}
        filterWindow={null} feedState={{ ...DEFAULT_FEED_STATE }} onFeedStateChange={vi.fn()} overviewFilter={null} onClearOverviewFilter={vi.fn()} onClearOverviewRange={vi.fn()} openConfiguration={vi.fn()} />
    </InfoTipHost></KitProvider></KernelPanelLink.Provider>);
    expect(screen.getByText(new RegExp(en.concurrency.kernelUnavailable))).toBeDefined();
    expect(screen.getByText(new RegExp(t("concurrency.kernelConfirmed").split("{{time}}")[0]!.trim()))).toBeDefined();
    const open = screen.getByRole("button", { name: t("kernelPanel.button.open") });
    fireEvent.click(open);
    expect(openKernel).toHaveBeenCalled();
    expect(screen.getByText("Data read warning")).toBeDefined();
    expect(screen.getByText("Ada: Timeline failed")).toBeDefined();
    expect(screen.getByText(t("research.history.unavailable", { count: 1, members: "Bob" }))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: t("research.retryMessages") }));
    expect(retry).toHaveBeenCalled();
    // Notices live between toolbar and list, outside the list scroll, and maxHeight is half.
    const notices = screen.getByTestId("feed-notices");
    expect((notices.getAttribute("style") ?? "")).toMatch(/max-height:\s*50%/);
    let el: HTMLElement | null = screen.getByText("User asks for release");
    while (el) {
      expect(el).not.toBe(notices);
      if ((el.className ?? "").includes("r-overflowY")) break;
      el = el.parentElement;
    }
    expect(el).not.toBeNull();
  });
});

describe("11.5-11.10 message states, accessible name/controls, Open chat and compact", () => {
  const visuals = buildMemberVisuals({ members: team.members.map((m: any) => ({ ...m, provider: "test" })), orchestratorMemberId: "lead", colors: colors as any, providerIcons: new Map() });
  const nameOf = (id: string) => team.members.find((m: any) => m.id === id)?.name ?? id;
  const visualOf = (id: string) => visuals.get(id, nameOf(id) as never);
  function Row({ message, threadAnchor, density = "normal", expanded = false, highlighted = false, wide = true, compact = false, inThreadView = false, navigation = undefined, byId, onToggleExpand = vi.fn(), onJump = vi.fn(), onOpenThread = vi.fn() }: {
    message: FeedMessage; threadAnchor?: FeedThread; density?: "normal" | "compact"; expanded?: boolean; highlighted?: boolean; wide?: boolean; compact?: boolean; inThreadView?: boolean;
    navigation?: { openAgent(agentId: string): void } | undefined; byId?: Map<string, FeedMessage>; onToggleExpand?: (id: string) => void; onJump?: (id: string) => void; onOpenThread?: (id: string) => void;
  }) {
    const context = { byId: byId ?? new Map([[message.id, message]]), nameOf, visualOf, activeIds: new Set(["agent-lead", "agent-coder-a", "agent-coder-b"]), wide, inThreadView, navigation: navigation as any, onToggleExpand, onJumpToMessage: onJump, onOpenThread };
    return <KitProvider colors={colors as any} compact={compact}><InfoTipHost><FeedMessageRow message={message} threadAnchor={threadAnchor} context={context} density={density} expanded={expanded} highlighted={highlighted} /></InfoTipHost></KitProvider>;
  }

  it("keeps normal delivered hidden while closed and full above open text; always shows queued/expired/unconfirmed/not delivered as word Badges in closed/open/compact/thread and in the accessible name", () => {
    const delivered: FeedMessage = { ...baseMessage({ id: "d1", summary: "Sync patch", body: "Body **text**" }), status: "delivered", structured: true };
    const view = renderClient(<Row message={delivered} />);
    expect(screen.getByText("Sync patch")).toBeDefined();
    expect(screen.queryByText(t("concurrency.delivered"))).toBeNull();
    const bubble = screen.getByRole("button", { name: /Ada to Bob, Sync patch/g });
    expect(bubble.getAttribute("aria-expanded")).toBe("false");
    expect(bubble.getAttribute("aria-label")).not.toContain(t("concurrency.delivered"));
    view.unmount();
    renderClient(<Row message={delivered} expanded />);
    expect(screen.getByText(t("concurrency.delivered"))).toBeDefined();
    expect(screen.getByText("Body **text**")).toBeDefined();
    expect(screen.getByRole("button", { name: /Ada to Bob, Sync patch/g }).getAttribute("aria-expanded")).toBe("true");
    // Non-normal states: Badge in words visible closed, open, compact narrow and in a thread; accessible name includes state.
    for (const status of ["queued", "expired", "uncertain", "failed"] as const) {
      for (const mode of [{ density: "normal" as const, expanded: false }, { density: "normal" as const, expanded: true }, { density: "compact" as const, expanded: false, wide: false, compact: true }, { density: "compact" as const, expanded: true, compact: true }]) {
        cleanup();
        const message: FeedMessage = { ...baseMessage({ id: `m-${status}`, summary: "State text", body: "Body" }), status, structured: true };
        renderClient(<Row message={message} {...mode} inThreadView />);
        const hits = screen.getAllByText(t(`concurrency.${status}`));
        expect(hits.length).toBeGreaterThan(0);
        const named = screen.getAllByRole("button").find(el => (el.getAttribute("aria-label") ?? "").includes(t(`concurrency.${status}`)) && (el.getAttribute("aria-label") ?? "").includes("State text"));
        expect(named, status).toBeDefined();
        // It is a word Badge with a visible text node, not only a colour.
        expect(hits.some(el => /^rgb\(/.test((el.getAttribute("style") ?? "").replace(/.*color:\s*/, "")) || (el.getAttribute("style") ?? "").includes("color"))).toBe(true);
      }
    }
    cleanup();
    renderClient(<Row message={baseMessage({ id: "none", summary: "No state", body: "Body" })} />);
    for (const status of ["queued", "delivered", "expired", "uncertain", "failed"] as const) expect(screen.queryByText(t(`concurrency.${status}`))).toBeNull();
    // Blocker tag is in words; the bubble has a danger border while its ground stays readable (not the danger colour).
    cleanup();
    renderClient(<Row message={baseMessage({ id: "blocker", summary: "Blocked work", body: "Body", tags: ["blocker"] })} />);
    expect(screen.getByText(f("tags.blocker"))).toBeDefined();
    const bubbleNode = screen.getByRole("button", { name: /Blocked work/ }).parentElement!;
    const style = bubbleNode.getAttribute("style") ?? "";
    const channels = parseRgb(kitPalette(colors as any).danger)!;
    const dangerRgb = `rgb(${channels.join(", ")})`;
    expect(style).toMatch(new RegExp(`border-top-color: ${dangerRgb.replace(/[()]/g, "\\$&")}`));
    expect(style).not.toMatch(new RegExp(`background-color: ${dangerRgb.replace(/[()]/g, "\\$&")}`));
  });

  it("below 600px closed compact shows only delivery state and Blocker; other tags stay in accessible name and show when open", () => {
    const message: FeedMessage = { ...baseMessage({ id: "compact-tags", summary: "Compact tags", body: "Body", tags: ["task", "blocker"] }), status: "expired", structured: true };
    renderClient(<Row message={message} density="compact" wide={false} compact />);
    expect(screen.getByText(t("concurrency.expired"))).toBeDefined();
    expect(screen.getByText(f("tags.blocker"))).toBeDefined();
    expect(screen.queryByText(f("tags.task"))).toBeNull();
    const bubble = screen.getAllByRole("button").find(el => /Compact tags/.test(el.getAttribute("aria-label") ?? ""))!;
    expect(bubble.getAttribute("aria-label")).toContain(f("tags.task"));
    expect(bubble.getAttribute("aria-label")).toContain(t("concurrency.expired"));
    cleanup();
    renderClient(<Row message={message} density="compact" wide={false} compact expanded />);
    expect(screen.getByText(f("tags.task"))).toBeDefined();
  });

  it("gives the bubble the required accessible name, keeps quote/thread/actions separate, missing quote is text, and Open chat has same targets/conditions", async () => {
    const target = baseMessage({ id: "target", summary: "Target summary", body: "Target body", timestamp: now - 5 * minute });
    const message: FeedMessage = { ...baseMessage({ id: "m1", shortId: "#7", summary: "Blocked summary", body: "Full **markdown** body", tags: ["blocker"], fileCount: 2, timestamp: now }), fromAgentId: "agent-coder-a", toAgentId: "agent-coder-b", status: "failed", structured: true, replyToId: "target", threadId: "qa-thread", citeConfidence: "inferred" };
    const byId = new Map([[message.id, message], [target.id, target]]);
    const onToggle = vi.fn(), onJump = vi.fn(), onThread = vi.fn();
    const view = renderClient(<Row message={message} byId={byId} onToggleExpand={onToggle} onJump={onJump} onOpenThread={onThread} navigation={{ openAgent }} />);
    const bubble = screen.getAllByRole("button").find(el => /Ada to Bob, Blocked summary, Not delivered, Blocker/.test(el.getAttribute("aria-label") ?? ""))!;
    expect(bubble).toBeDefined();
    expect(bubble.getAttribute("aria-label")).toContain(t("concurrency.failed"));
    expect(bubble.getAttribute("aria-label")).toMatch(/\d{1,2}:\d{2}/);
    expect(bubble.getAttribute("aria-expanded")).toBe("false");
    // Quote target is its own control, inferred visible.
    const quote = screen.getByRole("button", { name: t("research.feed.citeTooltip", { sender: "Ada" }) });
    expect(bubble.contains(quote)).toBe(false);
    expect(screen.getByText(new RegExp(f("inferredCite")))).toBeDefined();
    fireEvent.click(quote);
    expect(onJump).toHaveBeenCalledWith("target");
    fireEvent.click(bubble);
    expect(onToggle).toHaveBeenCalledWith("m1");
    view.unmount();
    // Open message: Markdown text, details selectable, actions View thread / Copy / Open chat.
    renderClient(<Row message={message} byId={byId} expanded onJump={onJump} onOpenThread={onThread} navigation={{ openAgent }} />);
    expect(screen.getByText("Full **markdown** body")).toBeDefined();
    expect(screen.getByRole("button", { name: new RegExp(f("openThread")) })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${f("copy")}$`) }));
    expect(mockCopyText).toHaveBeenCalledWith("Full **markdown** body");
    const openChat = screen.getByRole("button", { name: /^Open chat$/ });
    fireEvent.click(openChat);
    const chatMenu = within(await screen.findByRole("menu", { name: /Open chat/ }));
    const chatItems = chatMenu.getAllByRole("menuitem");
    const itemNames = chatItems.map(item => item.getAttribute("aria-label") ?? item.textContent ?? "");
    expect(itemNames.join(" ")).toMatch(/Ada, Sender|Sender[\s\S]*Ada/);
    expect(itemNames.join(" ")).toMatch(/Bob, Recipient|Recipient[\s\S]*Bob/);
    fireEvent.click(chatItems.find(item => /Ada/.test(item.getAttribute("aria-label") ?? item.textContent ?? ""))!);
    expect(openAgent).toHaveBeenCalledWith({ agentId: "agent-coder-a" });
    cleanup();
    // One possible target: Open chat is a button that opens it.
    openAgent.mockReset();
    const oneTarget: FeedMessage = { ...message, fromAgentId: undefined };
    renderClient(<Row message={oneTarget} byId={new Map([[oneTarget.id, oneTarget], [target.id, target]])} expanded onOpenThread={onThread} navigation={{ openAgent }} />);
    fireEvent.click(screen.getByRole("button", { name: /^Open chat$/ }));
    expect(openAgent).toHaveBeenCalledWith({ agentId: "agent-coder-b" });
    expect(screen.queryByRole("menu")).toBeNull();
    cleanup();
    // No navigation: no Open chat; sender equal recipient also one target.
    renderClient(<Row message={message} byId={byId} expanded onOpenThread={onThread} />);
    expect(screen.queryByRole("button", { name: /^Open chat$/ })).toBeNull();
    cleanup();
    const sameTarget: FeedMessage = { ...message, fromAgentId: "agent-coder-b" };
    openAgent.mockReset();
    renderClient(<Row message={sameTarget} byId={new Map([[sameTarget.id, sameTarget], [target.id, target]])} expanded onOpenThread={onThread} navigation={{ openAgent }} />);
    fireEvent.click(screen.getByRole("button", { name: /^Open chat$/ }));
    expect(openAgent).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
    cleanup();
    // Missing quote original (made-up message): text, not a button.
    const missing = baseMessage({ id: "missing-quote", summary: "Missing original", body: "Body", replyToId: "not-loaded", citeConfidence: "exact" });
    renderClient(<Row message={missing} />);
    expect(screen.getByText(f("citeMissing"))).toBeDefined();
    expect(screen.getByText(f("citeMissing")).closest("[role='button']")).toBeNull();
    expect(screen.queryByRole("button", { name: /Jump to cited message/ })).toBeNull();
  });

  it("draws the thread line with reply count, time and Blocker word (not only colour)", () => {
    const message = baseMessage({ id: "anchor-msg", summary: "Thread root", body: "Body", threadId: "qa-thread", timestamp: now - 10 * minute });
    const thread: FeedThread = { id: "qa-thread", title: "QA handoff", explicit: true, rootMessageId: "anchor-msg", messageIds: ["anchor-msg", "reply-1"], hiddenCount: 1, participants: ["coder-a", "coder-b"], replyCount: 1, lastTimestamp: now - 5 * minute, hasBlocker: true };
    renderClient(<Row message={message} threadAnchor={thread} />);
    const line = screen.getByRole("button", { name: new RegExp(`^${f("openThread")}, ${f("threadCount", { count: 1 })}, ${f("tags.blocker")}`) });
    expect(line.textContent).toContain(f("threadCount", { count: 1 }));
    expect(line.textContent).toContain(f("tags.blocker"));
  });
});

describe("11.11-11.14 days, threads, empty states and Clear filters", () => {
  it("labels days Today/Yesterday in the user's language while keeping grouping", () => {
    const today = new Date(); today.setHours(10, 0, 0, 0);
    const yesterday = new Date(today.getTime() - 24 * hour);
    const items = [baseMessage({ id: "y", from: "lead", to: "coder-a", agentId: "agent-lead", memberId: "lead", timestamp: yesterday.getTime(), summary: "Older day message", body: "Older day body", sequence: 1 }),
      baseMessage({ id: "t", from: "lead", to: "coder-a", agentId: "agent-lead", memberId: "lead", timestamp: today.getTime(), summary: "Today message", body: "Today body", sequence: 2 })];
    renderClient(<Panel items={items} />);
    expect(screen.getByRole("heading", { name: f("yesterday") })).toBeDefined();
    expect(screen.getByRole("heading", { name: f("today") })).toBeDefined();
  });

  it("renders Threads cards with title, count, participants, time and Blocker badge in order; opens a thread with Back/title/count", () => {
    renderClient(<Panel />);
    fireEvent.click(screen.getByRole("tab", { name: `${t("research.feed.modeThreads")} 2` }));
    const qa = screen.getByRole("button", { name: /^QA handoff/ });
    const check = screen.getByRole("button", { name: /^Check tests/ });
    expect(qa.compareDocumentPosition(check) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(qa.getAttribute("aria-label")).toContain(f("threadMessages", { count: 2 }));
    expect(qa.getAttribute("aria-label")).toContain("Ada");
    expect(qa.getAttribute("aria-label")).toContain("Bob");
    expect(qa.getAttribute("aria-label")).toContain(f("tags.blocker"));
    expect(qa.textContent).toContain(f("tags.blocker"));
    expect(check.getAttribute("aria-label")).not.toContain(f("tags.blocker"));
    expect(qa.textContent).toMatch(/\d{1,2}:\d{2}/);
    fireEvent.click(qa);
    expect(screen.getByRole("button", { name: t("research.feed.backToChannel") })).toBeDefined();
    expect(screen.getByRole("heading", { name: "QA handoff" })).toBeDefined();
    expect(screen.getByText(f("threadMessages", { count: 2 }))).toBeDefined();
    expect(screen.queryByText("User asks for release")).toBeNull();
  });

  it("has five distinct empty texts, Clear filters keeps View options, and no swarm is a kit EmptyState with Create configuration", async () => {
    // 1 loading
    renderClient(<Panel items={[]} historyExtra={{ loading: true }} />);
    expect(screen.getByText(t("research.history.loading"))).toBeDefined();
    cleanup();
    // 2 no messages at all
    renderClient(<Panel items={[]} />);
    expect(screen.getByText(f("noMessages"))).toBeDefined();
    // 3 no threads
    fireEvent.click(screen.getByRole("tab", { name: `${t("research.feed.modeThreads")} 0` }));
    expect(screen.getByText(f("threadEmpty"))).toBeDefined();
    cleanup();
    // 4 nothing matches filters, with Clear filters
    renderClient(<Panel />);
    const search = screen.getByLabelText(f("searchPlaceholder")) as unknown as HTMLInputElement;
    fireEvent.change(search, { target: { value: "no-such-match-xyz" } });
    expect(screen.getByText(f("feedEmpty"))).toBeDefined();
    expect(screen.getByRole("button", { name: f("clearFilters") })).toBeDefined();
    cleanup();
    // 5 only View hiding everything, names View, no button
    const onlyEvent = [baseMessage({ id: "event-only", kind: "event", from: "lead", to: undefined, agentId: "agent-lead", memberId: "lead", summary: "Only event", body: "Only event body" })];
    renderClient(<Panel items={onlyEvent} />);
    expect(screen.getByText(f("hiddenByView"))).toBeDefined();
    expect(f("hiddenByView")).toContain("View");
    expect(screen.queryByRole("button", { name: f("clearFilters") })).toBeNull();
    cleanup();
    // Clear filters: clears search, member and overview; leaves View menu compact unchanged.
    renderClient(<Panel filter={{ kind: "pair", from: "coder-a", to: "coder-b", timeRange: "24h" }} />);
    const setView = async (label: string) => {
      const menu = await menuOf(/^View$/);
      fireEvent.click(menu.getAllByRole("menuitemradio").find(el => (el.getAttribute("aria-label") ?? el.textContent ?? "").startsWith(label))!);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    };
    await setView(f("densityCompact"));
    const memberMenu = await menuOf(/^Member:/);
    fireEvent.click(memberMenu.getAllByRole("menuitemradio").find(o => /Ada/.test(o.getAttribute("aria-label") ?? o.textContent ?? ""))!);
    fireEvent.change(screen.getByLabelText(f("searchPlaceholder")), { target: { value: "no-such-match-xyz" } });
    expect(screen.getByRole("button", { name: f("clearFilters") })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: f("clearFilters") }));
    expect((screen.getByLabelText(f("searchPlaceholder")) as unknown as HTMLInputElement).value).toBe("");
    expect(filterLog).toContain("clear-overview");
    expect(memberButton().getAttribute("aria-label")).toBe(`${t("research.feed.member")}: ${f("allParticipants")}`);
    // View option remains Compact: compact rows render.
    const check = await menuOf(/^View$/);
    expect(check.getAllByRole("menuitemradio").find(el => (el.getAttribute("aria-label") ?? el.textContent ?? "").startsWith(f("densityCompact")))!.getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(owns("User asks for release")).toBe(true);
    cleanup();
    // No swarm: kit EmptyState with noTeam text and Create configuration action.
    renderClient(<Panel teamValue={null} errors={["data warning"]} />);
    expect(screen.getByText(f("noTeam"))).toBeDefined();
    expect(screen.getByRole("button", { name: t("research.setup.createConfiguration") })).toBeDefined();
    expect(screen.getByText("data warning")).toBeDefined();
  });
});

describe("11.3 unread, jump to latest, earlier messages and jumps", () => {
  const many: FeedMessage[] = Array.from({ length: 45 }, (_, index) => baseMessage({
    id: `many-${index + 1}`, summary: `Message number ${index + 1}`, body: `Many body ${index + 1}`, timestamp: now - (60 - index) * minute, sequence: index + 1,
    ...(index === 44 ? { from: "lead", to: "coder-a", agentId: "agent-lead", memberId: "lead", replyToId: "many-1", citeConfidence: "exact" as const } : {}),
  }));
  it("keeps earlier messages (40 shown, Show 5 earlier reveals all) and jumps to a hidden earlier message", () => {
    const view = renderClient(<Panel items={many} />);
    expect(owns("Message number 1")).toBe(false);
    expect(owns("Message number 6")).toBe(true);
    const earlier = screen.getByRole("button", { name: f("loadEarlier", { count: 5 }) });
    fireEvent.click(earlier);
    expect(owns("Message number 1")).toBe(true);
    expect(screen.queryByRole("button", { name: /earlier message/ })).toBeNull();
    cleanup();
    // Jump via quote to a hidden earlier message reveals it and removes Show earlier.
    renderClient(<Panel items={many} />);
    fireEvent.click(screen.getByRole("button", { name: t("research.feed.citeTooltip", { sender: "Ada" }) }));
    expect(owns("Message number 1")).toBe(true);
    expect(screen.queryByRole("button", { name: /earlier message/ })).toBeNull();
  });

  it("jumps to a message inside a thread, keeps the missing quote as text, and shows unread button only while the list is not at its end", async () => {
    const withThreadQuote = [...messages, baseMessage({ id: "quote-thread", from: "coder-a", to: "lead", timestamp: now - 5 * minute, summary: "Quote thread reply", body: "Quote thread body", replyToId: "thread-2", citeConfidence: "exact", sequence: 12 })];
    renderClient(<Panel items={withThreadQuote} />);
    fireEvent.click(screen.getByRole("button", { name: t("research.feed.citeTooltip", { sender: "Bob" }) }));
    expect(screen.getByRole("heading", { name: "QA handoff" })).toBeDefined();
    expect(screen.getByText("Thread reply blocked")).toBeDefined();
    cleanup();
    // Unread button at lower right while not at end; new messages count in words; click clears.
    function Arrival({ items }: { items: FeedMessage[] }) {
      const [state, setState] = useState<FeedTabState>({ ...DEFAULT_FEED_STATE });
      return <KitProvider colors={colors as any} compact={false}><InfoTipHost><TeamFeedPanel workspaceId="wks" navigation={{ openAgent } as any} data={data}
        history={{ pages: [], loading: false, liveErrors: [], unavailable: [], retry: vi.fn() } as any} team={team}
        source={{ merged: { orderedMessages: items, threadTitles: new Map() }, loading: false, updatedAt: now } as any}
        filterWindow={null} feedState={state} onFeedStateChange={setState} overviewFilter={null} onClearOverviewFilter={vi.fn()} onClearOverviewRange={vi.fn()} openConfiguration={vi.fn()} /></InfoTipHost></KitProvider>;
    }
    const view = renderClient(<Arrival items={messages} />);
    const findScroller = () => {
      let el: HTMLElement | null = screen.getByText("User asks for release").parentElement;
      while (el) { if ((el.className ?? "").includes("r-overflowY") || (el.getAttribute("style") ?? "").includes("overflow-y: auto")) return el; el = el.parentElement; }
      return null;
    };
    const scroller = findScroller()!;
    Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 0 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(scroller, "offsetHeight", { configurable: true, value: 400 });
    fireEvent.scroll(scroller);
    const next = [...messages, baseMessage({ id: "new-1", from: "lead", to: "coder-a", agentId: "agent-lead", memberId: "lead", timestamp: now + minute, summary: "Newly arrived", body: "New body", structured: true, sequence: 12 })];
    view.rerender(<Arrival items={next} />);
    const button = await screen.findByRole("button", { name: f("jumpToLatest", { count: 1 }) });
    expect(button.textContent).toContain("1");
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("button", { name: f("jumpToLatest", { count: 1 }) })).toBeNull());
  });
});

describe("11.13 wide Threads split", () => {
  it("at 840px a press on a thread in Threads opens it beside the list with Close thread; the list stays", async () => {
    const targets: Element[] = [];
    let notify: ((entries: { target: Element }[]) => void) | undefined;
    const Original = (window as any).ResizeObserver;
    const ow = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    const oh = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    class RO { constructor(cb: (entries: { target: Element }[]) => void) { notify = cb; } observe(el: Element) { targets.push(el); } unobserve() {} disconnect() {} }
    Object.defineProperty(window, "ResizeObserver", { configurable: true, value: RO });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get() { return 1000; } });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get() { return 800; } });
    try {
      renderClient(<Panel />);
      const { act } = await import("@testing-library/react");
      await act(async () => { notify?.(targets.map(target => ({ target }))); await new Promise(resolve => setTimeout(resolve, 30)); });
      fireEvent.click(screen.getByRole("tab", { name: `${t("research.feed.modeThreads")} 2` }));
      fireEvent.click(screen.getByRole("button", { name: /^QA handoff/ }));
      await waitFor(() => expect(screen.getByRole("button", { name: t("research.feed.closeThread") })).toBeDefined());
      expect(screen.queryByRole("button", { name: t("research.feed.backToChannel") })).toBeNull();
      expect(screen.getByRole("heading", { name: "QA handoff" })).toBeDefined();
      // The Threads list remains beside it.
      expect(screen.getByRole("button", { name: /^Check tests/ })).toBeDefined();
      fireEvent.click(screen.getByRole("button", { name: t("research.feed.closeThread") }));
      await waitFor(() => expect(screen.queryByRole("heading", { name: "QA handoff" })).toBeNull());
    } finally {
      if (Original === undefined) delete (window as any).ResizeObserver; else Object.defineProperty(window, "ResizeObserver", { configurable: true, value: Original });
      if (ow) Object.defineProperty(HTMLElement.prototype, "offsetWidth", ow); else delete (HTMLElement.prototype as any).offsetWidth;
      if (oh) Object.defineProperty(HTMLElement.prototype, "offsetHeight", oh); else delete (HTMLElement.prototype as any).offsetHeight;
    }
  });
});
