// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient } from "./helpers/render-client";
import { chooseMapRange, openMap } from "./helpers/dashboard";
import { SwarmDashboard as ResearchGraph } from "../client/dashboard/SwarmDashboard";
import type { KitColors as TeamColors } from "../client/kit/theme";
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
    { id: "lead", name: "Anchor", roleId: "anchor", launchSnapshot: { provider: "claude", model: "opus" } },
    { id: "tester", name: "Tester", roleId: "tester", launchSnapshot: { provider: "pi", model: "saved-pi-model" } },
    { id: "reviewer", name: "Reviewer", roleId: "reviewer", launchSnapshot: { provider: "codex", model: "gpt-5" } },
  ],
};

type MemberOverride = {
  id: string;
  agentId: string | null;
  status?: string;
  error?: string | null;
  sessionSettings?: { provider?: string; model?: string } | null;
  spawnParentMemberId?: string;
};

function makeState(overrides: {
  identities?: Record<string, string>;
  generatedMembers?: typeof team.members;
  members?: MemberOverride[];
} = {}) {
  const defaultMembers: MemberOverride[] = [
    { id: "lead", agentId: "agent-lead-cur", status: "running", error: null, sessionSettings: { provider: "claude", model: "opus-live" } },
    { id: "tester", agentId: "agent-tester-cur", status: "idle", error: null, sessionSettings: null },
    { id: "reviewer", agentId: null, status: "attention", error: null, sessionSettings: null },
  ];
  const rawMembers = overrides.members ?? defaultMembers;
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
    },
    members: rawMembers.map(m => ({
      id: m.id,
      agentId: m.agentId,
      status: m.status ?? "idle",
      pending: false,
      sessionSettings: m.sessionSettings ?? null,
      settingsChanged: false,
      error: m.error ?? null,
      ...(m.spawnParentMemberId ? { spawnParentMemberId: m.spawnParentMemberId } : {}),
    })),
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
    body: `Body ${seq}`,
    timestamp,
    ...overrides,
  };
}

function mockHost(pagesByAgent: Record<string, readonly unknown[]> = {}) {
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
              entries: pagesByAgent[id] ?? [],
            })),
            subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
          },
        }),
      },
    },
  };
}

function setupFeed(messages: StructuredFeedMessage[], events: Array<{
  eventId: string;
  kind: "generated-member-spawned" | "generated-member-terminated" | "generated-member-restored";
  memberId: string;
  agentId: string;
  byMemberId?: string;
  at: string;
}> = []) {
  mockRpc.mockImplementation(async name => {
    if (name === "research.feed") return { teamId: "research", messages, events };
    throw new Error(`Unexpected RPC: ${name}`);
  });
}

function StatefulGraph({
  data,
  navigation,
}: {
  data: ReturnType<typeof makeState>;
  navigation?: { openAgent(input: { agentId: string }): void };
}) {
  const [state, setState] = useState<unknown>();
  return (
    <ResearchGraph
      workspaceId="wks"
      data={data as never}
      theme={{ colors }}
      layout={{ compact: false, platform: "web" }}
      navigation={navigation as never}
      tab={{ state, setState } as never}
    />
  );
}

const styleOf = (el: unknown) => {
  const style = (el as { style: Record<string, string> }).style;
  return {
    opacity: Number.parseFloat(style.opacity || "1"),
    width: Number.parseFloat(style.width || "0"),
    transform: style.transform,
    borderTopColor: style.borderTopColor,
  };
};
const textOf = (el: unknown) => (el as { textContent: string | null }).textContent ?? "";

afterEach(() => {
  vi.useRealTimers();
});

