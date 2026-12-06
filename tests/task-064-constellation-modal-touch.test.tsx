// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react";
import { Profiler, useState } from "react";
import { AccessibilityInfo, PanResponder, Platform, type PanResponderCallbacks, type PanResponderInstance } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient } from "./helpers/render-client";
import { MemberConstellation } from "../client/MemberConstellation";
import { ResearchGraph } from "../client/ResearchTeam";
import type { TeamColors } from "../client/TeamControls";
import { deriveConstellation } from "../shared/constellation";
import { buildMemberVisuals } from "../shared/member-identity";
import { en, ja, ko, zh } from "../shared/messages";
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

function makeState() {
  return {
    project: { id: "prj", name: "Demo", root: "/project" },
    workspace: "research",
    file: ".agents/swarms/research.yaml",
    team,
    generatedMembers: [],
    teamIdEditable: false,
    profiles: [],
    bindings: {},
    identities: Object.fromEntries(team.members.map(m => [`agent-${m.id}`, m.id])),
    members: team.members.map(m => ({
      id: m.id,
      agentId: `agent-${m.id}`,
      status: "idle",
      pending: false,
      sessionSettings: null,
      settingsChanged: false,
      error: null,
    })),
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
const styleProp = (el: unknown, name: string) => ((el as { style: Record<string, string> }).style[name] ?? "");
const textOf = (el: unknown) => (el as { textContent: string | null }).textContent ?? "";
const attrOf = (el: unknown, name: string) => (el as { getAttribute?(name: string): string | null }).getAttribute?.(name) ?? null;
const dispatchDomEvent = (el: unknown, event: Event) => (el as { dispatchEvent(e: Event): boolean }).dispatchEvent(event);

function parseCamera(cameraEl: unknown) {
  const t = transformOf(cameraEl);
  const tx = /translateX\((-?\d+(?:\.\d+)?)px\)/.exec(t)?.[1];
  const ty = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(t)?.[1];
  const s = /scale\((-?\d+(?:\.\d+)?)\)/.exec(t)?.[1];
  return {
    x: tx ? Number.parseFloat(tx) : 0,
    y: ty ? Number.parseFloat(ty) : 0,
    scale: s ? Number.parseFloat(s) : 1,
  };
}

function parseNodeWorld(nodeWrapper: unknown) {
  const t = transformOf(nodeWrapper);
  const m = /translate\((-?\d+(?:\.\d+)?)px,\s*(-?\d+(?:\.\d+)?)px\)/.exec(t);
  return {
    x: m ? Number.parseFloat(m[1]!) : 0,
    y: m ? Number.parseFloat(m[2]!) : 0,
  };
}

function nodeScreenCenter(nodeId: string) {
  const wrapper = wrapperOf(screen.getByTestId(`constellation-node-${nodeId}`));
  const cameraEl = (wrapper as { parentElement: unknown }).parentElement;
  const cam = parseCamera(cameraEl);
  const worldPos = parseNodeWorld(wrapper);
  return {
    x: cam.x + worldPos.x * cam.scale,
    y: cam.y + worldPos.y * cam.scale,
  };
}

function touchEvent(points: Array<{ x: number; y: number }>, type: "touchstart" | "touchmove" | "touchend" = "touchstart", pointerType = "touch") {
  const mapped = points.map((p, idx) => ({ identifier: idx + 1, pageX: p.x, pageY: p.y, locationX: p.x, locationY: p.y }));
  return {
    nativeEvent: {
      type,
      pointerType,
      pageX: points[0]!.x,
      pageY: points[0]!.y,
      locationX: points[0]!.x,
      locationY: points[0]!.y,
      touches: mapped,
      changedTouches: mapped,
    },
  } as never;
}

function mouseEvent(point: { x: number; y: number }, emulatedTouch = false) {
  return {
    nativeEvent: {
      type: "mousedown",
      pointerType: "mouse",
      pageX: point.x,
      pageY: point.y,
      locationX: point.x,
      locationY: point.y,
      touches: emulatedTouch ? [{ identifier: 1, pageX: point.x, pageY: point.y }] : [],
    },
  } as never;
}

function setupStandaloneConstellation() {
  const graph = deriveConstellation(
    team.members.map(m => ({ id: m.id })),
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
    name: m.name,
    visual: visuals.get(m.id, m.name),
    status: "idle",
  }));
  return { graph, nodes };
}

