// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { Text } from "react-native";
import { describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, translate } from "./helpers/render-client";
import { chooseAction, chooseFrom, renderEditor, typePaths } from "./helpers/editor";
import { teamFixture } from "./fixtures/research";
import { ConcurrencyControls } from "../client/ConcurrencyControls";
import { PromptFiles } from "../client/editor/PromptFiles";
import { MemberMigration } from "../client/MemberMigration";
import { MemberPromotion } from "../client/MemberPromotion";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { SpawnControls } from "../client/SpawnControls";
import { InfoTip } from "../client/InfoTip";
import { Dialog } from "../client/kit/Dialog";
import { KitProvider } from "../client/kit/theme";
import { TeamConfigTransfer } from "../client/TeamConfigTransfer";
import { SpawnPolicySchema } from "../shared/spawn-policy";

const layout = { compact: false, width: 1000, height: 800 } as never, colors = new Proxy({}, { get: () => "#808080" }), theme = { colors } as never;
const sent = (name: string) => mockRpc.mock.calls.filter(([called]) => called === name).map(([, input]) => input);
const button = (key: string, values?: Record<string, unknown>) => screen.getByRole("button", { name: translate(key, values) });
const press = (key: string, values?: Record<string, unknown>) => fireEvent.click(button(key, values));
const off = (element: unknown) => (element as { getAttribute(name: string): string | null }).getAttribute("aria-disabled") === "true";
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const uuid = "4f2a91c0-1d2e-4f3a-8b4c-5d6e7f809102", hash = "a".repeat(64);
const generated = [{ id: "helper", name: "Helper", roleId: "generated-helper", launchSnapshot: { provider: "claude", model: "m" } }];
const surface = (read: object, rpc: Record<string, (input: unknown) => unknown> = {}, target: { workspaceId: string } | { projectId: string } = { workspaceId: "wks" }) => {
  mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} }, providers: { snapshot: async () => ({ entries: [] }), subscribe: () => () => {}, listFeatures: async () => ({ features: [], error: null }) } });
  const state = { project: { id: "prj", name: "Demo", root: "/project" }, workspace: "research", file: ".agents/swarms/research.yaml", team: teamFixture(), profiles: [], bindings: {}, identities: {}, members: [], errors: [], ...read };
  mockRpc.mockImplementation(async (name, input) => name === "research.read" ? state : name === "research.create-draft.read" ? { state: null } : rpc[name]?.(input) ?? {});
  renderEditor(<ResearchTeamEditor target={target} theme={theme} layout={layout} />);
};

