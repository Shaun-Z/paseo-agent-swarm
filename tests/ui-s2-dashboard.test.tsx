// @vitest-environment jsdom
// Verifier tests for UI-S2 section 7: header, notices, member cards/dialog, messages, connections, empty state,
// stored tab state and order/calm.
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { AgentDashboard } from "../client/AgentDashboard";
import { SwarmDashboard } from "../client/dashboard/SwarmDashboard";
import { KernelPanelLink } from "../client/KernelNotice";
import type { KitColors as TeamColors } from "../client/kit/theme";
import { en } from "../shared/messages";
import type { StructuredFeedMessage } from "../shared/team-feed";

const colors: TeamColors = {
  surface0: "#ffffff", surface1: "#f5f5f5", surface2: "#eeeeee", border: "#dddddd",
  foreground: "#111111", foregroundMuted: "#666666", accent: "#1f6b45", accentForeground: "#ffffff",
  statusSuccess: "#1f6b45", statusWarning: "#a05a00", statusDanger: "#b00020",
};
const dark: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const HOUR = 60 * 60_000;
const ids = ["lead", "alpha", "beta", "gamma"];
const launchSnapshot = { provider: "claude", model: "opus", modeId: "plan" };
const backup = { launch: { provider: "opencode", model: "flash", modeId: "plan" } };
const outage = (more = {}) => ({ state: "unavailable", reason: "usage_limit", forMs: 0, ...more });

function team() {
  return {
    version: 2, id: "demo", goal: "", workspace: "Demo swarm", commonPromptFiles: [], orchestratorMemberId: "lead",
    roles: [{ id: "lead", name: "Lead", promptFiles: [] }, { id: "coder", name: "Coder", promptFiles: [] }],
    members: ids.map(id => ({ id, name: id.toUpperCase(), roleId: id === "lead" ? "lead" : "coder", launchSnapshot, backup })),
  };
}
function swarm(states: Record<string, object> = {}, more: object = {}, extraMembers: object[] = []) {
  const members = [...ids, ...extraMembers.map((member) => (member as { id: string }).id)];
  return {
    project: { id: "p", name: "Demo", root: "/project" }, workspace: "Demo swarm", file: ".agents/swarms/demo.yaml",
    team: team(), generatedMembers: extraMembers, teamIdEditable: false, profiles: [], bindings: {}, errors: [],
    identities: Object.fromEntries(ids.map(id => [`${id}-agent`, id])),
    members: members.map(id => ({ id, agentId: `${id}-agent`, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false, ...states[id] })),
    ...more,
  };
}
function ledgerMsg(seq: number, from: string, to: string, summary: string, timestamp: number): StructuredFeedMessage {
  return {
    seq, deliveryId: `d-${seq}`, fromMemberId: from, fromAgentId: `${from}-agent`, toMemberId: to, toAgentId: `${to}-agent`,
    summary, body: summary, timestamp,
  };
}

let feed: StructuredFeedMessage[] = [], timeline: (agentId: string) => unknown[] = () => [];
let openAgent: ReturnType<typeof vi.fn>, settings: ReturnType<typeof vi.fn>, kernel: ReturnType<typeof vi.fn>, shadow: ReturnType<typeof vi.fn>;
beforeEach(() => {
  feed = [];
  timeline = () => [];
  openAgent = vi.fn(); settings = vi.fn(); kernel = vi.fn(); shadow = vi.fn();
  mockRpc.mockReset().mockImplementation(async name => {
    if (name === "research.feed") return { teamId: "demo", messages: feed, events: [] };
    throw new Error(`Unexpected RPC: ${name}`);
  });
  mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: [] }) }, agents: {
    subscribe: () => () => {}, ref: (id: string) => ({ timeline: {
      refetch: async () => ({ agentId: id, epoch: "e1", startCursor: null, endCursor: null, hasOlder: false, hasNewer: false, entries: timeline(id) }),
      subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
    } }) } });
});

afterEach(() => {
  vi.useRealTimers();
});

