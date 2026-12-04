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
  ModelGuideEntrySchema,
  ModelGuideRecordSchema,
  ModelGuideSchema,
  modelGuideConfidence,
} from "../shared/model-guide";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function guideEntry(overrides: Record<string, unknown> = {}) {
  return {
    modelId: "m",
    vendor: "TestVendor",
    displayName: "Model M",
    routes: [{ provider: "test", model: "m" }],
    strengths: ["coding"],
    weaknesses: ["low-latency"],
    contextWindowTokens: { value: 200_000, basis: "cited", sourceIndexes: [0] },
    costTier: { value: 3, basis: "cited", sourceIndexes: [0] },
    speedTier: { value: 4, basis: "cited", sourceIndexes: [1] },
    sources: [
      { title: "Pricing and Spec", url: "https://example.com/pricing", publishedAt: "2026-10-01" },
      { title: "Speed Benchmark", url: "https://example.com/speed", publishedAt: "2026-10-15" },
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
  const session = await teamSessionEnvironment({
    request: {
      agentId: lead.id, workspaceId: "wks", cwd: f.root, provider: "test", purpose: "interactive",
      reason: "resume", title: "lead", background: false, labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "lead" },
      metadata: {}, tools: [], mcpServers: {}, env: {},
    },
  }, f.ctx as never);

  return {
    f,
    team,
    lead,
    guideTool: session!.tools.find(t => t.name === "swarm_model_guide")!,
    proposeGuideTool: session!.tools.find(t => t.name === "swarm_propose_model_guide")!,
    toolCtx: { agent: { id: lead.id, workspaceId: "wks" } } as never,
  };
}

describe("TASK-022 1. Per-field provenance, source index validation, and derived confidence", () => {
  it("validates zero-based sourceIndexes for both cited and inferred metrics", () => {
    // Valid cited entry with optional contextWindowTokens omitted -> confidence is verified.
    const noCtx = ModelGuideEntrySchema.parse(guideEntry({ contextWindowTokens: undefined }));
    expect(modelGuideConfidence(noCtx)).toBe("verified");

    // Inferred metric may carry valid sourceIndexes (e.g. underlying pricing source while tier is inferred).
    const inferredWithSource = ModelGuideEntrySchema.parse(guideEntry({
      costTier: { value: 3, basis: "inferred", sourceIndexes: [0] },
    }));
    expect(modelGuideConfidence(inferredWithSource)).toBe("inferred");

    // If only optional contextWindowTokens is inferred while cost/speed are cited, confidence is inferred.
    const inferredCtxOnly = ModelGuideEntrySchema.parse(guideEntry({
      contextWindowTokens: { value: 128_000, basis: "inferred" },
    }));
    expect(modelGuideConfidence(inferredCtxOnly)).toBe("inferred");

    // Cited without sourceIndexes, empty list, negative, float, or out-of-range index fails.
    for (const badMetric of [
      { value: 3, basis: "cited" },
      { value: 3, basis: "cited", sourceIndexes: [] },
      { value: 3, basis: "cited", sourceIndexes: [-1] },
      { value: 3, basis: "cited", sourceIndexes: [0.5] },
      { value: 3, basis: "cited", sourceIndexes: [2] }, // sources.length === 2
      { value: 3, basis: "inferred", sourceIndexes: [2] }, // out-of-range inferred index also rejected
    ]) {
      expect(ModelGuideEntrySchema.safeParse(guideEntry({ costTier: badMetric })).success, JSON.stringify(badMetric)).toBe(false);
    }
    expect(ModelGuideEntrySchema.safeParse(guideEntry({
      sources: [],
      costTier: { value: 3, basis: "inferred", sourceIndexes: [0] },
      speedTier: { value: 4, basis: "inferred" },
      contextWindowTokens: undefined,
    })).success).toBe(false);
  });

  it("persists v2 proposals and models.yaml without entry-level confidence while deriving confidence on read", async () => {
    const { f, team, proposeGuideTool, guideTool, toolCtx } = await setupTeam();
    await rm(join(f.root, MODEL_GUIDE_FILE), { force: true });
    f.setProvidersSnapshot({
      entries: [{
        provider: "test", enabled: true, status: "ready",
        models: [
          { id: "m", label: "M" },
          { id: "alternative", label: "Alt" },
        ],
      }],
    });

    const verifiedEntry = guideEntry({ modelId: "m", routes: [{ provider: "test", model: "m" }], verifiedAt: new Date().toISOString().slice(0, 10) });
    const inferredEntry = guideEntry({
      modelId: "alternative",
      routes: [{ provider: "test", model: "alternative" }],
      costTier: { value: 2, basis: "inferred", sourceIndexes: [0] },
      verifiedAt: new Date().toISOString().slice(0, 10),
    });

    const submit = await proposeGuideTool.execute({ upserts: [verifiedEntry, inferredEntry] }, toolCtx);
    expect(submit.isError).toBeUndefined();
    const proposalId = (submit.structuredContent as { proposalId: string }).proposalId;

    const rawProposal = JSON.parse(await readFile(join(f.root, `.agents/paseo-agent-swarm/${team.id}/proposals/${proposalId}.json`), "utf8"));
    expect(rawProposal.schemaVersion).toBe(3);
    expect("confidence" in rawProposal.proposal.upserts[0]).toBe(false);

    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId, decision: "approve" }, f.ctx)).resolves.toEqual({ status: "approved" });

    const yamlDoc = parse(await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")) as { version: number; entries: Array<Record<string, unknown>> };
    expect(yamlDoc.version).toBe(3);
    expect(yamlDoc.entries).toHaveLength(2);
    expect(yamlDoc.entries.every(e => !("confidence" in e))).toBe(true);

    const guideRes = await guideTool.execute({ detail: true, providers: ["test"] }, toolCtx);
    const sc = guideRes.structuredContent as { available: Array<{ modelId: string; confidence: string }> };
    expect(sc.available.find(e => e.modelId === "m")?.confidence).toBe("verified");
    expect(sc.available.find(e => e.modelId === "alternative")?.confidence).toBe("inferred");
  });
});

