import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addEditorRole,
  createTeamEditorDraft,
  draftPromptPath,
  fillTeamEditorDraft,
  renameEditorTeam,
  serializeTeamEditorDraft,
  updateEditorCommonPrompt,
  updateEditorRole,
  updateEditorRolePrompt,
} from "../client/team-editor-draft";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { researchApplyRpc } from "../shared/research-rpc";
import {
  DRAFTER_LABEL,
  DRAFTER_TEMP_LABEL,
  draftLaunchIssues,
  SwarmDraftSchema,
  type SwarmDraft,
} from "../shared/swarm-draft";
import { applyResearch } from "../server/research-team";
import {
  cancelSwarmDraft,
  startSwarmDraft,
  swarmDraftStatus,
} from "../server/swarm-draft";
import { teamSessionEnvironment } from "../server/team-environment";
import { createStewardTools, stewardSystemPrompt } from "../server/steward";
import { STEWARD_CONTEXT_TOOL, STEWARD_OF_KEY, STEWARD_PROPOSE_CHANGE_TOOL, STEWARD_SUBMIT_DRAFT_TOOL, STEWARD_TOOLS, stewardDraftFile } from "../shared/steward";
import { createServerFixture } from "./fixtures/team-server";

let writeProjectFileInterceptor:
  | ((
      real: (root: string, file: string, contents: string | Uint8Array, overwrite?: boolean) => Promise<boolean>,
      root: string,
      file: string,
      contents: string | Uint8Array,
      overwrite?: boolean,
    ) => Promise<boolean>)
  | null = null;

vi.mock("../server/project-files", async importOriginal => {
  const actual = await importOriginal<typeof import("../server/project-files")>();
  return {
    ...actual,
    writeProjectFile: (root: string, file: string, contents: string | Uint8Array, overwrite?: boolean) =>
      writeProjectFileInterceptor
        ? writeProjectFileInterceptor(actual.writeProjectFile, root, file, contents, overwrite)
        : actual.writeProjectFile(root, file, contents, overwrite),
  };
});

type WaitResult =
  | { status: "timeout" }
  | { status: "permission" }
  | { status: "error"; error?: string }
  | { status: "finished"; lastMessage: string | null };

interface RecordedDrafterCreate {
  workspaceId: string;
  agentId: string;
  title?: string;
  prompt?: string;
  outputSchema?: unknown;
  config: Record<string, unknown>;
  labels: Record<string, string>;
  metadata?: Record<string, unknown>;
}

const CLEAN_DRAFT: SwarmDraft = {
  roles: [
    { id: "anchor", name: "Anchor", promptText: "Coordinate design and reviews." },
    { id: "builder", name: "Builder", promptText: "Implement requested changes." },
  ],
  members: [
    {
      id: "anchor-1",
      name: "Lead",
      roleId: "anchor",
      launch: { provider: "test", model: "m", modeId: "auto" },
    },
    {
      id: "builder-1",
      roleId: "builder",
      launch: { provider: "other", model: "alternative" },
    },
  ],
  orchestratorMemberId: "anchor-1",
  commonPromptText: "Share concise progress updates in team messages.",
  rationale: "Two complementary roles split coordination and implementation.",
};

function makeDrafterHarness(fixture: Awaited<ReturnType<typeof createServerFixture>>) {
  const ctx = fixture.ctx;
  const createdWorkspaces: Array<{ id: string; title: string; metadata?: Record<string, unknown>; source?: unknown }> = [];
  const createdAgents: RecordedDrafterCreate[] = [];
  const waitResults = new Map<string, WaitResult[]>();
  const featureControls = new Map<string, { error: string | null; features: Array<{ id: string; type: string; options?: Array<{ id: string }> }> }>();
  let createError: Error | null = null;
  let snapshotError: Error | null = null;

  const baseWorkspaces = ctx.paseo.workspaces;
  const baseAgents = ctx.paseo.agents;
  const baseProviders = ctx.paseo.providers;

  (ctx.paseo as unknown as Record<string, unknown>).workspaces = {
    ...baseWorkspaces,
    create: async (options: { title: string; metadata?: Record<string, unknown>; source?: unknown }) => {
      const ws = fixture.addWorkspace({ id: `wks-${fixture.workspaces.length + 1}`, title: options.title });
      (ws as unknown as { metadata?: Record<string, unknown> }).metadata = options.metadata ? { ...options.metadata } : undefined;
      createdWorkspaces.push({ id: ws.id, title: options.title, metadata: options.metadata, source: options.source });
      return { id: ws.id };
    },
    ref: (workspaceId: string) => {
      const baseRef = baseWorkspaces.ref(workspaceId);
      return {
        ...baseRef,
        agents: {
          create: async (options: {
            config: { provider: string; [k: string]: unknown };
            title?: string;
            prompt?: string;
            outputSchema?: unknown;
            labels?: Record<string, string>;
            metadata?: Record<string, unknown>;
          }) => {
            if (createError) throw createError;
            const created = await baseRef.agents.create(options as Parameters<typeof baseRef.agents.create>[0]);
            const agent = fixture.agents.find(entry => entry.id === created.id)!;
            if (options.metadata) {
              (agent as unknown as { metadata?: Record<string, unknown> }).metadata = { ...options.metadata };
            }
            createdAgents.push({
              workspaceId,
              agentId: created.id,
              title: options.title,
              prompt: options.prompt,
              outputSchema: options.outputSchema,
              config: { ...options.config },
              labels: { ...(options.labels ?? {}) },
              metadata: options.metadata ? { ...options.metadata } : undefined,
            });
            return created;
          },
        },
      };
    },
  };

  (ctx.paseo as unknown as Record<string, unknown>).agents = {
    ...baseAgents,
    ref: (agentId: string) => {
      const baseRef = baseAgents.ref(agentId);
      return {
        ...baseRef,
        waitForFinish: async (_timeoutMs: number) => {
          const queue = waitResults.get(agentId) ?? [];
          if (queue.length > 1) return queue.shift()!;
          return queue[0] ?? { status: "timeout" };
        },
      };
    },
  };

  (ctx.paseo as unknown as Record<string, unknown>).providers = {
    ...baseProviders,
    snapshot: async (opts: { cwd: string }) => {
      if (snapshotError) throw snapshotError;
      return (baseProviders as { snapshot: (o: { cwd: string }) => Promise<unknown> }).snapshot(opts);
    },
    listFeatures: async ({ provider }: { provider: string }) => ({
      provider,
      requestId: "features",
      fetchedAt: new Date().toISOString(),
      ...(featureControls.get(provider) ?? { error: null, features: [] }),
    }),
  };

  return {
    fixture,
    ctx,
    createdWorkspaces,
    createdAgents,
    setWaitResult(agentId: string, ...results: WaitResult[]) {
      waitResults.set(agentId, results);
    },
    failNextAgentCreate(error = new Error("provider refused launch")) {
      createError = error;
    },
    failSnapshot(error: Error | null) {
      snapshotError = error;
    },
    setFeatures(providerKey: string, controls: { error: string | null; features: Array<{ id: string; type: string; options?: Array<{ id: string }> }> }) {
      featureControls.set(providerKey, controls);
    },
  };
}


