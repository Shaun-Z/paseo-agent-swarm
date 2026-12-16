// @vitest-environment jsdom
/// <reference lib="dom" />
// Verifier tests for UI-S1, written from ui/spec.md version 1.4 (section 4 and acceptance).
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPaseo, mockRpc, mockToastError, renderClient, translate } from "./helpers/render-client";
import { TeamScreen } from "../client/TeamScreen";
import type { KitColors as TeamColors } from "../client/kit/theme";
import { messages } from "../client/i18n";

const colors: TeamColors = {
  surface0: "#ffffff", surface1: "#f7f7f8", surface2: "#f1f1f3", border: "#d9d9de", foreground: "#19191d", foregroundMuted: "#6b6b74",
  accent: "#1f6b45", accentForeground: "#ffffff", statusSuccess: "#187a3c", statusWarning: "#9a5b00", statusDanger: "#b42318",
};
const styles = { colors };
const layout = { compact: false, platform: "web" as const };
type Project = {
  id: string; name: string; root: string; workspaces: { id: string; title: string }[]; teams: {
    file: string; goal?: string; orchestratorWorkspace: string; workspaceId: string | null; roles: number; members: number;
  }[]; errors: string[]; bindingWarnings?: string[]; titleConflicts?: { first: string; second: string }[];
};
const project = (id: string, changes: Partial<Project> = {}): Project => ({
  id, name: id, root: `/home/dev/projects/very/long/company/directory/${id}/subfolder`, workspaces: [], teams: [], errors: [], ...changes,
});
const swarm = (title: string, workspaceId: string | null, changes: Partial<Project["teams"][number]> = {}) => ({
  file: `.agents/swarms/${title}.yaml`, goal: `Goal of ${title}. This is a long enough goal to take two lines on a narrow card.`, orchestratorWorkspace: title, workspaceId, roles: 2, members: 3, ...changes,
});
let projects: Project[] | Error | Promise<Project[]> = [];
let drafts: object = { drafts: [], staleDrafts: [], warnings: [] };
let answers: Record<string, unknown> = {};
let calls: [string, unknown][] = [];
let agents: Record<string, unknown>[] = [];
const setAgents = (list: { id: string; workspaceId: string; status: string; archivedAt?: string | null }[]) => {
  agents = list.map(({ id, workspaceId, status, archivedAt }) => ({
    agent: { id, title: id, workspaceId, status, provider: "test", labels: {}, archivedAt: archivedAt ?? null, createdAt: "", updatedAt: "" },
  }));
};
const openTeamPanel = vi.fn<(workspaceId: string) => void>();
const openPanel = vi.fn<(panel: string, workspaceId: string) => void>();
const openWorkspace = vi.fn<(input: object) => void>();
const openAgent = vi.fn<(input: object) => void>();

beforeEach(() => {
  projects = []; drafts = { drafts: [], staleDrafts: [], warnings: [] }; answers = {}; calls = []; agents = [];
  for (const mock of [openTeamPanel, openPanel, openWorkspace, openAgent]) mock.mockReset();
  mockRpc.mockImplementation(async (name, input) => {
    calls.push([name, input]);
    if (name === "team.projects") {
      if (projects instanceof Error) throw projects;
      return await projects;
    }
    if (name === "research.create-draft.list") return drafts;
    if (name === "research.read") return {
      project: { id: "prj", name: "Project", root: "/project" }, workspace: null, file: null, team: null, teamIdEditable: true,
      profiles: [], bindings: {}, identities: {}, members: [], errors: [], warnings: [],
      spawnPolicy: { autoApprove: false, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: [] }, generatedMembers: [], dismissedHints: [], prompts: {},
    };
    if (name === "research.create-draft.read") return { state: null };
    if (name in answers) { const answer = answers[name]; if (answer instanceof Error) throw answer; return answer; }
    throw new Error(`Unexpected RPC ${name}`);
  });
  mockPaseo.mockReturnValue({
    projects: { subscribe: () => () => {} },
    workspaces: { subscribe: () => () => {}, list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }) },
    agents: { subscribe: () => () => {}, list: async () => ({ entries: agents, pageInfo: { hasMore: false }, subscription: { release: async () => {} } }) },
    providers: { subscribe: () => () => {}, snapshot: async () => ({ entries: [{ provider: "test", enabled: true, status: "ready", modes: [{ id: "auto", label: "Auto" }], models: [{ id: "m", label: "M", isSelectable: true }] }] }) },
    observeEvents: () => ({ subscribe: () => {}, release: () => {} }),
  });
});
const show = () => renderClient(<TeamScreen
  theme={styles} host={{ id: "host", label: "Host" }} layout={layout} params={{}}
  navigation={{ openWorkspace, openAgent } as never} openTeamPanel={openTeamPanel} openPanel={openPanel} />);
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const callsOf = (name: string) => calls.filter(([n]) => n === name).map(([, input]) => input);
const accent = `rgb(31, 107, 69)`;
const primaryCount = () => Array.from(document.querySelectorAll<HTMLElement>('[role="button"], button')).filter(el => getComputedStyle(el).backgroundColor === accent).length;
const openMenu = async (name: string) => { fireEvent.click(button(`More actions for ${name}`)); return screen.findByRole("menu", { name: `More actions for ${name}` }); };
const twoProjects = (): Project[] => [
  project("shop", { workspaces: [{ id: "w1", title: "Alpha" }, { id: "w2", title: "Beta" }], teams: [swarm("Alpha", "w1"), swarm("Beta", "w2", { members: 4, roles: 3 })] }),
  project("api", { workspaces: [{ id: "w3", title: "Gamma" }], teams: [swarm("Gamma", "w3", { members: 2, roles: 1 })] }),
  project("handbook"),
];

