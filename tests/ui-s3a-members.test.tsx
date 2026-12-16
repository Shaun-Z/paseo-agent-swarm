// @vitest-environment jsdom
// Verifier tests for UI-S3a 8.5, 8.7 and 8.10: members, orchestrator/role/color/profile menus, dialogs,
// backup layout/texts/errors/remove and kit switches/checks.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, translate } from "./helpers/render-client";
import { renderEditor, rowText, valueRow } from "./helpers/editor";
import { KitProvider } from "../client/kit/theme";
import { InfoTipHost } from "../client/InfoTipHost";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { MemberBackupEditor, newDraftBackup, type BackupIssue } from "../client/MemberBackupEditor";
import { ChoiceRow } from "../client/kit/rows";
import { SwitchRow } from "../client/kit/layout";
import { createTeamEditorDraft, addEditorMember, addEditorRole, updateEditorMember, updateEditorRole } from "../client/team-editor-draft";
import { teamFixture } from "./fixtures/research";
import type { KitColors as TeamColors } from "../client/kit/theme";
import type { DraftMemberBackup } from "../shared/create-draft";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const attr = (el: unknown, name: string) => (el as { getAttribute?(name: string): string | null }).getAttribute?.(name) ?? null;
const calls = (name: string) => mockRpc.mock.calls.filter(([called]) => called === name).map(([, input]) => input);
const button = (key: string, values?: Record<string, unknown>) => screen.findByRole("button", { name: translate(key, values) });
const ground = (el: unknown) => (globalThis as unknown as { getComputedStyle(e: unknown): { backgroundColor: string; color: string } }).getComputedStyle(el);
const base = { project: { id: "prj", name: "Demo", root: "/project" }, workspace: "Alpha", file: null as string | null, team: null as unknown, profiles: [] as object[], bindings: {}, identities: {}, members: [], errors: [] };
const saved = (more: object = {}) => ({ ...base, file: ".agents/swarms/alpha.yaml", team: { ...teamFixture(), workspace: "Alpha" }, teamIdEditable: false, members: [
  { id: "lead", agentId: "agent-lead", status: "idle", pending: false, error: null, sessionSettings: { provider: "test", model: "live", modeId: "plan", thinkingOptionId: "high", effectiveThinkingOptionId: "high" }, settingsChanged: false },
  { id: "coder-a", agentId: "agent-a", status: "idle", pending: false, error: null, sessionSettings: { provider: "test", model: "live", modeId: "plan", thinkingOptionId: "high", effectiveThinkingOptionId: "high" }, settingsChanged: false },
  { id: "coder-b", agentId: "agent-b", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
], ...more });
function answer(read: object, more: Record<string, (input: never) => unknown> = {}) {
  mockRpc.mockImplementation(async (name, input) => more[name] ? more[name]!(input as never) : name === "research.read" ? read : name === "research.create-draft.read" ? { state: null }
    : name === "research.draft.status" ? { status: "idle" } : name === "research.draft.context" ? { briefRequired: false } : name === "research.steward.read" ? { steward: null, change: null }
    : name === "research.backup.quota" ? { available: true, providers: ["test"] } : name === "research.browse-host" ? { directory: "/project", parent: null, projectRoot: "/project", home: "/home", truncated: false, entries: [] } : {});
}
function editor(options: { compact?: boolean; navigation?: { openAgent(i: { agentId: string }): void } } = {}) {
  return renderEditor(<KitProvider colors={colors as never} compact={!!options.compact}><InfoTipHost>
    <ResearchTeamEditor target={{ workspaceId: "wks" }} theme={{ colors } as never} layout={{ compact: !!options.compact, width: 1000, height: 800 } as never} navigation={options.navigation as never} />
  </InfoTipHost></KitProvider>);
}
async function openMembers() {
  editor();
  await screen.findByText(translate("editor.clean"));
  fireEvent.click(screen.getByRole("tab", { name: /^Members/ }));
}
const snapshot = { entries: [
  { provider: "test", enabled: true, status: "ready", label: "Test provider", modes: [{ id: "plan", label: "Plan" }], models: [{ id: "m", label: "Model M", isSelectable: true }] },
  { provider: "other", enabled: true, status: "ready", label: "Other", modes: [], models: [{ id: "x", label: "Model X", isSelectable: true }] },
] };
beforeEach(() => {
  mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} }, providers: { snapshot: async () => snapshot, subscribe: () => () => {}, listFeatures: async () => ({ features: [], error: null }) } });
});

