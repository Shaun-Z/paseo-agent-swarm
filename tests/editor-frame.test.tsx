// @vitest-environment jsdom
import { createEvent, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPaseo, mockRpc, mockSettings, translate } from "./helpers/render-client";
import { chooseAction, confirmAction, renderEditor, rowText, stepName, typeValue, valueRow } from "./helpers/editor";
import { KitProvider } from "../client/kit/theme";
import { InfoTipHost } from "../client/InfoTipHost";
import { MemberLaunchEditor } from "../client/MemberLaunchEditor";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { createFlowIssues, locatedIssues } from "../client/team-create-flow";
import { createTeamEditorDraft, updateEditorRole } from "../client/team-editor-draft";
import { teamFixture } from "./fixtures/research";

const colors = { surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000" };
const attr = (element: unknown, name: string) => (element as { getAttribute(name: string): string | null }).getAttribute(name);
const ground = (element: unknown) => (globalThis as unknown as { getComputedStyle(element: unknown): { backgroundColor: string } }).getComputedStyle(element).backgroundColor;
const button = (key: string, values?: Record<string, unknown>) => screen.getByRole("button", { name: translate(key, values) });
const calls = (name: string) => mockRpc.mock.calls.filter(([called]) => called === name).map(([, input]) => input);
const snapshot = { entries: [{ provider: "test", label: "Test provider", enabled: true, status: "ready", modes: [], models: [{ id: "m", label: "Model M", isSelectable: true }, { id: "m-long", label: "Model M long", isSelectable: true }] }] };

const base = { project: { id: "prj", name: "Demo", root: "/project" }, workspace: "Alpha", file: null as string | null, team: null as unknown, profiles: [], bindings: {}, identities: {}, members: [], errors: [] };
const saved = () => ({ ...base, file: ".agents/swarms/alpha.yaml", team: { ...teamFixture(), workspace: "Alpha" }, teamIdEditable: false });
function answer(read: object, more: Record<string, (input: never) => unknown> = {}) {
  mockRpc.mockImplementation(async (name, input) => more[name] ? more[name]!(input as never) : name === "research.read" ? read : name === "research.create-draft.read" ? { state: null }
    : name === "research.draft.status" ? { status: "idle" } : name === "research.draft.context" ? { briefRequired: false } : name === "research.draft.cancel" ? { warnings: [] }
    : name === "research.browse-host" ? { directory: "/project", parent: null, projectRoot: "/project", home: "/home", truncated: false, entries: [] } : {});
}
const editor = (options: { compact?: boolean; openDashboard?: () => void } = {}) => renderEditor(<KitProvider colors={colors as never} compact={!!options.compact}><InfoTipHost>
  <ResearchTeamEditor target={{ workspaceId: "wks" }} theme={{ colors } as never} layout={{ compact: !!options.compact, width: 1000, height: 800 } as never} openDashboard={options.openDashboard} />
</InfoTipHost></KitProvider>);

beforeEach(() => {
  mockSettings.mockReset();
  mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} }, providers: { snapshot: async () => snapshot, subscribe: () => () => {}, listFeatures: async () => ({ features: [], error: null }) } });
});

describe("the way from the empty page to Apply", () => {
  it("sends the same request as before the new editor", async () => {
    answer({ ...base, workspace: "research" }, { "research.apply": () => ({ workspaceId: "wks", orchestratorAgentId: "a", file: "x.yaml", emptyPromptRoles: [] }) });
    editor();
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.click(button("createFlow.next"));
    fireEvent.click(button("review.addRole"));
    fireEvent.change(screen.getByLabelText(translate("role.name")), { target: { value: "Lead" } });
    fireEvent.click(button("createFlow.next"));
    fireEvent.click(button("research.addMember"));
    await typeValue("role.provider", "test");
    await typeValue("role.model", "m");
    fireEvent.click(button("createFlow.next"));
    fireEvent.click(button("review.apply"));
    await waitFor(() => expect(calls("research.apply")).toHaveLength(1));
    // Recorded from the editor of commit faa3568 with the same input.
    expect(JSON.parse(JSON.stringify(calls("research.apply")[0]))).toEqual({ workspaceId: "wks", storageOriginId: "research-team", bindings: { "member-1": "" }, team: {
      version: 2, id: "research-team", workspace: "research", goal: "", commonPromptFiles: [], orchestratorMemberId: "member-1",
      roles: [{ id: "role-1", name: "Lead", promptFiles: [] }],
      members: [{ id: "member-1", roleId: "role-1", launchSnapshot: { provider: "test", model: "m" } }],
    } });
  });
});