describe("4.1 header, state sentence, New swarm and Segmented", () => {
  it("shows the title, state sentence, only one primary New swarm, and tab counts", async () => {
    projects = twoProjects();
    setAgents([{ id: "a", workspaceId: "w1", status: "running" }, { id: "b", workspaceId: "w2", status: "idle" }]);
    show();
    await screen.findByText("3 swarms in 2 projects");
    expect(screen.getByRole("heading", { name: "Agent swarms" })).toBeDefined();
    expect(screen.getAllByRole("button", { name: "New swarm" })).toHaveLength(1);
    expect(primaryCount()).toBe(1);
    expect(screen.getAllByRole("tab").map(el => el.textContent)).toEqual(["Swarms", "All agents 2"]);
  });

  it("starts directly with one project and opens a menu with names and middle-shortened paths with several", async () => {
    projects = [project("only", { teams: [swarm("Solo", "w1")], workspaces: [{ id: "w1", title: "Solo" }] })];
    const one = show();
    await screen.findByRole("button", { name: /^Open dashboard: Solo/ });
    fireEvent.click(button("New swarm"));
    await waitFor(() => expect(callsOf("research.read")).toEqual([{ projectId: "only" }]));
    expect(button(translate("screen.back"))).toBeDefined();
    one.unmount();
    calls = [];
    projects = twoProjects();
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    fireEvent.click(button("New swarm"));
    const menu = await screen.findByRole("menu", { name: translate("screen.chooseProject") });
    const items = within(menu).getAllByRole("menuitem");
    expect(items).toHaveLength(3);
    // Names first, paths shortened in the middle on the second line.
    for (const [index, name] of ["shop", "api", "handbook"].entries()) {
      const text = items[index]!.textContent!;
      const root = twoProjects()[index]!.root;
      expect(text.startsWith(name)).toBe(true);
      expect(text).toContain("…");
      expect(text).not.toContain(root);
      expect(text).toContain(root.slice(-8));
      expect(text).toContain(root.slice(0, 8));
    }
    fireEvent.click(items[1]!);
    await waitFor(() => expect(callsOf("research.read")).toContainEqual({ projectId: "api" }));
  });
});

