// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { AccessibilityInfo } from "react-native";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { closeMap, inMessages, MapUnderTest, openMap, openMember } from "./helpers/dashboard";
import { SwarmDashboard } from "../client/dashboard/SwarmDashboard";
import { KernelPanelLink } from "../client/KernelNotice";
import type { KitColors as TeamColors } from "../client/kit/theme";
import { contrastRatio, mixColors, parseRgb } from "../shared/color";
import { deriveConstellation } from "../shared/constellation";
import { en } from "../shared/messages";

type State = { status?: string; agentId?: string | null } & Record<string, unknown>;
const dark: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const ids = ["lead", "alpha", "beta", "gamma"];
const launchSnapshot = { provider: "claude", model: "opus" };
const backup = { launch: { provider: "opencode", model: "flash" } };
const outage = (more = {}) => ({ state: "unavailable", reason: "usage_limit", forMs: 60_000, ...more });

function swarm(states: Record<string, State> = {}, more: object = {}) {
  return {
    project: { id: "p", name: "Demo", root: "/project" }, workspace: "Demo swarm", file: ".agents/swarms/demo.yaml",
    team: { version: 2, id: "demo", goal: "", workspace: "Demo swarm", commonPromptFiles: [], orchestratorMemberId: "lead",
      roles: [{ id: "lead", name: "Lead", promptFiles: [] }, { id: "coder", name: "Coder", promptFiles: [] }],
      members: ids.map(id => ({ id, name: id.toUpperCase(), roleId: id === "lead" ? "lead" : "coder", launchSnapshot, backup })) },
    generatedMembers: [], teamIdEditable: false, profiles: [], bindings: {}, errors: [],
    identities: Object.fromEntries(ids.map(id => [`${id}-agent`, id])),
    members: ids.map(id => ({ id, agentId: `${id}-agent`, status: "idle", pending: false, sessionSettings: null, settingsChanged: false, error: null, ...states[id] })),
    ...more,
  };
}

const sent = (from: string, to: string, summary: string, minutes: number) => ({ seq: minutes, deliveryId: summary, fromMemberId: from, fromAgentId: `${from}-agent`, toMemberId: to, toAgentId: `${to}-agent`, summary, body: summary, timestamp: Date.now() - minutes * 60_000 });
let feed: object[] = [], refetch: () => Promise<unknown>, openAgent = vi.fn(), move: () => Promise<unknown>;
beforeEach(() => {
  feed = [];
  openAgent = vi.fn();
  move = async () => ({ status: "confirm", provider: "opencode", percentLeft: 4 });
  refetch = async () => ({ epoch: "e1", startCursor: null, endCursor: null, hasOlder: false, hasNewer: false, entries: [] });
  mockRpc.mockReset().mockImplementation(async name => {
    if (name === "research.feed") return { teamId: "demo", messages: feed, events: [] };
    if (name === "research.backup.move") return move();
    throw new Error(`Unexpected RPC: ${name}`);
  });
  mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: [] }) }, agents: {
    subscribe: () => () => {}, ref: () => ({ timeline: { refetch: () => refetch(), subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) } }) } });
});

const settings = vi.fn(), kernel = vi.fn(), shadow = vi.fn();
function View({ data, compact = false, colors = dark, saved }: { data: object; compact?: boolean; colors?: TeamColors; saved?: unknown }) {
  const [state, setState] = useState<unknown>(saved);
  return <KernelPanelLink.Provider value={kernel}><SwarmDashboard workspaceId="wks" data={data as never} theme={{ colors } as never} layout={{ compact, platform: "web" } as never}
    navigation={{ openAgent } as never} tab={{ state, setState } as never} openConfiguration={settings} openShadow={shadow} /></KernelPanelLink.Provider>;
}
const show = (data: object, more: object = {}) => {
  const view = renderClient(<View data={data} {...more} />);
  return (next: object) => view.rerender(<View data={next} {...more} />);
};
const content = (element: unknown) => (element as { textContent: string }).textContent;
const idsOf = (prefix: string) => screen.queryAllByTestId(new RegExp(`^${prefix}`)).map(element => (element as unknown as { getAttribute(name: string): string }).getAttribute("data-testid").slice(prefix.length));
const transform = (id: string) => (screen.getByTestId(`constellation-node-${id}`) as unknown as { parentElement: { style: { transform: string } } }).parentElement.style.transform;
/** 4 means that the second one comes later in the document. */
const follows = (first: unknown, second: unknown) => (first as { compareDocumentPosition(other: unknown): number }).compareDocumentPosition(second) & 4;