const originalPlatformOS = Platform.OS;
const domProto = (globalThis as unknown as { HTMLElement?: { prototype: Record<string, unknown> } }).HTMLElement?.prototype;
const originalMeasure = domProto?.measure;
const originalSetNativeProps = domProto?.setNativeProps;

afterEach(() => {
  Object.defineProperty(Platform, "OS", { value: originalPlatformOS, configurable: true });
  if (domProto) {
    if (originalMeasure === undefined) delete domProto.measure;
    else domProto.measure = originalMeasure;
    if (originalSetNativeProps === undefined) delete domProto.setNativeProps;
    else domProto.setNativeProps = originalSetNativeProps;
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("TASK-064 responder policy, long-press timers, tap, and scroll lock", () => {
  it("enforces embedded touch responder policy: 1-finger unclaimed (tap selects), 350ms hold arms drag with visual feedback, 2-finger pan/pinch claims, and mouse/wheel stay unchanged", async () => {
    vi.useFakeTimers();
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);

    let capturedCallbacks: PanResponderCallbacks | null = null;
    const realCreate = PanResponder.create.bind(PanResponder);
    vi.spyOn(PanResponder, "create").mockImplementation((config: PanResponderCallbacks): PanResponderInstance => {
      capturedCallbacks = config;
      return realCreate(config);
    });

    const { graph, nodes } = setupStandaloneConstellation();
    const onSelect = vi.fn();
    const onScrollLock = vi.fn();

    renderClient(
      <MemberConstellation
        graph={graph}
        nodes={nodes}
        nativeSubagents={new Map()}
        lead="lead"
        selected={null}
        onSelect={onSelect}
        onScrollLock={onScrollLock}
        colors={colors}
        rangeWindow={null}
        now={NOW}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    const viewport = screen.getByTestId("constellation-viewport");
    act(() => {
      triggerViewportLayout(viewport, 640, 390);
    });

    expect(styleProp(viewport, "touchAction")).toBe("pan-y");
    // Before first touch on web, graphHint shows and touchHint does not
    expect(screen.queryByText(en.research.constellation.touchHint)).toBeNull();
    expect(screen.getByText(en.research.ui.graphHint)).toBeDefined();

    const cb = capturedCallbacks!;
    expect(cb).not.toBeNull();

    const testerPt = nodeScreenCenter("tester");

    // 1) Web mouse drag (> 5px) still claims immediately even if RN-web includes an emulated single touch
    act(() => {
      const startClaim = cb.onStartShouldSetPanResponderCapture?.(mouseEvent(testerPt, true), {} as never);
      expect(startClaim).toBe(false);
    });
    expect(screen.queryByText(en.research.constellation.touchHint)).toBeNull();
    act(() => {
      expect(cb.onMoveShouldSetPanResponder?.(mouseEvent({ x: testerPt.x + 12, y: testerPt.y + 8 }, true), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(mouseEvent({ x: testerPt.x + 12, y: testerPt.y + 8 }, true), {} as never);
    });
    expect(onScrollLock).toHaveBeenLastCalledWith(true);
    act(() => {
      cb.onPanResponderRelease?.(mouseEvent({ x: testerPt.x + 12, y: testerPt.y + 8 }, true), {} as never);
    });
    expect(onScrollLock).toHaveBeenLastCalledWith(false);
    onScrollLock.mockClear();

    // Web pen input also retains immediate drag (non-touch) without revealing touchHint
    act(() => {
      const penStart = { nativeEvent: { type: "pointerdown", pointerType: "pen", pageX: testerPt.x, pageY: testerPt.y, touches: [] } } as never;
      const penMove = { nativeEvent: { type: "pointermove", pointerType: "pen", pageX: testerPt.x + 14, pageY: testerPt.y, touches: [] } } as never;
      expect(cb.onStartShouldSetPanResponderCapture?.(penStart, {} as never)).toBe(false);
      expect(cb.onMoveShouldSetPanResponder?.(penMove, {} as never)).toBe(true);
      cb.onPanResponderGrant?.(penMove, {} as never);
      expect(onScrollLock).toHaveBeenLastCalledWith(true);
      cb.onPanResponderRelease?.(penMove, {} as never);
    });
    expect(onScrollLock).toHaveBeenLastCalledWith(false);
    expect(screen.queryByText(en.research.constellation.touchHint)).toBeNull();
    onScrollLock.mockClear();

    // Mouse wheel still calls preventDefault and zooms camera without locking scroll
    const cameraEl = wrapperOf(wrapperOf(screen.getByTestId("constellation-node-tester")));
    const scaleBeforeWheel = parseCamera(cameraEl).scale;
    const wheelPrevent = vi.fn();
    act(() => {
      const wheelEvt = Object.assign(new Event("wheel", { bubbles: true, cancelable: true }), {
        deltaMode: 0,
        deltaY: -120,
        pageX: 320,
        pageY: 195,
      });
      wheelEvt.preventDefault = wheelPrevent;
      dispatchDomEvent(viewport, wheelEvt);
    });
    expect(wheelPrevent).toHaveBeenCalledTimes(1);
    expect(parseCamera(cameraEl).scale).toBeGreaterThan(scaleBeforeWheel);
    expect(onScrollLock).not.toHaveBeenCalled();

    // 2) Embedded 1-finger touch swipe (< 350ms) stays unclaimed, reveals touchHint, and cancels pending hold timer
    const leadPt = nodeScreenCenter("lead");
    act(() => {
      const startClaim = cb.onStartShouldSetPanResponderCapture?.(touchEvent([leadPt], "touchstart"), {} as never);
      expect(startClaim).toBe(false);
    });
    expect(screen.getByText(en.research.constellation.touchHint)).toBeDefined();
    expect(onScrollLock).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(120);
      expect(cb.onMoveShouldSetPanResponder?.(touchEvent([{ x: leadPt.x + 18, y: leadPt.y + 4 }], "touchmove"), {} as never)).toBe(false);
      expect(cb.onMoveShouldSetPanResponderCapture?.(touchEvent([{ x: leadPt.x + 25, y: leadPt.y + 4 }], "touchmove"), {} as never)).toBe(false);
      // Even advancing well past 350ms after swipe cancels hold -> never arms drag or locks scroll
      vi.advanceTimersByTime(400);
    });
    expect(screen.queryByTestId("constellation-armed-lead")).toBeNull();
    expect(onScrollLock).not.toHaveBeenCalled();
    act(() => {
      fireEvent.touchEnd(viewport, { changedTouches: [{ identifier: 1, pageX: leadPt.x + 25, pageY: leadPt.y + 4 }] });
    });

    // 3) Quick tap under threshold selects member without locking scroll, and background tap clears selection
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent([testerPt], "touchstart"), {} as never)).toBe(false);
      vi.advanceTimersByTime(80);
      expect(cb.onMoveShouldSetPanResponder?.(touchEvent([{ x: testerPt.x + 2, y: testerPt.y + 1 }], "touchmove"), {} as never)).toBe(false);
      fireEvent.touchStart(viewport, { touches: [{ identifier: 1, pageX: testerPt.x, pageY: testerPt.y }], changedTouches: [{ identifier: 1, pageX: testerPt.x, pageY: testerPt.y }] });
      fireEvent.touchEnd(viewport, { touches: [], changedTouches: [{ identifier: 1, pageX: testerPt.x, pageY: testerPt.y }] });
      fireEvent.click(screen.getByTestId("constellation-node-tester"));
    });
    expect(onSelect).toHaveBeenLastCalledWith("tester");
    act(() => {
      fireEvent.click(screen.getByTestId("constellation-background"));
    });
    expect(onSelect).toHaveBeenLastCalledWith(null);
    expect(onScrollLock).not.toHaveBeenCalled();

    // 4) Long press (~350ms) on empty background does NOT arm drag or lock scroll; releasing a held node without moving clears the armed indicator while keeping touchHint
    const farPoint = { x: -500, y: -500 };
    act(() => {
      cb.onStartShouldSetPanResponderCapture?.(touchEvent([farPoint], "touchstart"), {} as never);
      vi.advanceTimersByTime(400);
    });
    expect(screen.queryByTestId(/^constellation-armed-/)).toBeNull();
    expect(onScrollLock).not.toHaveBeenCalled();
    act(() => {
      fireEvent.touchStart(viewport, { touches: [{ identifier: 1, pageX: farPoint.x, pageY: farPoint.y }], changedTouches: [{ identifier: 1, pageX: farPoint.x, pageY: farPoint.y }] });
      fireEvent.touchEnd(viewport, { touches: [], changedTouches: [{ identifier: 1, pageX: farPoint.x, pageY: farPoint.y }] });
    });

    const holdOnlyPt = nodeScreenCenter("tester");
    act(() => {
      cb.onStartShouldSetPanResponderCapture?.(touchEvent([holdOnlyPt], "touchstart"), {} as never);
      vi.advanceTimersByTime(360);
    });
    expect(screen.getByTestId("constellation-armed-tester")).toBeDefined();
    act(() => {
      fireEvent.touchStart(viewport, { touches: [{ identifier: 1, pageX: holdOnlyPt.x, pageY: holdOnlyPt.y }], changedTouches: [{ identifier: 1, pageX: holdOnlyPt.x, pageY: holdOnlyPt.y }] });
      fireEvent.touchEnd(viewport, { touches: [], changedTouches: [{ identifier: 1, pageX: holdOnlyPt.x, pageY: holdOnlyPt.y }] });
    });
    expect(screen.queryByTestId("constellation-armed-tester")).toBeNull();
    expect(screen.getByText(en.research.constellation.touchHint)).toBeDefined();
    expect(onScrollLock).not.toHaveBeenCalled();

    // 5) Small jitter <= 5px does not cancel hold; long press (~350ms) on a node arms drag at >= 350ms, claims move, prevents native touchmove scroll, updates position, then releases
    const currentTesterPt = nodeScreenCenter("tester");
    const testerWrapper = wrapperOf(screen.getByTestId("constellation-node-tester"));
    const worldBeforeDrag = parseNodeWorld(testerWrapper);
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent([currentTesterPt], "touchstart"), {} as never)).toBe(false);
      vi.advanceTimersByTime(200);
      expect(cb.onMoveShouldSetPanResponder?.(touchEvent([{ x: currentTesterPt.x + 2, y: currentTesterPt.y + 2 }], "touchmove"), {} as never)).toBe(false);
      vi.advanceTimersByTime(140);
    });
    expect(screen.queryByTestId("constellation-armed-tester")).toBeNull();
    expect(onScrollLock).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(15);
    });
    expect(screen.getByTestId("constellation-armed-tester")).toBeDefined();

    // Cancelable DOM touchmove while armed must preventDefault
    const touchMovePrevent = vi.fn();
    act(() => {
      const tm = new Event("touchmove", { bubbles: true, cancelable: true });
      tm.preventDefault = touchMovePrevent;
      dispatchDomEvent(viewport, tm);
    });
    expect(touchMovePrevent).toHaveBeenCalledTimes(1);

    // Move > 5px now claims responder and locks scroll
    const dragTarget = { x: currentTesterPt.x + 40, y: currentTesterPt.y + 30 };
    act(() => {
      expect(cb.onMoveShouldSetPanResponderCapture?.(touchEvent([dragTarget], "touchmove"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent([dragTarget], "touchmove"), {} as never);
    });
    expect(onScrollLock).toHaveBeenLastCalledWith(true);
    expect(parseNodeWorld(testerWrapper)).not.toEqual(worldBeforeDrag);
    // Hint dismissed after successful long-press drag movement
    expect(screen.queryByText(en.research.constellation.touchHint)).toBeNull();

    act(() => {
      cb.onPanResponderRelease?.(touchEvent([dragTarget], "touchend"), {} as never);
    });
    expect(onScrollLock).toHaveBeenLastCalledWith(false);
    expect(screen.queryByTestId("constellation-armed-tester")).toBeNull();
    onScrollLock.mockClear();

    // 6) Two-finger pan and pinch claims immediately, locks scroll, zooms/pans camera, and releases lock
    const twoA = [
      { x: 120, y: 150 },
      { x: 220, y: 150 },
    ];
    const twoB = [
      { x: 100, y: 170 },
      { x: 280, y: 170 },
    ];
    const camBeforePinch = parseCamera(cameraEl);
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent(twoA, "touchstart"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent(twoA, "touchstart"), {} as never);
      cb.onPanResponderMove?.(touchEvent(twoB, "touchmove"), {} as never);
    });
    expect(onScrollLock).toHaveBeenLastCalledWith(true);
    expect(parseCamera(cameraEl).scale).not.toBeCloseTo(camBeforePinch.scale, 3);
    act(() => {
      cb.onPanResponderRelease?.(touchEvent(twoB, "touchend"), {} as never);
    });
    expect(onScrollLock).toHaveBeenLastCalledWith(false);
  });

  it("applies the embedded touch policy and shows touchHint immediately on native iOS", async () => {
    vi.useFakeTimers();
    Object.defineProperty(Platform, "OS", { value: "ios", configurable: true });
    if (domProto) {
      domProto.measure = (cb: (x: number, y: number, w: number, h: number, px: number, py: number) => void) => cb(0, 0, 640, 390, 0, 0);
      domProto.setNativeProps = () => {};
    }

    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);

    let capturedCallbacks: PanResponderCallbacks | null = null;
    const realCreate = PanResponder.create.bind(PanResponder);
    vi.spyOn(PanResponder, "create").mockImplementation((config: PanResponderCallbacks): PanResponderInstance => {
      capturedCallbacks = config;
      return realCreate(config);
    });

    const { graph, nodes } = setupStandaloneConstellation();
    const onScrollLock = vi.fn();

    renderClient(
      <MemberConstellation
        graph={graph}
        nodes={nodes}
        nativeSubagents={new Map()}
        lead="lead"
        selected={null}
        onSelect={() => {}}
        onScrollLock={onScrollLock}
        colors={colors}
        rangeWindow={null}
        now={NOW}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      triggerViewportLayout(screen.getByTestId("constellation-viewport"), 640, 390);
    });

    // Native embedded shows touchHint immediately without waiting for touch event
    expect(screen.getByText(en.research.constellation.touchHint)).toBeDefined();

    // Native 1-finger move (without pointerType/type touch fields) stays unclaimed
    const cb = capturedCallbacks!;
    const pt = { x: 100, y: 100 };
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.({ nativeEvent: { pageX: pt.x, pageY: pt.y, touches: [{ pageX: pt.x, pageY: pt.y }] } } as never, {} as never)).toBe(false);
      expect(cb.onMoveShouldSetPanResponder?.({ nativeEvent: { pageX: pt.x + 20, pageY: pt.y, touches: [{ pageX: pt.x + 20, pageY: pt.y }] } } as never, {} as never)).toBe(false);
    });
    expect(onScrollLock).not.toHaveBeenCalled();

    // Native 2-finger pinch dismisses touchHint after zoom movement
    const twoA = [{ x: 100, y: 120 }, { x: 200, y: 120 }];
    const twoB = [{ x: 80, y: 140 }, { x: 260, y: 140 }];
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent(twoA, "touchstart"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent(twoA, "touchstart"), {} as never);
      cb.onPanResponderMove?.(touchEvent(twoB, "touchmove"), {} as never);
      cb.onPanResponderRelease?.(touchEvent(twoB, "touchend"), {} as never);
    });
    expect(screen.queryByText(en.research.constellation.touchHint)).toBeNull();
    expect(onScrollLock).toHaveBeenNthCalledWith(1, true);
    expect(onScrollLock).toHaveBeenLastCalledWith(false);
  });
});

