// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { renderClient } from "./helpers/render-client";
import { SpawnProposal } from "../client/SpawnControls";
import type { TeamColors } from "../client/TeamControls";

it("renders a pending spawn proposal and expands and collapses its prompt", () => {
  const prompt = "Review the result.";
  const proposalId = "8a144970-4faf-4756-9ba2-063c6a18fa47";
  renderClient(<SpawnProposal workspaceId="workspace" colors={{} as TeamColors} record={{
    kind: "spawn", id: proposalId, proposalId, workspaceId: "workspace",
    proposalHash: "0".repeat(64), createdAt: "2026-12-05T00:00:00.000Z",
    status: "pending", issues: [], reasons: ["disabled"], parent: { memberId: "lead", agentId: "agent", depth: 1 },
    request: { memberId: "reviewer", launchSnapshot: { provider: "claude", model: "sonnet" },
      role: { id: "review", name: "Reviewer", promptBody: prompt, grants: [] } },
  }} />);

  expect(screen.getByText("Spawn request for reviewer")).toBeDefined();
  expect(screen.queryByText(prompt)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show prompt" }));
  expect(screen.getByText(prompt)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Hide prompt" }));
  expect(screen.queryByText(prompt)).toBeNull();
});
