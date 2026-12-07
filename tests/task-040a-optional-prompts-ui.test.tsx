// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import * as ui from "@getpaseo/plugin/client/ui";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import type { TeamColors } from "../client/TeamControls";

const textOf = (el: unknown) => (el as { textContent: string | null }).textContent ?? "";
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

function readResponse(roles: Array<{ id: string; name: string; promptFiles: string[] }>) {
  return {
    project: { id: "prj", name: "Demo", root: "/project" },
    workspace: "research",
    file: ".agents/swarms/research.yaml",
    team: {
      version: 2 as const,
      id: "research",
      goal: "",
      workspace: "research",
      commonPromptFiles: [],
      orchestratorMemberId: "lead",
      roles,
      members: [
        { id: "lead", roleId: roles[0]!.id, launchSnapshot: { provider: "test", model: "m" } },
      ],
    },
    generatedMembers: [],
    teamIdEditable: false,
    profiles: [],
    bindings: {},
    identities: {},
    members: [
      {
        id: "lead",
        agentId: null,
        status: "idle",
        pending: false,
        error: null,
        sessionSettings: null,
        settingsChanged: false,
      },
    ],
    errors: [],
  };
}

describe("TASK-040A UI: non-blocking empty Role prompt warning and Apply", () => {
  it("shows a non-blocking warning for Roles with no prompt files, enables Apply, and toasts on Apply", async () => {
    setupPaseo();
    const toastShow = vi.fn();
    vi.spyOn(ui, "useToast").mockReturnValue({ show: toastShow, error: vi.fn() } as unknown as ReturnType<typeof ui.useToast>);
    const onApplied = vi.fn();
    const readData = readResponse([{ id: "anchor", name: "Anchor", promptFiles: [] }]);
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return readData;
      if (name === "research.apply") {
        return {
          workspaceId: "wks",
          orchestratorAgentId: "agent-1",
          file: "/project/.agents/swarms/research.yaml",
          emptyPromptRoles: ["Anchor"],
        };
      }
      if (name === "research.proposals") return { proposals: [] };
      return input;
    });

    renderClient(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
        onApplied={onApplied}
      />,
    );

    const warning = translate("research.emptyRolePrompts", { role: "Anchor" });
    expect(await screen.findByText(warning)).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();

    const applyButton = screen.getByRole("button", { name: translate("review.apply") });
    expect(attrOf(applyButton, "aria-disabled")).not.toBe("true");

    fireEvent.click(applyButton);

    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    const applyCall = mockRpc.mock.calls.find(([name]) => name === "research.apply");
    expect(applyCall?.[1]).toMatchObject({
      workspaceId: "wks",
      team: {
        commonPromptFiles: [],
        roles: [{ id: "anchor", name: "Anchor", promptFiles: [] }],
      },
    });
    expect(toastShow).toHaveBeenCalledWith(warning);
  });

  it("removes the warning when a prompt file is added to the Role and restores it when cleared", async () => {
    setupPaseo();
    const readData = readResponse([{ id: "anchor", name: "Anchor", promptFiles: [] }]);
    mockRpc.mockImplementation(async (name) => {
      if (name === "research.read") return readData;
      return {};
    });

    renderClient(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    const warning = translate("research.emptyRolePrompts", { role: "Anchor" });
    expect(await screen.findByText(warning)).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: /Roles/ }));
    fireEvent.click(screen.getByRole("button", { name: /Anchor/ }));

    const promptInput = screen.getByLabelText(translate("research.rolePrompts"));
    fireEvent.change(promptInput, { target: { value: "prompts/anchor.md" } });
    expect(screen.queryByText(warning)).toBeNull();

    fireEvent.change(promptInput, { target: { value: "" } });
    expect(screen.getByText(warning)).toBeDefined();
    expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).not.toBe("true");
  });

  it("allows Create configuration -> Add role (no prompts) -> Add member -> Apply without blocking", async () => {
    setupPaseo();
    const emptyRead = {
      project: { id: "prj", name: "Demo", root: "/project" },
      workspace: "research",
      file: null,
      team: null,
      profiles: [],
      bindings: {},
      identities: {},
      members: [],
      errors: [],
    };
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return emptyRead;
      if (name === "research.apply") {
        return {
          workspaceId: "wks",
          orchestratorAgentId: "agent-1",
          file: "/project/.agents/swarms/research.yaml",
          emptyPromptRoles: ["Lead"],
        };
      }
      return input;
    });

    renderClient(
      <ResearchTeamEditor
        target={{ workspaceId: "wks" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));

    // Step 1 (Basics) -> Step 2 (Roles)
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    fireEvent.click(screen.getByRole("button", { name: translate("review.addRole") }));
    fireEvent.change(screen.getByLabelText(translate("role.name")), { target: { value: "Lead" } });

    // Step 2 (Roles) -> Step 3 (Members & Orchestrator); sole Role & first Orchestrator auto-assigned.
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    fireEvent.click(screen.getByRole("button", { name: translate("research.addMember") }));
    fireEvent.change(screen.getAllByLabelText("Provider")[0]!, { target: { value: "test" } });
    fireEvent.change(screen.getAllByLabelText("Model")[0]!, { target: { value: "m" } });

    // Step 3 -> Step 4 (Review & Apply)
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") }));
    const warning = translate("research.emptyRolePrompts", { role: "Lead" });
    expect(screen.getByText(warning)).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();

    const applyButton = screen.getByRole("button", { name: translate("review.apply") });
    expect(attrOf(applyButton, "aria-disabled")).not.toBe("true");
    fireEvent.click(applyButton);

    await waitFor(() => expect(mockRpc.mock.calls.some(([name]) => name === "research.apply")).toBe(true));
    const applyCall = mockRpc.mock.calls.find(([name]) => name === "research.apply");
    expect(applyCall?.[1]).toMatchObject({
      workspaceId: "wks",
      team: {
        commonPromptFiles: [],
        roles: [{ id: "role-1", name: "Lead", promptFiles: [] }],
      },
    });
  });
});
