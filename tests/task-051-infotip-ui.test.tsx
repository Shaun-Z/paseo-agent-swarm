// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
// Register plugin/client mocks before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { InfoTip } from "../client/InfoTip";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { RolePermissions } from "../client/RolePermissions";
import type { TeamColors } from "../client/TeamControls";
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
        entries: [{
          provider: "test", enabled: true, status: "ready", label: "Test provider",
          modes: [{ id: "auto", label: "Auto" }], models: [{ id: "m", label: "Model M", isSelectable: true }],
        }],
      }),
      subscribe: () => () => {},
      listFeatures: async () => ({ features: [], error: null }),
    },
  });
}

describe("TASK-051 InfoTip help and inline warning visibility", () => {
  it("toggles on tap, shows on hover and focus, uses translated label/hint, and enforces RN/theme-color invariants", () => {
    const src = readFileSync(resolve(__dirname, "../client/InfoTip.tsx"), "utf8");
    expect(src).toContain('accessibilityRole="button"');
    expect(src).toContain('t("info.more", { label })');
    expect(src).toContain("accessibilityHint={text}");
    expect(src).toContain("onHoverIn");
    expect(src).toContain("onFocus");
    expect(src).toContain("accessibilityState={{ expanded: visible }}");
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(src).not.toMatch(/from\s+["']react-dom["']|<div\b|<button\b/);

    const tipText = "Detailed guidance shown on demand.";
    renderClient(<InfoTip label="Scope help" text={tipText} colors={colors} />);
    const btn = screen.getByRole("button", { name: translate("info.more", { label: "Scope help" }) });
    expect(screen.queryByText(tipText)).toBeNull();

    // Hover shows tooltip and hover-out hides it.
    fireEvent.mouseEnter(btn);
    expect(screen.getByText(tipText)).toBeDefined();
    fireEvent.mouseLeave(btn);
    expect(screen.queryByText(tipText)).toBeNull();

    // Focus shows tooltip and blur hides it.
    fireEvent.focus(btn);
    expect(screen.getByText(tipText)).toBeDefined();
    fireEvent.blur(btn);
    expect(screen.queryByText(tipText)).toBeNull();

    // Tap toggles open and closed.
    fireEvent.click(btn);
    expect(screen.getByText(tipText)).toBeDefined();
    fireEvent.click(btn);
    expect(screen.queryByText(tipText)).toBeNull();
  });

  it("moves RolePermissions descriptive copy to InfoTip while keeping unknown recipients and noWorkspaceGrants inline", () => {
    renderClient(
      <RolePermissions
        grants={[{ capability: "team.message", scope: ["ghost"] }, { capability: "swarm.spawn" }]}
        isOrchestratorRole={true}
        sharedRoleMembers={[]}
        memberIds={["lead"]}
        colors={colors}
        onChange={() => {}}
      />,
    );

    expect(screen.queryByText(translate("permissions.customHelp"))).toBeNull();
    expect(screen.queryByText(translate("permissions.workspaceHelp"))).toBeNull();
    expect(screen.queryByText(translate("permissions.capabilities.swarmSpawn.help"))).toBeNull();

    // Inline warnings stay immediately visible without opening InfoTips.
    expect(screen.getByText(translate("permissions.noWorkspaceGrants"))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.scopeFor", { capability: translate("permissions.capabilities.teamMessage.label") }) }));
    expect(screen.getByText(translate("permissions.unknownRecipient"))).toBeDefined();
    expect(screen.queryByText(translate("permissions.emptyScope"))).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: translate("info.more", { label: translate("permissions.allMembers") }) }));
    expect(screen.getByText(translate("permissions.emptyScope"))).toBeDefined();
  });

  it("keeps auto-approve, shared-Role, reload notices, and Apply errors inline while hints use InfoTip", async () => {
    setupPaseo();
    const state = {
      project: { id: "prj", name: "Demo", root: "/project" },
      workspace: "Alpha",
      file: ".agents/swarms/alpha.yaml",
      team: {
        version: 2 as const,
        id: "perm-swarm",
        goal: "Test InfoTip visibility",
        workspace: "Alpha",
        commonPromptFiles: [],
        orchestratorMemberId: "lead",
        spawnPolicy: { autoApprove: true, maxGeneratedMembers: 4, maxDepth: 2, allowedProviders: ["claude" as const] },
        roles: [{ id: "orchestrator", name: "Orchestrator", promptFiles: [] }],
        members: [
          { id: "lead", roleId: "orchestrator", launchSnapshot: { provider: "test", model: "m" } },
          { id: "dev-1", roleId: "orchestrator", launchSnapshot: { provider: "test", model: "m" } },
        ],
      },
      profiles: [],
      bindings: {},
      identities: {},
      members: [{ id: "lead", agentId: "agent-lead", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false }],
      errors: [],
      dismissedHints: [],
    };
    let failApply = true;
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return state;
      if (name === "research.apply") {
        if (failApply) throw new Error("Apply write refused");
        return { workspaceId: "wks", file: ".agents/swarms/alpha.yaml" };
      }
      return {};
    });

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    // Inline actionable notices and warnings remain visible without opening InfoTips.
    expect(await screen.findByText(translate("guidance.autoWithoutSpawn"))).toBeDefined();
    expect(screen.getByText(translate("permissions.sharedRoleSpawnWarning", { members: "dev-1" }))).toBeDefined();
    expect(screen.getByText(translate("permissions.sharedRoleWarning", { members: "dev-1" }))).toBeDefined();

    // Descriptive help stays inside InfoTips until opened.
    expect(screen.queryByText(translate("research.ui.fileHint"))).toBeNull();
    expect(screen.queryByText(translate("guidance.spawnGrant"))).toBeNull();

    // Grant spawn in draft, see Apply failure inline, then succeed and see inline reload notice.
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.allowOrchestratorSpawn") }));
    fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
    expect(await screen.findByText(/Apply write refused/)).toBeDefined();

    failApply = false;
    fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
    expect(await screen.findByText(translate("permissions.reloadSwarmTools", { members: "lead" }))).toBeDefined();
  });

  it("keeps translation keys balanced across all four locales", () => {
    for (const [code, res] of Object.entries({ ko, ja, zh })) {
      expect(Object.keys(res).sort(), code).toEqual(Object.keys(en).sort());
      expect(Object.keys(res.info).sort(), code).toEqual(Object.keys(en.info).sort());
      expect(res.info.more).toContain("{{label}}");
    }
  });
});