describe("TASK-060 interactive constellation Overview", () => {
  it("renders Orchestrator larger than equal-degree peer, renders status ring colors, and keeps positions stable across unchanged polls", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = mockHost({});
    mockPaseo.mockReturnValue(h.paseo);
    setupFeed([]);

    const view = renderClient(<StatefulGraph data={makeState()} />);
    await openMap();

    const leadNode = await screen.findByTestId("constellation-node-lead");
    const testerNode = screen.getByTestId("constellation-node-tester");
    const reviewerNode = screen.getByTestId("constellation-node-reviewer");

    // Equal degree (0), Orchestrator is larger
    expect(styleOf(leadNode).width).toBeGreaterThan(styleOf(testerNode).width);
    // Attention status ring uses statusWarning
    expect(styleOf(reviewerNode).borderTopColor).toBe("rgb(204, 170, 0)");

    const leadTransformBefore = styleOf(leadNode).transform;
    const testerTransformBefore = styleOf(testerNode).transform;

    // Poll refresh with unchanged data does not re-layout
    view.rerender(<StatefulGraph data={makeState()} />);
    expect(styleOf(screen.getByTestId("constellation-node-lead")).transform).toBe(leadTransformBefore);
    expect(styleOf(screen.getByTestId("constellation-node-tester")).transform).toBe(testerTransformBefore);
  });

  it("derives spawn links strictly from current approval state (never feed history events), omits terminated/promoted members, and fades communication edges with age", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = mockHost({});
    mockPaseo.mockReturnValue(h.paseo);
    setupFeed(
      [
        // Fresh edge: lead <-> tester (via archived session IDs)
        ledgerMsg(1, NOW - 10 * 60_000, {
          fromMemberId: "lead",
          fromAgentId: "agent-lead-archived",
          toMemberId: "tester",
          toAgentId: "agent-tester-archived",
        }),
        // Older edge in 24h range: tester -> reviewer
        ledgerMsg(2, NOW - 20 * HOUR, {
          fromMemberId: "tester",
          fromAgentId: "agent-tester-cur",
          toMemberId: "reviewer",
          toAgentId: "agent-reviewer-cur",
        }),
        // Terminated non-member message should be dropped from graph edges
        ledgerMsg(3, NOW - 5 * 60_000, {
          fromMemberId: "lead",
          fromAgentId: "agent-lead-cur",
          toMemberId: "gen-terminated",
          toAgentId: "agent-terminated",
        }),
      ],
      [
        // Historical spawn event for terminated member must NOT create a spawn link or node
        {
          eventId: "ev-term",
          kind: "generated-member-spawned",
          memberId: "gen-terminated",
          agentId: "agent-terminated",
          byMemberId: "lead",
          at: new Date(NOW - 30 * 60_000).toISOString(),
        },
        // Historical spawn event for promoted spec member reviewer must NOT create a spawn link
        {
          eventId: "ev-prom",
          kind: "generated-member-spawned",
          memberId: "reviewer",
          agentId: "agent-reviewer-cur",
          byMemberId: "lead",
          at: new Date(NOW - 30 * 60_000).toISOString(),
        },
      ],
    );

    renderClient(<StatefulGraph data={makeState({
      generatedMembers: [
        // Active generated member with 0 messages -> must still show spawn link
        { id: "gen-child", name: "Helper", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
      ],
      identities: {
        "agent-lead-cur": "lead",
        "agent-tester-cur": "tester",
        "agent-reviewer-cur": "reviewer",
        "agent-lead-archived": "lead",
        "agent-tester-archived": "tester",
        "agent-gen-child": "gen-child",
      },
      members: [
        { id: "lead", agentId: "agent-lead-cur", status: "idle" },
        { id: "tester", agentId: "agent-tester-cur", status: "idle" },
        { id: "reviewer", agentId: "agent-reviewer-cur", status: "idle" },
        { id: "gen-child", agentId: "agent-gen-child", status: "idle", spawnParentMemberId: "tester" },
      ],
    })} />);
    await openMap();

    const freshEdge = await screen.findByTestId("constellation-communication-lead-tester");
    const olderEdge = screen.getByTestId("constellation-communication-reviewer-tester");
    expect(styleOf(freshEdge).opacity).toBeGreaterThan(styleOf(olderEdge).opacity);

    // Spawn link exists for active generated member with 0 messages
    expect(screen.getByTestId("constellation-spawn-tester-gen-child")).toBeDefined();
    // No spawn link or node for terminated or promoted members from feed events
    expect(screen.queryByTestId("constellation-node-gen-terminated")).toBeNull();
    expect(screen.queryByTestId("constellation-spawn-lead-gen-terminated")).toBeNull();
    expect(screen.queryByTestId("constellation-spawn-lead-reviewer")).toBeNull();
    expect(screen.queryByTestId("constellation-communication-gen-terminated-lead")).toBeNull();

    // Switching to 1h hides the 20h-old communication edge while keeping the spawn link
    chooseMapRange("1h");
    expect(screen.queryByTestId("constellation-communication-reviewer-tester")).toBeNull();
    expect(screen.getByTestId("constellation-spawn-tester-gen-child")).toBeDefined();
  });

  it("highlights neighbours and dims non-neighbours on node tap, clears on background tap, and handles Fit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const h = mockHost({});
    mockPaseo.mockReturnValue(h.paseo);
    setupFeed([
      ledgerMsg(1, NOW - 10 * 60_000, { fromMemberId: "lead", toMemberId: "tester" }),
    ]);

    renderClient(<StatefulGraph data={makeState({
      generatedMembers: [
        { id: "gen-child", name: "Helper", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
      ],
      members: [
        { id: "lead", agentId: "agent-lead-cur", status: "idle" },
        { id: "tester", agentId: "agent-tester-cur", status: "idle" },
        { id: "reviewer", agentId: "agent-reviewer-cur", status: "idle" },
        { id: "gen-child", agentId: "agent-gen-child", status: "idle", spawnParentMemberId: "tester" },
      ],
    })} />);
    await openMap();

    // Viewport and Fit button render and handle clicks without throwing
    expect(await screen.findByTestId("constellation-viewport")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Fit" }));

    // Tap tester -> lead (comm neighbour) & gen-child (spawn neighbour) stay opacity 1; reviewer dimmed
    fireEvent.click(screen.getByTestId("constellation-node-tester"));
    expect(screen.getByTestId("constellation-info-card")).toBeDefined();
    expect(styleOf(screen.getByTestId("constellation-node-tester")).opacity).toBe(1);
    expect(styleOf(screen.getByTestId("constellation-node-lead")).opacity).toBe(1);
    expect(styleOf(screen.getByTestId("constellation-node-gen-child")).opacity).toBe(1);
    expect(styleOf(screen.getByTestId("constellation-node-reviewer")).opacity).toBeLessThan(0.5);

    // Tap background -> clears selection and restores opacity
    fireEvent.click(screen.getByTestId("constellation-background"));
    expect(screen.queryByTestId("constellation-info-card")).toBeNull();
    expect(styleOf(screen.getByTestId("constellation-node-reviewer")).opacity).toBe(1);
  });

  it("populates info card status, model, latest request, Open chat, and View messages (any direction + range chip)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const openAgent = vi.fn();
    const h = mockHost({
      "agent-lead-cur": [
        { seqStart: 1, seqEnd: 1, timestamp: new Date(NOW - 60_000).toISOString(), item: { type: "user_message", text: "Investigate constellation layout" } },
      ],
    });
    mockPaseo.mockReturnValue(h.paseo);
    setupFeed([
      ledgerMsg(1, NOW - 1 * HOUR, { fromMemberId: "lead", toMemberId: "tester", summary: "Sent to tester" }),
      ledgerMsg(2, NOW - 2 * HOUR, { fromMemberId: "reviewer", toMemberId: "lead", summary: "Reply to lead" }),
      ledgerMsg(3, NOW - 3 * DAY, { fromMemberId: "lead", toMemberId: "tester", summary: "Old lead msg" }),
      ledgerMsg(4, NOW - 30 * 60_000, { fromMemberId: "tester", toMemberId: "reviewer", summary: "Unrelated tester-reviewer" }),
    ]);

    renderClient(<StatefulGraph navigation={{ openAgent }} data={makeState()} />);
    await openMap();

    // Lead node info card shows live model, working status, and latest request
    fireEvent.click(await screen.findByTestId("constellation-node-lead"));
    const leadCard = textOf(screen.getByTestId("constellation-info-card"));
    expect(leadCard).toContain("Anchor");
    expect(leadCard).toContain("Working");
    expect(leadCard).toContain("claude / opus-live");
    expect(leadCard).toContain("Investigate constellation layout");

    fireEvent.click(screen.getByRole("button", { name: "Open chat" }));
    expect(openAgent).toHaveBeenCalledWith({ agentId: "agent-lead-cur" });
    await openMap();

    // Reviewer has agentId: null -> Open chat disabled and saved launchSnapshot model shown
    fireEvent.click(screen.getByTestId("constellation-node-reviewer"));
    const reviewerCard = textOf(screen.getByTestId("constellation-info-card"));
    expect(reviewerCard).toContain("codex / gpt-5");
    expect(reviewerCard).toContain("No request recorded.");
    fireEvent.click(screen.getByRole("button", { name: "Open chat" }));
    expect(openAgent).toHaveBeenCalledTimes(1);

    // Select Lead -> View messages opens Feed filtered to Lead (both sent & received) in 24h range
    fireEvent.click(screen.getByTestId("constellation-node-lead"));
    fireEvent.click(screen.getByRole("button", { name: "View messages" }));
    expect(await screen.findByRole("tab", { name: "All 2" })).toBeDefined();
    expect(screen.getByText("Sent to tester")).toBeDefined();
    expect(screen.getByText("Reply to lead")).toBeDefined();
    expect(screen.queryByText("Old lead msg")).toBeNull();
    expect(screen.queryByText("Unrelated tester-reviewer")).toBeNull();

    // Clearing the 24h chip keeps Lead filter and reveals Old lead msg while preserving unrelated exclusion
    fireEvent.click(screen.getByRole("button", { name: "Clear 24h range" }));
    expect(await screen.findByRole("tab", { name: "All 3" })).toBeDefined();
    expect(screen.getByText("Old lead msg")).toBeDefined();
    expect(screen.queryByText("Unrelated tester-reviewer")).toBeNull();
  });

  it("defines all TASK-060 constellation strings and placeholders in en, ko, ja, and zh", () => {
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      const c = resource.research.constellation;
      for (const key of ["fit", "clearSelection", "selectMember", "communication", "spawn", "latestRequest", "noRequest", "openChat", "viewMessages"] as const) {
        expect(typeof c[key], `${locale}.${key}`).toBe("string");
        expect(c[key].trim().length, `${locale}.${key}`).toBeGreaterThan(0);
      }
      expect(c.selectMember, locale).toContain("{{member}}");
    }
  });
});
