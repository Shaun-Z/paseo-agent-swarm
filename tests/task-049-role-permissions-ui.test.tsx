// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
// Register plugin/client mocks before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { renderEditor, stepName } from "./helpers/editor";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { RolePermissions } from "../client/RolePermissions";
import type { TeamColors } from "../client/TeamControls";
import { createTeamEditorDraft } from "../client/team-editor-draft";
import { defaultRoleGrants } from "../client/role-permissions";
import type { SwarmGrant } from "../shared/swarm-grants";

const attrOf = (el: unknown, name: string) => (el as { getAttribute?(name: string): string | null }).getAttribute?.(name) ?? null;
const isCheckedBox = (box: HTMLElement) => within(box).queryByText("✓") !== null;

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

function readStateWithRoles(opts: {
  autoApprove?: boolean;
  grants?: SwarmGrant[];
  sharedWorker?: boolean;
  liveMembers?: Array<{ id: string; agentId: string | null }>;
} = {}) {
  const members = [
    { id: "lead", roleId: "orchestrator", launchSnapshot: { provider: "test", model: "m" } },
    ...(opts.sharedWorker ? [{ id: "dev-1", roleId: "orchestrator", launchSnapshot: { provider: "test", model: "m" } }] : []),
  ];
  return {
    project: { id: "prj", name: "Demo", root: "/project" },
    workspace: "Alpha",
    file: ".agents/swarms/alpha.yaml",
    team: {
      version: 2 as const,
      id: "perm-swarm",
      goal: "Test Role permissions",
      workspace: "Alpha",
      commonPromptFiles: [],
      orchestratorMemberId: "lead",
      ...(opts.autoApprove !== undefined ? { spawnPolicy: { autoApprove: opts.autoApprove, maxGeneratedMembers: 4, maxDepth: 2, allowedProviders: ["claude" as const] } } : {}),
      roles: [
        { id: "orchestrator", name: "Orchestrator", promptFiles: [], ...(opts.grants !== undefined ? { grants: opts.grants } : {}) },
        { id: "reviewer", name: "Reviewer", promptFiles: [] },
      ],
      members,
    },
    profiles: [],
    bindings: {},
    identities: {},
    members: (opts.liveMembers ?? []).map(m => ({
      id: m.id, agentId: m.agentId, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false,
    })),
    errors: [],
    dismissedHints: [],
  };
}

function StatefulPermissions({
  initial,
  isOrchestratorRole,
  sharedRoleMembers = [],
  memberIds = ["lead", "dev-1"],
  onChanged,
}: {
  initial?: SwarmGrant[];
  isOrchestratorRole: boolean;
  sharedRoleMembers?: string[];
  memberIds?: string[];
  onChanged?: (next: SwarmGrant[] | undefined) => void;
}) {
  const [grants, setGrants] = useState<SwarmGrant[] | undefined>(initial);
  return <RolePermissions
    grants={grants}
    isOrchestratorRole={isOrchestratorRole}
    sharedRoleMembers={sharedRoleMembers}
    memberIds={memberIds}
    colors={colors}
    onChange={next => { setGrants(next); onChanged?.(next); }}
  />;
}

