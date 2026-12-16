// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { Pressable, Text } from "react-native";
import { describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient } from "./helpers/render-client";
import { SwarmDashboard as ResearchGraph } from "../client/dashboard/SwarmDashboard";
import type { KitColors as TeamColors } from "../client/kit/theme";
import { teamHistorySources, useTeamHistory, type TeamHistorySource } from "../client/useTeamHistory";
import { en, ja, ko, zh } from "../shared/messages";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const team = {
  version: 2 as const, id: "research", goal: "", workspace: "research", commonPromptFiles: [],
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

type Mode = "ok" | "archived-enoent" | "live-error";

function page(agentId: string) {
  return {
    agentId, epoch: "epoch", startCursor: null, endCursor: null, hasOlder: false, hasNewer: false,
    entries: agentId === "agent-anchor" ? [{ seqStart: 1, seqEnd: 1, timestamp: "2026-12-05T00:00:00Z", item: { type: "user_message", text: "hello" } }] : [],
  };
}

type Subscription = (event: { agentId: string; event: { type: string; error?: string } }) => void;

function host(behaviors: Record<string, Mode>, calls: Record<string, number>) {
  const subscriptions = new Map<string, Subscription>();
  return {
    subscriptions,
    paseo: {
      providers: { snapshot: async () => ({ entries: [] }) },
      agents: {
        subscribe: () => () => {},
        ref: (id: string) => ({
          timeline: {
            refetch: vi.fn(async () => {
              calls[id] = (calls[id] ?? 0) + 1;
              const mode = behaviors[id] ?? "ok";
              if (mode === "archived-enoent") throw new Error(`ENOENT: no such file or directory, open '/home/synthetic/.pi/agent/sessions/${id}.jsonl'`);
              if (mode === "live-error") throw new Error("network down");
              return page(id);
            }),
            subscribe: (handler: Subscription) => {
              subscriptions.set(id, handler);
              return Object.assign(() => {}, { ready: Promise.resolve() });
            },
          },
        }),
      },
    },
  };
}

type LiveMember = { id: string; agentId: string; staleSessionIds?: string[] };

function state({ archived = [], live = [] }: { archived?: string[]; live?: LiveMember[] } = {}) {
  const identities: Record<string, string> = { "agent-anchor": "lead" };
  for (const agentId of archived) identities[agentId] = "tester";
  for (const { id, agentId } of live) identities[agentId] = id;
  const memberState = (id: string, agentId: string | null, staleSessionIds?: string[]) => ({
    id, agentId, ...(staleSessionIds ? { staleSessionIds } : {}),
    status: agentId ? "idle" : id === "lead" ? "idle" : "missing",
    pending: false, sessionSettings: null, settingsChanged: false, error: null,
  });
  const lead = live.find(entry => entry.id === "lead");
  const tester = live.find(entry => entry.id === "tester");
  const reviewer = live.find(entry => entry.id === "reviewer");
  return {
    project: { id: "prj", name: "Demo", root: "/project" },
    workspace: "research", file: ".agents/swarms/research.yaml", team,
    generatedMembers: [], teamIdEditable: false, profiles: [], bindings: {}, identities,
    members: [
      memberState("lead", lead?.agentId ?? "agent-anchor", lead?.staleSessionIds),
      memberState("tester", tester?.agentId ?? null, tester?.staleSessionIds),
      memberState("reviewer", reviewer?.agentId ?? null, reviewer?.staleSessionIds),
    ],
    errors: [],
  };
}

function renderGraph(data: ReturnType<typeof state>) {
  mockRpc.mockImplementation(async name => {
    if (name === "research.feed") return { teamId: "research", messages: [], events: [] };
    throw new Error(`Unexpected RPC ${name}`);
  });
  return renderClient(<ResearchGraph workspaceId="wks" data={data as never} theme={{ colors }}
    layout={{ compact: false, platform: "web" }} tab={"overview" as never} />);
}

function HistoryProbe({ sources }: { sources: TeamHistorySource[] }) {
  const history = useTeamHistory(sources);
  return <>
    <Text>{`unavailable:${history.unavailable.map(({ memberId }) => memberId).sort().join(",")}`}</Text>
    <Text>{`live:${history.liveErrors.map(({ memberId, error }) => `${memberId}:${error}`).sort().join(",")}`}</Text>
    <Text>{`pages:${history.pages.map(({ recipient }) => recipient).sort().join(",")}`}</Text>
    <Pressable accessibilityRole="button" onPress={history.retry}><Text>retry</Text></Pressable>
  </>;
}

const unavailable = (count: number, names = "Tester") =>
  screen.findByText(content => content.includes(`History unavailable for ${count} archived session`) && content.includes(names));

describe("TASK-056 history source attribution", () => {
  it("orders sources by agent ID, carries memberId, marks stale duplicates live, and lets the roster win", () => {
    const sources = teamHistorySources({
      "a-archived": "tester",
      "b-live": "wrong-member",
      "e-archived": "tester",
    }, [
      { id: "tester", agentId: "b-live", staleSessionIds: ["c-stale", "d-stale"] },
      { id: "reviewer", agentId: "f-live" },
    ]);
    expect(sources).toEqual([
      { agentId: "a-archived", memberId: "tester", live: false },
      { agentId: "b-live", memberId: "tester", live: true },
      { agentId: "c-stale", memberId: "tester", live: true },
      { agentId: "d-stale", memberId: "tester", live: true },
      { agentId: "e-archived", memberId: "tester", live: false },
      { agentId: "f-live", memberId: "reviewer", live: true },
    ]);
  });
});

describe("TASK-056 archived transcript failures", () => {
  it("shows one muted aggregate for archived ENOENT failures and no red per-session errors", async () => {
    const calls: Record<string, number> = {};
    const archived = ["agent-tester-old-1", "agent-tester-old-2"];
    const h = host({ "agent-tester-old-1": "archived-enoent", "agent-tester-old-2": "archived-enoent" }, calls);
    mockPaseo.mockReturnValue(h.paseo);
    renderGraph(state({ archived }));

    expect(await unavailable(2)).toBeDefined();
    expect(screen.queryByText(/ENOENT/)).toBeNull();
    expect(screen.queryByText(/Anchor:/)).toBeNull();
    expect(screen.queryByText("Retry messages")).toBeNull();
    expect(screen.queryByText(/^Tester: Error:/)).toBeNull();
  });

  it("attributes two archived Tester sessions to Tester and a distinct live failure to Reviewer, never Anchor", async () => {
    const calls: Record<string, number> = {};
    const archived = ["agent-tester-old-1", "agent-tester-old-2"];
    const h = host({ "agent-tester-old-1": "archived-enoent", "agent-tester-old-2": "archived-enoent", "agent-reviewer-live": "live-error" }, calls);
    mockPaseo.mockReturnValue(h.paseo);
    renderGraph(state({ archived, live: [{ id: "reviewer", agentId: "agent-reviewer-live" }] }));

    expect(await unavailable(2, "Tester")).toBeDefined();
    expect(await screen.findByText(/^Reviewer: Error: network down$/)).toBeDefined();
    expect(screen.queryByText(/Anchor:/)).toBeNull();
    expect(screen.queryByText(/ENOENT/)).toBeNull();
    expect(screen.getByText("Retry messages")).toBeDefined();
  });

  it("keeps live failures red with one Retry and never retries settled archives", async () => {
    const calls: Record<string, number> = {};
    const h = host({ "agent-tester-old": "archived-enoent", "agent-tester-live": "live-error" }, calls);
    mockPaseo.mockReturnValue(h.paseo);
    const view = renderGraph(state({ archived: ["agent-tester-old"], live: [{ id: "tester", agentId: "agent-tester-live" }] }));

    await unavailable(1);
    expect(await screen.findByText(/^Tester: Error: network down$/)).toBeDefined();
    expect(screen.queryByText(/ENOENT/)).toBeNull();
    const data = state({ archived: ["agent-tester-old"], live: [{ id: "tester", agentId: "agent-tester-live" }] });

    view.rerender(<ResearchGraph workspaceId="wks" data={data as never} theme={{ colors }}
      layout={{ compact: false, platform: "web" }} tab={"overview" as never} />);
    await waitFor(() => expect(calls["agent-tester-old"]).toBe(1));

    fireEvent.click(screen.getByText("Retry messages"));
    await waitFor(() => expect(calls["agent-tester-live"]).toBeGreaterThan(1));
    expect(calls["agent-tester-old"]).toBe(1);
  });

  it("treats an unarchived stale duplicate session as live rather than archived", async () => {
    const calls: Record<string, number> = {};
    const h = host({ "agent-tester-old": "archived-enoent", "agent-tester-stale": "live-error" }, calls);
    mockPaseo.mockReturnValue(h.paseo);
    renderGraph(state({ archived: ["agent-tester-old"], live: [{ id: "tester", agentId: "agent-tester-live", staleSessionIds: ["agent-tester-stale"] }] }));

    await unavailable(1);
    expect(await screen.findByText(/^Tester: Error: network down$/)).toBeDefined();
    expect(screen.getByText("Retry messages")).toBeDefined();
  });

  it("ignores subscription events for another agent and surfaces errors for the subscribed agent", async () => {
    const calls: Record<string, number> = {};
    const h = host({ "agent-tester-live": "ok" }, calls);
    mockPaseo.mockReturnValue(h.paseo);
    renderGraph(state({ live: [{ id: "tester", agentId: "agent-tester-live" }] }));
    await screen.findByText("No recorded member messages.");

    const handler = h.subscriptions.get("agent-tester-live")!;
    act(() => handler({ agentId: "agent-other", event: { type: "error", error: "wrong-agent error" } }));
    expect(screen.queryByText(/wrong-agent error/)).toBeNull();

    act(() => handler({ agentId: "agent-tester-live", event: { type: "error", error: "subscription failed" } }));
    expect(await screen.findByText(/^Tester: subscription failed$/)).toBeDefined();
    expect(screen.getByText("Retry messages")).toBeDefined();
  });

  it("settles a successful archived fetch and does not refetch it on rerender", async () => {
    const calls: Record<string, number> = {};
    const archived = "agent-tester-ok";
    const h = host({ [archived]: "ok" }, calls);
    mockPaseo.mockReturnValue(h.paseo);
    const view = renderGraph(state({ archived: [archived] }));
    await waitFor(() => expect(calls[archived]).toBe(1));
    expect(screen.queryByText(/History unavailable/)).toBeNull();

    view.rerender(<ResearchGraph workspaceId="wks" data={state({ archived: [archived] }) as never} theme={{ colors }}
      layout={{ compact: false, platform: "web" }} tab={"overview" as never} />);
    await waitFor(() => expect(calls[archived]).toBe(1));
    expect(screen.queryByText(/History unavailable/)).toBeNull();
  });

  it("handles source reorder and source changes without refetching settled archives", async () => {
    const calls: Record<string, number> = {};
    const h = host({ "a-archived": "archived-enoent" }, calls);
    mockPaseo.mockReturnValue(h.paseo);
    const first: TeamHistorySource[] = [
      { agentId: "a-archived", memberId: "tester", live: false },
      { agentId: "agent-anchor", memberId: "lead", live: true },
    ];
    const view = renderClient(<HistoryProbe sources={first} />);
    await waitFor(() => expect(calls["a-archived"]).toBe(1));
    expect(screen.getByText("unavailable:tester")).toBeDefined();

    view.rerender(<HistoryProbe sources={[...first].reverse()} />);
    await waitFor(() => expect(calls["a-archived"]).toBe(1));
    expect(screen.getByText("unavailable:tester")).toBeDefined();

    h.paseo.agents.ref = (id: string) => ({
      timeline: {
        refetch: async () => {
          calls[id] = (calls[id] ?? 0) + 1;
          if (id === "b-archived") throw new Error("ENOENT: missing");
          return page(id);
        },
        subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
      },
    } as never);
    view.rerender(<HistoryProbe sources={[{ agentId: "b-archived", memberId: "reviewer", live: false }, ...first]} />);
    await waitFor(() => expect(calls["b-archived"]).toBe(1));
    expect(screen.getByText("unavailable:reviewer,tester")).toBeDefined();
    expect(calls["a-archived"]).toBe(1);

    view.rerender(<HistoryProbe sources={[{ agentId: "b-archived", memberId: "reviewer", live: false }, first[1]!]} />);
    await waitFor(() => expect(screen.getByText("unavailable:reviewer")).toBeDefined());
    expect(calls["a-archived"]).toBe(1);
  });

  it("turns a live source into an archived source and settles the archived fetch", async () => {
    const calls: Record<string, number> = {};
    const behaviors: Record<string, Mode> = { "agent-tester-live": "live-error" };
    const h = host(behaviors, calls);
    mockPaseo.mockReturnValue(h.paseo);
    const live = state({ live: [{ id: "tester", agentId: "agent-tester-live" }] });
    const view = renderClient(<HistoryProbe sources={teamHistorySources(live.identities, live.members)} />);
    await waitFor(() => expect(screen.getByText("live:tester:Error: network down")).toBeDefined());

    behaviors["agent-tester-live"] = "archived-enoent";
    const archived = state({ archived: ["agent-tester-live"] });
    view.rerender(<HistoryProbe sources={teamHistorySources(archived.identities, archived.members)} />);
    await waitFor(() => expect(calls["agent-tester-live"]).toBe(2));
    expect(screen.getByText("unavailable:tester")).toBeDefined();
    expect(screen.getByText("live:")).toBeDefined();
  });

  it("fetches an archived source again on remount", async () => {
    const calls: Record<string, number> = {};
    const h = host({ "agent-tester-old": "archived-enoent" }, calls);
    mockPaseo.mockReturnValue(h.paseo);
    const sources: TeamHistorySource[] = [{ agentId: "agent-tester-old", memberId: "tester", live: false }];
    const first = renderClient(<HistoryProbe sources={sources} />);
    await waitFor(() => expect(calls["agent-tester-old"]).toBe(1));
    first.unmount();

    renderClient(<HistoryProbe sources={sources} />);
    await waitFor(() => expect(calls["agent-tester-old"]).toBe(2));
  });

  it("shows the same archived aggregate and live error in the Team feed", async () => {
    const calls: Record<string, number> = {};
    const h = host({ "agent-tester-old": "archived-enoent", "agent-tester-live": "live-error" }, calls);
    mockPaseo.mockReturnValue(h.paseo);
    renderGraph(state({ archived: ["agent-tester-old"], live: [{ id: "tester", agentId: "agent-tester-live" }] }));
    await unavailable(1);
    fireEvent.click(screen.getByText("Swarm feed"));

    expect(await screen.findByText(content => content.includes("History unavailable for 1 archived session") && content.includes("Tester"))).toBeDefined();
    expect(await screen.findByText(/^Tester: Error: network down$/)).toBeDefined();
    expect(screen.queryByText(/ENOENT/)).toBeNull();
    expect(screen.getByText("Retry messages")).toBeDefined();
  });

  it("defines the aggregate message in all four languages with both placeholders", () => {
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      for (const key of ["unavailable_one", "unavailable_other"] as const) {
        const value = resource.research.history[key];
        expect(typeof value, `${locale}.${key}`).toBe("string");
        expect(value, `${locale}.${key}`).toContain("{{count}}");
        expect(value, `${locale}.${key}`).toContain("{{members}}");
        expect(value.trim().length, `${locale}.${key}`).toBeGreaterThan(0);
      }
    }
    expect(en.research.history.unavailable_other).toBe("History unavailable for {{count}} archived sessions ({{members}}).");
  });

  it("does not read the real daemon or Pi home for this path", () => {
    for (const file of ["client/useTeamHistory.ts", "client/TeamHistoryStatus.tsx"]) {
      const source = readFileSync(resolve(__dirname, `../${file}`), "utf8");
      expect(source).not.toMatch(/~\/\.pi|~\/\.paseo|node:fs|node:os/);
    }
  });
});
