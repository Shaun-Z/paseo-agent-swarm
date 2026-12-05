// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { Text } from "react-native";
import { describe, expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockRpc, renderClient } from "./helpers/render-client";
import { DismissibleHint } from "../client/DismissibleHint";
import { ProposalNextStep } from "../client/ProposalNextStep";
import type { TeamColors } from "../client/TeamControls";
import type { HintId } from "../shared/research-rpc";

const colors = {} as TeamColors;
const preferences = { workspaceId: "wks", teamId: "research", dismissedHints: [] as HintId[] };
const examplePrompt = "I need to implement and test this feature: [describe it]. Propose the Roles and members for the work, with at least two compositions.";

describe("TASK-054 persistent hint rendering", () => {
  it("renders a hint, dismisses it through the host-local RPC, and hides a dismissed hint", async () => {
    mockRpc.mockResolvedValue({ hintId: "spawn-grant" });
    const { unmount } = renderClient(
      <DismissibleHint preferences={preferences} hintId="spawn-grant" colors={colors}>
        <Text>Hint body</Text>
      </DismissibleHint>,
    );
    expect(screen.getByText("Hint body")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss hint" }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.hint.dismiss", {
      workspaceId: "wks", teamId: "research", hintId: "spawn-grant",
    }));
    unmount();

    renderClient(
      <DismissibleHint preferences={{ ...preferences, dismissedHints: ["spawn-grant"] as HintId[] }} hintId="spawn-grant" colors={colors}>
        <Text>Hint body</Text>
      </DismissibleHint>,
    );
    expect(screen.queryByText("Hint body")).toBeNull();
  });

  it("shows a localized error when the dismissal fails", async () => {
    mockRpc.mockRejectedValue(new Error("offline"));
    renderClient(
      <DismissibleHint preferences={preferences} hintId="spawn-roles" colors={colors}>
        <Text>Hint body</Text>
      </DismissibleHint>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss hint" }));
    expect(await screen.findByText("Could not dismiss the hint. Try again.")).toBeDefined();
  });

  it("renders the proposal next-step hint from preferences and dismisses proposal-next-step", async () => {
    mockRpc.mockImplementation(async name => {
      if (name === "research.proposals") return { proposals: [] };
      if (name === "research.hint.dismiss") return { hintId: "proposal-next-step" };
      throw new Error(`Unexpected RPC ${name}`);
    });
    const { unmount } = renderClient(
      <ProposalNextStep preferences={preferences} colors={colors} />,
    );
    expect(await screen.findByLabelText(examplePrompt)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss hint" }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.hint.dismiss", {
      workspaceId: "wks", teamId: "research", hintId: "proposal-next-step",
    }));
    unmount();

    renderClient(
      <ProposalNextStep preferences={{ ...preferences, dismissedHints: ["proposal-next-step"] as HintId[] }} colors={colors} />,
    );
    expect(screen.queryByLabelText(examplePrompt)).toBeNull();
  });
});
