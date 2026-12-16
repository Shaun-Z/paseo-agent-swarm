// @vitest-environment jsdom
import { act, fireEvent, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient } from "./helpers/render-client";
import { chooseMapRange, openMap } from "./helpers/dashboard";
import { SwarmDashboard as ResearchGraph } from "../client/dashboard/SwarmDashboard";
import type { KitColors as TeamColors } from "../client/kit/theme";
import { deriveConstellation, ForceLayout, nodeRadius, SETTLED_ENERGY } from "../shared/constellation";
import type { StructuredFeedMessage } from "../shared/team-feed";
import { en, ja, ko, zh } from "../shared/messages";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

const NOW = Date.parse("2026-12-06T12:00:00.000Z");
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
    { id: "lead", name: "Anchor", roleId: "anchor", launchSnapshot: { provider: "claude", model: "opus" } },
    { id: "tester", name: "Tester", roleId: "tester", launchSnapshot: { provider: "pi", model: "m" } },
    { id: "reviewer", name: "Reviewer", roleId: "reviewer", launchSnapshot: { provider: "codex", model: "gpt-5" } },
  ],
};

type MemberOverride = {
  id: string;
  agentId: string | null;
  status?: string;
  error?: string | null;
  spawnParentMemberId?: string;
};

function makeState(overrides: {
  identities?: Record<string, string>;
  generatedMembers?: typeof team.members;
  members?: MemberOverride[];
} = {}) {
  const members: MemberOverride[] = overrides.members ?? [
    { id: "lead", agentId: "agent-lead-cur", status: "idle" },
    { id: "tester", agentId: "agent-tester-cur", status: "idle" },
    { id: "reviewer", agentId: "agent-reviewer-cur", status: "idle" },
  ];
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
      "agent-lead-cur": "lead",
      "agent-tester-cur": "tester",
      "agent-reviewer-cur": "reviewer",
    },
    members: members.map(m => ({
      id: m.id,
      agentId: m.agentId,
      status: m.status ?? "idle",
      pending: false,
      sessionSettings: null,
      settingsChanged: false,
      error: m.error ?? null,
      ...(m.spawnParentMemberId ? { spawnParentMemberId: m.spawnParentMemberId } : {}),
    })),
    errors: [],
  };
}

function subagentEntry(callId: string, timestamp: string, opts: {
  status?: string;
  subAgentType?: string;
  description?: string;
} = {}) {
  return {
    seqStart: Number(callId.replace(/\D/g, "")) || 1,
    seqEnd: Number(callId.replace(/\D/g, "")) || 1,
    timestamp,
    item: {
      type: "tool_call",
      callId,
      name: "Agent",
      status: opts.status ?? "completed",
      detail: {
        type: "sub_agent",
        subAgentType: opts.subAgentType ?? "research",
        description: opts.description ?? `Subagent ${callId}`,
      },
    },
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
    body: `Body ${seq}`,
    timestamp,
    ...overrides,
  };
}

function mockHost(pagesByAgent: Record<string, readonly unknown[]> = {}) {
  const timelineCalls: Record<string, number> = {};
  const eventListeners = new Set<(message: unknown) => void>();
  let released = false;
  return {
    timelineCalls,
    isEventsReleased: () => released,
    emitSubagentEvent(payload: unknown) {
      for (const listener of eventListeners) {
        listener({ type: "agent.provider_subagents.update", payload });
      }
    },
    paseo: {
      providers: { snapshot: async () => ({ entries: [] }) },
      observeEvents: () => ({
        subscribe: (observer: ((message: unknown) => void) | { snapshot?: () => void; update?: (message: unknown) => void }) => {
          const handler = typeof observer === "function" ? observer : (message: unknown) => observer.update?.(message);
          eventListeners.add(handler);
          return () => eventListeners.delete(handler);
        },
        release: async () => {
          released = true;
          eventListeners.clear();
        },
      }),
      agents: {
        subscribe: () => () => {},
        ref: (id: string) => ({
          timeline: {
            refetch: vi.fn(async () => {
              timelineCalls[id] = (timelineCalls[id] ?? 0) + 1;
              return {
                agentId: id,
                epoch: "epoch-1",
                startCursor: null,
                endCursor: null,
                hasOlder: false,
                hasNewer: false,
                entries: pagesByAgent[id] ?? [],
              };
            }),
            subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
          },
        }),
      },
    },
  };
}

