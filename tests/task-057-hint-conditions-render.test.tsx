// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockRpc, renderClient } from "./helpers/render-client";
import { SpawnControls } from "../client/SpawnControls";
import type { TeamColors } from "../client/TeamControls";
import type { ResearchTeam } from "../shared/research-team";
import { SpawnPolicySchema } from "../shared/spawn-policy";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const autoOn = SpawnPolicySchema.parse({ autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: [] });
const autoOff = SpawnPolicySchema.parse({ autoApprove: false, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: [] });
const anchor = { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"], grants: [{ capability: "swarm.spawn" }] } as ResearchTeam["roles"][number];
const reviewer = { id: "reviewer", name: "Reviewer", promptFiles: ["prompts/reviewer.md"], grants: [{ capability: "swarm.spawn" }] } as ResearchTeam["roles"][number];
const tester = { id: "tester", name: "Tester", promptFiles: ["prompts/tester.md"] } as ResearchTeam["roles"][number];
const preferences = (dismissedHints: string[] = []) => ({ workspaceId: "wks", teamId: "research", dismissedHints: dismissedHints as never });

const render = (roles: ResearchTeam["roles"], saved = autoOn, dismissedHints: string[] = []) =>
  renderClient(<SpawnControls preferences={preferences(dismissedHints)} saved={saved} hasMembers={false} roles={roles} colors={colors} />);

describe("TASK-057 condition-aware hint rendering", () => {
  it("shows auto-without-spawn with no dismiss control while its condition holds", () => {
    render([tester], autoOn, ["spawn-grant", "spawn-roles", "manual-spawn"]);
    expect(screen.getByText("Automatic approval is on, but no configured Role can spawn members.")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Dismiss hint" })).toBeNull();
  });

  it("hides auto-without-spawn when a spawning Role exists or automatic approval is off", () => {
    const first = render([anchor], autoOn, ["spawn-grant", "spawn-roles", "manual-spawn"]);
    expect(screen.queryByText("Automatic approval is on, but no configured Role can spawn members.")).toBeNull();
    first.unmount();

    render([tester], autoOff, ["spawn-grant", "spawn-roles", "manual-spawn"]);
    expect(screen.queryByText("Automatic approval is on, but no configured Role can spawn members.")).toBeNull();
  });

  it("sends the sorted spawning Role IDs when spawn-roles is dismissed, then hides it", async () => {
    mockRpc.mockResolvedValue({ hintId: "spawn-roles" });
    const view = render([reviewer, anchor, tester], autoOn, ["spawn-grant"]);
    expect(screen.getByText("Configured Roles with swarm.spawn: Reviewer (reviewer), Anchor (anchor)")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss hint" }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.hint.dismiss", {
      workspaceId: "wks", teamId: "research", hintId: "spawn-roles", roleIds: ["anchor", "reviewer"],
    }));

    view.rerender(<SpawnControls preferences={preferences(["spawn-grant", "spawn-roles"])} saved={autoOn}
      hasMembers={false} roles={[reviewer, anchor, tester]} colors={colors} />);
    expect(screen.queryByText(/Configured Roles with swarm\.spawn/)).toBeNull();
  });

  it("keeps manual-spawn dismissible without a condition", async () => {
    mockRpc.mockResolvedValue({ hintId: "manual-spawn" });
    render([anchor], autoOff, ["spawn-grant", "spawn-roles"]);
    expect(screen.getByText("Automatic approval is off, so spawn requests go to Proposals for review.")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss hint" }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.hint.dismiss", {
      workspaceId: "wks", teamId: "research", hintId: "manual-spawn",
    }));
  });
});