describe("limits that do not wait for Apply", () => {
  const policy = SpawnPolicySchema.parse({ autoApprove: true, maxGeneratedMembers: 4, maxDepth: 2, allowedProviders: ["claude"] });
  const spawn = (memberCount = 0) => { mockRpc.mockImplementation(async (name, input) => name === "research.spawn-policy.set" ? input : { terminated: [], failed: [] });
    renderEditor(<SpawnControls preferences={{ workspaceId: "wks", dismissedHints: [] }} saved={policy} hasMembers={memberCount > 0} memberCount={memberCount} roles={[]} />); };

  it("offers Save and Undo only while something changed", () => {
    spawn();
    expect(screen.queryByRole("button", { name: translate("spawn.save") })).toBeNull();
    type(translate("spawn.maxDepth"), "3");
    expect(button("spawn.save")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: `${translate("limits.undo")}: ${translate("spawn.save")}` }));
    expect((screen.getByLabelText(translate("spawn.maxDepth")) as unknown as { value: string }).value).toBe("2");
    expect(screen.queryByRole("button", { name: translate("spawn.save") })).toBeNull();
  });

  it("asks before it allows a provider, and Save waits for the answer", async () => {
    spawn();
    fireEvent.click(screen.getByRole("switch", { name: "codex" }));
    expect(screen.getByText(`${translate("spawn.warning")} ${translate("generatedMembers.limitCodex")}`)).toBeDefined();
    expect(screen.getByRole("switch", { name: "codex" }).getAttribute("aria-checked")).toBe("false");
    type(translate("spawn.maxGeneratedMembers"), "5");
    expect(off(button("spawn.save"))).toBe(true);
    press("spawn.enable", { provider: "codex" });
    press("spawn.save");
    await waitFor(() => expect(sent("research.spawn-policy.set")).toEqual([{ workspaceId: "wks", policy: { ...policy, maxGeneratedMembers: 5, allowedProviders: ["claude", "codex"] } }]));
  });

  it("names how many members Stop all ends, and sends nothing when the user cancels", async () => {
    spawn(3);
    press("spawn.stopAll");
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(`${translate("spawn.stopAllBody", { count: 3 })} ${translate("spawn.stopAllOff")}`)).toBeDefined();
    fireEvent.click(dialog.getByRole("button", { name: translate("review.cancel") }));
    expect(mockRpc).not.toHaveBeenCalled();
    press("spawn.stopAll");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: translate("spawn.stopAll") }));
    await waitFor(() => expect(mockRpc.mock.calls.map(([, input]) => input)).toEqual([{ workspaceId: "wks" }]));
  });

  it("counts only generated members with a session for Stop all", async () => {
    const without = { ...generated[0]!, id: "gone", name: "Gone" };
    surface({ generatedMembers: [...generated, without], members: [{ id: "helper", agentId: "agent-helper", status: "idle" }, { id: "gone", agentId: null, status: "idle" }] });
    fireEvent.click(await screen.findByRole("button", { name: translate("spawn.stopAll") }));
    expect(within(screen.getByRole("dialog")).getByText(`${translate("spawn.stopAllBody", { count: 1 })} ${translate("spawn.stopAllOff")}`)).toBeDefined();
  });

  it("still offers Stop all when no generated member has a session", async () => {
    surface({ generatedMembers: generated, members: [{ id: "helper", agentId: null, status: "idle" }], team: { ...teamFixture(), spawnPolicy: SpawnPolicySchema.parse({ autoApprove: false }) } });
    fireEvent.click(await screen.findByRole("button", { name: translate("spawn.stopAll") }));
    expect(within(screen.getByRole("dialog")).getByText(`${translate("spawn.stopAllNone")} ${translate("spawn.stopAllOff")}`)).toBeDefined();
  });

  it("saves the turns at the same time, and an empty field is no limit", async () => {
    mockRpc.mockImplementation(async (_name, input) => input);
    renderEditor(<ConcurrencyControls workspaceId="wks" saved={{ perProvider: { claude: 2, codex: 1 } }} status={{ available: true, providers: [{ provider: "claude", running: 1, queued: 2 }] }} />);
    expect(screen.getByText(translate("concurrency.counts", { running: 1, queued: 2 }))).toBeDefined();
    expect(screen.queryByRole("button", { name: translate("concurrency.save") })).toBeNull();
    type(translate("concurrency.cap", { provider: "claude" }), "");
    type(translate("concurrency.expiry"), "45");
    press("concurrency.save");
    await waitFor(() => expect(sent("research.concurrency.set")).toEqual([{ workspaceId: "wks", policy: { perProvider: { codex: 1 }, expiryMinutes: 45 } }]));
  });
});

describe("prompt files", () => {
  const Files = ({ files, onChange }: { files: string[]; onChange(files: string[]): void }) => { const [value, setValue] = useState(files);
    return <PromptFiles title="Files" label={translate("research.rolePrompts")} files={value} target={{ workspaceId: "wks" }} onChange={next => { setValue(next); onChange(next); }} />; };

  it("removes a row, splits typed paths at a comma or a line break, and chooses files in a dialog", async () => {
    const change = vi.fn();
    mockRpc.mockResolvedValue({ directory: "prompts", parent: ".", truncated: false, entries: [{ name: "a.md", path: "prompts/a.md", kind: "file" }, { name: "c.md", path: "prompts/c.md", kind: "file" }] });
    renderEditor(<Files files={["prompts/a.md", "prompts/b.md"]} onChange={change} />);
    press("editor.removeFile", { file: "prompts/b.md" });
    expect(change).toHaveBeenLastCalledWith(["prompts/a.md"]);
    fireEvent.click(screen.getByRole("button", { name: `${translate("editor.typePath")}: Files` }));
    type(translate("research.rolePrompts"), "x.md, y.md\nz.md");
    expect(change).toHaveBeenLastCalledWith(["prompts/a.md", "x.md", "y.md", "z.md"]);
    fireEvent.click(screen.getByRole("button", { name: `${translate("editor.done")}: ${translate("editor.typePath")}` }));
    expect(button("editor.removeFile", { file: "y.md" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: `${translate("editor.chooseFiles")}: Files` }));
    const chosen = await screen.findByRole("checkbox", { name: "a.md" });
    expect(chosen.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("checkbox", { name: "c.md" }));
    fireEvent.click(chosen);
    expect(change).toHaveBeenLastCalledWith(["x.md", "y.md", "z.md", "prompts/c.md"]);
    expect(sent("research.prompt-files")).toEqual([{ workspaceId: "wks", directory: "" }]);
  });
});

