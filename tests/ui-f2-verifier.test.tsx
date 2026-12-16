// @vitest-environment jsdom
/// <reference lib="dom" />
// Verifier tests for UI-F2 (#4256/#4257): a press on a swarm card opens the Agent dashboard; panel fallback, names, menu, no-Workspace/conflict/Reconnect and Resume/Create swarm paths.
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { TeamScreen } from "../client/TeamScreen";
import type { KitColors } from "../client/kit/theme";
import { en, ja, ko, zh } from "../shared/messages";

vi.setConfig({ testTimeout: 30000 });

const colors: KitColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const t = translate;
type Project = {
  id: string; name: string; root: string; workspaces: { id: string; title: string }[]; teams: {
    file: string; goal?: string; orchestratorWorkspace: string; workspaceId: string | null; roles: number; members: number;
  }[]; errors: string[]; bindingWarnings?: string[]; titleConflicts?: { first: string; second: string }[];
};
const project = (id: string, changes: Partial<Project> = {}): Project => ({
  id, name: id, root: `/home/dev/projects/deep/path/${id}`, workspaces: [], teams: [], errors: [], ...changes,
});
const swarm = (title: string, workspaceId: string | null) => ({
  file: `.agents/swarms/${title}.yaml`, goal: `Goal of ${title}`, orchestratorWorkspace: title, workspaceId, roles: 2, members: 3,
});
const two = (): Project[] => [
  project("shop", { workspaces: [{ id: "w1", title: "Alpha" }], teams: [swarm("Alpha", "w1")] }),
  project("api", { workspaces: [{ id: "w2", title: "Beta" }, { id: "w3", title: "Free" }], teams: [swarm("Beta", "w2"), swarm("Lost", null)] }),
];
let projects: Project[];
let drafts: object;
let answers: Record<string, unknown>;
const calls: [string, unknown][] = [];
const openTeamPanel = vi.fn<(id: string) => void>();
const openPanel = vi.fn<(panel: string, id: string) => void>();
const openWorkspace = vi.fn<(target: object) => void>();
const openAgent = vi.fn<(target: object) => void>();

beforeEach(() => {
  projects = two();
  drafts = { drafts: [], staleDrafts: [], warnings: [] };
  answers = {};
  calls.length = 0;
  for (const mock of [openTeamPanel, openPanel, openWorkspace, openAgent]) mock.mockReset();
  mockRpc.mockImplementation(async (name, input) => {
    calls.push([name, input]);
    if (name === "team.projects") return projects;
    if (name === "research.create-draft.list") return drafts;
    if (name === "research.read") return {
      project: { id: "prj", name: "Project", root: "/project" }, workspace: null, file: null, team: null, teamIdEditable: true,
      profiles: [], bindings: {}, identities: {}, members: [], errors: [], warnings: [],
      spawnPolicy: { autoApprove: false, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: [] }, generatedMembers: [], dismissedHints: [], prompts: {},
    };
    if (name === "research.create-draft.read") return { state: null };
    if (name in answers) {
      const answer = answers[name];
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (name === "research.create-draft.discard") return {};
    throw new Error(`Unexpected RPC ${name}`);
  });
  const agent = (id: string, workspaceId: string, status: string) => ({ agent: { id, workspaceId, status, title: id, provider: "test", labels: {}, createdAt: "", updatedAt: "" } });
  mockPaseo.mockReturnValue({
    projects: { subscribe: () => () => {} },
    agents: { subscribe: () => () => {}, list: async () => ({ entries: [agent("a", "w1", "running"), agent("b", "w1", "running"), agent("c", "w2", "idle")], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }) },
    workspaces: { subscribe: () => () => {}, list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }) },
    providers: { subscribe: () => () => {}, snapshot: async () => ({ entries: [] }) }, observeEvents: () => ({ subscribe: () => {}, release: () => {} }),
  });
});
afterEach(() => vi.restoreAllMocks());

