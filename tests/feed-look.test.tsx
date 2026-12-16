// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient } from "./helpers/render-client";
import { SwarmDashboard } from "../client/dashboard/SwarmDashboard";
import { FeedMessageRow } from "../client/feed/FeedMessageRow";
import { dayLabel, deliveryOf, timeOf } from "../client/feed/format";
import { KitProvider } from "../client/kit/theme";
import { en } from "../shared/messages";

const colors = { surface0: "#ffffff", surface1: "#f5f5f5", surface2: "#eeeeee", border: "#dddddd", foreground: "#111111", foregroundMuted: "#666666", accent: "#1f6b45", accentForeground: "#ffffff",
  statusSuccess: "#1f6b45", statusWarning: "#a05a00", statusDanger: "#b00020" };
const ids = ["lead", "alpha", "beta"];
const sent = (seq: number, from: string, to: string, summary: string, deliveryStatus?: string) => ({ seq, deliveryId: `d-${seq}`, fromMemberId: from, fromAgentId: `${from}-agent`, toMemberId: to, toAgentId: `${to}-agent`,
  summary, body: `Body of ${summary}`, timestamp: Date.now() - (60 - seq) * 60_000, ...(deliveryStatus && { deliveryStatus }) });
const saved = vi.fn(), opened = vi.fn();
let feed: object[] = [];
beforeEach(() => {
  mockRpc.mockImplementation(async name => { if (name === "research.feed") return { teamId: "demo", messages: feed, events: [] }; throw new Error(name); });
  mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: [] }) }, agents: { subscribe: () => () => {}, ref: (agentId: string) => ({ timeline: {
    refetch: async () => ({ agentId, epoch: "1", entries: [], startCursor: null, endCursor: null, hasOlder: false, hasNewer: false }), subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) } }) } });
});
function show(state: object = {}) {
  const data = { project: { id: "p", name: "Demo", root: "/project" }, workspace: "Demo", file: "demo.yaml", profiles: [], bindings: {}, errors: [], identities: {},
    team: { version: 2, id: "demo", goal: "", workspace: "Demo", commonPromptFiles: [], orchestratorMemberId: "lead", roles: [{ id: "r", name: "R", promptFiles: [] }],
      members: ids.map(id => ({ id, name: id.toUpperCase(), roleId: "r", launchSnapshot: { provider: "claude" } })) },
    members: ids.map(id => ({ id, agentId: `${id}-agent`, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false })) };
  return renderClient(<SwarmDashboard workspaceId="w" data={data as never} theme={{ colors } as never} layout={{ compact: false, platform: "web" }} navigation={{ openAgent: opened } as never}
    tab={{ state: { section: "feed", mode: "all", ...state }, setState: saved } as never} />);
}
const bubble = (text: string) => screen.findByRole("button", { name: new RegExp(`, ${text}(,|$)`) });

