// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
// Register plugin client/UI mocks before importing UI components.
import { mockPaseo, mockRpc, mockSettings, translate } from "./helpers/render-client";
import { renderEditor, rowText, stepName, typeValue } from "./helpers/editor";
import { createTeamEditorDraft, fillTeamEditorDraft } from "../client/team-editor-draft";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import type { KitColors as TeamColors } from "../client/kit/theme";
import type { SwarmDraft } from "../shared/swarm-draft";

const attrOf = (el: unknown, name: string) => (el as { getAttribute?(name: string): string | null }).getAttribute?.(name) ?? null;
const inputValueOf = (el: unknown) => (el as { value?: string }).value ?? "";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

function setupPaseo(catalogError?: Error) {
  mockPaseo.mockReturnValue({
    agents: { subscribe: () => () => {} },
    providers: {
      snapshot: async () => {
        if (catalogError) throw catalogError;
        return {
          entries: [
            {
              provider: "test",
              enabled: true,
              status: "ready",
              label: "Test provider",
              modes: [{ id: "auto", label: "Auto" }, { id: "plan", label: "Plan" }],
              models: [{
                id: "m",
                label: "Model M",
                isSelectable: true,
                thinkingOptions: [{ id: "medium", label: "Medium" }],
              }],
            },
            {
              provider: "other",
              enabled: true,
              status: "ready",
              label: "Other provider",
              modes: [{ id: "auto", label: "Auto" }],
              models: [{ id: "alternative", label: "Alternative", isSelectable: true }],
            },
          ],
        };
      },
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

const GENERATED_DRAFT: SwarmDraft = {
  roles: [
    { id: "common", name: "Common Specialist", promptText: "Handle shared integration checks." },
    { id: "reviewer", name: "Reviewer", promptText: "Review diffs carefully." },
  ],
  members: [
    {
      id: "common-1",
      name: "Coordinator",
      roleId: "common",
      launch: { provider: "test", model: "m", modeId: "auto" },
    },
    {
      id: "reviewer-1",
      name: "Verifier",
      roleId: "reviewer",
      launch: { provider: "missing-prov", model: "ghost-model" },
    },
  ],
  orchestratorMemberId: "common-1",
  commonPromptText: "Keep updates factual and concise.",
  rationale: "Pairs a common specialist orchestrator with an independent reviewer.",
};

/** Every launch is on offer, so Apply is possible. */
const ADOPTED_DRAFT: SwarmDraft = { ...GENERATED_DRAFT, members: GENERATED_DRAFT.members.map(member => ({ ...member, launch: { provider: "test", model: "m", modeId: "auto" } })) };

describe("TASK-041 drafter UI integration", () => {
  it("shows 'Draft with an agent' only on Step 1 of guided creation and never on existing swarms or later steps", async () => {
    setupPaseo();
    mockSettings.mockReset();
    mockRpc.mockImplementation(async name => (name === "research.read" ? existingReadState() : { status: "idle" }));

    const { unmount } = renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    expect(await screen.findByRole("button", { name: translate("review.apply") })).toBeDefined();
    expect(screen.queryByRole("radio", { name: translate("drafter.withAgent") })).toBeNull();
    expect(screen.queryByRole("radio", { name: translate("drafter.blank") })).toBeNull();
    unmount();

    mockRpc.mockImplementation(async name => (name === "research.read" ? emptyReadState("research") : { status: "idle" }));
    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    expect(screen.getByRole("radio", { name: translate("drafter.blank") })).toBeDefined();
    expect(screen.getByRole("radio", { name: translate("drafter.withAgent") })).toBeDefined();

    // Navigating to Roles, Members, and Review does NOT expose drafter controls.
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.queryByRole("radio", { name: translate("drafter.withAgent") })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.queryByRole("radio", { name: translate("drafter.withAgent") })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.queryByRole("radio", { name: translate("drafter.withAgent") })).toBeNull();
  });

  it("remembers the last drafter launch choice, requires goal + provider + model, and warns cleanly if host prefs fail", async () => {
    setupPaseo();
    const saveMock = vi.fn(async () => true);
    mockSettings.mockReturnValue({
      status: "ready",
      values: { launch: { provider: "test", model: "m", modeId: "plan" } },
      revision: "rev-7",
      saving: false,
      saveError: null,
      save: saveMock,
      reset: async () => true,
      reload: async () => {},
    });

    const rpcCalls: Array<{ name: string; input: unknown }> = [];
    mockRpc.mockImplementation(async (name, input) => {
      rpcCalls.push({ name, input });
      if (name === "research.read") return emptyReadState("research");
      if (name === "research.draft.start") return { agentId: "draft-agent-1", warnings: [] };
      if (name === "research.draft.status") {
        const req = input as { agentId?: string };
        return req.agentId
          ? { status: "running", pending: true, agentId: req.agentId, goal: "Remembered goal" }
          : { status: "idle" };
      }
      return {};
    });

    const { unmount } = renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));

    // Pre-filled from remembered host preference; Draft swarm disabled until goal entered.
    await waitFor(() => expect(rowText("role.provider")).toBe("Test provider"));
    expect(rowText("role.model")).toBe("Model M");
    expect(rowText("research.launch.mode")).toBe("Plan");
    expect(attrOf(screen.getByRole("button", { name: translate("drafter.start") }), "aria-disabled")).toBe("true");

    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Remembered goal" } });
    expect(attrOf(screen.getByRole("button", { name: translate("drafter.start") }), "aria-disabled")).not.toBe("true");

    fireEvent.click(screen.getByRole("button", { name: translate("drafter.start") }));
    await waitFor(() => {
      expect(saveMock).toHaveBeenCalledWith({ launch: { provider: "test", model: "m", modeId: "plan" } }, "rev-7");
    });
    expect(rpcCalls.find(c => c.name === "research.draft.start")?.input).toEqual({
      workspaceId: "wks",
      goal: "Remembered goal",
      launch: { provider: "test", model: "m", modeId: "plan" },
    });
    expect(await screen.findByText(translate("drafter.running"))).toBeDefined();
    // Next disabled while drafter pending.
    expect(attrOf(screen.getByRole("button", { name: translate("createFlow.next") }), "aria-disabled")).toBe("true");
    unmount();

    // Preference failure warns non-blockingly and still allows starting.
    mockSettings.mockReturnValue({
      status: "error",
      error: "settings unavailable",
      saving: false,
      saveError: null,
      save: async () => false,
      reset: async () => false,
      reload: async () => {},
    });
    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));
    expect(screen.getByText(translate("drafter.preferenceWarning"))).toBeDefined();
  });

  it("restores pending draft across panel reload, retries transport/permission errors via Check, and cancels with warnings", async () => {
    setupPaseo();
    mockSettings.mockReset();
    const openAgent = vi.fn();
    let allowRunning = false;
    let canceled = false;

    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return emptyReadState(null);
      if (name === "research.draft.status") {
        if (canceled) return { status: "idle" };
        if (!allowRunning) {
          return {
            status: "failed",
            pending: true,
            agentId: "restored-agent-9",
            goal: "Restored project goal",
            errors: ["The drafter is waiting for permission. Answer it in its conversation, then check again."],
          };
        }
        return { status: "running", pending: true, agentId: "restored-agent-9", goal: "Restored project goal" };
      }
      if (name === "research.draft.cancel") {
        expect(input).toMatchObject({ projectId: "prj", agentId: "restored-agent-9" });
        canceled = true;
        return { warnings: ["The temporary Swarm drafter Workspace wks-temp could not be archived."] };
      }
      return {};
    });

    renderEditor(
      <ResearchTeamEditor
        target={{ projectId: "prj" }}
        theme={{ colors } as never}
        navigation={{ openAgent } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    // Restored automatically into Step 1 with agent mode, goal populated, permission error, and Check button.
    expect(await screen.findByText(/waiting for permission/i)).toBeDefined();
    expect(inputValueOf(screen.getByLabelText(translate("research.goal")))).toBe("Restored project goal");
    expect(attrOf(screen.getByRole("button", { name: translate("createFlow.next") }), "aria-disabled")).toBe("true");

    // Conversation shortcut opens the restored drafter session.
    fireEvent.click(screen.getByRole("button", { name: translate("research.history.openConversation") }));
    expect(openAgent).toHaveBeenCalledWith({ agentId: "restored-agent-9" });

    // Check draft status button recovers back to running once resolved.
    allowRunning = true;
    fireEvent.click(screen.getByRole("button", { name: translate("drafter.check") }));
    expect(await screen.findByText(translate("drafter.running"))).toBeDefined();

    // Cancel archives drafter and displays non-blocking archive warning, unlocking Next.
    fireEvent.click(screen.getByRole("button", { name: translate("drafter.cancel") }));
    expect(await screen.findByText("The temporary Swarm drafter Workspace wks-temp could not be archived.")).toBeDefined();
    await waitFor(() => {
      expect(attrOf(screen.getByRole("button", { name: translate("createFlow.next") }), "aria-disabled")).not.toBe("true");
    });
  });

  it("restores a finished draft after panel reload with 'Draft with an agent' selected", async () => {
    setupPaseo();
    mockSettings.mockReset();
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return emptyReadState("research");
      if (name === "research.draft.status") {
        return {
          status: "done", pending: true, running: false,
          agentId: "finished-agent-2",
          goal: "Reloaded finished swarm",
          draft: GENERATED_DRAFT,
          warnings: [],
          launchIssues: [],
        };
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

    expect(await screen.findByLabelText(translate("drafter.commonPath"))).toBeDefined();
    expect(inputValueOf(screen.getByLabelText(translate("research.goal")))).toBe("Reloaded finished swarm");
    // The editor restores the fields before SwarmDrafter selects agent mode.
    const draftHelp = await screen.findByRole("button", { name: translate("info.more", { label: translate("editor.start") }) });
    expect(screen.queryByText(translate("drafter.hint"))).toBeNull();
    fireEvent.click(draftHelp);
    expect(await screen.findByText(translate("drafter.hint"))).toBeDefined();
    expect(screen.getByRole("button", { name: translate("drafter.start") })).toBeDefined();
    expect(attrOf(screen.getByRole("button", { name: translate("createFlow.next") }), "aria-disabled")).not.toBe("true");
  });

  it("populates draft _common/role paths, clears Reviewer promptText -> emptyPromptRoles warning, and retains invalid member launch issues", async () => {
    setupPaseo();
    mockSettings.mockReset();
    let draftCompleted = false;

    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return emptyReadState("research");
      if (name === "research.draft.start") {
        draftCompleted = true;
        return { agentId: "drafter-42", warnings: [] };
      }
      if (name === "research.draft.status") {
        if (!draftCompleted) return { status: "idle" };
        return {
          status: "done", pending: true, running: false,
          agentId: "drafter-42",
          goal: "Drafted QA swarm",
          draft: GENERATED_DRAFT,
          launchIssues: [{ memberId: "reviewer-1", field: "provider" }],
          warnings: [],
        };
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

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Drafted QA swarm" } });
    await typeValue("role.provider", "test");
    await typeValue("role.model", "m");
    fireEvent.click(screen.getByRole("button", { name: translate("drafter.start") }));

    // Step 1 shows _common.md path and editable commonPromptText once draft finishes.
    expect(await screen.findByLabelText(translate("drafter.commonPath"))).toBeDefined();
    expect(inputValueOf(screen.getByLabelText(translate("drafter.commonPath")))).toBe(
      ".agents/paseo-agent-swarm/research-team/prompts/_common.md",
    );
    expect(inputValueOf(screen.getByLabelText(translate("drafter.commonText")))).toBe(
      "Keep updates factual and concise.",
    );

    // Step 2 (Roles): Common role path is prompts/common.md (non-colliding); clear Reviewer prompt text -> empty promptFiles.
    await waitFor(() => {
      expect(attrOf(screen.getByRole("button", { name: translate("createFlow.next") }), "aria-disabled")).not.toBe("true");
    });
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    fireEvent.click(screen.getByRole("button", { name: /Common Specialist/ }));
    expect(inputValueOf(screen.getByLabelText(translate("drafter.rolePath")))).toBe(
      ".agents/paseo-agent-swarm/research-team/prompts/common.md",
    );

    fireEvent.click(screen.getByRole("button", { name: /Reviewer/ }));
    expect(inputValueOf(screen.getByLabelText(translate("drafter.rolePath")))).toBe(
      ".agents/paseo-agent-swarm/research-team/prompts/reviewer.md",
    );
    fireEvent.change(screen.getByLabelText(translate("drafter.roleText")), { target: { value: "" } });

    // Step 3 (Members): invalid provider 'missing-prov' / 'ghost-model' was NOT dropped and shows availableProvider issue!
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.queryByText(translate("createFlow.issues.availableProvider", { name: "Verifier" }))).toBeNull(); // The step was not left yet.
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.back") }));
    expect(screen.getByText(translate("createFlow.issues.availableProvider", { name: "Verifier" }))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /^Verifier, / }));
    expect(rowText("role.provider")).toBe("missing-prov");

    // Step 4 (Review): rationale, emptyRolePrompts warning for cleared Reviewer, and Apply stays blocked while invalid launch exists.
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(screen.getByText(GENERATED_DRAFT.rationale)).toBeDefined();
    expect(screen.getByText(translate("research.emptyRolePrompts", { role: "Reviewer" }))).toBeDefined();
    expect(screen.getByText(translate("createFlow.issues.availableProvider", { name: "Verifier" }))).toBeDefined();
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).toBe("true");
  });

  it("fixes invalid member launch in Members, surfaces Apply prompt-file conflicts retaining draft, and succeeds on retry", async () => {
    setupPaseo();
    mockSettings.mockReset();
    const applyRequests: Array<Record<string, unknown>> = [];
    let failApplyOnce = true;

    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return emptyReadState("research");
      if (name === "research.draft.status") {
        return {
          status: "done", pending: true, running: false,
          agentId: "drafter-42",
          goal: "Drafted QA swarm",
          draft: GENERATED_DRAFT,
          launchIssues: [{ memberId: "reviewer-1", field: "provider" }],
          warnings: [],
        };
      }
      if (name === "research.apply") {
        applyRequests.push(input as Record<string, unknown>);
        if (failApplyOnce) {
          failApplyOnce = false;
          throw new Error("Prompt file conflicts. Choose other paths or matching text before Apply:\n.agents/paseo-agent-swarm/research-team/prompts/common.md");
        }
        return {
          workspaceId: "wks",
          orchestratorAgentId: "agent-orch",
          file: "/project/.agents/swarms/research.yaml",
          emptyPromptRoles: [],
        };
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

    expect(await screen.findByLabelText(translate("drafter.commonPath"))).toBeDefined();
    await waitFor(() => expect(attrOf(screen.getByRole("button", { name: translate("createFlow.next") }), "aria-disabled")).not.toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Roles
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Members

    // Review names it. Fix invalid member launch in Members -> recomputes availability and unlocks Apply on Review!
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    expect(await screen.findByText(translate("createFlow.issues.availableProvider", { name: "Verifier" }))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.back") }));
    expect(await screen.findByText(translate("createFlow.issues.availableProvider", { name: "Verifier" }))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /Verifier/ }));
    await typeValue("role.provider", "other");
    await typeValue("role.model", "alternative");
    expect(screen.queryByText(translate("createFlow.issues.availableProvider", { name: "Verifier" }))).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Review
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).not.toBe("true");

    // Apply #1 -> surfaces conflict error listing path while keeping draft intact for re-Apply.
    fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
    expect(await screen.findByText(/Prompt file conflicts/i)).toBeDefined();
    expect(applyRequests[0]?.promptWrites).toEqual([
      { path: ".agents/paseo-agent-swarm/research-team/prompts/common.md", text: "Handle shared integration checks." },
      { path: ".agents/paseo-agent-swarm/research-team/prompts/reviewer.md", text: "Review diffs carefully." },
      { path: ".agents/paseo-agent-swarm/research-team/prompts/_common.md", text: "Keep updates factual and concise." },
    ]);

    // Apply #2 -> succeeds!
    fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
    expect(await screen.findByText(translate("research.saved"))).toBeDefined();
  });

  it("warns non-blockingly when the host catalog fails to load during Members and Review", async () => {
    setupPaseo(new Error("catalog unavailable"));
    mockSettings.mockReset();
    mockRpc.mockImplementation(async name => (name === "research.read" ? emptyReadState("research") : { status: "idle" }));

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Resilient creation" } });
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Roles
    fireEvent.click(screen.getByRole("button", { name: translate("review.addRole") }));
    fireEvent.change(screen.getByLabelText(translate("role.name")), { target: { value: "Lead" } });

    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Members
    fireEvent.click(screen.getByRole("button", { name: translate("research.addMember") }));
    await typeValue("role.provider", "any-prov");
    await typeValue("role.model", "any-model");
    expect(await screen.findByText(translate("drafter.catalogWarning"))).toBeDefined();
    expect(screen.queryByText(translate("createFlow.issues.availableProvider", { name: "member-1" }))).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Review
    expect(screen.getByText(translate("drafter.catalogWarning"))).toBeDefined();
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).not.toBe("true");
  });

  it("ignores late in-flight status replies after Cancel so cancelled drafts never revive or re-lock Next", async () => {
    setupPaseo();
    mockSettings.mockReset();

    let statusCallCount = 0;
    let resolveLateStatus!: (value: unknown) => void;
    const lateStatusPromise = new Promise<unknown>(resolve => { resolveLateStatus = resolve; });

    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return emptyReadState("research");
      if (name === "research.draft.start") return { agentId: "late-agent-1" };
      if (name === "research.draft.status") {
        statusCallCount += 1;
        if (statusCallCount === 1) return { status: "idle" };
        if (statusCallCount === 2) return lateStatusPromise;
        return { status: "idle" };
      }
      if (name === "research.draft.cancel") return { warnings: [] };
      return {};
    });

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));
    await typeValue("role.provider", "test");
    await typeValue("role.model", "m");
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Cancel race UI test" } });
    fireEvent.click(screen.getByRole("button", { name: translate("drafter.start") }));

    // Next is disabled while active status poll (call #2) is pending in flight.
    await waitFor(() => {
      expect(statusCallCount).toBeGreaterThanOrEqual(2);
      expect(attrOf(screen.getByRole("button", { name: translate("createFlow.next") }), "aria-disabled")).toBe("true");
    });

    // User cancels -> Next unlocks cleanly.
    fireEvent.click(screen.getByRole("button", { name: translate("drafter.cancel") }));
    await waitFor(() => {
      expect(attrOf(screen.getByRole("button", { name: translate("createFlow.next") }), "aria-disabled")).not.toBe("true");
    });

    // Now the pre-cancel in-flight status RPC finally resolves with running/done: UI must NOT revive it or re-lock Next!
    resolveLateStatus({ status: "running", pending: true, agentId: "late-agent-1", goal: "Cancel race UI test" });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(attrOf(screen.getByRole("button", { name: translate("createFlow.next") }), "aria-disabled")).not.toBe("true");
    expect(screen.queryByText(translate("drafter.running"))).toBeNull();
  });

  // The server answers `pending: true` for every status of a live Steward, also after its draft: Apply adopts it.
  const steward = (status: string) => ({ status, pending: true, running: status === "running", agentId: "steward-1", goal: "Drafted QA swarm",
    ...(status === "done" ? { draft: ADOPTED_DRAFT, revision: 1, launchIssues: [] } : {}), ...(status === "failed" ? { errors: ["The Steward is waiting for permission."] } : {}) });
  const resumed = (step: "team" | "roles") => ({ state: { step, pendingDrafter: "steward-1", ...(step === "roles" ? { drafterRevision: 1 } : {}),
    draft: fillTeamEditorDraft(createTeamEditorDraft({ version: 2, id: "qa", workspace: "research", goal: "Drafted QA swarm", commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "" }, {}, false), ADOPTED_DRAFT) } });
  function openCreation(status: () => unknown, rpc: Record<string, (input: unknown) => unknown> = {}) {
    setupPaseo();
    mockSettings.mockReset();
    mockRpc.mockReset();
    mockRpc.mockImplementation(async (name, input) => rpc[name] ? rpc[name]!(input) : name === "research.read" ? emptyReadState("research") : name === "research.draft.status" ? status() : {});
    return renderEditor(<ResearchTeamEditor target={{ workspaceId: "wks" }} theme={{ colors } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />);
  }
  const next = () => screen.getByRole("button", { name: translate("createFlow.next") });
  const isOff = (el: unknown) => attrOf(el, "aria-disabled") === "true";
  const rolesStep = () => screen.getByRole("button", { name: new RegExp(translate("createFlow.steps.roles")) });
  const callsOf = (name: string) => mockRpc.mock.calls.filter(call => call[0] === name).map(call => call[1]);

  it("goes on after the Steward submitted its draft, and Apply still adopts it", async () => {
    openCreation(() => steward("done"), { "research.apply": () => ({ workspaceId: "wks", orchestratorAgentId: "a", file: ".agents/swarms/research.yaml", emptyPromptRoles: [] }) });
    expect(await screen.findByLabelText(translate("drafter.commonPath"))).toBeDefined();
    await waitFor(() => expect(isOff(next())).toBe(false));
    expect(isOff(rolesStep())).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: translate("editor.actions") }));
    // Another start stays closed while a Steward is there to adopt, so it cannot be left behind.
    for (const key of ["editor.loadFile", "research.git.title", "research.ui.reloadFile"])
      expect(isOff(await screen.findByRole("menuitem", { name: `${translate(key)}, ${translate("editor.drafting")}` }))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: translate("editor.actions") }));
    fireEvent.click(next());
    expect(await screen.findByRole("button", stepName(2))).toBeDefined();
    expect(screen.getByRole("button", { name: /Common Specialist/ })).toBeDefined();
    await waitFor(() => expect(isOff(next())).toBe(false));
    fireEvent.click(next());
    fireEvent.click(next());
    await waitFor(() => expect(isOff(screen.getByRole("button", { name: translate("review.apply") }))).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
    await waitFor(() => expect(callsOf("research.apply")).toEqual([expect.objectContaining({ stewardAgentId: "steward-1" })]));
    expect(callsOf("research.draft.cancel")).toEqual([]);
  });

  it.each(["running", "waiting", "failed"])("waits while the Steward is %s", async status => {
    openCreation(() => steward(status));
    const notice = status === "failed" ? "The Steward is waiting for permission." : translate(`drafter.${status}`);
    expect(await screen.findByText(notice)).toBeDefined();
    expect(isOff(next())).toBe(true);
    expect(isOff(rolesStep())).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: translate("editor.actions") }));
    expect(isOff(await screen.findByRole("menuitem", { name: `${translate("editor.loadFile")}, ${translate("editor.drafting")}` }))).toBe(true);
  });

  it.each(["team", "roles"] as const)("resumes a finished draft on the step %s: waits for the first answer, then goes on", async step => {
    let answer!: (value: unknown) => void;
    const first = new Promise(resolve => { answer = resolve; });
    openCreation(() => first, { "research.create-draft.read": () => resumed(step) });
    await screen.findByRole("button", stepName(step === "team" ? 1 : 2));
    await waitFor(() => expect(callsOf("research.draft.status")).toContainEqual({ workspaceId: "wks", agentId: "steward-1" }));
    expect(isOff(next())).toBe(true);
    answer(steward("done"));
    await waitFor(() => expect(isOff(next())).toBe(false));
  });

  it("waits again while a reply lets the Steward work, also on a later step", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let status = "done";
      openCreation(() => steward(status), { "research.create-draft.read": () => resumed("roles") });
      await screen.findByRole("button", stepName(2));
      await waitFor(() => expect(isOff(next())).toBe(false));
      status = "running";
      await vi.advanceTimersByTimeAsync(8500);
      await waitFor(() => expect(isOff(next())).toBe(true));
      status = "done";
      await vi.advanceTimersByTimeAsync(2500);
      await waitFor(() => expect(isOff(next())).toBe(false));
    } finally { vi.useRealTimers(); }
  });

  it("goes on from a later step after the Steward's conversation was archived", async () => {
    openCreation(() => ({ status: "idle" }), { "research.create-draft.read": () => resumed("roles") });
    await screen.findByRole("button", stepName(2));
    await waitFor(() => expect(isOff(next())).toBe(false));
  });
});
