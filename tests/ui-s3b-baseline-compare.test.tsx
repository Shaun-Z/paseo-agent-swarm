// @vitest-environment jsdom
// Verifier tests for UI-S3b: the same inputs as the immutable baseline recorded on 3bdd1d1
// (/tmp/verifier-s3b-baseline.json) must send the same requests, keep the same disabled rules and questions.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks before the product components.
import { mockPaseo, mockRpc, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { SpawnControls } from "../client/SpawnControls";
import { ConcurrencyControls } from "../client/ConcurrencyControls";
import { AutomaticContinue } from "../client/AutomaticContinue";
import { MemberPromotion } from "../client/MemberPromotion";
import { MemberMigration } from "../client/MemberMigration";
import { TeamConfigTransfer } from "../client/TeamConfigTransfer";
import { GitTeamImport } from "../client/GitTeamImport";
import { gitTeamChanges } from "../shared/git-team";
import { SpawnPolicySchema, type SpawnRateStatus } from "../shared/spawn-policy";
import { ResearchTeamSchema } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";

const calls = (name: string) => mockRpc.mock.calls.filter(([called]) => called === name).map(([, input]) => JSON.parse(JSON.stringify(input ?? null)));
const last = (name: string) => calls(name).at(-1);
const attr = (el: unknown, name: string) => (el as { getAttribute?(name: string): string | null }).getAttribute?.(name) ?? null;
const disabled = (el: unknown) => attr(el, "aria-disabled") === "true";
const button = (key: string, values?: Record<string, unknown>) => screen.getByRole("button", { name: translate(key, values) });
const setupPaseo = () => mockPaseo.mockReturnValue({
  agents: { subscribe: () => () => {} },
  providers: { subscribe: () => () => {}, snapshot: async () => ({ entries: [] }), listFeatures: async () => ({ features: [], error: null }) },
});
const editorState = (read: object, rpc: Record<string, (input: unknown) => unknown> = {}, target: { workspaceId: string } | { projectId: string } = { workspaceId: "wks" }) => {
  setupPaseo();
  const state = { project: { id: "prj", name: "Demo", root: "/project" }, workspace: "Alpha", file: ".agents/swarms/baseline.yaml", team: teamFixture(), teamIdEditable: false, profiles: [], bindings: {}, identities: {}, members: [], errors: [], dismissedHints: [], ...read };
  mockRpc.mockImplementation(async (name, input) => name === "research.read" ? state : name === "research.create-draft.read" ? { state: null } : name === "research.steward.read" ? { steward: null, change: null } : rpc[name]?.(input) ?? input ?? {});
};

beforeEach(() => { mockPaseo.mockReset(); });

describe("UI-S3b baseline compare: requests and disabled rules equal the 3bdd1d1 baseline", () => {
  it("Role grants inside Apply and the permission questions are the same", async () => {
    const team = ResearchTeamSchema.parse({
      version: 2, id: "baseline-swarm", workspace: "Alpha", goal: "", commonPromptFiles: [], orchestratorMemberId: "lead",
      roles: [{ id: "lead-role", name: "Lead Role", promptFiles: [] }],
      members: [{ id: "lead", roleId: "lead-role", launchSnapshot: { provider: "test", model: "m", modeId: "plan" } }],
    });
    editorState({ team }, { "research.apply": () => ({ workspaceId: "wks", orchestratorAgentId: "a", file: ".agents/swarms/baseline.yaml" }) });
    renderEditor(<ResearchTeamEditor target={{ workspaceId: "wks" }} theme={{ colors: {} } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />);
    fireEvent.click(await screen.findByRole("tab", { name: /^Roles/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Lead Role/ }));
    // The shared-Role question and its answer; the Role menu is custom with a scoped files.read grant.
    fireEvent.click(screen.getByRole("tab", { name: translate("permissions.custom") }));
    fireEvent.click(screen.getByRole("switch", { name: translate("permissions.capabilities.swarmSpawn.label") }));
    fireEvent.click(screen.getByRole("switch", { name: translate("permissions.capabilities.filesRead.label") }));
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${translate("permissions.scopeFor", { capability: translate("permissions.capabilities.filesRead.label") })}`) }));
    fireEvent.change(screen.getByLabelText(translate("permissions.globs")), { target: { value: " src/** \nREADME.md\n" } });
    fireEvent.click(button("review.apply"));
    await waitFor(() => expect(calls("research.apply")).toHaveLength(1));
    const apply = last("research.apply") as { team: { roles: Array<{ grants?: unknown }> } };
    expect(apply.team.roles[0]?.grants).toEqual([
      { capability: "team.message" }, { capability: "swarm.propose" }, { capability: "paseo.read" },
      { capability: "swarm.spawn" }, { capability: "files.read", scope: ["src/**", "README.md"] },
    ]);
  });

  it("Spawn policy and Stop all send the same requests and ask their questions", async () => {
    const saved = SpawnPolicySchema.parse({ autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] });
    const rateStatus: SpawnRateStatus = { windowMinutes: 60, maxSpawns: 6, used: 1, nextAvailableAt: null };
    const role = { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"], grants: [{ capability: "swarm.spawn" as const }] };
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.generated.stop-all") return { terminated: ["gen-1"], failed: [] };
      if (name === "research.spawn-policy.set") return (input as { policy: unknown }).policy;
      return input ?? {};
    });
    renderEditor(<SpawnControls preferences={{ workspaceId: "wks", dismissedHints: [] }} saved={saved} rateStatus={rateStatus} hasMembers={true} memberCount={2} roles={[role as never]} />);
    expect(screen.queryByRole("button", { name: translate("spawn.save") })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: translate("spawn.auto") }));
    fireEvent.change(screen.getByLabelText(translate("spawn.maxGeneratedMembers")), { target: { value: "4" } });
    fireEvent.change(screen.getByLabelText(translate("spawn.maxDepth")), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("switch", { name: translate("spawn.rateEnabled") }));
    fireEvent.change(screen.getByLabelText(translate("spawn.rateWindowMinutes")), { target: { value: "90" } });
    fireEvent.change(screen.getByLabelText(translate("spawn.rateMaxSpawns")), { target: { value: "8" } });
    // Provider question, then allow codex.
    fireEvent.click(screen.getByRole("switch", { name: "codex" }));
    expect(screen.getByText(`${translate("spawn.warning")} ${translate("generatedMembers.limitCodex")}`)).toBeDefined();
    expect(disabled(button("spawn.save"))).toBe(true);
    fireEvent.click(button("review.cancel"));
    fireEvent.click(screen.getByRole("switch", { name: "codex" }));
    fireEvent.click(button("spawn.enable", { provider: "codex" }));
    fireEvent.click(button("spawn.save"));
    await waitFor(() => expect(calls("research.spawn-policy.set")).toHaveLength(1));
    expect(last("research.spawn-policy.set")).toEqual({
      workspaceId: "wks",
      policy: { autoApprove: false, maxGeneratedMembers: 4, maxDepth: 3, allowedProviders: ["claude", "codex"], rate: { windowMinutes: 90, maxSpawns: 8 } },
    });
    // Stop all asks a dialog naming the count; Cancel sends nothing, confirm sends the same request as before.
    fireEvent.click(button("spawn.stopAll"));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(`${translate("spawn.stopAllBody", { count: 2 })} ${translate("spawn.stopAllOff")}`)).toBeDefined();
    fireEvent.click(dialog.getByRole("button", { name: translate("review.cancel") }));
    expect(calls("research.generated.stop-all")).toEqual([]);
    fireEvent.click(button("spawn.stopAll"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: translate("spawn.stopAll") }));
    await waitFor(() => expect(calls("research.generated.stop-all")).toHaveLength(1));
    expect(last("research.generated.stop-all")).toEqual({ workspaceId: "wks" });
  });

  it("Concurrency policy and automatic continue send the same requests with the same disabled rules", async () => {
    const saved = { perProvider: { claude: 2 }, expiryMinutes: 45 };
    const status = { available: true, providers: [{ provider: "claude", running: 1, queued: 2 }, { provider: "codex", running: 0, queued: 0 }] };
    mockRpc.mockImplementation(async (_name, input) => input ?? {});
    const view = renderEditor(<ConcurrencyControls workspaceId="wks" saved={saved} status={status} />);
    expect(screen.queryByRole("button", { name: translate("concurrency.save") })).toBeNull();
    fireEvent.change(screen.getByLabelText(translate("concurrency.cap", { provider: "claude" })), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText(translate("concurrency.cap", { provider: "codex" })), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText(translate("concurrency.expiry")), { target: { value: "30" } });
    expect(screen.getAllByPlaceholderText(translate("concurrency.unlimited")).length).toBeGreaterThan(0);
    fireEvent.click(button("concurrency.save"));
    await waitFor(() => expect(calls("research.concurrency.set")).toHaveLength(1));
    expect(last("research.concurrency.set")).toEqual({ workspaceId: "wks", policy: { perProvider: { claude: 3, codex: 1 }, expiryMinutes: 30 } });
    // Zero blocks Save with the invalid text; unavailable status blocks it too.
    fireEvent.change(screen.getByLabelText(translate("concurrency.cap", { provider: "claude" })), { target: { value: "0" } });
    expect(screen.getByText(translate("concurrency.invalid"))).toBeDefined();
    expect(disabled(button("concurrency.save"))).toBe(true);
    view.unmount();

    mockRpc.mockImplementation(async (_name, input) => input ?? {});
    renderEditor(<AutomaticContinue workspaceId="wks" saved={false} />);
    for (const key of ["automaticContinue.cost", "automaticContinue.host", "automaticContinue.usageMonitor"] as const) expect(screen.getByText(translate(key))).toBeDefined();
    fireEvent.click(screen.getByRole("switch", { name: translate("automaticContinue.switch") }));
    await waitFor(() => expect(calls("research.continue.set")).toHaveLength(1));
    expect(last("research.continue.set")).toEqual({ workspaceId: "wks", on: true });
  });

  it("Remove generated member uses the same question and request, and keeps the dialog on failure", async () => {
    const generated = [{ id: "helper", name: "Helper", roleId: "generated-helper", launchSnapshot: { provider: "claude", model: "m" } }];
    let fail = true;
    editorState({ generatedMembers: generated, members: [{ id: "helper", agentId: "agent-h", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false }] },
      { "research.generated-member.remove": () => { if (fail) throw new Error("The host is busy."); return { memberId: "helper" }; } });
    renderEditor(<ResearchTeamEditor target={{ workspaceId: "wks" }} theme={{ colors: {} } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />);
    fireEvent.click(await screen.findByRole("tab", { name: /^Members/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Helper, / }));
    fireEvent.click(screen.getByRole("button", { name: `${translate("generatedMembers.remove")}: Helper` }));
    const dialog = () => within(screen.getByRole("dialog"));
    expect(dialog().getByText(translate("generatedMembers.confirmRemoval", { member: "Helper" }))).toBeDefined();
    expect(calls("research.generated-member.remove")).toEqual([]);
    fireEvent.click(dialog().getByRole("button", { name: translate("generatedMembers.remove") }));
    expect(await screen.findByText(`${translate("generatedMembers.removeError")} Error: The host is busy.`)).toBeDefined();
    fail = false;
    fireEvent.click(dialog().getByRole("button", { name: translate("generatedMembers.remove") }));
    await waitFor(() => expect(calls("research.generated-member.remove")).toHaveLength(2));
    expect(last("research.generated-member.remove")).toEqual({ workspaceId: "wks", memberId: "helper" });
  });

  it("Promotion previews and confirms with the same requests, in a dialog", async () => {
    const uuid = "11111111-1111-4111-8111-111111111111", hash = "a".repeat(64);
    const member = { id: "gen-1", name: "Helper", roleId: "reviewer", launchSnapshot: { provider: "test", model: "m" } };
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.generated-member.promotion-preview") return { promotionId: uuid, previewHash: hash, items: [{ memberId: "gen-1", role: { id: "reviewer", name: "Reviewer", promptFiles: [] }, member: { id: "gen-1", roleId: "reviewer", launchSnapshot: { provider: "test", model: "m" } }, promptPath: "prompts/reviewer.md", keepsSession: true }] };
      if (name === "research.generated-member.promote") return { memberIds: ["gen-1"] };
      return input ?? {};
    });
    const view = renderEditor(<MemberPromotion workspaceId="wks" members={[member as never]} disabled onPromoted={async () => {}} />);
    expect(disabled(button("promotion.start"))).toBe(true);
    expect(screen.getByText(translate("promotion.saveDraft"))).toBeDefined();
    view.unmount();
    renderEditor(<MemberPromotion workspaceId="wks" members={[member as never]} disabled={false} onPromoted={async () => {}} />);
    fireEvent.click(button("promotion.start"));
    const dialog = () => within(screen.getByRole("dialog"));
    expect(disabled(button("promotion.preview"))).toBe(true);
    fireEvent.click(dialog().getByRole("checkbox", { name: "Helper" }));
    expect(disabled(button("promotion.confirm"))).toBe(true);
    fireEvent.click(button("promotion.preview"));
    await waitFor(() => expect(calls("research.generated-member.promotion-preview")).toHaveLength(1));
    expect(last("research.generated-member.promotion-preview")).toEqual({ workspaceId: "wks", members: [{ memberId: "gen-1" }] });
    expect(disabled(button("promotion.confirm"))).toBe(false);
    fireEvent.click(button("promotion.confirm"));
    await waitFor(() => expect(calls("research.generated-member.promote")).toHaveLength(1));
    expect(last("research.generated-member.promote")).toEqual({ workspaceId: "wks", members: [{ memberId: "gen-1" }], promotionId: uuid, previewHash: hash });
  });

  it("Move to another swarm sends the same targets, preview and confirm requests, in a dialog", async () => {
    const migrationId = "22222222-2222-4222-8222-222222222222", previewHash = "b".repeat(64);
    const preview = { migrationId, previewHash, target: { teamId: "other", workspace: "Other", file: ".agents/swarms/other.yaml", workspaceId: "wks2" },
      orchestratorMemberId: "worker", preselectedOrchestrator: true, items: [], roles: [], sourceMembersRemoved: ["worker"], sourceRolesRemoved: [], sourceScopeChanges: [], archives: [], conflicts: [] };
    const specMembers = [
      { id: "lead", roleId: "lead-role", launchSnapshot: { provider: "test", model: "m" } },
      { id: "worker", name: "Worker", roleId: "worker-role", launchSnapshot: { provider: "test", model: "m" } },
    ];
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.member-migration.targets") return { targets: [{ teamId: "other", workspace: "Other", file: ".agents/swarms/other.yaml", workspaceId: "wks2" }], pending: [] };
      if (name === "research.member-migration.preview") return preview;
      if (name === "research.member-migration.confirm") return { migrationId, target: preview.target, archives: [] };
      return input ?? {};
    });
    renderEditor(<MemberMigration workspaceId="wks" sourceOrchestrator="lead" specMembers={specMembers as never} generatedMembers={[]} disabled={false} onMoved={async () => {}} />);
    fireEvent.click(button("migration.start"));
    const dialog = () => within(screen.getByRole("dialog"));
    await screen.findByRole("dialog");
    expect(disabled(button("migration.preview"))).toBe(true);
    fireEvent.click(dialog().getByRole("checkbox", { name: "Worker" }));
    fireEvent.click(dialog().getByRole("radio", { name: "Other (other)" }));
    fireEvent.click(button("migration.preview"));
    await waitFor(() => expect(calls("research.member-migration.preview")).toHaveLength(1));
    expect(last("research.member-migration.preview")).toEqual({ workspaceId: "wks", target: { kind: "existing", teamId: "other" }, members: [{ memberId: "worker" }], roles: {} });
    expect(disabled(button("migration.confirm"))).toBe(false);
    fireEvent.click(button("migration.confirm"));
    await waitFor(() => expect(calls("research.member-migration.confirm")).toHaveLength(1));
    expect(last("research.member-migration.confirm")).toEqual({ workspaceId: "wks", target: { kind: "existing", teamId: "other" }, members: [{ memberId: "worker" }], roles: {}, migrationId, previewHash });
  });

  it("Load and Export send the same requests, with the same labels and overwrite default", async () => {
    const browse = { directory: "/project/.agents/swarms", parent: "/project", projectRoot: "/project", home: "/home", truncated: false, entries: [{ name: "team.yaml", path: "/project/.agents/swarms/team.yaml", kind: "file" }] };
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.browse-host") return browse;
      if (name === "research.load") return { file: ".agents/swarms/loaded.yaml", team: teamFixture() };
      if (name === "research.export") return { file: "/project/.agents/swarms/alpha.yaml" };
      return input ?? {};
    });
    const loadView = renderEditor(<TeamConfigTransfer action="load" target={{ workspaceId: "wks" }} hasFile={true} fileName=".agents/swarms/alpha.yaml" onClose={() => {}} onLoaded={async () => {}} onBusyChange={() => {}} />);
    await waitFor(() => expect(calls("research.browse-host")).toHaveLength(1));
    expect(calls("research.browse-host")[0]).toEqual({ workspaceId: "wks", directory: "" });
    await waitFor(() => expect((screen.getByLabelText(translate("research.hostBrowser.directory")) as unknown as { value: string }).value).toBe("/project/.agents/swarms"));
    expect(disabled(button("research.transfer.loadReplace"))).toBe(true);
    fireEvent.change(screen.getByLabelText(translate("research.transfer.sourcePath")), { target: { value: "/project/team.yaml" } });
    expect(disabled(button("research.transfer.loadReplace"))).toBe(false);
    fireEvent.click(button("research.transfer.loadReplace"));
    await waitFor(() => expect(calls("research.load")).toHaveLength(1));
    expect(last("research.load")).toEqual({ workspaceId: "wks", path: "/project/team.yaml" });
    loadView.unmount();

    mockRpc.mockReset();
    mockRpc.mockImplementation(async (name, input) => name === "research.browse-host" ? browse : { file: "/project/.agents/swarms/alpha.yaml" });
    renderEditor(<TeamConfigTransfer action="export" target={{ workspaceId: "wks" }} hasFile={true} fileName=".agents/swarms/alpha.yaml" onClose={() => {}} onLoaded={async () => {}} onBusyChange={() => {}} />);
    await waitFor(() => expect(calls("research.browse-host")).toHaveLength(1));
    await waitFor(() => expect((screen.getByLabelText(translate("research.transfer.destinationPath")) as unknown as { value: string }).value).toBe("/project/.agents/swarms/alpha.yaml"));
    fireEvent.click(button("research.transfer.export"));
    await waitFor(() => expect(calls("research.export")).toHaveLength(1));
    expect(last("research.export")).toEqual({ workspaceId: "wks", path: "/project/.agents/swarms/alpha.yaml", overwrite: false });
    expect(screen.queryByText(translate("research.transfer.overwrite"))).toBeDefined();
    fireEvent.click(screen.getByRole("checkbox", { name: translate("research.transfer.overwrite") }));
    fireEvent.click(button("research.transfer.export"));
    await waitFor(() => expect(calls("research.export")).toHaveLength(2));
    expect(last("research.export")).toEqual({ workspaceId: "wks", path: "/project/.agents/swarms/alpha.yaml", overwrite: true });
  });

  it("Git import sends the same fetch, compare and import requests in two stages", async () => {
    const before = teamFixture();
    const incoming = ResearchTeamSchema.parse({ ...before, members: [...before.members, { id: "coder-c", roleId: "programmer", launchSnapshot: { provider: "test", model: "m" } }] });
    const changes = gitTeamChanges(before, incoming);
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.git.fetch") return { sourceId: "s", commit: "c", configFiles: ["team.yaml"] };
      if (name === "research.git.compare") return { planId: "p", commit: "c", configFile: "team.yaml", before, incoming, changes };
      if (name === "research.git.import") return { file: "team.yaml", team: incoming, changedFiles: [] };
      return input ?? {};
    });
    renderEditor(<GitTeamImport open onClose={() => {}} target={{ workspaceId: "wks" }} onImported={async () => {}} onBusyChange={() => {}} />);
    expect(screen.getByText(translate("createFlow.progress", { step: 1, total: 2 }))).toBeDefined();
    expect(disabled(button("research.git.fetch"))).toBe(true);
    fireEvent.change(screen.getByLabelText(translate("research.git.repository")), { target: { value: "https://example.com/team.git" } });
    fireEvent.change(screen.getByLabelText(translate("research.git.ref")), { target: { value: "main" } });
    fireEvent.click(button("research.git.fetch"));
    await waitFor(() => expect(calls("research.git.fetch")).toHaveLength(1));
    expect(last("research.git.fetch")).toEqual({ workspaceId: "wks", repository: "https://example.com/team.git", ref: "main" });
    fireEvent.click(await screen.findByRole("button", { name: translate("research.git.compare") }));
    await waitFor(() => expect(calls("research.git.compare")).toHaveLength(1));
    expect(last("research.git.compare")).toEqual({ workspaceId: "wks", sourceId: "s", configFile: "team.yaml" });
    expect(screen.getByText(translate("createFlow.progress", { step: 2, total: 2 }))).toBeDefined();
    await screen.findAllByRole("checkbox");
    expect(disabled(button("research.git.importSelected"))).toBe(true);
    fireEvent.click(button("research.git.selectAll"));
    fireEvent.click(button("research.git.importSelected"));
    await waitFor(() => expect(calls("research.git.import")).toHaveLength(1));
    expect(last("research.git.import")).toEqual({ workspaceId: "wks", planId: "p", selected: changes.map(change => change.id) });
  });
});