describe("TASK-064 Expand button and SDK Modal state continuity", () => {
  it("opens the SDK Modal via Expand without re-settling, supports full 1-finger gestures inside Modal, and restores positions, selection, range, and fitted camera on close", async () => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);

    const rafSpy = vi.fn(() => 1);
    vi.stubGlobal("requestAnimationFrame", rafSpy);
    vi.stubGlobal("cancelAnimationFrame", () => {});

    let capturedCallbacks: PanResponderCallbacks | null = null;
    const realCreate = PanResponder.create.bind(PanResponder);
    vi.spyOn(PanResponder, "create").mockImplementation((config: PanResponderCallbacks): PanResponderInstance => {
      capturedCallbacks = config;
      return realCreate(config);
    });

    const h = mockHost();
    mockPaseo.mockReturnValue(h.paseo);
    setupFeed();

    function Harness() {
      const [tabState, setTabState] = useState<unknown>();
      return (
        <Profiler id="research-graph" onRender={() => {}}>
          <ResearchGraph
            workspaceId="wks"
            data={makeState() as never}
            theme={{ colors }}
            layout={{ compact: false, platform: "web" }}
            tab={{ state: tabState, setState: setTabState } as never}
          />
        </Profiler>
      );
    }

    renderClient(<Harness />);
    await act(async () => {
      await Promise.resolve();
    });

    const embeddedViewport = screen.getByTestId("constellation-viewport");
    act(() => {
      triggerViewportLayout(embeddedViewport, 420, 390);
    });
    expect(styleProp(embeddedViewport, "touchAction")).toBe("pan-y");

    // Touch embedded view so touchHint appears, select "lead", change range to "24h"
    const cb = capturedCallbacks!;
    act(() => {
      cb.onStartShouldSetPanResponderCapture?.(touchEvent([{ x: 10, y: 10 }], "touchstart"), {} as never);
    });
    expect(screen.getByText(en.research.constellation.touchHint)).toBeDefined();

    fireEvent.click(screen.getByTestId("constellation-node-lead"));
    expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("Anchor");
    fireEvent.click(screen.getByRole("button", { name: en.research.messageRange["24h"] }));
    expect(styleProp(screen.getByRole("button", { name: en.research.messageRange["24h"] }), "borderTopColor")).toBe("rgb(51, 102, 255)");

    const embeddedLeadWorld = parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-lead")));
    const embeddedTesterWorld = parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-tester")));
    const cameraBeforeExpand = parseCamera(wrapperOf(wrapperOf(screen.getByTestId("constellation-node-lead"))));
    rafSpy.mockClear();

    // Expand button sits beside Fit with translated accessible name; does not toggle when open
    const expandButton = screen.getByRole("button", { name: en.research.constellation.expand });
    expect(attrOf(expandButton, "aria-label")).toBe(en.research.constellation.expand);
    fireEvent.click(expandButton);

    // Modal opens cleanly, hides Expand button, keeps range and selection, starts no settle rAF
    const dialog = screen.getByRole("dialog", { name: en.research.graph });
    expect(dialog).toBeDefined();
    expect(screen.queryByRole("button", { name: en.research.constellation.expand })).toBeNull();
    expect(rafSpy).not.toHaveBeenCalled();

    const modalViewport = screen.getByTestId("constellation-viewport");
    expect(styleProp(modalViewport, "touchAction")).toBe("none");
    act(() => {
      triggerViewportLayout(modalViewport, 960, 700);
    });
    // Modal preserves world positions & zoom (adjusting center for larger viewport)
    expect(parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-lead")))).toEqual(embeddedLeadWorld);
    expect(parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-tester")))).toEqual(embeddedTesterWorld);
    const modalCamera = parseCamera(wrapperOf(wrapperOf(screen.getByTestId("constellation-node-lead"))));
    expect(modalCamera.scale).toBeCloseTo(cameraBeforeExpand.scale, 5);
    expect(modalCamera.x).toBeCloseTo(cameraBeforeExpand.x + (960 - 420) / 2, 3);
    expect(modalCamera.y).toBeCloseTo(cameraBeforeExpand.y + (700 - 390) / 2, 3);
    expect(styleProp(screen.getByRole("button", { name: en.research.messageRange["24h"] }), "borderTopColor")).toBe("rgb(51, 102, 255)");
    expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("Anchor");

    // Change range inside the Modal -> preserved on close
    fireEvent.click(screen.getByRole("button", { name: en.research.messageRange["1h"] }));
    expect(styleProp(screen.getByRole("button", { name: en.research.messageRange["1h"] }), "borderTopColor")).toBe("rgb(51, 102, 255)");

    // Inside the modal, full 1-finger drag works immediately without 350ms hold
    const modalTesterPt = nodeScreenCenter("tester");
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent([modalTesterPt], "touchstart"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent([modalTesterPt], "touchstart"), {} as never);
      cb.onPanResponderMove?.(touchEvent([{ x: modalTesterPt.x + 48, y: modalTesterPt.y + 32 }], "touchmove"), {} as never);
      cb.onPanResponderRelease?.(touchEvent([{ x: modalTesterPt.x + 48, y: modalTesterPt.y + 32 }], "touchend"), {} as never);
    });
    const movedTesterWorld = parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-tester")));
    expect(movedTesterWorld).not.toEqual(embeddedTesterWorld);

    // Quick tap inside modal selects another node via geometric release
    const modalReviewerPt = nodeScreenCenter("reviewer");
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent([modalReviewerPt], "touchstart"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent([modalReviewerPt], "touchstart"), {} as never);
      cb.onPanResponderRelease?.(touchEvent([modalReviewerPt], "touchend"), {} as never);
    });
    expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("Reviewer");

    // Close Modal via SDK onOpenChange(false) trigger
    rafSpy.mockClear();
    fireEvent.click(screen.getByTestId("paseo-modal-close"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(rafSpy).not.toHaveBeenCalled();

    const restoredViewport = screen.getByTestId("constellation-viewport");
    act(() => {
      triggerViewportLayout(restoredViewport, 420, 390);
    });
    expect(rafSpy).not.toHaveBeenCalled();
    expect(styleProp(restoredViewport, "touchAction")).toBe("pan-y");
    // Dragged position, updated selection, and range survive Modal close, while touchHint stays dismissed
    expect(parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-tester")))).toEqual(movedTesterWorld);
    expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("Reviewer");
    expect(styleProp(screen.getByRole("button", { name: en.research.messageRange["1h"] }), "borderTopColor")).toBe("rgb(51, 102, 255)");
    expect(screen.queryByText(en.research.constellation.touchHint)).toBeNull();
    // Restoring embedded viewport fits the camera cleanly to 420x390 instead of keeping modal scale/offset
    const restoredCamera = parseCamera(wrapperOf(wrapperOf(screen.getByTestId("constellation-node-lead"))));
    expect(restoredCamera).not.toEqual(modalCamera);
    expect(mockRpc).not.toHaveBeenCalledWith("research.apply", expect.anything());
  });
});

describe("TASK-064 constellation i18n coverage", () => {
  it("provides distinct translated Expand and touchHint strings across en, ko, ja, and zh", () => {
    const entries = [en, ko, ja, zh];
    for (const key of ["expand", "expandHint", "touchHint"] as const) {
      const values = entries.map(locale => locale.research.constellation[key]);
      for (const value of values) {
        expect(typeof value).toBe("string");
        expect(value.trim().length).toBeGreaterThan(0);
      }
      expect(new Set(values).size).toBe(4);
    }
  });
});