describe("who needs the user", () => {
  it("gives the header, the rows and the map the same members, in the order of the definition", async () => {
    show(swarm({ gamma: { status: "question" }, alpha: { status: "unavailable", outage: outage() }, lead: { status: "running" }, beta: { status: "unread" } }));
    expect(idsOf("needs-you-")).toEqual(["alpha", "gamma"]);
    expect(screen.getByText("2 need you")).toBeTruthy();
    expect(screen.getByText(/1 of 4 members are working/)).toBeTruthy();
    await openMap();
    expect(idsOf("constellation-needs-you-").sort()).toEqual(["alpha", "gamma"]);
  });

  it("is not there while nobody needs the user", () => {
    show(swarm({ lead: { status: "running" }, beta: { status: "unread" } }));
    expect(screen.queryByTestId("needs-you")).toBeNull();
    expect(screen.queryByText(/needs? you$/)).toBeNull();
  });

  it("reports nobody as missing before the state of the members is known", () => {
    show(swarm({}, { members: [] }));
    expect(screen.queryByTestId("needs-you")).toBeNull();
  });

  it("leads to the place that helps", async () => {
    show(swarm({ alpha: { status: "missing", agentId: null }, beta: { status: "error" }, gamma: { status: "question" } }));
    const alpha = within(screen.getByTestId("needs-you-alpha"));
    expect(alpha.queryByText(en.research.constellation.openChat)).toBeNull();
    fireEvent.click(alpha.getByText(en.research.ui.openConfiguration));
    expect(settings).toHaveBeenCalled();
    for (const id of ["beta", "gamma"]) {
      fireEvent.click(within(screen.getByTestId(`needs-you-${id}`)).getByText(en.research.constellation.openChat));
      expect(openAgent).toHaveBeenLastCalledWith({ agentId: `${id}-agent` });
    }
  });

  it("shows the question of a move that began in the member dialog also in the row, and counts it once", async () => {
    show(swarm({ alpha: { onBackup: { since: "2026-12-14T02:00:00.000Z", reason: "usage_limit", retryAfterMs: 60_000 } } }));
    expect(screen.queryByTestId("needs-you")).toBeNull();
    fireEvent.click(within(await openMember("alpha")).getByText(en.backup.back));
    await waitFor(() => expect(idsOf("needs-you-")).toEqual(["alpha"]));
    expect(screen.getByText("1 needs you")).toBeTruthy();
    await waitFor(() => expect(content(screen.getByTestId("needs-you-alpha"))).toContain("opencode has 4% of its quota left."));
    fireEvent.click(within(screen.getByTestId("needs-you-alpha")).getByText(en.review.cancel));
    await waitFor(() => expect(screen.queryByTestId("needs-you")).toBeNull());
  });

  it("asks nobody for anything while a move only runs", async () => {
    let finish = (_: unknown) => {};
    move = () => new Promise(resolve => { finish = resolve; });
    show(swarm({ alpha: { onBackup: { since: "2026-12-14T02:00:00.000Z", reason: "usage_limit", retryAfterMs: 60_000 } }, beta: { status: "unavailable", outage: outage() } }));
    fireEvent.click(within(await openMember("alpha")).getByText(en.backup.back));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.backup.move", expect.objectContaining({ memberId: "alpha" })));
    expect(idsOf("needs-you-")).toEqual(["beta"]);
    expect(screen.getByText("1 needs you")).toBeTruthy();
    await act(async () => finish({ status: "refused", reason: "running" }));
    await waitFor(() => expect(idsOf("needs-you-")).toEqual(["alpha", "beta"]));
  });

  it("puts the answer of a move below the buttons, so that they stay where they are", async () => {
    show(swarm({ alpha: { status: "unavailable", outage: outage() } }));
    const row = within(screen.getByTestId("needs-you-alpha"));
    fireEvent.click(row.getByText(en.backup.switch));
    const question = await row.findByText(/4% of its quota/);
    for (const label of [en.outage.tryAgain, en.backup.switch]) expect(follows(row.getByText(label), question), label).toBe(4);
  });
});

