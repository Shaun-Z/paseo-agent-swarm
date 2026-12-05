// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
// The helper registers the plugin/client mocks; import it before product components.
import { mockRpc, renderClient } from "./helpers/render-client";
import { SpawnProposal } from "../client/SpawnControls";
import type { TeamColors } from "../client/TeamControls";
import type { SpawnProposalViewSchema } from "../shared/swarm-spawn";

type SpawnRecord = z.infer<typeof SpawnProposalViewSchema>;
const colors = {} as TeamColors;
const workspaceId = "wks";
const proposalId = "8a144970-4faf-4756-9ba2-063c6a18fa47";
const prompt = "Review the result.";

function record(overrides: Partial<SpawnRecord> = {}): SpawnRecord {
  return {
    kind: "spawn", id: proposalId, proposalId, workspaceId,
    proposalHash: "0".repeat(64), createdAt: "2026-12-05T00:00:00.000Z",
    status: "pending", issues: [], reasons: ["disabled"],
    parent: { memberId: "lead", agentId: "agent", depth: 1 },
    request: { memberId: "reviewer", launchSnapshot: { provider: "claude", model: "sonnet" },
      role: { id: "review", name: "Reviewer", promptBody: prompt, grants: [] } },
    ...overrides,
  };
}

describe("TASK-055 SpawnProposal pending-card rendering", () => {
  it("collapses a pending prompt, toggles it, and approves without an acknowledgement for Claude", async () => {
    mockRpc.mockResolvedValue({ status: "spawned", memberId: "reviewer", agentId: "agent-new" });
    renderClient(<SpawnProposal record={record()} workspaceId={workspaceId} colors={colors} />);

    expect(screen.getByText("Spawn request for reviewer")).toBeDefined();
    expect(screen.queryByText(prompt)).toBeNull();
    const toggle = screen.getByRole("button", { name: "Show prompt" });
    fireEvent.click(toggle);
    expect(screen.getByText(prompt)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Hide prompt" }));
    expect(screen.queryByText(prompt)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Approve and create members" }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.spawn-proposal.approve", expect.objectContaining({
      workspaceId, proposalId, proposalHash: "0".repeat(64),
    })));
    expect(mockRpc.mock.calls.find(([name]) => name === "research.spawn-proposal.approve")?.[1]).not.toHaveProperty("acknowledgements");
  });

  it("requires an explicit acknowledgement before a pending Codex member can be approved", async () => {
    mockRpc.mockResolvedValue({ status: "spawned", memberId: "reviewer", agentId: "agent-new" });
    renderClient(<SpawnProposal record={record({ request: {
      memberId: "reviewer", launchSnapshot: { provider: "codex", model: "gpt-5" },
      role: { id: "review", name: "Reviewer", promptBody: prompt, grants: [] },
    } })} workspaceId={workspaceId} colors={colors} />);

    const approve = screen.getByRole("button", { name: "Approve and create members" });
    fireEvent.click(approve);
    expect(mockRpc).not.toHaveBeenCalledWith("research.spawn-proposal.approve", expect.anything());

    fireEvent.click(screen.getByLabelText("I acknowledge this member’s native limits."));
    fireEvent.click(approve);
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.spawn-proposal.approve", expect.objectContaining({
      workspaceId, proposalId, acknowledgements: { reviewer: true },
    })));
  });

  it("shows the prompt immediately and hides the pending controls for non-pending statuses", () => {
    const statuses = [
      { status: "approved" as const, text: "Approved and created" },
      { status: "superseded" as const, text: "The member was already spawned." },
      { status: "unavailable" as const, text: "This request cannot be reviewed now." },
    ];
    for (const { status, text } of statuses) {
      const { unmount } = renderClient(<SpawnProposal record={record({ status })} workspaceId={workspaceId} colors={colors} />);
      expect(screen.getByText(text)).toBeDefined();
      expect(screen.getByText(prompt)).toBeDefined();
      expect(screen.queryByRole("button", { name: "Show prompt" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Approve and create members" })).toBeNull();
      unmount();
    }
  });
});