describe("promotion", () => {
  it("previews and confirms the same requests as before, and only with a current preview", async () => {
    const onPromoted = vi.fn(async () => {});
    mockRpc.mockImplementation(async name => name.endsWith("preview") ? { promotionId: uuid, previewHash: hash, items: [{ memberId: "helper", keepsSession: false, promptPath: "prompts/helper.md", role: { id: "generated-helper", name: "Helper", promptFiles: [], grants: [{ capability: "files.read", scope: ["src/**"] }] }, member: { ...generated[0], id: "tester" } }] } : { memberIds: ["tester"] });
    renderEditor(<MemberPromotion workspaceId="wks" members={generated as never} disabled={false} onPromoted={onPromoted} />);
    press("promotion.start");
    expect(off(button("promotion.preview"))).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Helper" }));
    expect(off(button("promotion.confirm"))).toBe(true);
    const id = `${translate("promotion.memberId")}: Helper`;
    type(id, "tester");
    press("promotion.preview");
    for (const line of [translate("promotion.prompt", { path: "prompts/helper.md" }), "files.read · src/**", translate("promotion.role", { id: "generated-helper", name: "Helper" })]) expect(await screen.findByText(line)).toBeDefined();
    expect(off(button("promotion.confirm"))).toBe(false);
    type(id, "tester-2"); // The preview is about the old name now.
    expect(off(button("promotion.confirm"))).toBe(true);
    type(id, "tester");
    press("promotion.preview");
    await waitFor(() => expect(off(button("promotion.confirm"))).toBe(false));
    press("promotion.confirm");
    await waitFor(() => expect(onPromoted).toHaveBeenCalledOnce());
    const request = { workspaceId: "wks", members: [{ memberId: "helper", specMemberId: "tester" }] };
    expect(sent("research.generated-member.promotion-preview")).toEqual([request, request]);
    expect(sent("research.generated-member.promote")).toEqual([{ ...request, promotionId: uuid, previewHash: hash }]);
  });

  it("says why it is off while there are unsaved changes", () => {
    renderEditor(<MemberPromotion workspaceId="wks" members={[]} disabled onPromoted={async () => {}} />);
    expect(off(button("promotion.start"))).toBe(true);
    expect(screen.getByText(translate("promotion.saveDraft"))).toBeDefined();
  });
});

