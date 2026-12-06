import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
  ModelGuideEntrySchema,
  ModelGuideSchema,
  modelGuideConfidence,
  modelGuideForCatalog,
} from "../shared/model-guide";
import { MEMBER_LABEL, TEAM_LABEL, canonical } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function baseEntry(overrides: Record<string, unknown> = {}) {
  return {
    modelId: "deep-model",
    vendor: "DeepVendor",
    displayName: "Deep Model",
    routes: [{ provider: "base-prov", model: "deep-model" }],
    strengths: ["coding", "planning"],
    weaknesses: ["low-latency"],
    contextWindowTokens: { value: 128_000, basis: "cited", sourceIndexes: [0] },
    costTier: { value: 3, basis: "cited", sourceIndexes: [0] },
    speedTier: { value: 3, basis: "cited", sourceIndexes: [0] },
    sources: [
      { title: "Official Card", url: "https://example.com/official", publishedAt: "2026-11-01" },
      { title: "Free Mirror Pricing", url: "https://example.com/free-tier", publishedAt: "2026-11-10" },
      { title: "Ultraspeed Tier Spec", url: "https://example.com/fast-tier", publishedAt: "2026-11-15" },
    ],
    verifiedAt: "2026-11-25",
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
  const session = await teamSessionEnvironment({
    request: {
      agentId: lead.id, workspaceId: "wks", cwd: f.root, provider: "test", purpose: "interactive",
      reason: "resume", title: "lead", background: false,
      labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "lead" },
      metadata: {}, tools: [], mcpServers: {}, env: {},
    },
  }, f.ctx as never);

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

describe("TASK-028 1. Guide v3 route-level cost/context/output overrides & regression", () => {
  it("validates optional route costTier, contextWindowTokens and maxOutputTokens provenance and enforces source index rules", () => {
    const valid = ModelGuideSchema.safeParse({
      version: 3,
      entries: [
        baseEntry({
          maxOutputTokens: { value: 16_384, basis: "cited", sourceIndexes: [0] },
          routes: [
            { provider: "base-prov", model: "deep-model" },
            {
              provider: "free-prov",
              model: "deep-model:free",
              costTier: { value: 1, basis: "cited", sourceIndexes: [1] },
              contextWindowTokens: { value: 64_000, basis: "inferred", sourceIndexes: [1] },
              maxOutputTokens: { value: 8_192, basis: "cited", sourceIndexes: [1] },
            },
            {
              provider: "fast-prov",
              model: "deep-model-turbo",
              costTier: { value: 5, basis: "inferred" },
              maxOutputTokens: { value: 32_768, basis: "inferred" },
            },
          ],
        }),
      ],
    });
    expect(valid.success).toBe(true);

    // Entry-level maxOutputTokens rejects invalid bounds or missing/out-of-range cited index too.
    expect(ModelGuideEntrySchema.safeParse(baseEntry({ maxOutputTokens: { value: 0, basis: "inferred" } })).success).toBe(false);
    expect(ModelGuideEntrySchema.safeParse(baseEntry({ maxOutputTokens: { value: 4096, basis: "cited" } })).success).toBe(false);
    expect(ModelGuideEntrySchema.safeParse(baseEntry({ maxOutputTokens: { value: 4096, basis: "inferred", sourceIndexes: [3] } })).success).toBe(false);

    // Cited without sourceIndexes, empty list, negative/float/out-of-range index (cited or inferred), and invalid bounds fail.
    for (const badRoute of [
      { provider: "p", model: "m", costTier: { value: 1, basis: "cited" } },
      { provider: "p", model: "m", contextWindowTokens: { value: 64_000, basis: "cited", sourceIndexes: [] } },
      { provider: "p", model: "m", maxOutputTokens: { value: 4096, basis: "cited", sourceIndexes: [3] } },
      { provider: "p", model: "m", costTier: { value: 2, basis: "inferred", sourceIndexes: [3] } },
      { provider: "p", model: "m", maxOutputTokens: { value: 4096, basis: "cited", sourceIndexes: [-1] } },
      { provider: "p", model: "m", costTier: { value: 0, basis: "inferred" } },
      { provider: "p", model: "m", costTier: { value: 6, basis: "inferred" } },
      { provider: "p", model: "m", contextWindowTokens: { value: 0, basis: "inferred" } },
      { provider: "p", model: "m", maxOutputTokens: { value: 0, basis: "inferred" } },
    ]) {
      const res = ModelGuideEntrySchema.safeParse(baseEntry({ routes: [badRoute] }));
      expect(res.success, JSON.stringify(badRoute)).toBe(false);
    }
  });

  it("keeps guides without route overrides parsing and behaving identically (regression)", () => {
    const plain = ModelGuideSchema.parse({ version: 3, entries: [baseEntry()] });
    expect(plain.entries[0]?.routes).toEqual([{ provider: "base-prov", model: "deep-model" }]);
    const res = modelGuideForCatalog(plain, {
      entries: [{
        provider: "base-prov",
        enabled: true,
        status: "ready",
        models: [{ id: "deep-model", label: "Deep" }],
      }],
    }, [], new Date("2026-12-03T12:00:00Z"));
    expect(res.available).toHaveLength(1);
    expect(res.coverage.availableModels).toBe(1);
  });
});

describe("TASK-028 2. Route-aware cost estimates and fallback to canonical entry values", () => {
  it("computes distinct relative costs for identical compositions choosing free, base (fallback), and ultraspeed routes", async () => {
    const { f, proposeGuideTool, proposeMembersTool, guideTool, toolCtx } = await setupTeam();
    f.setProvidersSnapshot({
      entries: [
        { provider: "base-prov", enabled: true, status: "ready", models: [{ id: "deep-model", label: "Base Deep" }] },
        { provider: "free-prov", enabled: true, status: "ready", models: [{ id: "deep-model:free", label: "Free Deep" }] },
        { provider: "fast-prov", enabled: true, status: "ready", models: [{ id: "deep-model-turbo", label: "Turbo Deep" }] },
      ],
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));

    const guideSub = await proposeGuideTool.execute({
      upserts: [
        baseEntry({
          maxOutputTokens: { value: 8_192, basis: "cited", sourceIndexes: [0] },
          routes: [
            { provider: "base-prov", model: "deep-model" },
            {
              provider: "free-prov",
              model: "deep-model:free",
              costTier: { value: 1, basis: "inferred" },
              contextWindowTokens: { value: 64_000, basis: "cited", sourceIndexes: [1] },
            },
            {
              provider: "fast-prov",
              model: "deep-model-turbo",
              costTier: { value: 5, basis: "cited", sourceIndexes: [2] },
              maxOutputTokens: { value: 16_384, basis: "cited", sourceIndexes: [2] },
            },
          ],
        }),
      ],
    }, toolCtx());
    expect(guideSub.isError).toBeUndefined();
    await expect(reviewModelGuideProposal({
      workspaceId: "wks",
      proposalId: (guideSub.structuredContent as { proposalId: string }).proposalId,
      decision: "approve",
    }, f.ctx)).resolves.toEqual({ status: "approved" });

    // Confirm swarm_model_guide preserves authored routes[], resolves catalogRoutes with source: "route" | "entry", and tracks per-route confidence.
    const guideRead = await guideTool.execute({ detail: true, providers: ["base-prov", "free-prov", "fast-prov"] }, toolCtx());
    const avail = (guideRead.structuredContent as {
      available: Array<{
        modelId: string;
        confidence: string;
        routes: Array<Record<string, unknown>>;
        catalogRoutes: Array<{
          provider: string;
          model: string;
          confidence?: string;
          costTier?: { value: number; basis: string; source: string };
          contextWindowTokens?: { value: number; basis: string; source: string };
          maxOutputTokens?: { value: number; basis: string; source: string };
        }>;
      }>;
    }).available;
    expect(avail).toHaveLength(1);
    expect(avail[0]?.confidence).toBe("verified");
    expect(avail[0]?.routes).toEqual([
      { provider: "base-prov", model: "deep-model" },
      {
        provider: "free-prov",
        model: "deep-model:free",
        costTier: { value: 1, basis: "inferred" },
        contextWindowTokens: { value: 64_000, basis: "cited", sourceIndexes: [1] },
      },
      {
        provider: "fast-prov",
        model: "deep-model-turbo",
        costTier: { value: 5, basis: "cited", sourceIndexes: [2] },
        maxOutputTokens: { value: 16_384, basis: "cited", sourceIndexes: [2] },
      },
    ]);
    expect(avail[0]?.catalogRoutes).toEqual([
      expect.objectContaining({
        provider: "base-prov",
        model: "deep-model",
        confidence: "verified",
        costTier: { value: 3, basis: "cited", sourceIndexes: [0], source: "entry" },
        contextWindowTokens: { value: 128_000, basis: "cited", sourceIndexes: [0], source: "entry" },
        maxOutputTokens: { value: 8_192, basis: "cited", sourceIndexes: [0], source: "entry" },
      }),
      expect.objectContaining({
        provider: "free-prov",
        model: "deep-model:free",
        confidence: "inferred",
        costTier: { value: 1, basis: "inferred", source: "route" },
        contextWindowTokens: { value: 64_000, basis: "cited", sourceIndexes: [1], source: "route" },
        maxOutputTokens: { value: 8_192, basis: "cited", sourceIndexes: [0], source: "entry" },
      }),
      expect.objectContaining({
        provider: "fast-prov",
        model: "deep-model-turbo",
        confidence: "verified",
        costTier: { value: 5, basis: "cited", sourceIndexes: [2], source: "route" },
        contextWindowTokens: { value: 128_000, basis: "cited", sourceIndexes: [0], source: "entry" },
        maxOutputTokens: { value: 16_384, basis: "cited", sourceIndexes: [2], source: "route" },
      }),
    ]);

    // Compare 3 identical compositions differing only by route: free (cost 1) < base fallback (cost 3) < ultraspeed (cost 5).
    const memberSub = await proposeMembersTool.execute({
      title: "Route override cost comparison",
      rationale: "Identical roles except selected provider route.",
      recommendedCompositionId: "free-route",
      roles: [{ id: "worker", name: "Worker", promptBody: "Work.", grants: [{ capability: "files.read" }] }],
      compositions: [
        {
          id: "free-route",
          label: "Free route",
          tier: "economy",
          rationale: "Free tier override cost 1.",
          members: [{ id: "w-1", roleId: "worker", knowledgeRefs: ["free-prov/deep-model:free"], launchSnapshot: { provider: "free-prov", model: "deep-model:free" } }],
        },
        {
          id: "base-route",
          label: "Base route",
          tier: "balanced",
          rationale: "No override falls back to entry cost 3.",
          members: [{ id: "w-1", roleId: "worker", knowledgeRefs: ["base-prov/deep-model"], launchSnapshot: { provider: "base-prov", model: "deep-model" } }],
        },
        {
          id: "ultra-route",
          label: "Ultraspeed route",
          tier: "premium",
          rationale: "Higher ultraspeed route cost 5.",
          members: [{ id: "w-1", roleId: "worker", knowledgeRefs: ["fast-prov/deep-model-turbo"], launchSnapshot: { provider: "fast-prov", model: "deep-model-turbo" } }],
        },
      ],
    }, toolCtx());
    expect(memberSub.isError).toBeUndefined();

    const memberView = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals.find(p => p.kind === "members");
    expect(memberView?.kind).toBe("members");
    if (memberView?.kind === "members" && memberView.schemaVersion === 2) {
      expect(memberView.estimates.find(e => e.id === "free-route")).toEqual({
        id: "free-route", knownSum: 1, missingMemberIds: [], knowledge: [{ reference: "free-prov/deep-model:free", status: "current" }],
      });
      expect(memberView.estimates.find(e => e.id === "base-route")).toEqual({
        id: "base-route", knownSum: 3, missingMemberIds: [], knowledge: [{ reference: "base-prov/deep-model", status: "current" }],
      });
      expect(memberView.estimates.find(e => e.id === "ultra-route")).toEqual({
        id: "ultra-route", knownSum: 5, missingMemberIds: [], knowledge: [{ reference: "fast-prov/deep-model-turbo", status: "current" }],
      });
    }
  });
});

describe("TASK-028 3. Route override diffs, entry-level baseline staleness, and pre-028 proposal approval", () => {
  it("shows route-level override changes in diffs, invalidates overlapping same-entry proposals on override edits, and keeps pending pre-028 proposals approvable", async () => {
    const { f, team, lead, proposeGuideTool, toolCtx } = await setupTeam();
    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), [
      "# Pre-028 guide header",
      "version: 3",
      "staleAfterDays: 90",
      "entries:",
      "  - modelId: pre-model",
      "    vendor: PreVendor",
      "    routes:",
      "      - provider: base-prov",
      "        model: pre-model",
      "    strengths: [coding]",
      "    weaknesses: []",
      "    costTier: { value: 3, basis: inferred }",
      "    speedTier: { value: 3, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-11-20",
      "",
    ].join("\n"));

    // Write a pending pre-028 v3 proposal touching unrelated entry `pre-other` (as stored before TASK-028).
    const pre028Id = "77777777-7777-4777-8777-777777777777";
    const preDir = join(f.root, `.agents/paseo-agent-swarm/${team.id}/proposals`);
    await mkdir(preDir, { recursive: true });
    const preOther = {
      modelId: "pre-other",
      vendor: "OtherVendor",
      routes: [{ provider: "other-prov", model: "pre-other" }],
      strengths: ["writing"],
      weaknesses: [],
      costTier: { value: 2, basis: "inferred" },
      speedTier: { value: 4, basis: "inferred" },
      sources: [],
      verifiedAt: "2026-11-20",
    };
    await writeFile(join(preDir, `${pre028Id}.json`), JSON.stringify({
      kind: "model-guide",
      schemaVersion: 3,
      id: pre028Id,
      createdAt: "2026-12-03T18:00:00.000Z",
      fromMemberId: "lead",
      fromAgentId: lead.id,
      baseline: createHash("sha256").update(await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")).digest("hex"),
      entryBaselines: { "pre-other": null },
      proposal: { upserts: [preOther], removals: [] },
      changes: [{ kind: "added", after: preOther }],
      resolvedConflicts: [],
    }) + "\n");

    // Two proposals against `pre-model`: A adds a route override; B edits `pre-model` vendor/route without override.
    const propA = await proposeGuideTool.execute({
      upserts: [
        baseEntry({
          modelId: "pre-model",
          vendor: "PreVendor",
          routes: [{
            provider: "base-prov",
            model: "pre-model",
            costTier: { value: 1, basis: "cited", sourceIndexes: [1] },
          }],
          costTier: { value: 3, basis: "inferred" },
          speedTier: { value: 3, basis: "inferred" },
          contextWindowTokens: undefined,
          verifiedAt: "2026-11-20",
        }),
      ],
    }, toolCtx());
    expect(propA.isError).toBeUndefined();
    const idA = (propA.structuredContent as { proposalId: string }).proposalId;

    const diffA = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals.find(p => p.id === idA);
    expect(diffA?.kind).toBe("model-guide");
    if (diffA?.kind === "model-guide") {
      expect(diffA.changes[0]?.kind).toBe("changed");
      if (diffA.changes[0]?.kind === "changed") {
        expect(diffA.changes[0].after.routes[0]).toMatchObject({
          provider: "base-prov",
          model: "pre-model",
          costTier: { value: 1, basis: "cited", sourceIndexes: [1] },
        });
      }
    }

    const propB = await proposeGuideTool.execute({
      upserts: [
        baseEntry({
          modelId: "pre-model",
          vendor: "PreVendorUpdated",
          routes: [{ provider: "base-prov", model: "pre-model" }],
          costTier: { value: 3, basis: "inferred" },
          speedTier: { value: 3, basis: "inferred" },
          contextWindowTokens: undefined,
          verifiedAt: "2026-11-21",
        }),
      ],
    }, toolCtx());
    const idB = (propB.structuredContent as { proposalId: string }).proposalId;

    // Approve route-override propA -> propB becomes stale, while pre-028 unrelated proposal remains pending and approves!
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: idA, decision: "approve" }, f.ctx))
      .resolves.toEqual({ status: "approved" });
    const yamlAfterA = await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8");
    expect(canonical(parse(yamlAfterA))).toBeTruthy();

    const viewsAfterA = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals;
    expect(viewsAfterA.find(p => p.id === idB)?.status).toBe("stale");
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: idB, decision: "approve" }, f.ctx))
      .rejects.toThrow(/changed since proposal/i);
    expect(await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")).toBe(yamlAfterA);

    expect(viewsAfterA.find(p => p.id === pre028Id)?.status).toBe("pending");
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: pre028Id, decision: "approve" }, f.ctx))
      .resolves.toEqual({ status: "approved" });
    const finalDoc = parse(await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")) as { entries: Array<{ modelId: string }> };
    expect(finalDoc.entries.map(e => e.modelId)).toEqual(["pre-model", "pre-other"]);
  });

  it("computes route confidence independently of entry speedTier and omits unset maxOutputTokens on both", () => {
    const entry = ModelGuideEntrySchema.parse(baseEntry({
      speedTier: { value: 3, basis: "inferred" },
      routes: [
        { provider: "base-prov", model: "deep-model" },
        { provider: "fast-prov", model: "deep-model-turbo", costTier: { value: 5, basis: "inferred" } },
      ],
    }));
    expect(modelGuideConfidence(entry)).toBe("inferred");
    const res = modelGuideForCatalog(
      ModelGuideSchema.parse({ version: 3, entries: [entry] }),
      {
        entries: [
          { provider: "base-prov", enabled: true, status: "ready", models: [{ id: "deep-model", label: "Base" }] },
          { provider: "fast-prov", enabled: true, status: "ready", models: [{ id: "deep-model-turbo", label: "Turbo" }] },
        ],
      },
      [],
      new Date("2026-12-03T12:00:00Z"),
    );
    const catalogRoutes = res.available[0]?.catalogRoutes as Array<Record<string, unknown>>;
    expect(catalogRoutes[0]).toMatchObject({ provider: "base-prov", confidence: "verified" });
    expect("maxOutputTokens" in catalogRoutes[0]!).toBe(false);
    expect(catalogRoutes[1]).toMatchObject({ provider: "fast-prov", confidence: "inferred" });
  });
});

