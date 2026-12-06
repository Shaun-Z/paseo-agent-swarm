// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react";
import { Profiler, useState } from "react";
import { AccessibilityInfo } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient } from "./helpers/render-client";
import { MemberConstellation } from "../client/MemberConstellation";
import { ResearchGraph } from "../client/ResearchTeam";
import type { TeamColors } from "../client/TeamControls";
import { deriveConstellation } from "../shared/constellation";
import { buildMemberVisuals } from "../shared/member-identity";
import type { StructuredFeedMessage } from "../shared/team-feed";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

const NOW = Date.parse("2026-12-06T12:00:00.000Z");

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

function makeState(extraMembers: Array<{ id: string; name: string; spawnParentMemberId?: string }> = []) {
  const allTeamMembers = [
    ...team.members,
    ...extraMembers.map(m => ({ id: m.id, name: m.name, roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } })),
  ];
  return {
    project: { id: "prj", name: "Demo", root: "/project" },
    workspace: "research",
    file: ".agents/swarms/research.yaml",
    team,
    generatedMembers: allTeamMembers.slice(team.members.length),
    teamIdEditable: false,
    profiles: [],
    bindings: {},
    identities: Object.fromEntries(allTeamMembers.map(m => [`agent-${m.id}`, m.id])),
    members: allTeamMembers.map(m => {
      const extra = extraMembers.find(e => e.id === m.id);
      return {
        id: m.id,
        agentId: `agent-${m.id}`,
        status: "idle",
        pending: false,
        sessionSettings: null,
        settingsChanged: false,
        error: null,
        ...(extra?.spawnParentMemberId ? { spawnParentMemberId: extra.spawnParentMemberId } : {}),
      };
    }),
    errors: [],
  };
}

function mockHost() {
  return {
    paseo: {
      providers: { snapshot: async () => ({ entries: [] }) },
      agents: {
        subscribe: () => () => {},
        ref: (id: string) => ({
          timeline: {
            refetch: vi.fn(async () => ({
              agentId: id,
              epoch: "epoch-1",
              startCursor: null,
              endCursor: null,
              hasOlder: false,
              hasNewer: false,
              entries: [],
            })),
            subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
          },
        }),
      },
    },
  };
}

function setupFeed(messages: StructuredFeedMessage[] = []) {
  mockRpc.mockImplementation(async name => {
    if (name === "research.feed") return { teamId: "research", messages, events: [] };
    throw new Error(`Unexpected RPC: ${name}`);
  });
}

function triggerViewportLayout(viewport: unknown, width = 640, height = 390) {
  const host = viewport as {
    __reactLayoutHandler?: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
    getBoundingClientRect?: () => { left: number; top: number; width: number; height: number };
  };
  host.getBoundingClientRect = () => ({ left: 0, top: 0, width, height });
  host.__reactLayoutHandler?.({ nativeEvent: { layout: { width, height } } });
}