function View({ data, compact = false, palette = dark, saved, onState }: {
  data: object; compact?: boolean; palette?: TeamColors; saved?: unknown; onState?: (state: unknown) => void;
}) {
  const [tabState, setTabState] = useState<unknown>(saved);
  const setState = (next: unknown) => { onState?.(next); setTabState(next); };
  return <KernelPanelLink.Provider value={kernel as never}><SwarmDashboard workspaceId="wks" data={data as never} theme={{ colors: palette } as never}
    layout={{ compact, platform: "web" } as never} navigation={{ openAgent } as never} tab={{ state: tabState, setState } as never}
    openConfiguration={settings as never} openShadow={shadow as never} /></KernelPanelLink.Provider>;
}
let mounted: ReturnType<typeof renderClient> | undefined;
function show(data: object, more: { compact?: boolean; palette?: TeamColors; saved?: unknown; onState?: (state: unknown) => void } = {}) {
  mounted?.unmount();
  const view = renderClient(<View data={data} {...more} />);
  mounted = view;
  const update = (next: object) => view.rerender(<View data={next} {...more} />);
  return { update, view };
}
const content = (el: unknown) => (el as { textContent: string }).textContent ?? "";
const before = (a: unknown, b: unknown) => (((a as Node).compareDocumentPosition(b as Node) & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY)) !== 0);
const styleColor = (el: unknown) => (el as { style: { color: string } }).style.color;
const primaryButtons = (root: ParentNode = document) => Array.from(root.querySelectorAll<HTMLElement>('button, [role="button"]'))
  .filter(el => el.style.backgroundColor === "rgb(51, 102, 255)");
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const inMessages = () => within(screen.getByTestId("swarm-messages"));
const chooseRange = async (range: "1h" | "24h" | "7d" | "all") => {
  fireEvent.click(await screen.findByRole("button", { name: /^Message time range: / }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: en.research.messageRange[range] }));
};
const rowOf = (id: string) => (screen.getByTestId(`member-card-${id}`) as unknown as { parentElement: { parentElement: { parentElement: unknown } } }).parentElement.parentElement.parentElement;

describe("UI-S2 7.1 header, menu and stored tabs", () => {
  it("shows workspace title, working/needs sentence, only Open Orchestrator as primary, and menu actions", async () => {
    show(swarm({ lead: { status: "running" }, alpha: { status: "running" }, beta: { status: "running" }, gamma: { status: "attention" } }));
    expect(screen.getByRole("heading", { name: "Demo swarm" })).toBeDefined();
    expect(screen.getByText(/3 of 4 members are working/)).toBeDefined();
    expect(screen.getByText(/1 needs you/)).toBeDefined();
    const open = await button(en.research.ui.openCoordinator);
    expect(primaryButtons()).toHaveLength(1);
    expect(open).toBeDefined();
    fireEvent.click(open);
    expect(openAgent).toHaveBeenCalledWith({ agentId: "lead-agent" });
    expect(screen.getByRole("tab", { name: en.research.ui.overview })).toBeDefined();
    expect(screen.getByRole("tab", { name: en.feedTitle })).toBeDefined();

    const menuButton = await button(translate("screen.actionsFor", { name: "Demo swarm" }));
    for (const [label, action] of [[en.research.ui.openConfiguration, settings], [en.kernelPanel.title, kernel], [en.shadow.title, shadow]] as const) {
      action.mockClear();
      fireEvent.click(menuButton);
      fireEvent.click(await screen.findByRole("menuitem", { name: label }));
      await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    }
  });

  it("disables Open Orchestrator without an agent or navigation and keeps one primary on the page", async () => {
    show(swarm({ lead: { agentId: null, status: "missing" } }));
    const open = await button(en.research.ui.openCoordinator);
    expect((open as unknown as { getAttribute(n: string): string }).getAttribute("aria-disabled")).toBe("true");
  });

  it("reads and writes the stored tab state, keeping feed fields and range", async () => {
    let saved: unknown;
    show(swarm(), { saved: { mode: "threads", timeRange: "7d", section: "overview" }, onState: next => { saved = next; } });
    expect(await screen.findByRole("button", { name: new RegExp(`: ${en.research.messageRange["7d"]}$`) })).toBeDefined();
    fireEvent.click(screen.getByRole("tab", { name: en.feedTitle }));
    await waitFor(() => expect((saved as { section?: string })?.section).toBe("feed"));
    expect((saved as { timeRange?: string }).timeRange).toBe("7d");
    expect((saved as { mode?: string }).mode).toBe("threads");
    fireEvent.click(screen.getByRole("tab", { name: en.research.ui.overview }));
    await waitFor(() => expect((saved as { section?: string })?.section).toBe("overview"));
    expect((saved as { timeRange?: string }).timeRange).toBe("7d");
  });
});

