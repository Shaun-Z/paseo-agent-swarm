import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { createTeamEditorDraft } from "../client/team-editor-draft";
import { discardCreateDraft, listCreateDrafts, readCreateDraft, writeCreateDraft } from "../server/create-drafts";
import { MAX_CREATE_DRAFT_BYTES, createDraftFile } from "../server/create-draft-store";
import { applyResearch, withProjectWriteLock } from "../server/research-team";
import { startSwarmDraft, swarmDraftStatus } from "../server/swarm-draft";
import { serializeTeamConfig } from "../server/team-config";
import { researchCreateDraftDiscardRpc, researchCreateDraftListRpc } from "../shared/create-draft";
import { createServerFixture } from "./fixtures/team-server";
import { teamFixture } from "./fixtures/research";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function makeDraftFixture(
  fixture: Awaited<ReturnType<typeof createServerFixture>>,
) {
  const ctx = fixture.ctx;
  const baseWorkspaces = ctx.paseo.workspaces;
  const baseAgents = ctx.paseo.agents;
  const waitResults = new Map<string, { status: "error"; error?: string }>();
  let createError: Error | null = null;

  (ctx.paseo as unknown as Record<string, unknown>).workspaces = {
    ...baseWorkspaces,
    ref: (wsId: string) => {
      const ref = baseWorkspaces.ref(wsId);
      return {
        ...ref,
        agents: {
          create: async (opts: Parameters<typeof ref.agents.create>[0]) => {
            if (createError) {
              const err = createError;
              createError = null;
              throw err;
            }
            return ref.agents.create(opts);
          },
        },
      };
    },
  };

  (ctx.paseo as unknown as Record<string, unknown>).agents = {
    ...baseAgents,
    ref: (agentId: string) => ({
      ...baseAgents.ref(agentId),
      waitForFinish: async () => waitResults.get(agentId) ?? { status: "timeout" as const },
    }),
  };

  return {
    setCreateError(err: Error | null) {
      createError = err;
    },
    /** The Steward session stopped with this provider error. */
    setWaitError(agentId: string, error: string) {
      Object.assign(fixture.agents.find(agent => agent.id === agentId)!, { status: "error", lastError: error });
    },
  };
}

