// @vitest-environment jsdom
// Verifier spec tests for UI-S3b (section 9 v1.12) not already covered by baseline comparison.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { KitProvider } from "../client/kit/theme";
import { InfoTipHost } from "../client/InfoTipHost";
import { PromptFilePicker } from "../client/PromptFilePicker";
import { TeamConfigTransfer } from "../client/TeamConfigTransfer";
import { GitTeamImport } from "../client/GitTeamImport";
import { BrowserHead, BrowserList } from "../client/editor/FileBrowser";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { gitTeamChanges } from "../shared/git-team";
import { ResearchTeamSchema } from "../shared/research-team";
import { SpawnPolicySchema } from "../shared/spawn-policy";
import { teamFixture } from "./fixtures/research";

const colors = { surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000" } as never;
const calls = (name: string) => mockRpc.mock.calls.filter(([called]) => called === name).map(([, input]) => JSON.parse(JSON.stringify(input ?? null)));
const button = (key: string, values?: Record<string, unknown>) => screen.getByRole("button", { name: translate(key, values) });
const setupPaseo = () => mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} }, providers: { subscribe: () => () => {}, snapshot: async () => ({ entries: [] }), listFeatures: async () => ({ features: [], error: null }) } });
function surface(read: object = {}, rpc: Record<string, (input: unknown) => unknown> = {}, target: { workspaceId: string } | { projectId: string } = { workspaceId: "wks" }) {
  setupPaseo();
  const state = { project: { id: "prj", name: "Demo", root: "/project" }, workspace: "Alpha", file: ".agents/swarms/alpha.yaml", team: teamFixture(), teamIdEditable: false, profiles: [], bindings: {}, identities: {}, members: [], errors: [], dismissedHints: [], ...read };
  mockRpc.mockImplementation(async (name, input) => name === "research.read" ? state : name === "research.create-draft.read" ? { state: null } : name === "research.steward.read" ? { steward: null, change: null } : rpc[name]?.(input) ?? input ?? {});
  return renderEditor(<ResearchTeamEditor target={target} theme={{ colors } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />);
}

beforeEach(() => { mockPaseo.mockReset(); });

describe("9.1-9.3 Roles, prompt files and permissions", () => {
  it("shows Roles as rows of one card, opens one with Done, and asks before Remove Role names the members", async () => {
    const team = teamFixture();
    team.roles[1] = { ...team.roles[1]!, promptFiles: [] };
    surface({ team });
    fireEvent.click(await screen.findByRole("tab", { name: /^Roles/ }));
    // Closed Roles share one card; the empty prompt files are a state line, not a field label.
    const anchor = screen.getByRole("button", { name: /^Anchor, prompts\/anchor\.md, Default ·/ });
    const programmer = screen.getByRole("button", { name: /^Programmer, No prompt files: shared swarm instructions only, Default ·/ });
    let cardA = anchor.parentElement, cardB = programmer.parentElement;
    while (cardA && !(cardA.getAttribute("style") ?? "").includes("border-top-left-radius: 14px")) cardA = cardA.parentElement;
    while (cardB && !(cardB.getAttribute("style") ?? "").includes("border-top-left-radius: 14px")) cardB = cardB.parentElement;
    expect(cardA).toBe(cardB);
    fireEvent.click(programmer);
    expect(screen.getByRole("heading", { name: "Programmer" })).toBeDefined();
    expect(screen.getByRole("button", { name: translate("editor.more", { name: "Programmer" }) })).toBeDefined();
    expect(screen.getByRole("button", { name: `${translate("editor.done")}: Programmer` })).toBeDefined();
    // The open Role has Name, ID, Prompt files and Permissions groups.
    expect(screen.getByLabelText(translate("role.name"))).toBeDefined();
    expect(screen.getByLabelText(translate("research.roleId"))).toBeDefined();
    expect(screen.getByRole("heading", { name: translate("editor.promptFiles") })).toBeDefined();
    expect(screen.getByRole("heading", { name: translate("permissions.title") })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: translate("editor.more", { name: "Programmer" }) }));
    fireEvent.click(await screen.findByRole("menuitem", { name: translate("editor.removeRole") }));
    const dialog = within(await screen.findByRole("dialog", { name: translate("editor.removeRoleTitle", { name: "Programmer" }) }));
    expect(dialog.getByText(translate("editor.removeRoleUsed", { members: "coder-a, coder-b" }))).toBeDefined();
    fireEvent.click(dialog.getByRole("button", { name: translate("review.cancel") }));
    expect(screen.getByRole("heading", { name: "Programmer" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: translate("editor.more", { name: "Programmer" }) }));
    fireEvent.click(await screen.findByRole("menuitem", { name: translate("editor.removeRole") }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: translate("editor.removeRole") }));
    expect(screen.getByRole("button", { name: translate("review.addRole") })).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Programmer, / })).toBeNull();
  });

  it("keeps prompt files as rows with remove, Choose files dialog and Type a path splitting; empty state sentence", async () => {
    setupPaseo();
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.prompt-files") return { directory: "", parent: null, truncated: false, entries: [{ name: "a.md", path: "prompts/a.md", kind: "file" }, { name: "b.md", path: "prompts/b.md", kind: "file" }] };
      if (name === "research.read") return { project: { id: "prj", name: "Demo", root: "/project" }, workspace: "Alpha", file: ".agents/swarms/alpha.yaml", team: teamFixture(), teamIdEditable: false, profiles: [], bindings: {}, identities: {}, members: [], errors: [], dismissedHints: [] };
      if (name === "research.steward.read") return { steward: null, change: null };
      if (name === "research.create-draft.read") return { state: null };
      return input ?? {};
    });
    renderEditor(<ResearchTeamEditor target={{ workspaceId: "wks" }} theme={{ colors } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />);
    fireEvent.click(await screen.findByRole("tab", { name: /^Roles/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Anchor/ }));
    fireEvent.click(screen.getByRole("button", { name: translate("editor.removeFile", { file: "prompts/anchor.md" }) }));
    expect(screen.getByText(translate("editor.noFiles"))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: `${translate("editor.typePath")}: ${translate("editor.promptFiles")}` }));
    fireEvent.change(screen.getByLabelText(translate("research.rolePrompts")), { target: { value: "x.md, y.md\nz.md" } });
    fireEvent.click(screen.getByRole("button", { name: `${translate("editor.done")}: ${translate("editor.typePath")}` }));
    expect(screen.getByRole("button", { name: translate("editor.removeFile", { file: "y.md" }) })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: `${translate("editor.chooseFiles")}: ${translate("editor.promptFiles")}` }));
    const dialog = within(await screen.findByRole("dialog", { name: translate("research.picker.choose") }));
    expect(calls("research.prompt-files")[0]).toEqual({ workspaceId: "wks", directory: "" });
    expect(await dialog.findByRole("checkbox", { name: "a.md" })).toBeDefined();
    fireEvent.click(dialog.getByRole("checkbox", { name: "b.md" }));
    expect(dialog.getByRole("checkbox", { name: "b.md" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(dialog.getByRole("button", { name: translate("editor.done") }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows permissions as Segmented, rows with switches, short meanings, provider warnings only while on, scope check marks and names with IDs", async () => {
    const team = teamFixture();
    team.members[1] = { ...team.members[1]!, name: "Ada" };
    team.roles[0] = { ...team.roles[0]!, grants: [{ capability: "team.message", scope: ["coder-a", "gone"] }] };
    surface({ team }, { "research.apply": () => ({ workspaceId: "wks", file: "f" }) });
    fireEvent.click(await screen.findByRole("tab", { name: /^Roles/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Anchor/ }));
    const perms = screen.getByRole("tablist", { name: translate("permissions.title") });
    expect(within(perms).getByRole("tab", { name: translate("permissions.default") }).getAttribute("aria-selected")).toBe("false");
    expect(within(perms).getByRole("tab", { name: translate("permissions.custom") }).getAttribute("aria-selected")).toBe("true");
    // Custom explanation is text on the page, not only a tip.
    expect(screen.getByText(translate("permissions.customHelp"))).toBeDefined();
    // Nine permission switches and one-line meanings.
    expect(screen.getAllByRole("switch")).toHaveLength(9);
    expect(screen.getByText(translate("permissions.short.teamMessage"))).toBeDefined();
    // Provider warning is visible only while the permission is on.
    expect(screen.queryByText(translate("permissions.capabilities.shell.warning"))).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: translate("permissions.capabilities.shell.label") }));
    expect(screen.getByText(translate("permissions.capabilities.shell.warning"))).toBeDefined();
    fireEvent.click(screen.getByRole("switch", { name: translate("permissions.capabilities.shell.label") }));
    expect(screen.queryByText(translate("permissions.capabilities.shell.warning"))).toBeNull();
    // Scope row below the permission: "Applies to", opened list has check marks; names have IDs as second line; unknown stays visible.
    const scopeRow = screen.getByRole("button", { name: new RegExp(`^Scope for ${translate("permissions.capabilities.teamMessage.label")}`) });
    expect(scopeRow.getAttribute("aria-label")).toContain("Ada, gone");
    expect(scopeRow.getAttribute("aria-label")).toContain(translate("permissions.unknownIds", { ids: "gone" }));
    fireEvent.click(scopeRow);
    expect(screen.getByText(translate("permissions.emptyScope"))).toBeDefined();
    const ada = screen.getByRole("checkbox", { name: "Ada, coder-a" });
    expect(ada.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("coder-a")).toBeDefined();
    const unknown = screen.getByRole("checkbox", { name: "gone" });
    expect(unknown).toBeDefined();
    expect(screen.getByText(translate("permissions.unknownRecipient"))).toBeDefined();
    fireEvent.click(unknown);
    fireEvent.click(button("review.apply"));
    await waitFor(() => expect(calls("research.apply")).toHaveLength(1));
    const applied = calls("research.apply")[0] as { team: { roles: Array<{ id: string; grants?: unknown }> } };
    expect(applied.team.roles.find(role => role.id === "anchor")?.grants).toEqual([{ capability: "team.message", scope: ["coder-a"] }]);
    // Paths/hosts scope uses a text field and says the empty scope sentence beside it.
    fireEvent.click(screen.getByRole("switch", { name: translate("permissions.capabilities.filesRead.label") }));
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^Scope for ${translate("permissions.capabilities.filesRead.label")}`) }));
    expect(screen.getByLabelText(translate("permissions.globs"))).toBeDefined();
    expect(screen.getAllByText(new RegExp(translate("permissions.emptyScope"))).length).toBeGreaterThan(0);
  });
});

describe("9.4 limits and 9.5-9.6 generated members and dialogs", () => {
  it("places the three limit sections below Basics, each saying it saves on its own, with Save/Undo only when changed", async () => {
    const team = teamFixture();
    team.spawnPolicy = SpawnPolicySchema.parse({ autoApprove: true, maxGeneratedMembers: 4, maxDepth: 2, allowedProviders: ["claude"] });
    team.concurrency = { perProvider: { claude: 2 } };
    surface({ team, concurrencyStatus: { available: true, providers: [{ provider: "claude", running: 1, queued: 2 }] }, automaticContinue: false });
    await screen.findByText(translate("spawn.policy"));
    const prompts = screen.getByRole("heading", { name: translate("editor.commonPromptFiles") });
    const spawnHeading = screen.getByRole("heading", { name: translate("spawn.policy") });
    const concHeading = screen.getByRole("heading", { name: translate("concurrency.title") });
    const contHeading = screen.getByRole("heading", { name: translate("automaticContinue.title") });
    for (const heading of [spawnHeading, concHeading, contHeading]) expect(prompts.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(spawnHeading.compareDocumentPosition(concHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(concHeading.compareDocumentPosition(contHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText(translate("limits.ownSave")).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(translate("limits.atOnce"))).toBeDefined();
    expect(screen.getByText(translate("concurrency.counts", { running: 1, queued: 2 }))).toBeDefined();
    expect(screen.getAllByPlaceholderText(translate("concurrency.unlimited")).length).toBeGreaterThan(0);
    // Save/Undo appear only when the section changed; Undo restores.
    expect(screen.queryByRole("button", { name: translate("spawn.save") })).toBeNull();
    expect(screen.queryByRole("button", { name: translate("concurrency.save") })).toBeNull();
    fireEvent.change(screen.getByLabelText(translate("spawn.maxDepth")), { target: { value: "3" } });
    expect(button("spawn.save")).toBeDefined();
    expect(screen.getByRole("button", { name: `${translate("limits.undo")}: ${translate("spawn.save")}` })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: `${translate("limits.undo")}: ${translate("spawn.save")}` }));
    expect(screen.queryByRole("button", { name: translate("spawn.save") })).toBeNull();
    expect((screen.getByLabelText(translate("spawn.maxDepth")) as unknown as { value: string }).value).toBe("2");
    // Invalid rate shows its reason and disables Save.
    fireEvent.click(screen.getByRole("switch", { name: translate("spawn.rateEnabled") }));
    fireEvent.change(screen.getByLabelText(translate("spawn.rateMaxSpawns")), { target: { value: "1001" } });
    expect(screen.getByText(translate("spawn.rateInvalid"))).toBeDefined();
    expect(button("spawn.save").getAttribute("aria-disabled")).toBe("true");
    // Stop all is at the end, words in danger colour on the normal ground.
    const stop = button("spawn.stopAll");
    expect((globalThis as unknown as { getComputedStyle(e: unknown): { color: string; backgroundColor: string } }).getComputedStyle(stop).backgroundColor).not.toBe("rgb(204, 0, 0)");
    // Automatic continue texts stay visible.
    for (const key of ["automaticContinue.cost", "automaticContinue.host", "automaticContinue.usageMonitor"] as const) expect(screen.getByText(translate(key))).toBeDefined();
  });

  it("counts only generated members with a session in Stop all, and keeps the disable rule for no sessions", async () => {
    const team = teamFixture();
    team.spawnPolicy = SpawnPolicySchema.parse({ autoApprove: false, maxGeneratedMembers: 4, maxDepth: 2, allowedProviders: ["claude"] });
    const generated = [
      { id: "helper", name: "Helper", roleId: "generated-helper", launchSnapshot: { provider: "claude", model: "m" } },
      { id: "idle-gen", name: "Idle Gen", roleId: "generated-helper", launchSnapshot: { provider: "claude", model: "m" } },
    ];
    const members = [
      ...teamFixture().members.map(member => ({ id: member.id, agentId: `agent-${member.id}`, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false })),
      { id: "helper", agentId: "agent-h", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
      { id: "idle-gen", agentId: null, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
    ];
    const view = surface({ team, generatedMembers: generated, members });
    fireEvent.click(await screen.findByRole("button", { name: translate("spawn.stopAll") }));
    expect(within(screen.getByRole("dialog")).getByText(`${translate("spawn.stopAllBody", { count: 1 })} ${translate("spawn.stopAllOff")}`)).toBeDefined();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: translate("review.cancel") }));
    view.unmount();
    // No member has a session but a generated member is listed: hasMembers is unchanged, so Stop all is still offered and says none is running.
    surface({ team, generatedMembers: [generated[1]!], members: [...teamFixture().members.map(member => ({ id: member.id, agentId: `agent-${member.id}`, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false })), { id: "idle-gen", agentId: null, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false }] });
    const stop = await screen.findByRole("button", { name: translate("spawn.stopAll") });
    expect(stop.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(stop);
    expect(within(screen.getByRole("dialog")).getByText(`${translate("spawn.stopAllNone")} ${translate("spawn.stopAllOff")}`)).toBeDefined();
  });

  it("shows generated members below Members with settings and the secondary Promote at the head", async () => {
    const generated = [{ id: "helper", name: "Helper", roleId: "generated-helper", launchSnapshot: { provider: "claude", model: "m" } }];
    const members = [
      ...teamFixture().members.map(member => ({ id: member.id, agentId: `agent-${member.id}`, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false })),
      { id: "helper", agentId: "agent-h", status: "idle", pending: false, error: null, sessionSettings: { provider: "claude", model: "m", modeId: "plan", thinkingOptionId: "high", effectiveThinkingOptionId: "high" }, settingsChanged: false },
    ];
    surface({ generatedMembers: generated, members });
    fireEvent.click(await screen.findByRole("tab", { name: /^Members/ }));
    const generatedHeading = await screen.findByRole("heading", { name: translate("generatedMembers.title") });
    const addMember = button("research.addMember");
    expect(addMember.compareDocumentPosition(generatedHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const row = screen.getByRole("button", { name: /^Helper, generated-helper · claude \/ m/ });
    const promote = screen.getByRole("button", { name: translate("promotion.start") });
    expect(promote.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect((globalThis as unknown as { getComputedStyle(e: unknown): { backgroundColor: string } }).getComputedStyle(promote).backgroundColor).not.toBe("rgb(51, 102, 255)");
    fireEvent.click(row);
    expect(screen.getByText(/Saved launch settings:/)).toBeDefined();
    expect(screen.getByText(/Current session:/)).toBeDefined();
    expect(screen.getByRole("button", { name: `${translate("generatedMembers.remove")}: Helper` })).toBeDefined();
  });

  it("uses dialogs with ordered steps for promotion and move; interrupted move is a Members Notice with Continue", async () => {
    const uuid = "4f2a91c0-1d2e-4f3a-8b4c-5d6e7f809102", hash = "a".repeat(64);
    const target = { teamId: "payments", workspace: "Payments", file: "payments.yaml", workspaceId: "wks-2" };
    const request = { workspaceId: "wks", target: { kind: "existing", teamId: "payments" }, members: [{ memberId: "coder-a" }], migrationId: uuid, previewHash: hash };
    const preview = { migrationId: uuid, previewHash: hash, target, orchestratorMemberId: "lead", preselectedOrchestrator: false, items: [], roles: [], sourceMembersRemoved: [], sourceRolesRemoved: [], sourceScopeChanges: [], archives: [], conflicts: [] };
    surface({ generatedMembers: [{ id: "helper", name: "Helper", roleId: "generated-helper", launchSnapshot: { provider: "claude", model: "m" } }],
      members: [{ id: "lead", agentId: "agent-lead", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
        { id: "helper", agentId: "agent-h", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false }] }, {
      "research.member-migration.targets": () => ({ targets: [target], pending: [{ request, preview }] }),
      "research.generated-member.promotion-preview": () => ({ promotionId: uuid, previewHash: hash, items: [] }),
    });
    fireEvent.click(await screen.findByRole("tab", { name: /^Members/ }));
    // The interrupted move is visible on the page as a Notice with Continue (no dialog yet).
    const continueButton = await screen.findByRole("button", { name: translate("migration.continue") });
    expect(screen.getByText(translate("migration.resumeNote"))).toBeDefined();
    fireEvent.click(continueButton);
    const dialog = within(await screen.findByRole("dialog", { name: translate("migration.start") }));
    expect(dialog.getByText(translate("migration.resumeNote"))).toBeDefined();
    expect(dialog.getByRole("button", { name: translate("migration.resume") })).toBeDefined();
    fireEvent.click(dialog.getByRole("button", { name: translate("review.cancel") }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText(translate("migration.resumeNote"))).toBeDefined();
    // Promotion dialog shows step 1 and step 2 with confirm only after a current preview.
    const promote = screen.getByRole("button", { name: translate("promotion.start") });
    fireEvent.click(promote);
    const pdialog = within(await screen.findByRole("dialog", { name: translate("promotion.start") }));
    expect(pdialog.getByText(`1. ${translate("promotion.stepMembers")}`)).toBeDefined();
    expect(pdialog.getByText(`2. ${translate("promotion.stepPreview")}`)).toBeDefined();
    expect(pdialog.getByText(translate("promotion.noPreview"))).toBeDefined();
    expect(pdialog.getByRole("button", { name: translate("promotion.confirm") }).getAttribute("aria-disabled")).toBe("true");
    expect(pdialog.queryByRole("button", { name: /More actions/ })).toBeNull();
  });
});

describe("#4154 migration-targets read and failure locality", () => {
  it("reads targets only on Members of a saved Workspace swarm, once, and shows a failure only in the Move dialog", async () => {
    surface({}, { "research.member-migration.targets": () => { throw new Error("The Project is locked."); } });
    await screen.findByRole("tab", { name: /^Members/ });
    expect(calls("research.member-migration.targets")).toEqual([]);
    fireEvent.click(screen.getByRole("tab", { name: /^Members/ }));
    await waitFor(() => expect(calls("research.member-migration.targets")).toEqual([{ workspaceId: "wks" }]));
    fireEvent(window as never, new Event("visibilitychange", { bubbles: true }) as never);
    await new Promise(done => setTimeout(done, 150)); // no polling retry
    expect(calls("research.member-migration.targets")).toHaveLength(1);
    expect(screen.queryByText(/The Project is locked/)).toBeNull();
    expect(screen.getByText(translate("research.members"))).toBeDefined();
    fireEvent.click(button("migration.start"));
    expect(await screen.findByText(/The Project is locked/)).toBeDefined();
    expect(within(screen.getByRole("dialog")).getByText(/The Project is locked/)).toBeDefined();
    await waitFor(() => expect(calls("research.member-migration.targets")).toHaveLength(2));
  });

  it("does not read targets for a Project editor and does not poll while Members is shown", async () => {
    const team = teamFixture();
    surface({ team }, { "research.member-migration.targets": () => ({ targets: [], pending: [] }) }, { projectId: "prj" });
    await screen.findByRole("tab", { name: /^Members/ });
    fireEvent.click(screen.getByRole("tab", { name: /^Members/ }));
    await new Promise(done => setTimeout(done, 100));
    expect(calls("research.member-migration.targets")).toEqual([]);
  });
});

describe("9.7 file browser, 9.8-9.9 dialogs and 9.14 no loss after success", () => {
  const listingData = { directory: "/project/files", parent: "/project", projectRoot: "/project", home: "/home/dev", truncated: true, entries: [
    { name: "docs", path: "/project/files/docs", kind: "directory" }, { name: "a.md", path: "/project/files/a.md", kind: "file" }, { name: "c.md", path: "/project/files/c.md", kind: "file" },
  ] };
  it("uses one browser with Up/Project/Home as words on desktop, icons on compact, filter, folder/file rows, marks and limits texts", async () => {
    mockRpc.mockImplementation(async (name, input) => name === "research.prompt-files" ? listingData : input ?? {});
    const chosen: string[] = [];
    function Picker() {
      const [selected, setSelected] = useState<string[]>([]);
      return <KitProvider colors={colors} compact={false}><InfoTipHost><PromptFilePicker open onClose={() => {}} target={{ workspaceId: "wks" }} selected={selected} onChange={files => { chosen.splice(0, chosen.length, ...files); setSelected(files); }} /></InfoTipHost></KitProvider>;
    }
    const view = renderClient(<Picker />);
    const dialog = within(await screen.findByRole("dialog", { name: translate("research.picker.choose") }));
    expect(dialog.getByRole("button", { name: translate("research.picker.up") }).textContent).toContain(translate("research.picker.up"));
    expect(dialog.getByRole("button", { name: translate("research.hostBrowser.project") }).textContent).toContain(translate("research.hostBrowser.project"));
    expect(dialog.getByRole("button", { name: translate("research.picker.refresh") })).toBeDefined();
    // Folder/file rows; folder opens, file checks and adds.
    expect(await dialog.findByRole("button", { name: "docs" })).toBeDefined();
    fireEvent.click(dialog.getByRole("checkbox", { name: "a.md" }));
    expect(chosen).toContain("/project/files/a.md");
    expect(dialog.getByRole("checkbox", { name: "a.md" }).getAttribute("aria-checked")).toBe("true");
    expect(dialog.getByText(translate("research.picker.truncated"))).toBeDefined();
    fireEvent.change(dialog.getByLabelText(translate("research.picker.filter")), { target: { value: "a" } });
    expect(dialog.queryByRole("checkbox", { name: "c.md" })).toBeNull();
    fireEvent.change(dialog.getByLabelText(translate("research.picker.filter")), { target: { value: "zzz" } });
    expect(dialog.getByText(translate("research.picker.empty"))).toBeDefined();
    view.unmount();

    const compactView = renderClient(<KitProvider colors={colors} compact><InfoTipHost><PromptFilePicker open onClose={() => {}} target={{ workspaceId: "wks" }} selected={[]} onChange={() => {}} /></InfoTipHost></KitProvider>);
    const compactDialog = within(await screen.findByRole("dialog", { name: translate("research.picker.choose") }));
    const project = compactDialog.getByRole("button", { name: translate("research.hostBrowser.project") });
    expect(project.getAttribute("aria-label")).toBe(translate("research.hostBrowser.project"));
    expect(project.textContent).toBe("");
    compactView.unmount();

    // Browse-head directly with an error and a filter input (mobile and desktop share it).
    const headView = renderClient(<KitProvider colors={colors} compact={false}><InfoTipHost><BrowserHead listing={{ data: { parent: null, entries: [], truncated: false }, error: "Cannot list folder", isFetching: false, refetch: () => undefined }} path={<span>Path</span>} filter="" onFilter={() => {}} onNavigate={() => {}} /></InfoTipHost></KitProvider>);
    expect(headView.getByRole("textbox", { name: translate("research.picker.filter") })).toBeDefined();
    headView.unmount();
  });

  it("shows the outside-package error and keeps prompt-file check marks", async () => {
    mockRpc.mockImplementation(async (name) => name === "research.prompt-files" ? { directory: "", parent: null, truncated: false, entries: [{ name: "outside.md", path: "/outside/outside.md", kind: "file" }] } : {});
    const chosen: string[] = [];
    renderClient(<KitProvider colors={colors} compact={false}><InfoTipHost><PromptFilePicker open onClose={() => {}} packageDirectory="/project/.agents/swarms/p/prompts" target={{ workspaceId: "wks" }} selected={[]} onChange={files => chosen.push(...files)} /></InfoTipHost></KitProvider>);
    const dialog = within(await screen.findByRole("dialog", { name: translate("research.picker.choose") }));
    fireEvent.click(await dialog.findByRole("checkbox", { name: "outside.md" }));
    expect(chosen).toEqual([]);
    expect(dialog.getByText(translate("swarmPackage.outside"))).toBeDefined();
  });

  it("hides the lost text after a successful Load and after a successful Git import", async () => {
    const browse = { directory: "/project/files", parent: "/project", projectRoot: "/project", home: "/home", truncated: false, entries: [{ name: "team.yaml", path: "/project/files/team.yaml", kind: "file" }] };
    const readState = { project: { id: "prj", name: "Demo", root: "/project" }, workspace: null, file: null, team: null, teamIdEditable: false, profiles: [], bindings: {}, identities: {}, members: [], errors: [], dismissedHints: [] };
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return readState;
      if (name === "research.browse-host") return browse;
      if (name === "research.load") return { file: "/project/files/team.yaml", team: teamFixture() };
      if (name === "research.steward.read") return { steward: null, change: null };
      if (name === "research.create-draft.read") return { state: null };
      return input ?? {};
    });
    setupPaseo();
    const loadView = renderEditor(<ResearchTeamEditor target={{ projectId: "prj" }} theme={{ colors } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />);
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Unsaved" } });
    fireEvent.click(button("editor.actions"));
    fireEvent.click(await screen.findByRole("menuitem", { name: translate("editor.loadFile") }));
    expect(await screen.findByText(translate("editor.loseOnLoad"))).toBeDefined();
    fireEvent.click(await screen.findByRole("button", { name: "team.yaml" }));
    fireEvent.click(button("research.transfer.loadDraft"));
    expect(await screen.findByText(translate("research.transfer.loaded", { file: "/project/files/team.yaml" }))).toBeDefined();
    expect(screen.queryByText(translate("editor.loseOnLoad"))).toBeNull();
    expect(calls("research.load")).toEqual([{ projectId: "prj", path: "/project/files/team.yaml" }]);
    loadView.unmount();

    const before = teamFixture();
    const incoming = ResearchTeamSchema.parse({ ...before, members: [...before.members, { id: "coder-c", roleId: "programmer", launchSnapshot: { provider: "test", model: "m" } }] });
    const changes = gitTeamChanges(before, incoming);
    mockRpc.mockReset();
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.git.fetch") return { sourceId: "s", commit: "c", configFiles: ["team.yaml"] };
      if (name === "research.git.compare") return { planId: "p", commit: "c", configFile: "team.yaml", before, incoming, changes };
      if (name === "research.git.import") return { file: "team.yaml", team: incoming, changedFiles: [] };
      return input ?? {};
    });
    renderEditor(<GitTeamImport open loses="Unsaved work will be lost." onClose={() => {}} target={{ projectId: "prj" }} onImported={async () => {}} onBusyChange={() => {}} />);
    expect(screen.getByText("Unsaved work will be lost.")).toBeDefined();
    fireEvent.change(screen.getByLabelText(translate("research.git.repository")), { target: { value: "https://example.com/team.git" } });
    fireEvent.click(button("research.git.fetch"));
    fireEvent.click(await screen.findByRole("button", { name: translate("research.git.compare") }));
    await screen.findAllByRole("checkbox");
    fireEvent.click(button("research.git.selectAll"));
    fireEvent.click(button("research.git.importSelected"));
    expect(await screen.findByText(translate("research.git.imported", { file: "team.yaml" }))).toBeDefined();
    expect(screen.queryByText("Unsaved work will be lost.")).toBeNull();
  });
});
