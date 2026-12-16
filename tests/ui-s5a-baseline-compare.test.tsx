// @vitest-environment jsdom
// Verifier baseline comparison for UI-S5a: same fixed inputs as the immutable baseline recorded on e389990.
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockCopyText, mockRpc, renderClient, translate } from "./helpers/render-client";
import { TeamFeedPanel, DEFAULT_FEED_STATE, type FeedTabState, type OverviewFeedFilter } from "../client/TeamFeedPanel";
import { FeedMessageRow } from "../client/feed/FeedMessageRow";
import { KernelPanelLink } from "../client/KernelNotice";
import { InfoTipHost } from "../client/InfoTipHost";
import { KitProvider } from "../client/kit/theme";
import { buildMemberVisuals } from "../shared/member-identity";
import { overviewWindow } from "../shared/team-overview";
import { USER_PARTICIPANT } from "../shared/team-history";
import { en } from "../shared/messages";
import type { FeedMessage } from "../shared/team-feed";

vi.setConfig({ testTimeout: 30000 });
const colors = {
  surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#18181b", foregroundMuted: "#71717a",
  accent: "#20744a", accentForeground: "#ffffff", statusSuccess: "#16a34a", statusWarning: "#d97706", statusDanger: "#dc2626",
};
const t = translate;
const f = (key: string, values?: Record<string, unknown>) => translate(`research.feed.${key}`, values);
const h = (key: string, values?: Record<string, unknown>) => translate(`research.history.${key}`, values);
const now = Date.now();
const minute = 60_000, hour = 60 * minute;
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

function Panel({ items = messages, filter = null, historyExtra = {}, loading = false, teamValue = team, kernelValue = undefined, errors = [], compact = false }: {
  items?: FeedMessage[]; filter?: OverviewFeedFilter | null; historyExtra?: object; loading?: boolean; teamValue?: any; kernelValue?: any; errors?: string[]; compact?: boolean;
}) {
  const [state, setState] = useState<FeedTabState>({ ...DEFAULT_FEED_STATE });
  const [activeFilter, setActiveFilter] = useState<OverviewFeedFilter | null>(filter);
  const update = (next: FeedTabState) => { states.push(JSON.parse(JSON.stringify(next))); setState(next); };
  return <KitProvider colors={colors as any} compact={compact}><InfoTipHost><TeamFeedPanel workspaceId="wks" navigation={{ openAgent } as any}
    data={{ ...data, team: teamValue, errors }} history={{ pages: [], loading, liveErrors: [], unavailable: [], retry: vi.fn(), ...historyExtra } as any}
    team={teamValue} source={{ merged: teamValue ? { orderedMessages: items, threadTitles } : null, kernel: kernelValue, loading, updatedAt: now } as any}
    filterWindow={overviewWindow(activeFilter?.timeRange ?? "all", now)} feedState={state} onFeedStateChange={update} overviewFilter={activeFilter}
    onClearOverviewFilter={() => { filterLog.push("clear-overview"); setActiveFilter(null); }}
    onClearOverviewRange={() => { filterLog.push("clear-range"); setActiveFilter(current => current && ({ ...current, timeRange: "all" })); }}
    openConfiguration={vi.fn()} /></InfoTipHost></KitProvider>;
}
const owns = (text: string) => screen.queryAllByText(text, { exact: true }).some(el => !el.closest("[role='button']"));
const visibleIds = (list: FeedMessage[] = messages) => list.filter(message => owns(message.summary)).map(message => message.id);
const memberButton = () => screen.getByRole("button", { name: /^Member: / });
const menuOf = async (label: RegExp) => { fireEvent.click(screen.getByRole("button", { name: label })); return within(await screen.findByRole("menu")); };
const setView = async (text: string) => {
  const menu = await menuOf(/^View$/);
  const all = [...menu.getAllByRole("menuitemradio"), ...menu.getAllByRole("menuitemcheckbox")];
  fireEvent.click(all.find(el => (el.getAttribute("aria-label") ?? el.textContent ?? "").startsWith(text))!);
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
};

beforeEach(() => { mockCopyText.mockReset(); openAgent.mockReset(); mockRpc.mockReset(); states.length = 0; filterLog.length = 0; });

