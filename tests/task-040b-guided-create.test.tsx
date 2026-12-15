// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, translate } from "./helpers/render-client";
import { renderEditor, rowText, stepName, typeValue, valueRow } from "./helpers/editor";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { createTeamEditorDraft, addEditorRole, updateEditorRole, addEditorMember, updateEditorMember } from "../client/team-editor-draft";
import type { TeamColors } from "../client/TeamControls";

const attrOf = (el: unknown, name: string) => (el as { getAttribute?(name: string): string | null }).getAttribute?.(name) ?? null;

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
            provider: "test",
            enabled: true,
            status: "ready",
            label: "Test provider",
            modes: [{ id: "plan", label: "Plan" }],
            models: [{ id: "m", label: "Model M", isSelectable: true }],
          },
        ],
      }),
      subscribe: () => () => {},
      listFeatures: async () => ({ features: [], error: null }),
    },
  });
}

function emptyReadState(workspace: string | null = "research") {
  return {
    project: { id: "prj", name: "Demo", root: "/project" },
    workspace,
    file: null,
    team: null,
    profiles: [],
    bindings: {},
    identities: {},
    members: [],
    errors: [],
  };
}

function existingReadState() {
  return {
    project: { id: "prj", name: "Demo", root: "/project" },
    workspace: "research",
    file: ".agents/swarms/research.yaml",
    team: {
      version: 2 as const,
      id: "research",
      goal: "Existing swarm",
      workspace: "research",
      commonPromptFiles: [],
      orchestratorMemberId: "lead",
      roles: [{ id: "anchor", name: "Anchor", promptFiles: [] }],
      members: [{ id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } }],
    },
    generatedMembers: [],
    teamIdEditable: false,
    profiles: [],
    bindings: {},
    identities: {},
    members: [
      { id: "lead", agentId: "agent-1", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
    ],
    errors: [],
  };
}

