// @vitest-environment jsdom
// Verifier tests for UI-S3a: compare the delivered editor with the immutable baseline recorded on a795a2e
// (/tmp/verifier-s3a-baseline.json). Selectors may move; payloads, draft state, launch/backup values and disabled
// expectations must not.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, translate } from "./helpers/render-client";
import { renderEditor, rowText, stepName, valueRow } from "./helpers/editor";
import { MemberBackupEditor, newDraftBackup } from "../client/MemberBackupEditor";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { addEditorMember, addEditorRole, createTeamEditorDraft, serializeTeamEditorDraft, updateEditorMember, updateEditorRole, type TeamEditorDraft } from "../client/team-editor-draft";
import { changeLaunchProvider } from "../shared/research-team";
import { continuousLaunchGaps, withContinuousDefaults } from "../shared/continuous-launch";
import { launchCatalogChoices, launchDropdown } from "../client/launch-dropdown";
import type { KitColors as TeamColors } from "../client/kit/theme";
import type { CreateDraftState, DraftMemberBackup } from "../shared/create-draft";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const attr = (el: unknown, name: string) => (el as { getAttribute?(name: string): string | null }).getAttribute?.(name) ?? null;
const button = (name: string | RegExp) => screen.findByRole("button", { name });

function setupPaseo() {
  mockPaseo.mockReturnValue({
    agents: { subscribe: () => () => {} },
    providers: {
      subscribe: () => () => {},
      snapshot: async () => ({ entries: [
        { provider: "test", enabled: true, status: "ready", label: "Test provider", modes: [{ id: "auto", label: "Auto" }, { id: "plan", label: "Plan" }],
          models: [{ id: "m", label: "Model M", isSelectable: true, thinkingOptions: [{ id: "medium", label: "Medium" }] }, { id: "m2", label: "Model M2", isSelectable: true }, { id: "hidden", label: "Hidden", isSelectable: false }] },
        { provider: "other", enabled: true, status: "ready", label: "Other provider", modes: [{ id: "auto", label: "Auto" }], models: [{ id: "m", label: "Other M", isSelectable: true }] },
        { provider: "disabled", enabled: false, status: "ready", label: "Disabled", models: [{ id: "d", label: "D", isSelectable: true }] },
      ] }),
      listFeatures: async () => ({ features: [], error: null }),
    },
  });
}
function emptyReadState() {
  return { project: { id: "prj", name: "Demo", root: "/project" }, workspace: "research", file: null, team: null, teamIdEditable: true,
    profiles: [], bindings: {}, identities: {}, members: [], errors: [] };
}
function existingReadState() {
  return {
    project: { id: "prj", name: "Demo", root: "/project" }, workspace: "research", file: ".agents/swarms/research.yaml",
    team: { version: 2 as const, id: "research", goal: "Existing swarm", workspace: "research", commonPromptFiles: [], orchestratorMemberId: "lead",
      roles: [{ id: "anchor", name: "Anchor", promptFiles: [] }],
      members: [{ id: "lead", name: "Lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } }] },
    generatedMembers: [], teamIdEditable: false,
    profiles: [{ id: "profile-a", name: "Profile A", provider: "test", model: "m" }], bindings: { lead: "profile-a" },
    identities: {}, members: [{ id: "lead", agentId: "agent-1", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false }], errors: [],
  };
}
function baseDraft(withBackup = false): TeamEditorDraft {
  let draft = createTeamEditorDraft({ version: 2, id: "baseline-team", workspace: "research", goal: "Baseline brief", commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "" }, {}, false);
  draft = addEditorRole(draft);
  const roleKey = draft.roles[0]!.rowKey;
  draft = updateEditorRole(draft, roleKey, { id: "architect", name: "Architect", promptFiles: [] });
  draft = addEditorMember(draft, true);
  const memberKey = draft.members[0]!.rowKey;
  draft = updateEditorMember(draft, memberKey, { id: "member-1", name: "Lead", roleId: "architect", roleRowKey: roleKey, launchSnapshot: { provider: "test", model: "m" } });
  if (withBackup) draft = updateEditorMember(draft, memberKey, { backup: { launch: { provider: "other", model: "m" }, when: { failure: { usageLimitOver: "2h", signedOutAfter: "10m", runtimeLostAfter: "10m" } } } });
  return draft;
}
function setupRpc(read: object, saved: CreateDraftState | null, drafter: object = { status: "idle" }) {
  const apply: unknown[] = [], writes: unknown[] = [], clears: unknown[] = [], cancels: unknown[] = [];
  mockRpc.mockImplementation(async (name, input) => {
    if (name === "research.read") return read;
    if (name === "research.create-draft.read") return { state: saved };
    if (name === "research.create-draft.write") { writes.push(input); return { saved: true }; }
    if (name === "research.create-draft.clear") { clears.push(input); return {}; }
    if (name === "research.draft.status") return drafter;
    if (name === "research.draft.context") return { briefRequired: false };
    if (name === "research.draft.cancel") { cancels.push(input); return { warnings: [] }; }
    if (name === "research.apply") { apply.push(input); return { workspaceId: "wks", orchestratorAgentId: "agent-1", file: ".agents/swarms/baseline-team.yaml" }; }
    return {};
  });
  return { apply, writes, clears, cancels };
}
function editor(target: { workspaceId: string } | { projectId: string } = { workspaceId: "wks" }) {
  return renderEditor(<ResearchTeamEditor target={target as never} theme={{ colors } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />);
}

beforeEach(() => { setupPaseo(); });

describe("UI-S3a baseline compare: Apply requests", () => {
  it("one Role, one member, no backup sends the same request as a795a2e", async () => {
    const h = setupRpc(emptyReadState(), { draft: baseDraft(false), step: "review", pendingDrafter: null });
    editor();
    expect(await screen.findByRole("button", stepName(4))).toBeDefined();
    fireEvent.click(await button(translate("review.apply")));
    await waitFor(() => expect(h.apply).toHaveLength(1));
    expect(JSON.parse(JSON.stringify(h.apply[0]))).toEqual({
      workspaceId: "wks",
      team: { version: 2, id: "baseline-team", workspace: "research", goal: "Baseline brief", commonPromptFiles: [], orchestratorMemberId: "member-1",
        roles: [{ id: "architect", name: "Architect", promptFiles: [] }],
        members: [{ id: "member-1", roleId: "architect", launchSnapshot: { provider: "test", model: "m" }, name: "Lead" }] },
      bindings: { "member-1": "" }, storageOriginId: "baseline-team",
    });
    expect(h.clears).toEqual([]);
  });

  it("with backup sends the same backup values", async () => {
    const draft = baseDraft(true);
    const h = setupRpc(emptyReadState(), { draft, step: "review", pendingDrafter: null });
    editor();
    expect(await screen.findByRole("button", stepName(4))).toBeDefined();
    fireEvent.click(await button(translate("review.apply")));
    await waitFor(() => expect(h.apply).toHaveLength(1));
    expect((h.apply[0] as { team: { members: Array<{ backup?: unknown }> } }).team.members[0]!.backup).toEqual({
      launch: { provider: "other", model: "m" },
      when: { failure: { usageLimitOver: "2h", signedOutAfter: "10m", runtimeLostAfter: "10m" } },
    });
  });

  it("with a drafting session adds stewardAgentId and never cancels or clears", async () => {
    const h = setupRpc(emptyReadState(), { draft: baseDraft(false), step: "review", pendingDrafter: "drafter-1", drafterRevision: 2 });
    editor();
    expect(await screen.findByRole("button", stepName(4))).toBeDefined();
    fireEvent.click(await button(translate("review.apply")));
    await waitFor(() => expect(h.apply).toHaveLength(1));
    expect((h.apply[0] as { stewardAgentId?: string }).stewardAgentId).toBe("drafter-1");
    expect(h.cancels).toEqual([]);
    expect(h.clears).toEqual([]);
  });

  it("editing sends the same request, keeps bindings, and Apply is enabled unchanged", async () => {
    const h = setupRpc(existingReadState(), null);
    editor();
    await screen.findByText(translate("editor.clean"));
    const applyButton = screen.getByRole("button", { name: translate("review.apply") });
    expect(attr(applyButton, "aria-disabled")).not.toBe("true");
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Edited goal" } });
    expect(screen.getByText(translate("editor.unsaved"))).toBeDefined();
    fireEvent.click(applyButton);
    await waitFor(() => expect(h.apply).toHaveLength(1));
    expect(JSON.parse(JSON.stringify(h.apply[0]))).toEqual({
      workspaceId: "wks",
      team: { version: 2, id: "research", goal: "Edited goal", workspace: "research", commonPromptFiles: [], orchestratorMemberId: "lead",
        roles: [{ id: "anchor", name: "Anchor", promptFiles: [] }],
        members: [{ id: "lead", name: "Lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } }] },
      bindings: { lead: "profile-a" },
    });
    expect(h.apply[0]).not.toHaveProperty("storageOriginId");
    expect(h.apply[0]).not.toHaveProperty("stewardAgentId");
  });
});

describe("UI-S3a baseline compare: saved create draft", () => {
  it("writes the same saved state and Cancel creation clears through one clear RPC after asking", async () => {
    const draft = baseDraft(true);
    const h = setupRpc(emptyReadState(), { draft, step: "review", pendingDrafter: null });
    editor();
    expect(await screen.findByRole("button", stepName(4))).toBeDefined();
    await waitFor(() => expect(h.writes.length).toBeGreaterThan(0));
    const state = (h.writes.at(-1) as { state: CreateDraftState }).state;
    expect(state.step).toBe("review");
    expect(state.pendingDrafter).toBeNull();
    expect(state.draft).toMatchObject({
      version: 2, id: "baseline-team", workspace: "research", goal: "Baseline brief", hasSavedDefinition: false, storageOriginId: "baseline-team",
      teamIdEditable: true, commonPromptSources: [], orchestratorMemberId: "member-1",
      roles: [{ rowKey: 0, id: "architect", name: "Architect", promptFiles: [], promptSources: [] }],
      members: [{ rowKey: 1, id: "member-1", roleId: "architect", roleRowKey: 0, launchSnapshot: { provider: "test", model: "m" },
        profileBinding: "", saved: false, name: "Lead", backup: draft.members[0]!.backup }],
    });
    expect(serializeTeamEditorDraft(state.draft).team).toEqual(serializeTeamEditorDraft(draft).team);
    expect(h.clears).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: translate("editor.actions") }));
    fireEvent.click(await screen.findByRole("menuitem", { name: translate("editor.cancelCreation") }));
    const dialog = await screen.findByRole("dialog", { name: translate("editor.cancelTitle") });
    expect(within(dialog).getByText(translate("editor.loseCreation"))).toBeDefined();
    expect(h.clears).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: translate("editor.cancelCreation") }));
    await waitFor(() => expect(h.clears).toHaveLength(1));
    expect(h.clears[0]).toEqual({ workspaceId: "wks" });
    expect(h.cancels).toEqual([]);
  });
});

describe("UI-S3a baseline compare: launch, backup and disabled values", () => {
  it("keeps the launch rules from a795a2e", () => {
    const launch = { provider: "test", model: "m", modeId: "plan", thinkingOptionId: "high", featureValues: { approvalPolicy: "skip" as const } };
    expect(changeLaunchProvider(launch as never, "other")).toEqual({ provider: "other", model: "m", modeId: "plan", thinkingOptionId: "high" });
    expect(changeLaunchProvider(launch as never, "test")).toEqual(launch);
    const features = [{ id: "approvalPolicy", type: "select", options: [{ id: "skip" }, { id: "ask" }] }, { id: "shareMcp", type: "toggle" }];
    const modes = [{ id: "full-access" }, { id: "ask" }];
    expect(withContinuousDefaults({ provider: "antigravity", model: "g" }, features, modes))
      .toEqual({ provider: "antigravity", model: "g", featureValues: { approvalPolicy: "skip", shareMcp: true }, modeId: "full-access" });
    expect(withContinuousDefaults({ provider: "antigravity", model: "g", modeId: "ask", featureValues: { approvalPolicy: "ask" } }, features, modes))
      .toEqual({ provider: "antigravity", model: "g", modeId: "ask", featureValues: { approvalPolicy: "ask", shareMcp: true } });
    expect(withContinuousDefaults({ provider: "test", model: "m" }, features, modes)).toEqual({ provider: "test", model: "m" });
    expect(continuousLaunchGaps({ provider: "antigravity", featureValues: { approvalPolicy: "ask" } }, features)).toEqual(["approvalPolicy", "shareMcp"]);
    const snapshot = { entries: [
      { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan", label: "Plan" }], models: [{ id: "m", label: "Model M", isSelectable: true, thinkingOptions: [{ id: "medium", label: "Medium" }] }, { id: "hidden", label: "Hidden", isSelectable: false }] },
      { provider: "other", enabled: true, status: "ready", models: [{ id: "m", label: "Other", isSelectable: true }] },
      { provider: "disabled", enabled: false, status: "ready", models: [{ id: "d", label: "D" }] },
    ] } as never;
    const choices = launchCatalogChoices(snapshot, "test", "m", true);
    expect(choices.models.map(model => model.id)).toEqual(["m"]);
    expect(choices.modes).toEqual([{ id: "plan", label: "Plan" }]);
    expect(choices.thinkingOptions).toEqual([{ id: "medium", label: "Medium" }]);
    expect(launchCatalogChoices(snapshot, "missing", "x", false)).toMatchObject({ models: [], modes: [] });
    expect(launchDropdown([], "", "pending")).toMatchObject({ status: "loading" });
    expect(launchDropdown([], "", "error")).toMatchObject({ status: "error" });
    expect(launchDropdown([{ id: "m", label: "Model M" }], "zz")).toMatchObject({ status: "noMatches" });
  });

  it("keeps the backup defaults, switches and typed values", async () => {
    mockRpc.mockImplementation(async name => name === "research.backup.quota" ? { available: true, providers: ["test"] } : {});
    const seen: Array<DraftMemberBackup | undefined> = [];
    function Harness() {
      const [value, setValue] = useState<DraftMemberBackup | undefined>(undefined);
      return <MemberBackupEditor value={value} primary={{ provider: "test", model: "m" }} cwd="/project" issues={[]}
        onChange={next => { seen.push(next); setValue(next); }} />;
    }
    renderEditor(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: translate("backup.add") }));
    expect(seen.at(-1)).toEqual({ launch: { provider: "", model: "" }, when: { failure: { usageLimitOver: "2h", signedOutAfter: "10m", runtimeLostAfter: "10m" } } });
    fireEvent.click(screen.getByRole("switch", { name: translate("backup.quota") }));
    expect(seen.at(-1)).toMatchObject({ when: { quota: { remainingAtMost: 10 } } });
    fireEvent.click(screen.getByRole("switch", { name: translate("backup.quotaResets") }));
    expect(seen.at(-1)).toMatchObject({ when: { quota: { remainingAtMost: 10, resetsLaterThan: "1h" } } });
    const quotaInput = screen.getAllByLabelText(translate("backup.quota")).find(el => el.tagName === "INPUT")!;
    fireEvent.change(quotaInput, { target: { value: "1.5" } });
    expect(seen.at(-1)).toMatchObject({ when: { quota: { remainingAtMost: "1.5" } } });
    fireEvent.click(screen.getByRole("switch", { name: translate("backup.automatic") }));
    expect(seen.at(-1)).toEqual({ launch: { provider: "", model: "" } });
    expect(newDraftBackup().when).toEqual({ failure: { usageLimitOver: "2h", signedOutAfter: "10m", runtimeLostAfter: "10m" } });
  });

  it("keeps the disabled rules: pending drafter blocks Next but not Cancel; invalid Review blocks Apply; pending Apply blocks Apply/Cancel", async () => {
    setupRpc(emptyReadState(), { draft: baseDraft(false), step: "team", pendingDrafter: "drafter-1" }, { status: "running", pending: true, running: true, agentId: "drafter-1" });
    const first = editor();
    expect(await screen.findByRole("button", stepName(1))).toBeDefined();
    expect(attr(screen.getByRole("button", { name: translate("createFlow.next") }), "aria-disabled")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: translate("editor.actions") }));
    const cancelEntry = await screen.findByRole("menuitem", { name: translate("editor.cancelCreation") });
    expect(attr(cancelEntry, "aria-disabled")).not.toBe("true");
    first.unmount();

    setupRpc(emptyReadState(), { draft: { ...baseDraft(false), id: "bad id!" }, step: "review", pendingDrafter: null });
    const second = editor();
    expect(await screen.findByRole("button", stepName(4))).toBeDefined();
    expect(attr(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).toBe("true");
    second.unmount();

    let resolveApply!: () => void;
    setupPaseo();
    const draft = baseDraft(false);
    const apply: unknown[] = [];
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return emptyReadState();
      if (name === "research.create-draft.read") return { state: { draft, step: "review", pendingDrafter: null } };
      if (name === "research.draft.status") return { status: "idle" };
      if (name === "research.apply") { apply.push(input); return new Promise(resolve => { resolveApply = () => resolve({ workspaceId: "wks", orchestratorAgentId: "a", file: "f" }); }); }
      return {};
    });
    editor();
    await screen.findByRole("button", stepName(4));
    const applyButton = screen.getByRole("button", { name: translate("review.apply") });
    expect(attr(applyButton, "aria-disabled")).not.toBe("true");
    fireEvent.click(applyButton);
    await waitFor(() => expect(apply).toHaveLength(1));
    expect(attr(screen.getByRole("button", { name: translate("review.apply") }), "aria-disabled")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: translate("editor.actions") }));
    const cancel = await screen.findByRole("menuitem", { name: new RegExp(`^${translate("editor.cancelCreation")}`) });
    expect(attr(cancel, "aria-disabled")).toBe("true");
    resolveApply();
  });
});