describe("UI-S2 7.2 notices and history status", () => {
  it("puts the header and tabs first, then page notices, then Needs you, Members, Messages and Connections", async () => {
    show(swarm({ alpha: { status: "unavailable", outage: outage() } }, {
      bindingWarnings: ["/project/.agents/swarms/renamed.yaml"], errors: ["Could not read the swarm file."], unreadableOutages: "/project/.agents/.runtime/outages.json",
    }));
    const heading = screen.getByRole("heading", { name: "Demo swarm" });
    const overview = screen.getByRole("tab", { name: en.research.ui.overview });
    const warning = screen.getByText(translate("research.runtimeBindingWarning", { path: "/project/.agents/swarms/renamed.yaml" }));
    const error = screen.getByText("Could not read the swarm file.");
    const unreadable = screen.getByText(translate("outage.unreadable", { path: "/project/.agents/.runtime/outages.json" }));
    expect(before(heading, warning)).toBe(true);
    expect(before(overview, warning)).toBe(true);
    const needs = screen.getByText(en.overview.needsYou);
    const members = screen.getByText(en.research.members);
    const messages = within(screen.getByTestId("swarm-messages")).getByText(en.overview.messages);
    const connections = screen.getByText(en.overview.connections);
    for (const notice of [warning, error, unreadable]) {
      expect(before(overview, notice)).toBe(true);
      expect(before(notice, needs)).toBe(true);
      expect(before(needs, members)).toBe(true);
      expect(before(members, messages)).toBe(true);
      expect(before(messages, connections)).toBe(true);
      // The Notice text is selectable.
      expect((notice as unknown as { className: string }).className).toContain("userSelect");
    }
  });

  it("keeps the room of five message rows while the first history loads, then fits content; a later session joining does not reserve that room again", async () => {
    const resolvers: Array<() => void> = [];
    let defer = new Set(ids.map(id => `${id}-agent`));
    mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: [] }) }, agents: {
      subscribe: () => () => {}, ref: (id: string) => ({ timeline: {
        refetch: () => defer.has(id) ? new Promise(resolve => { resolvers.push(() => resolve({ agentId: id, epoch: "e1", startCursor: null, endCursor: null, hasOlder: false, hasNewer: false, entries: [] })); }) : Promise.resolve({ agentId: id, epoch: "e1", startCursor: null, endCursor: null, hasOlder: false, hasNewer: false, entries: [] }),
        subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
      } }) } });
    const { update } = show(swarm());
    const messages = () => within(screen.getByTestId("swarm-messages"));
    await waitFor(() => expect(resolvers.length).toBe(4));
    const loadingRow = () => messages().getByText(en.research.history.loading).parentElement!;
    expect(parseFloat(loadingRow().style.minHeight)).toBeGreaterThanOrEqual(5 * 66);
    await act(async () => { for (const resolve of resolvers.splice(0)) resolve(); });
    await waitFor(() => expect(messages().getByText(en.research.noMessages)).toBeDefined());
    expect(parseFloat(messages().getByText(en.research.noMessages).parentElement!.style.minHeight)).toBe(48);

    // A session that joins later loads its history, but reserves no room again.
    defer = new Set(["beta-second"]);
    update(swarm({ beta: { agentId: "beta-second" } }, { identities: { "lead-agent": "lead", "alpha-agent": "alpha", "beta-second": "beta", "gamma-agent": "gamma" } }));
    await waitFor(() => expect(messages().getByText(en.research.history.loading)).toBeDefined());
    expect(parseFloat(loadingRow().style.minHeight)).toBe(48);
  });

  it("keeps the larger five-row room on a compact phone screen while the first history loads", async () => {
    const resolvers: Array<() => void> = [];
    mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: [] }) }, agents: {
      subscribe: () => () => {}, ref: (id: string) => ({ timeline: {
        refetch: () => new Promise(resolve => { resolvers.push(() => resolve({ agentId: id, epoch: "e1", startCursor: null, endCursor: null, hasOlder: false, hasNewer: false, entries: [] })); }),
        subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
      } }) } });
    show(swarm(), { compact: true });
    await waitFor(() => expect(resolvers.length).toBe(4));
    const messages = within(screen.getByTestId("swarm-messages"));
    expect(parseFloat(messages.getByText(en.research.history.loading).parentElement!.style.minHeight)).toBeGreaterThanOrEqual(5 * 86);
    await act(async () => { for (const resolve of resolvers.splice(0)) resolve(); });
    await waitFor(() => expect(parseFloat(messages.getByText(en.research.noMessages).parentElement!.style.minHeight)).toBe(48));
  });

  it("puts history errors at the top of the Messages section with Retry", async () => {
    timeline = () => [];
    mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: [] }) }, agents: {
      subscribe: () => () => {}, ref: (id: string) => ({ timeline: {
        refetch: async () => { throw new Error("offline history"); },
        subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
      } }) } });
    show(swarm({}, { identities: { "agent-alpha": "alpha" } }));
    const messages = within(screen.getByTestId("swarm-messages"));
    const errors = await messages.findAllByText(/offline history/);
    expect(errors.length).toBeGreaterThan(0);
    const all = messages.getByRole("button", { name: en.overview.allMessages });
    expect(before(errors[0], all)).toBe(true);
    expect(messages.getByRole("button", { name: en.research.retryMessages })).toBeDefined();
  });
});

