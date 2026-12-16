// @vitest-environment jsdom
// Verifier tests for UI-S3a 8.1-8.4, 8.8, 8.9: editor frame, empty page, steps, Basics/drafter, Review and
// editing issues.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, mockSettings, translate } from "./helpers/render-client";
import { chooseAction, confirmAction, renderEditor, rowText, stepName, valueRow } from "./helpers/editor";
import { KitProvider } from "../client/kit/theme";
import { InfoTipHost } from "../client/InfoTipHost";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { createTeamEditorDraft, addEditorMember, addEditorRole, updateEditorMember, updateEditorRole } from "../client/team-editor-draft";
import { teamFixture } from "./fixtures/research";
import type { KitColors as TeamColors } from "../client/kit/theme";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const attr = (el: unknown, name: string) => (el as { getAttribute?(name: string): string | null }).getAttribute?.(name) ?? null;
const calls = (name: string) => mockRpc.mock.calls.filter(([called]) => called === name).map(([, input]) => input);
const button = (key: string, values?: Record<string, unknown>) => screen.getByRole("button", { name: translate(key, values) });
const snapshot = { entries: [{ provider: "test", enabled: true, status: "ready", label: "Test provider", modes: [{ id: "plan", label: "Plan" }], models: [{ id: "m", label: "Model M", isSelectable: true }] }] };
const base = { project: { id: "prj", name: "Demo", root: "/project" }, workspace: "Alpha", file: null as string | null, team: null as unknown, profiles: [], bindings: {}, identities: {}, members: [], errors: [] };
const saved = () => ({ ...base, file: ".agents/swarms/alpha.yaml", team: { ...teamFixture(), workspace: "Alpha" }, teamIdEditable: false });

function answer(read: object, more: Record<string, (input: never) => unknown> = {}) {
  mockRpc.mockImplementation(async (name, input) => more[name] ? more[name]!(input as never) : name === "research.read" ? read : name === "research.create-draft.read" ? { state: null }
    : name === "research.draft.status" ? { status: "idle" } : name === "research.draft.context" ? { briefRequired: false } : name === "research.draft.cancel" ? { warnings: [] }
    : name === "research.steward.read" ? { steward: null, change: null } : name === "research.browse-host" ? { directory: "/project", parent: null, projectRoot: "/project", home: "/home", truncated: false, entries: [] } : {});
}
function editor(options: { compact?: boolean; openDashboard?: () => void; navigation?: { openAgent(i: { agentId: string }): void } } = {}) {
  return renderEditor(<KitProvider colors={colors as never} compact={!!options.compact}><InfoTipHost>
    <ResearchTeamEditor target={{ workspaceId: "wks" }} theme={{ colors } as never} layout={{ compact: !!options.compact, width: 1000, height: 800 } as never}
      openDashboard={options.openDashboard} navigation={options.navigation as never} />
  </InfoTipHost></KitProvider>);
}
const ground = (el: unknown) => (globalThis as unknown as { getComputedStyle(e: unknown): { backgroundColor: string } }).getComputedStyle(el).backgroundColor;
const draft = (goal = "") => createTeamEditorDraft({ version: 2, id: "research-team", workspace: "Alpha", goal, commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "" }, {}, false);

beforeEach(() => {
  mockSettings.mockReset();
  mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} }, providers: { snapshot: async () => snapshot, subscribe: () => () => {}, listFeatures: async () => ({ features: [], error: null }) } });
});

