import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { reviewModelGuideProposal } from "../server/model-guide";
import { applyResearch } from "../server/research-team";
import { readSwarmProposals } from "../server/swarm-proposals";
import { teamSessionEnvironment } from "../server/team-environment";
import { en, ja, ko, zh } from "../shared/messages";
import {
  MODEL_GUIDE_FILE,
  MODEL_GUIDE_PROPOSAL_LIMIT,
  ModelGuideRecordSchema,
  ModelGuideSchema,
  modelGuideForCatalog,
  validateModelGuideUpdate,
} from "../shared/model-guide";
import { MEMBER_LABEL, TEAM_LABEL, canonical } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function v3Entry(overrides: Record<string, unknown> = {}) {
  return {
    modelId: "claude-opus-4-6",
    vendor: "Anthropic",
    displayName: "Claude Opus 4.6",
    routes: [{ provider: "anthropic", model: "claude-opus-4-6" }],
    strengths: ["coding", "code-review"],
    weaknesses: ["low-latency"],
    contextWindowTokens: { value: 200_000, basis: "cited", sourceIndexes: [0] },
    costTier: { value: 5, basis: "cited", sourceIndexes: [0] },
    speedTier: { value: 2, basis: "cited", sourceIndexes: [1] },
    sources: [
      { title: "Pricing and Spec", url: "https://example.com/pricing", publishedAt: "2026-10-01" },
      { title: "Latency Benchmark", url: "https://example.com/speed", publishedAt: "2026-10-15" },
    ],
    verifiedAt: "2026-11-15",
    ...overrides,
  };
}

async function setupTeam() {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  await mkdir(join(f.root, "prompts"), { recursive: true });
  await writeFile(join(f.root, "prompts/common.md"), "Common");
  await writeFile(join(f.root, "prompts/anchor.md"), "Anchor");
  await writeFile(join(f.root, "prompts/programmer.md"), "Programmer");

  const team = teamFixture();
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
  const openLead = async (workspaceId = "wks", agentId = lead.id) =>
    teamSessionEnvironment({
      request: {
        agentId, workspaceId, cwd: f.root, provider: "test", purpose: "interactive",
        reason: "resume", title: "lead", background: false,
        labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "lead" },
        metadata: {}, tools: [], mcpServers: {}, env: {},
      },
    }, f.ctx as never);

  const session = await openLead();
  return {
    f,
    team,
    lead,
    guideTool: session!.tools.find(t => t.name === "swarm_model_guide")!,
    proposeGuideTool: session!.tools.find(t => t.name === "swarm_propose_model_guide")!,
    proposeMembersTool: session!.tools.find(t => t.name === "swarm_propose_members")!,
    toolCtx: (agentId = lead.id, workspaceId = "wks") => ({ agent: { id: agentId, workspaceId } }) as never,
  };
}