describe("state of delivery", () => {
  it.each([["queued", "Queued"], ["expired", "Expired"], ["uncertain", "Delivery unconfirmed"], ["failed", "Not delivered"]])("shows %s in words, also in compact and for a screen reader", async (status, words) => {
    feed = [sent(1, "lead", "alpha", "Hello", status)];
    for (const density of ["normal", "compact"]) {
      const view = show({ density });
      expect((await bubble("Hello")).getAttribute("aria-label")).toMatch(new RegExp(`^LEAD to ALPHA, Hello, ${words}, `));
      expect(screen.getByText(words)).toBeTruthy();
      view.unmount();
    }
  });
  it("says the normal state only above the open text, and nothing without a state", async () => {
    feed = [sent(1, "lead", "alpha", "Hello", "delivered"), sent(2, "alpha", "lead", "Bare")];
    show();
    const hello = await bubble("Hello");
    expect(hello.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(en.concurrency.delivered)).toBeNull();
    fireEvent.click(hello);
    expect(screen.getByText(en.concurrency.delivered)).toBeTruthy();
    expect(screen.getByText("Body of Hello")).toBeTruthy();
    expect((await bubble("Hello")).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(await bubble("Bare"));
    expect(screen.getAllByText(en.concurrency.delivered)).toHaveLength(1);
  });
  it("knows no state of a message that Paseo delivered on its own", () => {
    expect(deliveryOf({ structured: false, status: "failed" })).toBeUndefined();
    expect(deliveryOf({ structured: true, status: "toString" })).toBeUndefined();
    expect(deliveryOf({ structured: true, status: "failed" })).toEqual({ state: "failed", tone: "danger" });
  });
});

describe("filters", () => {
  it("sets and clears the one member, and clears everything with one button", async () => {
    feed = [sent(1, "lead", "alpha", "First"), sent(2, "lead", "beta", "Second")];
    show();
    await bubble("First");
    fireEvent.click(screen.getByRole("button", { name: "Member: All participants" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "ALPHA" }));
    await waitFor(() => expect(screen.queryByText("Second")).toBeNull());
    expect(screen.getByText("First")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Member: ALPHA" }));
    const chosen = await screen.findByRole("menuitemradio", { name: "ALPHA" });
    expect(chosen.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(chosen);
    expect(await screen.findByText("Second")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: en.research.feed.searchPlaceholder }), { target: { value: "nowhere" } });
    expect(screen.getByText(en.research.feed.feedEmpty)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: en.research.feed.clearFilters }));
    expect(await screen.findByText("First")).toBeTruthy();
  });
  it("keeps the choices of the View menu in the stored state, each with its mark", async () => {
    feed = [sent(1, "lead", "alpha", "First")];
    show();
    await bubble("First");
    fireEvent.click(screen.getByRole("button", { name: en.research.feed.view }));
    expect((await screen.findByRole("menuitemradio", { name: "Cozy" })).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemradio", { name: "Compact" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("menuitemcheckbox", { name: "Orchestrator replies" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "System events" }));
    expect(saved).toHaveBeenLastCalledWith(expect.objectContaining({ section: "feed", mode: "all", density: "normal", showOrchestratorReplies: true, showAllReplies: false, showEvents: true }));
  });
  it("tells an empty feed, an empty list of threads and no match apart", async () => {
    feed = [];
    const view = show();
    expect(await screen.findByText(en.research.feed.noMessages)).toBeTruthy();
    view.unmount();
    show({ mode: "threads" });
    expect(await screen.findByText(en.research.feed.threadEmpty)).toBeTruthy();
    expect(screen.queryByRole("button", { name: en.research.feed.clearFilters })).toBeNull();
  });
});

describe("actions of an open message", () => {
  it("asks whose chat to open, with the names", async () => {
    feed = [sent(1, "lead", "alpha", "First")];
    show();
    fireEvent.click(await bubble("First"));
    for (const [name, agentId] of [["LEAD", "lead-agent"], ["ALPHA", "alpha-agent"]] as const) {
      fireEvent.click(screen.getByRole("button", { name: en.research.constellation.openChat }));
      fireEvent.click(await screen.findByRole("menuitem", { name: new RegExp(`^${name}`) }));
      expect(opened).toHaveBeenLastCalledWith({ agentId });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    }
  });
  it.each([["the sender and the recipient are one session", "a"], ["the sender is not known", undefined]])("opens the only chat at once when %s", (_, fromAgentId) => {
    opened.mockClear();
    const visual = { id: "alpha", monogram: "A", hueName: null, isUser: false, isOrchestrator: false, avatarBg: "#333333", avatarFg: "#ffffff", nameColor: "#333333", bubbleBg: "", bubbleBorder: "", citeBar: "#333333", citeBg: "", badgeBg: "" };
    renderClient(<KitProvider colors={colors} compact={false}><FeedMessageRow message={{ id: "m", kind: "message", from: "alpha", agentId: "a", memberId: "alpha", fromAgentId, timestamp: 0, sequence: 1, summary: "Answer", body: "Answer", truncated: false, tags: [], fileCount: 0, structured: true }}
      density="normal" expanded highlighted={false} context={{ byId: new Map(), nameOf: id => id, visualOf: () => visual, activeIds: new Set(["a"]), onToggleExpand() {}, onJumpToMessage() {}, navigation: { openAgent: opened } as never }} /></KitProvider>);
    fireEvent.click(screen.getByRole("button", { name: en.research.constellation.openChat }));
    expect(opened).toHaveBeenCalledWith({ agentId: "a" });
  });
  it("leaves the width of a narrow compact row to its text: the blocker stays, another tag is only in the name", async () => {
    feed = [{ ...sent(1, "lead", "alpha", "First"), tag: "task" }, { ...sent(2, "alpha", "lead", "Second"), tag: "blocker" }];
    show({ density: "compact" });
    expect((await bubble("First")).getAttribute("aria-label")).toMatch(/, First, Task, /);
    expect(screen.queryByText("Task")).toBeNull();
    expect(screen.getByText("Blocker")).toBeTruthy();
    fireEvent.click(await bubble("First"));
    expect(screen.getByText("Task")).toBeTruthy();
  });
});

