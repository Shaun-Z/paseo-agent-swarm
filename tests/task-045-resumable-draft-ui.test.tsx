// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, mockSettings, renderClient, translate } from "./helpers/render-client";
import contribute from "../index.client";
import { CreateDraftBadge } from "../client/CreateDraftBadge";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { TeamScreen } from "../client/TeamScreen";
import type { TeamColors } from "../client/TeamControls";
import type { CreateDraftState } from "../shared/create-draft";
import { teamFixture } from "./fixtures/research";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

const attrOf = (el: HTMLElement, name: string) =>
  (el as unknown as { getAttribute(attr: string): string | null }).getAttribute(name);
const valueOf = (el: HTMLElement) => (el as unknown as { value: string }).value;

function emptyReadState(workspaceTitle: string | null = "Workspace") {
  return {
    project: { id: "prj-1", name: "Demo", root: "/project" },
    workspace: workspaceTitle,
    file: null,
    team: null,
    teamIdEditable: true,
    profiles: [],
    bindings: {},
    identities: {},
    members: [],
    errors: [],
  };
}

function setupPaseo() {
  mockPaseo.mockReturnValue({
    projects: { subscribe: () => () => {} },
    workspaces: {
      subscribe: () => () => {},
      list: async () => ({ entries: [], hasMore: false, nextCursor: null, subscription: { release: async () => {} } }),
    },
    agents: {
      subscribe: () => () => {},
      list: async () => ({ entries: [], hasMore: false, nextCursor: null, subscription: { release: async () => {} } }),
    },
    providers: {
      subscribe: () => () => {},
      snapshot: async () => ({
        entries: [{
          provider: "test",
          enabled: true,
          status: "ready",
          modes: [{ id: "auto", label: "Auto" }],
          models: [{ id: "m", label: "Model M", isSelectable: true }],
        }],
      }),
      listFeatures: async () => ({ provider: "test/m", requestId: "f", fetchedAt: "", error: null, features: [] }),
    },
  });
  mockSettings.mockReturnValue({
    status: "ready",
    values: { launch: { provider: "test", model: "m", modeId: "auto" } },
    revision: "1",
    saving: false,
    saveError: null,
    save: vi.fn(async () => true),
    reset: async () => true,
    reload: async () => {},
  });
}