describe("TASK-025 1. v3 schema, route uniqueness, v2 migration, conflicts, and legacy proposal handling", () => {
  it("validates canonical modelId/routes/ignoredRoutes, rejects duplicate or conflicting routes, and permits off-host empty routes", () => {
    const valid = ModelGuideSchema.safeParse({
      version: 3,
      entries: [
        v3Entry(),
        v3Entry({
          modelId: "off-host-flagship",
          vendor: "OpenAI",
          routes: [],
        }),
      ],
      ignoredRoutes: [{ provider: "local", model: "tiny-embed", reason: "Embeddings model only" }],
    });
    expect(valid.success).toBe(true);

    // Duplicate modelId rejected
    expect(ModelGuideSchema.safeParse({
      version: 3,
      entries: [
        v3Entry(),
        v3Entry({ routes: [{ provider: "openrouter", model: "anthropic/claude-opus-4-6" }] }),
      ],
    }).success).toBe(false);

    // Duplicate route across two different canonical entries rejected
    expect(ModelGuideSchema.safeParse({
      version: 3,
      entries: [
        v3Entry({ modelId: "m1", routes: [{ provider: "test", model: "shared" }] }),
        v3Entry({ modelId: "m2", routes: [{ provider: "test", model: "shared" }] }),
      ],
    }).success).toBe(false);

    // Route present in both entries and ignoredRoutes rejected
    expect(ModelGuideSchema.safeParse({
      version: 3,
      entries: [v3Entry({ modelId: "m1", routes: [{ provider: "test", model: "dup" }] })],
      ignoredRoutes: [{ provider: "test", model: "dup", reason: "Conflict" }],
    }).success).toBe(false);

    // Duplicate within ignoredRoutes rejected
    expect(ModelGuideSchema.safeParse({
      version: 3,
      entries: [],
      ignoredRoutes: [
        { provider: "test", model: "x", reason: "First" },
        { provider: "test", model: "x", reason: "Second" },
      ],
    }).success).toBe(false);
  });

  it("migrates clean v2 rows by modelId, surfaces metadata conflicts preserving exact sourceRows, and resolves them on approval", async () => {
    const { f, team, guideTool, proposeGuideTool, toolCtx } = await setupTeam();
    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    const v2Yaml = [
      "# Top v2 comment",
      "version: 2",
      "staleAfterDays: 90",
      "entries:",
      "  # Mergeable multi-route row 1",
      "  - provider: anthropic",
      "    model: merge-m",
      "    vendor: Anthropic",
      "    strengths: [coding]",
      "    weaknesses: []",
      "    costTier: { value: 3, basis: inferred }",
      "    speedTier: { value: 4, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-11-20",
      "  # Mergeable multi-route row 2",
      "  - provider: openrouter",
      "    model: merge-m",
      "    vendor: Anthropic",
      "    strengths: [coding]",
      "    weaknesses: []",
      "    costTier: { value: 3, basis: inferred }",
      "    speedTier: { value: 4, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-11-20",
      "  # Conflicting legacy row A (exact comment)",
      "  - provider: prov-a",
      "    model: conflict-m",
      "    vendor: VendorA",
      "    strengths: [coding]",
      "    weaknesses: []",
      "    costTier: { value: 2, basis: inferred }",
      "    speedTier: { value: 4, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-11-20",
      "  # Conflicting legacy row B",
      "  - provider: prov-b",
      "    model: conflict-m",
      "    vendor: VendorB",
      "    strengths: [writing]",
      "    weaknesses: []",
      "    costTier: { value: 4, basis: inferred }",
      "    speedTier: { value: 2, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-11-20",
      "",
    ].join("\n");
    await writeFile(join(f.root, MODEL_GUIDE_FILE), v2Yaml);

    f.setProvidersSnapshot({
      entries: [
        { provider: "anthropic", enabled: true, status: "ready", models: [{ id: "merge-m", label: "Merge" }] },
        { provider: "openrouter", enabled: true, status: "ready", models: [{ id: "merge-m", label: "Merge OR" }] },
      ],
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));

    // Read guide merges merge-m across 2 routes (1 canonical model) and surfaces conflict-m without sourceRows.
    const guideBefore = (await guideTool.execute({ detail: true, providers: ["anthropic", "openrouter", "prov-a", "prov-b"] }, toolCtx())).structuredContent as {
      available: Array<{ modelId: string; routes: unknown[]; catalogRoutes: unknown[] }>;
      migrationConflicts: Array<{ modelId: string; rows: unknown[]; sourceRows?: unknown }>;
      coverage: { availableModels: number };
    };
    expect(guideBefore.available).toHaveLength(1);
    expect(guideBefore.available[0]?.modelId).toBe("merge-m");
    expect(guideBefore.available[0]?.routes).toHaveLength(2);
    expect(guideBefore.available[0]?.catalogRoutes).toHaveLength(2);
    expect(guideBefore.coverage.availableModels).toBe(1);
    expect(guideBefore.migrationConflicts).toHaveLength(1);
    expect(guideBefore.migrationConflicts[0]?.modelId).toBe("conflict-m");
    expect(guideBefore.migrationConflicts[0]?.rows).toHaveLength(2);
    expect("sourceRows" in guideBefore.migrationConflicts[0]!).toBe(false);

    // Proposals RPC also surfaces migrationConflicts without sourceRows even with zero proposals.
    const rpcBefore = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(rpcBefore.migrationConflicts).toHaveLength(1);
    expect("sourceRows" in rpcBefore.migrationConflicts![0]!).toBe(false);

    // Unrelated upsert upgrades file to v3 while keeping conflict-m + exact sourceRows and comments!
    const unrelatedSub = await proposeGuideTool.execute({
      upserts: [v3Entry({ modelId: "extra-m", routes: [] })],
    }, toolCtx());
    expect(unrelatedSub.isError).toBeUndefined();
    const unrelatedId = (unrelatedSub.structuredContent as { proposalId: string }).proposalId;
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: unrelatedId, decision: "approve" }, f.ctx))
      .resolves.toEqual({ status: "approved" });

    const v3Text = await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8");
    const v3Doc = parse(v3Text) as {
      version: number;
      migrationConflicts: Array<{ modelId: string; rows: unknown[]; sourceRows?: string[] }>;
    };
    expect(v3Text).toContain("# Top v2 comment");
    expect(v3Doc.version).toBe(3);
    expect(v3Doc.migrationConflicts).toHaveLength(1);
    expect(v3Doc.migrationConflicts[0]?.sourceRows).toHaveLength(2);
    expect(v3Doc.migrationConflicts[0]?.sourceRows?.[0]).toContain("# Conflicting legacy row A (exact comment)");
    expect(v3Doc.migrationConflicts[0]?.sourceRows?.[0]).toContain("vendor: VendorA");

    // Resolving conflict-m records resolvedConflicts in proposal view and clears migrationConflicts on approval.
    const resolveSub = await proposeGuideTool.execute({
      upserts: [v3Entry({
        modelId: "conflict-m",
        vendor: "ResolvedVendor",
        routes: [{ provider: "prov-a", model: "conflict-m" }, { provider: "prov-b", model: "conflict-m" }],
        verifiedAt: "2026-12-01",
      })],
    }, toolCtx());
    expect(resolveSub.isError).toBeUndefined();
    const resolveId = (resolveSub.structuredContent as { proposalId: string }).proposalId;
    const beforeResolveView = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals.find(p => p.id === resolveId);
    expect(beforeResolveView?.kind).toBe("model-guide");
    if (beforeResolveView?.kind === "model-guide") {
      expect(beforeResolveView.resolvedConflicts).toHaveLength(1);
      expect(beforeResolveView.resolvedConflicts?.[0]?.modelId).toBe("conflict-m");
    }

    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: resolveId, decision: "approve" }, f.ctx))
      .resolves.toEqual({ status: "approved" });
    const resolvedDoc = parse(await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")) as {
      migrationConflicts?: unknown[];
      entries: Array<{ modelId: string }>;
    };
    expect(resolvedDoc.migrationConflicts ?? []).toHaveLength(0);
    expect(resolvedDoc.entries.map(e => e.modelId)).toContain("conflict-m");
    expect((await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).migrationConflicts ?? []).toEqual([]);
    expect(team.id).toBeTruthy();
  });

  it("refuses pending v2 proposals (re-propose (v3)) without writes while keeping already-approved v2 history readable", async () => {
    const { f, team, lead } = await setupTeam();
    await rm(join(f.root, MODEL_GUIDE_FILE), { force: true });
    const dir = join(f.root, `.agents/paseo-agent-swarm/${team.id}/proposals`);
    await mkdir(dir, { recursive: true });
    const pendingV2Id = "55555555-5555-4555-8555-555555555555";
    const approvedV2Id = "66666666-6666-4666-8666-666666666666";
    const legacyV2Entry = {
      provider: "test",
      model: "legacy-v2",
      vendor: "LegacyVendor",
      strengths: ["coding"],
      weaknesses: [],
      costTier: { value: 3, basis: "inferred" },
      speedTier: { value: 4, basis: "inferred" },
      sources: [],
      verifiedAt: "2026-11-20",
    };
    const baseline = createHash("sha256").update("\0missing").digest("hex");
    for (const [id, createdAt] of [[pendingV2Id, "2026-11-25T10:00:00.000Z"], [approvedV2Id, "2026-11-24T10:00:00.000Z"]] as const) {
      await writeFile(join(dir, `${id}.json`), JSON.stringify({
        kind: "model-guide",
        schemaVersion: 2,
        id,
        createdAt,
        fromMemberId: "lead",
        fromAgentId: lead.id,
        baseline,
        proposal: { upserts: [legacyV2Entry], removals: [] },
        changes: [{ kind: "added", after: legacyV2Entry }],
      }) + "\n");
    }
    await writeFile(join(dir, `${approvedV2Id}.review.json`), JSON.stringify({
      status: "approved",
      decidedAt: "2026-11-24T11:00:00.000Z",
    }) + "\n");

    expect(ModelGuideRecordSchema.parse(JSON.parse(await readFile(join(dir, `${pendingV2Id}.json`), "utf8"))).schemaVersion).toBe(2);

    const views = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals;
    const pendingView = views.find(p => p.id === pendingV2Id);
    const approvedView = views.find(p => p.id === approvedV2Id);
    expect(pendingView?.kind === "model-guide" && pendingView.schemaVersion === 2 && pendingView.status).toBe("needs-resubmission");
    expect(approvedView?.kind === "model-guide" && approvedView.schemaVersion === 2 && approvedView.status).toBe("approved");

    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: pendingV2Id, decision: "approve" }, f.ctx))
      .rejects.toThrow(/re-propose \(v3\)/i);
    await expect(readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")).rejects.toThrow();
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: pendingV2Id, decision: "reject" }, f.ctx))
      .resolves.toEqual({ status: "rejected" });
  });
});

