// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, mockSettings, renderClient, translate } from "./helpers/render-client";
import { AgentDashboard } from "../client/AgentDashboard";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { TeamScreen } from "../client/TeamScreen";
import type { TeamColors } from "../client/TeamControls";
import { en, ja, ko, zh } from "../shared/messages";
import { teamFixture } from "./fixtures/research";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

const attrOf = (el: HTMLElement, name: string) =>
  (el as unknown as { getAttribute(attr: string): string | null }).getAttribute(name);
const parentOf = (el: HTMLElement | null): HTMLElement | null =>
  el ? (el as unknown as { parentElement: HTMLElement | null }).parentElement : null;
const containsNode = (container: HTMLElement | null, child: HTMLElement | null): boolean => {
  for (let cur = child; cur; cur = parentOf(cur)) {
    if (cur === container) return true;
  }
  return false;
};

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
      ref: (id: string) => ({
        timeline: {
          refetch: async () => ({
            agentId: id,
            epoch: "epoch-1",
            startCursor: null,
            endCursor: null,
            hasOlder: false,
            hasNewer: false,
            entries: [],
          }),
          subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
        },
      }),
    },
    providers: {
      subscribe: () => () => {},
      snapshot: async () => ({
        entries: [{
          provider: "test", enabled: true, status: "ready",
          modes: [{ id: "auto", label: "Auto" }, { id: "plan", label: "Plan" }, { id: "ask", label: "Ask" }],
          models: [{ id: "m", label: "Model M", isSelectable: true }],
        }, {
          provider: "other", enabled: true, status: "ready",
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
    save: async () => true,
    reset: async () => true,
    reload: async () => {},
  });
}

function renamedReadState(withConflict = false) {
  const savedTeam = { ...teamFixture(), id: "alpha-swarm", workspace: "Alpha" };
  return {
    project: { id: "prj-1", name: "Demo", root: "/project" },
    workspace: "Alpha Renamed",
    file: ".agents/swarms/alpha.yaml",
    team: savedTeam,
    ...(withConflict ? {
      titleConflicts: [{ first: ".agents/swarms/alpha.yaml", second: ".agents/swarms/beta.yaml" }],
      bindingWarnings: [".agents/.runtime/paseo-agent-swarm/alpha-swarm.json"],
    } : {}),
    teamIdEditable: false,
    profiles: [],
    bindings: {},
    identities: { "agent-lead": "lead", "agent-coder-a": "coder-a", "agent-coder-b": "coder-b" },
    members: [
      { id: "lead", agentId: "agent-lead", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
      { id: "coder-a", agentId: "agent-coder-a", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
      { id: "coder-b", agentId: "agent-coder-b", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
    ],
    errors: [],
  };
}

describe("TASK-046 UI across Panel, Dashboard, and Agent swarms screen after Workspace rename", () => {
  it("shows existing swarm and rename notice in the panel (not Create flow) and settles Apply cleanly on success or error", async () => {
    setupPaseo();
    let current = renamedReadState(true);
    const applyInputs: unknown[] = [];
    let failApplyOnce = true;

    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return current;
      if (name === "research.create-draft.read") return { state: null };
      if (name === "research.apply") {
        applyInputs.push(input);
        if (failApplyOnce) {
          failApplyOnce = false;
          throw new Error("Apply rejected cleanly without hanging.");
        }
        current = {
          ...current,
          team: { ...current.team, workspace: "Alpha Renamed" },
        };
        return { workspaceId: "wks-1", workspace: "Alpha Renamed", orchestratorAgentId: "agent-lead", file: ".agents/swarms/alpha.yaml" };
      }
      return {};
    });

    renderClient(
      <ResearchTeamEditor
        target={{ workspaceId: "wks-1" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    // Panel shows existing swarm configuration + translated rename notice & transient duplicate-title warning, never the create flow.
    expect(await screen.findByText(translate("research.ui.configuration"))).toBeDefined();
    expect(screen.queryByRole("button", { name: translate("research.setup.createConfiguration") })).toBeNull();
    expect(screen.getByText(translate("research.workspaceRenamed", { old: "Alpha", new: "Alpha Renamed" }))).toBeDefined();
    expect(screen.getByText(translate("research.workspaceTitleConflict", { first: ".agents/swarms/alpha.yaml", second: ".agents/swarms/beta.yaml" }))).toBeDefined();
    expect(screen.getByText(translate("research.runtimeBindingWarning", { path: ".agents/.runtime/paseo-agent-swarm/alpha-swarm.json" }))).toBeDefined();

    // Failed Apply surfaces actionable error directly inside the header adjacent to Apply (not footer-only) and unlocks UI without hanging.
    const applyButton = screen.getByRole("button", { name: translate("review.apply") });
    fireEvent.click(applyButton);
    const applyError = await screen.findByText(/Apply rejected cleanly without hanging/i);
    expect(applyError).toBeDefined();
    // Header wrapper contains the panel title + Apply button; error must sit within that header section before ScrollView content.
    const headerBar = parentOf(parentOf(parentOf(applyButton)));
    expect(headerBar).not.toBeNull();
    expect(containsNode(headerBar, applyError)).toBe(true);
    expect(screen.queryByText(translate("research.applying"))).toBeNull();
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).not.toBe("true");

    // Successful Apply updates workspace cleanly, clears applying indicator, and settles even while background refresh/clear never resolve.
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return new Promise(() => {});
      if (name === "research.create-draft.clear") return new Promise(() => {});
      if (name === "research.create-draft.read") return { state: null };
      if (name === "research.apply") {
        applyInputs.push(input);
        return { workspaceId: "wks-1", workspace: "Alpha Renamed", orchestratorAgentId: "agent-lead", file: ".agents/swarms/alpha.yaml" };
      }
      return {};
    });
    fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
    expect(await screen.findByText(translate("research.saved"))).toBeDefined();
    expect(screen.queryByText(translate("research.applying"))).toBeNull();
    expect(applyInputs).toHaveLength(2);
    expect(applyInputs[1]).toMatchObject({
      workspaceId: "wks-1",
      team: { id: "alpha-swarm", workspace: "Alpha Renamed" },
    });
  });

  it("surfaces guided-flow Apply error in the header adjacent to Apply without hanging", async () => {
    setupPaseo();
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") {
        return {
          project: { id: "prj-1", name: "Demo", root: "/project" },
          workspace: "Workspace Alpha",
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
      if (name === "research.create-draft.read") return { state: null };
      if (name === "research.draft.status") return { status: "idle" };
      if (name === "research.apply") throw new Error("Guided apply rejected in header.");
      return {};
    });

    renderClient(
      <ResearchTeamEditor
        target={{ workspaceId: "wks-1" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Roles
    fireEvent.click(screen.getByRole("button", { name: translate("review.addRole") }));
    fireEvent.change(screen.getByLabelText(translate("role.name")), { target: { value: "Lead" } });
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Members
    fireEvent.click(screen.getByRole("button", { name: translate("research.addMember") }));
    fireEvent.change(screen.getAllByLabelText(translate("role.provider"))[0]!, { target: { value: "test" } });
    fireEvent.change(screen.getAllByLabelText(translate("role.model"))[0]!, { target: { value: "m" } });
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Review

    const applyButton = screen.getByRole("button", { name: translate("review.apply") });
    fireEvent.click(applyButton);
    const guidedErr = await screen.findByText(/Guided apply rejected in header/i);
    const headerBar = parentOf(parentOf(parentOf(applyButton)));
    expect(headerBar).not.toBeNull();
    expect(containsNode(headerBar, guidedErr)).toBe(true);
    expect(screen.queryByText(translate("research.applying"))).toBeNull();
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).not.toBe("true");
  });

  it("renders AgentDashboard and TeamScreen against renamed bound Workspace instead of disconnected state", async () => {
    setupPaseo();
    const openTeamPanel = vi.fn();
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return renamedReadState();
      if (name === "research.feed") return { teamId: "alpha-swarm", messages: [], events: [] };
      if (name === "team.projects") {
        return [{
          id: "prj-1",
          name: "Demo",
          root: "/project",
          titleConflicts: [{ first: ".agents/swarms/alpha.yaml", second: ".agents/swarms/beta.yaml" }],
          bindingWarnings: [".agents/.runtime/paseo-agent-swarm/alpha-swarm.json"],
          workspaces: [
            { id: "wks-1", title: "Alpha Renamed" },
            { id: "wks-2", title: "Alpha" },
          ],
          teams: [{
            file: ".agents/swarms/alpha.yaml",
            goal: "Alpha goal",
            orchestratorWorkspace: "Alpha",
            workspaceId: "wks-1",
            roles: 2,
            members: 3,
          }],
          errors: [],
        }];
      }
      if (name === "research.create-draft.list") return { drafts: [], warnings: [] };
      return {};
    });

    const dash = renderClient(
      <AgentDashboard
        workspaceId="wks-1"
        context={{} as never}
        params={{}}
        revision={1}
        tab={{} as never}
        host={{ id: "h1", label: "Local" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    expect(await screen.findByText("lead")).toBeDefined();
    expect(screen.queryByText(translate("research.noTeam"))).toBeNull();
    dash.unmount();

    renderClient(
      <TeamScreen
        params={{}}
        host={{ id: "h1", label: "Local" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
        openTeamPanel={openTeamPanel}
      />,
    );
    const openBtn = await screen.findByRole("button", { name: translate("screen.openTeam") });
    expect(screen.queryByText(translate("screen.workspaceMissing"))).toBeNull();
    expect(screen.getByText(translate("research.workspaceTitleConflict", { first: ".agents/swarms/alpha.yaml", second: ".agents/swarms/beta.yaml" }))).toBeDefined();
    expect(screen.getByText(translate("research.runtimeBindingWarning", { path: ".agents/.runtime/paseo-agent-swarm/alpha-swarm.json" }))).toBeDefined();
    fireEvent.click(openBtn);
    await waitFor(() => {
      expect(openTeamPanel).toHaveBeenCalledWith("wks-1");
    });

    // Ensure baseline message trees remain balanced across all 4 locales.
    const keys = (obj: Record<string, unknown>, prefix = ""): string[] =>
      Object.entries(obj).flatMap(([k, v]) =>
        typeof v === "object" && v !== null && !Array.isArray(v) ? keys(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`]);
    for (const locale of [ko, ja, zh]) {
      expect(keys(locale).sort()).toEqual(keys(en).sort());
    }
  });
});