describe("move to another swarm", () => {
  const target = { teamId: "payments", workspace: "Payments", file: "payments.yaml", workspaceId: "wks-2" };
  const result = (conflicts: string[] = []) => ({ migrationId: uuid, previewHash: conflicts.length ? null : hash, target, orchestratorMemberId: "lead", preselectedOrchestrator: false, items: [{ sourceMemberId: "coder-a", member: teamFixture().members[1] }],
    roles: [{ sourceRoleId: "programmer", role: teamFixture().roles[1], promptPaths: ["prompts/p.md"], missingRecipients: ["ghost"], allowedRecipients: ["lead", "coder-b"] }], sourceMembersRemoved: ["coder-a"], sourceRolesRemoved: [], sourceScopeChanges: [{ roleId: "anchor", recipientsRemoved: ["coder-a"] }], archives: [{ memberId: "coder-a", agentId: "agent-a" }], conflicts });
  const show = (pending: object[], answer = result(), moved = vi.fn(async () => {}), open = vi.fn()) => {
    mockRpc.mockImplementation(async name => name.endsWith("targets") ? { targets: [target], pending } : name.endsWith("preview") ? answer : name.endsWith("confirm") ? { migrationId: uuid, target, archives: [{ memberId: "coder-a", agentId: "agent-a" }] } : {});
    renderEditor(<MemberMigration workspaceId="wks" sourceOrchestrator="lead" specMembers={teamFixture().members} generatedMembers={[]} disabled={false} onMoved={moved} onOpenAgent={open} />);
    return { moved, open };
  };

  it("sends the members, names, recipients and leads that were chosen", async () => {
    const { moved, open } = show([]);
    press("migration.start");
    fireEvent.click(screen.getByRole("checkbox", { name: "lead" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "coder-a" }));
    type(translate("migration.swarmName"), "Billing");
    type(translate("migration.workspace"), "Billing space");
    type(translate("migration.renameMember", { member: "coder-a" }), "coder-x");
    type(translate("migration.renameRole", { role: "programmer" }), "dev");
    fireEvent.click(screen.getByRole("radio", { name: "coder-x" }));
    fireEvent.click(screen.getByRole("radio", { name: "coder-b" })); // The new lead of the swarm that the old one leaves.
    press("migration.preview");
    fireEvent.click(await screen.findByRole("button", { name: translate("migration.dropMissing") }));
    fireEvent.click(screen.getAllByRole("checkbox", { name: "coder-b" }).at(-1)!); // Not a recipient any more.
    // The preview is older than the recipients, so it has to be made again.
    expect(screen.getByText(translate("migration.changedSince"))).toBeDefined();
    expect(off(button("migration.confirm"))).toBe(true);
    press("migration.preview");
    await waitFor(() => expect(off(button("migration.confirm"))).toBe(false));
    press("migration.confirm");
    await waitFor(() => expect(moved).toHaveBeenCalledOnce());
    const request = { workspaceId: "wks", target: { kind: "new", name: "Billing", workspace: "Billing space", orchestratorMemberId: "coder-x" }, members: [{ memberId: "lead", targetMemberId: undefined }, { memberId: "coder-a", targetMemberId: "coder-x" }],
      roles: { programmer: { targetRoleId: "dev", messageRecipients: ["lead"] } }, sourceOrchestratorMemberId: "coder-b" };
    expect(sent("research.member-migration.preview").at(-1)).toEqual(request);
    expect(sent("research.member-migration.confirm")).toEqual([{ ...request, migrationId: uuid, previewHash: hash }]);
    expect(await screen.findByText(translate("migration.completed", { workspace: "Payments" }))).toBeDefined();
    press("migration.archivedSession", { member: "coder-a" });
    expect(open).toHaveBeenCalledWith("agent-a");
  });

  it("shows every conflict and cannot be confirmed with one", async () => {
    show([], result(["The session is running a turn."]));
    press("migration.start");
    fireEvent.click(screen.getByRole("checkbox", { name: "coder-a" }));
    fireEvent.click(await screen.findByRole("radio", { name: "Payments (payments)" }));
    press("migration.preview");
    expect(await screen.findByText("The session is running a turn.")).toBeDefined();
    for (const line of [translate("migration.sourceScopes", { role: "anchor", members: "coder-a" }), translate("migration.archive", { member: "coder-a", agent: "agent-a" }), translate("migration.removeMembers", { members: "coder-a" })]) expect(screen.getByText(line)).toBeDefined();
    expect(off(button("migration.confirm"))).toBe(true);
  });

  const request = { workspaceId: "wks", target: { kind: "existing", teamId: "payments" }, members: [{ memberId: "coder-a" }], migrationId: uuid, previewHash: hash };
  it("tells about an interrupted move on the page, and resumes it", async () => {
    show([{ request, preview: result() }]);
    expect(await screen.findByText(translate("migration.resumeNote"))).toBeDefined();
    expect(screen.queryByRole("dialog")).toBeNull();
    press("migration.continue");
    press("migration.resume");
    await waitFor(() => expect(sent("research.member-migration.confirm")).toEqual([request]));
  });

  it("reads about an interrupted move once, not on focus, and tells a failure only in the dialog", async () => {
    surface({}, { "research.member-migration.targets": () => { throw new Error("The Project is locked."); } });
    await screen.findByRole("tab", { name: /^Members/ });
    expect(sent("research.member-migration.targets")).toEqual([]);
    fireEvent.click(screen.getByRole("tab", { name: /^Members/ }));
    await waitFor(() => expect(sent("research.member-migration.targets")).toEqual([{ workspaceId: "wks" }]));
    fireEvent(window as never, new Event("visibilitychange", { bubbles: true }) as never); // This is how the query library learns about the focus.
    await new Promise(done => setTimeout(done, 1500)); // Longer than the wait before a second try.
    expect(sent("research.member-migration.targets")).toHaveLength(1);
    expect(screen.queryByText(/The Project is locked/)).toBeNull();
    press("migration.start");
    expect(await screen.findByText(/The Project is locked/)).toBeDefined();
    await waitFor(() => expect(sent("research.member-migration.targets")).toHaveLength(2));
  });

  it("cancels an interrupted move that cannot go on, and lists its prompts", async () => {
    show([{ request, preview: result(), legacyPromptConflicts: ["prompts/old.md"], canCancel: true }]);
    fireEvent.click(await screen.findByRole("button", { name: translate("migration.continue") }));
    expect(screen.getByText("prompts/old.md")).toBeDefined();
    expect(screen.getByText(translate("migration.legacyCancelNote"))).toBeDefined();
    press("migration.cancelLegacy");
    await waitFor(() => expect(sent("research.member-migration.cancel")).toEqual([{ workspaceId: "wks", migrationId: uuid, previewHash: hash }]));
  });
});