describe("TASK-025 2. swarm_model_guide coverage, ignoredRoutes, candidate hints, and cold/compact catalogs", () => {
  it("groups multi-route models, excludes ignoredRoutes, gives hint-only candidates with no silent mapping, and reports canonical coverage across cold/compact catalogs", async () => {
    const { f, guideTool, toolCtx } = await setupTeam();
    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), [
      "version: 3",
      "staleAfterDays: 30",
      "entries:",
      "  - modelId: claude-opus-4-6",
      "    vendor: Anthropic",
      "    routes:",
      "      - provider: anthropic",
      "        model: claude-opus-4-6",
      "      - provider: bedrock",
      "        model: claude-opus-4-6",
      "    strengths: [coding, research-synthesis]",
      "    weaknesses: [low-latency]",
      "    costTier: { value: 5, basis: inferred }",
      "    speedTier: { value: 2, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-10-01",
      "  - modelId: off-host-model",
      "    vendor: Google",
      "    routes: []",
      "    strengths: [writing]",
      "    weaknesses: []",
      "    costTier: { value: 3, basis: inferred }",
      "    speedTier: { value: 4, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-12-01",
      "ignoredRoutes:",
      "  - provider: local",
      "    model: embed-small",
      "    reason: Embedding model only",
      "",
    ].join("\n"));

    const waitForReady = vi.fn(async () => ({
      entries: [],
      compactSnapshot: {
        entries: [
          {
            provider: "anthropic",
            enabled: true,
            status: "ready",
            modes: [{ id: "auto", label: "Auto" }],
            models: [{ id: "claude-opus-4-6", label: "Opus", thinkingSet: 0 }],
          },
          {
            provider: "bedrock",
            enabled: true,
            status: "ready",
            modes: [{ id: "plan" }],
            models: [{ id: "claude-opus-4-6", label: "Opus Bedrock" }],
          },
          {
            provider: "openrouter",
            enabled: true,
            status: "ready",
            models: [{ id: "anthropic/claude-opus-4-6[1m]", label: "Opus OR 1M" }],
          },
          {
            provider: "local",
            enabled: true,
            status: "ready",
            models: [
              { id: "embed-small", label: "Embed" },
              { id: "gpt-5-mini", label: "GPT 5 Mini" },
            ],
          },
        ],
        thinkingSets: [{ options: [{ id: "high", label: "High" }], defaultOptionId: "high" }],
      },
    }));
    const snapshot = vi.fn(async () => ({ entries: [{ provider: "anthropic", enabled: true, status: "loading" }] }));
    (f.ctx.paseo.providers as unknown as { snapshot: typeof snapshot; waitForReady: typeof waitForReady }).snapshot = snapshot;
    (f.ctx.paseo.providers as unknown as { waitForReady: typeof waitForReady }).waitForReady = waitForReady;

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));

    const full = await guideTool.execute({ detail: true, providers: ["anthropic", "bedrock", "openrouter", "local"] }, toolCtx());
    expect(waitForReady).toHaveBeenCalledTimes(1);
    expect(full.isError).toBeUndefined();
    const sc = full.structuredContent as {
      available: Array<{ modelId: string; stale: boolean; catalogRoutes: Array<{ provider: string; model: string; defaultThinkingOptionId?: string }> }>;
      unmappedRoutes: Array<{ provider: string; model: string; candidateModelIds: string[]; suggestedModelId: string }>;
      availableWithoutKnowledge: unknown[];
      knowledgeNotOnHost: number;
      coverage: {
        availableModels: number;
        availableWithoutKnowledge: number;
        unmappedRoutes: number;
        knowledgeNotOnHost: number;
        stale: number;
      };
    };

    // Multi-route claude-opus-4-6 counts once in availableModels/stale; openrouter prefix/suffix route is NOT silently mapped!
    expect(sc.available).toHaveLength(1);
    expect(sc.available[0]?.modelId).toBe("claude-opus-4-6");
    expect(sc.available[0]?.stale).toBe(true);
    expect(sc.available[0]?.catalogRoutes.map(r => r.provider)).toEqual(["anthropic", "bedrock"]);
    expect(sc.available[0]?.catalogRoutes[0]?.defaultThinkingOptionId).toBe("high");

    // Ignored local/embed-small is excluded from unmappedRoutes; candidate hint identifies claude-opus-4-6 cleanly.
    expect(sc.unmappedRoutes.map(r => `${r.provider}/${r.model}`)).toEqual([
      "local/gpt-5-mini",
      "openrouter/anthropic/claude-opus-4-6[1m]",
    ]);
    expect(sc.unmappedRoutes[0]).toMatchObject({
      provider: "local",
      model: "gpt-5-mini",
      candidateModelIds: [],
      suggestedModelId: "gpt-5-mini",
    });
    expect(sc.unmappedRoutes[1]).toMatchObject({
      provider: "openrouter",
      model: "anthropic/claude-opus-4-6[1m]",
      candidateModelIds: ["claude-opus-4-6"],
      suggestedModelId: "claude-opus-4-6",
    });
    expect(sc.availableWithoutKnowledge).toEqual(sc.unmappedRoutes);
    expect(sc.coverage).toEqual({
      availableModels: 1,
      availableWithoutKnowledge: 2,
      unmappedRoutes: 2,
      knowledgeNotOnHost: 1,
      stale: 1,
    });

    // Tag filter excluding claude-opus-4-6 still leaves whole-host canonical coverage unchanged.
    const filtered = (await guideTool.execute({ detail: true, providers: ["anthropic", "bedrock", "openrouter", "local"], tags: ["multimodal"] }, toolCtx())).structuredContent as typeof sc;
    expect(filtered.available).toEqual([]);
    expect(filtered.coverage).toEqual(sc.coverage);
  });

  it("supports expanded snapshots identically for prefix/suffix candidate matching", () => {
    const guide = ModelGuideSchema.parse({
      version: 3,
      entries: [v3Entry({ modelId: "sonnet-4", routes: [{ provider: "anthropic", model: "vendor/sonnet-4[200k]" }] })],
    });
    const res = modelGuideForCatalog(guide, {
      entries: [{
        provider: "openrouter",
        enabled: true,
        status: "ready",
        models: [{ id: "anthropic/sonnet-4[1m]", label: "Sonnet 1M" }],
      }],
    }, [], new Date("2026-12-03T12:00:00Z"));
    expect(res.available).toEqual([]);
    expect(res.coverage.availableModels).toBe(0);
    expect(res.unmappedRoutes[0]).toMatchObject({
      provider: "openrouter",
      model: "anthropic/sonnet-4[1m]",
      candidateModelIds: ["sonnet-4"],
      suggestedModelId: "sonnet-4",
    });
  });
});

