// @vitest-environment jsdom
// Verifier tests for UI-S2 7.6/7.7: map mount lifecycle, persisted range/selection/dragged positions,
// fresh places for new members, full-window map geometry (3, 8, 20 members and outages), label ground/stacking,
// and the shape mark for members who need the user.
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { AccessibilityInfo, PanResponder, Platform, Text as RNText, View as RNView, type PanResponderCallbacks, type PanResponderInstance } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { MapUnderTest } from "./helpers/dashboard";
import { SwarmDashboard } from "../client/dashboard/SwarmDashboard";
import { MemberConstellation, type MapPlaces } from "../client/MemberConstellation";
import { KernelPanelLink } from "../client/KernelNotice";
import { KitProvider } from "../client/kit/theme";
import type { KitColors as TeamColors } from "../client/kit/theme";
import { deriveConstellation, LABEL, nodeRadius } from "../shared/constellation";
import { en } from "../shared/messages";
import type { MemberVisual } from "../shared/member-identity";

const dark: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const ids = ["lead", "alpha", "beta"];
const launchSnapshot = { provider: "claude", model: "opus" };

function swarm(states: Record<string, object> = {}, extraMembers: object[] = []) {
  const all = [...ids, ...extraMembers.map(member => (member as { id: string }).id)];
  return {
    project: { id: "p", name: "Demo", root: "/project" }, workspace: "Demo swarm", file: ".agents/swarms/demo.yaml",
    team: { version: 2, id: "demo", goal: "", workspace: "Demo swarm", commonPromptFiles: [], orchestratorMemberId: "lead",
      roles: [{ id: "lead", name: "Lead", promptFiles: [] }, { id: "coder", name: "Coder", promptFiles: [] }],
      members: ids.map(id => ({ id, name: id.toUpperCase(), roleId: id === "lead" ? "lead" : "coder", launchSnapshot })) },
    generatedMembers: extraMembers, teamIdEditable: false, profiles: [], bindings: {}, errors: [],
    identities: Object.fromEntries(ids.map(id => [`agent-${id}`, id])),
    members: all.map(id => ({ id, agentId: `agent-${id}`, status: id === "beta" ? "error" : "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false, ...states[id] })),
  };
}

let messages: object[] = [];
beforeEach(() => {
  messages = [];
  mockRpc.mockReset().mockImplementation(async name => {
    if (name === "research.feed") return { teamId: "demo", messages, events: [] };
    throw new Error(`Unexpected RPC: ${name}`);
  });
  mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: [] }) }, agents: {
    subscribe: () => () => {}, ref: () => ({ timeline: { refetch: async () => ({ entries: [], hasOlder: false }), subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) } }) } });
});

function View({ data, saved }: { data: object; saved?: unknown }) {
  const [tabState, setTabState] = useState<unknown>(saved);
  return <KernelPanelLink.Provider value={() => {}}><SwarmDashboard workspaceId="wks" data={data as never} theme={{ colors: dark } as never}
    layout={{ compact: false, platform: "web" } as never} navigation={{ openAgent: vi.fn() } as never} tab={{ state: tabState, setTabState } as never}
    openConfiguration={() => {}} openShadow={() => {}} /></KernelPanelLink.Provider>;
}
let mounted: ReturnType<typeof renderClient> | undefined;
function show(data: object, more: { saved?: unknown } = {}) {
  mounted?.unmount();
  const view = renderClient(<View data={data} {...more} />);
  mounted = view;
  return view;
}