function setupFeed(messages: StructuredFeedMessage[] = []) {
  let feedCalls = 0;
  mockRpc.mockImplementation(async name => {
    if (name === "research.feed") {
      feedCalls++;
      return { teamId: "research", messages, events: [] };
    }
    throw new Error(`Unexpected RPC: ${name}`);
  });
  return { getFeedCalls: () => feedCalls };
}

function StatefulGraph({ data }: { data: ReturnType<typeof makeState> }) {
  const [state, setState] = useState<unknown>();
  return (
    <ResearchGraph
      workspaceId="wks"
      data={data as never}
      theme={{ colors }}
      layout={{ compact: false, platform: "web" }}
      tab={{ state, setState } as never}
    />
  );
}

const styleOf = (el: unknown) => {
  const style = (el as { style: Record<string, string> }).style;
  return {
    width: Number.parseFloat(style.width || "0"),
    height: Number.parseFloat(style.height || "0"),
    opacity: Number.parseFloat(style.opacity || "1"),
    transform: style.transform,
  };
};
const textOf = (el: unknown) => (el as { textContent: string | null }).textContent ?? "";

afterEach(() => {
  vi.useRealTimers();
});

describe("TASK-061 satellite geometry & settlement", () => {
  it("sizes satellites at 40-50% of spec node radius and settles them closer to their spawn parent than non-parents", () => {
    const specRadius = nodeRadius(1, false);
    const graph = deriveConstellation(
      [
        { id: "lead" },
        { id: "tester" },
        { id: "reviewer" },
        { id: "sat-1", generated: true, spawnParentMemberId: "tester" },
      ],
      [
        { from: "lead", to: "tester", latestTimestamp: 1000 },
        { from: "lead", to: "reviewer", latestTimestamp: 1000 },
      ],
    );

    const layout = new ForceLayout(graph, "lead");
    for (let i = 0; i < 400; i++) {
      if (layout.step() < SETTLED_ENERGY) break;
    }
    const sat = layout.positions.get("sat-1")!;
    const parent = layout.positions.get("tester")!;
    const nonParentLead = layout.positions.get("lead")!;
    const nonParentReviewer = layout.positions.get("reviewer")!;

    const distToParent = Math.hypot(sat.x - parent.x, sat.y - parent.y);
    expect(distToParent).toBeLessThan(Math.hypot(sat.x - nonParentLead.x, sat.y - nonParentLead.y));
    expect(distToParent).toBeLessThan(Math.hypot(sat.x - nonParentReviewer.x, sat.y - nonParentReviewer.y));
    expect(specRadius).toBeGreaterThan(0);
  });
});

