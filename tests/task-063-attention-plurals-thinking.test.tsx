// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient } from "./helpers/render-client";
import { openMap } from "./helpers/dashboard";
import { SwarmDashboard as ResearchGraph } from "../client/dashboard/SwarmDashboard";
import type { KitColors as TeamColors } from "../client/kit/theme";
import type { SessionSettings } from "../shared/member-settings";
import { memberSessionStatus, memberStatusLabel, memberStatusTone } from "../shared/member-status";
import { en, ja, ko, zh } from "../shared/messages";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

type MemberSpec = {
  id: string;
  name: string;
  roleId: string;
  launchSnapshot: { provider: string; model: string; thinkingOptionId?: string };
};

type MemberStateInput = {
  id: string;
  agentId: string | null;
  status: string;
  pending?: boolean;
  error?: string | null;
  sessionSettings?: SessionSettings | null;
};

function makeState(specs: MemberSpec[], states: MemberStateInput[]) {
  return {
    project: { id: "prj", name: "Demo", root: "/project" },
    workspace: "research",
    file: ".agents/swarms/research.yaml",
    team: {
      version: 2 as const,
      id: "research",
      goal: "",
      workspace: "research",
      commonPromptFiles: [],
      orchestratorMemberId: specs[0]!.id,
      roles: [
        { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"] },
        { id: "tester", name: "Tester", promptFiles: ["prompts/tester.md"] },
      ],
      members: specs,
    },
    generatedMembers: [],
    teamIdEditable: false,
    profiles: [],
    bindings: {},
    identities: Object.fromEntries(states.flatMap(m => (m.agentId ? [[m.agentId, m.id]] : []))),
    members: states.map(m => ({
      id: m.id,
      agentId: m.agentId,
      status: m.status,
      pending: m.pending ?? false,
      sessionSettings: m.sessionSettings ?? null,
      settingsChanged: false,
      error: m.error ?? null,
    })),
    errors: [],
  };
}

function setupHost() {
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
            agentId: id, epoch: "e1", startCursor: null, endCursor: null, hasOlder: false, hasNewer: false, entries: [],
          })),
          subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
        },
      }),
    },
  });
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
    borderTopColor: style.borderTopColor,
    borderTopWidth: Number.parseFloat(style.borderTopWidth || "0"),
    opacity: Number.parseFloat(style.opacity || "1"),
  };
};
const textOf = (el: unknown) => (el as { textContent: string | null }).textContent ?? "";