const show = (more: object = {}) => renderClient(<TeamScreen
  theme={{ colors }} host={{ id: "host", label: "Host" }} layout={{ compact: false, platform: "web" }} params={{}}
  navigation={{ openWorkspace, openAgent } as never} openTeamPanel={openTeamPanel} openPanel={openPanel} {...more} />);
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const openMenu = async (name: string) => { fireEvent.click(button(`More actions for ${name}`)); return screen.findByRole("menu", { name: `More actions for ${name}` }); };
const callInputs = (name: string) => calls.filter(([n]) => n === name).map(([, input]) => input);

describe("UI-F2 1: card press target, fallback and names", () => {
  it("calls openPanel(agent-dashboard, workspaceId) exactly once per card press and never openTeamPanel", async () => {
    show();
    const card = await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    expect(button("Open dashboard: Alpha, shop, 3 members · 2 roles, Working 2")).toBe(card);
    expect(card.getAttribute("title")).toBe(`Open dashboard · ${projects[0]!.root}`);
    fireEvent.click(card);
    expect(openPanel.mock.calls).toEqual([["agent-dashboard", "w1"]]);
    expect(openTeamPanel).not.toHaveBeenCalled();
    expect(openWorkspace).not.toHaveBeenCalled();
    // A second press is one more call, not a double dispatch from the card.
    await act(async () => {});
    fireEvent.click(card);
    expect(openPanel.mock.calls).toEqual([["agent-dashboard", "w1"], ["agent-dashboard", "w1"]]);
    expect(openTeamPanel).not.toHaveBeenCalled();
    // The menu is beside the card, not nested in its pressable button.
    expect(within(card).queryByRole("button")).toBeNull();
  });

  it("without openPanel opens the settings through openTeamPanel and says Open swarm settings in the name and hint", async () => {
    show({ openPanel: undefined });
    const card = await screen.findByRole("button", { name: /^Open swarm settings: Alpha/ });
    expect(button("Open swarm settings: Alpha, shop, 3 members · 2 roles, Working 2")).toBe(card);
    expect(card.getAttribute("title")).toBe(`Open swarm settings · ${projects[0]!.root}`);
    expect(screen.queryByRole("button", { name: /^Open dashboard:/ })).toBeNull();
    fireEvent.click(card);
    expect(openTeamPanel.mock.calls).toEqual([["w1"]]);
    expect(openPanel).not.toHaveBeenCalled();
  });

  it("uses existing four-language keys for both targets and leaves no screen.openTeam key or use behind", async () => {
    const resources = { en, ko, ja, zh } as const;
    for (const [lang, resource] of Object.entries(resources)) {
      expect(typeof resource.research.ui.openDashboard, lang).toBe("string");
      expect(resource.research.ui.openDashboard.length, lang).toBeGreaterThan(0);
      expect(typeof resource.screen.openSettings, lang).toBe("string");
      expect(resource.screen.openSettings.length, lang).toBeGreaterThan(0);
      expect(Object.hasOwn(resource.screen, "openTeam"), `${lang}.screen.openTeam must be gone`).toBe(false);
    }
    expect(new Set(Object.values(resources).map(resource => resource.research.ui.openDashboard)).size).toBeGreaterThan(2);
    expect(new Set(Object.values(resources).map(resource => resource.screen.openSettings)).size).toBeGreaterThan(2);
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(__dirname, "..");
    const files: string[] = ["client/TeamScreen.tsx", "client/SwarmCard.tsx", "docs/dashboard-and-feed.md"];
    const walk = (dir: string) => {
      for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
        const rel = join(dir, entry.name);
        if (entry.isDirectory()) walk(rel); else if (/\.(tsx?|ts|md)$/.test(entry.name)) files.push(rel);
      }
    };
    for (const dir of ["client", "shared", "server", "docs"]) walk(dir);
    for (const file of files) {
      const source = readFileSync(join(root, file), "utf8");
      expect(source, `${file} still uses screen.openTeam`).not.toMatch(/\bscreen\.openTeam\b/);
    }
    const screenSource = readFileSync(join(root, "client/TeamScreen.tsx"), "utf8");
    expect(screenSource).toContain("research.ui.openDashboard");
    expect(screenSource).toContain("screen.openSettings");
  });
});

