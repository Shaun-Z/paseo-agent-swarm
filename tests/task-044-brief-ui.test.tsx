// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { mockPaseo, mockRpc, mockSettings, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import type { KitColors as TeamColors } from "../client/kit/theme";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

const attrOf = (el: HTMLElement, name: string) =>
  (el as unknown as { getAttribute(attr: string): string | null }).getAttribute(name);
const tagOf = (el: HTMLElement) => (el as unknown as { tagName: string }).tagName;

function emptyReadState(workspaceTitle: string | null = "Workspace") {
  return {
    project: { id: "prj", name: "Demo", root: "/project" },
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
    agents: { subscribe: () => () => {} },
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

function mockBlankDraftRpc(startCalls: unknown[]) {
  mockRpc.mockImplementation(async (name, input) => {
    if (name === "research.read") return emptyReadState("Workspace");
    if (name === "research.draft.context") return { briefRequired: true };
    if (name === "research.draft.start") {
      startCalls.push(input);
      return { agentId: "draft-1", warnings: [] };
    }
    if (name === "research.draft.status") {
      const req = input as { agentId?: string };
      if (req.agentId === "draft-1") {
        return {
          status: "done",
          agentId: "draft-1",
          goal: "Run QA verification",
          draft: {
            roles: [{ id: "anchor", name: "Anchor", promptText: "Coordinate QA." }],
            members: [{ id: "anchor-1", roleId: "anchor", launch: { provider: "test", model: "m", modeId: "auto" } }],
            orchestratorMemberId: "anchor-1",
            rationale: "Project README has TypeScript tests; brief requests QA.",
          },
          warnings: [],
          launchIssues: [],
        };
      }
      return { status: "idle" };
    }
    return {};
  });
}

describe("TASK-044 Task brief UI, optional empty brief on non-blank project, and Review rationale", () => {
  it("renders Task brief as multiline textarea with hint and blocks empty or whitespace brief on blank project", async () => {
    setupPaseo();
    const startCalls: unknown[] = [];
    mockBlankDraftRpc(startCalls);

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    const briefInput = screen.getByLabelText("Task brief");
    expect(tagOf(briefInput)).toBe("TEXTAREA");
    expect(screen.getByText(translate("research.goalHint"))).toBeDefined();

    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));
    expect(await screen.findByText(translate("drafter.briefRequired"))).toBeDefined();
    expect(attrOf(screen.getByRole("button", { name: translate("drafter.start") }), "aria-disabled")).toBe("true");

    // Whitespace-only brief still stays disabled with plain-language reason.
    fireEvent.change(briefInput, { target: { value: "   \n  " } });
    expect(attrOf(screen.getByRole("button", { name: translate("drafter.start") }), "aria-disabled")).toBe("true");
    expect(screen.getByText(translate("drafter.briefRequired"))).toBeDefined();
    expect(startCalls).toHaveLength(0);
  });

  it("runs drafter with non-empty brief, populates Role promptText, and shows rationale heading in Review", async () => {
    setupPaseo();
    const startCalls: unknown[] = [];
    mockBlankDraftRpc(startCalls);

    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    const briefInput = screen.getByLabelText("Task brief");
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));
    fireEvent.change(briefInput, { target: { value: "Run QA verification" } });
    await waitFor(() => {
      expect(attrOf(screen.getByRole("button", { name: translate("drafter.start") }), "aria-disabled")).not.toBe("true");
    });
    fireEvent.click(screen.getByRole("button", { name: translate("drafter.start") }));
    await waitFor(() => {
      expect(startCalls).toHaveLength(1);
      expect(attrOf(screen.getByRole("button", { name: translate("createFlow.next") }), "aria-disabled")).not.toBe("true");
    });

    // React Native Web gives a button its new state in an effect, after the page shows it.
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Roles
    expect(await screen.findByText("Anchor")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /Anchor/ }));
    expect(screen.getByDisplayValue("Coordinate QA.")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Members
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Review

    expect(screen.getByText(translate("drafter.rationale"))).toBeDefined();
    expect(screen.getByText("Project README has TypeScript tests; brief requests QA.")).toBeDefined();
  });

  it("allows empty brief on non-blank project and fails closed with translated error if workspace check fails", async () => {
    setupPaseo();
    let failContext = false;
    const startCalls: unknown[] = [];
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return emptyReadState("RepoWorkspace");
      if (name === "research.draft.context") {
        if (failContext) throw new Error("context read failed");
        return { briefRequired: false };
      }
      if (name === "research.draft.start") {
        startCalls.push(input);
        return { agentId: "draft-nonblank", warnings: [] };
      }
      if (name === "research.draft.status") return { status: "idle" };
      return {};
    });

    const first = renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));

    await waitFor(() => {
      expect(attrOf(screen.getByRole("button", { name: translate("drafter.start") }), "aria-disabled")).not.toBe("true");
    });
    expect(screen.queryByText(translate("drafter.briefRequired"))).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: translate("drafter.start") }));
    await waitFor(() => {
      expect(startCalls).toEqual([{
        workspaceId: "wks",
        goal: "",
        launch: { provider: "test", model: "m", modeId: "auto" },
      }]);
    });
    first.unmount();

    // Context check error shows translated warning and disallows empty brief start.
    failContext = true;
    renderEditor(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));
    expect(await screen.findByText(translate("drafter.contextError"))).toBeDefined();
    expect(attrOf(screen.getByRole("button", { name: translate("drafter.start") }), "aria-disabled")).toBe("true");
  });
});