describe("TASK-040B guided create flow UI", () => {
  it("routes Create configuration into the 4-step guided flow while keeping existing swarms in the tabbed editor", async () => {
    setupPaseo();
    mockRpc.mockImplementation(async name => (name === "research.read" ? existingReadState() : {}));

    const { unmount } = renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    expect(await screen.findByRole("button", { name: translate("review.apply") })).toBeDefined();
    expect(screen.getByRole("tab", { name: translate("proposals.title") })).toBeDefined();
    expect(screen.queryByRole("button", stepName(1))).toBeNull();
    expect(screen.queryByRole("button", { name: translate("createFlow.next") })).toBeNull();
    unmount();

    mockRpc.mockImplementation(async name => (name === "research.read" ? emptyReadState(null) : {}));
    renderEditor(
      <ResearchTeamEditor
        target={{ projectId: "prj" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    expect(screen.getByRole("button", stepName(1))).toBeDefined();
    expect(screen.getByText(translate("createFlow.steps.team"))).toBeDefined();
    expect(screen.getByText(translate("createFlow.steps.roles"))).toBeDefined();
    expect(screen.getByText(translate("createFlow.steps.members"))).toBeDefined();
    expect(screen.getByText(translate("createFlow.steps.review"))).toBeDefined();
    expect(screen.getByRole("button", { name: translate("createFlow.next") })).toBeDefined();
    expect(screen.queryByRole("tab", { name: translate("proposals.title") })).toBeNull();
  });

  it("shows plain-language step blocking issues across Steps 1–4 and keeps Apply disabled on Review", async () => {
    setupPaseo();
    mockRpc.mockImplementation(async name => (name === "research.read" ? emptyReadState("research") : {}));

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));

    // Step 1 (Basics): invalid Team ID & invalid common prompt path produce plain-language issues; Apply disabled, Next allowed.
    fireEvent.change(screen.getByLabelText(translate("research.teamId")), { target: { value: "bad id!" } });
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Build guided flow" } });
    fireEvent.change(screen.getByLabelText(translate("research.commonPrompts")), { target: { value: "../outside.md" } });
    // Nobody is told about a step that they have not left. Apply is only in Review.
    expect(screen.queryByText(/createFlow|Enter a Swarm ID|Check prompt and record/)).toBeNull();
    expect(screen.queryByRole("button", { name: translate("review.apply") })).toBeNull();

    // Next is allowed even with blocking issues -> Step 2 (Roles), which says nothing yet either.
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.getByRole("button", stepName(2))).toBeDefined();
    expect(screen.queryByText(translate("createFlow.issues.roles"))).toBeNull();
    expect(screen.queryByRole("button", { name: translate("review.apply") })).toBeNull();

    // The Basics were left, so their issues stand there now.
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.back") }));
    expect(screen.getByText(`${translate("createFlow.issues.teamId")} ${translate("createFlow.issues.paths")}`)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.getByText(translate("createFlow.issues.roles"))).toBeDefined();

    // Add a Role with empty name and bad prompt path -> shows roleName + rolePaths issues on the Role.
    fireEvent.click(screen.getByRole("button", { name: translate("review.addRole") }));
    fireEvent.change(screen.getByLabelText(translate("research.rolePrompts")), { target: { value: "../bad-role.md" } });
    expect(screen.getByText(translate("createFlow.issues.roleName", { name: "role-1" }))).toBeDefined();
    expect(screen.getByText(translate("createFlow.issues.rolePaths", { name: "role-1" }))).toBeDefined();

    // Next -> Step 3 (Members): empty members + orchestrator issues after it was left once.
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.getByRole("button", stepName(3))).toBeDefined();
    expect(screen.queryByText(new RegExp(translate("createFlow.issues.members")))).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.back") }));
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.getByText(new RegExp(translate("createFlow.issues.members")))).toBeDefined();
    expect(screen.getByText(new RegExp(translate("createFlow.issues.orchestrator")))).toBeDefined();

    // Next -> Step 4 (Review & Apply): lists all unresolved blocking issues and keeps Apply disabled.
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.getByRole("button", stepName(4))).toBeDefined();
    expect(screen.getByText(translate("createFlow.issues.teamId"))).toBeDefined();
    expect(screen.getByText(translate("createFlow.issues.paths"))).toBeDefined();
    expect(screen.getByText(translate("createFlow.issues.roleName", { name: "role-1" }))).toBeDefined();
    expect(screen.getByText(translate("createFlow.issues.members"))).toBeDefined();
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).toBe("true");
  });

  it("retains draft state across Back/Next, disables Apply until Review, and renders non-blocking warnings without alert", async () => {
    setupPaseo();
    let seeded = createTeamEditorDraft({
      version: 2, id: "bad id!", workspace: "research", goal: "Build guided flow",
      commonPromptFiles: ["../outside.md"], roles: [], members: [], orchestratorMemberId: "",
    }, {}, false);
    seeded = addEditorRole(seeded);
    seeded = updateEditorRole(seeded, 0, { promptFiles: ["../bad-role.md"] });

    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return emptyReadState("research");
      if (name === "research.create-draft.read") return { state: { draft: seeded, step: "review", pendingDrafter: null } };
      return {};
    });

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    expect(await screen.findByRole("button", stepName(4))).toBeDefined();

    // Navigate Back to Basics -> draft values are still intact, fix Basics.
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.back") }));
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.back") }));
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.back") }));
    expect((screen.getByLabelText(translate("research.goal")) as unknown as { value: string }).value).toBe("Build guided flow");
    fireEvent.change(screen.getByLabelText(translate("research.teamId")), { target: { value: "guided-team" } });
    fireEvent.change(screen.getByLabelText(translate("research.commonPrompts")), { target: { value: "" } });

    // Next to Roles -> expand role card, fix role name and clear bad prompt path.
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    fireEvent.click(screen.getByText("role-1"));
    fireEvent.change(screen.getByLabelText(translate("role.name")), { target: { value: "Architect" } });
    fireEvent.change(screen.getByLabelText(translate("research.rolePrompts")), { target: { value: "" } });

    // Next to Members -> add member (sole Role Architect auto-assigned, first member Orchestrator), fill launch settings.
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    fireEvent.click(screen.getByRole("button", { name: translate("research.addMember") }));
    await typeValue("role.provider", "test");
    await typeValue("role.model", "m");

    // Even when valid on Step 3, Apply is not there until Review (Step 4).
    expect(screen.queryByRole("button", { name: translate("review.apply") })).toBeNull();

    // Step 4 (Review & Apply): non-blocking warnings shown without accessibilityRole="alert", Apply enabled!
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.getByText(translate("research.emptyRolePrompts", { role: "Architect" }))).toBeDefined();
    expect(screen.getByText(translate("createFlow.noCommonPrompts"))).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).not.toBe("true");
  });

  it("supports inline Role creation in Members and de-dupes colliding Role IDs", async () => {
    setupPaseo();
    const seeded = createTeamEditorDraft({
      version: 2, id: "blank-swarm", workspace: "research", goal: "Blank project goal",
      commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "",
    }, {}, false);
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return emptyReadState("research");
      if (name === "research.create-draft.read") return { state: { draft: seeded, step: "members", pendingDrafter: null } };
      return {};
    });

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    await screen.findByRole("button", stepName(3));

    // Add first member with 0 Roles -> unassigned Role issue; becomes default Orchestrator.
    fireEvent.click(screen.getByRole("button", { name: translate("research.addMember") }));
    expect(rowText("editor.role")).toBe(translate("editor.chooseRole"));
    expect(rowText("orchestrator")).toBe("member-1");

    // Create Role inline from member's picker -> immediately assigned.
    fireEvent.click(valueRow("editor.role"));
    fireEvent.click(await screen.findByRole("menuitem", { name: translate("editor.newRole") }));
    fireEvent.change(screen.getByLabelText(translate("createFlow.roleName")), { target: { value: "Code Reviewer" } });
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.assignRole") }));
    expect(rowText("editor.role")).toBe("Code Reviewer");
    await typeValue("role.provider", "test");
    await typeValue("role.model", "m");

    // Add second member -> sole Role auto-assigned; create second inline Role with colliding name -> de-duped ID.
    fireEvent.click(screen.getByRole("button", { name: translate("research.addMember") }));
    expect(rowText("editor.role")).toBe("Code Reviewer");
    fireEvent.click(valueRow("editor.role"));
    fireEvent.click(await screen.findByRole("menuitem", { name: translate("editor.newRole") }));
    fireEvent.change(screen.getByLabelText(translate("createFlow.roleName")), { target: { value: "Code Reviewer" } });
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.assignRole") }));
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.getByText("code-reviewer-2")).toBeDefined();
  });

  it("blocks Apply without silent replacement when the selected Orchestrator member is removed", async () => {
    setupPaseo();
    let seeded = createTeamEditorDraft({
      version: 2, id: "blank-swarm", workspace: "research", goal: "Blank project goal",
      commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "",
    }, {}, false);
    seeded = addEditorRole(seeded);
    seeded = updateEditorRole(seeded, 0, { id: "code-reviewer", name: "Code Reviewer", promptFiles: [] });
    seeded = addEditorMember(seeded, true);
    seeded = updateEditorMember(seeded, 1, {
      id: "member-1", roleId: "code-reviewer", roleRowKey: 0,
      launchSnapshot: { provider: "test", model: "m" },
    });
    seeded = addEditorMember(seeded, true);
    seeded = updateEditorMember(seeded, 2, {
      id: "member-2", roleId: "code-reviewer", roleRowKey: 0,
      launchSnapshot: { provider: "test", model: "m" },
    });

    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return emptyReadState("research");
      if (name === "research.create-draft.read") return { state: { draft: seeded, step: "members", pendingDrafter: null } };
      return {};
    });

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    await screen.findByRole("button", stepName(3));
    fireEvent.click(valueRow("orchestrator"));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "member-2" }));
    fireEvent.click(screen.getByRole("button", { name: /^member-2, / }));
    fireEvent.click(screen.getByRole("button", { name: translate("editor.more", { name: "member-2" }) }));
    fireEvent.click(await screen.findByRole("menuitem", { name: translate("editor.remove") }));
    fireEvent.click(screen.getByRole("button", { name: translate("editor.remove") }));
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.back") }));
    expect(screen.getByText(translate("createFlow.issues.orchestrator"))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.getByText(translate("createFlow.issues.orchestrator"))).toBeDefined();
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).toBe("true");
  });

  it("recovers Orchestrator selection and submits full blank-project Apply payload", async () => {
    setupPaseo();
    const onApplied = vi.fn();
    let seeded = createTeamEditorDraft({
      version: 2, id: "blank-swarm", workspace: "research", goal: "Blank project goal",
      commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "",
    }, {}, false);
    seeded = addEditorRole(seeded);
    seeded = updateEditorRole(seeded, 0, { id: "code-reviewer", name: "Code Reviewer", promptFiles: [] });
    seeded = addEditorRole(seeded);
    seeded = updateEditorRole(seeded, 1, { id: "code-reviewer-2", name: "Code Reviewer", promptFiles: [] });
    seeded = addEditorMember(seeded, true);
    seeded = updateEditorMember(seeded, 2, {
      id: "member-1", roleId: "code-reviewer", roleRowKey: 0,
      launchSnapshot: { provider: "test", model: "m" },
    });
    seeded = { ...seeded, orchestratorMemberId: "", orchestratorRowKey: null };

    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return emptyReadState("research");
      if (name === "research.create-draft.read") return { state: { draft: seeded, step: "members", pendingDrafter: null } };
      if (name === "research.apply") {
        return {
          workspaceId: "wks",
          orchestratorAgentId: "agent-1",
          file: "/project/.agents/swarms/research.yaml",
          emptyPromptRoles: ["Code Reviewer", "Code Reviewer"],
        };
      }
      return input;
    });

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
        onApplied={onApplied}
      />,
    );

    await screen.findByRole("button", stepName(3));
    fireEvent.click(valueRow("orchestrator"));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "member-1" }));
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));

    const applyButton = screen.getByRole("button", { name: translate("review.apply") });
    expect(attrOf(applyButton, "aria-disabled")).not.toBe("true");
    fireEvent.click(applyButton);

    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    const applyCall = mockRpc.mock.calls.find(([name]) => name === "research.apply");
    expect(applyCall?.[1]).toMatchObject({
      workspaceId: "wks",
      team: {
        id: "blank-swarm",
        goal: "Blank project goal",
        commonPromptFiles: [],
        orchestratorMemberId: "member-1",
        roles: [
          { id: "code-reviewer", name: "Code Reviewer", promptFiles: [] },
          { id: "code-reviewer-2", name: "Code Reviewer", promptFiles: [] },
        ],
        members: [
          { id: "member-1", roleId: "code-reviewer", launchSnapshot: { provider: "test", model: "m" } },
        ],
      },
    });
  });
});