describe("TASK-047 1. Precise providerError redaction and 500-char single-line cap", () => {
  it("keeps ordinary prose visible while redacting explicit credential assignments, userinfo URLs, and proposalSecretIssues", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    f.addWorkspace({ id: "wks-1", title: "Alpha" });
    const h = makeDraftFixture(f);

    // 1. Prose mentioning token / api key stays visible and is flattened to one line.
    for (const prose of [
      "max token limit exceeded",
      "context length exceeds tokens",
      "invalid api key",
      "maxTokenLimit exceeded",
      "bearer token missing",
      "Bearer authentication required",
      "Request hit\nmax token limit exceeded on model",
    ]) {
      const started = await startSwarmDraft(
        { workspaceId: "wks-1", goal: "Check prose error", launch: { provider: "test", model: "m" } },
        f.ctx,
      );
      h.setWaitError(started.agentId, prose);
      const status = await swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, f.ctx);
      expect(status.status).toBe("failed");
      const msg = status.errors?.[0] ?? "";
      expect(msg).not.toMatch(/redacted/i);
      expect(msg).not.toMatch(/[\r\n]/);
      expect(msg).toContain(prose.replace(/\s+/g, " ").trim());
    }

    // 2. Start-time failure with prose preserves detail (single-line, capped at 500 chars), while explicit secrets redact cleanly.
    const longProse = `invalid api key\n${"B".repeat(600)}`;
    h.setCreateError(new Error(longProse));
    const startErr = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Start prose cap", launch: { provider: "test", model: "m" } },
      f.ctx,
    ).then(() => {
      throw new Error("Expected startSwarmDraft to reject");
    }, err => err instanceof Error ? err.message : String(err));
    const startLines = startErr.split("\n");
    expect(startLines).toHaveLength(2);
    expect(startLines[1]!.length).toBeLessThanOrEqual(500);
    expect(startLines[1]).toContain("invalid api key");
    expect(startLines[1]).not.toMatch(/redacted/i);

    // 3. Explicit credential assignments, userinfo URLs, and proposalSecretIssues hits are redacted as a whole.
    const leakedSamples = [
      "token=abc",
      "accessToken=abc",
      "clientSecret: secretxyz789",
      "api_key: sk-secret-value-1234",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "401: Bearer abc123def456ghij rejected",
      "401: Bearer  abc123def456ghij",
      "401: Bearer eyJhbGci.eyJzdWIi.c2ln",
      "Bearer eyJhbGciOiJIUzI1.payload123.sig_456",
      "https://alice:s3cr3tPass@proxy.example.com/v1/chat",
      `Bearer leaked ${"A".repeat(520)} sk-proj-abc12345678901234567890`,
      "Failed with ghp_abcdefghijklmnopqrstuvwxyz1234567890",
    ];
    for (const secretErr of leakedSamples) {
      const started = await startSwarmDraft(
        { workspaceId: "wks-1", goal: "Check redaction", launch: { provider: "test", model: "m" } },
        f.ctx,
      );
      h.setWaitError(started.agentId, secretErr);
      const status = await swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, f.ctx);
      expect(status.status).toBe("failed");
      const msg = status.errors?.[0] ?? "";
      expect(msg).toMatch(/redacted/i);
      expect(msg).not.toMatch(/[\r\n]/);
      expect(msg).not.toContain("abc123def456ghij");
      expect(msg).not.toContain("eyJzdWIi");
      expect(msg).not.toContain("payload123");
      expect(msg).not.toContain("abc123");
      expect(msg).not.toContain("s3cr3tPass");
      expect(msg).not.toContain("eyJhbGci");
      expect(msg).not.toContain("token=abc");
      expect(msg).not.toContain("accessToken=abc");
      expect(msg).not.toContain("secretxyz789");
      expect(msg).not.toContain("sk-proj-");
      expect(msg).not.toContain("ghp_");
    }
  });
});

