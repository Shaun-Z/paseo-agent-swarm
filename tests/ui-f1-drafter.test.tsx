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

describe("Drafting with an agent", () => {
  it("turns Next off together with the press on Draft swarm, and loads the draft", async () => {
    setupPaseo();
    const startCalls: unknown[] = [];
    mockBlankDraftRpc(startCalls);
    renderEditor(<ResearchTeamEditor target={{ workspaceId: "wks" }} theme={{ colors } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />);
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));
    fireEvent.change(screen.getByLabelText("Task brief"), { target: { value: "Run QA verification" } });
    const button = (key: string) => screen.getByRole("button", { name: translate(key) }), off = (key: string) => attrOf(button(key), "aria-disabled") === "true";
    await waitFor(() => expect(off("drafter.start")).toBe(false));
    expect(off("createFlow.next")).toBe(false);
    // React Native Web gives a button its new state in an effect, after the page shows it.
    await act(async () => {});
    fireEvent.click(button("drafter.start"));
    expect(off("createFlow.next")).toBe(true);
    fireEvent.click(button("createFlow.next"));
    expect(screen.getByLabelText("Task brief")).toBeDefined();
    await waitFor(() => expect(off("createFlow.next")).toBe(false));
    expect(startCalls).toHaveLength(1);
    // React Native Web gives a button its new state in an effect, after the page shows it.
    await act(async () => {});
    fireEvent.click(button("createFlow.next"));
    expect(await screen.findByText("Anchor")).toBeDefined();
  });

  it("turns Next on again when the start fails", async () => {
    setupPaseo();
    mockBlankDraftRpc([]);
    const answer = mockRpc.getMockImplementation()!;
    mockRpc.mockImplementation(async (name, input) => { if (name === "research.draft.start") throw new Error("no host"); return answer(name, input); });
    renderEditor(<ResearchTeamEditor target={{ workspaceId: "wks" }} theme={{ colors } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />);
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));
    fireEvent.change(screen.getByLabelText("Task brief"), { target: { value: "Run QA verification" } });
    const button = (key: string) => screen.getByRole("button", { name: translate(key) });
    await waitFor(() => expect(attrOf(button("drafter.start"), "aria-disabled")).not.toBe("true"));
    // React Native Web gives a button its new state in an effect, after the page shows it.
    await act(async () => {});
    fireEvent.click(button("drafter.start"));
    await screen.findByText(/no host/);
    await waitFor(() => expect(attrOf(button("createFlow.next"), "aria-disabled")).not.toBe("true"));
  });
});
