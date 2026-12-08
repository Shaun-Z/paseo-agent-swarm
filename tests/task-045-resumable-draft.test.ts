import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import {
  addEditorRole,
  createTeamEditorDraft,
  fillTeamEditorDraft,
  serializeTeamEditorDraft,
  updateEditorRole,
} from "../client/team-editor-draft";
import {
  CreateDraftRecordSchema,
  CreateDraftStateSchema,
  researchCreateDraftClearRpc,
  researchCreateDraftListRpc,
  researchCreateDraftReadRpc,
  researchCreateDraftWriteRpc,
} from "../shared/create-draft";
import { DRAFTER_LABEL } from "../shared/swarm-draft";
import { serializeTeamConfig } from "../server/team-config";
import {
  CREATE_DRAFT_DIRECTORY,
  MAX_CREATE_DRAFT_BYTES,
  createDraftFile,
} from "../server/create-draft-store";
import {
  clearCreateDraft,
  listCreateDrafts,
  readCreateDraft,
  writeCreateDraft,
} from "../server/create-drafts";
import { applyResearch } from "../server/research-team";
import { startSwarmDraft, swarmDraftContext, swarmDraftStatus } from "../server/swarm-draft";
import { en, ja, ko, zh } from "../shared/messages";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function makeIncompleteDraft(workspace = "", id = "") {
  const base = createTeamEditorDraft(
    {
      version: 2,
      id,
      workspace,
      goal: "Draft brief\nLine 2",
      commonPromptFiles: [],
      roles: [],
      members: [],
      orchestratorMemberId: "",
    },
    {},
    false,
    true,
  );
  const withRole = addEditorRole(base);
  const roleRowKey = withRole.roles[0]!.rowKey;
  return updateEditorRole(withRole, roleRowKey, {
    id: "-invalid role id!",
    name: "",
    promptFiles: ["../outside.md"],
  });
}