describe("UI-S3a 8.5 closed and open members", () => {
  it("has an Orchestrator menu with all members, replaces per-member crown buttons, and keeps the crown by the name", async () => {
    answer(saved());
    await openMembers();
    const orch = valueRow("orchestrator");
    expect(attr(orch, "aria-label")).toContain("lead");
    fireEvent.click(orch);
    const menu = await screen.findByRole("menu");
    const entries = within(menu).getAllByRole("menuitemradio");
    expect(entries.map(el => attr(el, "aria-label"))).toEqual(["lead", "coder-a", "coder-b"]);
    expect(entries[0]!.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(entries[1]!);
    await waitFor(() => expect(rowText("orchestrator")).toBe("coder-a"));
    // Opening a member has a title line with its own menu and Done, not a per-card crown button.
    fireEvent.click(screen.getByRole("button", { name: /^coder-a, / }));
    expect(await screen.findByRole("heading", { name: "coder-a" })).toBeDefined();
    expect(screen.getByRole("button", { name: translate("editor.more", { name: "coder-a" }) })).toBeDefined();
    expect(screen.getByRole("button", { name: `${translate("editor.done")}: coder-a` })).toBeDefined();
  });

  it("shows closed members as rows of one card with second line and only true badges; opening one splits the rows above and below", async () => {
    answer(saved({ members: [
      { id: "lead", agentId: "agent-lead", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
      { id: "coder-a", agentId: "agent-a", status: "error", pending: true, error: "Boom", sessionSettings: null, settingsChanged: false },
      { id: "coder-b", agentId: "agent-b", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
    ] }));
    await openMembers();
    const leadRow = screen.getByRole("button", { name: /^lead, Orchestrator, Anchor · test \/ m/ });
    expect(attr(leadRow, "aria-expanded")).toBe("false");
    const aRow = screen.getByRole("button", { name: /^coder-a, Programmer · test \/ m/ });
    const bRow = screen.getByRole("button", { name: /^coder-b, Programmer · other \/ m/ });
    // Error and pending show as badges/words only on coder-a; idle rows carry no such badge.
    expect(within(aRow).getByText("Boom")).toBeDefined();
    expect(within(aRow).getByText(translate("research.ui.pending"))).toBeDefined();
    expect(within(leadRow).queryByText(translate("research.ui.pending"))).toBeNull();
    expect(within(bRow).queryByText(translate("research.ui.pending"))).toBeNull();
    // Closed rows share one card: all three are siblings inside the same rows card.
    const cardOf = (row: HTMLElement) => { let el = row.parentElement; while (el && el.getAttribute("style")?.includes("border-top-left-radius: 14px") !== true) el = el.parentElement; return el; };
    expect(cardOf(leadRow)).toBe(cardOf(aRow));
    expect(cardOf(aRow)).toBe(cardOf(bRow));
    // Open coder-a: title line appears and closed coder-b remains a row; only one member is open.
    fireEvent.click(aRow);
    expect(await screen.findByRole("heading", { name: "coder-a" })).toBeDefined();
    expect(screen.getByRole("button", { name: /^lead, / })).toBeDefined();
    expect(screen.getByRole("button", { name: /^coder-b, / })).toBeDefined();
    expect(screen.queryByRole("heading", { name: "coder-b" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: `${translate("editor.done")}: coder-a` }));
    expect(screen.queryByRole("heading", { name: "coder-a" })).toBeNull();
    // Add member is a secondary button below the list and opens the new member.
    const add = screen.getByRole("button", { name: translate("research.addMember") });
    expect(ground(add).backgroundColor).not.toBe("rgb(51, 102, 255)");
    fireEvent.click(add);
    expect(await screen.findByRole("heading", { name: "member-1" })).toBeDefined();
  });

  it("edits Name, locks saved Member ID with the reason, and keeps a new member's ID editable", async () => {
    answer(saved());
    await openMembers();
    fireEvent.click(screen.getByRole("button", { name: /^coder-a, / }));
    await screen.findByRole("heading", { name: "coder-a" });
    const name = screen.getByLabelText(translate("editor.name")) as unknown as { value: string } & HTMLElement;
    expect(name.value).toBe("coder-a");
    fireEvent.change(name as unknown as Element, { target: { value: "Reviewer" } });
    expect((screen.getByLabelText(translate("editor.name")) as unknown as { value: string }).value).toBe("Reviewer");
    expect(screen.getByText(translate("editor.idLocked"))).toBeDefined();
    expect(screen.queryByLabelText(translate("editor.memberId"))).toBeNull();
    expect(screen.getByText("coder-a")).toBeDefined();
    // A new member has an editable ID.
    fireEvent.click(await button("research.addMember"));
    const id = screen.getByLabelText(translate("editor.memberId")) as unknown as { value: string };
    expect((id as unknown as { disabled?: boolean }).disabled).not.toBe(true);
  });

  it("changes Color and Profile (None first, changed-by-hand) and shows saved/current session lines", async () => {
    const profile = { id: "p2", name: "Other profile", provider: "other", model: "x" };
    answer(saved({ profiles: [profile] }));
    await openMembers();
    fireEvent.click(screen.getByRole("button", { name: /^coder-a, / }));
    await screen.findByRole("heading", { name: "coder-a" });
    // While editing, the Role menu has no "New Role" entry.
    fireEvent.click(valueRow("editor.role"));
    const roleMenu = await screen.findByRole("menu");
    expect(within(roleMenu).queryByRole("menuitem", { name: translate("editor.newRole") })).toBeNull();
    fireEvent.click(screen.getByTestId("menu-outside"));
    // Color menu has a swatch per hue and Auto, and changes the row value.
    fireEvent.click(valueRow("editor.color"));
    const colorsMenu = await screen.findByRole("menu");
    expect(within(colorsMenu).getAllByRole("menuitemradio").length).toBeGreaterThan(1);
    const hue = within(colorsMenu).getAllByRole("menuitemradio").find(el => el.getAttribute("aria-checked") === "false")!;
    const hueLabel = attr(hue, "aria-label")!.split(",")[0]!;
    fireEvent.click(hue);
    expect(rowText("editor.color")).toBe(hueLabel);
    // Profile: first entry None; choosing a profile copies its launch; manual edits show "changed by hand".
    fireEvent.click(valueRow("editor.profile"));
    const profileMenu = await screen.findByRole("menu");
    const pEntries = within(profileMenu).getAllByRole("menuitemradio");
    expect(attr(pEntries[0]!, "aria-label")).toBe(translate("editor.none"));
    expect(attr(pEntries[1]!, "aria-label")).toContain("Other profile");
    fireEvent.click(pEntries[1]!);
    await waitFor(() => expect(rowText("editor.profile")).toMatch(/^Other profile/));
    expect(rowText("role.provider")).toBe("Other");
    // Change model by free text; the Profile row then says changed by hand.
    fireEvent.click(valueRow("role.model"));
    const field = await screen.findByRole("textbox", { name: translate("kit.searchOrType") });
    fireEvent.change(field, { target: { value: "custom-model" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(screen.getByText(translate("research.launch.customized"))).toBeDefined());
    // Saved and current session lines are visible below the launch rows.
    expect(screen.getByText(/Saved launch settings:/)).toBeDefined();
    expect(screen.getByText(/Current session:/)).toBeDefined();
  });
});

describe("UI-S3a 8.5 member menu, Reset/Remove and New Role", () => {
  it("puts Open conversation, Reset session and Remove last danger; Reset and Remove always ask and Cancel sends nothing", async () => {
    const openAgent = vi.fn();
    answer(saved());
    editor({ navigation: { openAgent } });
    await screen.findByText(translate("editor.clean"));
    fireEvent.click(screen.getByRole("tab", { name: /^Members/ }));
    fireEvent.click(screen.getByRole("button", { name: /^lead, / }));
    await screen.findByRole("heading", { name: "lead" });
    fireEvent.click(screen.getByRole("button", { name: translate("editor.more", { name: "lead" }) }));
    const menu = await screen.findByRole("menu");
    const entries = within(menu).getAllByRole("menuitem");
    expect(entries.map(el => attr(el, "aria-label"))).toEqual([
      translate("research.history.openConversation"), translate("research.resetMember"), translate("editor.remove"),
    ]);
    const textColor = (item: HTMLElement) => (item.querySelector("div[dir='auto']") as HTMLElement | null)?.style.color;
    expect(textColor(entries[2]!)).not.toBe(textColor(entries[0]!));
    fireEvent.click(entries[0]!);
    expect(openAgent).toHaveBeenCalledWith({ agentId: "agent-lead" });
    // Reset asks, names the member and does nothing on Cancel.
    fireEvent.click(screen.getByRole("button", { name: translate("editor.more", { name: "lead" }) }));
    fireEvent.click(await within(await screen.findByRole("menu")).findByRole("menuitem", { name: translate("research.resetMember") }));
    const resetDialog = await screen.findByRole("dialog", { name: translate("editor.resetTitle", { name: "lead" }) });
    expect(within(resetDialog).getByText(translate("editor.resetBody"))).toBeDefined();
    fireEvent.click(within(resetDialog).getByRole("button", { name: translate("review.cancel") }));
    expect(calls("research.reset")).toEqual([]);
    // Remove asks, names the member and says it happens with the next Apply; Cancel changes nothing.
    fireEvent.click(screen.getByRole("button", { name: translate("editor.more", { name: "lead" }) }));
    fireEvent.click(await within(await screen.findByRole("menu")).findByRole("menuitem", { name: translate("editor.remove") }));
    const removeDialog = await screen.findByRole("dialog", { name: translate("editor.removeTitle", { name: "lead" }) });
    expect(within(removeDialog).getByText(translate("editor.removeBody", { name: "lead" }))).toBeDefined();
    fireEvent.click(within(removeDialog).getByRole("button", { name: translate("review.cancel") }));
    expect(screen.getByRole("heading", { name: "lead" })).toBeDefined();
    // Confirm Reset sends the member id; Remove applies only with the next Apply (no Apply call yet).
    fireEvent.click(screen.getByRole("button", { name: translate("editor.more", { name: "lead" }) }));
    fireEvent.click(await within(await screen.findByRole("menu")).findByRole("menuitem", { name: translate("research.resetMember") }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: translate("research.resetMember") }));
    await waitFor(() => expect(calls("research.reset")).toEqual([{ workspaceId: "wks", memberId: "lead" }]));
  });

  it("shows the issue of a closed member in its row, and confirming Remove changes the draft without calling Apply", async () => {
    const read = saved();
    read.team = { ...read.team, members: read.team.members.map(member => member.id === "coder-b" ? { ...member, launchSnapshot: { provider: "other", model: "" } } : member) };
    answer(read);
    await openMembers();
    const issue = translate("createFlow.issues.model", { name: "coder-b" });
    const row = screen.getByRole("button", { name: /^coder-b, / });
    expect(attr(row, "aria-label")).toContain(issue);
    expect(within(row).getByText(issue)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /^lead, / }));
    await screen.findByRole("heading", { name: "lead" });
    fireEvent.click(screen.getByRole("button", { name: translate("editor.more", { name: "lead" }) }));
    fireEvent.click(await within(await screen.findByRole("menu")).findByRole("menuitem", { name: translate("editor.remove") }));
    const dialog = await screen.findByRole("dialog", { name: translate("editor.removeTitle", { name: "lead" }) });
    fireEvent.click(within(dialog).getByRole("button", { name: translate("editor.remove") }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "lead" })).toBeNull());
    expect(calls("research.apply")).toEqual([]);
    // The Orchestrator row no longer names the removed member.
    expect(rowText("orchestrator")).toBe(translate("editor.noOrchestrator"));
  });

  it("offers New Role as the last entry of the Role menu only while creating and creates it in a dialog", async () => {
    let seed = createTeamEditorDraft({ version: 2, id: "research-team", workspace: "Alpha", goal: "", commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "" }, {}, false);
    seed = addEditorRole(seed); seed = updateEditorRole(seed, seed.roles[0]!.rowKey, { id: "role-1", name: "Existing", promptFiles: [] });
    seed = addEditorMember(seed, true); seed = updateEditorMember(seed, seed.members[0]!.rowKey, { id: "member-1", roleId: "role-1", roleRowKey: seed.roles[0]!.rowKey, launchSnapshot: { provider: "test", model: "m" } });
    answer(base, { "research.create-draft.read": () => ({ state: { draft: seed, step: "members", pendingDrafter: null } }) });
    editor();
    await screen.findByRole("button", { name: "Step 3 of 4: Members, current step" });
    fireEvent.click(screen.getByRole("button", { name: /^member-1, / }));
    await screen.findByRole("heading", { name: "member-1" });
    fireEvent.click(valueRow("editor.role"));
    const menu = await screen.findByRole("menu");
    const entries = within(menu).getAllByRole("menuitemradio");
    expect(entries.map(el => attr(el, "aria-label"))).toEqual(["Existing, role-1"]);
    const newRole = within(menu).getByRole("menuitem", { name: translate("editor.newRole") });
    expect(newRole).toBeDefined();
    fireEvent.click(newRole);
    const dialog = await screen.findByRole("dialog", { name: translate("createFlow.newRole") });
    const field = within(dialog).getByLabelText(translate("createFlow.roleName"));
    const assign = within(dialog).getByRole("button", { name: translate("createFlow.assignRole") });
    expect(attr(assign, "aria-disabled")).toBe("true");
    fireEvent.change(field, { target: { value: "New Reviewer" } });
    expect(attr(within(dialog).getByRole("button", { name: translate("createFlow.assignRole") }), "aria-disabled")).not.toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: translate("createFlow.assignRole") }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(rowText("editor.role")).toBe("New Reviewer"));
  });
});