describe("TASK-045 Resumable create draft UI, WorkspaceRowBadge, and Agent swarms Resume", () => {
  it("AC1: persists step/draft/pendingDrafter via RPC without localStorage, restores across unmount/remount, replays completed result, and clears on Cancel and Apply", async () => {
    setupPaseo();
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    let persistedState: CreateDraftState | null = null;
    const currentPersisted = () => persistedState;
    let replayedDone = false;
    let clearCalls = 0;
    let applied = false;

    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return emptyReadState("Workspace Alpha");
      if (name === "research.draft.context") return { briefRequired: false };
      if (name === "research.create-draft.read") return { state: persistedState };
      if (name === "research.create-draft.write") {
        if (applied) return { saved: false };
        persistedState = (input as { state: CreateDraftState }).state;
        return { saved: true };
      }
      if (name === "research.create-draft.clear") {
        clearCalls += 1;
        persistedState = null;
        return {};
      }
      if (name === "research.draft.start") return { agentId: "drafter-1", warnings: [] };
      if (name === "research.draft.cancel") return { warnings: [] };
      if (name === "research.draft.status") {
        const req = input as { agentId?: string };
        if (replayedDone && req.agentId === "drafter-1") {
          return {
            status: "done",
            agentId: "drafter-1",
            goal: "Recovered task brief",
            draft: {
              roles: [{ id: "anchor", name: "Anchor", promptText: "Recovered prompt." }],
              members: [{ id: "anchor-1", roleId: "anchor", launch: { provider: "test", model: "m", modeId: "auto" } }],
              orchestratorMemberId: "anchor-1",
              rationale: "Recovered after unmount.",
            },
            warnings: [],
            launchIssues: [],
          };
        }
        if (req.agentId === "drafter-1") return { status: "running", pending: true, agentId: "drafter-1", goal: "Recovered task brief" };
        return { status: "idle" };
      }
      if (name === "research.apply") {
        applied = true;
        persistedState = null;
        return { workspaceId: "wks-1", file: ".agents/swarms/alpha.yaml" };
      }
      return {};
    });

    // 1. Mount #1: create configuration, fill brief, start drafter, move to Roles step, add an incomplete Role, then unmount.
    const view1 = renderClient(
      <ResearchTeamEditor
        target={{ workspaceId: "wks-1" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.change(screen.getByLabelText("Task brief"), { target: { value: "Recovered task brief" } });
    fireEvent.click(screen.getByRole("button", { name: translate("drafter.withAgent") }));
    fireEvent.click(screen.getByRole("button", { name: translate("drafter.start") }));
    await waitFor(() => {
      expect(persistedState?.pendingDrafter).toBe("drafter-1");
    });

    // Simulate drafter finishing while unmounted after user navigated/edited.
    view1.unmount();
    replayedDone = true;

    // 2. Mount #2: restores persisted state, keeps user in create flow without showing "Create configuration", and replays completed drafterResult.
    const view2 = renderClient(
      <ResearchTeamEditor
        target={{ workspaceId: "wks-1" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: translate("research.setup.createConfiguration") })).toBeNull();
      expect(screen.getByText(translate("createFlow.progress", { step: 1, total: 4 }))).toBeDefined();
      expect(screen.queryByText(translate("drafter.running"))).toBeNull();
      expect(valueOf(screen.getByLabelText("Task brief"))).toBe("Recovered task brief");
      expect(currentPersisted()?.pendingDrafter).toBeNull();
      expect(currentPersisted()?.draft.roles.map(r => r.name)).toContain("Anchor");
      expect(attrOf(screen.getByRole("button", { name: translate("createFlow.next") }), "aria-disabled")).not.toBe("true");
    });

    // Replayed draft populates Roles & Members when navigating Next -> Next -> Next -> Review.
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Roles
    expect(await screen.findByText(translate("createFlow.progress", { step: 2, total: 4 }))).toBeDefined();
    expect(await screen.findByText("Anchor")).toBeDefined();
    expect(currentPersisted()?.step).toBe("roles");

    // 3. Cancel creation clears persisted draft and returns to initial "Create configuration" landing.
    fireEvent.click(screen.getByRole("button", { name: translate("review.cancel") }));
    await waitFor(() => {
      expect(clearCalls).toBe(1);
      expect(persistedState).toBeNull();
      expect(screen.getByRole("button", { name: translate("research.setup.createConfiguration") })).toBeDefined();
    });
    view2.unmount();

    // 4. Re-enter create flow, hold a late create-draft write in-flight across Apply -> Apply settles with clearCalls=1 (Cancel only),
    // server clears persistedState, and late in-flight write completion cannot resurrect or issue a post-Apply write.
    replayedDone = false;
    let releaseLateWrite: (() => void) | null = null;
    const baseImpl = mockRpc.getMockImplementation()!;
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.create-draft.write" && applied === false && releaseLateWrite === null && (input as { state?: { step?: string } })?.state?.step === "review") {
        await new Promise<void>(resolve => { releaseLateWrite = resolve; });
      }
      return baseImpl(name, input);
    });
    const view3 = renderClient(
      <ResearchTeamEditor
        target={{ workspaceId: "wks-1" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    expect(applied).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    await waitFor(() => {
      expect(persistedState?.step).toBe("team");
    });

    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Roles
    fireEvent.click(screen.getByRole("button", { name: translate("review.addRole") }));
    fireEvent.change(screen.getByLabelText(translate("role.name")), { target: { value: "Lead" } });
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Members
    fireEvent.click(screen.getByRole("button", { name: translate("research.addMember") }));
    const providerInputs = screen.getAllByLabelText(translate("role.provider"));
    fireEvent.change(providerInputs[0]!, { target: { value: "test" } });
    const modelInputs = screen.getAllByLabelText(translate("role.model"));
    fireEvent.change(modelInputs[0]!, { target: { value: "m" } });
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Review

    await waitFor(() => expect(releaseLateWrite).not.toBeNull());
    const writesBeforeApply = mockRpc.mock.calls.filter(([n]) => n === "research.create-draft.write").length;
    expect(applied).toBe(false);
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).not.toBe("true");
    fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
    await waitFor(() => {
      expect(applied).toBe(true);
      expect(clearCalls).toBe(1);
      expect(persistedState).toBeNull();
    });
    releaseLateWrite!();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(mockRpc.mock.calls.filter(([n]) => n === "research.create-draft.write").length).toBe(writesBeforeApply);
    expect(persistedState).toBeNull();

    expect(getItemSpy).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();
    getItemSpy.mockRestore();
    setItemSpy.mockRestore();
    view3.unmount();
  });

  it("AC1: surfaces restore failure with path, blocks Create/Load/Import without overwriting/clearing silently, surfaces cancel error, warns on existing team, and recovers on Cancel saved creation or Retry", async () => {
    setupPaseo();
    const corruptPath = ".agents/.runtime/paseo-agent-swarm/create-drafts/bad-file.json";
    let corruptOnDisk = true;
    let cancelFailOnce = true;
    let savedTeam: ReturnType<typeof teamFixture> | null = null;
    let writes = 0;
    let clears = 0;
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") {
        if (!savedTeam) return emptyReadState("Workspace Alpha");
        return {
          ...emptyReadState(savedTeam.workspace),
          file: ".agents/swarms/alpha.yaml",
          team: savedTeam,
          teamIdEditable: false,
        };
      }
      if (name === "research.create-draft.read") {
        if (corruptOnDisk) throw new Error(`Cannot read saved create draft: ${corruptPath}.`);
        return { state: null };
      }
      if (name === "research.create-draft.write") {
        writes += 1;
        return { saved: true };
      }
      if (name === "research.draft.cancel") {
        if (cancelFailOnce) {
          cancelFailOnce = false;
          throw new Error("Failed to archive drafter session.");
        }
        return { warnings: [] };
      }
      if (name === "research.create-draft.clear") {
        clears += 1;
        corruptOnDisk = false;
        return {};
      }
      return {};
    });

    const view = renderClient(
      <ResearchTeamEditor
        target={{ workspaceId: "wks-1" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    expect(await screen.findByText(translate("createDraft.restoreError"))).toBeDefined();
    expect(screen.getByText(new RegExp(corruptPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeDefined();
    expect(attrOf(screen.getByRole("button", { name: translate("research.setup.createConfiguration") }), "aria-disabled")).toBe("true");
    expect(attrOf(screen.getByRole("button", { name: translate("research.transfer.load") }), "aria-disabled")).toBe("true");
    expect(attrOf(screen.getByRole("button", { name: translate("research.git.title") }), "aria-disabled")).toBe("true");
    // Corrupt file is NOT overwritten or silently deleted before explicit user action.
    expect(writes).toBe(0);
    expect(clears).toBe(0);

    // Retry while still corrupt keeps blocked cleanly.
    fireEvent.click(screen.getByRole("button", { name: translate("createDraft.retry") }));
    expect(await screen.findByText(translate("createDraft.restoreError"))).toBeDefined();
    expect(clears).toBe(0);

    // Cancel failure displays error and does not delete corrupt file; next Cancel succeeds and unlocks Create/Load/Import.
    fireEvent.click(screen.getByRole("button", { name: translate("createDraft.cancelSaved") }));
    expect(await screen.findByText(/Failed to archive drafter session/i)).toBeDefined();
    expect(clears).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: translate("createDraft.cancelSaved") }));
    await waitFor(() => {
      expect(clears).toBe(1);
      expect(attrOf(screen.getByRole("button", { name: translate("research.setup.createConfiguration") }), "aria-disabled")).not.toBe("true");
      expect(attrOf(screen.getByRole("button", { name: translate("research.transfer.load") }), "aria-disabled")).not.toBe("true");
      expect(attrOf(screen.getByRole("button", { name: translate("research.git.title") }), "aria-disabled")).not.toBe("true");
    });
    view.unmount();

    // Retry alone also recovers if the user repairs the file externally.
    corruptOnDisk = true;
    const view2 = renderClient(
      <ResearchTeamEditor
        target={{ workspaceId: "wks-1" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    expect(await screen.findByText(translate("createDraft.restoreError"))).toBeDefined();
    corruptOnDisk = false;
    fireEvent.click(screen.getByRole("button", { name: translate("createDraft.retry") }));
    await waitFor(() => {
      expect(attrOf(screen.getByRole("button", { name: translate("research.setup.createConfiguration") }), "aria-disabled")).not.toBe("true");
    });
    view2.unmount();

    // Existing saved team (#192): does NOT auto-clear a corrupt create record on open; renders restore warning with runtime path.
    corruptOnDisk = true;
    savedTeam = { ...teamFixture(), workspace: "Workspace Alpha" };
    renderClient(
      <ResearchTeamEditor
        target={{ workspaceId: "wks-1" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    expect(await screen.findByText(translate("createDraft.restoreError"))).toBeDefined();
    expect(screen.getByText(new RegExp(corruptPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeDefined();
    expect(clears).toBe(1);
  });

  it("AC2: registers CreateDraftBadge and renders 'Configuring swarm' only on Workspaces with an unfinished draft", async () => {
    const badges: unknown[] = [];
    const cleanup = contribute({
      addTimelineRenderer: vi.fn(),
      addWorkspacePanel: vi.fn(),
      addScreen: vi.fn(),
      addSidebarHeaderItem: vi.fn(),
      addCommandCenterItem: vi.fn(),
      addHeaderButton: vi.fn(),
      addWorkspaceRowBadgeItem: vi.fn(item => {
        badges.push(item);
        return () => {};
      }),
      rpc: vi.fn(),
      paseo: { workspaces: { subscribe: () => () => {} }, projects: { subscribe: () => () => {} }, agents: { subscribe: () => () => {} } },
    } as never);
    try {
      expect(badges).toHaveLength(1);
      expect(badges[0]).toMatchObject({ id: "swarm-create-draft", title: "Configuring swarm", icon: "Pencil" });
    } finally {
      cleanup?.();
    }

    setupPaseo();
    mockRpc.mockImplementation(async name => {
      if (name === "research.create-draft.list") {
        return {
          drafts: [
            { target: { workspaceId: "wks-draft" }, projectId: "prj-1", projectName: "Demo", workspace: "Draft WS", teamId: "draft-swarm", updatedAt: "2026-12-07T01:00:00Z" },
          ],
          warnings: [
            { projectId: "prj-1", path: ".agents/.runtime/paseo-agent-swarm/create-drafts/corrupt.json", message: "Cannot read saved draft." },
          ],
        };
      }
      return {};
    });

    renderClient(
      <CreateDraftBadge workspaceId="wks-draft" theme={{ colors } as never} host={{ id: "h1", label: "Local" }} layout={{ compact: false, platform: "web" }} />,
    );
    expect(await screen.findByText("Configuring swarm")).toBeDefined();

    const clean = renderClient(
      <CreateDraftBadge workspaceId="wks-clean" theme={{ colors } as never} host={{ id: "h1", label: "Local" }} layout={{ compact: false, platform: "web" }} />,
    );
    await waitFor(() => {
      expect(mockRpc).toHaveBeenCalledWith("research.create-draft.list", {});
    });
    expect((clean.container as unknown as { firstChild: unknown }).firstChild).toBeNull();
  });

  it("AC3: Agent swarms screen lists Workspace and Project unfinished drafts with working Resume actions", async () => {
    setupPaseo();
    const openTeamPanel = vi.fn();
    const openWorkspace = vi.fn();

    mockRpc.mockImplementation(async (name, input) => {
      if (name === "team.projects") {
        return [{
          id: "prj-1",
          name: "Demo",
          root: "/project",
          workspaces: [{ id: "wks-1", title: "Alpha", isDefault: true }],
          teams: [],
          errors: [],
        }];
      }
      if (name === "research.create-draft.list") {
        return {
          drafts: [
            { target: { workspaceId: "wks-1" }, projectId: "prj-1", projectName: "Demo", workspace: "Alpha", teamId: "ws-swarm", updatedAt: "2026-12-07T01:02:00Z" },
            { target: { projectId: "prj-1" }, projectId: "prj-1", projectName: "Demo", workspace: "Planned Project WS", teamId: "proj-swarm", updatedAt: "2026-12-07T01:01:00Z" },
          ],
          warnings: [
            { projectId: "prj-1", path: ".agents/.runtime/paseo-agent-swarm/create-drafts/deadbeef.json", message: "Corrupt record." },
          ],
        };
      }
      if (name === "research.read") return emptyReadState(null);
      if (name === "research.create-draft.read") {
        const req = input as { projectId?: string };
        if (req.projectId === "prj-1") {
          return {
            state: {
              step: "roles",
              pendingDrafter: null,
              draft: {
                version: 2,
                id: "proj-swarm",
                workspace: "Planned Project WS",
                goal: "Project resume test",
                commonPromptFiles: [],
                roles: [{ id: "anchor", name: "AnchorRole", promptFiles: [], rowKey: 0, promptSources: [] }],
                members: [],
                orchestratorMemberId: "",
                nextRowKey: 1,
                orchestratorRowKey: null,
                storageOriginId: "proj-swarm",
                hasSavedDefinition: false,
                teamIdEditable: true,
                commonPromptSources: [],
              },
            },
          };
        }
        return { state: null };
      }
      if (name === "research.draft.context") return { briefRequired: false };
      if (name === "research.draft.status") return { status: "idle" };
      return {};
    });

    renderClient(
      <TeamScreen
        theme={{ colors } as never}
        layout={{ compact: false, width: 1200, height: 800 } as never}
        host={{ id: "h1", label: "Local" }}
        navigation={{ openAgent: vi.fn(), openWorkspace } as never}
        openTeamPanel={openTeamPanel}
        params={{}}
      />,
    );

    expect(await screen.findByText(translate("createDraft.title"))).toBeDefined();
    expect(screen.getByText(translate("createDraft.recordWarning"))).toBeDefined();
    expect(screen.getByText(/\.agents\/\.runtime\/paseo-agent-swarm\/create-drafts\/deadbeef\.json/)).toBeDefined();
    expect(screen.getByText("ws-swarm")).toBeDefined();
    expect(screen.getByText("proj-swarm")).toBeDefined();

    const resumeButtons = screen.getAllByRole("button", { name: translate("createDraft.resume") });
    expect(resumeButtons).toHaveLength(2);

    // 1. Clicking Resume on Workspace draft opens that Workspace's swarm panel.
    fireEvent.click(resumeButtons[0]!);
    expect(openWorkspace).toHaveBeenCalledWith({ workspaceId: "wks-1" });
    expect(openTeamPanel).toHaveBeenCalledWith("wks-1");

    // 2. Clicking Resume on Project-level draft opens the in-screen TeamEditor targeting { projectId: "prj-1" } at step 2 ("Roles").
    fireEvent.click(resumeButtons[1]!);
    expect(await screen.findByText("AnchorRole")).toBeDefined();
  });
});
