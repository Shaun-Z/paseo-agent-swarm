// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient } from "./helpers/render-client";
import { chooseRange, closeMap, inMessages, openMap, openMember } from "./helpers/dashboard";
import { SwarmDashboard as ResearchGraph } from "../client/dashboard/SwarmDashboard";
import type { TeamColors } from "../client/TeamControls";
import type { StructuredFeedMessage } from "../shared/team-feed";
import { en, ja, ko, zh } from "../shared/messages";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

const team = {
  version: 2 as const,
  id: "research",
  goal: "",
  workspace: "research",
  commonPromptFiles: [],
  orchestratorMemberId: "lead",
  roles: [
    { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"] },
    { id: "tester", name: "Tester", promptFiles: ["prompts/tester.md"] },
    { id: "reviewer", name: "Reviewer", promptFiles: ["prompts/reviewer.md"] },
  ],
  members: [
    { id: "lead", name: "Anchor", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } },
    { id: "tester", name: "Tester", roleId: "tester", launchSnapshot: { provider: "pi", model: "m" } },
    { id: "reviewer", name: "Reviewer", roleId: "reviewer", launchSnapshot: { provider: "claude", model: "m" } },
  ],
};

function makeState(overrides: {
  identities?: Record<string, string>;
  generatedMembers?: typeof team.members;
  extraMemberStates?: Array<{ id: string; agentId: string | null }>;
  leadAgentId?: string;
  testerAgentId?: string;
  reviewerAgentId?: string;
} = {}) {
  const leadAgentId = overrides.leadAgentId ?? "agent-lead-cur";
  const testerAgentId = overrides.testerAgentId ?? "agent-tester-cur";
  const reviewerAgentId = overrides.reviewerAgentId ?? "agent-reviewer-cur";
  return {
    project: { id: "prj", name: "Demo", root: "/project" },
    workspace: "research",
    file: ".agents/swarms/research.yaml",
    team,
    generatedMembers: overrides.generatedMembers ?? [],
    teamIdEditable: false,
    profiles: [],
    bindings: {},
    identities: overrides.identities ?? {
      [leadAgentId]: "lead",
      [testerAgentId]: "tester",
      [reviewerAgentId]: "reviewer",
    },
    members: [
      { id: "lead", agentId: leadAgentId, status: "idle", pending: false, sessionSettings: null, settingsChanged: false, error: null },
      { id: "tester", agentId: testerAgentId, status: "idle", pending: false, sessionSettings: null, settingsChanged: false, error: null },
      { id: "reviewer", agentId: reviewerAgentId, status: "idle", pending: false, sessionSettings: null, settingsChanged: false, error: null },
      ...(overrides.extraMemberStates ?? []).map(entry => ({
        id: entry.id, agentId: entry.agentId, status: "idle", pending: false, sessionSettings: null, settingsChanged: false, error: null,
      })),
    ],
    errors: [],
  };
}

function ledgerMsg(seq: number, timestamp: number, overrides: Partial<StructuredFeedMessage> = {}): StructuredFeedMessage {
  return {
    seq,
    deliveryId: `deliv-${seq}`,
    fromMemberId: "lead",
    fromAgentId: "agent-lead-cur",
    toMemberId: "tester",
    toAgentId: "agent-tester-cur",
    summary: `Summary ${seq}`,
    body: `Message body ${seq}`,
    timestamp,
    ...overrides,
  };
}

function mockHost(pagesByAgent: Record<string, readonly unknown[]> = {}) {
  const agentListeners = new Set<() => void>();
  return {
    emitAgentUpdate() {
      for (const listener of agentListeners) listener();
    },
    paseo: {
      providers: { snapshot: async () => ({ entries: [] }) },
      agents: {
        subscribe: (listener: () => void) => {
          agentListeners.add(listener);
          return () => agentListeners.delete(listener);
        },
        ref: (id: string) => ({
          timeline: {
            refetch: vi.fn(async () => ({
              agentId: id,
              epoch: "epoch-1",
              startCursor: null,
              endCursor: null,
              hasOlder: false,
              hasNewer: false,
              entries: pagesByAgent[id] ?? [],
            })),
            subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
          },
        }),
      },
    },
  };
}