describe("4.2-4.3 cards: order, content, accessibility, actions, state", () => {
  it("renders one button per card with swarm, project, counts, state and path hint; the menu button is separate", async () => {
    projects = twoProjects();
    setAgents([{ id: "a", workspaceId: "w1", status: "running" }, { id: "b", workspaceId: "w1", status: "running" }, { id: "c", workspaceId: "w1", status: "idle" }, { id: "d", workspaceId: "w2", status: "running" }, { id: "e", workspaceId: "w3", status: "idle" }]);
    show();
    const alpha = await screen.findByRole("button", { name: "Open dashboard: Alpha, shop, 3 members · 2 roles, Working 2" });
    const beta = screen.getByRole("button", { name: "Open dashboard: Beta, shop, 4 members · 3 roles, Working 1" });
    const gamma = screen.getByRole("button", { name: "Open dashboard: Gamma, api, 2 members · 1 role, Idle 1" });
    expect(alpha.getAttribute("title")).toBe(`Open dashboard · ${twoProjects()[0]!.root}`);
    // Order follows projects and their teams.
    const text = document.body.textContent ?? "";
    expect(text.indexOf("Alpha")).toBeLessThan(text.indexOf("Beta"));
    expect(text.indexOf("Beta")).toBeLessThan(text.indexOf("Gamma"));
    const alphaEl = alpha as HTMLElement, betaEl = beta as HTMLElement, gammaEl = gamma as HTMLElement;
    expect(alphaEl.compareDocumentPosition(betaEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(betaEl.compareDocumentPosition(gammaEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Project path visible, middle-shortened, project name kept, goal limited to two lines.
    expect(within(alphaEl).getByText(/^shop · .*…/)).toBeDefined();
    expect(within(gammaEl).getByText(/^api · .*…/)).toBeDefined();
    expect(within(alphaEl).getByText("3 members · 2 roles")).toBeDefined();
    const goal = screen.getByText(/^Goal of Alpha/);
    expect((goal as unknown as { getAttribute(name: string): string | null }).getAttribute("style") ?? "").toContain("line-clamp");
    expect(within(alphaEl).queryByRole("button")).toBeNull();
    const more = button("More actions for Alpha");
    expect(alphaEl.contains(more)).toBe(false);
    fireEvent.click(more);
    await screen.findByRole("menu", { name: "More actions for Alpha" });
    expect(openTeamPanel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("menu-outside"));
    fireEvent.click(alphaEl);
    expect(openPanel.mock.calls).toEqual([["agent-dashboard", "w1"]]);
    expect(openTeamPanel).not.toHaveBeenCalled();
  });

  it("offers only existing panels in the menu and Delete last, with no Feed entry", async () => {
    projects = twoProjects();
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    const menu = await openMenu("Alpha");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map(item => item.textContent)).toEqual(["Open swarm settings", translate("dashboardTitle"), translate("kernelPanel.title"), "Delete swarm"]);
    expect(items.map(item => item.textContent)).not.toContain("Feed");
    expect(items[items.length - 1]!.textContent).toBe("Delete swarm");
    fireEvent.click(items[0]!);
    expect(openTeamPanel).toHaveBeenCalledWith("w1");
    fireEvent.click(within(await openMenu("Alpha")).getByRole("menuitem", { name: translate("dashboardTitle") }));
    fireEvent.click(within(await openMenu("Alpha")).getByRole("menuitem", { name: translate("kernelPanel.title") }));
    expect(openPanel.mock.calls).toEqual([["agent-dashboard", "w1"], ["swarm-kernel", "w1"]]);
    expect(openTeamPanel.mock.calls).toEqual([["w1"]]);
  });

  it("shows the workspace warning badge, old sentence and visible secondary Reconnect on a card without Workspace", async () => {
    projects = [project("api", { workspaces: [{ id: "w2", title: "Beta" }, { id: "w3", title: "Free" }], teams: [swarm("Beta", "w2"), swarm("Lost", null)] })];
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Beta/ });
    expect(screen.queryByRole("button", { name: /^Open dashboard: Lost/ })).toBeNull();
    expect(screen.getByText("workspace not found")).toBeDefined();
    expect(screen.queryByText(/^Working|^Idle|^Awaiting/)).toBeNull();
    const reconnect = button("Reconnect: Lost");
    expect(reconnect).toBeDefined();
    expect(getComputedStyle(reconnect).backgroundColor).not.toBe(accent);
    const menu = await openMenu("Lost");
    expect(within(menu).getAllByRole("menuitem").map(item => item.textContent)).toEqual(["Delete swarm"]);
    fireEvent.click(screen.getByTestId("menu-outside"));
    fireEvent.click(reconnect);
    const dialog = await screen.findByRole("dialog", { name: translate("screen.reconnectTitle", { name: "Lost" }) });
    expect(within(dialog).queryByRole("button", { name: "Beta" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Free" })).toBeDefined();
  });

  it("shows no state badge for a Workspace without live sessions (spec 1.4)", async () => {
    projects = [project("quiet", { workspaces: [{ id: "wq", title: "Quiet" }], teams: [swarm("Quiet", "wq", { members: 2, roles: 1 })] })];
    setAgents([]);
    show();
    const card = await screen.findByRole("button", { name: "Open dashboard: Quiet, quiet, 2 members · 1 role" });
    expect(within(card).queryByText(/^(Awaiting|Working|Idle)\b/)).toBeNull();
    expect(card.textContent).not.toMatch(/Awaiting|Working|Idle/);
  });

  it("counts working state only from sessions of that Workspace and asks no RPC per card", async () => {
    projects = twoProjects();
    setAgents([
      { id: "a", workspaceId: "w1", status: "running" }, { id: "b", workspaceId: "w1", status: "running" },
      { id: "c", workspaceId: "w2", status: "error" }, { id: "d", workspaceId: "w3", status: "idle" },
      { id: "old", workspaceId: "w1", status: "running", archivedAt: "2026-01-01" },
    ]);
    show();
    await screen.findByRole("button", { name: "Open dashboard: Alpha, shop, 3 members · 2 roles, Working 2" });
    expect(screen.getByRole("button", { name: "Open dashboard: Beta, shop, 4 members · 3 roles, Awaiting 1" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Open dashboard: Gamma, api, 2 members · 1 role, Idle 1" })).toBeDefined();
    expect(calls.filter(([name]) => name === "research.read")).toHaveLength(0);
    expect(new Set(calls.map(([name]) => name))).toEqual(new Set(["team.projects", "research.create-draft.list"]));
    expect(screen.queryByText(/Outage|needs you/i)).toBeNull();
  });
});

describe("4.9 empty states and loading/failure", () => {
  it("shows no EmptyState while loading and only the error after a failed load", async () => {
    let resolve: (value: Project[]) => void = () => {};
    projects = new Promise<Project[]>(r => { resolve = r; });
    const view = show();
    expect(screen.getByText(translate("loading"))).toBeDefined();
    expect(screen.queryByText(translate("screen.noProjects"))).toBeNull();
    expect(screen.queryByText(translate("screen.noTeams"))).toBeNull();
    expect(screen.queryByRole("button", { name: translate("screen.newTeam") })).toBeNull();
    view.unmount();
    projects = new Error("Offline");
    show();
    expect(await screen.findByText("Error: Offline")).toBeDefined();
    expect(screen.queryByText(translate("screen.noProjects"))).toBeNull();
    expect(screen.queryByText(translate("screen.noTeams"))).toBeNull();
    expect(screen.queryByRole("button", { name: translate("screen.newTeam") })).toBeNull();
    resolve([]);
  });

  it("with no project: EmptyState without a button and no New swarm in the header", async () => {
    projects = [];
    show();
    expect(await screen.findByText(translate("screen.noProjects"))).toBeDefined();
    expect(screen.getByText(translate("screen.noProjectsHint")).textContent).toContain("Paseo");
    expect(screen.queryByRole("button", { name: translate("screen.newTeam") })).toBeNull();
    expect(primaryCount()).toBe(0);
  });

  it("with projects but no swarm: EmptyState owns the primary New swarm, and Continue and projects come below it", async () => {
    projects = [project("shop", { root: "/home/dev/projects/shop" })];
    drafts = {
      drafts: [{ target: { projectId: "shop" }, projectId: "shop", projectName: "shop", workspace: "", teamId: "draft-1", updatedAt: new Date().toISOString() }],
      staleDrafts: [], warnings: [],
    };
    show();
    expect(await screen.findByText(translate("screen.noTeams"))).toBeDefined();
    expect(screen.getByText(translate("screen.intro"))).toBeDefined();
    expect(screen.getAllByRole("button", { name: translate("screen.newTeam") })).toHaveLength(1);
    expect(primaryCount()).toBe(1);
    const text = document.body.textContent ?? "";
    const empty = text.indexOf(translate("screen.noTeams"));
    const cont = text.indexOf(translate("createDraft.title"));
    const projectsTitle = text.indexOf(translate("screen.emptyProjects"));
    expect(empty).toBeGreaterThanOrEqual(0);
    // Spec 1.4: Continue is the nearer next step and stands above EmptyState; projects stand below.
    expect(cont).toBeGreaterThanOrEqual(0);
    expect(cont).toBeLessThan(empty);
    expect(projectsTitle).toBeGreaterThan(empty);
    const create = screen.getByRole("button", { name: translate("screen.createSwarmFor", { project: "shop" }) });
    expect(create).toBeDefined();
    expect(getComputedStyle(screen.getByRole("button", { name: translate("createDraft.resume") })).backgroundColor).not.toBe(accent);
    expect(getComputedStyle(create).backgroundColor).not.toBe(accent);
  });

  it("with a project error and no swarm: no EmptyState; Notices, header New swarm and projects instead", async () => {
    projects = [project("shop", { errors: ["swarm.yaml: unknown role"] })];
    show();
    expect(await screen.findByText("swarm.yaml: unknown role")).toBeDefined();
    expect(screen.queryByText(translate("screen.noTeams"))).toBeNull();
    expect(screen.queryByText(translate("screen.intro"))).toBeNull();
    expect(screen.getAllByRole("button", { name: translate("screen.newTeam") })).toHaveLength(1);
    expect(primaryCount()).toBe(1);
    expect(screen.getByText(translate("screen.emptyProjects"))).toBeDefined();
    expect(screen.getByRole("button", { name: translate("screen.createSwarmFor", { project: "shop" }) })).toBeDefined();
  });
});

describe("4.6-4.8 notices, drafts, discard and projects without a swarm", () => {
  it("shows problems and broken drafts as selectable Notices above the grid, naming the project", async () => {
    projects = twoProjects();
    Object.assign(projects[1]!, {
      errors: ["bad.yaml: unknown role"], bindingWarnings: ["/run/binding.json"], titleConflicts: [{ first: "a.yaml", second: "b.yaml" }],
    });
    drafts = { drafts: [], staleDrafts: [], warnings: [{ projectId: "shop", path: "/drafts/record.json", message: "Unexpected end" }] };
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    const text = document.body.textContent ?? "";
    const cardPos = text.indexOf("Goal of Alpha");
    for (const part of ["bad.yaml: unknown role", "/run/binding.json", "/drafts/record.json", "Unexpected end", "shop", "api"]) {
      expect(text.indexOf(part), part).toBeGreaterThanOrEqual(0);
      expect(text.indexOf(part), part).toBeLessThan(cardPos);
    }
    for (const part of ["bad.yaml: unknown role", "/run/binding.json", "/drafts/record.json", "Unexpected end"]) {
      const el = screen.getByText(part.includes("Unexpected") ? /Unexpected end/ : new RegExp(part));
      expect(el.className).toContain("userSelect");
      expect(getComputedStyle(el).userSelect === "text" || el.className.includes("userSelect")).toBe(true);
      expect((el as unknown as { getAttribute(name: string): string | null }).getAttribute("style") ?? "").not.toContain("line-clamp");
      expect(el.textContent).toContain(part);
    }
    expect(screen.getAllByRole("alert").length).toBeGreaterThanOrEqual(4);
  });

  it("lists Continue rows with secondary Resume and stale drafts with secondary Discard that asks once", async () => {
    projects = [project("shop", { workspaces: [{ id: "w7", title: "Main" }], teams: [swarm("Alpha", "w7")] })];
    drafts = {
      drafts: [{ target: { workspaceId: "w7" }, projectId: "shop", projectName: "shop", workspace: "Main", teamId: "draft-1", updatedAt: "2026-12-01T00:00:00.000Z" }],
      staleDrafts: [{ projectId: "shop", projectName: "shop", workspaceId: "w9", updatedAt: "2026-12-01T00:00:00.000Z" }],
      warnings: [],
    };
    answers["research.create-draft.discard"] = { ok: true };
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    const text = document.body.textContent ?? "";
    expect(text.indexOf(translate("createDraft.title"))).toBeLessThan(text.indexOf("Goal of Alpha"));
    const resume = button(translate("createDraft.resume"));
    expect(getComputedStyle(resume).backgroundColor).not.toBe(accent);
    fireEvent.click(resume);
    await waitFor(() => expect(openWorkspace).toHaveBeenCalledWith({ workspaceId: "w7" }));
    expect(openTeamPanel).toHaveBeenCalledWith("w7");
    const discard = button(translate("createDraft.discard"));
    expect(getComputedStyle(discard).backgroundColor).not.toBe(accent);
    fireEvent.click(discard);
    let dialog = await screen.findByRole("dialog", { name: translate("createDraft.discardTitle") });
    expect(callsOf("research.create-draft.discard")).toEqual([]);
    expect(dialog.textContent).toContain("shop");
    expect(dialog.textContent).toContain("w9");
    fireEvent.click(within(dialog).getByRole("button", { name: translate("review.cancel") }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(callsOf("research.create-draft.discard")).toEqual([]);
    fireEvent.click(button(translate("createDraft.discard")));
    dialog = await screen.findByRole("dialog", { name: translate("createDraft.discardTitle") });
    fireEvent.click(within(dialog).getByRole("button", { name: translate("createDraft.discard") }));
    await waitFor(() => expect(callsOf("research.create-draft.discard")).toEqual([{ projectId: "shop", workspaceId: "w9" }]));
    expect(within(dialog).queryByRole("menu")).toBeNull();
  });

  it("folds projects without a swarm from six on, keeps the project path selectable, and opens Create swarm for that project", async () => {
    projects = [project("shop", { workspaces: [{ id: "w1", title: "Alpha" }], teams: [swarm("Alpha", "w1")] }), ...Array.from({ length: 6 }, (_, i) => project(`empty-${i}`, { root: `/home/dev/projects/empty-${i}`, name: `Empty ${i}` }))];
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    expect(screen.getAllByRole("button", { name: /^Create swarm/ })).toHaveLength(5);
    fireEvent.click(button(translate("screen.showAll", { count: 6 })));
    expect(screen.getAllByRole("button", { name: /^Create swarm/ })).toHaveLength(6);
    expect(screen.getByText("/home/dev/projects/empty-5")).toBeDefined();
    const create = button(translate("screen.createSwarmFor", { project: "Empty 5" }));
    expect(getComputedStyle(create).backgroundColor).not.toBe(accent);
    fireEvent.click(create);
    await waitFor(() => expect(callsOf("research.read")).toContainEqual({ projectId: "empty-5" }));
  });
});

describe("4.5 delete dialog: content order, defaults, RPC and disabled rules", () => {
  const preview = {
    sessions: { count: 3, memberIds: ["a", "b", "c"] }, configPaths: ["one.yaml", "two.yaml"], recordPaths: ["state/"], externalPaths: ["docs/p.md"],
    remainingPackagePaths: ["notes.md"], workspaces: [
      { id: "w1", title: "Alpha", otherAgentCount: 2, available: true },
      { id: "w9", title: "Gone", otherAgentCount: 0, available: false, reason: "archived" },
    ],
  };
  it("opens from the menu, shows the preview in spec order, hides lists until expanded, and sends the unchanged request", async () => {
    projects = twoProjects();
    answers["team.delete-preview"] = preview;
    answers["team.delete"] = { files: [".agents/swarms/Alpha.yaml"], archived: 3, failures: [], fileFailures: [], deletedPaths: [], keptRecordPaths: [], workspaceResults: [] };
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    fireEvent.click(within(await openMenu("Alpha")).getByRole("menuitem", { name: "Delete swarm" }));
    const dialog = await screen.findByRole("dialog", { name: translate("screen.deleteTitle", { name: "Alpha" }) });
    await waitFor(() => expect(callsOf("team.delete-preview")).toEqual([{ projectId: "shop", file: ".agents/swarms/Alpha.yaml" }]));
    expect(callsOf("team.delete")).toEqual([]);
    expect(within(dialog).queryByRole("button", { name: /^More actions/ })).toBeNull();
    expect(within(dialog).queryByRole("menu")).toBeNull();
    await within(dialog).findByText(translate("screen.deleteSessions", { count: 3 }));
    const order = [
      translate("screen.deleteSessions", { count: 3 }), translate("screen.deleteKeepRecords"), translate("screen.deleteRecordsKept"),
      translate("screen.deleteArchiveWorkspace"), translate("screen.deleteWorkspaceStays"),
      translate("screen.deleteWorkspaceWarning", { workspace: "Alpha", count: 2 }),
      translate("screen.deleteWorkspaceSkipped", { workspace: "Gone" }), translate("screen.deleteConfigs"), translate("screen.deleteRecords"),
      translate("screen.deleteExternalFiles"), translate("swarmPackage.remains"), translate("review.cancel"), translate("screen.deleteNamed", { name: "Alpha" }),
    ];
    const text = dialog.textContent ?? "";
    const indices = order.map(part => text.indexOf(part));
    expect(indices).not.toContain(-1);
    expect(indices).toEqual([...indices].sort((a, b) => a - b));
    // Folded lists: rows with counts, paths hidden until expanded; warnings are visible immediately.
    expect(within(dialog).queryByText("one.yaml")).toBeNull();
    expect(within(dialog).queryByText("docs/p.md")).toBeNull();
    expect(within(dialog).getByText(translate("screen.deleteWorkspaceWarning", { workspace: "Alpha", count: 2 }))).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: `${translate("screen.deleteConfigs")}, 2` }));
    expect(within(dialog).getByText("one.yaml")).toBeDefined();
    expect(within(dialog).getByText("two.yaml")).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: `${translate("screen.deleteExternalFiles")}, 1` }));
    expect(within(dialog).getByText("docs/p.md")).toBeDefined();
    const keep = within(dialog).getByRole("switch", { name: translate("screen.deleteKeepRecords") });
    const archive = within(dialog).getByRole("switch", { name: translate("screen.deleteArchiveWorkspace") });
    expect(keep.getAttribute("aria-checked")).toBe("true");
    expect(archive.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(keep);
    fireEvent.click(archive);
    expect(within(dialog).getByText(translate("screen.deleteRecordsRemoved"))).toBeDefined();
    expect(within(dialog).getByText(new RegExp(translate("screen.deleteWorkspaceNoRollback").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeDefined();
    const final = within(dialog).getByRole("button", { name: "Delete Alpha" });
    expect(getComputedStyle(final).backgroundColor).toBe("rgb(180, 35, 24)");
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
    fireEvent.click(final);
    await waitFor(() => expect(callsOf("team.delete")).toEqual([{ projectId: "shop", file: ".agents/swarms/Alpha.yaml", keepRecords: false, archiveWorkspace: true }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("names the project and its full root path in Delete and Reconnect, and sends the right projectId for two swarms with the same name and file", async () => {
    const same = (id: string, workspaceId: string | null, workspaces: Project["workspaces"]) => project(id, {
      name: `Project ${id}`, root: `/home/dev/places/${id}/full/path`, workspaces,
      teams: [{ file: ".agents/swarms/Same.yaml", goal: `Goal ${id}`, orchestratorWorkspace: "Same", workspaceId, roles: 1, members: 2 }],
    });
    projects = [same("one", "w1", [{ id: "w1", title: "Work one" }]), same("two", "w2", [{ id: "w2", title: "Work two" }])];
    answers["team.delete-preview"] = { ...preview, workspaces: [] };
    answers["team.delete"] = { files: [], archived: 0, failures: [], fileFailures: [], deletedPaths: [], keptRecordPaths: [], workspaceResults: [] };
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Same, Project one/ });
    const menus = screen.getAllByRole("button", { name: "More actions for Same" });
    expect(menus).toHaveLength(2);
    fireEvent.click(menus[1]!);
    const menu = await screen.findByRole("menu", { name: "More actions for Same" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete swarm" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Project two");
    expect(dialog.textContent).toContain("/home/dev/places/two/full/path");
    expect(dialog.textContent).not.toContain("Project one");
    expect(within(dialog).getByText("Project two").className).toContain("userSelect");
    expect(within(dialog).getByText("/home/dev/places/two/full/path").className).toContain("userSelect");
    await waitFor(() => expect(callsOf("team.delete-preview")).toEqual([{ projectId: "two", file: ".agents/swarms/Same.yaml" }]));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Delete Same" }).getAttribute("aria-disabled")).not.toBe("true"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete Same" }));
    await waitFor(() => expect(callsOf("team.delete")).toEqual([{ projectId: "two", file: ".agents/swarms/Same.yaml", keepRecords: true, archiveWorkspace: false }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Reconnect with the same nameless-workspace swarm name/file in two projects.
    projects = [same("one", null, [{ id: "f1", title: "Free one" }]), same("two", null, [{ id: "f2", title: "Free two" }])];
    answers["team.reconnect"] = { ok: true, errors: [] };
    const view = show();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Reconnect: Same" })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole("button", { name: "Reconnect: Same" })[1]!);
    const reconnect = await screen.findByRole("dialog");
    expect(reconnect.textContent).toContain("Project two");
    expect(reconnect.textContent).toContain("/home/dev/places/two/full/path");
    expect(reconnect.textContent).not.toContain("Project one");
    expect(within(reconnect).getByText("Project two").className).toContain("userSelect");
    expect(within(reconnect).getByText("/home/dev/places/two/full/path").className).toContain("userSelect");
    expect(within(reconnect).queryByRole("button", { name: "Free one" })).toBeNull();
    fireEvent.click(within(reconnect).getByRole("button", { name: "Free two" }));
    await waitFor(() => expect(callsOf("team.reconnect")).toEqual([{ projectId: "two", file: ".agents/swarms/Same.yaml", workspaceId: "f2" }]));
    view.unmount();
  });

  it("keeps the final button disabled while previewing or after a preview error, and disables archive without workspaces", async () => {
    projects = twoProjects();
    let resolvePreview: (value: unknown) => void = () => {};
    const pending = new Promise(resolve => { resolvePreview = resolve; });
    answers["team.delete-preview"] = pending;
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    fireEvent.click(within(await openMenu("Alpha")).getByRole("menuitem", { name: "Delete swarm" }));
    const dialog = await screen.findByRole("dialog");
    const final = within(dialog).getByRole("button", { name: "Delete Alpha" });
    expect(final.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(final);
    expect(callsOf("team.delete")).toEqual([]);
    resolvePreview({ ...preview, workspaces: [] });
    await waitFor(() => expect(final.getAttribute("aria-disabled")).not.toBe("true"));
    expect(within(dialog).getByRole("switch", { name: translate("screen.deleteArchiveWorkspace") }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: translate("review.cancel") }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    answers["team.delete-preview"] = new Error("Unreadable");
    fireEvent.click(within(await openMenu("Alpha")).getByRole("menuitem", { name: "Delete swarm" }));
    const failed = await screen.findByRole("dialog");
    expect(await within(failed).findByText("Error: Unreadable")).toBeDefined();
    expect(within(failed).getByRole("button", { name: "Delete Alpha" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("disables both switches and Cancel while deleting, and keeps the toasts of today", async () => {
    projects = twoProjects();
    answers["team.delete-preview"] = preview;
    let resolveDelete: (value: unknown) => void = () => {};
    answers["team.delete"] = new Promise(resolve => { resolveDelete = resolve; });
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    fireEvent.click(within(await openMenu("Alpha")).getByRole("menuitem", { name: "Delete swarm" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Delete Alpha" }).getAttribute("aria-disabled")).not.toBe("true"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete Alpha" }));
    await waitFor(() => expect(within(dialog).getByRole("switch", { name: translate("screen.deleteKeepRecords") }).getAttribute("aria-disabled")).toBe("true"));
    expect(within(dialog).getByRole("switch", { name: translate("screen.deleteArchiveWorkspace") }).getAttribute("aria-disabled")).toBe("true");
    expect(within(dialog).getByRole("button", { name: translate("review.cancel") }).getAttribute("aria-disabled")).toBe("true");
    expect(within(dialog).getByRole("button", { name: "Delete Alpha" }).getAttribute("aria-disabled")).toBe("true");
    resolveDelete({
      files: [], archived: 3, failures: ["a failed"], fileFailures: ["file failed"], deletedPaths: [], keptRecordPaths: [],
      workspaceResults: [{ workspaceId: "w1", title: "Alpha", status: "failed", reason: "busy" }, { workspaceId: "w2", title: "Beta", status: "skipped" }],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mockToastError).toHaveBeenCalledWith(translate("screen.deleteFailed", { failure: "a failed" }));
    expect(mockToastError).toHaveBeenCalledWith(translate("screen.deleteFileFailed", { failure: "file failed" }));
    expect(mockToastError).toHaveBeenCalledWith(translate("screen.deleteWorkspaceFailed", { workspace: "Alpha", reason: "busy" }));
    expect(mockToastError.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});

describe("4.5 reconnect dialog: requests, defaults and disabled rules", () => {
  const reconnectProjects = () => [project("api", { workspaces: [{ id: "w2", title: "Beta" }, { id: "w3", title: "Free" }], teams: [swarm("Beta", "w2"), swarm("Lost", null)] })];
  it("offers unoccupied Workspaces and Start in new workspace, sends exact RPCs, closes on success", async () => {
    projects = reconnectProjects();
    answers["team.reconnect"] = { ok: true, errors: [] };
    answers["team.restore"] = { workspaceId: "w9", workspace: "New", orchestratorAgentId: "a", file: ".agents/swarms/Lost.yaml" };
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Beta/ });
    fireEvent.click(button("Reconnect: Lost"));
    let dialog = await screen.findByRole("dialog", { name: translate("screen.reconnectTitle", { name: "Lost" }) });
    expect(within(dialog).queryByRole("button", { name: "Beta" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Free" })).toBeDefined();
    expect(within(dialog).queryByRole("menu")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: translate("review.cancel") }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(callsOf("team.reconnect")).toEqual([]);
    expect(callsOf("team.restore")).toEqual([]);
    fireEvent.click(button("Reconnect: Lost"));
    dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Free" }));
    await waitFor(() => expect(callsOf("team.reconnect")).toEqual([{ projectId: "api", file: ".agents/swarms/Lost.yaml", workspaceId: "w3" }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(button("Reconnect: Lost"));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: translate("screen.startNewWorkspace") }));
    await waitFor(() => expect(callsOf("team.restore")).toEqual([{ projectId: "api", file: ".agents/swarms/Lost.yaml" }]));
    await waitFor(() => expect(openWorkspace).toHaveBeenCalledWith({ workspaceId: "w9" }));
    expect(openTeamPanel).toHaveBeenCalledWith("w9");
  });

  it("disables rows and Cancel while busy, and shows the error without closing", async () => {
    projects = reconnectProjects();
    let resolveReconnect: (value: unknown) => void = () => {};
    answers["team.reconnect"] = new Promise(resolve => { resolveReconnect = resolve; });
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Beta/ });
    fireEvent.click(button("Reconnect: Lost"));
    let dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Free" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Free" }).getAttribute("aria-disabled")).toBe("true"));
    expect(within(dialog).getByRole("button", { name: translate("screen.startNewWorkspace") }).getAttribute("aria-disabled")).toBe("true");
    expect(within(dialog).getByRole("button", { name: translate("review.cancel") }).getAttribute("aria-disabled")).toBe("true");
    resolveReconnect({ ok: false, errors: ["No Workspace"] });
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("No Workspace"));
    expect(screen.getByRole("dialog")).toBeDefined();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: translate("review.cancel") }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    answers["team.restore"] = new Error("No room");
    fireEvent.click(button("Reconnect: Lost"));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: translate("screen.startNewWorkspace") }));
    expect(await within(dialog).findByText("Error: No room")).toBeDefined();
    expect(mockToastError).toHaveBeenCalledWith("Error: No room");
  });

  it("says when there is no Workspace to pick", async () => {
    projects = [project("api", { workspaces: [], teams: [swarm("Lost", null)] })];
    show();
    await screen.findByRole("button", { name: "Reconnect: Lost" });
    fireEvent.click(button("Reconnect: Lost"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(translate("screen.noWorkspaceToPick"))).toBeDefined();
    expect(within(dialog).getByRole("button", { name: translate("screen.startNewWorkspace") })).toBeDefined();
  });
});

describe("4.10 All agents keeps its filter counts and controls, with the new styles", () => {
  it("shows filter counts, density menu, Show closed switch, and no matching text", async () => {
    projects = twoProjects();
    setAgents([{ id: "a", workspaceId: "w1", status: "running" }, { id: "b", workspaceId: "w1", status: "running" }, { id: "c", workspaceId: "w2", status: "idle" }]);
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    fireEvent.click(screen.getByRole("tab", { name: /^All agents/ }));
    await waitFor(() => expect(screen.getAllByRole("tab").map(el => el.textContent)).toEqual(["Swarms", "All agents 3", "All 3", "Working 2", "Awaiting 0", "Idle 1"]));
    expect(screen.getByText("shop")).toBeDefined();
    expect(screen.getByText(/^\/home\/dev\/projects\/very\/long/)).toBeDefined();
    fireEvent.click(button(`${translate("density.label")}: ${translate("density.normal")}`));
    expect((await screen.findAllByRole("menuitemradio")).map(el => el.textContent)).toEqual(["Brief", "Normal", "Detailed"]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Detailed" }));
    expect(button(`${translate("density.label")}: ${translate("density.detailed")}`)).toBeDefined();
    const sw = screen.getByRole("switch", { name: translate("showClosed") });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(sw);
    expect(screen.getByRole("switch", { name: translate("showClosed") }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: /^Idle/ }));
    await waitFor(() => expect(screen.getByText("shop")).toBeDefined());
  });

  it("keeps all agents section cards under the new styles without changing inner agent drawing in this slice", async () => {
    projects = twoProjects();
    setAgents([{ id: "a", workspaceId: "w1", status: "running" }]);
    show();
    await screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
    fireEvent.click(screen.getByRole("tab", { name: /^All agents/ }));
    await screen.findByText("shop");
    expect(primaryCount()).toBe(1); // header New swarm remains the only primary
  });
});