describe("threads and quotes", () => {
  it("opens a thread from the list of threads and closes it again", async () => {
    feed = [{ ...sent(1, "lead", "alpha", "First"), threadId: "cards", threadTitle: "Cards" }, { ...sent(2, "alpha", "lead", "Second"), threadId: "cards", threadTitle: "Cards", tag: "blocker" }];
    show({ mode: "threads" });
    const row = await screen.findByRole("button", { name: /^Cards, Blocker, 2 messages, LEAD, ALPHA, / });
    fireEvent.click(row);
    expect(await screen.findByText("Second")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: en.research.feed.backToChannel }));
    await waitFor(() => expect(screen.queryByText("Second")).toBeNull());
    expect(screen.getByRole("button", { name: /^Cards, / })).toBeTruthy();
  });
  it("says that a quoted message is not loaded, without a control that does nothing", () => {
    const message = { id: "m", kind: "message", from: "alpha", to: "lead", agentId: "a", memberId: "lead", timestamp: 0, sequence: 1, summary: "Answer", body: "Answer", truncated: false, tags: [], fileCount: 0, structured: true, replyToId: "gone" } as const;
    const visual = { id: "alpha", monogram: "A", hueName: null, isUser: false, isOrchestrator: false, avatarBg: "#333333", avatarFg: "#ffffff", nameColor: "#333333", bubbleBg: "", bubbleBorder: "", citeBar: "#333333", citeBg: "", badgeBg: "" };
    renderClient(<KitProvider colors={colors} compact={false}><FeedMessageRow message={{ ...message, tags: [] }} density="normal" expanded={false} highlighted={false}
      context={{ byId: new Map(), nameOf: id => id, visualOf: () => visual, activeIds: new Set(["a"]), onToggleExpand() {}, onJumpToMessage() {} }} /></KitProvider>);
    expect(screen.getByText(en.research.feed.citeMissing)).toBeTruthy();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });
});

describe("days and times", () => {
  const now = new Date(2027, 0, 1, 9), words = { today: "Today", yesterday: "Yesterday" };
  it("names today and yesterday, also over a new year, and dates in the given language", () => {
    expect(dayLabel("2027-01-01", now, words, "en")).toBe("Today");
    expect(dayLabel("2026-12-31", now, words, "en")).toBe("Yesterday");
    expect(dayLabel("2026-12-24", now, words, "en")).toBe("Thu, December 24, 2026");
    expect(dayLabel("2026-12-24", now, words, "zh")).toContain("2026年12月24日");
  });
  it("adds the day to a time of another day", () => {
    const at = new Date(2026, 11, 24, 8, 5).getTime();
    expect(timeOf(at, now.getTime())).toMatch(/24/);
    expect(timeOf(at, at)).not.toMatch(/24/);
    expect(timeOf(null)).toBe("");
  });
});