describe("TASK-025 3. Entry-level baselines, global whole-file checks, route conflicts, oversize, and canceled-call safety", () => {
  it("allows two proposals touching disjoint entries to both approve in either order with comments preserved", async () => {
    const { f, team, proposeGuideTool, toolCtx } = await setupTeam();
    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), [
      "# Persistent header comment",
      "version: 3",
      "staleAfterDays: 90",
      "entries:",
      "  # Keep base entry comment",
      "  - modelId: base-m",
      "    vendor: BaseVendor",
      "    routes:",
      "      - provider: test",
      "        model: base-m",
      "    strengths: [coding]",
      "    weaknesses: []",
      "    costTier: { value: 2, basis: inferred }",
      "    speedTier: { value: 4, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-11-20",
      "ignoredRoutes: []",
      "",
    ].join("\n"));

    // Proposal A adds model-a from Workspace 1; Proposal B adds model-b from Workspace 2.
    const subA = await proposeGuideTool.execute({
      upserts: [v3Entry({ modelId: "model-a", routes: [{ provider: "test", model: "model-a" }] })],
    }, toolCtx());
    const idA = (subA.structuredContent as { proposalId: string }).proposalId;

    const wksB = f.addWorkspace({ id: "wks-b", title: "team-b" });
    const teamB = { ...teamFixture(), id: "team-b", workspace: "team-b" };
    await applyResearch({ workspaceId: wksB.id, team: teamB, bindings: {} }, f.ctx);
    const leadB = f.agents.find(a => a.workspaceId === wksB.id && a.labels[MEMBER_LABEL] === "lead")!;
    const sessionB = await teamSessionEnvironment({
      request: {
        agentId: leadB.id, workspaceId: wksB.id, cwd: f.root, provider: "test", purpose: "interactive",
        reason: "resume", title: "lead", background: false,
        labels: { [TEAM_LABEL]: teamB.id, [MEMBER_LABEL]: "lead" }, metadata: {}, tools: [], mcpServers: {}, env: {},
      },
    }, f.ctx as never);
    const proposeB = sessionB!.tools.find(t => t.name === "swarm_propose_model_guide")!;
    const subB = await proposeB.execute({
      upserts: [v3Entry({ modelId: "model-b", routes: [{ provider: "test", model: "model-b" }] })],
    }, toolCtx(leadB.id, wksB.id));
    const idB = (subB.structuredContent as { proposalId: string }).proposalId;

    // Approve B first -> A stays pending and also approves cleanly!
    await expect(reviewModelGuideProposal({ workspaceId: wksB.id, proposalId: idB, decision: "approve" }, f.ctx))
      .resolves.toEqual({ status: "approved" });
    const aBefore = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals.find(p => p.id === idA);
    expect(aBefore?.status).toBe("pending");
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: idA, decision: "approve" }, f.ctx))
      .resolves.toEqual({ status: "approved" });

    const finalText = await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8");
    expect(finalText).toContain("# Persistent header comment");
    expect(finalText).toContain("# Keep base entry comment");
    const doc = parse(finalText) as { entries: Array<{ modelId: string }> };
    expect(doc.entries.map(e => e.modelId)).toEqual(["base-m", "model-b", "model-a"]);
    expect(team.id).toBeTruthy();
  });

  it("refuses disjoint-modelId route conflicts and global settings changes after unrelated entry edits without touching models.yaml", async () => {
    const { f, proposeGuideTool, toolCtx } = await setupTeam();
    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), [
      "version: 3",
      "staleAfterDays: 90",
      "entries:",
      "  - modelId: anchor-m",
      "    vendor: V",
      "    routes: [{ provider: test, model: anchor-m }]",
      "    strengths: [coding]",
      "    weaknesses: []",
      "    costTier: { value: 2, basis: inferred }",
      "    speedTier: { value: 4, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-11-20",
      "",
    ].join("\n"));

    // Global settings proposal + route-claiming proposal A both prepared against current guide.
    const globalSub = await proposeGuideTool.execute({
      staleAfterDays: 45,
      ignoredRoutes: [{ provider: "test", model: "ignore-me", reason: "Helper route" }],
    }, toolCtx());
    const globalId = (globalSub.structuredContent as { proposalId: string }).proposalId;
    const globalView = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals.find(p => p.id === globalId);
    expect(globalView?.kind === "model-guide" && globalView.settingsChange).toEqual({
      before: { staleAfterDays: 90, ignoredRoutes: [] },
      after: { staleAfterDays: 45, ignoredRoutes: [{ provider: "test", model: "ignore-me", reason: "Helper route" }] },
    });

    const routeASub = await proposeGuideTool.execute({
      upserts: [v3Entry({ modelId: "alias-a", routes: [{ provider: "test", model: "shared-route" }] })],
    }, toolCtx());
    const routeAId = (routeASub.structuredContent as { proposalId: string }).proposalId;

    const routeBSub = await proposeGuideTool.execute({
      upserts: [v3Entry({ modelId: "alias-b", routes: [{ provider: "test", model: "shared-route" }] })],
    }, toolCtx());
    const routeBId = (routeBSub.structuredContent as { proposalId: string }).proposalId;

    // Same-entry update from routeA vs concurrent edit on alias-a -> fails closed on entry baseline mismatch.
    const editASub = await proposeGuideTool.execute({
      upserts: [v3Entry({ modelId: "anchor-m", vendor: "EditVendor", routes: [{ provider: "test", model: "anchor-m" }] })],
    }, toolCtx());
    const editAId = (editASub.structuredContent as { proposalId: string }).proposalId;
    const editBSub = await proposeGuideTool.execute({
      upserts: [v3Entry({ modelId: "anchor-m", vendor: "CompetingVendor", routes: [{ provider: "test", model: "anchor-m" }] })],
    }, toolCtx());
    const editBId = (editBSub.structuredContent as { proposalId: string }).proposalId;
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: editBId, decision: "approve" }, f.ctx))
      .resolves.toEqual({ status: "approved" });

    // Approve routeA -> both routeB (shared route conflict), globalId (whole-file baseline mismatch), and editAId (same-entry baseline) are stale!
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: routeAId, decision: "approve" }, f.ctx))
      .resolves.toEqual({ status: "approved" });
    const bytesAfterA = await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8");

    const viewsAfterA = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals;
    expect(viewsAfterA.find(p => p.id === routeBId)?.status).toBe("stale");
    expect(viewsAfterA.find(p => p.id === globalId)?.status).toBe("stale");
    expect(viewsAfterA.find(p => p.id === editAId)?.status).toBe("stale");
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: routeBId, decision: "approve" }, f.ctx))
      .rejects.toThrow(/already assigned|changed since proposal/i);
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: globalId, decision: "approve" }, f.ctx))
      .rejects.toThrow(/changed since proposal/i);
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: editAId, decision: "approve" }, f.ctx))
      .rejects.toThrow(/changed since proposal/i);
    expect(await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")).toBe(bytesAfterA);
  });

  it("rejects >256 KiB proposal payloads cleanly and rejects canceled/partial tool inputs without writes or echoes", async () => {
    const { f, team, proposeGuideTool, toolCtx } = await setupTeam();
    await rm(join(f.root, MODEL_GUIDE_FILE), { force: true });
    const secret = "sk-ant-api03-CanceledSecretNeverEcho1234567890";
    const oversized = { upserts: [v3Entry({ notes: "x".repeat(MODEL_GUIDE_PROPOSAL_LIMIT) })] };
    expect(validateModelGuideUpdate(oversized).issues[0]?.message).toContain("256 KiB");
    const overRes = await proposeGuideTool.execute(oversized, toolCtx());
    expect(overRes.isError).toBe(true);
    expect(overRes.text).toContain("256 KiB");

    // TASK-023 canceled-call shapes: empty args, empty upserts, partial entry missing required fields, secret-bearing shell.
    for (const canceledShape of [{}, { upserts: [] }]) {
      const parsed = await proposeGuideTool.input.parseAsync(canceledShape);
      const res = await proposeGuideTool.execute(parsed, toolCtx());
      expect(res.isError).toBe(true);
    }
    for (const partialShape of [
      { upserts: [{ modelId: "partial-model" }] },
      { upserts: [{ modelId: "partial", vendor: `sk ${secret}`, routes: [] }] },
    ]) {
      await expect(proposeGuideTool.input.parseAsync(partialShape)).rejects.toSatisfy(
        (err: unknown) => !String(err).includes(secret),
      );
      const validated = validateModelGuideUpdate(partialShape);
      expect(validated.proposal).toBeUndefined();
      expect(JSON.stringify(validated)).not.toContain(secret);
    }

    expect(await readdir(join(f.root, `.agents/paseo-agent-swarm/${team.id}/proposals`)).catch(() => [])).toEqual([]);
    await expect(readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")).rejects.toThrow();
  });
});