describe("TASK-063 attention split by reason", () => {
  it("normalizes Paseo requiresAttention + attentionReason and running precedence", () => {
    expect(memberSessionStatus(undefined)).toBe("missing");
    expect(memberSessionStatus({ status: "idle", requiresAttention: true, attentionReason: "error" })).toBe("error");
    expect(memberSessionStatus({ status: "error", requiresAttention: false })).toBe("error");
    expect(memberSessionStatus({ status: "idle", requiresAttention: true, attentionReason: "permission" })).toBe("question");
    expect(memberSessionStatus({ status: "idle", requiresAttention: true, attentionReason: "finished" })).toBe("unread");
    expect(memberSessionStatus({ status: "idle", requiresAttention: true, attentionReason: null })).toBe("attention");
    expect(memberSessionStatus({ status: "idle", requiresAttention: true, attentionReason: "something-new" })).toBe("attention");

    // Running wins over finished/error/null attention, except permission wins over running
    expect(memberSessionStatus({ status: "running", requiresAttention: true, attentionReason: "permission" })).toBe("question");
    expect(memberSessionStatus({ status: "running", requiresAttention: true, attentionReason: "finished" })).toBe("running");
    expect(memberSessionStatus({ status: "running", requiresAttention: true, attentionReason: "error" })).toBe("running");
    expect(memberSessionStatus({ status: "running", requiresAttention: true, attentionReason: null })).toBe("running");

    // requiresAttention: false ignores stale attentionReason
    expect(memberSessionStatus({ status: "idle", requiresAttention: false, attentionReason: "permission" })).toBe("idle");

    expect(memberStatusTone("error")).toBe("statusDanger");
    expect(memberStatusTone("question")).toBe("statusWarning");
    expect(memberStatusTone("attention")).toBe("statusWarning");
    expect(memberStatusTone("unread")).toBe("foregroundMuted");
    expect(memberStatusLabel("question")).toBe("research.status.question");
    expect(memberStatusLabel("unread")).toBe("research.status.unread");
  });

  it("renders info-card labels, header counts (excluding unread), and constellation rings for normalized statuses", async () => {
    setupHost();
    const specs: MemberSpec[] = [
      { id: "m-err", name: "ErrMember", roleId: "anchor", launchSnapshot: { provider: "claude", model: "sonnet" } },
      { id: "m-perm", name: "PermMember", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
      { id: "m-fin", name: "FinMember", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
      { id: "m-unk", name: "UnkMember", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
      { id: "m-run", name: "RunMember", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
    ];
    const data = makeState(specs, [
      { id: "m-err", agentId: "a1", status: "error" },
      { id: "m-perm", agentId: "a2", status: "question" },
      { id: "m-fin", agentId: "a3", status: "unread" },
      { id: "m-unk", agentId: "a4", status: "attention" },
      { id: "m-run", agentId: "a5", status: "running" },
    ]);

    renderClient(<StatefulGraph data={data} />);
    await openMap();

    // The header counts error, question, and attention (= 3), NOT unread!
    expect(await screen.findByText("3 need you")).toBeDefined();
    expect(screen.getByText(/1 of 5 members are working/)).toBeDefined();

    // Constellation ring colors:
    // error -> statusDanger (rgb(204, 0, 0))
    expect(styleOf(screen.getByTestId("constellation-node-m-err")).borderTopColor).toBe("rgb(204, 0, 0)");
    // permission (question) -> statusWarning (rgb(204, 170, 0))
    expect(styleOf(screen.getByTestId("constellation-node-m-perm")).borderTopColor).toBe("rgb(204, 170, 0)");
    // unknown/null (attention) -> statusWarning (rgb(204, 170, 0))
    expect(styleOf(screen.getByTestId("constellation-node-m-unk")).borderTopColor).toBe("rgb(204, 170, 0)");
    // finished (unread) -> thin low-emphasis accent ring (rgb(51, 102, 255), borderWidth 1)
    const finStyle = styleOf(screen.getByTestId("constellation-node-m-fin"));
    expect(finStyle.borderTopColor).toBe("rgb(51, 102, 255)");
    expect(finStyle.borderTopWidth).toBe(1);

    // Info card labels per normalized status
    fireEvent.click(screen.getByTestId("constellation-node-m-err"));
    expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("Error");

    fireEvent.click(screen.getByTestId("constellation-node-m-perm"));
    expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("Waiting for you");

    fireEvent.click(screen.getByTestId("constellation-node-m-fin"));
    expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("New reply");

    fireEvent.click(screen.getByTestId("constellation-node-m-unk"));
    expect(textOf(screen.getByTestId("constellation-info-card"))).toContain("Needs attention");
  });
});

describe("TASK-063 English plurals", () => {
  it("renders singular forms for counts of 1 and plural forms for counts of 2 in English", async () => {
    setupHost();
    const oneSpec: MemberSpec[] = [
      { id: "lead", name: "Anchor", roleId: "anchor", launchSnapshot: { provider: "claude", model: "sonnet" } },
    ];
    const oneView = renderClient(<StatefulGraph data={makeState(oneSpec, [
      { id: "lead", agentId: "a1", status: "question", pending: true },
    ])} />);

    expect(await screen.findByText(/0 of 1 member is working/)).toBeDefined();
    expect(screen.getByText("1 needs you")).toBeDefined();
    expect(screen.getAllByText("Changes wait for Apply")).toHaveLength(1);
    oneView.unmount();

    const oneWorkView = renderClient(<StatefulGraph data={makeState(oneSpec, [
      { id: "lead", agentId: "a1", status: "running" },
    ])} />);
    expect(await screen.findByText(/1 of 1 member is working/)).toBeDefined();
    oneWorkView.unmount();

    const twoSpecs: MemberSpec[] = [
      { id: "lead", name: "Anchor", roleId: "anchor", launchSnapshot: { provider: "claude", model: "sonnet" } },
      { id: "tester", name: "Tester", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
    ];
    const twoAttnView = renderClient(<StatefulGraph data={makeState(twoSpecs, [
      { id: "lead", agentId: "a1", status: "question", pending: true },
      { id: "tester", agentId: "a2", status: "error", pending: true },
    ])} />);

    expect(await screen.findByText(/0 of 2 members are working/)).toBeDefined();
    expect(screen.getByText("2 need you")).toBeDefined();
    expect(screen.getAllByText("Changes wait for Apply")).toHaveLength(2);
    twoAttnView.unmount();

    renderClient(<StatefulGraph data={makeState(twoSpecs, [
      { id: "lead", agentId: "a1", status: "running" },
      { id: "tester", agentId: "a2", status: "running" },
    ])} />);
    expect(await screen.findByText(/2 of 2 members are working/)).toBeDefined();
  });

  it("keeps plural keys in sync across en, ko, ja, and zh", () => {
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(Object.keys(resource.research.ui), locale).toEqual(Object.keys(en.research.ui));
    }
  });
});

describe("TASK-063 session-vs-saved thinking & model display", () => {
  it("shows effective thinking and quiet saved diff when explicitly overridden, ignores default/auto resolution, and never writes back", async () => {
    setupHost();
    const specs: MemberSpec[] = [
      { id: "m-diff", name: "DiffMember", roleId: "anchor", launchSnapshot: { provider: "claude", model: "sonnet", thinkingOptionId: "medium" } },
      { id: "m-unset-diff", name: "UnsetDiff", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
      { id: "m-auto-resolved", name: "AutoResolved", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet", thinkingOptionId: "auto" } },
      { id: "m-null-resolved", name: "NullResolved", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet" } },
      { id: "m-same", name: "SameMember", roleId: "tester", launchSnapshot: { provider: "claude", model: "sonnet", thinkingOptionId: "medium" } },
    ];
    const data = makeState(specs, [
      {
        id: "m-diff", agentId: "a1", status: "idle",
        sessionSettings: { provider: "claude", model: "opus", modeId: null, thinkingOptionId: "high", effectiveThinkingOptionId: "high" },
      },
      {
        id: "m-unset-diff", agentId: "a2", status: "idle",
        sessionSettings: { provider: "claude", model: "sonnet", modeId: null, thinkingOptionId: "high", effectiveThinkingOptionId: "high" },
      },
      {
        id: "m-auto-resolved", agentId: "a3", status: "idle",
        sessionSettings: { provider: "claude", model: "sonnet", modeId: null, thinkingOptionId: "auto", effectiveThinkingOptionId: "high" },
      },
      {
        id: "m-null-resolved", agentId: "a4", status: "idle",
        sessionSettings: { provider: "claude", model: "sonnet", modeId: null, thinkingOptionId: null, effectiveThinkingOptionId: "high" },
      },
      {
        id: "m-same", agentId: "a5", status: "idle",
        sessionSettings: { provider: "claude", model: "sonnet", modeId: null, thinkingOptionId: "medium", effectiveThinkingOptionId: "medium" },
      },
    ]);

    renderClient(<StatefulGraph data={data} />);
    await openMap();

    fireEvent.click(await screen.findByTestId("constellation-node-m-diff"));
    const diffCard = textOf(screen.getByTestId("constellation-info-card"));
    expect(diffCard).toContain("opus");
    expect(diffCard).toContain("sonnet");
    expect(diffCard).toContain("high (saved: medium)");

    fireEvent.click(screen.getByTestId("constellation-node-m-unset-diff"));
    const unsetDiffCard = textOf(screen.getByTestId("constellation-info-card"));
    expect(unsetDiffCard).toContain("high (saved: Provider default)");

    fireEvent.click(screen.getByTestId("constellation-node-m-auto-resolved"));
    const autoCard = textOf(screen.getByTestId("constellation-info-card"));
    expect(autoCard).toContain("high");
    expect(autoCard).not.toContain("saved:");

    fireEvent.click(screen.getByTestId("constellation-node-m-null-resolved"));
    const nullCard = textOf(screen.getByTestId("constellation-info-card"));
    expect(nullCard).toContain("high");
    expect(nullCard).not.toContain("saved:");

    fireEvent.click(screen.getByTestId("constellation-node-m-same"));
    const sameCard = textOf(screen.getByTestId("constellation-info-card"));
    expect(sameCard).toContain("medium");
    expect(sameCard).not.toContain("saved:");

    expect(mockRpc).not.toHaveBeenCalledWith("research.apply", expect.anything());
    expect(specs[0]!.launchSnapshot).toEqual({ provider: "claude", model: "sonnet", thinkingOptionId: "medium" });
  });
});