describe("TASK-022 2. v1 guide migration on read/write and v1 proposal needs-resubmission", () => {
  it("migrates v1 models.yaml scalars to inferred on read and writes v2 keeping comments on approved update", async () => {
    const { f, guideTool, proposeGuideTool, toolCtx } = await setupTeam();
    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    const v1Yaml = [
      "# File header comment",
      "version: 1",
      "staleAfterDays: 90",
      "entries:",
      "  # Untouched v1 entry comment",
      "  - provider: test",
      "    model: keep-v1",
      "    vendor: LegacyVendor",
      "    strengths: [coding]",
      "    weaknesses: [writing]",
      "    contextWindowTokens: 100000",
      "    costTier: 2",
      "    speedTier: 4",
      "    sources:",
      "      - title: Legacy Card",
      "        url: https://example.com/legacy",
      `    verifiedAt: ${new Date().toISOString().slice(0, 10)}`,
      "    confidence: verified",
      "  # Edited entry comment",
      "  - provider: test",
      "    model: m",
      "    vendor: OldVendor",
      "    strengths: [coding]",
      "    weaknesses: []",
      "    costTier: 3",
      "    speedTier: 3",
      "    sources: []",
      "    verifiedAt: 2026-10-01",
      "    confidence: inferred",
      "",
    ].join("\n");
    await writeFile(join(f.root, MODEL_GUIDE_FILE), v1Yaml);

    const migrated = ModelGuideSchema.parse(parse(v1Yaml));
    expect(migrated.version).toBe(3);
    expect(migrated.entries[0]?.costTier).toEqual({ value: 2, basis: "inferred" });
    expect(migrated.entries[0]?.contextWindowTokens).toEqual({ value: 100_000, basis: "inferred" });
    expect(modelGuideConfidence(migrated.entries[0]!)).toBe("inferred");

    // Propose and approve a v3 edit -> upgrades models.yaml on disk to version 3 while keeping YAML comments.
    f.setProvidersSnapshot({
      entries: [{ provider: "test", enabled: true, status: "ready", models: [{ id: "keep-v1", label: "Keep" }, { id: "m", label: "M" }] }],
    });
    const guideBefore = await guideTool.execute({ detail: true, providers: ["test"] }, toolCtx);
    const availBefore = (guideBefore.structuredContent as { available: Array<{ modelId: string; confidence: string; costTier: unknown }> }).available;
    expect(availBefore.find(e => e.modelId === "keep-v1")?.confidence).toBe("inferred");
    expect(availBefore.find(e => e.modelId === "keep-v1")?.costTier).toEqual({ value: 2, basis: "inferred" });

    const submit = await proposeGuideTool.execute({ upserts: [guideEntry({ vendor: "MigratedNewVendor" })] }, toolCtx);
    expect(submit.isError).toBeUndefined();
    const proposalId = (submit.structuredContent as { proposalId: string }).proposalId;

    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId, decision: "approve" }, f.ctx)).resolves.toEqual({ status: "approved" });
    const savedText = await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8");
    expect(savedText).toContain("# File header comment");
    expect(savedText).toContain("# Untouched v1 entry comment");
    expect(savedText).toContain("# Edited entry comment");
    const savedDoc = parse(savedText) as { version: number; entries: Array<Record<string, unknown>> };
    expect(savedDoc.version).toBe(3);
    expect(savedDoc.entries[0]?.costTier).toEqual({ value: 2, basis: "inferred" });
    expect("confidence" in savedDoc.entries[0]!).toBe(false);
    expect(savedDoc.entries[1]?.vendor).toBe("MigratedNewVendor");
  });

  it("reads historical v1 proposals as needs-resubmission, refuses approve before any file write, and still permits reject", async () => {
    const { f, team, lead } = await setupTeam();
    await rm(join(f.root, MODEL_GUIDE_FILE), { force: true });
    const legacyProposalId = "44444444-4444-4444-8444-444444444444";
    const dir = join(f.root, `.agents/paseo-agent-swarm/${team.id}/proposals`);
    await mkdir(dir, { recursive: true });
    const legacyEntry = {
      provider: "test",
      model: "m",
      vendor: "OldVendor",
      strengths: ["coding"],
      weaknesses: ["writing"],
      costTier: 3,
      speedTier: 4,
      sources: [{ title: "Doc", url: "https://example.com/doc" }],
      verifiedAt: "2026-11-01",
      confidence: "verified",
    };
    const baseline = createHash("sha256").update("\0missing").digest("hex");
    const rawLegacyRecord = JSON.stringify({
      kind: "model-guide",
      id: legacyProposalId,
      createdAt: "2026-11-15T10:00:00.000Z",
      fromMemberId: "lead",
      fromAgentId: lead.id,
      baseline,
      proposal: { upserts: [legacyEntry], removals: [] },
      changes: [{ kind: "added", after: legacyEntry }],
    }) + "\n";
    await writeFile(join(dir, `${legacyProposalId}.json`), rawLegacyRecord);

    expect(ModelGuideRecordSchema.parse(JSON.parse(rawLegacyRecord)).schemaVersion).toBe(1);

    const before = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(before.proposals).toHaveLength(1);
    const view = before.proposals[0]!;
    expect(view.kind).toBe("model-guide");
    if (view.kind === "model-guide") {
      expect(view.schemaVersion).toBe(1);
      expect(view.status).toBe("needs-resubmission");
      expect(view.changes[0]?.kind === "added" && view.changes[0].after.costTier).toEqual({ value: 3, basis: "inferred" });
    }

    // Approve is refused with re-propose before creating any .approval.json, .review.json, or models.yaml.
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: legacyProposalId, decision: "approve" }, f.ctx)).rejects.toThrow(/re-propose/i);
    expect(await readdir(dir)).toEqual([`${legacyProposalId}.json`]);
    await expect(readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")).rejects.toThrow();

    // Reject still works cleanly without editing original proposal JSON.
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: legacyProposalId, decision: "reject" }, f.ctx)).resolves.toEqual({ status: "rejected" });
    expect(await readFile(join(dir, `${legacyProposalId}.json`), "utf8")).toBe(rawLegacyRecord);
    const after = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(after.proposals[0]?.status).toBe("rejected");
  });
});

