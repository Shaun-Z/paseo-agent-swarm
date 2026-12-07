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

  it("starts a drafter in a user Workspace with exact launch settings, full prompt context, and zero disk writes", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const harness = makeDrafterHarness(fixture);

    await mkdir(join(fixture.root, ".agents", "swarm-knowledge"), { recursive: true });
    await writeFile(join(fixture.root, ".agents", "swarm-knowledge", "models.yaml"), [
      "version: 3",
      "entries:",
      "  - modelId: test-strong",
      "    vendor: test",
      "    strengths: [planning, coding]",
      "    weaknesses: []",
      "    sources:",
      "      - title: Model Spec",
      "        url: https://example.com/spec",
      "    verifiedAt: '2026-01-01'",
      "    costTier:",
      "      value: 2",
      "      basis: cited",
      "      sourceIndexes: [0]",
      "    speedTier:",
      "      value: 3",
      "      basis: cited",
      "      sourceIndexes: [0]",
      "    routes:",
      "      - provider: test",
      "        model: m",
      "",
    ].join("\n"));

    harness.setFeatures("test/m", {
      error: null,
      features: [{ id: "fast_mode", type: "toggle" }],
    });

    // Omit modeId intentionally to verify no automatic mode fallback/selection is injected.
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
    expect(created.title).toBe("Swarm drafter");
    expect(created.config).toEqual({ provider: "test/m", featureValues: { fast_mode: true } });
    expect(created.config.modeId).toBeUndefined();
    expect(created.labels).toEqual({ [DRAFTER_LABEL]: "workspace:wks-1" });
    expect(created.metadata).toEqual({
      [DRAFTER_TEMP_LABEL]: false,
      goal: "Build a research and verification swarm for TS plugins",
      drafterLaunch: JSON.stringify({ provider: "test", model: "m", featureValues: { fast_mode: true } }),
    });
    expect(created.outputSchema).toBeTruthy();

    expect(created.prompt).toContain("Build a research and verification swarm for TS plugins");
    expect(created.prompt).toContain("Orchestrator");
    expect(created.prompt).toContain("Do not modify, create or delete any files");
    expect(created.prompt).toContain("test-strong");
    expect(created.prompt).toContain('"provider":"other"');

    // No team definition or runtime directory created by starting a draft.
    expect(existsSync(join(fixture.root, ".agents", "swarms"))).toBe(false);
    expect(existsSync(join(fixture.root, ".agents", "paseo-agent-swarm"))).toBe(false);
    expect(existsSync(join(fixture.root, ".agents", ".runtime"))).toBe(false);

    // Completing on a user Workspace NEVER archives the user Workspace.
    harness.setWaitResult(started.agentId, { status: "finished", lastMessage: JSON.stringify(CLEAN_DRAFT) });
    const done = await swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, harness.ctx);
    expect(done.status).toBe("done");
    expect(done.draft).toEqual(CLEAN_DRAFT);
    expect(done.launchIssues).toEqual([]);
    expect(fixture.agents.find(a => a.id === started.agentId)?.archivedAt).toBeTruthy();
    expect(fixture.workspaceArchives).toEqual([]);
    expect(fixture.workspaces.find(w => w.id === "wks-1")?.archivingAt).toBeNull();

    // Cancel on a user Workspace archives the drafter agent and NEVER the user Workspace.
    const toCancel = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "User workspace cancel negative check", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    const canceledUser = await cancelSwarmDraft({ workspaceId: "wks-1", agentId: toCancel.agentId }, harness.ctx);
    expect(canceledUser.warnings).toEqual([]);
    expect(fixture.agents.find(a => a.id === toCancel.agentId)?.archivedAt).toBeTruthy();
    expect(fixture.workspaceArchives).toEqual([]);
    expect(fixture.workspaces.find(w => w.id === "wks-1")?.archivingAt).toBeNull();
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

  it("manages project-level temporary 'Swarm drafter' Workspaces on create failure, done, error, cancel, and archive failure", async () => {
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

    // Reset agent create error and start a real project-level drafter.
    harness.failNextAgentCreate(null as unknown as Error);
    const first = await startSwarmDraft(
      { projectId: "prj_1", goal: "First project goal", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    const firstTempWs = harness.createdWorkspaces[1]!;
    expect(firstTempWs.title).toBe("Swarm drafter");
    expect(harness.createdAgents[0]?.metadata?.[DRAFTER_TEMP_LABEL]).toBe(true);

    // 2. Starting again replaces and archives the previous drafter + temporary Workspace.
    const second = await startSwarmDraft(
      { projectId: "prj_1", goal: "Replacement project goal", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    expect(fixture.agents.find(a => a.id === first.agentId)?.archivedAt).toBeTruthy();
    expect(fixture.workspaceArchives).toContain(firstTempWs.id);

    const secondTempWs = harness.createdWorkspaces[2]!;
    // 3. Running -> restorable by target label without passing agentId.
    const running = await swarmDraftStatus({ projectId: "prj_1" }, harness.ctx);
    expect(running).toEqual({ status: "running", pending: true, agentId: second.agentId, goal: "Replacement project goal" });

    // 4. Provider error archives both agent and temporary Workspace.
    harness.setWaitResult(second.agentId, { status: "error", error: "quota reached" });
    const errored = await swarmDraftStatus({ projectId: "prj_1", agentId: second.agentId }, harness.ctx);
    expect(errored.status).toBe("failed");
    expect(errored.errors?.[0]).toMatch(/provider error/i);
    expect(fixture.agents.find(a => a.id === second.agentId)?.archivedAt).toBeTruthy();
    expect(fixture.workspaceArchives).toContain(secondTempWs.id);

    // 5. Cancel archives pending drafter and temporary Workspace, surfacing a non-blocking hint if workspace archive fails.
    const third = await startSwarmDraft(
      { projectId: "prj_1", goal: "Cancel with archive failure", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    const thirdTempWs = harness.createdWorkspaces[3]!;
    fixture.failWorkspaceArchive(thirdTempWs.id);
    const canceled = await cancelSwarmDraft({ projectId: "prj_1" }, harness.ctx);
    expect(fixture.agents.find(a => a.id === third.agentId)?.archivedAt).toBeTruthy();
    expect(canceled.warnings).toHaveLength(1);
    expect(canceled.warnings[0]).toContain(thirdTempWs.id);
    expect((await swarmDraftStatus({ projectId: "prj_1" }, harness.ctx)).status).toBe("idle");
  });

  it("extracts fenced JSON fallback, handles permission pause vs invalid output/secrets, keeps invalid launches, and survives catalog failures", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const harness = makeDrafterHarness(fixture);

    // 1. Permission keeps drafter alive so user can answer and re-poll to fenced JSON success.
    const d1 = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Fenced JSON and permission resume", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    harness.setWaitResult(
      d1.agentId,
      { status: "permission" },
      {
        status: "finished",
        lastMessage: [
          "Here is the proposed swarm:",
          "```json",
          JSON.stringify({
            ...CLEAN_DRAFT,
            members: [
              CLEAN_DRAFT.members[0],
              { id: "builder-1", roleId: "builder", launch: { provider: "missing-prov", model: "x" } },
            ],
          }),
          "```",
          "Let me know what you think.",
        ].join("\n"),
      },
    );

    const perm = await swarmDraftStatus({ workspaceId: "wks-1" }, harness.ctx);
    expect(perm.status).toBe("failed");
    expect(perm.pending).toBe(true);
    expect(perm.errors?.[0]).toMatch(/permission/i);
    expect(fixture.agents.find(a => a.id === d1.agentId)?.archivedAt).toBeNull();

    // Re-poll after permission resolved -> extracts JSON from fence & retains invalid launch + reports launchIssues!
    const doneWithInvalidLaunch = await swarmDraftStatus({ workspaceId: "wks-1" }, harness.ctx);
    expect(doneWithInvalidLaunch.status).toBe("done");
    expect(doneWithInvalidLaunch.draft?.members[1]?.launch).toEqual({ provider: "missing-prov", model: "x" });
    expect(doneWithInvalidLaunch.launchIssues).toEqual([{ memberId: "builder-1", field: "provider" }]);
    expect(fixture.workspaceArchives).toEqual([]); // User workspace untouched.

    // 2. Catalog load error on completion does NOT fail or block draft result.
    const d2 = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Catalog failure resilience", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    harness.setWaitResult(d2.agentId, { status: "finished", lastMessage: JSON.stringify(CLEAN_DRAFT) });
    harness.failSnapshot(new Error("catalog timeout"));
    const doneNoCatalog = await swarmDraftStatus({ workspaceId: "wks-1", agentId: d2.agentId }, harness.ctx);
    harness.failSnapshot(null);
    expect(doneNoCatalog.status).toBe("done");
    expect(doneNoCatalog.draft).toEqual(CLEAN_DRAFT);
    expect(doneNoCatalog.launchIssues).toEqual([]);

    // 3. Rejects secrets (OpenAI-style key / GitHub token) and invalid relational outputs.
    for (const badPayload of [
      "not json at all",
      JSON.stringify({ ...CLEAN_DRAFT, orchestratorMemberId: "nobody" }),
      JSON.stringify({ ...CLEAN_DRAFT, rationale: "Uses sk-live1234567890abcdefghijklmnop secret" }),
      JSON.stringify({ ...CLEAN_DRAFT, commonPromptText: "token ghp_abcdefghijklmnopqrstuvwxyz1234567890" }),
    ]) {
      const next = await startSwarmDraft(
        { workspaceId: "wks-1", goal: "Reject bad output", launch: { provider: "test", model: "m" } },
        harness.ctx,
      );
      harness.setWaitResult(next.agentId, { status: "finished", lastMessage: badPayload });
      const failed = await swarmDraftStatus({ workspaceId: "wks-1", agentId: next.agentId }, harness.ctx);
      expect(failed.status).toBe("failed");
      expect(failed.draft).toBeUndefined();
      expect(failed.errors?.[0]).toMatch(/invalid JSON|possible secrets/i);
      expect(fixture.agents.find(a => a.id === next.agentId)?.archivedAt).toBeTruthy();
      expect(fixture.workspaceArchives).toEqual([]);
    }
  });

  it("injects zero swarm tools or prompts for drafter sessions on create or interactive reopen", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });

    // Even if a team definition existed and labels carried TEAM_LABEL/MEMBER_LABEL alongside DRAFTER_LABEL,
    // drafter sessions exit before swarm tool/env injection.
    const baseRequest = {
      agentId: "agent-draft",
      workspaceId: "wks-1",
      cwd: fixture.root,
      provider: "test",
      purpose: "interactive" as const,
      title: "Swarm drafter",
      background: false,
      metadata: {},
      mcpServers: {},
      tools: [],
      env: { EXISTING_ENV: "keep" },
      appendSystemPrompt: [],
    };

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
    expect(onCreate).toBeUndefined();

    // Reopen path: persisted agent carries DRAFTER_LABEL even if request.labels is omitted.
    fixture.addAgent({
      id: "agent-draft",
      workspaceId: "wks-1",
      labels: { [DRAFTER_LABEL]: "workspace:wks-1" },
    });
    const onReopen = await teamSessionEnvironment(
      {
        request: {
          ...baseRequest,
          reason: "resume",
          labels: {},
        },
      },
      fixture.ctx as Parameters<typeof teamSessionEnvironment>[1],
    );
    expect(onReopen).toBeUndefined();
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

describe("TASK-042 drafter lock-scope concurrency and model-guide truncation", () => {
  it("runs applyResearch without waiting for a blocked swarmDraftStatus poll", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace Alpha" });
    const harness = makeDrafterHarness(fixture);

    const started = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Concurrent apply", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );

    let enteredWait!: () => void;
    const inWait = new Promise<void>(resolve => { enteredWait = resolve; });
    let releaseWait!: (value: WaitResult) => void;
    const waitGate = new Promise<WaitResult>(resolve => { releaseWait = resolve; });

    const prevAgents = harness.ctx.paseo.agents;
    (harness.ctx.paseo as unknown as Record<string, unknown>).agents = {
      ...prevAgents,
      ref: (agentId: string) => {
        const ref = prevAgents.ref(agentId);
        if (agentId !== started.agentId) return ref;
        return {
          ...ref,
          waitForFinish: async () => {
            enteredWait();
            return waitGate;
          },
        };
      },
    };

    const pollPromise = swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, harness.ctx);
    await inWait;

    // applyResearch acquires withProjectWriteLock immediately while swarmDraftStatus waits outside the lock.
    const blank = createTeamEditorDraft(
      {
        version: 2,
        id: "team-1",
        workspace: "Workspace Alpha",
        goal: "Concurrent apply",
        commonPromptFiles: [],
        roles: [{ id: "r1", name: "R1", promptFiles: [] }],
        members: [{ id: "m1", roleId: "r1", launchSnapshot: { provider: "test", model: "m" } }],
        orchestratorMemberId: "m1",
      },
      {},
      false,
      true,
    );
    const filled = fillTeamEditorDraft(blank, CLEAN_DRAFT);
    const applied = await applyResearch({ ...serializeTeamEditorDraft(filled), workspaceId: "wks-1" }, harness.ctx);
    expect(existsSync(applied.file)).toBe(true);

    releaseWait({ status: "finished", lastMessage: JSON.stringify(CLEAN_DRAFT) });
    const pollResult = await pollPromise;
    expect(pollResult.status).toBe("done");
    expect(pollResult.draft).toEqual(CLEAN_DRAFT);
  });

  it("prevents double archiving on concurrent cancel + status poll and returns idle for stale polls", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    const harness = makeDrafterHarness(fixture);

    let agentArchives = 0;
    let workspaceArchives = 0;
    let enteredWait!: () => void;
    const inWait = new Promise<void>(resolve => { enteredWait = resolve; });
    let releaseWait!: (value: WaitResult) => void;
    const waitGate = new Promise<WaitResult>(resolve => { releaseWait = resolve; });

    const prevAgents = harness.ctx.paseo.agents;
    const prevWorkspaces = harness.ctx.paseo.workspaces;
    (harness.ctx.paseo as unknown as Record<string, unknown>).agents = {
      ...prevAgents,
      ref: (agentId: string) => {
        const ref = prevAgents.ref(agentId);
        return {
          ...ref,
          archive: async () => {
            agentArchives += 1;
            return ref.archive();
          },
          waitForFinish: async () => {
            enteredWait();
            return waitGate;
          },
        };
      },
    };
    (harness.ctx.paseo as unknown as Record<string, unknown>).workspaces = {
      ...prevWorkspaces,
      ref: (wsId: string) => {
        const ref = prevWorkspaces.ref(wsId);
        return {
          ...ref,
          archive: async () => {
            workspaceArchives += 1;
            return ref.archive();
          },
        };
      },
    };

    const started = await startSwarmDraft(
      { projectId: fixture.projects[0]!.id, goal: "Cancel race", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    const tempWsId = harness.createdWorkspaces[0]!.id;

    const pollPromise = swarmDraftStatus(
      { projectId: fixture.projects[0]!.id, agentId: started.agentId },
      harness.ctx,
    );
    await inWait;

    const cancelled = await cancelSwarmDraft(
      { projectId: fixture.projects[0]!.id, agentId: started.agentId },
      harness.ctx,
    );
    expect(cancelled).toEqual({ warnings: [] });
    expect(agentArchives).toBe(1);
    expect(workspaceArchives).toBe(1);
    expect(fixture.workspaceArchives).toEqual([tempWsId]);

    releaseWait({ status: "finished", lastMessage: JSON.stringify(CLEAN_DRAFT) });
    const stalePoll = await pollPromise;
    expect(stalePoll).toEqual({ status: "idle" });
    expect(agentArchives).toBe(1);
    expect(workspaceArchives).toBe(1);

    const followUp = await swarmDraftStatus({ projectId: fixture.projects[0]!.id }, harness.ctx);
    expect(followUp).toEqual({ status: "idle" });
  });

  it("appends (truncated) marker when serialized project model guide exceeds 64 KiB", async () => {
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

    await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Large guide test", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    const prompt = harness.createdAgents[0]?.prompt ?? "";
    expect(prompt).toContain("\n(truncated)");
  });

  it("finalizes parallel swarmDraftStatus polls once and aborts safely when ownership changes mid-wait", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    const harness = makeDrafterHarness(fixture);

    let agentArchives = 0;
    let workspaceArchives = 0;
    let enteredCount = 0;
    let bothEntered!: () => void;
    const allInWait = new Promise<void>(resolve => { bothEntered = resolve; });
    let releaseWait!: (value: WaitResult) => void;
    const waitGate = new Promise<WaitResult>(resolve => { releaseWait = resolve; });

    const prevAgents = harness.ctx.paseo.agents;
    const prevWorkspaces = harness.ctx.paseo.workspaces;
    (harness.ctx.paseo as unknown as Record<string, unknown>).agents = {
      ...prevAgents,
      ref: (agentId: string) => {
        const ref = prevAgents.ref(agentId);
        return {
          ...ref,
          archive: async () => {
            agentArchives += 1;
            return ref.archive();
          },
          waitForFinish: async () => {
            enteredCount += 1;
            if (enteredCount >= 2) bothEntered();
            return waitGate;
          },
        };
      },
    };
    (harness.ctx.paseo as unknown as Record<string, unknown>).workspaces = {
      ...prevWorkspaces,
      ref: (wsId: string) => {
        const ref = prevWorkspaces.ref(wsId);
        return {
          ...ref,
          archive: async () => {
            workspaceArchives += 1;
            return ref.archive();
          },
        };
      },
    };

    const started = await startSwarmDraft(
      { projectId: fixture.projects[0]!.id, goal: "Parallel poll test", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );

    const p1 = swarmDraftStatus({ projectId: fixture.projects[0]!.id, agentId: started.agentId }, harness.ctx);
    const p2 = swarmDraftStatus({ projectId: fixture.projects[0]!.id, agentId: started.agentId }, harness.ctx);
    await allInWait;

    releaseWait({ status: "finished", lastMessage: JSON.stringify(CLEAN_DRAFT) });
    const [r1, r2] = await Promise.all([p1, p2]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual(["done", "idle"]);
    expect(agentArchives).toBe(1);
    expect(workspaceArchives).toBe(1);

    // Ownership change mid-wait -> poll returns idle without archiving detached agent/workspace.
    let ownershipEntered!: () => void;
    const ownershipInWait = new Promise<void>(resolve => { ownershipEntered = resolve; });
    let releaseOwnershipWait!: (value: WaitResult) => void;
    const ownershipGate = new Promise<WaitResult>(resolve => { releaseOwnershipWait = resolve; });
    const currentAgents = harness.ctx.paseo.agents;
    (harness.ctx.paseo as unknown as Record<string, unknown>).agents = {
      ...currentAgents,
      ref: (agentId: string) => {
        const ref = currentAgents.ref(agentId);
        return {
          ...ref,
          waitForFinish: async () => {
            ownershipEntered();
            return ownershipGate;
          },
        };
      },
    };

    const started2 = await startSwarmDraft(
      { projectId: fixture.projects[0]!.id, goal: "Ownership detached", launch: { provider: "test", model: "m" } },
      harness.ctx,
    );
    const archivesBeforeDetach = agentArchives;
    const wsArchivesBeforeDetach = workspaceArchives;

    const detachedPoll = swarmDraftStatus({ projectId: fixture.projects[0]!.id, agentId: started2.agentId }, harness.ctx);
    await ownershipInWait;
    fixture.agents.find(a => a.id === started2.agentId)!.labels[DRAFTER_LABEL] = "other:detached";
    releaseOwnershipWait({ status: "finished", lastMessage: JSON.stringify(CLEAN_DRAFT) });
    await expect(detachedPoll).rejects.toThrow(/no longer belongs to the target/i);
    expect(agentArchives).toBe(archivesBeforeDetach);
    expect(workspaceArchives).toBe(wsArchivesBeforeDetach);
  });
});