describe("TASK-025 4. Member proposal route round-trip (#169), researcher template, UI, and 4-language parity", () => {
  it("routes swarm_propose_members cost estimates and knowledgeRefs via approved multi-route v3 guide without silent hint mapping", async () => {
    const { f, proposeGuideTool, proposeMembersTool, toolCtx } = await setupTeam();
    f.setProvidersSnapshot({
      entries: [
        { provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "M" }, { id: "hint-only", label: "Hint Only" }] },
        { provider: "other", enabled: true, status: "ready", models: [{ id: "alias-m", label: "Alias M" }] },
      ],
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));

    const guideSub = await proposeGuideTool.execute({
      upserts: [
        v3Entry({
          modelId: "canonical-m",
          routes: [{ provider: "test", model: "m" }, { provider: "other", model: "alias-m" }],
          contextWindowTokens: undefined,
          costTier: { value: 2, basis: "inferred", sourceIndexes: [] },
          speedTier: { value: 4, basis: "inferred", sourceIndexes: [] },
          sources: [],
          verifiedAt: "2026-11-25",
        }),
        v3Entry({
          modelId: "hint-only",
          routes: [],
          verifiedAt: "2026-11-25",
        }),
      ],
    }, toolCtx());
    expect(guideSub.isError).toBeUndefined();
    await expect(reviewModelGuideProposal({
      workspaceId: "wks",
      proposalId: (guideSub.structuredContent as { proposalId: string }).proposalId,
      decision: "approve",
    }, f.ctx)).resolves.toEqual({ status: "approved" });

    // Composition 1 uses declared alias route other/alias-m (knownSum=2, knowledge current);
    // Composition 2 uses unmapped test/hint-only whose ID matches off-host entry -> MUST NOT silently map (missing cost & knowledge)!
    const memberSub = await proposeMembersTool.execute({
      title: "Canonical route estimate check",
      rationale: "Compare declared multi-route vs unmapped hint route.",
      recommendedCompositionId: "mapped",
      roles: [{ id: "qa", name: "QA", promptBody: "Check.", grants: [{ capability: "files.read" }] }],
      compositions: [
        {
          id: "mapped",
          label: "Mapped alias",
          tier: "economy",
          rationale: "Uses declared alias route.",
          members: [{ id: "qa-1", roleId: "qa", knowledgeRefs: ["other/alias-m"], launchSnapshot: { provider: "other", model: "alias-m" } }],
        },
        {
          id: "unmapped",
          label: "Unmapped hint route",
          tier: "balanced",
          rationale: "Hint-only ID without declared route has unknown cost.",
          members: [{ id: "qa-1", roleId: "qa", knowledgeRefs: ["test/hint-only"], launchSnapshot: { provider: "test", model: "hint-only" } }],
        },
      ],
    }, toolCtx());
    expect(memberSub.isError).toBeUndefined();
    const list = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    const memberView = list.proposals.find(p => p.kind === "members" && p.schemaVersion === 2);
    expect(memberView?.kind).toBe("members");
    if (memberView?.kind === "members" && memberView.schemaVersion === 2) {
      expect(memberView.estimates.find(e => e.id === "mapped")).toEqual({
        id: "mapped",
        knownSum: 2,
        missingMemberIds: [],
        knowledge: [{ reference: "other/alias-m", status: "current" }],
      });
      expect(memberView.estimates.find(e => e.id === "unmapped")).toEqual({
        id: "unmapped",
        knownSum: 0,
        missingMemberIds: ["qa-1"],
        knowledge: [{ reference: "test/hint-only", status: "missing" }],
      });
    }
  });

  it("verifies researcher template v3 instructions, UI conflict/settings rendering, and 4-language v3 messages", () => {
    const template = readFileSync(resolve(__dirname, "../templates/roles/model-researcher.md"), "utf8");
    expect(template).toMatch(/unmapped host routes/i);
    expect(template).toMatch(/canonical model ID/i);
    expect(template).toMatch(/256 KiB/i);
    expect(template).toMatch(/ignore list/i);

    const proposalsView = readFileSync(resolve(__dirname, "../client/SwarmProposals.tsx"), "utf8");
    const guideView = readFileSync(resolve(__dirname, "../client/ModelGuideProposal.tsx"), "utf8");
    expect(proposalsView).toContain("ModelGuideConflicts");
    expect(guideView).toContain("resolvedConflicts");
    expect(guideView).toContain("settingsChange");

    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(resource.modelGuide.legacy, locale).toMatch(/v3/i);
      expect(Object.keys(resource.modelGuide).sort(), locale).toEqual(Object.keys(en.modelGuide).sort());
      for (const value of Object.values(resource.modelGuide)) expect(value.trim().length).toBeGreaterThan(0);
    }
  });
});
