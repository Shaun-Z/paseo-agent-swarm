// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { SwarmProposals } from "../client/SwarmProposals";
import { type KitColors as TeamColors, KitProvider } from "../client/kit/theme";
import { en, ja, ko, zh } from "../shared/messages";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

function setupPaseo() {
  mockPaseo.mockReturnValue({
    agents: { subscribe: () => () => {} },
    providers: {
      snapshot: async () => ({
        entries: [
          {
            provider: "claude",
            enabled: true,
            status: "ready",
            label: "Claude",
            modes: [{ id: "default", label: "Default" }],
            models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }],
          },
        ],
      }),
      subscribe: () => () => {},
      listFeatures: async () => ({ features: [], error: null }),
    },
  });
}

describe("TASK-042 step 1 UI: removed member-proposal entry points & retained model-guide view", () => {
  it("renders model-guide proposals while dropping spawn, v2 MemberProposalReview and legacy member proposal cards", async () => {
    setupPaseo();
    const spawnId = "11111111-1111-4111-8111-111111111111";
    const guideId = "22222222-2222-4222-8222-222222222222";
    const memberV2Id = "33333333-3333-4333-8333-333333333333";
    const legacyId = "44444444-4444-4444-8444-444444444444";

    mockRpc.mockImplementation(async name => {
      if (name === "research.proposals") {
        return {
          proposals: [
            {
              kind: "spawn",
              proposalId: spawnId,
              id: spawnId,
              proposalHash: "a".repeat(64),
              status: "pending",
              issues: [],
              workspaceId: "wks",
              createdAt: "2026-12-06T03:00:00.000Z",
              parent: { memberId: "lead", agentId: "agent-lead", depth: 1 },
              request: {
                memberId: "spawned-1",
                role: { id: "programmer", name: "Programmer", promptBody: "Do work", grants: [] },
                launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" },
              },
              reasons: ["disabled"],
            },
            {
              kind: "model-guide",
              schemaVersion: 3,
              id: guideId,
              createdAt: "2026-12-06T02:00:00.000Z",
              fromMemberId: "lead",
              fromAgentId: "agent-lead",
              status: "pending",
              issues: [],
              proposal: {
                rationale: "Add sonnet route",
                changes: [
                  {
                    action: "upsert",
                    entry: {
                      modelId: "sonnet",
                      vendor: "Anthropic",
                      routes: [{ provider: "claude", model: "sonnet" }],
                      strengths: ["coding"],
                      weaknesses: [],
                      costTier: { value: 3, basis: "inferred" },
                      speedTier: { value: 4, basis: "inferred" },
                      sources: [],
                      verifiedAt: "2026-12-06",
                    },
                  },
                ],
              },
              changes: [],
            },
            {
              kind: "members",
              schemaVersion: 2,
              id: memberV2Id,
              createdAt: "2026-12-06T01:00:00.000Z",
              fromMemberId: "lead",
              fromAgentId: "agent-lead",
              status: "valid",
              issues: [],
              estimates: [],
              proposal: {
                title: "Historical v2 member proposal",
                rationale: "Must not render",
                compositions: [],
              },
            },
            {
              kind: "members",
              schemaVersion: 1,
              id: legacyId,
              createdAt: "2026-12-06T00:00:00.000Z",
              fromMemberId: "lead",
              fromAgentId: "agent-lead",
              status: "needs-resubmission",
              issues: [],
              proposal: {
                title: "Legacy v1 member proposal",
                rationale: "Must not render either",
                roles: [],
                members: [],
              },
            },
          ],
        };
      }
      return {};
    });

    renderClient(
      <KitProvider colors={colors} compact={false}><SwarmProposals preferences={{ workspaceId: "wks" }} /></KitProvider>,
    );

    expect(await screen.findByText(translate("modelGuide.title"))).toBeDefined();
    // Spawning needs no approval, so a stale spawn record never renders.
    expect(screen.queryByText(/spawned-1/)).toBeNull();
    expect(screen.getByRole("button", { name: translate("modelGuide.approve") })).toBeDefined();

    expect(screen.queryByText("Historical v2 member proposal")).toBeNull();
    expect(screen.queryByText("Legacy v1 member proposal")).toBeNull();
    expect(screen.queryByText(/needs resubmission|save selection|review approval/i)).toBeNull();
    for (const resource of [en, ko, ja, zh]) {
      expect("memberProposal" in resource).toBe(false);
      expect("reviewApproval" in resource.generatedMembers).toBe(false);
      expect("nextProposal" in resource.guidance).toBe(false);
      expect("copyPrompt" in resource.guidance).toBe(false);
    }
  });

  it("renders empty state cleanly when only no active proposals exist", async () => {
    setupPaseo();
    mockRpc.mockImplementation(async name => (name === "research.proposals" ? { proposals: [] } : {}));

    renderClient(
      <KitProvider colors={colors} compact={false}><SwarmProposals preferences={{ workspaceId: "wks" }} /></KitProvider>,
    );

    expect(await screen.findByText(translate("proposals.empty"))).toBeDefined();
  });

  it("does not render ProposalNextStep hint in ResearchTeamEditor even when Orchestrator has swarm.propose", async () => {
    setupPaseo();
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") {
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
            orchestratorMemberId: "lead",
            roles: [
              { id: "anchor", name: "Anchor", promptFiles: [], grants: [{ capability: "swarm.propose" }, { capability: "swarm.spawn" }] },
            ],
            members: [
              { id: "lead", roleId: "anchor", launchSnapshot: { provider: "claude", model: "sonnet" } },
            ],
          },
          generatedMembers: [],
          teamIdEditable: false,
          profiles: [],
          bindings: {},
          identities: {},
          members: [
            {
              id: "lead",
              agentId: "agent-lead",
              status: "idle",
              pending: false,
              error: null,
              sessionSettings: null,
              settingsChanged: false,
            },
          ],
          errors: [],
        };
      }
      if (name === "research.proposals") return { proposals: [] };
      return {};
    });

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    expect(await screen.findByRole("button", { name: translate("review.apply") })).toBeDefined();
    expect(screen.queryByText(/nextProposal|ask .* to propose/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /copy prompt/i })).toBeNull();
  });
});
