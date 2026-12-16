// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
// Register plugin/client mocks before product components.
import { mockPaseo, mockRpc, mockToastError, renderClient, translate } from "./helpers/render-client";
import { shortenMiddle } from "../client/kit/text";
import { TeamScreen } from "../client/TeamScreen";
import type { KitColors as TeamColors } from "../client/kit/theme";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const textOf = (element: unknown) => (element as { textContent: string }).textContent;
type Project = { id: string; name: string; root: string; workspaces: { id: string; title: string }[]; teams: object[]; errors: string[]; bindingWarnings?: string[]; titleConflicts?: { first: string; second: string }[] };
const project = (id: string, changes: Partial<Project> = {}): Project => ({ id, name: id, root: `/home/dev/projects/some/deep/folder/of/this/host/${id}`, workspaces: [], teams: [], errors: [], ...changes });
const swarm = (title: string, workspaceId: string | null) => ({ file: `.agents/swarms/${title}.yaml`, goal: `Goal of ${title}`, orchestratorWorkspace: title, workspaceId, roles: 2, members: 3 });
const two = () => [
  project("shop", { workspaces: [{ id: "w1", title: "Alpha" }], teams: [swarm("Alpha", "w1")] }),
  project("api", { workspaces: [{ id: "w2", title: "Beta" }, { id: "w3", title: "Free" }], teams: [swarm("Beta", "w2"), swarm("Lost", null)] }),
];
let projects: Project[] | Error, drafts: object, calls: [string, unknown][];
const answers: Record<string, unknown> = {};