describe("UI-S3a 8.1 frame and header", () => {
  it("shows the workspace title and clean/unsaved sentence, one header primary Apply, secondary dashboard and menu", async () => {
    answer(saved());
    const openDashboard = vi.fn();
    editor({ openDashboard });
    const title = await screen.findByRole("heading", { name: "Alpha" });
    expect(screen.getByText(translate("editor.clean"))).toBeDefined();
    const apply = button("review.apply");
    expect(attr(apply, "aria-disabled")).not.toBe("true");
    // Apply is the only primary-coloured control in the header/page.
    expect(Array.from(document.querySelectorAll<HTMLElement>("button, [role='button']")).filter(el => el.style.backgroundColor === "rgb(51, 102, 255)")).toHaveLength(1);
    const dashboard = button("research.ui.openDashboard");
    expect(ground(dashboard)).not.toBe(ground(apply));
    fireEvent.click(dashboard);
    expect(openDashboard).toHaveBeenCalledTimes(1);
    // Header with Apply/title sits outside the scrolling content that holds the fields.
    const goal = screen.getByLabelText(translate("research.goal"));
    let scroll: HTMLElement | null = goal.parentElement;
    while (scroll && !/auto|scroll/.test((globalThis as unknown as { getComputedStyle(e: Element): { overflowY: string } }).getComputedStyle(scroll).overflowY)) scroll = scroll.parentElement;
    expect(scroll).not.toBeNull();
    expect(scroll!.contains(apply)).toBe(false);
    expect(scroll!.contains(title)).toBe(false);
    fireEvent.change(goal, { target: { value: "Changed" } });
    expect(screen.getByText(translate("editor.unsaved"))).toBeDefined();
    expect(attr(apply, "aria-disabled")).not.toBe("true");
  });

  it("puts the menu entries in order; disabled entries give their reason; destructive actions ask only when something is lost", async () => {
    answer(saved());
    const first = editor();
    await screen.findByText(translate("editor.clean"));
    fireEvent.click(button("editor.actions"));
    const labels = (await screen.findAllByRole("menuitem")).map(el => attr(el, "aria-label") ?? el.textContent);
    const expected = ["editor.loadFile", "research.transfer.export", "research.git.title", "research.ui.reloadFile", "editor.discard"].map(key => translate(key));
    expect(labels.slice(0, 5)).toEqual(expected);
    fireEvent.click(screen.getByTestId("menu-outside"));
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Changed" } });
    await chooseAction("editor.discard");
    const dialog = screen.getByRole("dialog", { name: translate("editor.discardTitle") });
    expect(within(dialog).getByText(translate("editor.loseEdits"))).toBeDefined();
    expect(calls("research.create-draft.clear")).toEqual([]);
    fireEvent.click(button("editor.keep"));
    expect(screen.getByDisplayValue("Changed")).toBeDefined();
    await chooseAction("editor.discard");
    confirmAction("editor.discard");
    await waitFor(() => expect((screen.getByLabelText(translate("research.goal")) as unknown as { value: string }).value).toBe(""));
    expect(screen.getByText(translate("editor.clean"))).toBeDefined();
    first.unmount();

    // Clean Discard changes acts at once (no question).
    answer(saved());
    editor();
    await screen.findByText(translate("editor.clean"));
    await chooseAction("editor.discard");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls("research.read").length).toBeGreaterThan(1);
  });

  it("shows why Export is disabled while creating without a file, and Cancel creation asks only after input", async () => {
    answer(base);
    editor();
    await screen.findByText(translate("editor.emptyText"));
    expect(ground(button("research.setup.createConfiguration"))).toBe("rgb(51, 102, 255)");
    fireEvent.click(button("research.setup.createConfiguration"));
    expect(screen.getByRole("heading", { name: translate("editor.newSwarm") })).toBeDefined();
    fireEvent.click(button("editor.actions"));
    const exp = await screen.findByRole("menuitem", { name: `${translate("research.transfer.export")}, ${translate("editor.noFile")}` });
    expect(attr(exp, "aria-disabled")).toBe("true");
    fireEvent.click(screen.getByRole("menuitem", { name: translate("editor.cancelCreation") }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await screen.findByText(translate("editor.emptyText"));
    const cleared = calls("research.create-draft.clear").length;
    fireEvent.click(button("research.setup.createConfiguration"));
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Something entered" } });
    await chooseAction("editor.cancelCreation");
    const dialog = await screen.findByRole("dialog", { name: translate("editor.cancelTitle") });
    expect(within(dialog).getByText(translate("editor.loseCreation"))).toBeDefined();
    expect(calls("research.create-draft.clear")).toHaveLength(cleared);
    fireEvent.click(within(dialog).getByRole("button", { name: translate("editor.keep") }));
    expect(screen.getByDisplayValue("Something entered")).toBeDefined();
  });

  it("asks before Reload from file only when unsaved; Load and Import state what is lost in their own dialogs", async () => {
    answer(saved());
    editor();
    await screen.findByText(translate("editor.clean"));
    await chooseAction("research.ui.reloadFile");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.change(await screen.findByLabelText(translate("research.goal")), { target: { value: "Changed" } });
    await chooseAction("research.ui.reloadFile");
    const dialog = await screen.findByRole("dialog", { name: translate("editor.reloadTitle") });
    expect(within(dialog).getByText(translate("editor.loseEdits"))).toBeDefined();
    fireEvent.click(within(dialog).getByRole("button", { name: translate("editor.keep") }));
    expect(screen.getByDisplayValue("Changed")).toBeDefined();
    await chooseAction("research.ui.reloadFile");
    confirmAction("research.ui.reloadFile");
    await waitFor(() => expect((screen.getByLabelText(translate("research.goal")) as unknown as { value: string }).value).toBe(""));

    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Changed again" } });
    for (const key of ["editor.loadFile", "research.git.title"]) {
      await chooseAction(key);
      const modal = screen.getByRole("dialog");
      expect(within(modal).getByText(translate("editor.loseOnLoad"))).toBeDefined();
      fireEvent.click(screen.getByTestId("paseo-modal-close"));
    }
  });

  it("puts notices directly below the header; errors and warnings are above the fields", async () => {
    const read = { ...saved(), bindingWarnings: ["/project/.agents/binding.json"], titleConflicts: [["A", "B"]] };
    answer(read, { "research.apply": () => { throw new Error("apply failed"); } });
    editor();
    await screen.findByText(translate("editor.clean"));
    expect(await screen.findByText(translate("research.runtimeBindingWarning", { path: "/project/.agents/binding.json" }))).toBeDefined();
    expect(screen.getByText(translate("research.workspaceTitleConflict", { pair: ["A", "B"] }))).toBeDefined();
    fireEvent.click(button("review.apply"));
    const error = await screen.findByText(/apply failed/);
    const goal = screen.getByLabelText(translate("research.goal"));
    expect(error.compareDocumentPosition(goal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Header (title) precedes the error.
    const title = screen.getByRole("heading", { name: "Alpha" });
    expect(title.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("uses Segmented for five sections at desktop and a full-width section menu with count and Steward notice on a phone", async () => {
    answer(saved(), { "research.steward.read": () => ({ steward: null, change: { revision: 1 } }) });
    const first = editor();
    await screen.findByText(translate("editor.clean"));
    expect(screen.getAllByRole("tab")).toHaveLength(5);
    fireEvent.click(screen.getByRole("tab", { name: /^Roles/ }));
    expect(screen.getByRole("tab", { name: /^Roles/ }).getAttribute("aria-selected")).toBe("true");
    first.unmount();

    answer(saved(), { "research.steward.read": () => ({ steward: null, change: { revision: 1 } }) });
    editor({ compact: true });
    await screen.findByText(translate("editor.clean"));
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    await waitFor(() => expect(within(valueRow("editor.part")).getByText(translate("steward.pending"))).toBeDefined());
    fireEvent.click(valueRow("editor.part"));
    const count = teamFixture().members.length;
    fireEvent.click(await screen.findByRole("menuitemradio", { name: `Members (${count})` }));
    expect(rowText("editor.part")).toMatch(new RegExp(`^Members \\(${count}\\)`));
  });

  it("puts Open dashboard in the phone menu instead of the header", async () => {
    answer(saved());
    const openDashboard = vi.fn();
    editor({ compact: true, openDashboard });
    await screen.findByText(translate("editor.clean"));
    expect(screen.queryByRole("button", { name: translate("research.ui.openDashboard") })).toBeNull();
    await chooseAction("research.ui.openDashboard");
    expect(openDashboard).toHaveBeenCalledTimes(1);
  });
  it("counts a changed Profile binding as unsaved, compares it with the loaded bindings, and returns to clean when restored", async () => {
    const profile = { id: "p2", name: "Profile two", provider: "test", model: "m", modeId: "plan" };
    const read = { ...saved(), profiles: [{ id: "profile-a", name: "Profile A", provider: "test", model: "m", modeId: "plan" }, profile], bindings: { lead: "profile-a" } };
    // Fixture's member id may differ; bind the first member to profile-a so the comparison is exact.
    const first = teamFixture().members[0]!.id;
    read.bindings = { [first]: "profile-a" } as never;
    answer(read);
    editor();
    await screen.findByText(translate("editor.clean"));
    fireEvent.click(screen.getByRole("tab", { name: /^Members/ }));
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${first}, `) }));
    await screen.findByRole("heading", { name: first });
    fireEvent.click(valueRow("editor.profile"));
    const menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /^Profile two/ }));
    await waitFor(() => expect(screen.getByText(translate("editor.unsaved"))).toBeDefined());
    // Apply stays possible with a binding change.
    expect(attr(button("review.apply"), "aria-disabled")).not.toBe("true");
    fireEvent.click(valueRow("editor.profile"));
    const menu2 = await screen.findByRole("menu");
    fireEvent.click(within(menu2).getByRole("menuitemradio", { name: /^Profile A/ }));
    await waitFor(() => expect(screen.getByText(translate("editor.clean"))).toBeDefined());
  });

  it("shows Apply as applying/saved under the title and shows all result notices directly below the header", async () => {
    let resolveApply!: (value: unknown) => void;
    const pending = new Promise(resolve => { resolveApply = resolve; });
    answer({ ...saved(), kernel: { state: "unavailable", confirmedAt: 5 } }, {
      "research.apply": () => pending,
    });
    editor();
    await screen.findByText(translate("editor.clean"));
    expect(await screen.findByText(new RegExp(translate("concurrency.kernelUnavailable")))).toBeDefined();
    fireEvent.click(button("review.apply"));
    await waitFor(() => expect(screen.getByText(translate("research.applying"))).toBeDefined());
    expect(attr(button("review.apply"), "aria-disabled")).toBe("true");
    resolveApply({ workspaceId: "wks", file: ".agents/swarms/alpha.yaml", warnings: ["model-guide-invalid"], staleSessionsArchived: ["old-1"], reloadToolMembers: [] });
    await waitFor(() => expect(screen.getByText(translate("research.saved"))).toBeDefined());
    const warning = await screen.findByText(translate("applyWarnings.model-guide-invalid"));
    const archived = screen.getByText(translate("research.ui.staleSessionsArchived", { ids: "old-1" }));
    const title = screen.getByRole("heading", { name: "Alpha" });
    const goal = screen.getByLabelText(translate("research.goal"));
    for (const notice of [warning, archived]) {
      expect(title.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(notice.compareDocumentPosition(goal) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

});

describe("UI-S3a 8.2 empty page", () => {
  it("shows EmptyState sentence, primary Create, worded Load/Import, no Export without file, and errors above it", async () => {
    mockRpc.mockImplementation(async name => {
      if (name === "research.read") return { ...base, errors: ["Could not read the broken file."] };
      if (name === "research.create-draft.read") throw new Error("draft read failed");
      if (name === "research.steward.read") return { steward: null, change: null };
      return {};
    });
    editor();
    expect(await screen.findByText(translate("editor.emptyText"))).toBeDefined();
    expect(screen.getByText("Could not read the broken file.")).toBeDefined();
    expect(await screen.findByText(translate("createDraft.restoreError"))).toBeDefined();
    expect(button("research.setup.createConfiguration")).toBeDefined();
    expect(screen.getByText(translate("research.setup.createHint"))).toBeDefined();
    expect(button("editor.loadFile")).toBeDefined();
    expect(button("research.git.title")).toBeDefined();
    expect(screen.queryByRole("button", { name: translate("research.transfer.export") })).toBeNull();
    // Broken-file and unreadable-draft notices stand above the EmptyState sentence.
    const emptyText = screen.getByText(translate("editor.emptyText"));
    expect(screen.getByText("Could not read the broken file.").compareDocumentPosition(emptyText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(translate("createDraft.restoreError")).compareDocumentPosition(emptyText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The draft error has Retry and Cancel saved actions.
    expect(button("createDraft.retry")).toBeDefined();
    expect(button("createDraft.cancelSaved")).toBeDefined();
  });

  it("shows Export on the empty page only when a definition file exists", async () => {
    answer({ ...base, file: ".agents/swarms/broken.yaml", errors: ["broken file"] });
    editor();
    await screen.findByText("broken file");
    expect(button("research.transfer.export")).toBeDefined();
  });
});

describe("UI-S3a 8.3 steps, issues timing and footer", () => {
  it("shows four step states, 380 condensed header, footer Back/Continue, no Apply before Review, and issues only after leaving a step", async () => {
    answer(base);
    editor();
    await screen.findByText(translate("editor.emptyText"));
    fireEvent.click(button("research.setup.createConfiguration"));
    expect(screen.getByRole("button", { name: "Step 1 of 4: Basics, current step" })).toBeDefined();
    expect(button("createFlow.next")).toBeDefined();
    expect(ground(button("createFlow.next"))).toBe("rgb(51, 102, 255)");
    expect(screen.queryByRole("button", { name: translate("createFlow.back") })).toBeNull();
    expect(screen.queryByRole("button", { name: translate("review.apply") })).toBeNull();
    // No issue before a step is left, even with a blank list of members.
    expect(screen.queryByTestId("editor-issues")).toBeNull();
    expect(screen.queryByText(translate("createFlow.issues.roles"))).toBeNull();
    fireEvent.click(button("createFlow.next"));
    expect(screen.getByRole("button", { name: "Step 2 of 4: Roles, current step" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Step 1 of 4: Basics, done" })).toBeDefined();
    expect(screen.queryByText(translate("createFlow.issues.roles"))).toBeNull();
    fireEvent.click(button("createFlow.next"));
    expect(screen.getByRole("button", { name: "Step 3 of 4: Members, current step" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Step 2 of 4: Roles, something is missing" })).toBeDefined();
    expect(button("createFlow.back")).toBeDefined();
    expect(screen.queryByRole("button", { name: translate("review.apply") })).toBeNull();
    // Going back to Roles shows its issue now that it was left.
    fireEvent.click(button("createFlow.back"));
    expect(screen.getByRole("button", { name: "Step 2 of 4: Roles, current step" })).toBeDefined();
    expect(screen.getByText(translate("createFlow.issues.roles"))).toBeDefined();
    fireEvent.click(button("createFlow.next"));
    fireEvent.click(button("createFlow.next"));
    expect(screen.getByRole("button", { name: "Step 4 of 4: Review, current step" })).toBeDefined();
    expect(button("review.apply")).toBeDefined();
    expect(screen.getByText(translate("createFlow.reviewHint"))).toBeDefined();
    expect(screen.getByTestId("editor-issues")).toBeDefined();
  });

  it("condenses the step header at 380 to Step n of 4, current step name and four marks", async () => {
    answer(base);
    editor({ compact: true });
    await screen.findByText(translate("editor.emptyText"));
    fireEvent.click(button("research.setup.createConfiguration"));
    fireEvent.click(button("createFlow.next"));
    fireEvent.click(button("createFlow.next"));
    expect(screen.getByText("Step 3 of 4")).toBeDefined();
    expect(screen.getAllByRole("heading", { name: translate("createFlow.steps.members") }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /^Step \d of 4:/ })).toHaveLength(4);
  });

  it("blocks forward step presses and Continue while busy or a drafting session waits, while Back remains as today", async () => {
    answer(base, { "research.create-draft.read": () => ({ state: { draft: draft(), step: "team", pendingDrafter: "drafter" } }), "research.draft.status": () => ({ status: "running", running: true, pending: true, agentId: "drafter" }) });
    editor();
    await screen.findByText(translate("drafter.running"));
    expect(attr(screen.getByRole("button", { name: "Step 2 of 4: Roles, not reached yet" }), "aria-disabled")).toBe("true");
    expect(attr(button("createFlow.next"), "aria-disabled")).toBe("true");
    // Cancel creation still opens the question and says the session ends.
    await chooseAction("editor.cancelCreation");
    expect(screen.getByText(`${translate("editor.loseCreation")} ${translate("editor.loseDrafter")}`)).toBeDefined();
    expect(calls("research.draft.cancel")).toEqual([]);
  });
});

describe("UI-S3a 8.4 Basics, start choice and drafter", () => {
  it("has fields, single-choice start rows with second lines, Draft swarm primary/Continue secondary, and common prompts last", async () => {
    answer(base);
    mockSettings.mockReturnValue({ status: "ready", values: { launch: { provider: "test", model: "m" } }, revision: "1", save: async () => true });
    editor();
    await screen.findByText(translate("editor.emptyText"));
    fireEvent.click(button("research.setup.createConfiguration"));
    expect(screen.getByLabelText(translate("research.teamId"))).toBeDefined();
    expect(screen.getByText(translate("role.workspace"))).toBeDefined();
    expect(screen.getByText(translate("editor.workspaceLocked"))).toBeDefined();
    expect(screen.getByLabelText(translate("research.goal"))).toBeDefined();
    expect(screen.getByText(translate("research.goalHint"))).toBeDefined();
    const group = screen.getByRole("radiogroup", { name: translate("editor.start") });
    expect(group).toBeDefined();
    expect(within(group).getByRole("radio", { name: translate("drafter.blank") }).getAttribute("aria-checked")).toBe("true");
    expect(within(group).getByText(translate("editor.blankHint"))).toBeDefined();
    expect(within(group).getByText(translate("editor.agentHint"))).toBeDefined();
    const continueMain = ground(button("createFlow.next"));
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));
    expect(screen.getByRole("radio", { name: translate("drafter.withAgent") }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: translate("drafter.blank") }).getAttribute("aria-checked")).toBe("false");
    await waitFor(() => expect(ground(button("drafter.start"))).toBe(continueMain));
    expect(ground(button("createFlow.next"))).not.toBe(continueMain);
    expect(attr(button("createFlow.next"), "aria-disabled")).not.toBe("true");
    // Launch rows are in the Basics section and the common prompts card comes after them.
    expect(valueRow("role.provider")).toBeDefined();
    const common = screen.getByRole("button", { name: `${translate("editor.typePath")}: ${translate("editor.commonPromptFiles")}` });
    expect(valueRow("role.provider").compareDocumentPosition(common) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps the drafter running, open conversation, check and cancel states and warnings", async () => {
    let fail = true;
    const openAgent = vi.fn();
    answer(base, {
      "research.draft.start": () => ({ agentId: "drafter-x", warnings: [] }),
      "research.draft.status": () => fail ? { status: "failed", pending: true, running: false, agentId: "drafter-x", goal: "Draft", errors: ["permission needed"] } : { status: "idle" },
      "research.draft.cancel": () => { fail = false; return { warnings: ["archive warning"] }; },
    });
    mockSettings.mockReturnValue({ status: "ready", values: { launch: { provider: "test", model: "m" } }, revision: "1", save: async () => true });
    editor({ navigation: { openAgent } });
    await screen.findByText(translate("editor.emptyText"));
    fireEvent.click(button("research.setup.createConfiguration"));
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Draft" } });
    fireEvent.click(screen.getByRole("radio", { name: translate("drafter.withAgent") }));
    await waitFor(() => expect(rowText("role.provider")).toBe("Test provider"));
    fireEvent.click(button("drafter.start"));
    expect(await screen.findByText(/permission needed/)).toBeDefined();
    expect(button("drafter.check")).toBeDefined();
    expect(button("drafter.cancel")).toBeDefined();
    expect(button("research.history.openConversation")).toBeDefined();
    fireEvent.click(button("research.history.openConversation"));
    expect(openAgent).toHaveBeenCalledWith({ agentId: "drafter-x" });
    fireEvent.click(button("drafter.cancel"));
    expect(await screen.findByText("archive warning")).toBeDefined();
  });
});

describe("UI-S3a 8.8/8.9 Review and editing issues", () => {
  it("shows one issue list with one line and button per issue, summary cards with Edit, launch without Saved prefix, and warnings", async () => {
    let bad = draft("Ship it");
    bad = addEditorRole(bad);
    bad = updateEditorRole(bad, bad.roles[0]!.rowKey, { id: "role-1", name: "Reviewer", promptFiles: ["prompts/reviewer.md"] });
    bad = addEditorMember(bad, true);
    bad = updateEditorMember(bad, bad.members[0]!.rowKey, { id: "member-1", name: "First", roleId: "role-1", roleRowKey: bad.roles[0]!.rowKey, launchSnapshot: { provider: "test", model: "" } });
    bad = addEditorMember(bad, true);
    bad = updateEditorMember(bad, bad.members[1]!.rowKey, { id: "member-2", name: "Second", roleId: "role-1", roleRowKey: bad.roles[0]!.rowKey, launchSnapshot: { provider: "test", model: "m" } });
    let seeded = { ...bad, id: "bad id!", commonPromptFiles: ["prompts/common.md"], draftRationale: "Because." };
    answer(base, { "research.create-draft.read": () => ({ state: { draft: seeded, step: "review", pendingDrafter: null } }) });
    editor();
    await screen.findByRole("button", stepName(4));
    const list = screen.getByTestId("editor-issues");
    // One container with the exact count heading and one button per issue.
    const expectedIssues = [translate("createFlow.issues.teamId"), translate("createFlow.issues.model", { name: "First" })];
    expect(within(list).getByText(translate("editor.toFix", { count: expectedIssues.length }))).toBeDefined();
    for (const text of expectedIssues) expect(within(list).getByText(text)).toBeDefined();
    expect(within(list).getAllByRole("button")).toHaveLength(expectedIssues.length);
    expect(attr(button("review.apply"), "aria-disabled")).toBe("true");
    // Summary cards: swarm with workspace/id/goal/rationale, member launch without "Saved launch settings:", roles, common prompts.
    expect(screen.getByText("Ship it")).toBeDefined();
    expect(screen.getByText("Because.")).toBeDefined();
    expect(screen.getAllByText(/Reviewer/).length).toBeGreaterThan(0);
    expect(screen.getByText(/prompts\/reviewer\.md/)).toBeDefined();
    expect(screen.getByText("prompts/common.md")).toBeDefined();
    expect(screen.queryByText(new RegExp(translate("research.ui.savedSettings")))).toBeNull();
    expect(screen.getByText(/test \/ m/)).toBeDefined();
    expect(screen.getByText(translate("editor.noLaunch"))).toBeDefined();
    // Edit buttons open steps: Edit swarm opens Basics; issue button opens the member.
    const editButtons = screen.getAllByRole("button", { name: /^Edit:/ });
    expect(editButtons.length).toBeGreaterThanOrEqual(3);
    fireEvent.click(screen.getByRole("button", { name: `${translate("editor.edit")}: ${translate("editor.swarm")}` }));
    expect(screen.getByRole("button", stepName(1))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /^Step 4 of 4/ }));
    const listAgain = await screen.findByTestId("editor-issues");
    const issueButton = within(listAgain).getByRole("button", { name: new RegExp(`^${translate("research.members")}:`) });
    fireEvent.click(issueButton);
    expect(screen.getByRole("button", { name: "Step 3 of 4: Members, current step" })).toBeDefined();
    expect((await screen.findByLabelText(translate("editor.name")) as unknown as { value: string }).value).toBe("First");
  });

  it("shows the editing issue list instead of the old general sentence, opens the tab and card, and shows nothing when issues are fixed", async () => {
    const bad = saved();
    bad.team = { ...bad.team, members: bad.team.members.map((member, index) => index === 1 ? { ...member, launchSnapshot: { provider: "test", model: "" } } : member) };
    answer(bad);
    const first = editor();
    const list = await screen.findByTestId("editor-issues");
    expect(within(list).getByText(translate("createFlow.issues.model", { name: teamFixture().members[1]!.id }))).toBeDefined();
    expect(screen.queryByText(/Set a provider and model/)).toBeNull();
    expect(screen.queryByText(/Complete the required settings/)).toBeNull();
    expect(attr(button("review.apply"), "aria-disabled")).toBe("true");
    fireEvent.click(within(list).getByRole("button", { name: new RegExp(`^${translate("research.members")}:`) }));
    expect(screen.getByRole("tab", { name: /^Members/ }).getAttribute("aria-selected")).toBe("true");
    expect(rowText("role.model")).toBe(translate("research.launch.choose"));
    first.unmount();

    answer(saved());
    editor();
    await screen.findByText(translate("editor.clean"));
    expect(screen.queryByTestId("editor-issues")).toBeNull();
    expect(screen.queryByText(/Set a provider and model/)).toBeNull();
    expect(screen.queryByText(/Complete the required settings/)).toBeNull();
    expect(attr(button("review.apply"), "aria-disabled")).not.toBe("true");
  });
});