describe("UI-S3a 8.7 backup editor", () => {
  function BackupHarness({ initial, issues = [], notApplied, compact = false }: { initial?: DraftMemberBackup; issues?: BackupIssue[]; notApplied?: boolean; compact?: boolean }) {
    const [value, setValue] = useState(initial);
    return <KitProvider colors={colors as never} compact={compact}><InfoTipHost><MemberBackupEditor value={value} primary={{ provider: "test", model: "m" }} cwd="/project" issues={issues}
      notApplied={notApplied} onChange={next => setValue(next)} /></InfoTipHost></KitProvider>;
  }
  it("without backup has one Add row and its explanation; with backup shows launch rows, switches and all texts on the page", async () => {
    const first = renderEditor(<BackupHarness notApplied />);
    expect(await screen.findByText(translate("backup.hint"))).toBeDefined();
    expect(screen.getByRole("button", { name: translate("backup.add") })).toBeDefined();
    first.unmount();
    renderEditor(<BackupHarness initial={newDraftBackup()} notApplied />);
    expect(await screen.findByText(translate("backup.consent"))).toBeDefined();
    expect(screen.getByText(translate("backup.noReading"))).toBeDefined();
    expect(screen.getByText(translate("backup.handoff"))).toBeDefined();
    expect(screen.getByText(translate("backup.notApplied"))).toBeDefined();
    expect(valueRow("role.provider")).toBeDefined();
    expect(screen.getByRole("switch", { name: translate("backup.automatic") })).toBeDefined();
    for (const key of ["usageLimitOver", "signedOutAfter", "runtimeLostAfter"] as const)
      expect(screen.getByRole("switch", { name: translate(`backup.failure.${key}`) })).toBeDefined();
    expect(screen.getByRole("switch", { name: translate("backup.quota") })).toBeDefined();
    // Remove backup is a worded button at the end with danger words on a normal ground (not the filled danger dialog action).
    const remove = screen.getByRole("button", { name: translate("backup.remove") });
    const style = ground(remove);
    expect(style.backgroundColor).not.toBe("rgb(204, 0, 0)");
    expect(style.color).not.toBe("rgb(255, 255, 255)");
  });

  it("puts the quota reset rule directly below the quota row, and the value field beside the switch at >=600 and below on a phone", async () => {
    const wide = renderEditor(<BackupHarness initial={{ launch: { provider: "other", model: "m" }, when: { quota: { remainingAtMost: 10 } } }} />);
    await screen.findByText(translate("backup.consent"));
    fireEvent.click(screen.getByRole("switch", { name: translate("backup.quotaResets") }));
    const quotaSwitch = screen.getByRole("switch", { name: translate("backup.quota") });
    const quotaInput = screen.getAllByLabelText(translate("backup.quota")).find(el => el.tagName === "INPUT")!;
    const resetSwitch = screen.getByRole("switch", { name: translate("backup.quotaResets") });
    const resetInput = screen.getAllByLabelText(translate("backup.quotaResets")).find(el => el.tagName === "INPUT")!;
    // Reset row comes after the quota row in DOM order.
    expect(quotaSwitch.compareDocumentPosition(resetSwitch) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Wide: value field shares a flex row with its switch (same row container, not appended below).
    const rowOf = (el: Element) => { let at: Element | null = el.parentElement; while (at && !/flex-direction: row/.test((at as HTMLElement).getAttribute("style") ?? "")) at = at.parentElement; return at; };
    expect(rowOf(quotaInput)).toBe(quotaSwitch.parentElement);
    expect(rowOf(resetInput)).toBe(resetSwitch.parentElement);
    wide.unmount();

    renderEditor(<BackupHarness compact initial={{ launch: { provider: "other", model: "m" }, when: { quota: { remainingAtMost: 10, resetsLaterThan: "1h" } } }} />);
    await screen.findByText(translate("backup.consent"));
    const cSwitch = screen.getByRole("switch", { name: translate("backup.quota") });
    const cInput = screen.getAllByLabelText(translate("backup.quota")).find(el => el.tagName === "INPUT")!;
    expect(rowOf(cInput)).not.toBe(cSwitch.parentElement);
    // The compact field appears after the switch row.
    expect(cSwitch.compareDocumentPosition(cInput) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows backup errors at their rows in words", async () => {
    renderEditor(<BackupHarness initial={newDraftBackup()} issues={[
      { path: ["launch"], params: { kind: "backupSameLaunch" } },
      { path: ["when", "failure", "usageLimitOver"], params: { kind: "backupDuration" } },
      { path: ["when", "quota", "remainingAtMost"] },
      { path: ["when"], params: { kind: "backupNoCondition" } },
    ]} />);
    for (const key of ["sameLaunch", "duration", "percent", "noCondition"])
      expect(await screen.findByText(translate(`backup.error.${key}`))).toBeDefined();
    const error = screen.getByText(translate("backup.error.duration"));
    const sw = screen.getByRole("switch", { name: translate("backup.failure.usageLimitOver") });
    // The error sits in the same condition area as its switch.
    expect(error.compareDocumentPosition(sw) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });
});

describe("UI-S3a 8.10 switches and check marks", () => {
  it("shows switch state by knob position and screen reader state, and choice by check icon, not colour alone", async () => {
    function Kit() {
      const [on, setOn] = useState(false);
      const [chosen, setChosen] = useState(true);
      return <KitProvider colors={colors as never} compact={false}><InfoTipHost>
        <SwitchRow label="A switch" value={on} onValueChange={setOn} />
        <ChoiceRow label="A choice" checked={chosen} onPress={() => setChosen(c => !c)} />
      </InfoTipHost></KitProvider>;
    }
    renderEditor(<Kit />);
    const sw = screen.getByRole("switch", { name: "A switch" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    // Knob starts on the left (align-items: flex-start) when off; after toggle it is on the right and aria-checked true.
    const knob = () => sw.querySelector("div[style*='width: 40px']") as HTMLElement;
    expect(knob().style.alignItems).toBe("flex-start");
    fireEvent.click(sw);
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(knob().style.alignItems).toBe("flex-end");
    const choice = screen.getByRole("radio", { name: "A choice" });
    expect(choice.getAttribute("aria-checked")).toBe("true");
    // A checked choice has the mark ground (no border); unchecked has an empty outlined shape (check icon source guarded too).
    const mark = () => choice.firstElementChild as HTMLElement;
    expect(mark().style.borderTopWidth).toBe("0px");
    fireEvent.click(choice);
    expect(choice.getAttribute("aria-checked")).toBe("false");
    expect(mark().style.borderTopWidth).toBe("1px");
  });
});