describe("the cards", () => {
  it("never change their order", () => {
    const update = show(swarm());
    expect(idsOf("member-card-")).toEqual(ids);
    update(swarm({ gamma: { status: "error" }, beta: { status: "running" }, alpha: { status: "missing", agentId: null } }));
    expect(idsOf("member-card-")).toEqual(ids);
  });

  it("show the newest message to the member, else its Role, and say it to a screen reader", async () => {
    feed = [sent("lead", "alpha", "Old task", 50), sent("lead", "alpha", "New task", 5)];
    show(swarm({ beta: { pending: true, onBackup: { since: "2026-12-14T02:00:00.000Z" } } }));
    await waitFor(() => expect(content(screen.getByTestId("member-card-alpha"))).toContain("New task"));
    expect(content(screen.getByTestId("member-card-alpha"))).not.toContain("Old task");
    const label = (screen.getByTestId("member-card-beta") as unknown as { getAttribute(name: string): string }).getAttribute("aria-label");
    expect(label).toBe(["BETA", en.research.status.idle, en.overview.badgeBackup, en.overview.badgePending, "Coder"].join(", "));
  });
  it("show the Role of a spawned member without a message, and that it was spawned as a badge", async () => {
    const helper = { id: "helper", name: "HELPER", roleId: "coder", launchSnapshot };
    show(swarm({}, { generatedMembers: [{ ...helper, spawnParentMemberId: "alpha" }] }));
    const card = await screen.findByTestId("member-card-helper");
    expect(within(card).getByText("Coder")).toBeDefined();
    expect(within(card).getByText(en.overview.badgeSpawned)).toBeDefined();
    expect(content(card)).not.toContain(translate("research.constellation.spawnedBy", { parent: "ALPHA" }));
  });
});

