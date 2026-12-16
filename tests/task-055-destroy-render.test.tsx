// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient } from "./helpers/render-client";
import { TeamScreen } from "../client/TeamScreen";
import type { KitColors as TeamColors } from "../client/kit/theme";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const file = ".agents/swarms/research.yaml";
const screenProps = {
  theme: { colors }, host: { id: "host", label: "Host" },
  layout: { compact: false, platform: "web" as const }, params: {},
};

function hostFixture() {
  const list = async (options?: { subscribe?: unknown }) => {
    const base = { entries: [], pageInfo: { hasMore: false } };
    return options?.subscribe
      ? { ...base, subscription: { release: async () => {} }, subscriptionId: "sub", requestId: "request" }
      : base;
  };
  return {
    projects: { subscribe: () => () => {} },
    agents: { subscribe: () => () => {}, list },
    workspaces: { subscribe: () => () => {}, list },
    providers: { subscribe: () => () => {}, snapshot: async () => ({ entries: [] }) },
    observeEvents: () => ({ subscribe: () => {}, release: () => {} }),
  };
}

function rpcFixture() {
  mockRpc.mockImplementation(async name => {
    if (name === "team.projects") return [{
      id: "prj_1", name: "Demo project", root: "/project",
      workspaces: [{ id: "wks", title: "research" }],
      teams: [{ file, goal: "Goal", orchestratorWorkspace: "research", workspaceId: "wks", roles: 2, members: 3 }],
      errors: [],
    }];
    if (name === "team.delete-preview") return {
      sessions: { count: 3, memberIds: ["lead", "coder-a", "coder-b"] },
      configPaths: [file, ".agents/.runtime/paseo-agent-swarm/research.json"],
      recordPaths: [".agents/paseo-agent-swarm/research/PROJECT_STATE.md"],
      externalPaths: ["docs/p.md"],
      workspaces: [{ id: "wks", title: "research", otherAgentCount: 1, available: true }],
    };
    if (name === "team.delete") return {
      files: [file], archived: 3, failures: [], fileFailures: [], deletedPaths: [], keptRecordPaths: [], workspaceResults: [],
    };
    throw new Error(`Unexpected RPC ${name}`);
  });
}

async function openDelete() {
  await screen.findByRole("button", { name: /^Open swarm settings: research/ });
  fireEvent.click(screen.getByRole("button", { name: "More actions for research" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete swarm" }));
  await screen.findByText("Member sessions to archive (3)");
}

describe("TASK-055 Destroy confirmation toggle rendering", () => {
  it("defaults to keeping records and not archiving the Workspace, and resets on reopen", async () => {
    mockPaseo.mockReturnValue(hostFixture());
    rpcFixture();
    renderClient(<TeamScreen {...screenProps} />);

    await openDelete();
    expect(screen.getByRole("switch", { name: "Keep development records", checked: true })).toBeDefined();
    expect(screen.getByRole("switch", { name: "Also archive Workspace", checked: false })).toBeDefined();

    fireEvent.click(screen.getByLabelText("Keep development records"));
    fireEvent.click(screen.getByLabelText("Also archive Workspace"));
    expect(screen.getByRole("switch", { name: "Keep development records", checked: false })).toBeDefined();
    expect(screen.getByRole("switch", { name: "Also archive Workspace", checked: true })).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Member sessions to archive (3)")).toBeNull());
    await openDelete();
    expect(screen.getByRole("switch", { name: "Keep development records", checked: true })).toBeDefined();
    expect(screen.getByRole("switch", { name: "Also archive Workspace", checked: false })).toBeDefined();
  });

  it("binds both toggles to the team.delete request", async () => {
    mockPaseo.mockReturnValue(hostFixture());
    rpcFixture();
    renderClient(<TeamScreen {...screenProps} />);

    await openDelete();
    fireEvent.click(screen.getByLabelText("Keep development records"));
    fireEvent.click(screen.getByLabelText("Also archive Workspace"));
    fireEvent.click(screen.getByRole("button", { name: "Delete research" }));

    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("team.delete", {
      projectId: "prj_1", file, keepRecords: false, archiveWorkspace: true,
    }));
  });
});