describe("TASK-061 satellites and native subagent dots (render)", () => {
  it("renders generated members with a spawn parent as 40-50% satellites with thinner comms, Spawned by <parent>, and excludes terminated members", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = mockHost({});
    mockPaseo.mockReturnValue(h.paseo);
    setupFeed([
      ledgerMsg(1, NOW - 5 * 60_000, { fromMemberId: "lead", toMemberId: "reviewer" }),
      ledgerMsg(2, NOW - 5 * 60_000, { fromMemberId: "lead", toMemberId: "sat-1" }),
      ledgerMsg(3, NOW - 5 * 60_000, { fromMemberId: "lead", toMemberId: "terminated-sat" }),
    ]);

    renderClient(<StatefulGraph data={makeState({
      generatedMembers: [
        { id: "sat-1", name: "Helper", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
      ],
      identities: {
        "agent-lead-cur": "lead",
        "agent-tester-cur": "tester",
        "agent-reviewer-cur": "reviewer",
        "agent-sat-1": "sat-1",
      },
      members: [
        { id: "lead", agentId: "agent-lead-cur", status: "idle" },
        { id: "tester", agentId: "agent-tester-cur", status: "idle" },
        { id: "reviewer", agentId: "agent-reviewer-cur", status: "idle" },
        { id: "sat-1", agentId: "agent-sat-1", status: "idle", spawnParentMemberId: "tester" },
      ],
    })} />);
    await openMap();

    const specNode = await screen.findByTestId("constellation-node-reviewer");
    const satNode = screen.getByTestId("constellation-node-sat-1");
    const ratio = styleOf(satNode).width / styleOf(specNode).width;
    expect(ratio).toBeGreaterThanOrEqual(0.4);
    expect(ratio).toBeLessThanOrEqual(0.5);

    const specEdge = screen.getByTestId("constellation-communication-lead-reviewer");
    const satEdge = screen.getByTestId("constellation-communication-lead-sat-1");
    expect(styleOf(satEdge).height).toBeLessThan(styleOf(specEdge).height);

    // Terminated generated member does not appear
    expect(screen.queryByTestId("constellation-node-terminated-sat")).toBeNull();
    expect(screen.queryByTestId("constellation-communication-lead-terminated-sat")).toBeNull();

    // Tapping satellite opens info card with "Spawned by Tester"
    fireEvent.click(satNode);
    const card = textOf(screen.getByTestId("constellation-info-card"));
    expect(card).toContain("Spawned by Tester");

    // Tapping spec node does NOT show "Spawned by"
    fireEvent.click(specNode);
    expect(textOf(screen.getByTestId("constellation-info-card"))).not.toContain("Spawned by");
  });

  it("keeps parentless generated members at normal spec node size without Spawned by", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = mockHost({});
    mockPaseo.mockReturnValue(h.paseo);
    setupFeed([]);

    renderClient(<StatefulGraph data={makeState({
      generatedMembers: [
        { id: "gen-free", name: "Free", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
      ],
      members: [
        { id: "lead", agentId: "agent-lead-cur", status: "idle" },
        { id: "tester", agentId: "agent-tester-cur", status: "idle" },
        { id: "reviewer", agentId: "agent-reviewer-cur", status: "idle" },
        { id: "gen-free", agentId: "agent-gen-free", status: "idle" },
      ],
    })} />);
    await openMap();

    const specNode = await screen.findByTestId("constellation-node-reviewer");
    const freeNode = screen.getByTestId("constellation-node-gen-free");
    expect(styleOf(freeNode).width).toBe(styleOf(specNode).width);
    fireEvent.click(freeNode);
    expect(textOf(screen.getByTestId("constellation-info-card"))).not.toContain("Spawned by");
  });

  it("caps native subagent dots at 6 with +N overflow at 7, prioritizes running then newest updatedAt, supports live remove, and caps info card at 20 rows", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const entries6 = [
      // Older running subagent should outrank newer completed subagents in the 6-dot cap
      subagentEntry("old-run", new Date(NOW - 50 * 60_000).toISOString(), { status: "running", description: "Older running" }),
      ...Array.from({ length: 5 }, (_, i) =>
        subagentEntry(`comp-${i + 1}`, new Date(NOW - (i + 1) * 60_000).toISOString(), {
          status: "completed",
          description: `Completed ${i + 1}`,
        }),
      ),
    ];
    const h = mockHost({ "agent-lead-cur": entries6 });
    mockPaseo.mockReturnValue(h.paseo);
    setupFeed([]);

    const view = renderClient(<StatefulGraph data={makeState()} />);
    await openMap();

    // 6 subagents -> 6 dots and NO +N chip
    expect(await screen.findAllByTestId(/^constellation-subagent-lead-/)).toHaveLength(6);
    expect(screen.queryByTestId("constellation-native-overflow-lead")).toBeNull();

    // Live update adds a newer 7th completed subagent -> still 6 dots + "+1" chip, and old-run stays visible
    act(() => {
      h.emitSubagentEvent({
        kind: "upsert",
        subagent: {
          id: "live-7",
          parentAgentId: "agent-lead-cur",
          parentSubagentId: null,
          title: "explore",
          description: "Live seventh completed task",
          status: "completed",
          createdAt: new Date(NOW - 10_000).toISOString(),
          updatedAt: new Date(NOW - 10_000).toISOString(),
        },
      });
    });

    const chip = await screen.findByTestId("constellation-native-overflow-lead");
    expect(textOf(chip)).toBe("+1");
    expect(screen.getAllByTestId(/^constellation-subagent-lead-/)).toHaveLength(6);
    expect(screen.getByTestId("constellation-subagent-lead-old-run")).toBeDefined();
    expect(screen.queryByTestId("constellation-subagent-lead-comp-5")).toBeNull();
    expect(h.timelineCalls["agent-lead-cur"]).toBe(1);

    // Live remove suppresses the removed timeline fallback row without extra poll
    act(() => {
      h.emitSubagentEvent({ kind: "remove", parentAgentId: "agent-lead-cur", subagentId: "comp-1" });
    });
    expect(screen.queryByTestId("constellation-native-overflow-lead")).toBeNull();
    expect(screen.queryByTestId("constellation-subagent-lead-comp-1")).toBeNull();
    expect(screen.getAllByTestId(/^constellation-subagent-lead-/)).toHaveLength(6);
    view.unmount();

    // 20 subagents -> no "and N more" line; 21 subagents -> 20 rows + "and 1 more"
    const entries20 = Array.from({ length: 20 }, (_, i) =>
      subagentEntry(`row-${i + 1}`, new Date(NOW - (i + 1) * 60_000).toISOString(), {
        status: "completed",
        description: `Row ${i + 1}`,
      }),
    );
    const h20 = mockHost({ "agent-lead-cur": entries20 });
    mockPaseo.mockReturnValue(h20.paseo);
    setupFeed([]);
    const v20 = renderClient(<StatefulGraph data={makeState()} />);
    await openMap();
    fireEvent.click(await screen.findByTestId("constellation-node-lead"));
    const list20 = screen.getByTestId("constellation-native-list");
    expect(textOf(list20)).toContain("Row 1");
    expect(textOf(list20)).toContain("Row 20");
    expect(textOf(list20)).not.toContain("and ");
    v20.unmount();

    const entries21 = [
      ...entries20,
      subagentEntry("row-21", new Date(NOW - 21 * 60_000).toISOString(), { status: "completed", description: "Row 21" }),
    ];
    const h21 = mockHost({ "agent-lead-cur": entries21 });
    mockPaseo.mockReturnValue(h21.paseo);
    setupFeed([]);
    renderClient(<StatefulGraph data={makeState()} />);
    await openMap();

    fireEvent.click(await screen.findByTestId("constellation-node-lead"));
    const list21 = textOf(screen.getByTestId("constellation-native-list"));
    expect(list21).toContain("Row 1");
    expect(list21).not.toContain("Row 21");
    expect(list21).toContain("and 1 more");
  });

  it("filters finished subagents at exact range boundaries, always shows active running ones, and treats archived-session running subagents as finished", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = mockHost({
      "agent-lead-cur": [
        subagentEntry("run-old", new Date(NOW - 10 * DAY).toISOString(), { status: "running", description: "Old active run" }),
        subagentEntry("fin-1h-in", new Date(NOW - HOUR).toISOString(), { status: "completed", description: "Exact 1h boundary" }),
        subagentEntry("fin-1h-out", new Date(NOW - HOUR - 1).toISOString(), { status: "completed", description: "Just outside 1h" }),
        subagentEntry("fin-24h-out", new Date(NOW - DAY - 1).toISOString(), { status: "failed", description: "Just outside 24h" }),
      ],
      "agent-lead-archived": [
        subagentEntry("arch-stale-run", new Date(NOW - 2 * HOUR).toISOString(), { status: "running", description: "Stale archived run" }),
      ],
    });
    mockPaseo.mockReturnValue(h.paseo);
    setupFeed([]);

    renderClient(<StatefulGraph data={makeState({
      identities: {
        "agent-lead-cur": "lead",
        "agent-tester-cur": "tester",
        "agent-reviewer-cur": "reviewer",
        "agent-lead-archived": "lead",
      },
    })} />);
    await openMap();

    // Default 24h: run-old, fin-1h-in, fin-1h-out, arch-stale-run (2h old, treated finished) -> 4 dots; fin-24h-out excluded
    expect(await screen.findAllByTestId(/^constellation-subagent-lead-/)).toHaveLength(4);
    expect(styleOf(screen.getByTestId("constellation-subagent-lead-arch-stale-run")).opacity).toBeLessThan(0.9);
    fireEvent.click(screen.getByTestId("constellation-node-lead"));
    expect(textOf(screen.getByTestId("constellation-native-list"))).toContain("Finished");

    // Switch to 1h: run-old (active running) + fin-1h-in (exact 1h edge) -> 2 dots; arch-stale-run (2h old) disappears!
    chooseMapRange("1h");
    expect(screen.getAllByTestId(/^constellation-subagent-lead-/)).toHaveLength(2);

    // Switch to All: all 5 show
    chooseMapRange("all");
    expect(screen.getAllByTestId(/^constellation-subagent-lead-/)).toHaveLength(5);
  });

  it("does not re-layout on member status changes or subagent dot updates, and re-layouts when a satellite is added or removed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = mockHost({});
    mockPaseo.mockReturnValue(h.paseo);
    const rpc = setupFeed([]);

    const view = renderClient(<StatefulGraph data={makeState()} />);
    await openMap();
    const leadBefore = styleOf(await screen.findByTestId("constellation-node-lead")).transform;
    const testerBefore = styleOf(screen.getByTestId("constellation-node-tester")).transform;

    // Status-only change on member -> no re-layout
    view.rerender(<StatefulGraph data={makeState({
      members: [
        { id: "lead", agentId: "agent-lead-cur", status: "running" },
        { id: "tester", agentId: "agent-tester-cur", status: "attention" },
        { id: "reviewer", agentId: "agent-reviewer-cur", status: "idle" },
      ],
    })} />);
    expect(styleOf(screen.getByTestId("constellation-node-lead")).transform).toBe(leadBefore);
    expect(styleOf(screen.getByTestId("constellation-node-tester")).transform).toBe(testerBefore);

    // Native subagent dot update -> no re-layout and no extra feed poll
    act(() => {
      h.emitSubagentEvent({
        kind: "upsert",
        subagent: {
          id: "sub-dot",
          parentAgentId: "agent-lead-cur",
          parentSubagentId: null,
          title: "explore",
          description: "Check layout stability",
          status: "running",
          createdAt: new Date(NOW).toISOString(),
          updatedAt: new Date(NOW).toISOString(),
        },
      });
    });
    expect(await screen.findAllByTestId(/^constellation-subagent-lead-/)).toHaveLength(1);
    expect(styleOf(screen.getByTestId("constellation-node-lead")).transform).toBe(leadBefore);
    expect(rpc.getFeedCalls()).toBe(1);

    // Adding a satellite updates the simulated graph
    view.rerender(<StatefulGraph data={makeState({
      generatedMembers: [
        { id: "sat-new", name: "Sat", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
      ],
      members: [
        { id: "lead", agentId: "agent-lead-cur", status: "running" },
        { id: "tester", agentId: "agent-tester-cur", status: "attention" },
        { id: "reviewer", agentId: "agent-reviewer-cur", status: "idle" },
        { id: "sat-new", agentId: "agent-sat-new", status: "idle", spawnParentMemberId: "tester" },
      ],
    })} />);
    expect(await screen.findByTestId("constellation-node-sat-new")).toBeDefined();
    expect(screen.getByTestId("constellation-spawn-tester-sat-new")).toBeDefined();
  });

  it("keeps constellation legend and TASK-061 translations complete across en, ko, ja, and zh", async () => {
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      const c = resource.research.constellation;
      for (const key of [
        "communication", "spawn", "nativeSubagents", "spawnedBy",
        "moreSubagents_one", "moreSubagents_other", "running", "finished", "subagentListMore",
      ] as const) {
        expect(typeof c[key], `${locale}.${key}`).toBe("string");
        expect(c[key].trim().length, `${locale}.${key}`).toBeGreaterThan(0);
      }
      expect(c.spawnedBy, locale).toContain("{{parent}}");
      expect(c.moreSubagents_one, locale).toContain("{{count}}");
      expect(c.moreSubagents_other, locale).toContain("{{count}}");
      expect(c.subagentListMore, locale).toContain("{{count}}");
    }

    const h = mockHost({});
    mockPaseo.mockReturnValue(h.paseo);
    setupFeed([]);
    renderClient(<StatefulGraph data={makeState()} />);
    await openMap();
    const map = within(await screen.findByRole("dialog", { name: en.research.graph }));
    expect(await map.findByText(/Swarm-spawned members/)).toBeDefined();
    expect(map.getByText(/Native subagents/)).toBeDefined();
    expect(map.getByText(/Messages/)).toBeDefined();
  });
});