describe("TASK-047 2. Lock-free listCreateDrafts and cleanup re-check under lock", () => {
  it("completes listCreateDrafts while a Project write lock is held and cleans up matching definitions safely", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);

    f.addWorkspace({ id: "wks-1", title: "Alpha" });
    f.addWorkspace({ id: "wks-2", title: "Beta" });

    const draft1 = createTeamEditorDraft({
      version: 2, id: "draft-alpha", workspace: "Alpha", goal: "Pending create",
      commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "",
    }, {}, false);
    await writeCreateDraft({
      workspaceId: "wks-1",
      state: { draft: draft1, step: "team", pendingDrafter: null },
    }, f.ctx);

    // Hold the Project write lock inside applyResearch on wks-2 via providersSnapshot gate.
    const gate = f.hold("providersSnapshot");
    const applyTeam = { ...teamFixture(), id: "beta-swarm", workspace: "Beta" };
    const pendingApply = applyResearch({ workspaceId: "wks-2", team: applyTeam, bindings: {} }, f.ctx);
    await gate.reached;

    let listedWhileLocked = false;
    const listed = await Promise.race([
      listCreateDrafts({}, f.ctx).then(res => {
        listedWhileLocked = true;
        return res;
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("listCreateDrafts blocked on Project write lock")), 250)),
    ]);

    expect(listedWhileLocked).toBe(true);
    expect(listed.drafts.map(d => d.teamId)).toEqual(["draft-alpha"]);

    gate.release();
    await pendingApply;

    // Cleanup still runs when a matching definition exists on disk, re-checked under the Project write lock.
    await mkdir(join(f.root, ".agents/swarms"), { recursive: true });
    await writeFile(join(f.root, ".agents/swarms/alpha.yaml"), serializeTeamConfig("alpha.yaml", { ...teamFixture(), id: "alpha-saved", workspace: "Alpha" }));

    // Race check: hold write lock before listCreateDrafts enters its cleanup lock; remove the definition under lock so re-check preserves the draft.
    let releaseLock!: () => void;
    let enteredLock!: () => void;
    const lockEntered = new Promise<void>(resolve => { enteredLock = resolve; });
    const lockWait = new Promise<void>(resolve => { releaseLock = resolve; });
    const lockHolder = withProjectWriteLock(f.root, async () => {
      enteredLock();
      await lockWait;
      await rm(join(f.root, ".agents/swarms/alpha.yaml"));
      await writeFile(
        join(f.root, createDraftFile({ workspaceId: "wks-1" })),
        JSON.stringify({
          version: 1,
          target: { workspaceId: "wks-1" },
          projectId: f.projects[0]!.id,
          updatedAt: new Date().toISOString(),
          state: { draft: draft1, step: "roles", pendingDrafter: null },
        }) + "\n",
      );
    });
    await lockEntered;

    const listDuringCleanupRace = listCreateDrafts({}, f.ctx);
    await new Promise(resolve => setTimeout(resolve, 20));
    releaseLock();
    await lockHolder;

    const rechecked = await listDuringCleanupRace;
    expect(rechecked.drafts.map(d => d.teamId)).toEqual(["draft-alpha"]);
    expect(existsSync(join(f.root, createDraftFile({ workspaceId: "wks-1" })))).toBe(true);

    // When definition genuinely exists when cleanup acquires the lock, it clears the stale draft.
    await writeFile(join(f.root, ".agents/swarms/alpha.yaml"), serializeTeamConfig("alpha.yaml", { ...teamFixture(), id: "alpha-saved", workspace: "Alpha" }));
    const afterDef = await listCreateDrafts({}, f.ctx);
    expect(afterDef.drafts).toEqual([]);
    expect(existsSync(join(f.root, createDraftFile({ workspaceId: "wks-1" })))).toBe(false);
  });
});