describe("UI-F2 3: the ... menu keeps entries, order and targets", () => {
  it("with panels available keeps Open swarm settings, Agent dashboard, Swarm kernel, Delete swarm and their targets", async () => {
    answers["team.delete-preview"] = { sessions: { count: 0, memberIds: [] }, configPaths: [], recordPaths: [], externalPaths: [], remainingPackagePaths: [], workspaces: [] };
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    let menu = await openMenu("Alpha");
    expect(within(menu).getAllByRole("menuitem").map(item => item.textContent)).toEqual([
      t("screen.openSettings"), t("dashboardTitle"), t("kernelPanel.title"), t("screen.deleteYes"),
    ]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: t("screen.openSettings") }));
    expect(openTeamPanel.mock.calls).toEqual([["w1"]]);
    fireEvent.click(within(await openMenu("Alpha")).getByRole("menuitem", { name: t("dashboardTitle") }));
    fireEvent.click(within(await openMenu("Alpha")).getByRole("menuitem", { name: t("kernelPanel.title") }));
    expect(openPanel.mock.calls).toEqual([["agent-dashboard", "w1"], ["swarm-kernel", "w1"]]);
    fireEvent.click(within(await openMenu("Alpha")).getByRole("menuitem", { name: t("screen.deleteYes") }));
    expect(await screen.findByRole("dialog", { name: t("screen.deleteTitle", { name: "Alpha" }) })).toBeDefined();
    // Opening the menu did not press the card behind it.
    expect(openPanel.mock.calls.filter(call => call[0] === "agent-dashboard")).toHaveLength(1);
    cleanup();
    openTeamPanel.mockClear(); openPanel.mockClear();
    // Without openPanel the menu has only the entries that have a target, in the same order.
    show({ openPanel: undefined });
    await screen.findByRole("button", { name: /^Open swarm settings: Alpha/ });
    menu = await openMenu("Alpha");
    expect(within(menu).getAllByRole("menuitem").map(item => item.textContent)).toEqual([t("screen.openSettings"), t("screen.deleteYes")]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: t("screen.openSettings") }));
    expect(openTeamPanel.mock.calls).toEqual([["w1"]]);
    expect(openPanel).not.toHaveBeenCalled();
  });
});