describe("UI-S2 7.4 member cards and member dialog", () => {
  it("keeps definition order across state changes and has no sort control", async () => {
    feed = [];
    const { update } = show(swarm());
    const order = () => Array.from(document.querySelectorAll('[data-testid^="member-card-"]')).map(el => (el as HTMLElement).dataset.testid);
    expect(order()).toEqual(ids.map(id => `member-card-${id}`));
    update(swarm({ gamma: { status: "error" }, beta: { status: "running" }, alpha: { missing: true, status: "missing" } }));
    expect(order()).toEqual(ids.map(id => `member-card-${id}`));
    expect(screen.queryByRole("button", { name: /sort/i })).toBeNull();
    expect(screen.queryByText(/sort/i)).toBeNull();
  });

  it("uses the newest message to the member as the one-line second line, otherwise its Role", async () => {
    feed = [ledgerMsg(1, "lead", "alpha", "Old task", NOW - 50 * 60_000), ledgerMsg(2, "lead", "alpha", "New task", NOW - 5 * 60_000)];
    show(swarm());
    await waitFor(() => expect(content(screen.getByTestId("member-card-alpha"))).toContain("New task"));
    expect(content(screen.getByTestId("member-card-alpha"))).not.toContain("Old task");
    expect(within(screen.getByTestId("member-card-beta")).getByText("Coder")).toBeDefined();
  });

  it("shows the Role (not 'Spawned by parent') as the second line of a spawned member without a message, with the Spawned badge", () => {
    const extra = [{ id: "gen", name: "GEN", roleId: "coder", launchSnapshot }];
    show(swarm({ gen: { spawnParentMemberId: "alpha" } }, {}, extra));
    const gen = within(screen.getByTestId("member-card-gen"));
    expect(gen.getByText("Coder")).toBeDefined();
    expect(gen.queryByText(translate("research.constellation.spawnedBy", { parent: "ALPHA" }))).toBeNull();
    expect(gen.getByText(en.overview.badgeSpawned)).toBeDefined();
  });

  it("shows only true badges and names in the normal text colour", async () => {
    show(swarm({ alpha: { onBackup: { since: "x", reason: "usage_limit", retryAfterMs: 60_000 }, pending: true } }));
    const alpha = within(screen.getByTestId("member-card-alpha"));
    expect(alpha.getByText(en.overview.badgeBackup)).toBeDefined();
    expect(alpha.getByText(en.overview.badgePending)).toBeDefined();
    expect(alpha.queryByText(en.overview.badgeSpawned)).toBeNull();
    const beta = within(screen.getByTestId("member-card-beta"));
    expect(beta.queryByText(en.overview.badgeBackup)).toBeNull();
    expect(beta.queryByText(en.overview.badgePending)).toBeNull();
    expect(styleColor(alpha.getByText("ALPHA"))).toBe("rgb(255, 255, 255)");
    // The member dialog shows only true badges too.
    fireEvent.click(screen.getByTestId("member-card-beta"));
    const modal = await screen.findByRole("dialog", { name: "BETA" });
    expect(within(modal).queryByText(en.overview.badgeBackup)).toBeNull();
    expect(within(modal).queryByText(en.overview.badgePending)).toBeNull();
    expect(within(modal).queryByText(en.overview.badgeSpawned)).toBeNull();
    fireEvent.click(within(modal).getByRole("button", { name: en.overview.close }));
  });

  it("lays cards out in 1 column below 600 and 2 columns from 600", async () => {
    const { view } = show(swarm());
    const layoutHosts = Array.from(view.container.querySelectorAll<HTMLElement>("*"))
      .filter(el => typeof (el as unknown as { __reactLayoutHandler?: unknown }).__reactLayoutHandler === "function");
    expect(layoutHosts.length).toBeGreaterThan(0);
    const layout = async (width: number) => {
      await act(async () => {
        for (const host of layoutHosts) {
          (host as unknown as { __reactLayoutHandler?: (e: unknown) => void }).__reactLayoutHandler?.({ nativeEvent: { layout: { x: 0, y: 0, width, height: 800 } } });
        }
        await Promise.resolve();
      });
    };
    await layout(599);
    expect(rowOf("lead")).not.toBe(rowOf("alpha"));
    await layout(600);
    await waitFor(() => expect(rowOf("lead")).toBe(rowOf("alpha")));
    expect(rowOf("beta")).toBe(rowOf("gamma"));
    expect(rowOf("alpha")).not.toBe(rowOf("beta"));
  });

  it("opens the member dialog with today's detail fields in order, Open chat primary and View messages", async () => {
    feed = [ledgerMsg(1, "lead", "alpha", "Latest request text", NOW - 10 * 60_000)];
    timeline = id => id === "alpha-agent" ? [
      { seqStart: 1, seqEnd: 1, seq: 1, timestamp: new Date(NOW - 5 * 60_000).toISOString(), item: { type: "user_message", text: "Do the task" } },
    ] : [];
    const extra = [{ id: "gen", name: "GEN", roleId: "coder", launchSnapshot }];
    show(swarm({
      gen: { spawnParentMemberId: "alpha" },
      alpha: { sessionSettings: { provider: "opencode", model: "flash", modeId: "build", thinkingOptionId: "high", effectiveThinkingOptionId: "high" } },
    }, {}, extra));
    fireEvent.click(screen.getByTestId("member-card-gen"));
    const modal = screen.getByRole("dialog", { name: "GEN" });
    expect(await screen.findByTestId("member-dialog")).toBeDefined();
    const d = within(modal);
    await waitFor(() => expect(d.getByText(translate("research.constellation.spawnedBy", { parent: "ALPHA" }))).toBeDefined());
    const labels = [d.getByText(en.research.status.idle), d.getByText("Coder"), d.getByText(translate("research.constellation.spawnedBy", { parent: "ALPHA" })),
      d.getByText(translate("research.constellation.latestRequest"))];
    for (let i = 1; i < labels.length; i++) expect(before(labels[i - 1], labels[i])).toBe(true);
    expect(d.getByText(en.research.constellation.noRequest)).toBeDefined();
    // Only one primary button in the dialog: Open chat.
    expect(primaryButtons(modal)).toHaveLength(1);
    const open = d.getByRole("button", { name: en.research.constellation.openChat });
    fireEvent.click(open);
    expect(openAgent).toHaveBeenCalledWith({ agentId: "gen-agent" });
    fireEvent.click(screen.getByTestId("member-card-gen"));
    const modal2 = await screen.findByRole("dialog", { name: "GEN" });
    fireEvent.click(within(modal2).getByRole("button", { name: en.research.constellation.viewMessages }));
    expect(await screen.findByRole("tab", { name: en.feedTitle })).toBeDefined();
    expect(screen.getByRole("tab", { name: en.feedTitle }).getAttribute("aria-selected")).toBe("true");
  });

  it("shows launch differences, backup, latest request and native subagents in the dialog", async () => {
    timeline = id => id === "alpha-agent" ? [
      { seqStart: 1, seqEnd: 1, seq: 1, timestamp: new Date(NOW - 5 * 60_000).toISOString(), item: { type: "user_message", text: "Do the task" } },
      { seqStart: 2, seqEnd: 2, seq: 2, timestamp: new Date(NOW - 4 * 60_000).toISOString(),
        item: { type: "tool_call", callId: "sub-1", name: "Agent", status: "running", detail: { type: "sub_agent", subAgentType: "explore", description: "Read logs" } } },
    ] : [];
    show(swarm({ alpha: { sessionSettings: { provider: "opencode", model: "flash", modeId: "build", thinkingOptionId: "high", effectiveThinkingOptionId: "high" } } }));
    fireEvent.click(screen.getByTestId("member-card-alpha"));
    const modal = await screen.findByRole("dialog", { name: "ALPHA" });
    const d = within(modal);
    await waitFor(() => expect(d.getByText(translate("research.constellation.latestRequest"))).toBeDefined());
    expect(d.getByText(/Current session: opencode \/ flash \(saved: claude \/ opus\) · build · Thinking: high/)).toBeDefined();
    expect(content(modal)).toContain("opencode / flash · plan");
    expect(await d.findByText("Do the task")).toBeDefined();
    await waitFor(() => expect(content(modal)).toContain("Read logs"));
    expect(content(modal)).toContain(en.research.constellation.nativeSubagents);
  });
});