type Harness = ReturnType<typeof makeDrafterHarness>;
function setAgent(fixture: Harness["fixture"], agentId: string, patch: Record<string, unknown>) {
  Object.assign(fixture.agents.find(agent => agent.id === agentId)!, patch);
}
function stewardTool(harness: Harness, agentId: string, name: string) {
  const agent = harness.fixture.agents.find(entry => entry.id === agentId)!;
  return createStewardTools({ paseo: harness.ctx.paseo, agentId, workspaceId: agent.workspaceId!, targetKey: agent.labels[DRAFTER_LABEL]! })
    .find(tool => tool.name === name)!;
}
/** Calls the submit tool the way the host does: schema first, then execute as the Steward itself. */
async function submitDraft(harness: Harness, agentId: string, draft: unknown) {
  const tool = stewardTool(harness, agentId, STEWARD_SUBMIT_DRAFT_TOOL);
  const parsed = tool.input.safeParse(draft);
  if (!parsed.success) return { isError: true, text: parsed.error.message };
  const agent = harness.fixture.agents.find(entry => entry.id === agentId)!;
  return tool.execute(parsed.data, { agent: { id: agentId, workspaceId: agent.workspaceId } } as never);
}
function editorPayload(id: string, workspace: string) {
  const blank = createTeamEditorDraft(
    { version: 2, id, workspace, goal: "", commonPromptFiles: [], roles: [{ id: "r1", name: "R1", promptFiles: [] }],
      members: [{ id: "m1", roleId: "r1", launchSnapshot: { provider: "test", model: "m" } }], orchestratorMemberId: "m1" },
    {}, false, true,
  );
  return serializeTeamEditorDraft(fillTeamEditorDraft(blank, CLEAN_DRAFT));
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  writeProjectFileInterceptor = null;
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

describe("TASK-041 drafter schemas and server lifecycle", () => {
  it("validates SwarmDraftSchema strictly and flags catalog issues without dropping fields", () => {
    expect(SwarmDraftSchema.safeParse(CLEAN_DRAFT).success).toBe(true);

    expect(SwarmDraftSchema.safeParse({ ...CLEAN_DRAFT, grants: { anchor: ["swarm.propose"] } }).success).toBe(false);
    expect(SwarmDraftSchema.safeParse({ ...CLEAN_DRAFT, spawnPolicy: { autoApprove: true } }).success).toBe(false);
    expect(SwarmDraftSchema.safeParse({
      ...CLEAN_DRAFT,
      roles: [{ ...CLEAN_DRAFT.roles[0], promptFiles: [".agents/paseo-agent-swarm/demo/prompts/anchor.md"] }],
    }).success).toBe(false);

    // Unavailable provider / model / mode / thinking remain structurally valid in SwarmDraftSchema
    const unknownLaunch = { provider: "missing-provider", model: "ghost-model", modeId: "nope", thinkingOptionId: "ultra" };
    expect(SwarmDraftSchema.safeParse({
      ...CLEAN_DRAFT,
      members: [{ ...CLEAN_DRAFT.members[0], launch: unknownLaunch }, CLEAN_DRAFT.members[1]],
    }).success).toBe(true);

    const snapshot = {
      entries: [
        {
          provider: "test",
          enabled: true,
          status: "ready",
          models: [{
            id: "m",
            label: "M",
            isSelectable: true,
            thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
          }],
          modes: [{ id: "auto" }],
        },
      ],
    };
    expect(draftLaunchIssues(unknownLaunch, snapshot)).toEqual(["provider"]);
    expect(draftLaunchIssues({ provider: "test", model: "bad-model", modeId: "bad-mode", thinkingOptionId: "high" }, snapshot)).toEqual(["model", "modeId"]);
    expect(draftLaunchIssues({ provider: "test", model: "m", modeId: "auto", thinkingOptionId: "ultra" }, snapshot)).toEqual(["thinkingOptionId"]);
    expect(draftLaunchIssues({ provider: "test", model: "m", modeId: "auto", thinkingOptionId: "high" }, snapshot)).toEqual([]);
  });

  it("starts a Steward in a user Workspace with a system prompt, continuous launch settings and zero definition writes", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const harness = makeDrafterHarness(fixture);

    harness.setFeatures("test/m", {
      error: null,
      features: [{ id: "fast_mode", type: "toggle" }],
    });

    // Omit modeId intentionally: a non-agy provider gets no automatic mode.
    const started = await startSwarmDraft(
      {
        workspaceId: "wks-1",
        goal: "Build a research and verification swarm for TS plugins",
        launch: { provider: "test", model: "m", featureValues: { fast_mode: true } },
      },
      harness.ctx,
    );

    expect(started.warnings).toEqual([]);
    expect(harness.createdWorkspaces).toHaveLength(0);
    expect(harness.createdAgents).toHaveLength(1);
    const created = harness.createdAgents[0]!;
    expect(created.workspaceId).toBe("wks-1");
    expect(created.title).toBe("Swarm steward");
    expect(created.config).toEqual({ provider: "test/m", featureValues: { fast_mode: true }, systemPrompt: stewardSystemPrompt() });
    expect(created.config.modeId).toBeUndefined();
    expect(created.labels).toEqual({ [DRAFTER_LABEL]: "workspace:wks-1" });
    expect(created.metadata).toEqual({
      [DRAFTER_TEMP_LABEL]: false,
      goal: "Build a research and verification swarm for TS plugins",
      drafterLaunch: JSON.stringify({ provider: "test", model: "m", featureValues: { fast_mode: true } }),
    });
    // The Steward replies in its conversation; it never runs as a one-shot structured output.
    expect(created.outputSchema).toBeUndefined();
    expect(created.prompt).toContain("Build a research and verification swarm for TS plugins");
    expect(created.prompt).toContain(STEWARD_SUBMIT_DRAFT_TOOL);
    expect(created.config.systemPrompt).toContain(STEWARD_CONTEXT_TOOL);

    // No team definition or runtime directory created by starting a draft.
    expect(existsSync(join(fixture.root, ".agents", "swarms"))).toBe(false);
    expect(existsSync(join(fixture.root, ".agents", "paseo-agent-swarm"))).toBe(false);
    expect(existsSync(join(fixture.root, ".agents", ".runtime"))).toBe(false);

    // Running, then waiting for the user without a draft.
    setAgent(fixture, started.agentId, { status: "running" });
    expect(await swarmDraftStatus({ workspaceId: "wks-1" }, harness.ctx)).toMatchObject({ status: "running", running: true, pending: true });
    setAgent(fixture, started.agentId, { status: "idle" });
    expect(await swarmDraftStatus({ workspaceId: "wks-1" }, harness.ctx)).toMatchObject({ status: "waiting", running: false });

    // A submitted draft is done; the Steward stays open for refinement.
    expect((await submitDraft(harness, started.agentId, CLEAN_DRAFT)).isError).toBeFalsy();
    const done = await swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, harness.ctx);
    // The client relies on this: `pending` names a Steward that Apply can adopt, not one that still drafts.
    expect(done).toMatchObject({ status: "done", pending: true, running: false, revision: 1, draft: CLEAN_DRAFT, launchIssues: [] });
    expect(fixture.agents.find(a => a.id === started.agentId)?.archivedAt).toBeNull();
    expect(existsSync(join(fixture.root, ".agents", "swarms"))).toBe(false);

    // A revision replaces the draft and counts up.
    await submitDraft(harness, started.agentId, { ...CLEAN_DRAFT, rationale: "Refined after feedback." });
    const revised = await swarmDraftStatus({ workspaceId: "wks-1" }, harness.ctx);
    expect(revised.revision).toBe(2);
    expect(revised.draft?.rationale).toBe("Refined after feedback.");

    // Cancel on a user Workspace archives the Steward and NEVER the user Workspace.
    const canceledUser = await cancelSwarmDraft({ workspaceId: "wks-1", agentId: started.agentId }, harness.ctx);
    expect(canceledUser.warnings).toEqual([]);
    expect(fixture.agents.find(a => a.id === started.agentId)?.archivedAt).toBeTruthy();
    expect(fixture.workspaceArchives).toEqual([]);
    expect(fixture.workspaces.find(w => w.id === "wks-1")?.archivingAt).toBeNull();
    expect(existsSync(join(fixture.root, stewardDraftFile(started.agentId)))).toBe(false);
    expect(await swarmDraftStatus({ workspaceId: "wks-1" }, harness.ctx)).toEqual({ status: "idle" });
  });

  it("starts an agy Steward with unattended permissions and shared Paseo tools by default", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const harness = makeDrafterHarness(fixture);
    const snapshot = harness.ctx.paseo.providers.snapshot;
    (harness.ctx.paseo.providers as unknown as Record<string, unknown>).snapshot = async (options: { cwd: string }) => {
      const base = await (snapshot as (o: { cwd: string }) => Promise<{ entries: Array<Record<string, unknown>> }>)(options);
      return { ...base, entries: [...base.entries, { provider: "antigravity-cli", enabled: true, status: "ready",
        models: [{ id: "gemini", label: "Gemini", isSelectable: true }], modes: [{ id: "default" }, { id: "accept-edits" }] }] };
    };
    harness.setFeatures("antigravity-cli/gemini", {
      error: null,
      features: [
        { id: "approvalPolicy", type: "select", options: [{ id: "agy" }, { id: "skip" }] },
        { id: "shareMcp", type: "select", options: [{ id: "off" }, { id: "on" }] },
      ],
    });

    await startSwarmDraft({ workspaceId: "wks-1", goal: "Agy steward", launch: { provider: "antigravity-cli", model: "gemini" } }, harness.ctx);
    expect(harness.createdAgents[0]!.config).toMatchObject({ provider: "antigravity-cli/gemini", featureValues: { approvalPolicy: "skip", shareMcp: "on" } });
    // The provider has no full-access mode, so none is invented.
    expect(harness.createdAgents[0]!.config.modeId).toBeUndefined();
  });

  it("refuses drafting when a saved team already exists or workspace directory differs from project root", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const harness = makeDrafterHarness(fixture);

    await mkdir(join(fixture.root, ".agents", "swarms"), { recursive: true });
    await writeFile(join(fixture.root, ".agents", "swarms", "existing.yaml"), [
      "version: 2",
      "id: existing",
      "workspace: Workspace",
      "roles:",
      "  - id: anchor",
      "    name: Anchor",
      "    promptFiles: []",
      "members:",
      "  - id: anchor-1",
      "    roleId: anchor",
      "    launchSnapshot:",
      "      provider: test",
      "      model: m",
      "orchestratorMemberId: anchor-1",
      "",
    ].join("\n"));

    await expect(startSwarmDraft(
      { workspaceId: "wks-1", goal: "Draft another team", launch: { provider: "test", model: "m" } },
      harness.ctx,
    )).rejects.toThrow(/creating a new swarm/i);

    await rm(join(fixture.root, ".agents", "swarms"), { recursive: true, force: true });
    const outsideDir = await fixture.addProject("other-dir");
    fixture.addWorkspace({ id: "wks-outside", title: "Outside", directory: outsideDir });

    await expect(startSwarmDraft(
      { workspaceId: "wks-outside", goal: "Draft team", launch: { provider: "test", model: "m" } },
      harness.ctx,
    )).rejects.toThrow(/Project checkout/i);
  });

  it("manages project-level temporary 'Swarm drafter' Workspaces on create failure, replacement, error, cancel, and archive failure", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const harness = makeDrafterHarness(fixture);

    // 1. Project-level target creates labeled temporary Workspace and cleans it up if agents.create throws.
    harness.failNextAgentCreate(new Error("spawn failed"));
    await expect(startSwarmDraft(
      { projectId: "prj_1", goal: "Temp failure cleanup", launch: { provider: "test", model: "m" } },
      harness.ctx,
    )).rejects.toThrow(/Could not start the drafter/);
    expect(harness.createdWorkspaces).toHaveLength(1);
    const failedWs = harness.createdWorkspaces[0]!;
    expect(failedWs.title).toBe("Swarm drafter");
    expect(failedWs.metadata?.[DRAFTER_LABEL]).toBe("project:prj_1");
    expect(fixture.workspaceArchives).toContain(failedWs.id);

    harness.failNextAgentCreate(null as unknown as Error);
    const first = await startSwarmDraft(
      { projectId: "prj_1", goal: "First project goal", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    const firstTempWs = harness.createdWorkspaces[1]!;
    expect(firstTempWs.title).toBe("Swarm drafter");
    expect(harness.createdAgents[0]?.metadata?.[DRAFTER_TEMP_LABEL]).toBe(true);

    // 2. Starting again replaces and archives the previous Steward + temporary Workspace.
    const second = await startSwarmDraft(
      { projectId: "prj_1", goal: "Replacement project goal", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    expect(fixture.agents.find(a => a.id === first.agentId)?.archivedAt).toBeTruthy();
    expect(fixture.workspaceArchives).toContain(firstTempWs.id);
    const secondTempWs = harness.createdWorkspaces[2]!;

    // 3. Running -> restorable by target label without passing agentId.
    setAgent(fixture, second.agentId, { status: "running" });
    const running = await swarmDraftStatus({ projectId: "prj_1" }, harness.ctx);
    expect(running).toEqual({ status: "running", pending: true, running: true, agentId: second.agentId, goal: "Replacement project goal" });

    // 4. A provider error is reported but keeps the conversation and its Workspace for a reply.
    setAgent(fixture, second.agentId, { status: "error", lastError: "quota reached" });
    const errored = await swarmDraftStatus({ projectId: "prj_1", agentId: second.agentId }, harness.ctx);
    expect(errored.status).toBe("failed");
    expect(errored.errors).toEqual(["The Steward stopped with a provider error. Check its conversation and launch settings, then reply to it or start again. quota reached"]);
    expect(fixture.agents.find(a => a.id === second.agentId)?.archivedAt).toBeNull();
    expect(fixture.workspaceArchives).not.toContain(secondTempWs.id);

    // 5. Cancel archives the Steward and temporary Workspace, surfacing a non-blocking hint if workspace archive fails.
    fixture.failWorkspaceArchive(secondTempWs.id);
    const canceled = await cancelSwarmDraft({ projectId: "prj_1" }, harness.ctx);
    expect(fixture.agents.find(a => a.id === second.agentId)?.archivedAt).toBeTruthy();
    expect(canceled.warnings).toHaveLength(1);
    expect(canceled.warnings[0]).toContain(secondTempWs.id);
    expect((await swarmDraftStatus({ projectId: "prj_1" }, harness.ctx)).status).toBe("idle");
  });

  it("accepts drafts through the submit tool, reports permission waits, keeps unavailable launches and rejects invalid or secret drafts", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const harness = makeDrafterHarness(fixture);

    const d1 = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Permission and invalid launches", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );

    // 1. A permission request keeps the Steward alive so the user can answer it.
    setAgent(fixture, d1.agentId, { status: "running", requiresAttention: true, attentionReason: "permission" });
    const perm = await swarmDraftStatus({ workspaceId: "wks-1" }, harness.ctx);
    expect(perm.status).toBe("failed");
    expect(perm.pending).toBe(true);
    expect(perm.errors?.[0]).toMatch(/permission/i);
    expect(fixture.agents.find(a => a.id === d1.agentId)?.archivedAt).toBeNull();
    setAgent(fixture, d1.agentId, { status: "idle", requiresAttention: false, attentionReason: null });

    // 2. Unavailable launches stay in the draft and are reported per field.
    const withMissing = {
      ...CLEAN_DRAFT,
      members: [CLEAN_DRAFT.members[0]!, { id: "builder-1", roleId: "builder", launch: { provider: "missing-prov", model: "x" } }],
    };
    const accepted = await submitDraft(harness, d1.agentId, withMissing);
    expect(accepted.isError).toBeFalsy();
    expect(accepted.text).toContain("builder-1.provider");
    const done = await swarmDraftStatus({ workspaceId: "wks-1" }, harness.ctx);
    expect(done.status).toBe("done");
    expect(done.draft?.members[1]?.launch).toEqual({ provider: "missing-prov", model: "x" });
    expect(done.launchIssues).toEqual([{ memberId: "builder-1", field: "provider" }]);
    expect(fixture.workspaceArchives).toEqual([]);

    // 3. A catalog failure does not block a draft.
    harness.failSnapshot(new Error("catalog timeout"));
    const noCatalog = await submitDraft(harness, d1.agentId, CLEAN_DRAFT);
    harness.failSnapshot(null);
    expect(noCatalog.isError).toBeFalsy();
    expect(await swarmDraftStatus({ workspaceId: "wks-1" }, harness.ctx)).toMatchObject({ status: "done", revision: 2, draft: CLEAN_DRAFT, launchIssues: [] });

    // 4. Secrets and broken references are rejected; the last good revision stays.
    for (const bad of [
      { ...CLEAN_DRAFT, orchestratorMemberId: "nobody" },
      { ...CLEAN_DRAFT, rationale: "Uses sk-live1234567890abcdefghijklmnop secret" },
      { ...CLEAN_DRAFT, commonPromptText: "token ghp_abcdefghijklmnopqrstuvwxyz1234567890" },
    ]) {
      const rejected = await submitDraft(harness, d1.agentId, bad);
      expect(rejected.isError).toBe(true);
      expect(rejected.text).toMatch(/orchestrator|possible secrets/i);
    }
    expect(await swarmDraftStatus({ workspaceId: "wks-1" }, harness.ctx)).toMatchObject({ status: "done", revision: 2, draft: CLEAN_DRAFT });
    expect(fixture.agents.find(a => a.id === d1.agentId)?.archivedAt).toBeNull();

    // 5. Another session cannot submit for this Steward.
    const tool = createStewardTools({ paseo: harness.ctx.paseo, agentId: d1.agentId, workspaceId: "wks-1", targetKey: "workspace:wks-1" })
      .find(entry => entry.name === STEWARD_SUBMIT_DRAFT_TOOL)!;
    const denied = await tool.execute(CLEAN_DRAFT, { agent: { id: "intruder", workspaceId: "wks-1" } } as never);
    expect(denied.isError).toBe(true);
  });

  it("injects only the Steward tools for Steward sessions on create or interactive reopen", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });

    const baseRequest = {
      agentId: "agent-draft",
      workspaceId: "wks-1",
      cwd: fixture.root,
      provider: "test",
      purpose: "interactive" as const,
      title: "Swarm steward",
      background: false,
      metadata: {},
      mcpServers: {},
      tools: [{ name: "team_send_message", description: "stale", input: {} } as never],
      env: { EXISTING_ENV: "keep" },
      appendSystemPrompt: [],
    };
    const names = (result: unknown) => ((result as { tools: Array<{ name: string }> }).tools).map(tool => tool.name).sort();

    // Even with team/member labels next to DRAFTER_LABEL, no member env, prompts or messaging are added.
    const onCreate = await teamSessionEnvironment(
      {
        request: {
          ...baseRequest,
          reason: "create",
          labels: { [DRAFTER_LABEL]: "workspace:wks-1", [TEAM_LABEL]: "demo", [MEMBER_LABEL]: "anchor-1" },
        },
      },
      fixture.ctx as Parameters<typeof teamSessionEnvironment>[1],
    );
    expect(names(onCreate)).toEqual(["team_send_message", ...STEWARD_TOOLS].sort());
    expect((onCreate as { env: Record<string, string> }).env).toEqual({ EXISTING_ENV: "keep" });
    expect((onCreate as { appendSystemPrompt: string[] }).appendSystemPrompt).toEqual([]);

    // Reopen path: persisted agent carries DRAFTER_LABEL even if request.labels is omitted.
    fixture.addAgent({
      id: "agent-draft",
      workspaceId: "wks-1",
      labels: { [DRAFTER_LABEL]: "workspace:wks-1" },
    });
    const onReopen = await teamSessionEnvironment(
      { request: { ...baseRequest, tools: [], reason: "resume", labels: {} } },
      fixture.ctx as Parameters<typeof teamSessionEnvironment>[1],
    );
    expect(names(onReopen)).toEqual([...STEWARD_TOOLS].sort());
  });

  it("tracks default _common.md and role prompt paths without common-role collision and preserves manual overrides", () => {
    const blank = createTeamEditorDraft(
      {
        version: 2,
        id: "alpha",
        workspace: "Workspace",
        goal: "",
        commonPromptFiles: [],
        roles: [{ id: "role-1", name: "Role 1", promptFiles: [] }],
        members: [{ id: "member-1", roleId: "role-1", launchSnapshot: { provider: "test", model: "m" } }],
        orchestratorMemberId: "member-1",
      },
      {},
      false,
      true,
    );

    const filled = fillTeamEditorDraft(blank, {
      roles: [
        { id: "common", name: "Common Specialist", promptText: "Role named common instructions" },
        { id: "reviewer", name: "Reviewer", promptText: "Review pull requests" },
      ],
      members: [
        { id: "common-1", roleId: "common", launch: { provider: "test", model: "m" } },
        { id: "reviewer-1", roleId: "reviewer", launch: { provider: "other", model: "alternative" } },
      ],
      orchestratorMemberId: "common-1",
      commonPromptText: "Shared swarm rulebook",
      rationale: "Avoids _common vs common collision.",
    });

    expect(filled.commonPromptPath).toBe(".agents/paseo-agent-swarm/alpha/prompts/_common.md");
    expect(filled.commonPromptFiles).toEqual([".agents/paseo-agent-swarm/alpha/prompts/_common.md"]);
    expect(filled.roles[0]!.promptPath).toBe(".agents/paseo-agent-swarm/alpha/prompts/common.md");
    expect(filled.roles[0]!.promptPath).not.toBe(filled.commonPromptPath);
    expect(filled.draftRationale).toBe("Avoids _common vs common collision.");

    // Rename Team ID -> updates common (_common.md) and all default role prompt paths.
    const renamedTeam = renameEditorTeam(filled, "beta");
    expect(renamedTeam.commonPromptFiles).toEqual([".agents/paseo-agent-swarm/beta/prompts/_common.md"]);
    expect(renamedTeam.roles[0]!.promptFiles).toEqual([".agents/paseo-agent-swarm/beta/prompts/common.md"]);
    expect(renamedTeam.roles[1]!.promptFiles).toEqual([".agents/paseo-agent-swarm/beta/prompts/reviewer.md"]);

    // Rename a Role ID -> updates that role's default prompt path.
    const renamedRole = updateEditorRole(renamedTeam, renamedTeam.roles[1]!.rowKey, { id: "verifier" });
    expect(renamedRole.roles[1]!.promptFiles).toEqual([".agents/paseo-agent-swarm/beta/prompts/verifier.md"]);

    // Manual path override stays sticky across Team ID / Role ID renames.
    const customPath = updateEditorRolePrompt(renamedRole, renamedRole.roles[0]!.rowKey, { path: "docs/custom-common.md" });
    const afterRename = renameEditorTeam(
      updateEditorRole(customPath, customPath.roles[0]!.rowKey, { id: "coordinator" }),
      "gamma",
    );
    expect(afterRename.roles[0]!.promptFiles).toEqual(["docs/custom-common.md"]);
    expect(afterRename.commonPromptFiles).toEqual([".agents/paseo-agent-swarm/gamma/prompts/_common.md"]);
    expect(afterRename.roles[1]!.promptFiles).toEqual([".agents/paseo-agent-swarm/gamma/prompts/verifier.md"]);

    // Clearing Role promptText produces empty promptFiles and omits that role from promptWrites; serialization strips transient fields.
    const cleared = updateEditorRolePrompt(afterRename, afterRename.roles[1]!.rowKey, { text: "   " });
    expect(cleared.roles[1]!.promptFiles).toEqual([]);
    const updatedCommon = updateEditorCommonPrompt(cleared, { text: "Updated common rulebook" });
    const serialized = serializeTeamEditorDraft(updatedCommon);
    expect(serialized.promptWrites).toEqual([
      { path: "docs/custom-common.md", text: "Role named common instructions" },
      { path: ".agents/paseo-agent-swarm/gamma/prompts/_common.md", text: "Updated common rulebook" },
    ]);
    expect("commonPromptText" in serialized.team).toBe(false);
    expect("draftRationale" in serialized.team).toBe(false);
    expect("promptText" in serialized.team.roles[0]!).toBe(false);
    expect(draftPromptPath("t1")).toBe(".agents/paseo-agent-swarm/t1/prompts/_common.md");
    expect(draftPromptPath("t1", "common")).toBe(".agents/paseo-agent-swarm/t1/prompts/common.md");

    // Adding an extra role still keeps draft consistent.
    const extra = addEditorRole(updatedCommon);
    expect(extra.roles).toHaveLength(3);
  });

  it("enforces create-only preflight, blocks symlinks and conflicts before any writes, and recovers partial mid-write failure on re-Apply", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });

    const blank = createTeamEditorDraft(
      {
        version: 2,
        id: "alpha",
        workspace: "Workspace",
        goal: "",
        commonPromptFiles: [],
        roles: [{ id: "r1", name: "R1", promptFiles: [] }],
        members: [{ id: "m1", roleId: "r1", launchSnapshot: { provider: "test", model: "m" } }],
        orchestratorMemberId: "m1",
      },
      {},
      false,
      true,
    );
    const filled = fillTeamEditorDraft(blank, {
      roles: [
        { id: "anchor", name: "Anchor", promptText: "Anchor role prompt" },
        { id: "common", name: "Common", promptText: "Common-role prompt" },
      ],
      members: [
        { id: "anchor-1", roleId: "anchor", launch: { provider: "test", model: "m", modeId: "auto" } },
        { id: "common-1", roleId: "common", launch: { provider: "other", model: "alternative" } },
      ],
      orchestratorMemberId: "anchor-1",
      commonPromptText: "Shared _common instructions",
      rationale: "Split anchor and common roles safely.",
    });
    const payload = serializeTeamEditorDraft(filled);
    const anchorPath = ".agents/paseo-agent-swarm/alpha/prompts/anchor.md";
    const commonRolePath = ".agents/paseo-agent-swarm/alpha/prompts/common.md";
    const sharedCommonPath = ".agents/paseo-agent-swarm/alpha/prompts/_common.md";

    // 1. Conflicting destination blocks the entire Apply before creating ANY file, YAML, or session.
    await mkdir(join(fixture.root, ".agents", "paseo-agent-swarm", "alpha", "prompts"), { recursive: true });
    await writeFile(join(fixture.root, commonRolePath), "DIFFERENT EXISTING CONTENT");

    await expect(applyResearch({ ...payload, workspaceId: "wks-1" }, fixture.ctx)).rejects.toThrow(commonRolePath);
    expect(existsSync(join(fixture.root, anchorPath))).toBe(false);
    expect(existsSync(join(fixture.root, sharedCommonPath))).toBe(false);
    expect(existsSync(join(fixture.root, ".agents", "swarms"))).toBe(false);
    expect(fixture.creates).toEqual([]);
    expect(await readFile(join(fixture.root, commonRolePath), "utf8")).toBe("DIFFERENT EXISTING CONTENT");

    // 2. Symlink at destination refuses Apply with zero writes or symlink target mutation.
    await rm(join(fixture.root, commonRolePath));
    const externalSecret = join(fixture.root, "external-target.md");
    await writeFile(externalSecret, "DO NOT TOUCH");
    await symlink(externalSecret, join(fixture.root, commonRolePath));

    await expect(applyResearch({ ...payload, workspaceId: "wks-1" }, fixture.ctx)).rejects.toThrow(commonRolePath);
    expect(existsSync(join(fixture.root, anchorPath))).toBe(false);
    expect(existsSync(join(fixture.root, ".agents", "swarms"))).toBe(false);
    expect(fixture.creates).toEqual([]);
    expect(await readFile(externalSecret, "utf8")).toBe("DO NOT TOUCH");
    await rm(join(fixture.root, commonRolePath));

    // 3. Reserved / unreferenced destination rejection.
    await expect(
      applyResearch(
        {
          ...payload,
          promptWrites: [{ path: ".agents/swarms/workspace.yaml", text: "bad" }],
          workspaceId: "wks-1",
        },
        fixture.ctx,
      ),
    ).rejects.toThrow(/referenced prompt file/i);

    // 4. Mid-write race (no rollback) -> error lists created file + failing file, leaves YAML & sessions untouched; re-Apply succeeds!
    let writeCount = 0;
    writeProjectFileInterceptor = async (real, root, file, contents, overwrite) => {
      writeCount += 1;
      if (writeCount === 2) {
        // External writer creates conflicting content after file #1 (anchor.md) was already created on disk!
        await writeFile(join(root, file), "RACE CONFLICT");
      }
      return real(root, file, contents, overwrite);
    };

    let raceError: unknown;
    try {
      await applyResearch({ ...payload, workspaceId: "wks-1" }, fixture.ctx);
    } catch (error) {
      raceError = error;
    } finally {
      writeProjectFileInterceptor = null;
    }
    expect(String(raceError)).toContain(commonRolePath);
    expect(String(raceError)).toContain(`Already created:\n${anchorPath}`);
    // No rollback of already-created anchor.md; zero YAML & zero member sessions created.
    expect(await readFile(join(fixture.root, anchorPath), "utf8")).toBe("Anchor role prompt");
    expect(existsSync(join(fixture.root, ".agents", "swarms"))).toBe(false);
    expect(fixture.creates).toEqual([]);

    // Resolve the external conflict to matching content (or remove it); anchor.md ALREADY exists with identical content.
    await rm(join(fixture.root, commonRolePath));
    // Re-Apply the exact same draft -> identical anchor.md is not a conflict, creates remaining files + YAML + idle sessions (zero tasks sent).
    const applied = await applyResearch({ ...payload, workspaceId: "wks-1" }, fixture.ctx);
    expect(applied.emptyPromptRoles).toEqual([]);
    expect(await readFile(join(fixture.root, anchorPath), "utf8")).toBe("Anchor role prompt");
    expect(await readFile(join(fixture.root, commonRolePath), "utf8")).toBe("Common-role prompt");
    expect(await readFile(join(fixture.root, sharedCommonPath), "utf8")).toBe("Shared _common instructions");
    expect(existsSync(applied.file)).toBe(true);
    expect(fixture.creates).toHaveLength(2);
    expect(fixture.sends).toEqual([]);

    // Passing promptWrites against an already-saved swarm fails.
    await expect(applyResearch({ ...payload, workspaceId: "wks-1" }, fixture.ctx)).rejects.toThrow(
      /creating a new swarm/i,
    );

    // UTF-8 byte guard on researchApplyRpc rejects multibyte prompts exceeding 512 KiB even when char count < 512 KiB.
    const oversizedUtf8 = "中".repeat(200_000); // 200k chars = 600k UTF-8 bytes > 512 KiB
    expect(oversizedUtf8.length).toBeLessThan(512 * 1024);
    expect(
      researchApplyRpc.input.safeParse({
        ...payload,
        workspaceId: "wks-1",
        promptWrites: [{ path: anchorPath, text: oversizedUtf8 }],
      }).success,
    ).toBe(false);
  });
});