beforeEach(() => {
  projects = two(); drafts = { drafts: [], staleDrafts: [], warnings: [] }; calls = [];
  for (const name of Object.keys(answers)) delete answers[name];
  mockRpc.mockImplementation(async (name, input) => {
    calls.push([name, input]);
    if (name === "team.projects") { if (projects instanceof Error) throw projects; return projects; }
    if (name === "research.create-draft.list") return drafts;
    if (name in answers) { const answer = answers[name]; if (answer instanceof Error) throw answer; return answer; }
    throw new Error(`Unexpected RPC ${name}`);
  });
  const agent = (id: string, workspaceId: string, status: string) => ({ agent: { id, workspaceId, status, title: id, provider: "test", labels: {}, createdAt: "", updatedAt: "" } });
  const list = async () => ({ entries: [agent("a", "w1", "running"), agent("b", "w1", "running"), agent("c", "w2", "idle")], pageInfo: { hasMore: false }, subscription: { release: async () => {} } });
  mockPaseo.mockReturnValue({
    projects: { subscribe: () => () => {} }, agents: { subscribe: () => () => {}, list }, workspaces: { subscribe: () => () => {}, list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }) },
    providers: { subscribe: () => () => {}, snapshot: async () => ({ entries: [] }) }, observeEvents: () => ({ subscribe: () => {}, release: () => {} }),
  });
});
const openTeamPanel = vi.fn<(id: string) => void>(), openPanel = vi.fn<(panel: string, id: string) => void>(), openWorkspace = vi.fn<(target: object) => void>();
const show = (more: object = {}) => {
  for (const mock of [openTeamPanel, openPanel, openWorkspace]) mock.mockReset();
  return renderClient(<TeamScreen theme={{ colors }} host={{ id: "host", label: "Host" }} layout={{ compact: false, platform: "web" }} params={{}} navigation={{ openWorkspace, openAgent: () => {} } as never} openTeamPanel={openTeamPanel} openPanel={openPanel} {...more} />);
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const loaded = () => screen.findByRole("button", { name: /^Open dashboard: Alpha/ });
const openMenu = async (name: string) => { fireEvent.click(button(`More actions for ${name}`)); return screen.findByRole("menu", { name: `More actions for ${name}` }); };
const sent = (name: string) => calls.filter(call => call[0] === name).map(call => call[1]);

describe("Agent swarms: cards", () => {
  it("opens the dashboard from the card and says swarm, project and state", async () => {
    show();
    const card = await loaded();
    await waitFor(() => expect(button("Open dashboard: Alpha, shop, 3 members · 2 roles, Working 2")).toBeDefined());
    expect((card as unknown as { getAttribute(name: string): string }).getAttribute("title")).toBe("Open dashboard · /home/dev/projects/some/deep/folder/of/this/host/shop");
    expect(within(card).queryByRole("button")).toBeNull();
    fireEvent.click(card);
    expect(openPanel.mock.calls).toEqual([["agent-dashboard", "w1"]]);
    expect(openTeamPanel).not.toHaveBeenCalled();
    expect(screen.getByText("3 swarms in 2 projects")).toBeDefined();
  });
  it("opens the settings from the card, and says so, where panels cannot be opened", async () => {
    show({ openPanel: undefined });
    const card = await screen.findByRole("button", { name: /^Open swarm settings: Alpha/ });
    expect((card as unknown as { getAttribute(name: string): string }).getAttribute("title")).toMatch(/^Open swarm settings · /);
    fireEvent.click(card);
    expect(openTeamPanel.mock.calls).toEqual([["w1"]]);
  });
  it("offers the panels of the Workspace in the menu, and Delete last", async () => {
    show();
    await loaded();
    const menu = await openMenu("Alpha");
    expect(openTeamPanel).not.toHaveBeenCalled();
    expect(within(menu).getAllByRole("menuitem").map(textOf)).toEqual(["Open swarm settings", translate("dashboardTitle"), translate("kernelPanel.title"), "Delete swarm"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Open swarm settings" }));
    fireEvent.click(within(await openMenu("Beta")).getByRole("menuitem", { name: translate("dashboardTitle") }));
    fireEvent.click(within(await openMenu("Beta")).getByRole("menuitem", { name: translate("kernelPanel.title") }));
    expect(openTeamPanel.mock.calls).toEqual([["w1"]]);
    expect(openPanel.mock.calls).toEqual([["agent-dashboard", "w2"], ["swarm-kernel", "w2"]]);
  });
  it("shows Reconnect on the card without a Workspace and sends the choice", async () => {
    answers["team.reconnect"] = { ok: true, errors: [] };
    show();
    await loaded();
    expect(screen.queryByRole("button", { name: /^Open dashboard: Lost/ })).toBeNull();
    expect(within(await openMenu("Lost")).getAllByRole("menuitem").map(textOf)).toEqual(["Delete swarm"]);
    fireEvent.click(screen.getByTestId("menu-outside"));
    fireEvent.click(button("Reconnect: Lost"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("button", { name: "Beta" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Free" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent("team.reconnect")).toEqual([{ projectId: "api", file: ".agents/swarms/Lost.yaml", workspaceId: "w3" }]);
  });
  it("keeps the reconnect dialog open with the error when a new Workspace fails", async () => {
    answers["team.restore"] = new Error("No room");
    show();
    await loaded();
    fireEvent.click(button("Reconnect: Lost"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: translate("screen.startNewWorkspace") }));
    expect(await within(dialog).findByText("Error: No room")).toBeDefined();
    expect(mockToastError).toHaveBeenCalledWith("Error: No room");
    expect(sent("team.restore")).toEqual([{ projectId: "api", file: ".agents/swarms/Lost.yaml" }]);
  });
});

describe("Agent swarms: all agents", () => {
  it("keeps the filter, the density and the switch for closed agents", async () => {
    show();
    await loaded();
    fireEvent.click(screen.getByRole("tab", { name: /^All agents/ }));
    expect(screen.getAllByRole("tab").map(textOf)).toEqual(["Swarms", "All agents 3", "All 3", "Working 2", "Awaiting 0", "Idle 1"]);
    fireEvent.click(button("Density: Normal"));
    expect((await screen.findAllByRole("menuitemradio")).map(textOf)).toEqual(["Brief", "Normal", "Detailed"]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Detailed" }));
    expect(button("Density: Detailed")).toBeDefined();
    fireEvent.click(screen.getByRole("switch", { name: "Show closed", checked: false }));
    expect(screen.getByRole("switch", { name: "Show closed", checked: true })).toBeDefined();
    expect(button("Density: Detailed")).toBeDefined();
  });
});

describe("Agent swarms: delete", () => {
  const preview = { sessions: { count: 3, memberIds: ["a", "b", "c"] }, configPaths: ["one.yaml"], recordPaths: ["state/"], externalPaths: ["docs/p.md"], remainingPackagePaths: ["notes.md"],
    workspaces: [{ id: "w1", title: "Alpha", otherAgentCount: 2, available: true }, { id: "w9", title: "Gone", otherAgentCount: 0, available: false, reason: "archived" }] };
  it("shows sessions, switches, warnings and then the folded lists, and names the swarm", async () => {
    answers["team.delete-preview"] = preview;
    show();
    await loaded();
    fireEvent.click(within(await openMenu("Alpha")).getByRole("menuitem", { name: "Delete swarm" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete “Alpha”?" });
    await within(dialog).findByText("Member sessions to archive (3)");
    const text = textOf(dialog), at = ["Member sessions to archive (3)", "Keep development records", "Also archive Workspace", translate("screen.deleteWorkspaceWarning", { workspace: "Alpha", count: 2 }), translate("screen.deleteWorkspaceSkipped", { workspace: "Gone" }), "archived", translate("screen.deleteConfigs"), translate("screen.deleteRecords"), translate("screen.deleteExternalFiles"), translate("swarmPackage.remains"), "Cancel", "Delete Alpha"].map(part => text.indexOf(part));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(within(dialog).queryByText("one.yaml")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: `${translate("screen.deleteConfigs")}, 1` }));
    expect(within(dialog).getByText("one.yaml")).toBeDefined();
    expect(sent("team.delete")).toEqual([]);
  });
  it("names the project when two projects have the same swarm, and asks for that one", async () => {
    projects = [project("shop", { teams: [swarm("Same", null)] }), project("api", { workspaces: [{ id: "w3", title: "Free" }], teams: [swarm("Same", null)] })];
    Object.assign(answers, { "team.delete-preview": { ...preview, workspaces: [] }, "team.delete": { files: [], archived: 0, failures: [], fileFailures: [], deletedPaths: [], keptRecordPaths: [], workspaceResults: [] }, "team.reconnect": { ok: true, errors: [] } });
    show();
    fireEvent.click((await screen.findAllByRole("button", { name: "Reconnect: Same" }))[1]!);
    let dialog = await screen.findByRole("dialog");
    for (const text of ["api", project("api").root]) expect(within(dialog).getByText(text)).toBeDefined();
    expect(within(dialog).queryByText("shop")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Free" }));
    await waitFor(() => expect(sent("team.reconnect")).toEqual([{ projectId: "api", file: ".agents/swarms/Same.yaml", workspaceId: "w3" }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getAllByRole("button", { name: "More actions for Same" })[1]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete swarm" }));
    dialog = await screen.findByRole("dialog");
    for (const text of ["api", project("api").root]) expect(within(dialog).getByText(text)).toBeDefined();
    expect(within(dialog).queryByText("shop")).toBeNull();
    await within(dialog).findByText("Member sessions to archive (3)");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete Same" }));
    await waitFor(() => expect(sent("team.delete")).toEqual([{ projectId: "api", file: ".agents/swarms/Same.yaml", keepRecords: true, archiveWorkspace: false }]));
    expect(sent("team.delete-preview")[0]).toEqual({ projectId: "api", file: ".agents/swarms/Same.yaml" });
    expect(sent("team.delete-preview").filter(input => (input as { projectId: string }).projectId !== "api")).toEqual([]);
  });
  it("cannot delete without a preview", async () => {
    answers["team.delete-preview"] = new Error("Unreadable");
    show();
    await loaded();
    fireEvent.click(within(await openMenu("Alpha")).getByRole("menuitem", { name: "Delete swarm" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("Error: Unreadable")).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete Alpha" }));
    expect(sent("team.delete")).toEqual([]);
  });
});

describe("Agent swarms: what is missing or broken", () => {
  it("without a project: no button at all", async () => {
    projects = [];
    show();
    expect(await screen.findByText(translate("screen.noProjectsHint"))).toBeDefined();
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("with projects but no swarm: one New swarm, in the empty state", async () => {
    projects = [project("shop"), project("api")];
    show();
    await screen.findByText(translate("screen.intro"));
    expect(screen.getAllByRole("button", { name: translate("screen.newTeam") })).toHaveLength(1);
    fireEvent.click(button(translate("screen.newTeam")));
    expect((await screen.findAllByRole("menuitem")).map(textOf)).toEqual(["shop", "api"].map(name => name + shortenMiddle(project(name).root)));
    fireEvent.click(screen.getByTestId("menu-outside"));
    fireEvent.click(screen.getByRole("tab", { name: /^All agents/ }));
    expect(screen.getAllByRole("button", { name: translate("screen.newTeam") })).toHaveLength(1);
  });
  it("with a project error and no swarm: it does not say that there is none", async () => {
    projects = [project("shop", { errors: ["swarm.yaml: broken"] })];
    show();
    expect(await screen.findByText("swarm.yaml: broken")).toBeDefined();
    expect(screen.queryByText(translate("screen.noTeams"))).toBeNull();
    expect(button(translate("screen.newTeam"))).toBeDefined();
  });
  it("after a failed load: the error only", async () => {
    projects = new Error("Offline");
    show();
    expect(await screen.findByText("Error: Offline")).toBeDefined();
    for (const key of ["screen.noTeams", "screen.noProjects"]) expect(screen.queryByText(translate(key))).toBeNull();
  });
  it("names the project of every problem before the cards", async () => {
    projects = two();
    Object.assign(projects[1]!, { errors: ["bad.yaml: unknown role"], bindingWarnings: ["/run/x.json"], titleConflicts: [{ first: "a.yaml", second: "b.yaml" }] });
    drafts = { drafts: [], staleDrafts: [], warnings: [{ projectId: "shop", path: "/drafts/w.json", message: "Unexpected end" }] };
    const { container } = show();
    await loaded();
    await screen.findByText(/Unexpected end/);
    const text = textOf(container), card = text.indexOf("Goal of Alpha");
    for (const part of ["bad.yaml: unknown role", "/run/x.json", "/drafts/w.json", "Unexpected end"]) { expect(text.indexOf(part), part).toBeGreaterThan(-1); expect(text.indexOf(part), part).toBeLessThan(card); }
    expect(screen.getAllByRole("alert").map(alert => /^(shop|api)/.exec(textOf(alert))?.[0])).toEqual(["shop", "api", "api", "api"]);
  });
  it("folds the projects without a swarm from six on", async () => {
    projects = [...two(), ...Array.from({ length: 5 }, (_, index) => project(`p${index}`))];
    const view = show();
    await loaded();
    expect(screen.getAllByRole("button", { name: /^Create swarm/ })).toHaveLength(5);
    expect(screen.queryByRole("button", { name: /^Show all/ })).toBeNull();
    view.unmount();
    projects = [...projects, project("p5")];
    show();
    await loaded();
    expect(screen.getAllByRole("button", { name: /^Create swarm/ })).toHaveLength(5);
    fireEvent.click(button(translate("screen.showAll", { count: 6 })));
    expect(screen.getAllByRole("button", { name: /^Create swarm/ })).toHaveLength(6);
  });
  it("asks once more before it discards a stale draft", async () => {
    drafts = { drafts: [], warnings: [], staleDrafts: [{ projectId: "shop", projectName: "shop", workspaceId: "w7", updatedAt: "2026-12-01T00:00:00.000Z" }] };
    answers["research.create-draft.discard"] = { ok: true };
    show();
    fireEvent.click(await screen.findByRole("button", { name: translate("createDraft.discard") }));
    let dialog = await screen.findByRole("dialog");
    expect(sent("research.create-draft.discard")).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(sent("research.create-draft.discard")).toEqual([]);
    fireEvent.click(button(translate("createDraft.discard")));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: translate("createDraft.discard") }));
    await waitFor(() => expect(sent("research.create-draft.discard")).toEqual([{ projectId: "shop", workspaceId: "w7" }]));
  });
});