describe("TASK-028 4. Docs, UI route-override/confidence rendering, and 4-language parity", () => {
  it("documents route-level overrides and route-aware estimates, renders per-route confidence, and keeps 4 locales complete", () => {
    const readme = readFileSync(resolve(__dirname, "../README.md"), "utf8");
    const overview = readFileSync(resolve(__dirname, "../OVERVIEW.md"), "utf8");
    expect(readme).toMatch(/selected provider\/model routes/i);
    expect(overview).toMatch(/cost tier, speed tier, context window and maximum output/i);
    expect(overview).toMatch(/selected provider\/model route/i);

    const view = readFileSync(resolve(__dirname, "../client/ModelGuideProposal.tsx"), "utf8");
    expect(view).toContain("modelGuideRouteMetrics");
    expect(view).toContain("modelGuide.routeOverrides");
    expect(view).toContain("modelGuide.maxOutput");

    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(resource.modelGuide.routeOverrides.trim().length, locale).toBeGreaterThan(0);
      expect(resource.modelGuide.maxOutput_one, locale).toContain("{{count}}");
      expect(resource.modelGuide.maxOutput_other, locale).toContain("{{count}}");
      expect(Object.keys(resource.modelGuide).sort(), locale).toEqual(Object.keys(en.modelGuide).sort());
    }
  });
});
