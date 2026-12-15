// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, mockSettings, mockToastError, renderClient, translate } from "./helpers/render-client";
import { CreateDraftBadge } from "../client/CreateDraftBadge";
import { CREATE_DRAFTS_KEY } from "../client/team-cache";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { TeamScreen } from "../client/TeamScreen";
import type { TeamColors } from "../client/TeamControls";
import { en, ja, ko, zh } from "../shared/messages";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

/** Discard asks once more in a dialog. */
async function confirmDiscard() {
  fireEvent.click(screen.getByRole("button", { name: translate("createDraft.discard") }));
  const dialog = await screen.findByRole("dialog", { name: translate("createDraft.discardTitle") });
  fireEvent.click(within(dialog).getByRole("button", { name: translate("createDraft.discard") }));
}
const attrOf = (el: HTMLElement, name: string) =>
  (el as unknown as { getAttribute(attr: string): string | null }).getAttribute(name);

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
          provider: "test", enabled: true, status: "ready",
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

afterEach(() => {
  vi.useRealTimers();
});

describe("TASK-047 Client create-draft list polling & invalidations", () => {
  it("polls create-draft list at ~15s instead of 5s", async () => {
    vi.useFakeTimers();
    setupPaseo();
    let listCalls = 0;
    mockRpc.mockImplementation(async name => {
      if (name === "research.create-draft.list") {
        listCalls += 1;
        return { drafts: [], warnings: [] };
      }
      return {};
    });

    const view = renderClient(
      <CreateDraftBadge workspaceId="wks-1" theme={{ colors } as never} host={{ id: "h1", label: "Local" }} layout={{ compact: false, platform: "web" }} />,
    );

    await vi.advanceTimersByTimeAsync(100);
    expect(listCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(6000);
    expect(listCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(10000);
    expect(listCalls).toBeGreaterThanOrEqual(2);

    const query = view.queryClient.getQueryCache().find({ queryKey: CREATE_DRAFTS_KEY });
    expect((query?.observers[0]?.options as { refetchInterval?: number } | undefined)?.refetchInterval).toBe(15_000);
  });

  it("invalidates the create-draft list query after draft write, clear, and Apply", async () => {
    setupPaseo();
    let listCalls = 0;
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
      if (name === "research.create-draft.write") return { saved: true };
      if (name === "research.create-draft.clear") return {};
      if (name === "research.apply") return { workspaceId: "wks-1", workspace: "Workspace Alpha", orchestratorAgentId: "agent-1", file: ".agents/swarms/alpha.yaml" };
      if (name === "research.create-draft.list") {
        listCalls += 1;
        return { drafts: [], warnings: [] };
      }
      return {};
    });

    const view = renderClient(
      <>
        <CreateDraftBadge workspaceId="wks-1" theme={{ colors } as never} host={{ id: "h1", label: "Local" }} layout={{ compact: false, platform: "web" }} />
        <ResearchTeamEditor
          target={{ workspaceId: "wks-1" }}
          theme={{ colors } as never}
          layout={{ compact: false, width: 1000, height: 800 } as never}
        />
      </>,
    );

    await waitFor(() => expect(listCalls).toBe(1));

    // 1. Draft write invalidates CREATE_DRAFTS_KEY.
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Invalidation write test" } });
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));

    // 2. Draft clear (Cancel) invalidates CREATE_DRAFTS_KEY.
    const beforeClear = listCalls;
    fireEvent.click(screen.getByRole("button", { name: translate("review.cancel") }));
    await waitFor(() => expect(listCalls).toBeGreaterThan(beforeClear));

    // 3. Apply invalidates CREATE_DRAFTS_KEY (even without redundant clear RPC).
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Roles
    fireEvent.click(screen.getByRole("button", { name: translate("review.addRole") }));
    fireEvent.change(screen.getByLabelText(translate("role.name")), { target: { value: "Lead" } });
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Members
    fireEvent.click(screen.getByRole("button", { name: translate("research.addMember") }));
    fireEvent.change(screen.getAllByLabelText(translate("role.provider"))[0]!, { target: { value: "test" } });
    fireEvent.change(screen.getAllByLabelText(translate("role.model"))[0]!, { target: { value: "m" } });
    fireEvent.click(screen.getByRole("button", { name: translate("createFlow.next") })); // Review

    await waitFor(() => {
      expect(attrOf(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).not.toBe("true");
    });
    const beforeApply = listCalls;
    fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
    await waitFor(() => expect(listCalls).toBeGreaterThan(beforeApply));
    view.unmount();
  });

  it("renders stale drafts with Project, Workspace ID, updated time, handles Discard & active-target rejection, and balances all 4 locales", async () => {
    setupPaseo();
    const updatedAt = "2026-12-07T10:30:00.000Z";
    let staleRemaining = true;
    let failOnce = true;
    const discardInputs: unknown[] = [];

    mockRpc.mockImplementation(async (name, input) => {
      if (name === "team.projects") {
        return [{
          id: "prj-1",
          name: "Demo Project",
          root: "/project",
          workspaces: [{ id: "wks-active", title: "Alpha" }],
          teams: [],
          errors: [],
        }];
      }
      if (name === "research.create-draft.list") {
        return {
          drafts: [],
          staleDrafts: staleRemaining ? [{
            projectId: "prj-1",
            projectName: "Demo Project",
            workspaceId: "wks-stale-99",
            updatedAt,
          }] : [],
          warnings: [],
        };
      }
      if (name === "research.create-draft.discard") {
        discardInputs.push(input);
        if (failOnce) {
          failOnce = false;
          throw new Error("The Workspace is active.");
        }
        staleRemaining = false;
        return {};
      }
      return {};
    });

    renderClient(
      <TeamScreen
        params={{}}
        host={{ id: "h1", label: "Local" }}
        theme={{ colors } as never}
        layout={{ compact: false, width: 1000, height: 800 } as never}
      />,
    );

    expect(await screen.findByText(translate("createDraft.staleTitle"))).toBeDefined();
    expect(screen.getByText(/Demo Project · wks-stale-99/)).toBeDefined();
    expect(screen.getByText(new RegExp(translate("createDraft.updatedAt", { date: new Date(updatedAt).toLocaleString() }).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeDefined();

    // Rejection (e.g. target came back active) surfaces createDraft.discardError without deleting row.
    await confirmDiscard();
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith(translate("createDraft.discardError"));
    });
    expect(screen.getByText(/Demo Project · wks-stale-99/)).toBeDefined();

    // Successful Discard deletes stale draft and refreshes list.
    await confirmDiscard();
    await waitFor(() => {
      expect(screen.queryByText(/Demo Project · wks-stale-99/)).toBeNull();
    });
    expect(discardInputs).toEqual([
      { projectId: "prj-1", workspaceId: "wks-stale-99" },
      { projectId: "prj-1", workspaceId: "wks-stale-99" },
    ]);

    for (const resource of [ko, ja, zh]) {
      expect(Object.keys(resource.createDraft).sort()).toEqual(Object.keys(en.createDraft).sort());
    }
  });
});