describe("TASK-049 Role permission editor UI", () => {
  it("renders RolePermissionSummary and Default/Custom controls in both guided Roles step and tabbed editor", async () => {
    setupPaseo();
    const state = readStateWithRoles();
    const seededDraft = createTeamEditorDraft(state.team, {}, false);
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return { ...state, file: null, team: null };
      if (name === "research.create-draft.read") return { state: { draft: seededDraft, step: "roles", pendingDrafter: null } };
      return {};
    });

    const guided = renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    expect(await screen.findByRole("button", stepName(2))).toBeDefined();
    expect(screen.getAllByText(new RegExp(`${translate("permissions.default")}.*${translate("permissions.capabilities.teamMessage.label")}`)).length).toBe(2);
    fireEvent.click(screen.getByText("Orchestrator"));
    expect(screen.getByText(translate("permissions.title"))).toBeDefined();
    expect(screen.getAllByRole("radio").length).toBe(2);
    guided.unmount();

    mockRpc.mockImplementation(async name => (name === "research.read" ? state : {}));
    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Roles/ }));
    expect(screen.getAllByText(new RegExp(`${translate("permissions.default")}.*${translate("permissions.capabilities.teamMessage.label")}`)).length).toBe(2);
    fireEvent.click(screen.getByText("Reviewer"));
    expect(screen.getByText(translate("permissions.title"))).toBeDefined();
  });

  it("Default->Custom pre-checks Orchestrator vs non-Orchestrator Swarm defaults with Workspace collapsed & unchecked", () => {
    const orchChanged = vi.fn();
    const view1 = renderClient(<StatefulPermissions isOrchestratorRole={true} onChanged={orchChanged} />);
    fireEvent.click(screen.getByRole("radio", { name: translate("permissions.custom") }));
    expect(orchChanged).toHaveBeenLastCalledWith([
      { capability: "team.message" },
      { capability: "swarm.propose" },
      { capability: "paseo.read" },
    ]);
    expect(isCheckedBox(screen.getByRole("checkbox", { name: translate("permissions.capabilities.teamMessage.label") }))).toBe(true);
    expect(isCheckedBox(screen.getByRole("checkbox", { name: translate("permissions.capabilities.swarmPropose.label") }))).toBe(true);
    expect(isCheckedBox(screen.getByRole("checkbox", { name: translate("permissions.capabilities.paseoRead.label") }))).toBe(true);
    expect(isCheckedBox(screen.getByRole("checkbox", { name: translate("permissions.capabilities.swarmSpawn.label") }))).toBe(false);

    // Expanding Workspace group shows all 5 Workspace checkboxes start unchecked.
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.groups.workspace") }));
    expect(isCheckedBox(screen.getByRole("checkbox", { name: translate("permissions.capabilities.filesRead.label") }))).toBe(false);
    expect(isCheckedBox(screen.getByRole("checkbox", { name: translate("permissions.capabilities.shell.label") }))).toBe(false);
    view1.unmount();

    const otherChanged = vi.fn();
    renderClient(<StatefulPermissions isOrchestratorRole={false} onChanged={otherChanged} />);
    fireEvent.click(screen.getByRole("radio", { name: translate("permissions.custom") }));
    expect(otherChanged).toHaveBeenLastCalledWith([{ capability: "team.message" }]);
  });

  it("Custom->Default switches silently when matching Default and asks confirmation when scopes would be discarded", () => {
    const silent = vi.fn();
    const view1 = renderClient(<StatefulPermissions initial={defaultRoleGrants(true)} isOrchestratorRole={true} onChanged={silent} />);
    fireEvent.click(screen.getByRole("radio", { name: translate("permissions.default") }));
    expect(silent).toHaveBeenLastCalledWith(undefined);
    expect(screen.queryByText(translate("permissions.confirmDefault"))).toBeNull();
    view1.unmount();

    const confirmed = vi.fn();
    renderClient(
      <StatefulPermissions
        initial={[{ capability: "team.message", scope: ["dev-1"] }, { capability: "files.read", scope: ["src/**"] }]}
        isOrchestratorRole={false}
        onChanged={confirmed}
      />,
    );
    fireEvent.click(screen.getByRole("radio", { name: translate("permissions.default") }));
    expect(confirmed).not.toHaveBeenCalled();
    expect(screen.getByText(translate("permissions.confirmDefault"))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: translate("review.cancel") }));
    expect(screen.queryByText(translate("permissions.confirmDefault"))).toBeNull();
    expect(confirmed).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("radio", { name: translate("permissions.default") }));
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.useDefault") }));
    expect(confirmed).toHaveBeenLastCalledWith(undefined);
  });

  it("warns with member names before Default->Custom on shared Orchestrator and non-Orchestrator Roles", () => {
    const orchChange = vi.fn();
    const view1 = renderClient(
      <StatefulPermissions isOrchestratorRole={true} sharedRoleMembers={["dev-1", "dev-2"]} onChanged={orchChange} />,
    );
    fireEvent.click(screen.getByRole("radio", { name: translate("permissions.custom") }));
    expect(orchChange).not.toHaveBeenCalled();
    expect(screen.getByText(translate("permissions.sharedRoleWarning", { members: "dev-1, dev-2" }))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.useCustom") }));
    expect(orchChange).toHaveBeenLastCalledWith(defaultRoleGrants(true));
    view1.unmount();

    const workerChange = vi.fn();
    renderClient(
      <StatefulPermissions isOrchestratorRole={false} sharedRoleMembers={["dev-1", "dev-2"]} onChanged={workerChange} />,
    );
    fireEvent.click(screen.getByRole("radio", { name: translate("permissions.custom") }));
    expect(workerChange).not.toHaveBeenCalled();
    expect(screen.getByText(translate("permissions.sharedRoleApplies", { members: "dev-1, dev-2" }))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.useCustom") }));
    expect(workerChange).toHaveBeenLastCalledWith(defaultRoleGrants(false));
  });

  it("renders Swarm/Workspace checkboxes, empty-Workspace spawn note, and Select all / Clear controls", () => {
    const onChanged = vi.fn();
    renderClient(
      <StatefulPermissions initial={[{ capability: "team.message" }]} isOrchestratorRole={false} onChanged={onChanged} />,
    );
    expect(screen.getByText(translate("permissions.groups.swarm"))).toBeDefined();
    const workspaceTip = screen.getByRole("button", { name: translate("info.more", { label: translate("permissions.groups.workspace") }) });
    fireEvent.click(workspaceTip);
    expect(screen.getByText(translate("permissions.workspaceHelp"))).toBeDefined();
    fireEvent.click(workspaceTip);

    // Checking swarm.spawn auto-expands Workspace limits and shows noWorkspaceGrants warning until one is checked.
    fireEvent.click(screen.getByRole("checkbox", { name: translate("permissions.capabilities.swarmSpawn.label") }));
    expect(screen.getByText(translate("permissions.noWorkspaceGrants"))).toBeDefined();

    const boxes = screen.getAllByRole("checkbox");
    expect(boxes.length).toBe(9);
    for (const box of boxes) {
      expect(attrOf(box, "role")).toBe("checkbox");
    }
    const filesReadLabel = translate("permissions.capabilities.filesRead.label");
    const filesReadTip = screen.getByRole("button", { name: translate("info.more", { label: filesReadLabel }) });
    fireEvent.click(filesReadTip);
    expect(screen.getByText(translate("permissions.capabilities.filesRead.help"))).toBeDefined();
    fireEvent.click(filesReadTip);

    fireEvent.click(screen.getByRole("button", { name: translate("permissions.selectAll") }));
    expect(onChanged.mock.lastCall?.[0]).toHaveLength(9);
    expect(screen.queryByText(translate("permissions.noWorkspaceGrants"))).toBeNull();

    const workspaceLabel = translate("permissions.groups.workspace");
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.clearGroup", { group: workspaceLabel }) }));
    expect(onChanged.mock.lastCall?.[0]).toHaveLength(4);
    expect(screen.getByText(translate("permissions.noWorkspaceGrants"))).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: translate("permissions.clearAll") }));
    expect(onChanged.mock.lastCall?.[0]).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: workspaceLabel }));
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.selectGroup", { group: workspaceLabel }) }));
    expect(onChanged.mock.lastCall?.[0]).toHaveLength(5);
  });

  it("fine-tunes team.message, paseo.read, globs, and HTTPS hosts including unknown recipient removal", () => {
    const onChanged = vi.fn<(next: SwarmGrant[] | undefined) => void>();
    renderClient(
      <StatefulPermissions
        initial={[
          { capability: "team.message", scope: ["ghost-id"] },
          { capability: "paseo.read" },
          { capability: "files.read" },
          { capability: "web.fetch" },
        ]}
        isOrchestratorRole={true}
        memberIds={["lead", "dev-1"]}
        onChanged={onChanged}
      />,
    );

    // team.message scope: removing sole unknown recipient drops team.message (never widens to unrestricted).
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.scopeFor", { capability: translate("permissions.capabilities.teamMessage.label") }) }));
    expect(screen.getByText(translate("permissions.unknownRecipient"))).toBeDefined();
    fireEvent.click(screen.getByRole("checkbox", { name: "ghost-id" }));
    expect(screen.queryByText(translate("permissions.unknownRecipient"))).toBeNull();
    expect(onChanged.mock.lastCall?.[0]?.some(g => g.capability === "team.message")).toBe(false);

    // Re-enabling Team messaging starts with selected members flow and explicit All members clearing.
    fireEvent.click(screen.getByRole("checkbox", { name: translate("permissions.capabilities.teamMessage.label") }));
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.scopeFor", { capability: translate("permissions.capabilities.teamMessage.label") }) }));
    fireEvent.click(screen.getByRole("checkbox", { name: "dev-1" }));
    expect(onChanged.mock.lastCall?.[0]?.find(g => g.capability === "team.message")).toEqual({
      capability: "team.message",
      scope: ["dev-1"],
    });
    fireEvent.click(screen.getByRole("checkbox", { name: translate("permissions.allMembers") }));
    expect(onChanged.mock.lastCall?.[0]?.find(g => g.capability === "team.message")).toEqual({ capability: "team.message" });

    // paseo.read scope: delegation limit note in All listed tools InfoTip, Codex warning in paseo.read InfoTip, tool subset, and unchecking last tool drops grant.
    const paseoTip = screen.getByRole("button", { name: translate("info.more", { label: translate("permissions.capabilities.paseoRead.label") }) });
    fireEvent.click(paseoTip);
    expect(screen.getByText(new RegExp(translate("permissions.capabilities.paseoRead.warning")))).toBeDefined();
    fireEvent.click(paseoTip);
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.scopeFor", { capability: translate("permissions.capabilities.paseoRead.label") }) }));
    const allToolsTip = screen.getByRole("button", { name: translate("info.more", { label: translate("permissions.allTools") }) });
    fireEvent.click(allToolsTip);
    expect(screen.getByText(new RegExp(translate("permissions.paseoScope")))).toBeDefined();
    fireEvent.click(allToolsTip);
    fireEvent.click(screen.getByRole("checkbox", { name: "list_models" }));
    expect(onChanged.mock.lastCall?.[0]?.find(g => g.capability === "paseo.read")).toEqual({
      capability: "paseo.read",
      scope: ["list_models"],
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "list_models" }));
    expect(onChanged.mock.lastCall?.[0]?.some(g => g.capability === "paseo.read")).toBe(false);

    // Expand Workspace limits group, then edit files.read multiline globs & web.fetch hosts preserving invalid lines & showing provider notes.
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.groups.workspace") }));
    const shellTip = screen.getByRole("button", { name: translate("info.more", { label: translate("permissions.capabilities.shell.label") }) });
    fireEvent.click(shellTip);
    expect(screen.queryByText(new RegExp(translate("permissions.capabilities.shell.warning")))).toBeNull();
    fireEvent.click(shellTip);
    fireEvent.click(screen.getByRole("checkbox", { name: translate("permissions.capabilities.shell.label") }));
    fireEvent.click(shellTip);
    expect(screen.getByText(new RegExp(translate("permissions.capabilities.shell.warning")))).toBeDefined();
    fireEvent.click(shellTip);

    fireEvent.click(screen.getByRole("button", { name: translate("permissions.scopeFor", { capability: translate("permissions.capabilities.filesRead.label") }) }));
    fireEvent.change(screen.getByLabelText(translate("permissions.globs")), { target: { value: "src/**\n../bad" } });
    expect(onChanged.mock.lastCall?.[0]?.find(g => g.capability === "files.read")).toEqual({
      capability: "files.read",
      scope: ["src/**", "../bad"],
    });

    const webFetchTip = screen.getByRole("button", { name: translate("info.more", { label: translate("permissions.capabilities.webFetch.label") }) });
    fireEvent.click(webFetchTip);
    expect(screen.queryByText(new RegExp(translate("permissions.capabilities.webFetch.warning")))).toBeNull();
    fireEvent.click(webFetchTip);
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.scopeFor", { capability: translate("permissions.capabilities.webFetch.label") }) }));
    fireEvent.change(screen.getByLabelText(translate("permissions.hosts")), { target: { value: "https://evil.com/path" } });
    expect(onChanged.mock.lastCall?.[0]?.find(g => g.capability === "web.fetch")).toEqual({
      capability: "web.fetch",
      scope: ["https://evil.com/path"],
    });
    fireEvent.click(webFetchTip);
    expect(screen.getByText(new RegExp(translate("permissions.capabilities.webFetch.warning")))).toBeDefined();
  });

  it("blocks invalid scopes & unknown recipients on Review and shows non-blocking Orchestrator messaging warning", async () => {
    setupPaseo();
    const state = readStateWithRoles({
      grants: [
        { capability: "files.read", scope: ["/etc/passwd"] },
        { capability: "team.message", scope: ["ghost"] },
      ],
    });
    const seededDraft = createTeamEditorDraft(state.team, {}, false);
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return { ...state, file: null, team: null };
      if (name === "research.create-draft.read") return { state: { draft: seededDraft, step: "review", pendingDrafter: null } };
      return {};
    });

    const guided = renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    expect(await screen.findByText(translate("createFlow.issues.roleGrants", { name: "Orchestrator" }))).toBeDefined();
    expect(screen.getByText(translate("createFlow.issues.roleRecipients", { name: "Orchestrator", recipient: "ghost" }))).toBeDefined();
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).toBe("true");
    guided.unmount();

    // Tabbed editor: unknown recipient shows {{name}} & {{recipient}} error; Orchestrator without team.message warns non-blockingly.
    const warningState = readStateWithRoles({ grants: [{ capability: "swarm.propose" }] });
    mockRpc.mockImplementation(async name => (name === "research.read" ? warningState : {}));
    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Roles/ }));
    expect(screen.getByText(translate("permissions.orchestratorCannotMessage"))).toBeDefined();
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).not.toBe("true");
  });

  it("SpawnControls shortcut grants swarm.spawn to Orchestrator Role in draft only and saves on Apply", async () => {
    setupPaseo();
    const state = readStateWithRoles({ autoApprove: true, sharedWorker: true });
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return state;
      if (name === "research.apply") return { workspaceId: "wks", file: ".agents/swarms/alpha.yaml" };
      return {};
    });

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    expect(await screen.findByText(translate("guidance.autoWithoutSpawn"))).toBeDefined();
    expect(screen.getByText(translate("permissions.sharedRoleSpawnWarning", { members: "dev-1" }))).toBeDefined();
    expect(screen.getByText(translate("permissions.sharedRoleWarning", { members: "dev-1" }))).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: translate("permissions.allowOrchestratorSpawn") }));
    expect(screen.getByText(translate("permissions.applySpawn", { role: "Orchestrator" }))).toBeDefined();
    expect(screen.queryByText(translate("permissions.sharedRoleSpawnWarning", { members: "dev-1" }))).toBeNull();
    // No file write or Apply call until user clicks Apply.
    expect(mockRpc.mock.calls.filter(([name]) => name === "research.apply")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
    await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === "research.apply")).toBe(true));
    const applyPayload = mockRpc.mock.calls.find(([name]) => name === "research.apply")?.[1] as {
      team: { roles: Array<{ id: string; grants?: SwarmGrant[] }> };
    };
    expect(applyPayload.team.roles[0]?.grants).toEqual([
      { capability: "team.message" },
      { capability: "swarm.propose" },
      { capability: "paseo.read" },
      { capability: "swarm.spawn" },
    ]);
  });

  it("SpawnControls shortcut shows sharedRoleSpawnWarning without model-guide warning for shared Custom Role", async () => {
    setupPaseo();
    const state = readStateWithRoles({
      autoApprove: true,
      sharedWorker: true,
      grants: [{ capability: "team.message" }, { capability: "swarm.propose" }],
    });
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return state;
      if (name === "research.apply") return { workspaceId: "wks", file: ".agents/swarms/alpha.yaml" };
      return {};
    });

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    expect(await screen.findByText(translate("permissions.sharedRoleSpawnWarning", { members: "dev-1" }))).toBeDefined();
    expect(screen.queryByText(translate("permissions.sharedRoleWarning", { members: "dev-1" }))).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: translate("permissions.allowOrchestratorSpawn") }));
    expect(screen.getByText(translate("permissions.applySpawn", { role: "Orchestrator" }))).toBeDefined();
    expect(mockRpc.mock.calls.filter(([name]) => name === "research.apply")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
    await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === "research.apply")).toBe(true));
    const applyPayload = mockRpc.mock.calls.find(([name]) => name === "research.apply")?.[1] as {
      team: { roles: Array<{ id: string; grants?: SwarmGrant[] }> };
    };
    expect(applyPayload.team.roles[0]?.grants).toEqual([
      { capability: "team.message" },
      { capability: "swarm.propose" },
      { capability: "swarm.spawn" },
    ]);
  });

  it("preserves invalid scope text across Back/Next navigation and blocks 33 grants on Role in editor", async () => {
    setupPaseo();
    const state = readStateWithRoles({
      grants: [{ capability: "team.message" }, { capability: "files.read", scope: ["../secret"] }],
    });
    const seededDraft = createTeamEditorDraft(state.team, {}, false);
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return { ...state, file: null, team: null };
      if (name === "research.create-draft.read") return { state: { draft: seededDraft, step: "roles", pendingDrafter: null } };
      return {};
    });

    const guided = renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    expect(await screen.findByRole("button", stepName(2))).toBeDefined();
    // Navigate Back -> Next and confirm invalid glob text is still preserved (never silently dropped).
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.back") }));
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    fireEvent.click(screen.getByText("Orchestrator"));
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.groups.workspace") }));
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.scopeFor", { capability: translate("permissions.capabilities.filesRead.label") }) }));
    expect((screen.getByLabelText(translate("permissions.globs")) as unknown as { value: string }).value).toBe("../secret");
    guided.unmount();

    // Tabbed editor: 33 grants (> 32 cap) blocks Apply and shows roleGrants error.
    const thirtyThree = Array.from({ length: 33 }, (_, i) => ({ capability: "files.read" as const, scope: [`dir-${i}/**`] }));
    mockRpc.mockImplementation(async name => (name === "research.read" ? readStateWithRoles({ grants: thirtyThree }) : {}));
    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Roles/ }));
    expect(screen.getAllByText(translate("createFlow.issues.roleGrants", { name: "Orchestrator" }))).toHaveLength(2); // In the list and on the Role.
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).toBe("true");
  });

  it("renders 'No grants' summary for empty Custom grants and defaults unassigned Role without Orchestrator messaging warning", async () => {
    setupPaseo();
    const state = readStateWithRoles({ grants: [{ capability: "team.message" }] });
    // Reviewer has 0 members and empty Custom grants ([]) -> summary shows "Custom · No grants" and no orchestratorCannotMessage warning.
    state.team.roles[1] = { id: "reviewer", name: "Reviewer", promptFiles: [], grants: [] };
    mockRpc.mockImplementation(async name => (name === "research.read" ? state : {}));

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("tab", { name: /Roles/ }));
    expect(screen.getByText(`${translate("permissions.custom")} · ${translate("permissions.none")}`)).toBeDefined();
    expect(screen.queryByText(translate("permissions.orchestratorCannotMessage"))).toBeNull();
  });

  it("removing the last unknown recipient on Orchestrator Role shows non-blocking orchestratorCannotMessage warning", async () => {
    setupPaseo();
    const state = readStateWithRoles({ grants: [{ capability: "team.message", scope: ["ghost"] }] });
    mockRpc.mockImplementation(async name => (name === "research.read" ? state : {}));

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("tab", { name: /Roles/ }));
    fireEvent.click(screen.getByText("Orchestrator"));
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.scopeFor", { capability: translate("permissions.capabilities.teamMessage.label") }) }));
    fireEvent.click(screen.getByRole("checkbox", { name: "ghost" }));

    expect(isCheckedBox(screen.getByRole("checkbox", { name: translate("permissions.capabilities.teamMessage.label") }))).toBe(false);
    expect(screen.getByText(translate("permissions.orchestratorCannotMessage"))).toBeDefined();
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).not.toBe("true");
  });

  it("shows reloadSwarmTools on Apply only for live sessions with changed Swarm tools, never for Workspace-only edits", async () => {
    setupPaseo();
    const state = readStateWithRoles({
      autoApprove: true,
      sharedWorker: true,
      liveMembers: [
        { id: "lead", agentId: "agent-lead" },
        { id: "dev-1", agentId: null },
      ],
    });
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return state;
      if (name === "research.apply") return { workspaceId: "wks", file: ".agents/swarms/alpha.yaml" };
      return {};
    });

    const view1 = renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    await screen.findByText(translate("guidance.autoWithoutSpawn"));
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.allowOrchestratorSpawn") }));
    fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
    expect(await screen.findByText(translate("permissions.reloadSwarmTools", { members: "lead" }))).toBeDefined();
    view1.unmount();

    // Workspace-only grant edit on active session does NOT trigger reloadSwarmTools.
    const wsState = readStateWithRoles({
      grants: [{ capability: "team.message" }, { capability: "swarm.propose" }, { capability: "paseo.read" }],
      liveMembers: [{ id: "lead", agentId: "agent-lead" }],
    });
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return wsState;
      if (name === "research.apply") return { workspaceId: "wks", file: ".agents/swarms/alpha.yaml" };
      return {};
    });

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Roles/ }));
    fireEvent.click(screen.getByText("Orchestrator"));
    fireEvent.click(screen.getByRole("button", { name: translate("permissions.groups.workspace") }));
    fireEvent.click(screen.getByRole("checkbox", { name: translate("permissions.capabilities.filesRead.label") }));
    fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
    await waitFor(() => expect(screen.getByText(translate("research.saved"))).toBeDefined());
    expect(screen.queryByText(translate("permissions.reloadSwarmTools", { members: "lead" }))).toBeNull();
  });
});