const transformOf = (el: unknown) => ((el as { style: Record<string, string> }).style.transform ?? "");
const wrapperOf = (nodeEl: unknown) => (nodeEl as { parentElement: unknown }).parentElement;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("TASK-062 constellation imperative Animated perf regressions", () => {
  it("settles and handles drag frames without per-frame React re-renders, updates host transforms, and still routes Pressable taps after motion", async () => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(false);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);

    const rafQueue: Array<() => void> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const graph = deriveConstellation(
      [{ id: "lead" }, { id: "tester" }, { id: "reviewer" }],
      [
        { from: "lead", to: "tester", latestTimestamp: 1000 },
        { from: "lead", to: "reviewer", latestTimestamp: 1000 },
      ],
    );
    const visuals = buildMemberVisuals({
      members: team.members.map(m => ({ ...m, provider: m.launchSnapshot.provider })),
      orchestratorMemberId: "lead",
      colors,
      providerIcons: new Map(),
    });
    const nodes = team.members.map(m => ({
      id: m.id,
      name: m.name ?? m.id,
      visual: visuals.get(m.id, m.name ?? m.id),
      status: "idle",
    }));

    let constellationCommits = 0;
    const onSelect = vi.fn();

    const view = renderClient(
      <Profiler id="constellation" onRender={() => { constellationCommits++; }}>
        <MemberConstellation
          graph={graph}
          nodes={nodes}
          nativeSubagents={new Map()}
          lead="lead"
          selected={null}
          onSelect={onSelect}
          onScrollLock={() => {}}
          colors={colors}
          rangeWindow={null}
          now={NOW}
        />
      </Profiler>,
    );

    // Wait for isReduceMotionEnabled() microtask to resolve
    await act(async () => {
      await Promise.resolve();
    });

    const viewport = screen.getByTestId("constellation-viewport");
    act(() => {
      triggerViewportLayout(viewport);
    });

    // Adding a satellite triggers 1 topology update + wake() scheduling rAF ticks
    const expandedGraph = deriveConstellation(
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
    const expandedNodes = [
      ...nodes,
      { id: "sat-1", name: "Helper", visual: visuals.get("sat-1", "Helper"), status: "idle" },
    ];
    view.rerender(
      <Profiler id="constellation" onRender={() => { constellationCommits++; }}>
        <MemberConstellation
          graph={expandedGraph}
          nodes={expandedNodes}
          nativeSubagents={new Map()}
          lead="lead"
          selected={null}
          onSelect={onSelect}
          onScrollLock={() => {}}
          colors={colors}
          rangeWindow={null}
          now={NOW}
        />
      </Profiler>,
    );

    const commitsBeforeFrames = constellationCommits;
    const satWrapper = wrapperOf(screen.getByTestId("constellation-node-sat-1"));
    const edgeEl = screen.getByTestId("constellation-communication-lead-tester");
    const satTransformStart = transformOf(satWrapper);
    expect(rafQueue.length).toBeGreaterThan(0);

    // Run 15 settle rAF frames: positions update imperatively while React commits stay 0
    act(() => {
      for (let i = 0; i < 15 && rafQueue.length > 0; i++) {
        rafQueue.shift()!();
      }
    });
    expect(constellationCommits).toBe(commitsBeforeFrames);
    expect(transformOf(satWrapper)).not.toBe(satTransformStart);
    expect(transformOf(edgeEl)).toContain("translate(");

    // Drag sequence over multiple frames (pan/move + release) must also incur 0 per-frame React commits
    const commitsBeforeDrag = constellationCommits;
    const win = (viewport as unknown as { ownerDocument: { defaultView: Parameters<typeof fireEvent.mouseMove>[0] } }).ownerDocument.defaultView;
    act(() => {
      fireEvent.mouseDown(viewport, { button: 0, pageX: 100, pageY: 100, clientX: 100, clientY: 100 });
      for (let step = 1; step <= 5; step++) {
        fireEvent.mouseMove(win, { button: 0, pageX: 100 + step * 15, pageY: 100 + step * 10, clientX: 100 + step * 15, clientY: 100 + step * 10 });
        if (rafQueue.length > 0) rafQueue.shift()!();
      }
      fireEvent.mouseUp(win, { button: 0, pageX: 175, pageY: 150, clientX: 175, clientY: 150 });
    });
    expect(constellationCommits).toBe(commitsBeforeDrag);

    // Pressable taps select the right nodes after positions have changed
    fireEvent.click(screen.getByTestId("constellation-node-sat-1"));
    expect(onSelect).toHaveBeenLastCalledWith("sat-1");
    fireEvent.click(screen.getByTestId("constellation-node-tester"));
    expect(onSelect).toHaveBeenLastCalledWith("tester");
    fireEvent.click(screen.getByTestId("constellation-background"));
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it("keeps ResearchGraph node taps wired to the right info card after layout motion", async () => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(false);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);

    const rafQueue: Array<() => void> = [];
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const h = mockHost();
    mockPaseo.mockReturnValue(h.paseo);
    setupFeed([
      {
        seq: 1,
        deliveryId: "d1",
        fromMemberId: "lead",
        fromAgentId: "agent-lead",
        toMemberId: "tester",
        toAgentId: "agent-tester",
        summary: "Ping",
        body: "Ping",
        timestamp: NOW - 60_000,
      },
    ]);

    function Harness() {
      const [tabState, setTabState] = useState<unknown>();
      return (
        <ResearchGraph
          workspaceId="wks"
          data={makeState([{ id: "sat-1", name: "Helper", spawnParentMemberId: "tester" }]) as never}
          theme={{ colors }}
          layout={{ compact: false, platform: "web" }}
          tab={{ state: tabState, setState: setTabState } as never}
        />
      );
    }

    renderClient(<Harness />);
    const satNode = await screen.findByTestId("constellation-node-sat-1");
    const viewport = screen.getByTestId("constellation-viewport");

    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      triggerViewportLayout(viewport);
      for (let i = 0; i < 12 && rafQueue.length > 0; i++) {
        rafQueue.shift()!();
      }
    });

    fireEvent.click(satNode);
    const satCard = (screen.getByTestId("constellation-info-card") as unknown as { textContent: string }).textContent;
    expect(satCard).toContain("Helper");
    expect(satCard).toContain("Spawned by Tester");

    fireEvent.click(screen.getByTestId("constellation-node-reviewer"));
    const revCard = (screen.getByTestId("constellation-info-card") as unknown as { textContent: string }).textContent;
    expect(revCard).toContain("Reviewer");
  });

  it("uses the synchronous single-redraw path when reduced motion is enabled without scheduling rAF ticks", async () => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);

    const rafSpy = vi.fn(() => 1);
    vi.stubGlobal("requestAnimationFrame", rafSpy);
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const graph = deriveConstellation(
      [{ id: "lead" }, { id: "tester" }],
      [{ from: "lead", to: "tester", latestTimestamp: 1000 }],
    );
    const visuals = buildMemberVisuals({
      members: team.members.slice(0, 2).map(m => ({ ...m, provider: m.launchSnapshot.provider })),
      orchestratorMemberId: "lead",
      colors,
      providerIcons: new Map(),
    });
    const nodes = team.members.slice(0, 2).map(m => ({
      id: m.id,
      name: m.name ?? m.id,
      visual: visuals.get(m.id, m.name ?? m.id),
      status: "idle",
    }));

    let commits = 0;
    const view = renderClient(
      <Profiler id="constellation-rm" onRender={() => { commits++; }}>
        <MemberConstellation
          graph={graph}
          nodes={nodes}
          nativeSubagents={new Map()}
          lead="lead"
          selected={null}
          onSelect={() => {}}
          onScrollLock={() => {}}
          colors={colors}
          rangeWindow={null}
          now={NOW}
        />
      </Profiler>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    const commitsBeforeWake = commits;
    const testerWrapper = wrapperOf(screen.getByTestId("constellation-node-tester"));
    const transformBefore = transformOf(testerWrapper);

    act(() => {
      triggerViewportLayout(screen.getByTestId("constellation-viewport"));
    });

    // No animation frames scheduled; single synchronous redraw updates settled position
    expect(rafSpy).not.toHaveBeenCalled();
    expect(commits - commitsBeforeWake).toBeLessThanOrEqual(1);
    expect(transformOf(testerWrapper)).not.toBe(transformBefore);

    // Adding a satellite under reduced motion also settles in one redraw with no rAF loop
    const commitsBeforeTopology = commits;
    const nextGraph = deriveConstellation(
      [{ id: "lead" }, { id: "tester" }, { id: "sat-1", generated: true, spawnParentMemberId: "tester" }],
      [{ from: "lead", to: "tester", latestTimestamp: 1000 }],
    );
    const nextNodes = [
      ...nodes,
      { id: "sat-1", name: "Helper", visual: visuals.get("sat-1", "Helper"), status: "idle" },
    ];
    view.rerender(
      <Profiler id="constellation-rm" onRender={() => { commits++; }}>
        <MemberConstellation
          graph={nextGraph}
          nodes={nextNodes}
          nativeSubagents={new Map()}
          lead="lead"
          selected={null}
          onSelect={() => {}}
          onScrollLock={() => {}}
          colors={colors}
          rangeWindow={null}
          now={NOW}
        />
      </Profiler>,
    );
    expect(rafSpy).not.toHaveBeenCalled();
    // 1 commit for rerender + at most 1 synchronous redraw from wake()/useLayoutEffect
    expect(commits - commitsBeforeTopology).toBeLessThanOrEqual(2);
    expect(transformOf(wrapperOf(screen.getByTestId("constellation-node-sat-1")))).toContain("translate(");
  });
});