describe("TASK-047 3. Stale drafts listing, safe Discard, and corrupt-record coexistence", () => {
  it("lists archived/missing Workspace drafts as stale without auto-deleting, rejects Discard if target returns active, deletes only the targeted stale draft, and keeps corrupt isolation intact", async () => {
    const handled = new Set<string>();
    const cleanupRpc = contribute({
      handle: vi.fn((rpc: { name: string }) => { handled.add(rpc.name); }),
      addHook: vi.fn(),
      registerSettings: vi.fn(),
    } as never);
    try {
      expect(handled.has("research.create-draft.discard")).toBe(true);
    } finally {
      await cleanupRpc?.();
    }

    const f = await createServerFixture();
    cleanups.push(f.cleanup);

    const wsActive = f.addWorkspace({ id: "wks-active", title: "ActiveWS" });
    const wsArchived = f.addWorkspace({ id: "wks-archived", title: "ArchivedWS" });
    const wsMissing = f.addWorkspace({ id: "wks-missing", title: "MissingWS" });
    const wsCorrupt = f.addWorkspace({ id: "wks-corrupt", title: "CorruptWS" });

    const mkState = (workspace: string, id: string) => ({
      draft: createTeamEditorDraft({
        version: 2, id, workspace, goal: `${id} goal`,
        commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "",
      }, {}, false),
      step: "team" as const,
      pendingDrafter: null,
    });

    await writeCreateDraft({ workspaceId: wsActive.id, state: mkState("ActiveWS", "active-draft") }, f.ctx);
    await writeCreateDraft({ projectId: "prj_1", state: mkState("PlannedWS", "project-draft") }, f.ctx);
    await writeCreateDraft({ workspaceId: wsArchived.id, state: mkState("ArchivedWS", "archived-draft") }, f.ctx);
    await writeCreateDraft({ workspaceId: wsMissing.id, state: mkState("MissingWS", "missing-draft") }, f.ctx);

    // Corrupt JSON + oversized file remain isolated as warnings.
    const corruptRel = createDraftFile({ workspaceId: wsCorrupt.id });
    const corruptRaw = "{bad json bytes\n";
    await writeFile(join(f.root, corruptRel), corruptRaw);
    const hugeRel = createDraftFile({ workspaceId: "wks-huge" });
    await writeFile(join(f.root, hugeRel), "x".repeat(MAX_CREATE_DRAFT_BYTES + 32));

    // Archive wsArchived and remove wsMissing from host workspaces.
    wsArchived.archivingAt = "2026-12-07T01:00:00.000Z";
    const missingIdx = f.workspaces.findIndex(w => w.id === wsMissing.id);
    f.workspaces.splice(missingIdx, 1);

    // Listing keeps valid, stale, and corrupt separated and does not auto-delete anything across repeated polls.
    const listed1 = await listCreateDrafts({}, f.ctx);
    expect(researchCreateDraftListRpc.output.safeParse(listed1).success).toBe(true);
    expect(listed1.drafts.map(d => d.teamId).sort()).toEqual(["active-draft", "project-draft"]);
    expect(listed1.staleDrafts.map(s => ({ projectId: s.projectId, projectName: s.projectName, workspaceId: s.workspaceId }).workspaceId).sort())
      .toEqual(["wks-archived", "wks-missing"]);
    expect(listed1.staleDrafts.every(s => s.projectId === "prj_1" && s.projectName === "Demo" && typeof s.updatedAt === "string" && s.updatedAt.length > 0)).toBe(true);
    expect(listed1.warnings.map(w => w.path).sort()).toEqual([corruptRel, hugeRel].sort());

    const listed2 = await listCreateDrafts({}, f.ctx);
    expect(listed2.staleDrafts).toHaveLength(2);
    expect(existsSync(join(f.root, createDraftFile({ workspaceId: "wks-archived" })))).toBe(true);
    expect(existsSync(join(f.root, createDraftFile({ workspaceId: "wks-missing" })))).toBe(true);
    expect(await readFile(join(f.root, corruptRel), "utf8")).toBe(corruptRaw);

    // Discard rejects if target is active or comes back active, without deleting its draft!
    expect(researchCreateDraftDiscardRpc.input.safeParse({ projectId: "prj_1", workspaceId: "wks-active" }).success).toBe(true);
    await expect(discardCreateDraft({ projectId: "prj_1", workspaceId: "wks-active" }, f.ctx)).rejects.toThrow(/active/i);
    expect(await readCreateDraft({ workspaceId: "wks-active" }, f.ctx)).not.toEqual({ state: null });

    wsArchived.archivingAt = null; // Target comes back!
    await expect(discardCreateDraft({ projectId: "prj_1", workspaceId: "wks-archived" }, f.ctx)).rejects.toThrow(/active/i);
    expect(existsSync(join(f.root, createDraftFile({ workspaceId: "wks-archived" })))).toBe(true);

    // Archive again and discard ONLY wks-missing: wks-archived, wks-active, and corrupt/huge records remain intact.
    wsArchived.archivingAt = "2026-12-07T02:00:00.000Z";
    await discardCreateDraft({ projectId: "prj_1", workspaceId: "wks-missing" }, f.ctx);
    expect(existsSync(join(f.root, createDraftFile({ workspaceId: "wks-missing" })))).toBe(false);
    expect(existsSync(join(f.root, createDraftFile({ workspaceId: "wks-archived" })))).toBe(true);
    expect(await readFile(join(f.root, corruptRel), "utf8")).toBe(corruptRaw);

    const afterDiscard = await listCreateDrafts({}, f.ctx);
    expect(afterDiscard.drafts.map(d => d.teamId).sort()).toEqual(["active-draft", "project-draft"]);
    expect(afterDiscard.staleDrafts.map(s => s.workspaceId)).toEqual(["wks-archived"]);
    expect(afterDiscard.warnings.map(w => w.path).sort()).toEqual([corruptRel, hugeRel].sort());
  });
});