describe("files in and out", () => {
  const folder = { directory: "/project/files", parent: "/project", projectRoot: "/project", home: "/home/dev", truncated: false, entries: [{ name: "team.yaml", path: "/project/files/team.yaml", kind: "file" }] };
  const base = { onClose: () => {}, target: { workspaceId: "wks" }, hasFile: true, fileName: ".agents/swarms/research.yaml", onBusyChange: () => {} };

  it("exports to the folder that is open, and overwrites only when that is checked", async () => {
    mockRpc.mockImplementation(async name => name === "research.browse-host" ? folder : { file: "/project/files/research.yaml" });
    renderEditor(<TeamConfigTransfer {...base} action="export" onLoaded={async () => {}} />);
    await waitFor(() => expect(off(button("research.transfer.export"))).toBe(false));
    press("research.transfer.export");
    expect(await screen.findByText(translate("research.transfer.exported", { file: "/project/files/research.yaml" }))).toBeDefined();
    fireEvent.click(screen.getByRole("checkbox", { name: translate("research.transfer.overwrite") }));
    press("research.transfer.export");
    const request = { workspaceId: "wks", path: "/project/files/research.yaml" };
    await waitFor(() => expect(sent("research.export")).toEqual([{ ...request, overwrite: false }, { ...request, overwrite: true }]));
  });

  it("stops saying that something is lost once the file is loaded, also for a Project (spec 9.14)", async () => {
    surface({ workspace: null, team: null, file: null }, { "research.browse-host": () => folder, "research.load": () => ({ file: "/project/files/team.yaml", team: teamFixture() }) }, { projectId: "prj" });
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    type(translate("research.goal"), "Something of my own");
    await chooseAction("editor.loadFile");
    expect(screen.getByText(translate("editor.loseOnLoad"))).toBeDefined();
    fireEvent.click(await screen.findByRole("button", { name: "team.yaml" }));
    press("research.transfer.loadDraft");
    expect(await screen.findByText(translate("research.transfer.loaded", { file: "/project/files/team.yaml" }))).toBeDefined();
    expect(screen.queryByText(translate("editor.loseOnLoad"))).toBeNull();
    expect(sent("research.load")).toEqual([{ projectId: "prj", path: "/project/files/team.yaml" }]);
  });
});

describe("Roles and generated members in the editor", () => {
  it("asks before a Role goes and names the members that lose it", async () => {
    surface({});
    fireEvent.click(await screen.findByRole("tab", { name: /^Roles/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Programmer, / }));
    await chooseFrom("Programmer", translate("editor.removeRole"));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(translate("editor.removeRoleUsed", { members: "coder-a, coder-b" }))).toBeDefined();
    fireEvent.click(dialog.getByRole("button", { name: translate("review.cancel") }));
    expect(screen.getByLabelText(translate("research.roleId"))).toBeDefined();
    await chooseFrom("Programmer", translate("editor.removeRole"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: translate("editor.removeRole") }));
    expect(screen.queryByRole("button", { name: /^Programmer, / })).toBeNull();
  });

  it("keeps common prompt files in the applied definition", async () => {
    surface({}, { "research.apply": () => ({ workspaceId: "wks", file: "f" }) });
    await screen.findByText("prompts/common.md");
    typePaths("editor.commonPromptFiles", "research.commonPrompts", "prompts/second.md");
    press("review.apply");
    await waitFor(() => expect(sent("research.apply")).toHaveLength(1));
    expect((sent("research.apply")[0] as { team: { commonPromptFiles: string[] } }).team.commonPromptFiles).toEqual(["prompts/common.md", "prompts/second.md"]);
  });

  it("removes a generated member after a question, and keeps the question open when that fails", async () => {
    let fail = true;
    surface({ generatedMembers: generated, members: [{ id: "helper", agentId: "agent-h", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false }] },
      { "research.generated-member.remove": () => { if (fail) throw new Error("The host is busy."); return { memberId: "helper" }; } });
    fireEvent.click(await screen.findByRole("tab", { name: /^Members/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Helper, / }));
    fireEvent.click(screen.getByRole("button", { name: `${translate("generatedMembers.remove")}: Helper` }));
    const dialog = () => within(screen.getByRole("dialog"));
    expect(dialog().getByText(translate("generatedMembers.confirmRemoval", { member: "Helper" }))).toBeDefined();
    expect(sent("research.generated-member.remove")).toEqual([]);
    fireEvent.click(dialog().getByRole("button", { name: translate("generatedMembers.remove") }));
    expect(await screen.findByText(`${translate("generatedMembers.removeError")} Error: The host is busy.`)).toBeDefined();
    fail = false;
    fireEvent.click(dialog().getByRole("button", { name: translate("generatedMembers.remove") }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent("research.generated-member.remove")).toEqual([{ workspaceId: "wks", memberId: "helper" }, { workspaceId: "wks", memberId: "helper" }]);
  });
});

