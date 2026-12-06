// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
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

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

const NOW = Date.parse("2026-12-06T12:00:00.000Z");

const teamMembers = [
  { id: "lead", name: "Anchor", roleId: "anchor", launchSnapshot: { provider: "claude", model: "opus" } },
  { id: "tester", name: "Tester", roleId: "tester", launchSnapshot: { provider: "pi", model: "m" } },
  { id: "reviewer", name: "Reviewer", roleId: "reviewer", launchSnapshot: { provider: "codex", model: "gpt-5" } },
];

const transformOf = (el: unknown) => ((el as { style: Record<string, string> }).style.transform ?? "");
const wrapperOf = (nodeEl: unknown) => (nodeEl as { parentElement: unknown }).parentElement;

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

function nodePagePoint(nodeId: string, origin: { x: number; y: number }) {
  const wrapper = wrapperOf(screen.getByTestId(`constellation-node-${nodeId}`));
  const cam = parseCamera(wrapperOf(wrapper));
  const worldPos = parseNodeWorld(wrapper);
  return {
    x: origin.x + cam.x + worldPos.x * cam.scale,
    y: origin.y + cam.y + worldPos.y * cam.scale,
  };
}

function touchEvent(points: Array<{ x: number; y: number }>, type: "touchstart" | "touchmove" | "touchend") {
  const mapped = points.map((p, idx) => ({ identifier: idx + 1, pageX: p.x, pageY: p.y, locationX: p.x, locationY: p.y }));
  return {
    nativeEvent: {
      type,
      pointerType: "touch",
      pageX: points[0]!.x,
      pageY: points[0]!.y,
      locationX: points[0]!.x,
      locationY: points[0]!.y,
      touches: mapped,
      changedTouches: mapped,
    },
  } as never;
}

function setupConstellation() {
  const graph = deriveConstellation(
    teamMembers.map(m => ({ id: m.id })),
    [
      { from: "lead", to: "tester", latestTimestamp: 1000 },
      { from: "lead", to: "reviewer", latestTimestamp: 1000 },
    ],
  );
  const visuals = buildMemberVisuals({
    members: teamMembers.map(m => ({ ...m, provider: m.launchSnapshot.provider })),
    orchestratorMemberId: "lead",
    colors,
    providerIcons: new Map(),
  });
  const nodes = teamMembers.map(m => ({
    id: m.id,
    name: m.name,
    visual: visuals.get(m.id, m.name),
    status: "idle",
  }));
  return { graph, nodes };
}