describe("notices, menu and messages", () => {
  it("keeps the room of five messages while the first history loads, and not again when a session joins later", async () => {
    const room = () => Number.parseFloat((screen.getByTestId("messages-empty") as unknown as { style: { minHeight: string } }).style.minHeight);
    const answers: Array<() => void> = [], empty = { epoch: "e1", startCursor: null, endCursor: null, hasOlder: false, hasNewer: false, entries: [] };
    refetch = () => new Promise(resolve => { answers.push(() => resolve(empty)); });
    const update = show(swarm());
    await waitFor(() => expect(answers.length).toBe(4));
    expect(room()).toBeGreaterThanOrEqual(5 * 66);
    expect(within(screen.getByTestId("messages-empty")).getByText(en.research.history.loading)).toBeDefined();
    await act(async () => { for (const answer of answers.splice(0)) answer(); });
    await waitFor(() => expect(room()).toBe(48));
    update(swarm({ beta: { agentId: "beta-second" } }, { identities: { "lead-agent": "lead", "alpha-agent": "alpha", "beta-second": "beta", "gamma-agent": "gamma" } }));
    await waitFor(() => expect(within(screen.getByTestId("messages-empty")).getByText(en.research.history.loading)).toBeDefined());
    expect(room()).toBe(48);
  });
  it("names a damaged outage file and other trouble at the top", () => {
    show(swarm({ alpha: { status: "error" } }, { unreadableOutages: "/home/x/file.json", errors: ["Broken definition"], bindingWarnings: ["/home/x/binding.json"] }));
    const needs = screen.getByTestId("needs-you");
    for (const text of [translate("outage.unreadable", { path: "/home/x/file.json" }), "Broken definition", translate("research.runtimeBindingWarning", { path: "/home/x/binding.json" })])
      expect(follows(screen.getByText(text), needs), text).toBe(4);
  });

  it("says in the Messages section that a history could not be read", async () => {
    refetch = async () => { throw new Error("offline"); };
    show(swarm());
    expect((await inMessages().findAllByText(/offline/)).length).toBe(4);
    fireEvent.click(inMessages().getByText(en.research.retryMessages));
  });

  it("keeps the settings, the kernel and the shadow report in the menu", async () => {
    show(swarm());
    for (const [label, action] of [[en.research.ui.openConfiguration, settings], [en.kernelPanel.title, kernel], [en.shadow.title, shadow]] as const) {
      action.mockClear();
      fireEvent.click(screen.getByRole("button", { name: translate("screen.actionsFor", { name: "Demo swarm" }) }));
      fireEvent.click(await screen.findByRole("menuitem", { name: label }));
      await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    }
  });

  it("keeps the way to the Orchestrator in the Feed on a phone", async () => {
    show(swarm(), { compact: true });
    expect(screen.getByText(en.research.ui.openCoordinator)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: en.feedTitle }));
    expect(screen.queryByText(en.research.ui.openCoordinator)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: translate("screen.actionsFor", { name: "Demo swarm" }) }));
    fireEvent.click(await screen.findByRole("menuitem", { name: en.research.ui.openCoordinator }));
    await waitFor(() => expect(openAgent).toHaveBeenCalledWith({ agentId: "lead-agent" }));
  });

  it("reads the tab state that an earlier version saved", async () => {
    show(swarm(), { saved: { mode: "threads", timeRange: "7d", section: "overview" } });
    expect(await screen.findByRole("button", { name: new RegExp(`: ${en.research.messageRange["7d"]}$`) })).toBeTruthy();
  });

  it("offers all messages when only the chosen time has none", async () => {
    feed = [sent("lead", "alpha", "Last week", 60 * 24 * 5)];
    show(swarm(), { saved: { mode: "all", timeRange: "1h", section: "overview" } });
    fireEvent.click(await screen.findByText(en.overview.showAll));
    expect(await inMessages().findByText("Last week")).toBeTruthy();
    expect(screen.getByText(/^1 message between 2 members$/)).toBeTruthy();
  });
});

describe("the map", () => {
  it("is not there until it is opened, also with members that need the user", async () => {
    show(swarm({ alpha: { status: "error" } }));
    expect(screen.queryByTestId("constellation-viewport")).toBeNull();
    await openMap();
    await closeMap();
    await waitFor(() => expect(screen.queryByTestId("constellation-viewport")).toBeNull());
  });

  it("hides the legend also from a screen reader while the details cover it on a phone", async () => {
    show(swarm(), { compact: true });
    await openMap();
    const hidden = () => (screen.getByTestId("constellation-legend") as unknown as { getAttribute(name: string): string | null }).getAttribute("aria-hidden");
    expect(hidden()).not.toBe("true");
    fireEvent.click(screen.getByTestId("constellation-node-alpha"));
    await waitFor(() => expect(hidden()).toBe("true"));
  });

  it("keeps the places of the members when it opens again, and finds a fresh one for a new member", () => {
    vi.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockReturnValue(new Promise(() => {}));
    const places = { current: { topology: "", positions: new Map([["lead", { x: 0, y: 0 }], ["alpha", { x: 321, y: -123 }]]) } };
    const map = (members: string[]) => {
      const graph = deriveConstellation(members.map(id => ({ id })), members.slice(1).map(to => ({ from: "lead", to, latestTimestamp: 1 })));
      return <MapUnderTest graph={graph} places={places} nodes={members.map(id => ({ id, name: id, status: "idle", visual: { id, name: id, monogram: "A", avatarBg: "#333333", avatarFg: "#ffffff", nameColor: "#ffffff" } as never }))}
        nativeSubagents={new Map()} lead="lead" selected={null} onSelect={() => {}} rangeWindow={null} now={1} colors={dark} />;
    };
    const first = renderClient(map(["lead", "alpha"]));
    expect(transform("alpha")).toBe("translate(321px, -123px)");
    act(() => first.unmount());
    renderClient(map(["lead", "alpha", "beta"]));
    expect(transform("alpha")).toBe("translate(321px, -123px)");
    expect(transform("beta")).not.toBe(transform("alpha"));
    expect(transform("beta")).not.toBe(transform("lead"));
  });
});