describe("UI-S5a baseline compare: same lists, filters, stored state, jumps, unread and earlier messages as e389990", () => {
  it("keeps the same visible message lists for Channel/Threads/All and the same stored FeedTabState after mode, View and density controls", async () => {
    renderClient(<Panel />);
    expect(visibleIds()).toEqual(["user-1", "old-pair", "msg-1", "msg-2", "orch-1", "thread-1", "quote-1"]);
    expect(screen.getAllByRole("tab").map(tab => tab.textContent)).toEqual([t("research.feed.modeChannel"), `${t("research.feed.modeThreads")} 2`, `${t("research.feed.modeAll")} 9`]);
    expect(mockRpc).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: `${t("research.feed.modeThreads")} 2` }));
    expect(states.at(-1)).toEqual({ ...DEFAULT_FEED_STATE, mode: "threads" });
    const threadButtons = screen.getAllByRole("button").filter(el => /^(QA handoff|Check tests)/.test(el.getAttribute("aria-label") ?? ""));
    expect(threadButtons.map(el => (el.getAttribute("aria-label") ?? "").split(",")[0])).toEqual(["QA handoff", "Check tests"]);
    fireEvent.click(screen.getByRole("tab", { name: `${t("research.feed.modeAll")} 9` }));
    expect(states.at(-1)).toEqual({ ...DEFAULT_FEED_STATE, mode: "all" });
    expect(visibleIds()).toEqual(["user-1", "old-pair", "msg-1", "msg-2", "orch-1", "thread-1", "infer-1", "thread-2", "quote-1"]);
    fireEvent.click(screen.getByRole("tab", { name: t("research.feed.modeChannel") }));
    expect(states.at(-1)).toEqual(DEFAULT_FEED_STATE);
    // View options equal baseline stored states and visible lists.
    await setView(f("showOrchestratorReplies"));
    expect(states.at(-1)).toEqual({ ...DEFAULT_FEED_STATE, showOrchestratorReplies: false });
    expect(visibleIds()).toEqual(["user-1", "old-pair", "msg-1", "msg-2", "thread-1", "quote-1"]);
    await setView(f("showAllReplies"));
    expect(states.at(-1)).toEqual({ ...DEFAULT_FEED_STATE, showOrchestratorReplies: false, showAllReplies: true });
    expect(visibleIds()).toEqual(["user-1", "old-pair", "msg-1", "msg-2", "orch-1", "asst-1", "thread-1", "quote-1"]);
    await setView(f("showEvents"));
    expect(states.at(-1)).toEqual({ ...DEFAULT_FEED_STATE, showOrchestratorReplies: false, showAllReplies: true, showEvents: true });
    expect(visibleIds()).toEqual(["user-1", "old-pair", "msg-1", "msg-2", "orch-1", "asst-1", "event-1", "thread-1", "quote-1"]);
    await setView(f("densityCompact"));
    expect(states.at(-1)).toEqual({ ...DEFAULT_FEED_STATE, showOrchestratorReplies: false, showAllReplies: true, showEvents: true, density: "compact" });
    await setView(f("densityNormal"));
    expect(states.at(-1)?.density).toBe("normal");
    // Reset toggles to defaults.
    await setView(f("showEvents"));
    await setView(f("showAllReplies"));
    await setView(f("showOrchestratorReplies"));
    expect(states.at(-1)).toEqual(DEFAULT_FEED_STATE);
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("keeps search and member filter results and dashboard pair/time range filters equal to the baseline", async () => {
    renderClient(<Panel />);
    const search = screen.getByLabelText(f("searchPlaceholder")) as unknown as HTMLInputElement;
    fireEvent.change(search, { target: { value: "blocked" } });
    expect(visibleIds()).toEqual([]);
    expect(screen.getByText(f("feedEmpty"))).toBeDefined();
    // Clear filters is the new spec button; clearing restores the list and keeps default state.
    fireEvent.click(screen.getByRole("button", { name: f("clearFilters") }));
    expect(visibleIds()).toEqual(["user-1", "old-pair", "msg-1", "msg-2", "orch-1", "thread-1", "quote-1"]);
    fireEvent.change(search, { target: { value: "blocked" } });
    fireEvent.click(screen.getByRole("tab", { name: `${t("research.feed.modeAll")} 9` }));
    expect(visibleIds()).toEqual(["thread-2"]);
    fireEvent.click(screen.getByRole("button", { name: f("clearSearch") }));
    expect(visibleIds()).toEqual(["user-1", "old-pair", "msg-1", "msg-2", "orch-1", "thread-1", "infer-1", "thread-2", "quote-1"]);
    fireEvent.click(screen.getByRole("tab", { name: t("research.feed.modeChannel") }));
    fireEvent.change(screen.getByLabelText(f("searchPlaceholder")), { target: { value: "Plan" } });
    expect(visibleIds()).toEqual(["user-1", "msg-1"]);
    fireEvent.click(screen.getByRole("button", { name: f("clearSearch") }));
    // Member Ada on -> same members visible; choosing again clears.
    fireEvent.click(memberButton());
    const menu = within(await screen.findByRole("menu", { name: f("member") }));
    fireEvent.click(menu.getAllByRole("menuitemradio").find(o => /Ada/.test(o.getAttribute("aria-label") ?? o.textContent ?? ""))!);
    expect(visibleIds()).toEqual(["old-pair", "msg-1", "orch-1", "thread-1", "quote-1"]);
    fireEvent.click(memberButton());
    fireEvent.click(within(await screen.findByRole("menu", { name: f("member") })).getAllByRole("menuitemradio").find(o => /Ada/.test(o.getAttribute("aria-label") ?? o.textContent ?? ""))!);
    expect(visibleIds()).toEqual(["user-1", "old-pair", "msg-1", "msg-2", "orch-1", "thread-1", "quote-1"]);
    cleanup();
    // Dashboard member Bob: same visible list; choosing Ada clears overview and filters by Ada.
    filterLog.length = 0;
    renderClient(<Panel filter={{ kind: "member", memberId: "coder-b", timeRange: "24h" }} />);
    expect(memberButton().getAttribute("aria-label")).toBe(`${t("research.feed.member")}: Bob`);
    expect(visibleIds()).toEqual(["old-pair", "msg-2", "thread-1"]);
    fireEvent.click(memberButton());
    fireEvent.click(within(await screen.findByRole("menu", { name: f("member") })).getAllByRole("menuitemradio").find(o => /Ada/.test(o.getAttribute("aria-label") ?? o.textContent ?? ""))!);
    expect(filterLog).toEqual(["clear-overview"]);
    expect(visibleIds()).toEqual(["old-pair", "msg-1", "orch-1", "thread-1", "quote-1"]);
    cleanup();
    // Dashboard pair 24h and 1h.
    filterLog.length = 0;
    renderClient(<Panel filter={{ kind: "pair", from: "coder-a", to: "coder-b", timeRange: "24h" }} />);
    expect(visibleIds()).toEqual(["old-pair", "thread-1"]);
    fireEvent.click(screen.getByRole("button", { name: t("research.messageRange.clear", { range: t("research.messageRange.24h") }) }));
    expect(filterLog).toEqual(["clear-range"]);
    expect(visibleIds()).toEqual(["old-pair", "thread-1"]);
    fireEvent.click(screen.getByRole("button", { name: t("research.feed.clearFilter", { filter: t("overview.fromTo", { from: "Ada", to: "Bob" }) }) }));
    expect(filterLog).toEqual(["clear-range", "clear-overview"]);
    expect(visibleIds()).toEqual(["user-1", "old-pair", "msg-1", "msg-2", "orch-1", "thread-1", "quote-1"]);
    cleanup();
    renderClient(<Panel filter={{ kind: "pair", from: "coder-a", to: "coder-b", timeRange: "1h" }} />);
    expect(visibleIds()).toEqual(["thread-1"]);
    fireEvent.click(screen.getByRole("tab", { name: `${t("research.feed.modeAll")} 2` }));
    expect(visibleIds()).toEqual(["thread-1", "infer-1"]);
  });

  it("keeps earlier messages, jumps and unread/bottom behaviour equal (with approved new labels for quote/thread changes)", async () => {
    const many: FeedMessage[] = Array.from({ length: 45 }, (_, index) => baseMessage({
      id: `many-${index + 1}`, summary: `Message number ${index + 1}`, body: `Many body ${index + 1}`, timestamp: now - (60 - index) * minute, sequence: index + 1,
      ...(index === 44 ? { from: "lead", to: "coder-a", agentId: "agent-lead", memberId: "lead", replyToId: "many-1", citeConfidence: "exact" as const } : {}),
    }));
    renderClient(<Panel items={many} />);
    expect(owns("Message number 1")).toBe(false);
    expect(owns("Message number 6")).toBe(true);
    expect(screen.getByRole("button", { name: f("loadEarlier", { count: 5 }) })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: f("loadEarlier", { count: 5 }) }));
    expect(owns("Message number 1")).toBe(true);
    expect(screen.queryByRole("button", { name: /earlier message/ })).toBeNull();
    cleanup();
    // Jump to hidden earlier target by quote.
    renderClient(<Panel items={many} />);
    fireEvent.click(screen.getByRole("button", { name: t("research.feed.citeTooltip", { sender: "Ada" }) }));
    expect(owns("Message number 1")).toBe(true);
    expect(screen.queryByRole("button", { name: /earlier message/ })).toBeNull();
    cleanup();
    // Jump to a target inside a thread opens the thread view.
    const withThreadQuote = [...messages, baseMessage({ id: "quote-thread", from: "coder-a", to: "lead", timestamp: now - 5 * minute, summary: "Quote thread reply", body: "Quote thread body", replyToId: "thread-2", citeConfidence: "exact", sequence: 12 })];
    renderClient(<Panel items={withThreadQuote} />);
    fireEvent.click(screen.getByRole("button", { name: t("research.feed.citeTooltip", { sender: "Bob" }) }));
    expect(screen.getByRole("heading", { name: "QA handoff" })).toBeDefined();
    expect(screen.getByText("Thread reply blocked")).toBeDefined();
    cleanup();
  });

  it("keeps delivery state words, loading/no-team/notices texts equal and shows approved 11.5 delivery change", () => {
    const statusTexts = { queued: "Queued", delivered: "Accepted by Paseo (may wait for the recipient’s current turn)", expired: "Expired", uncertain: "Delivery unconfirmed", failed: "Not delivered" };
    for (const [status, text] of Object.entries(statusTexts)) expect(t(`concurrency.${status}`)).toBe(text);
    // New approved behaviour: delivered is hidden while closed and shown above open text; non-normal states show word badges.
    const visuals = buildMemberVisuals({ members: team.members.map((m: any) => ({ ...m, provider: "test" })), orchestratorMemberId: "lead", colors: colors as any, providerIcons: new Map() });
    const renderRow = (message: FeedMessage, expanded: boolean) => renderClient(<KitProvider colors={colors as any} compact={false}><InfoTipHost>
      <FeedMessageRow message={message} context={{ byId: new Map([[message.id, message]]), nameOf: id => team.members.find((m: any) => m.id === id)?.name ?? id,
        visualOf: id => visuals.get(id, id as never), activeIds: new Set(["agent-lead", "agent-coder-a"]), wide: true, onToggleExpand: vi.fn(), onJumpToMessage: vi.fn() }}
        density="normal" expanded={expanded} highlighted={false} /></InfoTipHost></KitProvider>);
    const delivered = baseMessage({ id: "d", summary: "Sync patch", body: "Body", from: "lead", to: "coder-a", agentId: "agent-lead", memberId: "lead", status: "delivered", structured: true });
    const view = renderRow(delivered, false);
    expect(screen.getByText("Sync patch")).toBeDefined();
    expect(screen.queryByText(statusTexts.delivered)).toBeNull();
    view.unmount();
    renderRow(delivered, true);
    expect(screen.getByText(statusTexts.delivered)).toBeDefined();
    expect(screen.getByText("Body")).toBeDefined();
    cleanup();
    // Empty/no-team/notices equal baseline texts (plus four/five distinct empty states from spec 11.14).
    renderClient(<Panel items={[]} loading />);
    expect(screen.getByText(h("loading"))).toBeDefined();
    cleanup();
    renderClient(<Panel items={[]} />);
    expect(screen.getByText(f("noMessages"))).toBeDefined();
    cleanup();
    const openKernel = vi.fn();
    renderClient(<KernelPanelLink.Provider value={openKernel}><KitProvider colors={colors as any} compact={false}><InfoTipHost>
      <TeamFeedPanel workspaceId="wks" navigation={{ openAgent } as any} data={data}
        history={{ pages: [], loading: false, liveErrors: [{ agentId: "agent-coder-a", memberId: "coder-a", error: "Timeline failed" }], unavailable: [{ agentId: "old", memberId: "coder-b" }], retry: vi.fn() } as any}
        team={team} source={{ merged: { orderedMessages: messages, threadTitles }, kernel: { state: "unavailable", confirmedAt: 123 }, loading: false, updatedAt: now } as any}
        filterWindow={null} feedState={{ ...DEFAULT_FEED_STATE }} onFeedStateChange={vi.fn()} overviewFilter={null} onClearOverviewFilter={vi.fn()} onClearOverviewRange={vi.fn()} openConfiguration={vi.fn()} />
    </InfoTipHost></KitProvider></KernelPanelLink.Provider>);
    expect(screen.getByText(new RegExp(en.concurrency.kernelUnavailable))).toBeDefined();
    expect(screen.getByText(new RegExp(t("concurrency.kernelConfirmed").split("{{time}}")[0]!.trim()))).toBeDefined();
    expect(screen.getByRole("button", { name: t("kernelPanel.button.open") })).toBeDefined();
    expect(screen.getByText("Ada: Timeline failed")).toBeDefined();
    expect(screen.getByText(t("research.history.unavailable", { count: 1, members: "Bob" }))).toBeDefined();
    expect(screen.getByRole("button", { name: t("research.retryMessages") })).toBeDefined();
    cleanup();
    renderClient(<Panel teamValue={null} errors={["data warning"]} />);
    expect(screen.getByText(f("noTeam"))).toBeDefined();
    expect(screen.getByRole("button", { name: t("research.setup.createConfiguration") })).toBeDefined();
    expect(screen.getByText("data warning")).toBeDefined();
  });
});