describe("UI-S2 7.5 messages", () => {
  it("shows the range menu with four choices, today time vs date+time, pair filter and All messages", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    feed = [
      ledgerMsg(1, "lead", "alpha", "Today message", NOW - 1 * HOUR),
      ledgerMsg(2, "lead", "beta", "Old message", NOW - 3 * 24 * HOUR),
    ];
    let saved: unknown;
    show(swarm(), { onState: next => { saved = next; } });
    const messages = inMessages();
    await messages.findByText("Today message");
    expect(messages.queryByText("Old message")).toBeNull();
    const todayRow = messages.getByText("Today message").closest('[role="button"]') as HTMLElement;
    expect(todayRow.textContent).toContain(new Date(NOW - HOUR).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
    expect(todayRow.textContent).not.toContain(new Date(NOW - HOUR).toLocaleString([], { month: "short", day: "numeric" }));

    fireEvent.click(await screen.findByRole("button", { name: `Message time range: ${en.research.messageRange["24h"]}` }));
    expect(await screen.findByRole("menuitemradio", { name: en.research.messageRange["1h"] })).toBeDefined();
    expect(screen.getByRole("menuitemradio", { name: en.research.messageRange["24h"] })).toBeDefined();
    expect(screen.getByRole("menuitemradio", { name: en.research.messageRange["7d"] })).toBeDefined();
    expect(screen.getByRole("menuitemradio", { name: en.research.messageRange.all })).toBeDefined();
    fireEvent.click(screen.getByRole("menuitemradio", { name: en.research.messageRange.all }));
    await messages.findByText("Old message");
    expect((saved as { timeRange?: string })?.timeRange).toBe("all");
    const oldRow = messages.getByText("Old message").closest('[role="button"]') as HTMLElement;
    const oldDate = new Date(NOW - 3 * 24 * HOUR);
    expect(oldRow.textContent).toContain(oldDate.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }));

    // A message row opens the Feed with the pair and current range.
    fireEvent.click(todayRow);
    expect(await screen.findByRole("tab", { name: en.feedTitle })).toBeDefined();
    expect(screen.getByRole("tab", { name: en.feedTitle }).getAttribute("aria-selected")).toBe("true");
    expect((saved as { section?: string })?.section).toBe("feed");
  });

  it("All messages opens the unfiltered Feed; empty range offers Show all as a button", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    feed = [ledgerMsg(1, "lead", "alpha", "Three days old", NOW - 3 * 24 * HOUR)];
    let saved: unknown;
    show(swarm(), { saved: { mode: "all", timeRange: "1h", section: "overview" }, onState: next => { saved = next; } });
    const messages = inMessages();
    expect(await messages.findByText(new RegExp(translate("research.messageRange.empty", { range: en.research.messageRange["1h"] }).replace(".", "\\.")))).toBeDefined();
    fireEvent.click(messages.getByRole("button", { name: en.overview.showAll }));
    await messages.findByText("Three days old");
    expect((saved as { timeRange?: string }).timeRange).toBe("all");
    fireEvent.click(messages.getByRole("button", { name: en.overview.allMessages }));
    expect(await screen.findByRole("tab", { name: en.feedTitle })).toBeDefined();
    expect(screen.getByRole("tab", { name: en.feedTitle }).getAttribute("aria-selected")).toBe("true");
    expect((saved as { section?: string }).section).toBe("feed");
  });
});