const light = { ...dark, surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#18181b", foregroundMuted: "#71717a" };
const themes: Record<string, TeamColors> = {
  "pale accent and statuses": { ...light, accent: "#b9f6ca", statusSuccess: "#c8f7c5", statusWarning: "#fff3b0", statusDanger: "#ffc9c9", foregroundMuted: "#cccccc" },
  "dark accent on dark": { ...dark, surface0: "#181b1a", surface1: "#1e2120", surface2: "#272a29", accent: "#102a5c", accentForeground: "#0a0a0a", statusSuccess: "#0c3d1c", statusWarning: "#4a2f00", statusDanger: "#4d0000", foregroundMuted: "#3a3a3a" },
  sepia: { ...light, surface0: "#f4ecd8", surface1: "#efe5cc", surface2: "#e6dabc", foreground: "#433422", foregroundMuted: "#9c8a6d", accent: "#c98a2b", statusWarning: "#c87800" },
};
type Styled = { parentElement: Styled | null; childNodes: ArrayLike<{ nodeType: number; textContent: string | null }> };
const computed = (element: Styled) => (globalThis as unknown as { getComputedStyle(element: Styled): Record<string, string> }).getComputedStyle(element);
const alphaOf = (color: string) => color === "transparent" || !color ? 0 : Number(/^rgba\(.*,\s*([\d.]+)\)$/.exec(color)?.[1] ?? 1);
function groundOf(element: Styled | null): string {
  if (!element) throw new Error("No ground");
  const color = computed(element).backgroundColor!, alpha = alphaOf(color);
  return alpha === 1 ? color : alpha === 0 ? groundOf(element.parentElement) : mixColors(color, groundOf(element.parentElement), alpha)!;
}
it.each(Object.entries(themes))("keeps every text readable with the made-up theme “%s”", async (_, colors) => {
  feed = [sent("lead", "alpha", "New task", 5)];
  show(swarm({ lead: { status: "running" }, alpha: { status: "unavailable", outage: outage() }, beta: { status: "error", error: "Broken", pending: true }, gamma: { status: "unread", onBackup: { since: "2026-12-14T02:00:00.000Z" } } }, { errors: ["Broken definition"] }), { colors });
  await inMessages().findByText("New task");
  let seen = 0;
  for (const element of screen.getAllByText(/\S/) as unknown as Styled[]) {
    const color = computed(element).color!;
    // The letters of an avatar have colors of their own, with tests of their own.
    if (!parseRgb(color) || /^\S{1,2}$/.test(content(element))) continue;
    seen++;
    // On a fill of the accent the kit takes the best of the theme's own colors, which can be less than 4.5.
    const primary = content(element) === en.research.ui.openCoordinator;
    expect(contrastRatio(color, groundOf(element)), `${content(element)}: ${color} on ${groundOf(element)}`).toBeGreaterThanOrEqual(primary ? 4 : 4.45);
  }
  expect(seen).toBeGreaterThan(25);
});