it("shows a tip of a dialog inside the dialog, and not beside its button", async () => {
  renderEditor(<Dialog open title="Files" cancel="Cancel" onClose={() => {}}><InfoTip label="Path" text="Where the file is." colors={colors as never} /></Dialog>);
  const dialog = await screen.findByRole("dialog"), tip = button("info.more", { label: "Path" });
  fireEvent.click(tip);
  const text = await screen.findByText("Where the file is.");
  const inside = (parent: unknown) => (parent as { contains(node: unknown): boolean }).contains(text);
  expect(inside(dialog)).toBe(true);
  expect(inside((tip as unknown as { parentElement: unknown }).parentElement)).toBe(false);
});

it("names the members in a scope and keeps their IDs in the grant", async () => {
  const team = teamFixture(), [first, second] = team.members;
  surface({ team: { ...team, members: team.members.map(member => member === second ? { ...member, name: "Ada" } : member),
    roles: team.roles.map(role => role.id === first!.roleId ? { ...role, grants: [{ capability: "team.message", scope: [second!.id, "gone"] }] } : role) } });
  fireEvent.click(await screen.findByRole("tab", { name: /^Roles/ }));
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${team.roles.find(role => role.id === first!.roleId)!.name}`) }));
  const scope = translate("permissions.scopeFor", { capability: translate("permissions.capabilities.teamMessage.label") });
  // An unknown member has no name.
  fireEvent.click(screen.getByRole("button", { name: `${scope}, Ada, gone, ${translate("permissions.unknownIds", { ids: "gone" })}` }));
  expect(screen.getByRole("checkbox", { name: `Ada, ${second!.id}` })).toBeDefined();
  fireEvent.click(screen.getByRole("checkbox", { name: "gone" }));
  fireEvent.click(screen.getByRole("button", { name: translate("review.apply") }));
  await waitFor(() => expect(sent("research.apply")).toHaveLength(1));
  const saved = (sent("research.apply")[0] as { team: { roles: Array<{ id: string; grants?: unknown }> } }).team.roles.find(role => role.id === first!.roleId);
  expect(saved?.grants).toEqual([{ capability: "team.message", scope: [second!.id] }]);
});

it("keeps warnings and errors of a long dialog beside the actions on a phone, and not in the part that scrolls", async () => {
  renderEditor(<KitProvider colors={colors as never} compact><Dialog long open title="Files" onClose={() => {}} cancel="Cancel" foot={<Text>fields</Text>} note={<Text>It failed.</Text>}><Text>a long list</Text></Dialog></KitProvider>);
  await screen.findByRole("dialog");
  const before = (first: string, second: string) => (screen.getByText(first) as unknown as { compareDocumentPosition(other: unknown): number }).compareDocumentPosition(screen.getByText(second)) & 4;
  expect(before("fields", "a long list")).toBeTruthy();
  expect(before("a long list", "It failed.")).toBeTruthy();
  const scrolls = (text: string) => { let node = screen.getByText(text) as unknown as { parentElement: unknown; contains(other: unknown): boolean } | null; const outside = screen.getByText("a long list");
    while (node && !node.contains(outside)) node = node.parentElement as typeof node; return node; };
  // The closest box around both also holds the actions, so it is the dialog and not the scrolling part.
  expect(scrolls("It failed.")!.contains(screen.getByRole("button", { name: "Cancel" }))).toBe(true);
  expect(scrolls("fields")!.contains(screen.getByRole("button", { name: "Cancel" }))).toBe(false);
});