describe("TASK-022 3 & 4. Whole-host coverage, researcher template, and UI/locale checks", () => {
  it("reports whole-host coverage summary (availableWithoutKnowledge and stale) regardless of tag filtering", async () => {
    const { f, guideTool, toolCtx } = await setupTeam();
    f.setProvidersSnapshot({
      entries: [
        {
          provider: "test",
          enabled: true,
          status: "ready",
          models: [
            { id: "m-fresh", label: "Fresh" },
            { id: "m-stale", label: "Stale" },
            { id: "m-untracked-1", label: "Untracked 1" },
            { id: "m-untracked-2", label: "Untracked 2" },
            { id: "m-hidden", label: "Hidden", isSelectable: false },
          ],
        },
        {
          provider: "disabled-prov",
          enabled: false,
          status: "ready",
          models: [{ id: "m-disabled", label: "Disabled" }],
        },
      ],
    });

    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), [
      "version: 2",
      "staleAfterDays: 90",
      "entries:",
      "  - provider: test",
      "    model: m-fresh",
      "    vendor: V",
      "    strengths: [coding]",
      "    weaknesses: [writing]",
      "    costTier: { value: 2, basis: inferred }",
      "    speedTier: { value: 4, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-11-01",
      "  - provider: test",
      "    model: m-stale",
      "    vendor: V",
      "    strengths: [planning]",
      "    weaknesses: [writing]",
      "    costTier: { value: 3, basis: inferred }",
      "    speedTier: { value: 3, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-08-01",
      "  - provider: cloud-only",
      "    model: off-host",
      "    vendor: Cloud",
      "    strengths: [coding]",
      "    weaknesses: []",
      "    costTier: { value: 5, basis: inferred }",
      "    speedTier: { value: 2, basis: inferred }",
      "    sources: []",
      "    verifiedAt: 2026-11-01",
      "",
    ].join("\n"));

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));

    const unfiltered = await guideTool.execute({ detail: true, providers: ["test"] }, toolCtx);
    expect(unfiltered.structuredContent).toMatchObject({
      knowledgeNotOnHost: 1,
      coverage: { availableWithoutKnowledge: 2, stale: 1 },
    });
    expect((unfiltered.structuredContent as { available: unknown[] }).available).toHaveLength(2);

    // Filtered by tag ["coding"] excludes stale m-stale from available, yet whole-host coverage.stale remains 1.
    const filtered = await guideTool.execute({ detail: true, providers: ["test"], tags: ["coding"] }, toolCtx);
    expect(filtered.structuredContent).toMatchObject({
      knowledgeNotOnHost: 1,
      coverage: { availableWithoutKnowledge: 2, stale: 1 },
    });
    expect((filtered.structuredContent as { available: Array<{ modelId: string }> }).available.map(e => e.modelId)).toEqual(["m-fresh"]);
  });

  it("checks researcher template rules, 1-based UI numbering with no Approve on legacy, and 4-language parity", () => {
    const template = readFileSync(resolve(__dirname, "../templates/roles/model-researcher.md"), "utf8");
    expect(template).toMatch(/weakness/i);
    expect(template).toContain("none-found");
    expect(template).toMatch(/flagship/i);
    expect(template).toMatch(/cost.*speed|costTier.*speedTier/is);
    expect(template).toMatch(/zero-based/i);

    const view = readFileSync(resolve(__dirname, "../client/ModelGuideProposal.tsx"), "utf8");
    expect(view).toContain("modelGuideConfidence");
    expect(view).toContain("index + 1");
    expect(view).toContain("status === \"pending\"");
    expect(view).toContain("needs-resubmission");
    expect(view).toContain("modelGuide.legacy");

    for (const resource of [en, ko, ja, zh]) {
      expect(Object.keys(resource.modelGuide).sort()).toEqual(Object.keys(en.modelGuide).sort());
      for (const value of Object.values(resource.modelGuide)) expect(value.trim().length).toBeGreaterThan(0);
    }
  });
});