function triggerLayout(viewport: unknown, width = 900, height = 600) {
  const host = viewport as {
    __reactLayoutHandler?: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
    getBoundingClientRect?: () => { left: number; top: number; width: number; height: number };
  };
  host.getBoundingClientRect = () => ({ left: 0, top: 0, width, height });
  host.__reactLayoutHandler?.({ nativeEvent: { layout: { width, height } } });
}
const transformOf = (el: unknown) => ((el as { style: Record<string, string> }).style.transform ?? "");
const wrapperOf = (nodeEl: unknown) => (nodeEl as { parentElement: unknown }).parentElement;
const textOf = (el: unknown) => (el as { textContent: string | null }).textContent ?? "";
function parseNodeWorld(nodeWrapper: unknown) {
  const m = /translate\((-?\d+(?:\.\d+)?)px,\s*(-?\d+(?:\.\d+)?)px\)/.exec(transformOf(nodeWrapper));
  return { x: m ? Number.parseFloat(m[1]!) : 0, y: m ? Number.parseFloat(m[2]!) : 0 };
}
function parseCamera(cameraEl: unknown) {
  const t = transformOf(cameraEl);
  const tx = /translateX\((-?\d+(?:\.\d+)?)px\)/.exec(t)?.[1];
  const ty = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(t)?.[1];
  const s = /scale\((-?\d+(?:\.\d+)?)\)/.exec(t)?.[1];
  return { x: tx ? Number.parseFloat(tx) : 0, y: ty ? Number.parseFloat(ty) : 0, scale: s ? Number.parseFloat(s) : 1 };
}
function nodeScreenCenter(nodeId: string) {
  const wrapper = wrapperOf(screen.getByTestId(`constellation-node-${nodeId}`));
  const cam = parseCamera(wrapperOf(wrapper));
  const world = parseNodeWorld(wrapper);
  return { x: cam.x + world.x * cam.scale, y: cam.y + world.y * cam.scale };
}
function touchEvent(points: Array<{ x: number; y: number }>, type: "touchstart" | "touchmove" | "touchend" = "touchstart") {
  const mapped = points.map((p, idx) => ({ identifier: idx + 1, pageX: p.x, pageY: p.y, locationX: p.x, locationY: p.y }));
  return { nativeEvent: { type, pointerType: "touch", pageX: points[0]!.x, pageY: points[0]!.y, locationX: points[0]!.x, locationY: points[0]!.y, touches: mapped, changedTouches: mapped } } as never;
}
const originalPlatformOS = Platform.OS;
afterEach(() => {
  Object.defineProperty(Platform, "OS", { value: originalPlatformOS, configurable: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("UI-S2 7.6 full-window map lifecycle", () => {
  it("is not mounted while closed; selection, range and dragged positions survive closing/opening", async () => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    let callbacks: PanResponderCallbacks | null = null;
    const realCreate = PanResponder.create.bind(PanResponder);
    vi.spyOn(PanResponder, "create").mockImplementation((config: PanResponderCallbacks): PanResponderInstance => {
      callbacks = config;
      return realCreate(config);
    });
    show(swarm());
    expect(await screen.findByRole("button", { name: en.overview.openMap })).toBeDefined();
    expect(screen.queryByTestId("constellation-viewport")).toBeNull();

    fireEvent.click(await screen.findByRole("button", { name: en.overview.openMap }));
    const viewport = await screen.findByTestId("constellation-viewport");
    act(() => triggerLayout(viewport, 900, 600));
    fireEvent.click(screen.getByTestId("constellation-node-alpha"));
    expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("ALPHA");
    // Change the range in the map; it is the dashboard's stored range.
    fireEvent.click(screen.getByRole("tab", { name: en.research.messageRange["1h"] }));
    expect(screen.getByRole("tab", { name: en.research.messageRange["1h"] }).getAttribute("aria-selected")).toBe("true");

    const before = parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-beta")));
    const start = nodeScreenCenter("beta");
    const target = { x: start.x + 80, y: start.y + 40 };
    act(() => {
      callbacks?.onStartShouldSetPanResponderCapture?.(touchEvent([start], "touchstart"), {} as never);
      callbacks?.onPanResponderGrant?.(touchEvent([start], "touchstart"), {} as never);
      callbacks?.onPanResponderMove?.(touchEvent([target], "touchmove"), {} as never);
      callbacks?.onPanResponderRelease?.(touchEvent([target], "touchend"), {} as never);
    });
    const dragged = parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-beta")));
    expect(dragged).not.toEqual(before);

    fireEvent.click(screen.getByRole("button", { name: en.research.constellation.close }));
    await waitFor(() => expect(screen.queryByTestId("constellation-viewport")).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByRole("button", { name: new RegExp(`: ${en.research.messageRange["1h"]}$`) })).toBeDefined();

    fireEvent.click(await screen.findByRole("button", { name: en.overview.openMap }));
    const reopened = await screen.findByTestId("constellation-viewport");
    act(() => triggerLayout(reopened, 900, 600));
    await waitFor(() => expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("ALPHA"));
    expect(screen.getByRole("tab", { name: en.research.messageRange["1h"] }).getAttribute("aria-selected")).toBe("true");
    expect(parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-beta")))).toEqual(dragged);
  });

  it("keeps Open map and shows zero messages without hiding the button", async () => {
    show(swarm());
    expect(await screen.findByRole("button", { name: en.overview.openMap })).toBeDefined();
    expect(screen.getAllByText(en.research.noMessages).length).toBeGreaterThan(0);
  });
});

const visual = (id: string): MemberVisual => ({ id, isUser: false, isOrchestrator: id === "lead", monogram: "M", avatarBg: "#333333", avatarFg: "#ffffff", nameColor: "#ffffff" }) as unknown as MemberVisual;

function mapFixture(count: number, options: { outage?: boolean; spawned?: number } = {}) {
  const members = Array.from({ length: count }, (_, index) => ({ id: index === 0 ? "lead" : `m${index}`, generated: options.spawned ? index >= count - options.spawned : false, spawnParentMemberId: options.spawned && index >= count - options.spawned ? "lead" : undefined }));
  const graph = deriveConstellation(members, members.slice(1, 3).map(member => ({ from: "lead", to: member.id, latestTimestamp: NOW })));
  const nodes = members.map((member, index) => ({ id: member.id, name: index === 0 ? "Lead" : `Member ${index}`, visual: visual(member.id), status: index === 1 && options.outage ? "error" : "idle" }));
  return { graph, nodes, members };
}

function NodeMap({ graph, nodes, places }: { graph: ReturnType<typeof deriveConstellation>; nodes: Array<{ id: string; name: string; visual: MemberVisual; status: string }>; places?: { current: MapPlaces | undefined } }) {
  return <MapUnderTest colors={dark} graph={graph} nodes={nodes} nativeSubagents={new Map()} lead="lead" selected={null}
    onSelect={() => {}} rangeWindow={null} now={NOW} needsYou={new Set(nodes.filter(node => node.status === "error").map(node => node.id))} {...(places ? { places } : {})} />;
}

function SelectedMap({ graph, nodes }: { graph: ReturnType<typeof deriveConstellation>; nodes: Array<{ id: string; name: string; visual: MemberVisual; status: string }> }) {
  const [selected, setSelected] = useState<string | null>(null);
  return <MapUnderTest colors={dark} graph={graph} nodes={nodes} nativeSubagents={new Map()} lead="lead" selected={selected} onSelect={setSelected}
    rangeWindow={null} now={NOW} needsYou={new Set()} memberDetails={selected ? <RNView testID="details-probe"><RNText>details</RNText></RNView> : undefined} />;
}

function PhoneMap({ details }: { details: boolean }) {
  const places = useRef<MapPlaces | undefined>(undefined);
  const { graph, nodes } = mapFixture(3);
  return <KitProvider colors={dark} compact><MemberConstellation graph={graph} nodes={nodes} nativeSubagents={new Map()} lead="lead" needsYou={new Set()}
    selected={null} onSelect={() => {}} places={places} rangeWindow={null} now={NOW} onClose={() => {}}
    memberDetails={details ? <RNView testID="phone-details"><RNText>details</RNText></RNView> : undefined} /></KitProvider>;
}

async function layoutMap(width: number, height: number) {
  const viewport = await screen.findByTestId("constellation-viewport");
  await act(async () => {
    triggerLayout(viewport, width, height);
    await Promise.resolve();
  });
  return viewport;
}

describe("UI-S2 7.7 map geometry, labels and needs mark", () => {
  it.each([3, 8, 20])("keeps every node and visible name inside the window with %i members", async count => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);
    const { graph, nodes } = mapFixture(count);
    renderClient(<NodeMap graph={graph} nodes={nodes} />);
    await layoutMap(760, 600);
    await waitFor(() => expect(screen.getByTestId(`constellation-node-${nodes[1]!.id}`)).toBeDefined());
    const width = 760, height = 600;
    for (const member of nodes) {
      const wrapper = wrapperOf(screen.getByTestId(`constellation-node-${member.id}`));
      const cam = parseCamera(wrapperOf(wrapper));
      const world = parseNodeWorld(wrapper);
      const x = cam.x + world.x * cam.scale, y = cam.y + world.y * cam.scale;
      const r = nodeRadius(graph.neighbours.get(member.id)?.size ?? 0, member.id === "lead", graph.satelliteParents.has(member.id));
      const node = { left: x - r * cam.scale, top: y - r * cam.scale, right: x + r * cam.scale, bottom: y + r * cam.scale };
      expect(node.left >= -0.5 && node.top >= -0.5 && node.right <= width + 0.5 && node.bottom <= height + 0.5, `${member.id} node ${JSON.stringify(node)}`).toBe(true);
      if (!graph.satelliteParents.has(member.id)) {
        const label = { left: x - (LABEL.width / 2) * cam.scale, top: y + (r + LABEL.gap) * cam.scale, right: x + (LABEL.width / 2) * cam.scale, bottom: y + (r + LABEL.gap + LABEL.height) * cam.scale };
        expect(label.left >= -0.5 && label.top >= -0.5 && label.right <= width + 0.5 && label.bottom <= height + 0.5, `${member.id} label ${JSON.stringify(label)}`).toBe(true);
      }
    }
  });

  it("keeps nodes and names inside with an outage and a needs-you mark, and the mark has a shape beyond the ring", async () => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);
    const { graph, nodes } = mapFixture(8, { outage: true });
    renderClient(<NodeMap graph={graph} nodes={nodes} />);
    await layoutMap(760, 600);
    await waitFor(() => expect(screen.getByTestId("constellation-needs-you-m1")).toBeDefined());
    const mark = screen.getByTestId("constellation-needs-you-m1");
    expect(mark).toBeDefined();
    // A separate 18×18 ground with a warning shape/icon, not only a coloured ring.
    const html = (mark as unknown as { outerHTML: string }).outerHTML;
    expect(html).toMatch(/width: ?18px/);
    expect(html).toMatch(/height: ?18px/);
    expect(html).toMatch(/background-color/);
    expect(html).toMatch(/border-top-left-radius/);
  });

  it("gives every name an opaque ground in the map colour and draws it above the lines; names wrap to two lines", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);
    messages = [{ seq: 1, deliveryId: "d1", fromMemberId: "lead", fromAgentId: "agent-lead", toMemberId: "alpha", toAgentId: "agent-alpha", summary: "Hi", body: "Hi", timestamp: NOW }];
    show(swarm());
    fireEvent.click(await screen.findByRole("button", { name: en.overview.openMap }));
    const viewport = await screen.findByTestId("constellation-viewport");
    await act(async () => { triggerLayout(viewport, 760, 600); await Promise.resolve(); });
    const label = screen.getByTestId("constellation-label-alpha");
    expect(label.style.backgroundColor).toBeTruthy();
    expect(label.style.backgroundColor).not.toBe("transparent");
    expect((label as unknown as { className: string }).className).not.toContain("ellipsis");
    // The label comes after graph lines in the DOM inside the transformed map layer, so it paints above them.
    const edge = await screen.findByTestId(/^constellation-communication-/);
    expect(!!(edge.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  it("keeps the places of old members and finds a fresh place for a new member when the map opens again", async () => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);
    const places = { current: { topology: "", positions: new Map([["lead", { x: 0, y: 0 }], ["m1", { x: 321, y: -123 }]]) } } as { current: MapPlaces | undefined };
    const first = mapFixture(2);
    const one = renderClient(<NodeMap graph={first.graph} nodes={first.nodes} places={places} />);
    await waitFor(() => expect(parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-m1")))).toEqual({ x: 321, y: -123 }));
    one.unmount();
    const second = mapFixture(3);
    renderClient(<NodeMap graph={second.graph} nodes={second.nodes} places={places} />);
    await waitFor(() => expect(screen.getByTestId("constellation-node-m2")).toBeDefined());
    expect(parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-m1")))).toEqual({ x: 321, y: -123 });
    const fresh = parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-m2")));
    expect(fresh).not.toEqual(parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-m1"))));
    expect(fresh).not.toEqual(parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-lead"))));
  });

  it("hides the legend and hint from screen readers on a phone while member details cover them", async () => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);
    const first = renderClient(<PhoneMap details />);
    await screen.findByTestId("constellation-legend");
    expect(screen.getByTestId("constellation-legend").getAttribute("aria-hidden")).toBe("true");
    first.unmount();
    renderClient(<PhoneMap details={false} />);
    await screen.findByTestId("constellation-legend");
    expect(screen.getByTestId("constellation-legend").getAttribute("aria-hidden")).toBeNull();
  });

  it("does not leave a name cut at the top when member details move the map up", async () => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
    vi.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => {} } as never);
    const { graph, nodes } = mapFixture(8);
    renderClient(<SelectedMap graph={graph} nodes={nodes} />);
    await layoutMap(760, 600);
    await waitFor(() => expect(screen.getByTestId("constellation-node-m1")).toBeDefined());
    fireEvent.click(screen.getByTestId("constellation-node-m1"));
    const info = await screen.findByTestId("constellation-info-card");
    // The details overlay reports its top edge, as it does in the browser; the map moves the selected member into view.
    let at: HTMLElement | null = info.parentElement;
    while (at && typeof (at as unknown as { __reactLayoutHandler?: unknown }).__reactLayoutHandler !== "function") at = at.parentElement;
    expect(at).not.toBeNull();
    await act(async () => {
      (at as unknown as { __reactLayoutHandler?: (e: unknown) => void }).__reactLayoutHandler?.({ nativeEvent: { layout: { x: 0, y: 360, width: 560, height: 200 } } });
      await Promise.resolve();
    });
    await waitFor(() => expect(parseNodeWorld(wrapperOf(screen.getByTestId("constellation-node-m1")))).toBeDefined());
    const width = 760, height = 600;
    for (const member of nodes) {
      const wrapper = wrapperOf(screen.getByTestId(`constellation-node-${member.id}`));
      const cam = parseCamera(wrapperOf(wrapper));
      const world = parseNodeWorld(wrapper);
      const x = cam.x + world.x * cam.scale, y = cam.y + world.y * cam.scale;
      const r = nodeRadius(graph.neighbours.get(member.id)?.size ?? 0, member.id === "lead");
      const label = { left: x - (LABEL.width / 2) * cam.scale, top: y + (r + LABEL.gap) * cam.scale, right: x + (LABEL.width / 2) * cam.scale, bottom: y + (r + LABEL.gap + LABEL.height) * cam.scale };
      expect(label.top >= -0.5 && label.bottom <= height + 0.5, `${member.id} label ${JSON.stringify(label)}`).toBe(true);
    }
  });
});