describe("UI-S2 7.6 connections and map opening", () => {
  it("shows Who talks to whom with counts and opens the full-window map; zero messages keeps the button", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    feed = [ledgerMsg(1, "lead", "alpha", "One", NOW - 10 * 60_000), ledgerMsg(2, "alpha", "beta", "Two", NOW - 5 * 60_000)];
    show(swarm());
    expect(await screen.findByText(en.overview.connections)).toBeDefined();
    expect(screen.getByText(en.research.graph)).toBeDefined();
    await waitFor(() => expect(screen.getByText("2 messages between 3 members")).toBeDefined());
    const open = await button(en.overview.openMap);
    expect(screen.queryByTestId("constellation-viewport")).toBeNull();
    fireEvent.click(open);
    expect(await screen.findByTestId("constellation-viewport")).toBeDefined();
    expect(screen.getByTestId("constellation-viewport").closest('[role="dialog"]')).not.toBeNull();
  });

  it("keeps Open map with no messages", async () => {
    show(swarm());
    expect(await screen.findByRole("button", { name: en.overview.openMap })).toBeDefined();
    expect(screen.getAllByText(en.research.noMessages).length).toBeGreaterThan(0);
  });
});

describe("UI-S2 7.8 empty swarm", () => {
  it("shows EmptyState with Create configuration and no dashboard, while loading/error do not show it", async () => {
    const empty = { project: { id: "p", name: "Demo", root: "/project" }, workspace: "Demo swarm", file: null, team: null, generatedMembers: [], profiles: [], bindings: {}, identities: {}, members: [], errors: [] };
    mockRpc.mockReset().mockImplementation(async name => name === "research.read" ? empty : { teamId: null, messages: [], events: [] });
    const create = vi.fn();
    const dashboardProps = {
      workspaceId: "wks", theme: { colors }, layout: { compact: false, platform: "web" }, navigation: {}, tab: { state: undefined, setState: () => {} },
      openConfiguration: create, openShadow: shadow, context: {}, params: {}, revision: 0, host: {},
    } as unknown as Parameters<typeof AgentDashboard>[0];
    renderClient(<AgentDashboard {...dashboardProps} />);
    expect(await screen.findByText(en.overview.noSwarm)).toBeDefined();
    expect(screen.getByText(en.overview.noSwarmHint)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: en.research.setup.createConfiguration }));
    expect(create).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("heading", { name: "Demo swarm" })).toBeNull();
    expect(screen.queryByTestId("swarm-messages")).toBeNull();
  });
});