describe("TASK-042 Steward polling, context and adoption", () => {
  it("polls without waiting on the Steward or archiving it, so Apply runs concurrently", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace Alpha" });
    const harness = makeDrafterHarness(fixture);
    let waits = 0;
    const prevAgents = harness.ctx.paseo.agents;
    (harness.ctx.paseo as unknown as Record<string, unknown>).agents = {
      ...prevAgents,
      ref: (agentId: string) => ({ ...prevAgents.ref(agentId), waitForFinish: async () => { waits += 1; return new Promise(() => {}); } }),
    };

    const started = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Concurrent apply", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    await submitDraft(harness, started.agentId, CLEAN_DRAFT);
    const [first, second] = await Promise.all([
      swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, harness.ctx),
      swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, harness.ctx),
    ]);
    expect(first).toEqual(second);
    expect(first.status).toBe("done");
    expect(waits).toBe(0);
    expect(fixture.agents.find(a => a.id === started.agentId)?.archivedAt).toBeNull();
    expect(fixture.workspaceArchives).toEqual([]);
  });

  it("truncates a large Project model guide in the Steward context", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace Alpha" });
    const harness = makeDrafterHarness(fixture);

    await mkdir(join(fixture.root, ".agents", "swarm-knowledge"), { recursive: true });
    await writeFile(
      join(fixture.root, ".agents", "swarm-knowledge", "models.yaml"),
      [
        "version: 3",
        "staleAfterDays: 90",
        "entries:",
        "  - modelId: big-model",
        "    vendor: TestVendor",
        "    routes:",
        "      - provider: test",
        "        model: m",
        "    strengths: [coding]",
        "    weaknesses: []",
        `    notes: "${"n".repeat(70_000)}"`,
        "    costTier: { value: 2, basis: inferred }",
        "    speedTier: { value: 3, basis: inferred }",
        "    sources: []",
        "    verifiedAt: 2026-12-01",
        "",
      ].join("\n"),
    );

    const started = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Large guide test", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    const result = await stewardTool(harness, started.agentId, STEWARD_CONTEXT_TOOL).execute({}, { agent: { id: started.agentId, workspaceId: "wks-1" } } as never);
    expect(result.isError).toBeFalsy();
    const context = JSON.parse(result.text!) as { mode: string; taskBrief: string; modelGuide: string; hostCatalog: unknown };
    expect(context.mode).toBe("drafting");
    expect(context.taskBrief).toBe("Large guide test");
    expect(context.modelGuide).toContain("big-model");
    expect(context.modelGuide.endsWith("\n(truncated)")).toBe(true);
    expect(context.modelGuide.length).toBeLessThan(33 * 1024);
    expect(JSON.stringify(context.hostCatalog)).toContain('"provider":"other"');
  });

  it("binds a Workspace Steward to the swarm created by Apply", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace Alpha" });
    const harness = makeDrafterHarness(fixture);
    const started = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Adopt in workspace", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    await submitDraft(harness, started.agentId, CLEAN_DRAFT);

    const applied = await applyResearch({ ...editorPayload("team-1", "Workspace Alpha"), workspaceId: "wks-1", stewardAgentId: started.agentId }, harness.ctx);
    expect(applied.warnings ?? []).not.toContain("steward-not-adopted");
    expect(applied.workspaceId).toBe("wks-1");
    const runtime = JSON.parse(await readFile(join(fixture.root, ".agents", ".runtime", "paseo-agent-swarm", "team-1.json"), "utf8")) as { steward?: { agentId: string } };
    expect(runtime.steward).toEqual({ agentId: started.agentId });
    expect(fixture.agents.find(a => a.id === started.agentId)?.archivedAt).toBeNull();
    expect((fixture.agents.find(a => a.id === started.agentId) as unknown as { metadata: Record<string, unknown> }).metadata[STEWARD_OF_KEY]).toBe("team-1");

    // After adoption the Steward switches to proposing changes.
    const submitAgain = await submitDraft(harness, started.agentId, CLEAN_DRAFT);
    expect(submitAgain.isError).toBe(true);
    expect(submitAgain.text).toContain(STEWARD_PROPOSE_CHANGE_TOOL);
  });

  it("adopts a project Steward's temporary Workspace as the swarm Workspace and leaves later drafts free", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    const harness = makeDrafterHarness(fixture);
    const projectId = fixture.projects[0]!.id;
    const started = await startSwarmDraft(
      { projectId, goal: "Adopt temporary workspace", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    const tempId = harness.createdWorkspaces[0]!.id;
    await submitDraft(harness, started.agentId, CLEAN_DRAFT);

    const applied = await applyResearch({ ...editorPayload("team-1", "Research Alpha"), projectId, stewardAgentId: started.agentId }, harness.ctx);
    expect(applied.workspaceId).toBe(tempId);
    expect(applied.warnings ?? []).not.toContain("steward-not-adopted");
    const workspace = fixture.workspaces.find(w => w.id === tempId) as unknown as { title: string; metadata?: Record<string, unknown>; archivingAt: string | null };
    expect(workspace.title).toBe("Research Alpha");
    expect(workspace.metadata?.[DRAFTER_LABEL]).toBeUndefined();
    expect(workspace.archivingAt).toBeNull();
    expect(fixture.workspaceArchives).toEqual([]);

    // The adopted Steward is no longer a pending draft for the Project.
    expect(await swarmDraftStatus({ projectId }, harness.ctx)).toEqual({ status: "idle" });
    const next = await startSwarmDraft({ projectId, goal: "Another swarm", launch: { provider: "test", model: "m" } }, harness.ctx);
    expect(next.warnings).toEqual([]);
    expect(fixture.agents.find(a => a.id === started.agentId)?.archivedAt).toBeNull();
  });
});