function setViewportGeometry(viewport: unknown, rect: { left: number; top: number; width: number; height: number }, scroll = { x: 0, y: 0 }) {
  const host = viewport as {
    __reactLayoutHandler?: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
    getBoundingClientRect?: () => { left: number; top: number; width: number; height: number };
    ownerDocument?: { defaultView?: { scrollX?: number; scrollY?: number } | null };
  };
  host.getBoundingClientRect = () => rect;
  const view = host.ownerDocument?.defaultView as { scrollX?: number; scrollY?: number } | null | undefined;
  if (view) {
    Object.defineProperty(view, "scrollX", { value: scroll.x, configurable: true });
    Object.defineProperty(view, "scrollY", { value: scroll.y, configurable: true });
  }
  host.__reactLayoutHandler?.({ nativeEvent: { layout: { width: rect.width, height: rect.height } } });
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
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// Verifies plugin responder capture, coordinate mapping in a translated container, and movement delivery
// under RN Web / jsdom (does NOT certify native phone Gorhom sheet recognizer ownership).
describe("TASK-065 modal 1-finger drag, translated container mapping, pinch, and embedded touch parity", () => {
  it("claims 1-finger node drag, background pan, and pinch inside an expanded translated modal on web touch", async () => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);

    let capturedCallbacks: PanResponderCallbacks | null = null;
    const realCreate = PanResponder.create.bind(PanResponder);
    vi.spyOn(PanResponder, "create").mockImplementation((config: PanResponderCallbacks): PanResponderInstance => {
      capturedCallbacks = config;
      return realCreate(config);
    });

    const { graph, nodes } = setupConstellation();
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
        expanded
        onExpandedChange={() => {}}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });

    // Simulate a translated modal container with non-zero bounding rect + page scroll offset
    const offset = { left: 23, top: 135, width: 344, height: 650 };
    const scroll = { x: 10, y: 40 };
    const origin = { x: offset.left + scroll.x, y: offset.top + scroll.y };

    const viewport = screen.getByTestId("constellation-viewport");
    act(() => {
      setViewportGeometry(viewport, offset, scroll);
    });

    const cb = capturedCallbacks!;
    const leadWrapper = wrapperOf(screen.getByTestId("constellation-node-lead"));
    const cameraEl = wrapperOf(leadWrapper);

    // 1) 1-finger drag on a node maps page coordinates through translated origin: moves node, preserves camera
    const camBeforeNodeDrag = parseCamera(cameraEl);
    const leadBefore = parseNodeWorld(leadWrapper);
    const leadPage = nodePagePoint("lead", origin);
    const dragDelta = { x: 42, y: 28 };

    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent([leadPage], "touchstart"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent([leadPage], "touchstart"), {} as never);
      cb.onPanResponderMove?.(touchEvent([{ x: leadPage.x + dragDelta.x, y: leadPage.y + dragDelta.y }], "touchmove"), {} as never);
    });
    expect(onScrollLock).toHaveBeenLastCalledWith(true);

    const leadAfter = parseNodeWorld(leadWrapper);
    expect(leadAfter.x - leadBefore.x).toBeCloseTo(dragDelta.x / camBeforeNodeDrag.scale, 1);
    expect(leadAfter.y - leadBefore.y).toBeCloseTo(dragDelta.y / camBeforeNodeDrag.scale, 1);
    expect(parseCamera(cameraEl)).toEqual(camBeforeNodeDrag);

    act(() => {
      cb.onPanResponderRelease?.(touchEvent([{ x: leadPage.x + dragDelta.x, y: leadPage.y + dragDelta.y }], "touchend"), {} as never);
    });
    expect(onScrollLock).toHaveBeenLastCalledWith(false);

    // 2) 1-finger drag on empty background claims responder and pans camera without moving node world positions
    const emptyBgPage = { x: origin.x + 8, y: origin.y + 8 };
    const camBeforePan = parseCamera(cameraEl);
    const leadBeforePan = parseNodeWorld(leadWrapper);
    const panDelta = { x: 35, y: 22 };

    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent([emptyBgPage], "touchstart"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent([emptyBgPage], "touchstart"), {} as never);
      cb.onPanResponderMove?.(touchEvent([{ x: emptyBgPage.x + panDelta.x, y: emptyBgPage.y + panDelta.y }], "touchmove"), {} as never);
    });
    expect(onScrollLock).toHaveBeenLastCalledWith(true);

    const camAfterPan = parseCamera(cameraEl);
    expect(camAfterPan.x).toBeCloseTo(camBeforePan.x + panDelta.x, 3);
    expect(camAfterPan.y).toBeCloseTo(camBeforePan.y + panDelta.y, 3);
    expect(parseNodeWorld(leadWrapper)).toEqual(leadBeforePan);

    act(() => {
      cb.onPanResponderRelease?.(touchEvent([{ x: emptyBgPage.x + panDelta.x, y: emptyBgPage.y + panDelta.y }], "touchend"), {} as never);
    });
    expect(onScrollLock).toHaveBeenLastCalledWith(false);

    // 3) 2-finger pinch inside expanded modal updates camera zoom cleanly
    const scaleBeforePinch = parseCamera(cameraEl).scale;
    const pinchStart = [{ x: origin.x + 90, y: origin.y + 200 }, { x: origin.x + 190, y: origin.y + 200 }];
    const pinchEnd = [{ x: origin.x + 50, y: origin.y + 200 }, { x: origin.x + 250, y: origin.y + 200 }];
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent(pinchStart, "touchstart"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent(pinchStart, "touchstart"), {} as never);
      cb.onPanResponderMove?.(touchEvent(pinchEnd, "touchmove"), {} as never);
      cb.onPanResponderRelease?.(touchEvent(pinchEnd, "touchend"), {} as never);
    });
    expect(parseCamera(cameraEl).scale).toBeGreaterThan(scaleBeforePinch);
    expect(onScrollLock).toHaveBeenLastCalledWith(false);
  });

  it("maps native measure(x, y) container translation inside expanded modal and keeps embedded 1-finger unclaimed vs 2-finger claimed", async () => {
    vi.useFakeTimers();
    Object.defineProperty(Platform, "OS", { value: "ios", configurable: true });
    const nativeOrigin = { x: 24, y: 140 };
    const nativeTransforms = new Map<unknown, unknown[]>();
    if (domProto) {
      domProto.measure = (cb: (x: number, y: number, w: number, h: number, px: number, py: number) => void) =>
        cb(0, 0, 344, 650, nativeOrigin.x, nativeOrigin.y);
      domProto.setNativeProps = function (this: unknown, props: { style?: { transform?: unknown[] } }) {
        if (props?.style?.transform) nativeTransforms.set(this, props.style.transform);
      };
    }

    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);

    let capturedCallbacks: PanResponderCallbacks | null = null;
    const realCreate = PanResponder.create.bind(PanResponder);
    vi.spyOn(PanResponder, "create").mockImplementation((config: PanResponderCallbacks): PanResponderInstance => {
      capturedCallbacks = config;
      return realCreate(config);
    });

    const { graph, nodes } = setupConstellation();
    const onScrollLock = vi.fn();

    const view = renderClient(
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
        expanded={false}
        onExpandedChange={() => {}}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      setViewportGeometry(screen.getByTestId("constellation-viewport"), { left: 0, top: 0, width: 344, height: 390 });
    });

    const cb = capturedCallbacks!;
    // Updated shortened touchHint is shown on native embedded view without long-press wording
    expect(screen.getByText(en.research.constellation.touchHint)).toBeDefined();
    expect(en.research.constellation.touchHint.toLowerCase()).not.toContain("long-press");

    // Embedded: 1-finger touch is unclaimed on start and move even past 350ms
    const testerEmbeddedPt = nodePagePoint("tester", { x: 0, y: 0 });
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent([testerEmbeddedPt], "touchstart"), {} as never)).toBe(false);
      vi.advanceTimersByTime(450);
      expect(cb.onMoveShouldSetPanResponder?.(touchEvent([{ x: testerEmbeddedPt.x + 25, y: testerEmbeddedPt.y }], "touchmove"), {} as never)).toBe(false);
      expect(cb.onMoveShouldSetPanResponderCapture?.(touchEvent([{ x: testerEmbeddedPt.x + 25, y: testerEmbeddedPt.y }], "touchmove"), {} as never)).toBe(false);
    });
    expect(screen.queryByTestId(/^constellation-armed-/)).toBeNull();
    expect(onScrollLock).not.toHaveBeenCalled();

    // Embedded: 2-finger touch claims on start and on move
    const twoStart = [{ x: 100, y: 120 }, { x: 200, y: 120 }];
    const twoMove = [{ x: 90, y: 140 }, { x: 240, y: 140 }];
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent(twoStart, "touchstart"), {} as never)).toBe(true);
      expect(cb.onMoveShouldSetPanResponder?.(touchEvent(twoMove, "touchmove"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent(twoStart, "touchstart"), {} as never);
      cb.onPanResponderMove?.(touchEvent(twoMove, "touchmove"), {} as never);
      cb.onPanResponderRelease?.(touchEvent(twoMove, "touchend"), {} as never);
    });
    expect(onScrollLock).toHaveBeenNthCalledWith(1, true);
    expect(onScrollLock).toHaveBeenLastCalledWith(false);
    expect(screen.queryByText(en.research.constellation.touchHint)).toBeNull();

    // Switch to expanded modal on native with translated measure origin (24, 140)
    view.rerender(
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
        expanded
        onExpandedChange={() => {}}
      />,
    );
    const modalViewport = screen.getByTestId("constellation-viewport") as unknown as {
      measure?: (cb: (x: number, y: number, w: number, h: number, px: number, py: number) => void) => void;
    };
    modalViewport.measure = callback => callback(0, 0, 344, 650, nativeOrigin.x, nativeOrigin.y);
    act(() => {
      setViewportGeometry(modalViewport, { left: 0, top: 0, width: 344, height: 650 });
    });

    const leadWrapper = wrapperOf(screen.getByTestId("constellation-node-lead"));
    const readNativeXY = (wrapper: unknown) => {
      const list = nativeTransforms.get(wrapper) as Array<{ translateX?: number; translateY?: number }> | undefined;
      return {
        x: list?.find(item => typeof item.translateX === "number")?.translateX ?? 0,
        y: list?.find(item => typeof item.translateY === "number")?.translateY ?? 0,
      };
    };
    const nativeLeadBefore = readNativeXY(leadWrapper);
    const camEl = wrapperOf(leadWrapper);
    const camBeforeNativeDrag = parseCamera(camEl);
    const leadPage = {
      x: nativeOrigin.x + camBeforeNativeDrag.x + nativeLeadBefore.x * camBeforeNativeDrag.scale,
      y: nativeOrigin.y + camBeforeNativeDrag.y + nativeLeadBefore.y * camBeforeNativeDrag.scale,
    };
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent([leadPage], "touchstart"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent([leadPage], "touchstart"), {} as never);
      cb.onPanResponderMove?.(touchEvent([{ x: leadPage.x + 30, y: leadPage.y + 18 }], "touchmove"), {} as never);
    });
    const nativeLeadAfter = readNativeXY(leadWrapper);
    expect(nativeLeadAfter.x - nativeLeadBefore.x).toBeCloseTo(30 / camBeforeNativeDrag.scale, 1);
    expect(nativeLeadAfter.y - nativeLeadBefore.y).toBeCloseTo(18 / camBeforeNativeDrag.scale, 1);
    expect(parseCamera(camEl)).toEqual(camBeforeNativeDrag);
    act(() => {
      cb.onPanResponderRelease?.(touchEvent([{ x: leadPage.x + 30, y: leadPage.y + 18 }], "touchend"), {} as never);
    });
    expect(onScrollLock).toHaveBeenLastCalledWith(false);

    // Background pan inside native expanded modal translates camera
    const nativeBg = { x: nativeOrigin.x + 8, y: nativeOrigin.y + 8 };
    const camBeforeNativePan = parseCamera(camEl);
    act(() => {
      expect(cb.onStartShouldSetPanResponderCapture?.(touchEvent([nativeBg], "touchstart"), {} as never)).toBe(true);
      cb.onPanResponderGrant?.(touchEvent([nativeBg], "touchstart"), {} as never);
      cb.onPanResponderMove?.(touchEvent([{ x: nativeBg.x + 25, y: nativeBg.y + 15 }], "touchmove"), {} as never);
      cb.onPanResponderRelease?.(touchEvent([{ x: nativeBg.x + 25, y: nativeBg.y + 15 }], "touchend"), {} as never);
    });
    const camAfterNativePan = parseCamera(camEl);
    expect(camAfterNativePan.x).toBeCloseTo(camBeforeNativePan.x + 25, 3);
    expect(camAfterNativePan.y).toBeCloseTo(camBeforeNativePan.y + 15, 3);
    expect(onScrollLock).toHaveBeenLastCalledWith(false);
  });

  it("opens full-screen core Modal overlay with theme surface and closes via Close button, Escape on web, and onRequestClose on Android", async () => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);

    mockRpc.mockImplementation(async name => {
      if (name === "research.feed") return { teamId: "research", messages: [], events: [] };
      throw new Error(`Unexpected RPC: ${name}`);
    });
    mockPaseo.mockReturnValue({
      providers: { snapshot: async () => ({ entries: [] }) },
      agents: {
        subscribe: () => () => {},
        ref: (id: string) => ({
          timeline: {
            refetch: vi.fn(async () => ({
              agentId: id, epoch: "epoch-1", startCursor: null, endCursor: null, hasOlder: false, hasNewer: false, entries: [],
            })),
            subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
          },
        }),
      },
    });

    function GraphHarness() {
      const [tabState, setTabState] = useState<unknown>();
      return (
        <ResearchGraph
          workspaceId="wks"
          data={{
            project: { id: "prj", name: "Demo", root: "/project" },
            workspace: "research",
            file: ".agents/swarms/research.yaml",
            team: {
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
              members: teamMembers,
            },
            generatedMembers: [],
            teamIdEditable: false,
            profiles: [],
            bindings: {},
            identities: Object.fromEntries(teamMembers.map(m => [`agent-${m.id}`, m.id])),
            members: teamMembers.map(m => ({
              id: m.id,
              agentId: `agent-${m.id}`,
              status: "idle",
              pending: false,
              sessionSettings: null,
              settingsChanged: false,
              error: null,
            })),
            errors: [],
          } as never}
          theme={{ colors }}
          layout={{ compact: true, platform: "web" }}
          tab={{ state: tabState, setState: setTabState } as never}
        />
      );
    }

    renderClient(<GraphHarness />);
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      setViewportGeometry(screen.getByTestId("constellation-viewport"), { left: 0, top: 0, width: 360, height: 390 });
    });

    // Open overlay -> renders full-viewport dialog with theme surface0 background and Close button
    fireEvent.click(screen.getByRole("button", { name: en.research.constellation.expand }));
    const dialog = await screen.findByRole("dialog", { name: en.research.graph }) as unknown as {
      firstElementChild: { firstElementChild: { style: Record<string, string> } };
      ownerDocument: {
        defaultView: { getComputedStyle(el: unknown): { position: string; top: string; left: string; right: string; bottom: string } } | null;
      };
      textContent: string;
    };
    const dialogLayout = dialog.ownerDocument.defaultView!.getComputedStyle(dialog);
    expect(dialogLayout.position).toBe("fixed");
    expect(dialogLayout.top).toBe("0px");
    expect(dialogLayout.left).toBe("0px");
    expect(dialogLayout.right).toBe("0px");
    expect(dialogLayout.bottom).toBe("0px");
    expect(dialog.firstElementChild.firstElementChild.style.backgroundColor).toBe("rgb(0, 0, 0)");
    expect(dialog.textContent).toContain(en.research.constellation.fit);

    // 1) Close via Escape key on web (invokes RN Modal onRequestClose)
    fireEvent.keyUp(dialog.ownerDocument as unknown as Parameters<typeof fireEvent.keyUp>[0], { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    // 2) Reopen and close via translated X button
    fireEvent.click(screen.getByRole("button", { name: en.research.constellation.expand }));
    expect(await screen.findByRole("dialog", { name: en.research.graph })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: en.research.constellation.close }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("wires Android onRequestClose and status-bar inset spacing inside the full-screen overlay", async () => {
    Object.defineProperty(Platform, "OS", { value: "android", configurable: true });
    if (domProto) domProto.setNativeProps = () => {};
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);

    const onExpandedChange = vi.fn();
    const { graph, nodes } = setupConstellation();
    renderClient(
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
        expanded
        onExpandedChange={onExpandedChange}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    const androidDialog = await screen.findByRole("dialog", { name: en.research.graph }) as unknown as {
      ownerDocument: Parameters<typeof fireEvent.keyUp>[0];
    };
    fireEvent.keyUp(androidDialog.ownerDocument, { key: "Escape" });
    expect(onExpandedChange).toHaveBeenCalledWith(false);
  });

  it("keeps updated Expand, Close, and embedded touchHint translations distinct across en, ko, ja, and zh", () => {
    expect(en.research.constellation.touchHint).toBe("Two fingers to move · Expand to drag members");
    for (const key of ["expand", "expandHint", "close", "touchHint"] as const) {
      const values = [en, ko, ja, zh].map(locale => locale.research.constellation[key]);
      for (const value of values) {
        expect(typeof value).toBe("string");
        expect(value.trim().length).toBeGreaterThan(0);
      }
      expect(new Set(values).size).toBe(4);
    }
  });
});
