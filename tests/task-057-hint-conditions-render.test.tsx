// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { SpawnControls } from "../client/SpawnControls";
import type { ResearchTeam } from "../shared/research-team";
import { SpawnPolicySchema } from "../shared/spawn-policy";

const autoOn = SpawnPolicySchema.parse({ autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: [] });
const autoOff = SpawnPolicySchema.parse({ autoApprove: false, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: [] });
const anchor = { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"], grants: [{ capability: "swarm.spawn" }] } as ResearchTeam["roles"][number];
const reviewer = { id: "reviewer", name: "Reviewer", promptFiles: ["prompts/reviewer.md"], grants: [{ capability: "swarm.spawn" }] } as ResearchTeam["roles"][number];
const tester = { id: "tester", name: "Tester", promptFiles: ["prompts/tester.md"] } as ResearchTeam["roles"][number];
const preferences = (dismissedHints: string[] = []) => ({ workspaceId: "wks", teamId: "research", dismissedHints: dismissedHints as never });

const render = (roles: ResearchTeam["roles"], saved = autoOn, dismissedHints: string[] = []) =>
  renderEditor(<SpawnControls preferences={preferences(dismissedHints)} saved={saved} hasMembers={false} roles={roles} />);

describe("TASK-057 condition-aware hint rendering", () => {
  it("shows auto-without-spawn inline with no dismiss control while its condition holds", () => {
    render([tester], autoOn, ["spawn-grant", "spawn-roles", "manual-spawn"]);
    expect(screen.getByText(translate("guidance.autoWithoutSpawn"))).toBeDefined();
    expect(screen.queryByRole("button", { name: translate("guidance.dismiss") })).toBeNull();
  });

  it("hides auto-without-spawn when a spawning Role exists or automatic approval is off", () => {
    const first = render([anchor], autoOn, ["spawn-grant", "spawn-roles", "manual-spawn"]);
    expect(screen.queryByText(translate("guidance.autoWithoutSpawn"))).toBeNull();
    first.unmount();

    render([tester], autoOff, ["spawn-grant", "spawn-roles", "manual-spawn"]);
    expect(screen.queryByText(translate("guidance.autoWithoutSpawn"))).toBeNull();
  });

  it("merges spawn-grant and spawn-roles into one Spawn policy InfoTip without a dismiss control", async () => {
    const view = render([reviewer, anchor, tester], autoOn, []);
    expect(screen.queryByRole("button", { name: translate("guidance.dismiss") })).toBeNull();
    expect(screen.queryByRole("button", {
      name: translate("info.more", { label: translate("permissions.capabilities.swarmSpawn.label") }),
    })).toBeNull();

    const policyTips = screen.getAllByRole("button", { name: translate("info.more", { label: translate("spawn.policy") }) });
    expect(policyTips).toHaveLength(1);
    expect(screen.queryByText(/Configured Roles with swarm\.spawn/)).toBeNull();

    fireEvent.click(policyTips[0]!);
    const merged = await screen.findByText(/Configured Roles with swarm\.spawn: Reviewer \(reviewer\), Anchor \(anchor\)/) as unknown as { textContent?: string | null };
    expect(merged.textContent).toContain(translate("guidance.spawnGrant"));

    // Legacy stored dismissal hides both when both are listed.
    view.rerender(<SpawnControls preferences={preferences(["spawn-grant", "spawn-roles"])} saved={autoOn}
      hasMembers={false} roles={[reviewer, anchor, tester]} />);
    expect(screen.queryByRole("button", { name: translate("info.more", { label: translate("spawn.policy") }) })).toBeNull();
  });

  it("renders manual-spawn as a passive InfoTip without dismiss X and honors legacy dismissal", async () => {
    const view = render([anchor], autoOff, ["spawn-grant", "spawn-roles"]);
    expect(screen.queryByRole("button", { name: translate("guidance.dismiss") })).toBeNull();
    expect(screen.queryByText(translate("guidance.manualSpawn"))).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: translate("info.more", { label: translate("spawn.auto") }) }));
    expect(await screen.findByText(translate("guidance.manualSpawn"))).toBeDefined();

    view.rerender(<SpawnControls preferences={preferences(["spawn-grant", "spawn-roles", "manual-spawn"])} saved={autoOff}
      hasMembers={false} roles={[anchor]} />);
    expect(screen.queryByRole("button", { name: translate("info.more", { label: translate("spawn.auto") }) })).toBeNull();
  });
});