describe("TASK-045 Server create-draft store, RPC handlers, and listing", () => {
  it("persists incomplete drafts & pendingDrafter per target under .agents/.runtime, preserves dot-only blankness, and avoids root .gitignore", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    f.addWorkspace({ id: "wks-1", title: "Alpha" });

    // 1. Round-trips incomplete/invalid fields, step, and pendingDrafter across workspace and project targets.
    const wsDraft = makeIncompleteDraft("Alpha", "bad team id!");
    const wsState = CreateDraftStateSchema.parse({
      draft: {
        ...wsDraft,
        members: [{
          id: "",
          roleId: "-invalid role id!",
          rowKey: 1,
          launchSnapshot: { provider: "", model: "" },
          roleRowKey: wsDraft.roles[0]!.rowKey,
          saved: false,
        }],
        nextRowKey: 2,
      },
      step: "members",
      pendingDrafter: "drafter-agent-1",
    });

    expect(researchCreateDraftWriteRpc.input.safeParse({ workspaceId: "wks-1", state: wsState }).success).toBe(true);
    expect(await writeCreateDraft({ workspaceId: "wks-1", state: wsState }, f.ctx)).toEqual({ saved: true });
    expect(await readCreateDraft({ workspaceId: "wks-1" }, f.ctx)).toEqual({ state: wsState });
    expect(researchCreateDraftReadRpc.input.safeParse({ workspaceId: "wks-1" }).success).toBe(true);

    // Project-level draft stored separately by target hash without overwriting workspace-level draft.
    const projTarget = { projectId: f.projects[0]!.id };
    const filled = fillTeamEditorDraft(
      createTeamEditorDraft(
        {
          version: 2, id: "proj-draft", workspace: "Planned WS", goal: "",
          commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "",
        },
        {},
        false,
        true,
      ),
      {
        roles: [{ id: "anchor", name: "Anchor", promptText: "Lead project." }],
        members: [{ id: "anchor-1", roleId: "anchor", launch: { provider: "test", model: "m" } }],
        orchestratorMemberId: "anchor-1",
        rationale: "From workspace.",
      },
    );
    const projState = CreateDraftStateSchema.parse({ draft: filled, step: "review", pendingDrafter: null });
    expect(await writeCreateDraft({ ...projTarget, state: projState }, f.ctx)).toEqual({ saved: true });

    // Both drafts coexist cleanly and neither creates a swarm definition or touches root .gitignore.
    expect(await readCreateDraft({ workspaceId: "wks-1" }, f.ctx)).toEqual({ state: wsState });
    expect(await readCreateDraft(projTarget, f.ctx)).toEqual({ state: projState });
    expect(existsSync(join(f.root, ".agents", "swarms"))).toBe(false);
    expect(existsSync(join(f.root, ".gitignore"))).toBe(false);
    expect(await readFile(join(f.root, CREATE_DRAFT_DIRECTORY, ".gitignore"), "utf8")).toBe("*\n");

    // Stored under hashed target path and never flips blank project root into non-blank (shallow dotfile rule intact).
    const expectedWsFile = `${CREATE_DRAFT_DIRECTORY}/${createHash("sha256").update("workspace:wks-1").digest("hex")}.json`;
    expect(createDraftFile({ workspaceId: "wks-1" })).toBe(expectedWsFile);
    expect(existsSync(join(f.root, expectedWsFile))).toBe(true);
    // (Remove default prompts/ seeded by createServerFixture to verify .agents/ store leaves blank root blank.)
    const { rm } = await import("node:fs/promises");
    await rm(join(f.root, "prompts"), { recursive: true, force: true });
    expect(await swarmDraftContext({ workspaceId: "wks-1" }, f.ctx)).toEqual({ briefRequired: true });

    // listCreateDrafts returns both Workspace and Project drafts newest-first, ignoring archived workspaces.
    const archWs = f.addWorkspace({ id: "wks-arch", title: "ArchivedWS" });
    await writeCreateDraft({
      workspaceId: "wks-arch",
      state: { draft: makeIncompleteDraft("ArchivedWS", "arch-draft"), step: "team", pendingDrafter: null },
    }, f.ctx);
    archWs.archivingAt = new Date().toISOString();
    const listed = await listCreateDrafts({}, f.ctx);
    expect(researchCreateDraftListRpc.output.safeParse(listed).success).toBe(true);
    expect(listed.warnings).toEqual([]);
    expect(listed.staleDrafts.map(item => item.workspaceId)).toEqual(["wks-arch"]);
    expect(listed.drafts.map(item => item.teamId).sort()).toEqual(["bad team id!", "proj-draft"].sort());
    expect(listed.drafts.find(item => "projectId" in item.target)).toMatchObject({
      projectId: f.projects[0]!.id,
      projectName: "Demo",
      workspace: "Planned WS",
      teamId: "proj-draft",
    });

    // Clear removes target draft without affecting the other target.
    expect(researchCreateDraftClearRpc.input.safeParse({ workspaceId: "wks-1" }).success).toBe(true);
    await clearCreateDraft({ workspaceId: "wks-1" }, f.ctx);
    expect(await readCreateDraft({ workspaceId: "wks-1" }, f.ctx)).toEqual({ state: null });
    expect(await readCreateDraft(projTarget, f.ctx)).toEqual({ state: projState });
  });

  it("suppresses and cleans up drafts once a matching swarm definition exists, rejects saved definitions, and enforces 2 MiB + target integrity bounds", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    f.addWorkspace({ id: "wks-1", title: "Alpha" });

    // Saved definition cannot be stored as a create draft.
    const savedDraft = createTeamEditorDraft(teamFixture(), {}, false, true);
    await expect(writeCreateDraft({
      workspaceId: "wks-1",
      state: { draft: { ...savedDraft, hasSavedDefinition: true }, step: "team", pendingDrafter: null },
    }, f.ctx)).rejects.toThrow(/unfinished new swarm/i);

    // Oversized >2 MiB create draft rejected cleanly without leaving partial file.
    const oversizedDraft = makeIncompleteDraft("Alpha", "big-id");
    oversizedDraft.roles[0]!.promptText = "x".repeat(MAX_CREATE_DRAFT_BYTES + 100);
    await expect(writeCreateDraft({
      workspaceId: "wks-1",
      state: { draft: oversizedDraft, step: "roles", pendingDrafter: null },
    }, f.ctx)).rejects.toThrow(/exceeds 2 MiB/i);
    expect(existsSync(join(f.root, createDraftFile({ workspaceId: "wks-1" })))).toBe(false);

    // Persist an unfinished draft for Alpha (workspace:wks-1) and a separate project-level draft.
    const validState: ReturnType<typeof CreateDraftStateSchema.parse> = {
      draft: makeIncompleteDraft("Alpha", "alpha-team"),
      step: "team",
      pendingDrafter: "agent-draft-1",
    };
    await writeCreateDraft({ workspaceId: "wks-1", state: validState }, f.ctx);
    expect((await listCreateDrafts({}, f.ctx)).drafts.map(i => i.target)).toEqual([{ workspaceId: "wks-1" }]);

    // Writing a matching definition file on disk causes read, write, and list to suppress & remove the stale draft.
    await mkdir(join(f.root, ".agents", "swarms"), { recursive: true });
    const team = { ...teamFixture(), id: "alpha-team", workspace: "Alpha" };
    await writeFile(join(f.root, ".agents", "swarms", "alpha.yaml"), serializeTeamConfig("alpha.yaml", team));

    expect(await readCreateDraft({ workspaceId: "wks-1" }, f.ctx)).toEqual({ state: null });
    expect(existsSync(join(f.root, createDraftFile({ workspaceId: "wks-1" })))).toBe(false);

    // Re-creating and checking write/list suppression on disk definition.
    await writeFile(join(f.root, createDraftFile({ workspaceId: "wks-1" })), JSON.stringify({
      version: 1, target: { workspaceId: "wks-1" }, projectId: f.projects[0]!.id,
      updatedAt: new Date().toISOString(), state: validState,
    }) + "\n");
    expect(await writeCreateDraft({ workspaceId: "wks-1", state: validState }, f.ctx)).toEqual({ saved: false });
    expect(existsSync(join(f.root, createDraftFile({ workspaceId: "wks-1" })))).toBe(false);

    // Project-level draft matching saved workspace title ("Alpha") is suppressed & cleaned during listCreateDrafts.
    await writeFile(join(f.root, createDraftFile({ projectId: f.projects[0]!.id })), JSON.stringify({
      version: 1, target: { projectId: f.projects[0]!.id }, projectId: f.projects[0]!.id,
      updatedAt: new Date().toISOString(),
      state: { ...validState, draft: { ...validState.draft, workspace: "Alpha", id: "alpha-team" } },
    }) + "\n");
    expect(await listCreateDrafts({}, f.ctx)).toEqual({ drafts: [], staleDrafts: [], warnings: [] });
    expect(existsSync(join(f.root, createDraftFile({ projectId: f.projects[0]!.id })))).toBe(false);

    // Regression (#179): duplicate Team ID ("alpha-team") or edited draft.workspace ("Alpha") on a DIFFERENT target is preserved so users can repair it.
    const wksOther = { workspaceId: "wks-other-1" };
    f.addWorkspace({ id: "wks-other-1", title: "BetaOther" });
    const dupOnOtherWs = {
      ...validState,
      draft: makeIncompleteDraft("Alpha", "alpha-team"),
    };
    expect(await writeCreateDraft({ ...wksOther, state: dupOnOtherWs }, f.ctx)).toEqual({ saved: true });
    expect(await readCreateDraft(wksOther, f.ctx)).toEqual({ state: dupOnOtherWs });

    const dupOnProjectDiffWs = {
      ...validState,
      draft: makeIncompleteDraft("DeltaUnique", "alpha-team"),
    };
    expect(await writeCreateDraft({ projectId: f.projects[0]!.id, state: dupOnProjectDiffWs }, f.ctx)).toEqual({ saved: true });
    expect(await readCreateDraft({ projectId: f.projects[0]!.id }, f.ctx)).toEqual({ state: dupOnProjectDiffWs });
    expect((await listCreateDrafts({}, f.ctx)).drafts.map(i => i.workspace).sort()).toEqual(["BetaOther", "DeltaUnique"]);

    await clearCreateDraft(wksOther, f.ctx);
    await clearCreateDraft({ projectId: f.projects[0]!.id }, f.ctx);

    // Tampered target/projectId fails cleanly on both read and write, and symlinked draft file is refused by projectFileInfo.
    const wks2 = { workspaceId: "wks-2" };
    f.addWorkspace({ id: "wks-2", title: "Beta" });
    await writeFile(join(f.root, createDraftFile(wks2)), JSON.stringify({
      version: 1, target: { workspaceId: "wks-other" }, projectId: f.projects[0]!.id,
      updatedAt: new Date().toISOString(), state: { ...validState, draft: makeIncompleteDraft("Beta", "beta") },
    }) + "\n");
    const tamperedMsg = await readCreateDraft(wks2, f.ctx).catch(err => err instanceof Error ? err.message : String(err));
    expect(tamperedMsg).toMatch(/different target/i);
    expect(tamperedMsg).toContain(createDraftFile(wks2));
    const tamperedWriteMsg = await writeCreateDraft({ ...wks2, state: validState }, f.ctx).catch(err => err instanceof Error ? err.message : String(err));
    expect(tamperedWriteMsg).toMatch(/different target/i);
    expect(tamperedWriteMsg).toContain(createDraftFile(wks2));

    const wks3 = { workspaceId: "wks-3" };
    f.addWorkspace({ id: "wks-3", title: "Gamma" });
    const ext = join(f.root, "ext.json");
    await writeFile(ext, "{}\n");
    await symlink(ext, join(f.root, createDraftFile(wks3)));
    const symlinkMsg = await readCreateDraft(wks3, f.ctx).catch(err => err instanceof Error ? err.message : String(err));
    expect(symlinkMsg).toMatch(/Cannot read saved create draft/i);
    expect(symlinkMsg).toContain(createDraftFile(wks3));
  });

  it("isolates corrupt or oversized records and unreadable Project directories without deleting them, reports path warnings, blocks draft.start before side effects, and deletes only on explicit clear", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    f.addWorkspace({ id: "wks-good", title: "GoodWS" });
    f.addWorkspace({ id: "wks-corrupt", title: "CorruptWS" });
    f.addWorkspace({ id: "wks-huge", title: "HugeWS" });

    const goodState = { draft: makeIncompleteDraft("GoodWS", "good-team"), step: "roles" as const, pendingDrafter: null };
    await writeCreateDraft({ workspaceId: "wks-good", state: goodState }, f.ctx);

    // Corrupt JSON on wks-corrupt, even alongside a matching saved definition file (must NOT be silently deleted on write!).
    const corruptRel = createDraftFile({ workspaceId: "wks-corrupt" });
    const corruptAbs = join(f.root, corruptRel);
    const corruptRaw = "{broken_json_bytes\n";
    await writeFile(corruptAbs, corruptRaw);
    await mkdir(join(f.root, ".agents", "swarms"), { recursive: true });
    await writeFile(
      join(f.root, ".agents", "swarms", "corruptws.yaml"),
      serializeTeamConfig("corruptws.yaml", { ...teamFixture(), id: "corruptws-team", workspace: "CorruptWS" }),
    );

    // Oversized > 2 MiB file directly on disk on wks-huge.
    const hugeRel = createDraftFile({ workspaceId: "wks-huge" });
    const hugeAbs = join(f.root, hugeRel);
    await writeFile(hugeAbs, "x".repeat(MAX_CREATE_DRAFT_BYTES + 16));

    // Additional valid project (prj_2) and an unreadable CREATE_DRAFT_DIRECTORY (prj_3 symlinked dir).
    const root2 = await f.addProject("prj_2");
    cleanups.push(() => rm(root2, { recursive: true, force: true }));
    f.addWorkspace({ id: "wks-p2", projectId: "prj_2", title: "Project2WS" });
    await writeCreateDraft({ workspaceId: "wks-p2", state: { draft: makeIncompleteDraft("Project2WS", "p2-team"), step: "team", pendingDrafter: null } }, f.ctx);

    const root3 = await f.addProject("prj_3");
    cleanups.push(() => rm(root3, { recursive: true, force: true }));
    await mkdir(join(root3, ".agents", ".runtime", "paseo-agent-swarm"), { recursive: true });
    const outsideDir = join(f.root, "outside-drafts");
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, join(root3, CREATE_DRAFT_DIRECTORY));

    // listCreateDrafts returns valid drafts from prj_1 and prj_2 plus isolated warnings with runtime paths.
    const listed = await listCreateDrafts({}, f.ctx);
    expect(researchCreateDraftListRpc.output.safeParse(listed).success).toBe(true);
    expect(listed.drafts.map(item => item.teamId).sort()).toEqual(["good-team", "p2-team"]);
    expect(listed.warnings.map(w => w.projectId).sort()).toEqual(["prj_1", "prj_1", "prj_3"]);
    expect(listed.warnings.some(w => w.projectId === "prj_1" && w.path === corruptRel)).toBe(true);
    expect(listed.warnings.some(w => w.projectId === "prj_1" && w.path === hugeRel)).toBe(true);
    expect(listed.warnings.some(w => w.projectId === "prj_3" && w.path === CREATE_DRAFT_DIRECTORY)).toBe(true);

    // Corrupt & oversized files remain intact on disk.
    expect(await readFile(corruptAbs, "utf8")).toBe(corruptRaw);
    expect(existsSync(hugeAbs)).toBe(true);

    // readCreateDraft and writeCreateDraft both reject with runtime path and preserve bytes (even though CorruptWS definition exists!).
    const readErr = await readCreateDraft({ workspaceId: "wks-corrupt" }, f.ctx).catch(err => err instanceof Error ? err.message : String(err));
    expect(readErr).toContain(corruptRel);
    const writeErr = await writeCreateDraft({
      workspaceId: "wks-corrupt",
      state: { draft: makeIncompleteDraft("CorruptWS", "overwrite-attempt"), step: "team", pendingDrafter: null },
    }, f.ctx).catch(err => err instanceof Error ? err.message : String(err));
    expect(writeErr).toContain(corruptRel);
    expect(await readFile(corruptAbs, "utf8")).toBe(corruptRaw);

    // Valid draft on wks-good remains readable and unaffected.
    expect(await readCreateDraft({ workspaceId: "wks-good" }, f.ctx)).toEqual({ state: goodState });

    // startSwarmDraft rejects an unreadable/corrupt saved target BEFORE provider snapshot or Workspace/agent creation.
    const providerSnapshotSpy = vi.fn();
    const baseSnapshot = f.ctx.paseo.providers.snapshot.bind(f.ctx.paseo.providers);
    f.ctx.paseo.providers.snapshot = async () => {
      providerSnapshotSpy();
      return baseSnapshot();
    };
    const beforeCreates = f.creates.length;
    const beforeWorkspaces = f.workspaces.length;
    const startErr = await startSwarmDraft({
      workspaceId: "wks-huge",
      goal: "Inspect project.",
      launch: { provider: "test", model: "m" },
    }, f.ctx).catch(err => err instanceof Error ? err.message : String(err));
    expect(startErr).toContain(hugeRel);
    const startCorruptErr = await startSwarmDraft({
      workspaceId: "wks-corrupt",
      goal: "Inspect project.",
      launch: { provider: "test", model: "m" },
    }, f.ctx).catch(err => err instanceof Error ? err.message : String(err));
    expect(startCorruptErr).toContain(corruptRel);
    expect(providerSnapshotSpy).not.toHaveBeenCalled();
    expect(f.creates.length).toBe(beforeCreates);
    expect(f.workspaces.length).toBe(beforeWorkspaces);
    expect(existsSync(hugeAbs)).toBe(true);
    expect(await readFile(corruptAbs, "utf8")).toBe(corruptRaw);

    // Explicit clear deletes the corrupt and oversized files cleanly, leaving remaining drafts intact.
    await clearCreateDraft({ workspaceId: "wks-corrupt" }, f.ctx);
    await clearCreateDraft({ workspaceId: "wks-huge" }, f.ctx);
    expect(existsSync(corruptAbs)).toBe(false);
    expect(existsSync(hugeAbs)).toBe(false);
    const afterClear = await listCreateDrafts({}, f.ctx);
    expect(afterClear.drafts.map(item => item.teamId).sort()).toEqual(["good-team", "p2-team"]);
    expect(afterClear.warnings.map(w => w.projectId)).toEqual(["prj_3"]);
  });

  it("registers all 4 create-draft RPCs, keeps localStorage unused, and clears both project and workspace drafts on Apply", async () => {
    const handled = new Set<string>();
    const cleanup = contribute({
      handle: vi.fn((rpc: { name: string }) => { handled.add(rpc.name); }),
      addHook: vi.fn(),
      registerSettings: vi.fn(),
    } as never);
    try {
      for (const name of [
        "research.create-draft.read",
        "research.create-draft.write",
        "research.create-draft.clear",
        "research.create-draft.list",
      ]) {
        expect(handled.has(name), name).toBe(true);
      }
    } finally {
      await cleanup?.();
    }

    for (const rel of [
      "../client/useCreateDraft.ts",
      "../client/CreateDraftBadge.tsx",
      "../client/TeamScreen.tsx",
      "../client/ResearchTeam.tsx",
      "../client/SwarmDrafter.tsx",
    ]) {
      expect(readFileSync(resolve(__dirname, rel), "utf8")).not.toContain("localStorage");
    }

    for (const resource of [en, ko, ja, zh]) {
      expect(Object.keys(resource.createDraft).sort()).toEqual(Object.keys(en.createDraft).sort());
    }
    expect(en.createDraft.badge).toBe("Configuring swarm");
    expect(zh.createDraft.badge).toBe("配置中");

    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    f.addWorkspace({ id: "wks-1", title: "Workspace Alpha" });
    const filled = fillTeamEditorDraft(
      createTeamEditorDraft(
        {
          version: 2, id: "applied-team", workspace: "Workspace Alpha", goal: "Apply cleanup check",
          commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "",
        },
        {}, false, true,
      ),
      {
        roles: [{ id: "anchor", name: "Anchor", promptText: "Coordinate work." }],
        members: [{ id: "anchor-1", roleId: "anchor", launch: { provider: "test", model: "m" } }],
        orchestratorMemberId: "anchor-1",
        rationale: "Minimal.",
      },
    );
    const state = { draft: filled, step: "review" as const, pendingDrafter: null };
    await writeCreateDraft({ workspaceId: "wks-1", state }, f.ctx);
    await writeCreateDraft({ projectId: f.projects[0]!.id, state }, f.ctx);

    await applyResearch({ ...serializeTeamEditorDraft(filled), workspaceId: "wks-1" }, f.ctx);
    expect(await readCreateDraft({ workspaceId: "wks-1" }, f.ctx)).toEqual({ state: null });
    expect(await readCreateDraft({ projectId: f.projects[0]!.id }, f.ctx)).toEqual({ state: null });
    expect(await listCreateDrafts({}, f.ctx)).toEqual({ drafts: [], staleDrafts: [], warnings: [] });
  });

  it("persists completed drafterResult inside create-draft across unmount/retry and clears it on clearCreateDraft", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    f.addWorkspace({ id: "wks-1", title: "Alpha" });

    const baseAgents = f.ctx.paseo.agents;
    const baseWorkspaces = f.ctx.paseo.workspaces;
    let createCount = 0;
    const waitQueue = new Map<string, Array<Record<string, unknown>>>();

    (f.ctx.paseo as unknown as Record<string, unknown>).workspaces = {
      ...baseWorkspaces,
      ref: (wsId: string) => {
        const ref = baseWorkspaces.ref(wsId);
        return {
          ...ref,
          agents: {
            create: async (opts: Parameters<typeof ref.agents.create>[0]) => {
              createCount += 1;
              const created = await ref.agents.create(opts);
              const agent = f.agents.find(a => a.id === created.id)!;
              if (opts.metadata) (agent as unknown as { metadata?: Record<string, unknown> }).metadata = { ...opts.metadata };
              return created;
            },
          },
        };
      },
    };
    (f.ctx.paseo as unknown as Record<string, unknown>).agents = {
      ...baseAgents,
      ref: (id: string) => ({
        ...baseAgents.ref(id),
        waitForFinish: async () => waitQueue.get(id)?.shift() ?? { status: "timeout" },
      }),
    };

    const started = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Unmount replay", launch: { provider: "test", model: "m" } },
      f.ctx,
    );
    const initialDraft = makeIncompleteDraft("Alpha", "replay-team");
    const savedState = CreateDraftStateSchema.parse({ draft: initialDraft, step: "team", pendingDrafter: started.agentId });
    await writeCreateDraft({ workspaceId: "wks-1", state: savedState }, f.ctx);

    // 1. Original session fails with unsupported output_schema -> transparently retries once -> successor finishes cleanly.
    const validOutput = {
      roles: [{ id: "anchor", name: "Anchor", promptText: "Lead." }],
      members: [{ id: "anchor-1", roleId: "anchor", launch: { provider: "test", model: "m" } }],
      orchestratorMemberId: "anchor-1",
      rationale: "Recovered after unmount.",
    };
    waitQueue.set(started.agentId, [{ status: "error", error: "Provider does not support prompt.output_schema" }]);
    const retryPoll = await swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, f.ctx);
    expect(retryPoll.status).toBe("running");
    expect(createCount).toBe(2);
    const replacementId = retryPoll.agentId!;

    waitQueue.set(replacementId, [{ status: "finished", lastMessage: JSON.stringify(validOutput) }]);
    const donePoll = await swarmDraftStatus({ workspaceId: "wks-1", agentId: replacementId }, f.ctx);
    expect(donePoll.status).toBe("done");
    expect(donePoll.draft).toEqual(validOutput);

    // Public readCreateDraft returns clean state without exposing drafterResult; writeCreateDraft retains drafterResult.
    const publicRead = await readCreateDraft({ workspaceId: "wks-1" }, f.ctx);
    expect(publicRead).toEqual({ state: savedState });
    await writeCreateDraft({
      workspaceId: "wks-1",
      state: { ...savedState, draft: { ...savedState.draft, goal: "Edited while unmounted" } },
    }, f.ctx);

    const diskRecord = CreateDraftRecordSchema.parse(JSON.parse(await readFile(join(f.root, createDraftFile({ workspaceId: "wks-1" })), "utf8")));
    expect(diskRecord.drafterResult?.agentId).toBe(replacementId);
    expect(diskRecord.drafterResult?.predecessor).toBe(started.agentId);

    // Explicit reopened status poll against EITHER replacementId OR archived predecessor replays done result!
    const replaySuccessor = await swarmDraftStatus({ workspaceId: "wks-1", agentId: replacementId }, f.ctx);
    expect(replaySuccessor.status).toBe("done");
    expect(replaySuccessor.draft).toEqual(validOutput);
    const replayPredecessor = await swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, f.ctx);
    expect(replayPredecessor.status).toBe("done");
    expect(replayPredecessor.draft).toEqual(validOutput);
    expect(f.agents.find(a => a.labels[DRAFTER_LABEL] === "workspace:wks-1" && !a.archivedAt)).toBeUndefined();

    // Unrelated archived session does not replay someone else's result; clearing removes drafterResult completely.
    expect(await swarmDraftStatus({ workspaceId: "wks-1", agentId: "other-agent" }, f.ctx).catch(e => String(e))).toMatch(/does not belong/i);
    await clearCreateDraft({ workspaceId: "wks-1" }, f.ctx);
    expect(await swarmDraftStatus({ workspaceId: "wks-1", agentId: replacementId }, f.ctx)).toEqual({ status: "idle" });
  });
});
