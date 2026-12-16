// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react";
import { Profiler, useState } from "react";
import { AccessibilityInfo, PanResponder, Platform, type PanResponderCallbacks, type PanResponderInstance } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient } from "./helpers/render-client";
import { chooseMapRange, closeMap, MapUnderTest, openMap } from "./helpers/dashboard";
import { SwarmDashboard as ResearchGraph } from "../client/dashboard/SwarmDashboard";
import type { KitColors as TeamColors } from "../client/kit/theme";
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

describe("TASK-064 responder policy, tap, wheel and pinch on the map", () => {
  it("drags with the mouse and the pen, zooms with the wheel and two fingers, and selects with a tap", async () => {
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

    renderClient(
      <MapUnderTest
        graph={graph}
        nodes={nodes}
        nativeSubagents={new Map()}
        lead="lead"
        selected={null}
        onSelect={onSelect}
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

    expect(styleProp(viewport, "touchAction")).toBe("none");
    expect(screen.getByText(en.research.ui.graphHint)).toBeDefined();

    const cb = capturedCallbacks!;
    expect(cb).not.toBeNull();

    const testerPt = nodeScreenCenter("tester");

    // 1) Web mouse drag (> 5px) still claims immediately even if RN-web includes an emulated single touch
    act(() => {
      const startClaim = cb.onStartShouldSetPanResponderCapture?.(mouseEvent(testerPt, true), {} as never);
      expect(startClaim).toBe(true);
    });
    const testerBefore = parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-tester")));
    act(() => {
      expect(cb.onMoveShouldSetPanResponder?.(mouseEvent({ x: testerPt.x + 12, y: testerPt.y + 8 }, true), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(mouseEvent({ x: testerPt.x + 12, y: testerPt.y + 8 }, true), {} as never);
    });
    expect(parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-tester")))).not.toEqual(testerBefore);
    act(() => {
      cb.onPanResponderRelease?.(mouseEvent({ x: testerPt.x + 12, y: testerPt.y + 8 }, true), {} as never);
    });

    // Web pen input also drags at once
    act(() => {
      const penStart = { nativeEvent: { type: "pointerdown", pointerType: "pen", pageX: testerPt.x, pageY: testerPt.y, touches: [] } } as never;
      const penMove = { nativeEvent: { type: "pointermove", pointerType: "pen", pageX: testerPt.x + 14, pageY: testerPt.y, touches: [] } } as never;
      expect(cb.onStartShouldSetPanResponderCapture?.(penStart, {} as never)).toBe(true);
      expect(cb.onMoveShouldSetPanResponder?.(penMove, {} as never)).toBe(true);
      cb.onPanResponderGrant?.(penMove, {} as never);
      cb.onPanResponderRelease?.(penMove, {} as never);
    });

    // Mouse wheel still calls preventDefault and zooms camera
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

    // 2) A quick tap selects the member under it, and a tap on the background clears the selection
    const tap = (at: { x: number; y: number }) => act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent([at], "touchstart"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent([at], "touchstart"), {} as never);
      expect(cb.onMoveShouldSetPanResponder?.(touchEvent([{ x: at.x + 2, y: at.y + 1 }], "touchmove"), {} as never)).toBe(false);
      cb.onPanResponderRelease?.(touchEvent([at], "touchend"), {} as never);
    });
    tap(nodeScreenCenter("tester"));
    expect(onSelect).toHaveBeenLastCalledWith("tester");
    tap({ x: 2, y: 2 });
    expect(onSelect).toHaveBeenLastCalledWith(null);

    // 3) Two fingers zoom and move the view at once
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
    expect(parseCamera(cameraEl).scale).not.toBeCloseTo(camBeforePinch.scale, 3);
    act(() => {
      cb.onPanResponderRelease?.(touchEvent(twoB, "touchend"), {} as never);
    });
  });
});

describe("TASK-064 map window state continuity", () => {
  it("is mounted only while it is open, supports full 1-finger gestures, and opens again with the same positions, selection and range", async () => {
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

    // The map is not there before it is opened
    expect(screen.queryByTestId("constellation-viewport")).toBeNull();
    const modalViewport = await openMap();
    await act(async () => { await Promise.resolve(); });
    expect(await screen.findByRole("dialog", { name: en.research.graph })).toBeDefined();
    expect(styleProp(modalViewport, "touchAction")).toBe("none");
    act(() => {
      triggerViewportLayout(modalViewport, 960, 700);
    });
    const cb = capturedCallbacks!;
    fireEvent.click(screen.getByTestId("constellation-node-lead"));
    expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("Anchor");
    chooseMapRange("24h");
    expect(attrOf(screen.getByRole("tab", { name: en.research.messageRange["24h"] }), "aria-selected")).toBe("true");
    const testerWorld = parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-tester")));

    // Change range inside the Modal -> preserved on close
    chooseMapRange("1h");
    expect(attrOf(screen.getByRole("tab", { name: en.research.messageRange["1h"] }), "aria-selected")).toBe("true");

    // Inside the modal, full 1-finger drag works immediately
    const modalTesterPt = nodeScreenCenter("tester");
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent([modalTesterPt], "touchstart"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent([modalTesterPt], "touchstart"), {} as never);
      cb.onPanResponderMove?.(touchEvent([{ x: modalTesterPt.x + 48, y: modalTesterPt.y + 32 }], "touchmove"), {} as never);
      cb.onPanResponderRelease?.(touchEvent([{ x: modalTesterPt.x + 48, y: modalTesterPt.y + 32 }], "touchend"), {} as never);
    });
    const movedTesterWorld = parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-tester")));
    expect(movedTesterWorld).not.toEqual(testerWorld);

    // Quick tap inside modal selects another node via geometric release
    const modalReviewerPt = nodeScreenCenter("reviewer");
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent([modalReviewerPt], "touchstart"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent([modalReviewerPt], "touchstart"), {} as never);
      cb.onPanResponderRelease?.(touchEvent([modalReviewerPt], "touchend"), {} as never);
    });
    expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("Reviewer");

    // Close it: nothing of it stays mounted
    const places = () => team.members.map(member => parseNodeWorld(wrapperOf(screen.getByTestId(`constellation-node-${member.id}`))));
    const placesBeforeClose = places();
    rafSpy.mockClear();
    await closeMap();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByTestId("constellation-viewport")).toBeNull();

    // Open it again: dragged positions, selection and range are as before, and nothing settles anew
    const again = await openMap();
    await act(async () => { await Promise.resolve(); });
    act(() => {
      triggerViewportLayout(again, 420, 390);
    });
    expect(rafSpy).not.toHaveBeenCalled();
    expect(places()).toEqual(placesBeforeClose);
    expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("Reviewer");
    expect(attrOf(screen.getByRole("tab", { name: en.research.messageRange["1h"] }), "aria-selected")).toBe("true");
    expect(mockRpc).not.toHaveBeenCalledWith("research.apply", expect.anything());
  });
});

describe("TASK-064 constellation i18n coverage", () => {
  it("provides distinct translated strings to open and close the map across en, ko, ja, and zh", () => {
    const entries = [en, ko, ja, zh];
    for (const values of [entries.map(locale => locale.overview.openMap), entries.map(locale => locale.research.constellation.close)]) {
      for (const value of values) {
        expect(typeof value).toBe("string");
        expect(value.trim().length).toBeGreaterThan(0);
      }
      expect(new Set(values).size).toBe(4);
    }
  });
});