function StatefulGraph({
  initialTabState,
  data,
  onTabStateChange,
}: {
  initialTabState?: unknown;
  data: ReturnType<typeof makeState>;
  onTabStateChange?: (next: unknown) => void;
}) {
  const [state, setState] = useState<unknown>(initialTabState);
  return (
    <ResearchGraph
      workspaceId="wks"
      data={data as never}
      theme={{ colors }}
      layout={{ compact: false, platform: "web" }}
      tab={{
        state,
        setState: (next: unknown) => {
          setState(next);
          onTabStateChange?.(next);
        },
      } as never}
    />
  );
}

function setupRpc(messages: StructuredFeedMessage[]) {
  let feedCalls = 0;
  mockRpc.mockImplementation(async name => {
    if (name === "research.feed") {
      feedCalls++;
      return { teamId: "research", messages, events: [] };
    }
    throw new Error(`Unexpected RPC: ${name}`);
  });
  return {
    getFeedCalls: () => feedCalls,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TASK-059 Overview merged team ledger & range", () => {
  it("renders a ledger-only message (including archived sessions and generated members) as a directed edge and Recent messages entry with member names", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = mockHost({});
    mockPaseo.mockReturnValue(h.paseo);
    setupRpc([
      ledgerMsg(101, NOW - 10 * 60_000, {
        fromMemberId: "tester",
        fromAgentId: "agent-tester-archived-1",
        toMemberId: "reviewer",
        toAgentId: "agent-reviewer-archived-2",
        summary: "Archived session handoff summary",
        body: "Archived session handoff body",
      }),
      ledgerMsg(102, NOW - 5 * 60_000, {
        fromMemberId: "lead",
        fromAgentId: "agent-lead-cur",
        toMemberId: "gen-helper",
        toAgentId: "agent-gen-helper",
        summary: "Generated helper task summary",
        body: "Generated helper task body",
      }),
    ]);

    renderClient(<StatefulGraph data={makeState({
      generatedMembers: [
        { id: "gen-helper", name: "Helper", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
      ],
      extraMemberStates: [{ id: "gen-helper", agentId: "agent-gen-helper" }],
      identities: {
        "agent-lead-cur": "lead",
        "agent-tester-cur": "tester",
        "agent-reviewer-cur": "reviewer",
        "agent-tester-archived-1": "tester",
        "agent-reviewer-archived-2": "reviewer",
        "agent-gen-helper": "gen-helper",
      },
    })} />);

    // The card of a member names the newest message to it, so a summary can be there twice.
    expect(await screen.findAllByText("Archived session handoff summary")).toHaveLength(2);
    expect(screen.getAllByText("Generated helper task summary")).toHaveLength(2);
    await openMap();
    expect(await screen.findByTestId("constellation-communication-reviewer-tester")).toBeDefined();
    expect(screen.getByTestId("constellation-communication-gen-helper-lead")).toBeDefined();
    expect(screen.getByTestId("constellation-node-gen-helper")).toBeDefined();
    expect(screen.queryByText(/No recorded member messages/)).toBeNull();
  });

  it("deduplicates a message present in both the ledger and a session timeline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const tsIso = new Date(NOW - 5 * 60_000).toISOString();
    const h = mockHost({
      "agent-tester-cur": [
        {
          seqStart: 1,
          seqEnd: 1,
          timestamp: tsIso,
          item: {
            type: "tool_call",
            messageId: "deliv-102",
            agentMessage: {
              event: "message",
              sender: { id: "agent-lead-cur", title: "Anchor" },
              text: "[#102 | task] Summary: Same message summary\n\nSame message body",
            },
          },
        },
      ],
    });
    mockPaseo.mockReturnValue(h.paseo);
    setupRpc([
      ledgerMsg(102, NOW - 5 * 60_000, {
        summary: "Same message summary",
        body: "Same message body",
      }),
    ]);

    renderClient(<StatefulGraph data={makeState()} />);

    await openMap();
    expect(await screen.findByTestId("constellation-communication-lead-tester")).toBeDefined();
    await closeMap();
    expect(inMessages().getAllByText("Same message summary")).toHaveLength(1);
    fireEvent.click(inMessages().getByText("Same message summary"));
    expect(await screen.findByRole("button", { name: "All (1)" })).toBeDefined();
  });

  function renderBoundaryFixture() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = mockHost({
      "agent-tester-archived": [
        {
          seqStart: 9,
          seqEnd: 9,
          // Missing timestamp -> timestamp === null in feed
          item: {
            type: "tool_call",
            callId: "null-ts-call",
            agentMessage: {
              event: "message",
              sender: { id: "agent-lead-cur", title: "Anchor" },
              text: "Null timestamp timeline message",
            },
          },
        },
      ],
    });
    mockPaseo.mockReturnValue(h.paseo);
    setupRpc([
      ledgerMsg(1, NOW + 60_000, { summary: "msg-future" }),
      ledgerMsg(2, NOW - HOUR, { summary: "msg-1h-edge" }),
      ledgerMsg(3, NOW - HOUR - 1, { summary: "msg-1h-out" }),
      ledgerMsg(4, NOW - DAY, { summary: "msg-24h-edge" }),
      ledgerMsg(5, NOW - DAY - 1, { summary: "msg-24h-out" }),
      ledgerMsg(6, NOW - 7 * DAY, { summary: "msg-7d-edge" }),
      ledgerMsg(7, NOW - 7 * DAY - 1, { summary: "msg-7d-out" }),
    ]);

    renderClient(<StatefulGraph data={makeState({
      identities: {
        "agent-lead-cur": "lead",
        "agent-tester-cur": "tester",
        "agent-reviewer-cur": "reviewer",
        "agent-tester-archived": "tester",
      },
    })} />);
  }

  it("defaults to 24h, includes future and exact 24h boundary, and excludes older/null messages", async () => {
    renderBoundaryFixture();
    await openMap();
    expect(await screen.findByTestId("constellation-communication-lead-tester")).toBeDefined();
    await closeMap();
    expect(inMessages().getByText("msg-future")).toBeDefined();
    expect(inMessages().getByText("msg-24h-edge")).toBeDefined();
    expect(inMessages().queryByText("msg-24h-out")).toBeNull();
    expect(inMessages().queryByText("Null timestamp timeline message")).toBeNull();
    await openMember("lead");
    fireEvent.click(screen.getByRole("button", { name: "View messages" }));
    expect(await screen.findByRole("button", { name: "All (4)" })).toBeDefined();
  });

  it("enforces inclusive 1h boundary, includes future timestamps, and excludes 1h+1ms and null timestamps", async () => {
    renderBoundaryFixture();
    await openMap();
    expect(await screen.findByTestId("constellation-communication-lead-tester")).toBeDefined();
    await closeMap();
    await chooseRange("1h");
    expect(await inMessages().findByText("msg-1h-edge")).toBeDefined();
    expect(inMessages().queryByText("msg-1h-out")).toBeNull();
    expect(inMessages().queryByText("Null timestamp timeline message")).toBeNull();
    await openMember("lead");
    fireEvent.click(screen.getByRole("button", { name: "View messages" }));
    expect(await screen.findByRole("button", { name: "All (2)" })).toBeDefined();
  });

  it("enforces inclusive 7d boundary, excludes 7d+1ms/null timestamps, and caps Recent at newest 5", async () => {
    renderBoundaryFixture();
    await openMap();
    expect(await screen.findByTestId("constellation-communication-lead-tester")).toBeDefined();
    await closeMap();
    await chooseRange("7d");
    expect(await inMessages().findByText("msg-24h-out")).toBeDefined();
    expect(inMessages().getByText("msg-future")).toBeDefined();
    expect(inMessages().queryByText("msg-7d-edge")).toBeNull();
    expect(inMessages().queryByText("msg-7d-out")).toBeNull();
    expect(screen.queryByText("Null timestamp timeline message")).toBeNull();
    await openMember("lead");
    fireEvent.click(screen.getByRole("button", { name: "View messages" }));
    expect(await screen.findByRole("button", { name: "All (6)" })).toBeDefined();
  });

  it("includes older, future, and undated messages in All", async () => {
    renderBoundaryFixture();
    await openMap();
    expect(await screen.findByTestId("constellation-communication-lead-tester")).toBeDefined();
    await closeMap();
    await chooseRange("all");
    await openMember("lead");
    fireEvent.click(screen.getByRole("button", { name: "View messages" }));
    expect(await screen.findByRole("button", { name: "All (8)" })).toBeDefined();
  });

  it("persists range in tab state and loads legacy saved tab state without a range field as 24h", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = mockHost({});
    mockPaseo.mockReturnValue(h.paseo);
    setupRpc([
      ledgerMsg(1, NOW - 30 * 60_000, { summary: "Recent msg" }),
      ledgerMsg(2, NOW - 3 * DAY, { summary: "Older msg" }),
    ]);

    const legacyTabState = {
      section: "overview",
      mode: "channel",
      density: "normal",
      showOrchestratorReplies: true,
      showAllReplies: false,
      showEvents: false,
    };
    const onTabStateChange = vi.fn();
    const view = renderClient(<StatefulGraph initialTabState={legacyTabState} data={makeState()} onTabStateChange={onTabStateChange} />);

    // Legacy state loads as default 24h (only 1 message)
    expect(await inMessages().findByText("Recent msg")).toBeDefined();
    expect(inMessages().queryByText("Older msg")).toBeNull();

    // Switch to 7d and verify persisted in tab state
    await chooseRange("7d");
    expect(await inMessages().findByText("Older msg")).toBeDefined();
    expect(onTabStateChange).toHaveBeenCalled();
    const lastSaved = onTabStateChange.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(lastSaved?.timeRange).toBe("7d");
    view.unmount();

    // Remount with saved tab state -> stays on 7d (2 messages)
    renderClient(<StatefulGraph initialTabState={lastSaved} data={makeState()} />);
    expect(await inMessages().findByText("Older msg")).toBeDefined();
  });

  it("shows an empty-range hint with one-tap Show all when only older messages exist, and no Show all when empty everywhere", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = mockHost({});
    mockPaseo.mockReturnValue(h.paseo);
    setupRpc([
      ledgerMsg(1, NOW - 3 * DAY, { summary: "Three days old message" }),
    ]);

    const first = renderClient(<StatefulGraph data={makeState()} />);

    // In default 24h, range is empty while older messages exist -> show-all hint appears
    const showAllBtn = await screen.findByRole("button", { name: /show all/i });
    fireEvent.click(showAllBtn);

    await openMap();
    expect(await screen.findByTestId("constellation-communication-lead-tester")).toBeDefined();
    await closeMap();
    expect(inMessages().getByText("Three days old message")).toBeDefined();
    first.unmount();

    // Completely empty team -> no Show all hint
    setupRpc([]);
    renderClient(<StatefulGraph data={makeState()} />);
    expect(await screen.findByText("No recorded member messages.")).toBeDefined();
    expect(screen.queryByRole("button", { name: /show all/i })).toBeNull();
  });

  it("opens Feed filtered to the clicked edge pair and active range, allows clearing the range while preserving persisted Overview range, and keeps direct Feed tab unfiltered", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = mockHost({});
    mockPaseo.mockReturnValue(h.paseo);
    setupRpc([
      ledgerMsg(1, NOW - 1 * HOUR, { summary: "In-range one", body: "In-range body one" }),
      ledgerMsg(2, NOW - 2 * HOUR, { summary: "In-range two", body: "In-range body two" }),
      ledgerMsg(3, NOW - 3 * DAY, { summary: "Old three", body: "Old body three" }),
      ledgerMsg(4, NOW - 4 * DAY, { summary: "Old four", body: "Old body four" }),
      ledgerMsg(5, NOW - 5 * DAY, { summary: "Old five", body: "Old body five" }),
      ledgerMsg(6, NOW - 30 * 60_000, {
        fromMemberId: "reviewer",
        fromAgentId: "agent-reviewer-cur",
        toMemberId: "lead",
        toAgentId: "agent-lead-cur",
        summary: "Other pair msg",
        body: "Other pair body",
      }),
    ]);

    const onTabStateChange = vi.fn();
    const view = renderClient(<StatefulGraph data={makeState()} onTabStateChange={onTabStateChange} />);

    const recentPairItem = await inMessages().findByText("In-range one");
    fireEvent.click(recentPairItem);

    // Feed shows the 2 in-range messages for Anchor -> Tester (not the 3 older ones, not the other pair)
    expect(await screen.findByRole("button", { name: "All (2)" })).toBeDefined();
    expect(screen.getByText("In-range one")).toBeDefined();
    expect(screen.getByText("In-range two")).toBeDefined();
    expect(screen.queryByText("Old three")).toBeNull();
    expect(screen.queryByText("Other pair msg")).toBeNull();

    // Clearing the applied range chip in Feed reveals all 5 messages for Anchor -> Tester, leaving Overview timeRange at 24h
    const clearRangeBtn = screen.getByRole("button", { name: "Clear 24h range" });
    fireEvent.click(clearRangeBtn);
    expect(await screen.findByRole("button", { name: "All (5)" })).toBeDefined();
    expect(screen.getByText("Old three")).toBeDefined();
    expect(screen.getByText("Old four")).toBeDefined();
    expect(screen.getByText("Old five")).toBeDefined();
    expect(screen.queryByText("Other pair msg")).toBeNull();

    // Returning to Overview still uses 24h
    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    expect(await inMessages().findByText("In-range one")).toBeDefined();
    expect(inMessages().queryByText("Old three")).toBeNull();
    expect((onTabStateChange.mock.calls.at(-1)?.[0] as Record<string, unknown>)?.timeRange).toBe("24h");
    view.unmount();

    // Direct switch to Team feed without clicking a pair/node does not inherit Overview's 24h range
    renderClient(<StatefulGraph data={makeState()} />);
    await inMessages().findByText("In-range one");
    fireEvent.click(screen.getByRole("tab", { name: "Swarm feed" }));
    expect(await screen.findByRole("button", { name: "All (6)" })).toBeDefined();
    expect(screen.getByText("Old three")).toBeDefined();
    expect(screen.getByText("Other pair msg")).toBeDefined();
  });

  it("does not add extra research.feed fetches per poll or when switching between Overview and Feed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const h = mockHost({});
    mockPaseo.mockReturnValue(h.paseo);
    const rpc = setupRpc([ledgerMsg(1, NOW - 10 * 60_000, { summary: "Poll check msg" })]);

    renderClient(<StatefulGraph data={makeState()} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(rpc.getFeedCalls()).toBe(1);

    // Switching Overview -> Feed -> Overview reuses the same ledger query without extra fetches
    fireEvent.click(screen.getByRole("tab", { name: "Swarm feed" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(rpc.getFeedCalls()).toBe(1);

    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(rpc.getFeedCalls()).toBe(1);

    // A single 5s poll cycle produces at most 1 research.feed fetch (not 2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(rpc.getFeedCalls()).toBe(2);

    // An agent update notification triggers at most 1 debounced research.feed fetch
    act(() => {
      h.emitAgentUpdate();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(rpc.getFeedCalls()).toBe(3);
  });

  it("defines all TASK-059 messageRange strings and placeholders in en, ko, ja, and zh", () => {
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      const range = resource.research.messageRange;
      for (const key of ["label", "1h", "24h", "7d", "all", "empty", "clear"] as const) {
        expect(typeof range[key], `${locale}.${key}`).toBe("string");
        expect(range[key].trim().length, `${locale}.${key}`).toBeGreaterThan(0);
      }
      expect(range.empty, locale).toContain("{{range}}");
      expect(range.clear, locale).toContain("{{range}}");
      expect(typeof resource.research.noMessages, locale).toBe("string");
      expect(resource.research.noMessages.trim().length, locale).toBeGreaterThan(0);
    }
  });
});