describe("UI-F2 4-5: no Workspace, conflict, Reconnect, Resume and Create swarm stay as before", () => {
  it("keeps a card without a Workspace unpressed with the plain path hint, and Reconnect leads to its dialog and request", async () => {
    answers["team.reconnect"] = { ok: true, errors: [] };
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Beta/ });
    expect(screen.queryByRole("button", { name: /^(Open dashboard|Open swarm settings): Lost/ })).toBeNull();
    const lostView = Array.from(document.querySelectorAll<HTMLElement>("[title]")).find(el => el.getAttribute("title") === projects[1]!.root) as HTMLElement | undefined;
    expect(lostView).toBeDefined();
    expect(lostView!.textContent).toContain("Lost");
    expect(lostView!.getAttribute("role")).not.toBe("button");
    expect(lostView!.getAttribute("title")).toBe(projects[1]!.root);
    fireEvent.click(lostView!);
    expect(openPanel).not.toHaveBeenCalled();
    expect(openTeamPanel).not.toHaveBeenCalled();
    expect(within(await openMenu("Lost")).getAllByRole("menuitem").map(item => item.textContent)).toEqual([t("screen.deleteYes")]);
    fireEvent.click(screen.getByTestId("menu-outside"));
    fireEvent.click(button("Reconnect: Lost"));
    const dialog = await screen.findByRole("dialog", { name: t("screen.reconnectTitle", { name: "Lost" }) });
    expect(within(dialog).queryByRole("button", { name: "Beta" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Free" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(callInputs("team.reconnect")).toEqual([{ projectId: "api", file: ".agents/swarms/Lost.yaml", workspaceId: "w3" }]);
    expect(openPanel).not.toHaveBeenCalled();
  });

  it("a project conflict/warning does not change the card press: it still opens the dashboard once, with warnings above", async () => {
    projects[0] = { ...projects[0]!, titleConflicts: [{ first: ".agents/swarms/Alpha.yaml", second: ".agents/swarms/Other.yaml" }], bindingWarnings: ["/run/binding.json"] };
    show();
    const card = await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    expect(screen.getByText(t("research.workspaceTitleConflict", { first: ".agents/swarms/Alpha.yaml", second: ".agents/swarms/Other.yaml" }))).toBeDefined();
    fireEvent.click(card);
    expect(openPanel.mock.calls).toEqual([["agent-dashboard", "w1"]]);
    expect(openTeamPanel).not.toHaveBeenCalled();
    // Without openPanel the conflict still falls back to settings as before.
    cleanup(); openPanel.mockClear(); openTeamPanel.mockClear();
    show({ openPanel: undefined });
    const settingsCard = await screen.findByRole("button", { name: /^Open swarm settings: Alpha/ });
    fireEvent.click(settingsCard);
    expect(openTeamPanel.mock.calls).toEqual([["w1"]]);
    expect(openPanel).not.toHaveBeenCalled();
  });

  it("Resume, Create swarm and New swarm lead where they led before and never call openPanel", async () => {
    projects = [
      project("shop", { workspaces: [{ id: "w7", title: "Main" }], teams: [swarm("Alpha", "w7")] }),
      project("empty", { name: "Empty", root: "/home/dev/projects/empty" }),
    ];
    drafts = {
      drafts: [
        { target: { workspaceId: "w7" }, projectId: "shop", projectName: "shop", workspace: "Main", teamId: "draft-1", updatedAt: "2026-12-01T00:00:00.000Z" },
        { target: { projectId: "empty" }, projectId: "empty", projectName: "Empty", workspace: "Draft", teamId: "draft-2", updatedAt: "2026-12-01T00:00:00.000Z" },
      ],
      staleDrafts: [], warnings: [],
    };
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    const resumes = screen.getAllByRole("button", { name: t("createDraft.resume") });
    expect(resumes).toHaveLength(2);
    fireEvent.click(resumes[0]!);
    await waitFor(() => expect(openWorkspace).toHaveBeenCalledWith({ workspaceId: "w7" }));
    expect(openTeamPanel).toHaveBeenCalledWith("w7");
    expect(openPanel).not.toHaveBeenCalled();
    expect(openTeamPanel).toHaveBeenCalledTimes(1);
    // Resume of a project draft opens that project's editor (research.read by projectId).
    await act(async () => {});
    fireEvent.click(screen.getAllByRole("button", { name: t("createDraft.resume") })[1]!);
    await waitFor(() => expect(callInputs("research.read")).toContainEqual({ projectId: "empty" }));
    expect(openPanel).not.toHaveBeenCalled();
    // Go back to the project list and use Create swarm on the empty project.
    fireEvent.click(button(t("screen.back")));
    await screen.findByRole("button", { name: t("screen.createSwarmFor", { project: "Empty" }) });
    fireEvent.click(button(t("screen.createSwarmFor", { project: "Empty" })));
    await waitFor(() => expect(callInputs("research.read")).toContainEqual({ projectId: "empty" }));
    expect(openPanel).not.toHaveBeenCalled();
    // New swarm with one project opens that project's editor too (no openPanel).
    cleanup();
    projects = [project("shop", { workspaces: [{ id: "w7", title: "Main" }], teams: [swarm("Alpha", "w7")] })];
    drafts = { drafts: [], staleDrafts: [], warnings: [] };
    calls.length = 0;
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    fireEvent.click(button(t("screen.newTeam")));
    await waitFor(() => expect(callInputs("research.read")).toContainEqual({ projectId: "shop" }));
    expect(openPanel).not.toHaveBeenCalled();
  });
});