describe("the menu of a launch value", () => {
  const open = async () => {
    const onChange = vi.fn();
    renderEditor(<MemberLaunchEditor value={{ provider: "test", model: "" }} cwd="/project" onChange={onChange} />);
    await waitFor(() => expect(rowText("role.provider")).toBe("Test provider"));
    fireEvent.click(valueRow("role.model"));
    return { onChange, field: await screen.findByRole("textbox", { name: translate("kit.searchOrType") }) };
  };
  const focused = () => (globalThis as unknown as { document: { activeElement: Parameters<typeof fireEvent.keyDown>[0] } }).document.activeElement;

  it("marks the first match with Enter and chooses it with the next Enter", async () => {
    const { onChange, field } = await open();
    fireEvent.change(field, { target: { value: "lon" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    expect(attr(focused(), "aria-label")).toBe("Model M long, m-long");
    fireEvent.keyDown(focused(), { key: "Enter" });
    expect(onChange.mock.calls).toEqual([[{ provider: "test", model: "m-long" }]]);
  });

  it("takes the typed text with Enter when nothing matches", async () => {
    const { onChange, field } = await open();
    fireEvent.change(field, { target: { value: "own/model" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onChange.mock.calls).toEqual([[{ provider: "test", model: "own/model" }]]);
  });

  it.each([["isComposing", { key: "Enter", isComposing: true }], ["key code 229", { key: "Enter", keyCode: 229 }]])("leaves an Enter of an input method alone (%s)", async (_name, event) => {
    const { onChange, field } = await open();
    for (const value of ["lon", "nothing like it"]) {
      fireEvent.change(field, { target: { value } });
      const before = focused(), enter = createEvent.keyDown(field, event);
      fireEvent(field, enter);
      expect(enter.defaultPrevented).toBe(false);
      expect(focused()).toBe(before);
    }
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeDefined();
  });
});

describe("the header while a saved swarm is edited", () => {
  it("says whether there are unsaved changes, and asks before they are lost", async () => {
    answer(saved());
    editor();
    expect(await screen.findByText(translate("editor.clean"))).toBeDefined();
    expect(attr(button("review.apply"), "aria-disabled")).not.toBe("true");
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Another goal" } });
    expect(screen.getByText(translate("editor.unsaved"))).toBeDefined();

    await chooseAction("editor.discard");
    expect(screen.getByRole("dialog", { name: translate("editor.discardTitle") })).toBeDefined();
    expect(screen.getByText(translate("editor.loseEdits"))).toBeDefined();
    fireEvent.click(button("editor.keep"));
    expect(screen.getByDisplayValue("Another goal")).toBeDefined();
    await chooseAction("editor.discard");
    confirmAction("editor.discard");
    expect(await screen.findByText(translate("editor.clean"))).toBeDefined();
    expect(screen.queryByDisplayValue("Another goal")).toBeNull();
  });

  it("asks before Reload from file only with unsaved changes", async () => {
    answer(saved());
    editor();
    await screen.findByText(translate("editor.clean"));
    const reads = calls("research.read").length;
    await chooseAction("research.ui.reloadFile");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(calls("research.read").length).toBeGreaterThan(reads));
    fireEvent.change(await screen.findByLabelText(translate("research.goal")), { target: { value: "Another goal" } });
    await chooseAction("research.ui.reloadFile");
    expect(screen.getByRole("dialog", { name: translate("editor.reloadTitle") })).toBeDefined();
    confirmAction("research.ui.reloadFile");
    expect(await screen.findByText(translate("editor.clean"))).toBeDefined();
  });

  it("says in the dialogs for Load and Git import that the changes are lost", async () => {
    answer(saved());
    editor();
    await screen.findByText(translate("editor.clean"));
    await chooseAction("editor.loadFile");
    expect(within(screen.getByRole("dialog")).queryByText(translate("editor.loseOnLoad"))).toBeNull();
    fireEvent.click(screen.getByTestId("paseo-modal-close"));
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Another goal" } });
    for (const key of ["editor.loadFile", "research.git.title"]) {
      await chooseAction(key);
      expect(within(screen.getByRole("dialog")).getByText(translate("editor.loseOnLoad"))).toBeDefined();
      fireEvent.click(screen.getByTestId("paseo-modal-close"));
    }
  });

  it("names every issue and opens the member that it is about", async () => {
    const read = saved();
    answer({ ...read, team: { ...read.team, members: read.team.members.map((member, index) => index === 1 ? { ...member, launchSnapshot: { provider: "test", model: "" } } : member) } });
    editor();
    const text = translate("createFlow.issues.model", { name: teamFixture().members[1]!.id });
    const list = await screen.findByTestId("editor-issues");
    expect(within(list).getByText(text)).toBeDefined();
    expect(attr(button("review.apply"), "aria-disabled")).toBe("true");
    fireEvent.click(within(list).getByRole("button", { name: `${translate("research.members")}: ${text}` }));
    expect(attr(screen.getByRole("tab", { name: /^Members/ }), "aria-selected")).toBe("true");
    expect(rowText("role.model")).toBe(translate("research.launch.choose"));
    await typeValue("role.model", "m");
    expect(screen.queryByTestId("editor-issues")).toBeNull();
    expect(attr(button("review.apply"), "aria-disabled")).not.toBe("true");
  });

  it("puts the dashboard into the menu and the sections into a menu on a phone", async () => {
    const openDashboard = vi.fn();
    answer(saved(), { "research.steward.read": () => ({ steward: null, change: { revision: 1 } }) });
    editor({ compact: true, openDashboard });
    await screen.findByText(translate("editor.clean"));
    expect(screen.queryByRole("button", { name: translate("research.ui.openDashboard") })).toBeNull();
    await chooseAction("research.ui.openDashboard");
    expect(openDashboard).toHaveBeenCalledTimes(1);
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    await waitFor(() => expect(rowText("editor.part")).toBe(`${translate("research.ui.general")}, ${translate("steward.pending")}`));
    fireEvent.click(valueRow("editor.part"));
    const count = teamFixture().members.length;
    fireEvent.click(await screen.findByRole("menuitemradio", { name: `Members (${count})` }));
    expect(rowText("editor.part")).toMatch(new RegExp(`^Members \\(${count}\\)`));
  });
});

describe("the header while a swarm is created", () => {
  const draft = (goal = "") => createTeamEditorDraft({ version: 2, id: "research-team", workspace: "Alpha", goal, commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "" }, {}, false);

  it("cancels at once while nothing was entered, and says why Export is off", async () => {
    answer(base);
    editor();
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    expect(screen.getByRole("heading", { name: translate("editor.newSwarm") })).toBeDefined();
    fireEvent.click(button("editor.actions"));
    expect(attr(await screen.findByRole("menuitem", { name: `${translate("research.transfer.export")}, ${translate("editor.noFile")}` }), "aria-disabled")).toBe("true");
    fireEvent.click(screen.getByRole("menuitem", { name: translate("editor.cancelCreation") }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") })).toBeDefined();
  });

  it("says that a drafting session ends too, and allows nothing but that while it runs", async () => {
    const status = { status: "running", running: true, pending: true, agentId: "drafter" };
    answer(base, { "research.create-draft.read": () => ({ state: { draft: draft(), step: "team", pendingDrafter: "drafter" } }), "research.draft.status": () => status });
    editor();
    expect(await screen.findByText(translate("drafter.running"))).toBeDefined();
    fireEvent.click(button("editor.actions"));
    for (const key of ["editor.loadFile", "research.git.title", "research.ui.reloadFile"])
      expect(attr(await screen.findByRole("menuitem", { name: `${translate(key)}, ${translate("editor.drafting")}` }), "aria-disabled")).toBe("true");
    fireEvent.click(screen.getByRole("menuitem", { name: translate("editor.cancelCreation") }));
    expect(screen.getByText(`${translate("editor.loseCreation")} ${translate("editor.loseDrafter")}`)).toBeDefined();
    expect(calls("research.draft.cancel")).toHaveLength(0);
    confirmAction("editor.cancelCreation");
    await waitFor(() => expect(calls("research.draft.cancel")).toEqual([{ workspaceId: "wks", agentId: "drafter" }]));
  });

  it("makes Draft swarm the main action instead of Continue until a draft is loaded", async () => {
    answer(base);
    mockSettings.mockReturnValue({ status: "ready", values: { launch: { provider: "test", model: "m" } }, revision: "1", save: async () => true });
    editor();
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    const main = ground(button("createFlow.next"));
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));
    await waitFor(() => expect(ground(button("drafter.start"))).toBe(main));
    expect(ground(button("createFlow.next"))).not.toBe(main);
    expect(attr(button("createFlow.next"), "aria-disabled")).not.toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.blank") }));
    expect(ground(button("createFlow.next"))).toBe(main);
  });

  it("names a wrong Role ID once, at the Role and not at its members", async () => {
    answer(saved());
    editor();
    fireEvent.click(await screen.findByRole("tab", { name: /^Roles/ }));
    const role = teamFixture().roles[0]!, users = teamFixture().members.filter(member => member.roleId === role.id);
    expect(users.length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByText(role.name || role.id)[0]!);
    fireEvent.change(screen.getByDisplayValue(role.id), { target: { value: "not valid" } });
    const list = screen.getByTestId("editor-issues");
    expect(within(list).getByText(translate("editor.toFix", { count: 1 }))).toBeDefined();
    expect(within(list).queryByText(translate("createFlow.issues.memberRole", { name: users[0]!.name || users[0]!.id }))).toBeNull();
    expect(attr(button("review.apply"), "aria-disabled")).toBe("true");
  });

  it("keeps the issue of a member that has no Role, also beside a wrong Role ID", () => {
    const draft = createTeamEditorDraft(teamFixture(), {}, true), [first, second] = draft.members;
    const wrong = updateEditorRole({ ...draft, members: draft.members.map(member => member === second ? { ...member, roleId: "", roleRowKey: null } : member) }, first!.roleRowKey!, { id: "not valid" });
    expect(locatedIssues(wrong).map(({ kind, rowKey }) => [kind, rowKey])).toEqual([["roleId", first!.roleRowKey], ["memberRole", second!.rowKey]]);
  });

  it("lists the issues by step and in the order of the page", () => {
    const draft = createTeamEditorDraft(teamFixture(), {}, false), last = draft.roles.at(-1)!;
    const bad = { ...draft, id: "", orchestratorRowKey: null, orchestratorMemberId: "", roles: draft.roles.map(role => role === last ? { ...role, name: "" } : role),
      members: draft.members.map((member, index) => index === 0 ? { ...member, id: "not valid", launchSnapshot: { ...member.launchSnapshot, model: "" } } : member) };
    expect(locatedIssues(bad).map(issue => issue.kind)).toEqual(["teamId", "roleName", "orchestrator", "memberId", "model"]);
    expect(new Set(createFlowIssues(bad).map(issue => issue.kind))).toEqual(new Set(["teamId", "roleName", "orchestrator", "memberId", "model"]));
  });

  it("leads from an issue in Review to its step, and from a card to the step that it sums up", async () => {
    answer(base, { "research.create-draft.read": () => ({ state: { draft: draft("Ship it"), step: "review", pendingDrafter: null } }) });
    editor();
    expect(await screen.findByRole("button", stepName(4))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: `${translate("createFlow.steps.roles")}: ${translate("createFlow.issues.roles")}` }));
    expect(screen.getByRole("button", stepName(2))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /^Step 4 of 4/ }));
    fireEvent.click(screen.getByRole("button", { name: `${translate("editor.edit")}: ${translate("editor.swarm")}` }));
    expect(screen.getByRole("button", stepName(1))).toBeDefined();
    expect(screen.getByDisplayValue("Ship it")).toBeDefined();
  });
});
