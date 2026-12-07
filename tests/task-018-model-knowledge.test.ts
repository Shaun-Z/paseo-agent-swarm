import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewModelGuideProposal } from "../server/model-guide";
import { applyResearch, readResearch } from "../server/research-team";
import { readSwarmProposals } from "../server/swarm-proposals";
import { serializeCommentedConfig, serializeTeamConfig } from "../server/team-config";
import { teamSessionEnvironment } from "../server/team-environment";
import { en, ja, ko, zh } from "../shared/messages";
import {
  MODEL_GUIDE_FILE,
  ModelGuideEntrySchema,
  ModelGuideSchema,
  TaskTagSchema,
  modelGuideConfidence,
  modelGuideForCatalog,
  validateModelGuideUpdate,
} from "../shared/model-guide";
import { canonical, MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

async function setupTeam() {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  await mkdir(join(f.root, "prompts"), { recursive: true });
  await writeFile(join(f.root, "prompts/common.md"), "Common instructions");
  await writeFile(join(f.root, "prompts/anchor.md"), "Anchor instructions");
  await writeFile(join(f.root, "prompts/programmer.md"), "Programmer instructions");

  const team = teamFixture();
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
  const coder = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!;

  const openMember = async (agentId: string, memberId: string) =>
    teamSessionEnvironment({
      request: {
        agentId,
        workspaceId: "wks",
        cwd: f.root,
        provider: "test",
        purpose: "interactive",
        reason: "resume",
        title: memberId,
        background: false,
        labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: memberId },
        metadata: {},
        tools: [],
        mcpServers: {},
        env: {},
      },
    }, f.ctx as never);

  const leadSession = await openMember(lead.id, "lead");
  const coderSession = await openMember(coder.id, "coder-a");
  const guideTool = leadSession!.tools.find(tool => tool.name === "swarm_model_guide")!;
  const proposeGuideTool = leadSession!.tools.find(tool => tool.name === "swarm_propose_model_guide")!;
  const toolCtx = (agentId: string, workspaceId = "wks") => ({ agent: { id: agentId, workspaceId } }) as never;

  return { f, team, lead, coder, leadSession, coderSession, guideTool, proposeGuideTool, toolCtx, openMember };
}

function sampleEntry(overrides: Record<string, unknown> = {}) {
  return {
    modelId: "m",
    vendor: "Anthropic",
    displayName: "Model M",
    routes: [{ provider: "test", model: "m" }],
    strengths: ["coding", "code-review"],
    weaknesses: ["low-latency"],
    contextWindowTokens: { value: 200_000, basis: "cited", sourceIndexes: [0] },
    costTier: { value: 3, basis: "cited", sourceIndexes: [0] },
    speedTier: { value: 4, basis: "cited", sourceIndexes: [0] },
    thinkingNotes: "Supports medium and high.",
    notes: "Balanced general model.",
    sources: [{ title: "Model card", url: "https://example.com/model-card", publishedAt: "2026-10-01" }],
    verifiedAt: "2026-11-15",
    ...overrides,
  };
}

describe("TASK-018 1. Model guide schema (.agents/swarm-knowledge/models.yaml)", () => {
  it("validates version, fixed TaskTag vocabulary, tiers 1-5, https sources without credentials, and cited source index rules", () => {
    expect(MODEL_GUIDE_FILE).toBe(".agents/swarm-knowledge/models.yaml");
    expect(TaskTagSchema.options).toEqual([
      "coding", "code-review", "long-context", "research-synthesis", "fact-checking",
      "math-reasoning", "tool-use", "planning", "writing", "multimodal", "low-latency",
    ]);

    const parsed = ModelGuideSchema.parse({ version: 3, entries: [sampleEntry()] });
    expect(parsed.staleAfterDays).toBe(90);
    expect(modelGuideConfidence(parsed.entries[0]!)).toBe("verified");

    // Inferred allows empty sources; cited without valid source index is rejected.
    const inferredEntry = ModelGuideEntrySchema.safeParse(sampleEntry({
      contextWindowTokens: { value: 200_000, basis: "inferred" },
      costTier: { value: 3, basis: "inferred" },
      speedTier: { value: 4, basis: "inferred" },
      sources: [],
    }));
    expect(inferredEntry.success).toBe(true);
    if (inferredEntry.success) expect(modelGuideConfidence(inferredEntry.data)).toBe("inferred");
    const missingSource = ModelGuideEntrySchema.safeParse(sampleEntry({ sources: [] }));
    expect(missingSource.success).toBe(false);

    // Invalid version, unknown TaskTag, out-of-range tiers, insecure or credentialed URLs, bad date, duplicate key
    expect(ModelGuideSchema.safeParse({ version: 4, entries: [] }).success).toBe(false);
    expect(ModelGuideSchema.safeParse({ version: 3, staleAfterDays: 0, entries: [] }).success).toBe(false);
    expect(ModelGuideEntrySchema.safeParse(sampleEntry({ strengths: ["made-up-tag"] })).success).toBe(false);
    expect(ModelGuideEntrySchema.safeParse(sampleEntry({ costTier: { value: 0, basis: "cited", sourceIndexes: [0] } })).success).toBe(false);
    expect(ModelGuideEntrySchema.safeParse(sampleEntry({ speedTier: { value: 6, basis: "cited", sourceIndexes: [0] } })).success).toBe(false);
    expect(ModelGuideEntrySchema.safeParse(sampleEntry({ sources: [{ title: "Insecure", url: "http://example.com/doc" }] })).success).toBe(false);
    expect(ModelGuideEntrySchema.safeParse(sampleEntry({ sources: [{ title: "Creds", url: "https://user:pass@example.com/doc" }] })).success).toBe(false);
    expect(ModelGuideEntrySchema.safeParse(sampleEntry({ sources: [{ title: "QueryToken", url: "https://example.com/doc?token=secretValue" }] })).success).toBe(false);
    expect(ModelGuideEntrySchema.safeParse(sampleEntry({ verifiedAt: "2026/11/15" })).success).toBe(false);
    expect(ModelGuideSchema.safeParse({ version: 3, entries: [sampleEntry(), sampleEntry()] }).success).toBe(false);
  });
});

describe("TASK-018 2. swarm_model_guide (Orchestrator-only catalog intersection)", () => {
  it("injects swarm_model_guide and swarm_propose_model_guide only for the current Orchestrator", async () => {
    const { leadSession, coderSession, team, f, openMember, lead, coder } = await setupTeam();
    expect(leadSession?.tools.map(t => t.name)).toEqual(expect.arrayContaining(["swarm_model_guide", "swarm_propose_model_guide"]));
    expect(coderSession?.tools.map(t => t.name)).not.toContain("swarm_model_guide");
    expect(coderSession?.tools.map(t => t.name)).not.toContain("swarm_propose_model_guide");

    // Reassign Orchestrator in definition -> original lead loses access even on execute
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig("research.yaml", { ...team, orchestratorMemberId: "coder-a" }));
    const oldTool = leadSession!.tools.find(t => t.name === "swarm_model_guide")!;
    const denied = await oldTool.execute({}, { agent: { id: lead.id, workspaceId: "wks" } } as never);
    expect(denied.isError).toBe(true);
    const updatedCoder = await openMember(coder.id, "coder-a");
    expect(updatedCoder?.tools.map(t => t.name)).toEqual(expect.arrayContaining(["swarm_model_guide", "swarm_propose_model_guide"]));
  });

  it("treats a missing models.yaml as empty and splits available, availableWithoutKnowledge, and knowledgeNotOnHost with modes/thinking", async () => {
    const { f, lead, guideTool, toolCtx } = await setupTeam();
    await rm(join(f.root, MODEL_GUIDE_FILE), { force: true });

    f.setProvidersSnapshot({
      entries: [
        {
          provider: "test",
          enabled: true,
          status: "ready",
          modes: [{ id: "auto", label: "Auto" }, { id: "plan" }],
          models: [
            { id: "m", label: "M", defaultThinkingOptionId: "high", thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
            { id: "alternative", label: "Alt", isSelectable: true },
            { id: "hidden", label: "Hidden", isSelectable: false },
          ],
        },
        {
          provider: "disabled-prov",
          enabled: false,
          status: "ready",
          models: [{ id: "d1", label: "D1" }],
        },
      ],
    });

    const emptyRes = await guideTool.execute({ detail: true, providers: ["test"] }, toolCtx(lead.id));
    expect(emptyRes.isError).toBeUndefined();
    const expectedUnmapped = [
      {
        provider: "test",
        model: "alternative",
        displayName: "Alt",
        modes: [{ id: "auto", label: "Auto" }, { id: "plan" }],
        thinkingOptions: [],
        candidateModelIds: [],
        suggestedModelId: "alternative",
      },
      {
        provider: "test",
        model: "m",
        displayName: "M",
        modes: [{ id: "auto", label: "Auto" }, { id: "plan" }],
        thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
        defaultThinkingOptionId: "high",
        candidateModelIds: [],
        suggestedModelId: "m",
      },
    ];
    expect(emptyRes.structuredContent).toEqual({
      available: [],
      availableWithoutKnowledge: expectedUnmapped,
      unmappedRoutes: expectedUnmapped,
      offHost: [],
      knowledgeNotOnHost: 0,
      migrationConflicts: [],
      coverage: {
        availableModels: 0,
        availableWithoutKnowledge: 2,
        unmappedRoutes: 2,
        knowledgeNotOnHost: 0,
        stale: 0,
      },
    });
    // Reading missing models.yaml does not materialize it on disk.
    await expect(readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")).rejects.toThrow();

    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), [
      "version: 1",
      "staleAfterDays: 90",
      "entries:",
      "  - provider: test",
      "    model: m",
      "    vendor: TestVendor",
      "    strengths: [coding, math-reasoning]",
      "    weaknesses: [writing]",
      "    costTier: 2",
      "    speedTier: 4",
      "    sources:",
      "      - title: Card",
      "        url: https://example.com/m",
      `    verifiedAt: ${new Date().toISOString().slice(0, 10)}`,
      "    confidence: verified",
      "  - provider: cloud-only",
      "    model: flagship",
      "    vendor: Cloud",
      "    strengths: [writing]",
      "    weaknesses: []",
      "    costTier: 5",
      "    speedTier: 2",
      "    sources: []",
      `    verifiedAt: ${new Date().toISOString().slice(0, 10)}`,
      "    confidence: inferred",
      "",
    ].join("\n"));

    const fullRes = await guideTool.execute({ detail: true, providers: ["test"] }, toolCtx(lead.id));
    const sc = fullRes.structuredContent as {
      available: Array<Record<string, unknown>>;
      availableWithoutKnowledge: Array<Record<string, unknown>>;
      knowledgeNotOnHost: number;
    };
    expect(sc.available).toHaveLength(1);
    expect(sc.available[0]).toMatchObject({
      modelId: "m",
      routes: [{ provider: "test", model: "m" }],
      stale: false,
      catalogRoutes: [{
        provider: "test",
        model: "m",
        modes: [{ id: "auto", label: "Auto" }, { id: "plan" }],
        thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
        defaultThinkingOptionId: "high",
      }],
    });
    expect(sc.availableWithoutKnowledge.map(e => `${e.provider}/${e.model}`)).toEqual(["test/alternative"]);
    expect(sc.knowledgeNotOnHost).toBe(1);

    // Filter by tags: matches strengths/weaknesses without altering host-gap tracking
    const missTag = await guideTool.execute({ detail: true, providers: ["test"], tags: ["multimodal"] }, toolCtx(lead.id));
    expect((missTag.structuredContent as typeof sc).available).toHaveLength(0);
    expect((missTag.structuredContent as typeof sc).knowledgeNotOnHost).toBe(1);
    const hitWeakness = await guideTool.execute({ detail: true, providers: ["test"], tags: ["writing"] }, toolCtx(lead.id));
    expect((hitWeakness.structuredContent as typeof sc).available).toHaveLength(1);
  });

  it("flags stale entries accurately at the staleAfterDays boundary (day N fresh, day N+1 stale)", () => {
    const guide90 = ModelGuideSchema.parse({
      version: 3,
      staleAfterDays: 90,
      entries: [
        sampleEntry({ modelId: "day-90", routes: [{ provider: "test", model: "day-90" }], verifiedAt: "2026-09-04" }),
        sampleEntry({ modelId: "day-91", routes: [{ provider: "test", model: "day-91" }], verifiedAt: "2026-09-03" }),
      ],
    });
    const snapshot = {
      entries: [{
        provider: "test",
        enabled: true,
        status: "ready",
        models: [{ id: "day-90", label: "Day 90" }, { id: "day-91", label: "Day 91" }],
      }],
    };
    const res = modelGuideForCatalog(guide90, snapshot, [], new Date("2026-12-03T23:59:00Z"));
    expect(res.available.find(e => e.modelId === "day-90")?.stale).toBe(false);
    expect(res.available.find(e => e.modelId === "day-91")?.stale).toBe(true);

    const guide7 = ModelGuideSchema.parse({
      version: 3,
      staleAfterDays: 7,
      entries: [
        sampleEntry({ modelId: "day-7", routes: [{ provider: "test", model: "day-7" }], verifiedAt: "2026-11-26" }),
        sampleEntry({ modelId: "day-8", routes: [{ provider: "test", model: "day-8" }], verifiedAt: "2026-11-25" }),
      ],
    });
    const res7 = modelGuideForCatalog(guide7, {
      entries: [{ provider: "test", enabled: true, status: "ready", models: [{ id: "day-7", label: "D7" }, { id: "day-8", label: "D8" }] }],
    }, [], new Date("2026-12-03T12:00:00Z"));
    expect(res7.available.find(e => e.modelId === "day-7")?.stale).toBe(false);
    expect(res7.available.find(e => e.modelId === "day-8")?.stale).toBe(true);
  });

  it("supports compact catalogs, waits on cold loading catalogs, and never echoes secrets or raw provider errors", async () => {
    const { f, lead, guideTool, toolCtx } = await setupTeam();
    const waitForReady = vi.fn(async () => ({
      entries: [],
      compactSnapshot: {
        entries: [
          {
            provider: "test",
            enabled: true,
            status: "ready",
            modes: [{ id: "auto" }],
            models: [{ id: "m", label: "Compact M", thinkingSet: 0 }],
          },
          {
            provider: "broken",
            enabled: true,
            status: "error",
            error: "Raw failure sk-ant-api03-secretTokenNeverEcho1234567890",
            models: [{ id: "b", label: "Broken" }],
          },
          {
            provider: "leaky",
            enabled: true,
            status: "ready",
            models: [{ id: "leak", label: "Model ghp_secretTokenNeverEcho1234567890123456" }],
          },
        ],
        thinkingSets: [{ options: [{ id: "medium", label: "Medium" }], defaultOptionId: "medium" }],
      },
    }));
    const snapshot = vi.fn(async () => ({
      entries: [{ provider: "test", enabled: true, status: "loading" }],
    }));
    (f.ctx.paseo.providers as unknown as { snapshot: typeof snapshot; waitForReady: typeof waitForReady }).snapshot = snapshot;
    (f.ctx.paseo.providers as unknown as { waitForReady: typeof waitForReady }).waitForReady = waitForReady;

    const result = await guideTool.execute({ detail: true, providers: ["test"] }, toolCtx(lead.id));
    expect(waitForReady).toHaveBeenCalledTimes(1);
    expect(result.isError).toBeUndefined();
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("sk-ant-api03");
    expect(serialized).not.toContain("ghp_");
    expect(serialized).not.toContain("Raw failure");
    const sc = result.structuredContent as { availableWithoutKnowledge: Array<{ model: string; thinkingOptions: unknown[]; defaultThinkingOptionId?: string }> };
    expect(sc.availableWithoutKnowledge).toHaveLength(1);
    expect(sc.availableWithoutKnowledge[0]).toMatchObject({
      model: "m",
      thinkingOptions: [{ id: "medium", label: "Medium" }],
      defaultThinkingOptionId: "medium",
    });

    // If models.yaml contains a secret-like token, swarm_model_guide fails safely with zero echo.
    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), [
      "version: 1",
      "entries:",
      "  - provider: test",
      "    model: m",
      "    vendor: V",
      "    strengths: [coding]",
      "    weaknesses: []",
      "    costTier: 1",
      "    speedTier: 5",
      "    notes: sk-ant-api03-fileSecretNeverEcho1234567890123456",
      "    sources: []",
      "    verifiedAt: 2026-12-01",
      "    confidence: inferred",
      "",
    ].join("\n"));
    const corrupt = await guideTool.execute({}, toolCtx(lead.id));
    expect(corrupt.isError).toBe(true);
    expect(corrupt.text).not.toContain("sk-ant-api03-fileSecretNeverEcho");
  });
});

describe("TASK-018 3. swarm_propose_model_guide and legacy proposal compatibility", () => {
  it("scans secrets before parsing with no echo (direct and via SDK tool.input.parseAsync)", async () => {
    const { lead, proposeGuideTool, toolCtx } = await setupTeam();
    const secret = "sk-ant-api03-NeverEchoModelGuideSecret1234567890";

    const rawDirect = validateModelGuideUpdate({
      upserts: [sampleEntry({ notes: `token=${secret}`, unknownKey: secret })],
    });
    expect(rawDirect.proposal).toBeUndefined();
    expect(JSON.stringify(rawDirect)).not.toContain(secret);

    const parsedUnknownField = await proposeGuideTool.input.parseAsync({
      upserts: [sampleEntry({ extraSecretField: secret })],
    });
    const resUnknown = await proposeGuideTool.execute(parsedUnknownField, toolCtx(lead.id));
    expect(resUnknown.isError).toBe(true);
    expect(JSON.stringify(resUnknown)).not.toContain(secret);

    const parsedKnownField = await proposeGuideTool.input.parseAsync({
      upserts: [sampleEntry({ notes: `key ${secret}` })],
    });
    const resKnown = await proposeGuideTool.execute(parsedKnownField, toolCtx(lead.id));
    expect(resKnown.isError).toBe(true);
    expect(JSON.stringify(resKnown)).not.toContain(secret);
  });

  it("allows upserts for models absent from the host catalog, enforces schema rules, and stores baseline + diff", async () => {
    const { f, lead, proposeGuideTool, toolCtx } = await setupTeam();
    await rm(join(f.root, MODEL_GUIDE_FILE), { force: true });

    // Missing source on cited entry is rejected
    const bad = await proposeGuideTool.execute({ upserts: [sampleEntry({ sources: [] })] }, toolCtx(lead.id));
    expect(bad.isError).toBe(true);

    // Duplicate/conflicting keys across upserts and removals rejected
    const dup = await proposeGuideTool.execute({
      upserts: [sampleEntry()],
      removals: [{ modelId: "m" }],
    }, toolCtx(lead.id));
    expect(dup.isError).toBe(true);

    // Upsert a model not present in host catalog -> accepted for human review
    const offHost = sampleEntry({
      modelId: "future-model-9",
      routes: [{ provider: "future-provider", model: "future-model-9" }],
      vendor: "Future",
    });
    const ok = await proposeGuideTool.execute({ upserts: [offHost] }, toolCtx(lead.id));
    expect(ok.isError).toBeUndefined();
    const proposalId = (ok.structuredContent as { proposalId?: string }).proposalId!;
    expect(proposalId).toEqual(expect.any(String));

    // Confirm missing-file baseline SHA-256 and kind: "model-guide"
    const expectedBaseline = createHash("sha256").update("\0missing").digest("hex");
    const list = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(list.proposals).toHaveLength(1);
    const view = list.proposals[0]!;
    expect(view.kind).toBe("model-guide");
    if (view.kind === "model-guide") {
      expect(view.baseline).toBe(expectedBaseline);
      expect(view.status).toBe("pending");
      expect(view.changes).toEqual([{
        kind: "added",
        after: expect.objectContaining({ modelId: "future-model-9", routes: [{ provider: "future-provider", model: "future-model-9" }] }),
      }]);
    }
  });

  it("keeps legacy member proposal records on disk untouched while reading model-guide proposals", async () => {
    const { f, team, lead, proposeGuideTool, toolCtx } = await setupTeam();
    const legacyId = "11111111-1111-4111-8111-111111111111";
    const dir = join(f.root, `.agents/paseo-agent-swarm/${team.id}/proposals`);
    await mkdir(dir, { recursive: true });
    const legacyFile = join(dir, `${legacyId}.json`);
    const legacyBody = JSON.stringify({
      id: legacyId,
      createdAt: "2026-12-03T01:00:00.000Z",
      fromMemberId: "lead",
      fromAgentId: lead.id,
      proposal: {
        title: "Legacy member proposal",
        rationale: "Need QA role.",
        roles: [{ id: "qa", name: "QA", promptBody: "Verify things." }],
        members: [{ id: "qa-1", roleId: "qa", launchSnapshot: { provider: "test", model: "m" } }],
      },
      validation: { checkedAt: "2026-12-03T01:00:00.000Z", issues: [], canSpawnRoleIds: [] },
    }) + "\n";
    await writeFile(legacyFile, legacyBody);

    const guideSubmit = await proposeGuideTool.execute({ upserts: [sampleEntry()] }, toolCtx(lead.id));
    expect(guideSubmit.isError).toBeUndefined();

    const list = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(list.proposals).toHaveLength(1);
    const guide = list.proposals.find(p => p.kind === "model-guide")!;
    expect(guide.kind).toBe("model-guide");
    expect(guide.status).toBe("pending");
    expect(await readFile(legacyFile, "utf8")).toBe(legacyBody);
  });

  it("supports removals-only proposals, refuses no-op removals, and avoids echoing malformed input via parseAsync", async () => {
    const { f, lead, proposeGuideTool, toolCtx } = await setupTeam();
    // Removing from an empty/missing guide is a no-op -> rejected.
    const noop = await proposeGuideTool.execute({ removals: [{ modelId: "m" }] }, toolCtx(lead.id));
    expect(noop.isError).toBe(true);

    // Malformed non-object entry containing a secret fails parseAsync without echoing the secret.
    await expect(proposeGuideTool.input.parseAsync({ upserts: ["sk-ant-api03-NonObjectSecret1234567890"] })).rejects.toSatisfy(
      (err: unknown) => !String(err).includes("sk-ant-api03-NonObjectSecret"),
    );

    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), [
      "version: 1",
      "staleAfterDays: 90",
      "entries:",
      "  - provider: test",
      "    model: m",
      "    vendor: V",
      "    strengths: [coding]",
      "    weaknesses: []",
      "    costTier: 2",
      "    speedTier: 4",
      "    sources: []",
      "    verifiedAt: 2026-11-01",
      "    confidence: inferred",
      "",
    ].join("\n"));

    const removeOnly = await proposeGuideTool.execute({ removals: [{ modelId: "m" }] }, toolCtx(lead.id));
    expect(removeOnly.isError).toBeUndefined();
    const list = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    const view = list.proposals[0]!;
    expect(view.kind).toBe("model-guide");
    if (view.kind === "model-guide") {
      expect(view.changes).toEqual([{
        kind: "removed",
        before: expect.objectContaining({ modelId: "m", routes: [{ provider: "test", model: "m" }] }),
      }]);
    }
  });
});

describe("TASK-018 4. Approve and reject safety, comment preservation, baseline mismatch, and rejections", () => {
  it("writes models.yaml atomically preserving YAML comments across edits/removals, handles double approve, and refuses conflicting review", async () => {
    const { f, leadSession, lead, proposeGuideTool, toolCtx } = await setupTeam();
    // Agent tools never expose review RPC
    expect(leadSession?.tools.some(t => t.name.includes("review"))).toBe(false);

    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    const initialYaml = [
      "# Team model knowledge header comment",
      "version: 1",
      "staleAfterDays: 90",
      "entries:",
      "  # Keep comment on untouched entry",
      "  - provider: test",
      "    model: keep-me",
      "    vendor: KeepVendor",
      "    strengths: [writing]",
      "    weaknesses: []",
      "    costTier: 2",
      "    speedTier: 4",
      "    sources: []",
      "    verifiedAt: 2026-11-01",
      "    confidence: inferred",
      "  # Comment above edited entry",
      "  - provider: test",
      "    model: m",
      "    vendor: OldVendor",
      "    strengths: [coding]",
      "    weaknesses: []",
      "    costTier: 3",
      "    speedTier: 3",
      "    sources: []",
      "    verifiedAt: 2026-11-01",
      "    confidence: inferred",
      "  - provider: old-prov",
      "    model: remove-me",
      "    vendor: DropVendor",
      "    strengths: []",
      "    weaknesses: [coding]",
      "    costTier: 1",
      "    speedTier: 1",
      "    sources: []",
      "    verifiedAt: 2026-11-01",
      "    confidence: inferred",
      "",
    ].join("\n");
    await writeFile(join(f.root, MODEL_GUIDE_FILE), initialYaml);

    const submit = await proposeGuideTool.execute({
      upserts: [
        sampleEntry({ vendor: "NewVendor" }),
        sampleEntry({ modelId: "added-m", routes: [{ provider: "added-prov", model: "added-m" }], vendor: "AddedVendor" }),
      ],
      removals: [{ modelId: "remove-me" }],
    }, toolCtx(lead.id));
    expect(submit.isError).toBeUndefined();
    const proposalId = (submit.structuredContent as { proposalId: string }).proposalId;

    const approved = await reviewModelGuideProposal({ workspaceId: "wks", proposalId, decision: "approve" }, f.ctx);
    expect(approved).toEqual({ status: "approved" });

    const written = await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8");
    expect(written).toContain("# Team model knowledge header comment");
    expect(written).toContain("# Keep comment on untouched entry");
    expect(written).toContain("# Comment above edited entry");
    expect(written).toContain("vendor: NewVendor");
    expect(written).toContain("added-m");
    expect(written).not.toContain("remove-me");

    // Double approve is idempotent; switching to reject is refused.
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId, decision: "approve" }, f.ctx)).resolves.toEqual({ status: "approved" });
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId, decision: "reject" }, f.ctx)).rejects.toThrow(/already reviewed/i);

    const proposalsAfter = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(proposalsAfter.proposals[0]?.status).toBe("approved");
  });

  it("refuses approval on baseline mismatch (including competing update from another Workspace) and leaves models.yaml untouched", async () => {
    const { f, lead, proposeGuideTool, toolCtx } = await setupTeam();
    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), "version: 1\nstaleAfterDays: 90\nentries: []\n");

    const propA = await proposeGuideTool.execute({
      upserts: [sampleEntry({ modelId: "shared-m", routes: [{ provider: "test", model: "shared-m" }], vendor: "VendorA" })],
    }, toolCtx(lead.id));
    const idA = (propA.structuredContent as { proposalId: string }).proposalId;

    // Second Workspace in the same Project proposes and approves a competing update to the same entry first.
    const wksB = f.addWorkspace({ id: "wks-b", title: "team-b" });
    const teamB = { ...teamFixture(), id: "team-b", workspace: "team-b" };
    await applyResearch({ workspaceId: wksB.id, team: teamB, bindings: {} }, f.ctx);
    const leadB = f.agents.find(a => a.workspaceId === wksB.id && a.labels[MEMBER_LABEL] === "lead")!;
    const sessionB = await teamSessionEnvironment({
      request: {
        agentId: leadB.id, workspaceId: wksB.id, cwd: f.root, provider: "test", purpose: "interactive",
        reason: "resume", title: "lead", background: false, labels: { [TEAM_LABEL]: teamB.id, [MEMBER_LABEL]: "lead" },
        metadata: {}, tools: [], mcpServers: {}, env: {},
      },
    }, f.ctx as never);
    const proposeB = sessionB!.tools.find(t => t.name === "swarm_propose_model_guide")!;
    const submitB = await proposeB.execute({
      upserts: [sampleEntry({ modelId: "shared-m", routes: [{ provider: "test", model: "shared-m" }], vendor: "VendorB" })],
    }, { agent: { id: leadB.id, workspaceId: wksB.id } } as never);
    const idB = (submitB.structuredContent as { proposalId: string }).proposalId;

    await expect(reviewModelGuideProposal({ workspaceId: wksB.id, proposalId: idB, decision: "approve" }, f.ctx)).resolves.toEqual({ status: "approved" });
    const committedBytes = await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8");

    // Workspace A's proposal is now stale and approval must refuse without modifying models.yaml.
    const viewsA = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(viewsA.proposals.find(p => p.id === idA)?.status).toBe("stale");
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: idA, decision: "approve" }, f.ctx)).rejects.toThrow(/changed since proposal/i);
    expect(await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")).toBe(committedBytes);
  });

  it("appends a separate .review.json on reject without altering the original proposal file or models.yaml", async () => {
    const { f, team, lead, proposeGuideTool, toolCtx } = await setupTeam();
    await rm(join(f.root, MODEL_GUIDE_FILE), { force: true });
    const submit = await proposeGuideTool.execute({ upserts: [sampleEntry()] }, toolCtx(lead.id));
    const proposalId = (submit.structuredContent as { proposalId: string }).proposalId;

    const proposalDir = join(f.root, `.agents/paseo-agent-swarm/${team.id}/proposals`);
    const originalFile = join(proposalDir, `${proposalId}.json`);
    const originalBytes = await readFile(originalFile, "utf8");

    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId, decision: "reject" }, f.ctx)).resolves.toEqual({ status: "rejected" });
    expect(await readFile(originalFile, "utf8")).toBe(originalBytes);
    expect(await readdir(proposalDir)).toEqual(expect.arrayContaining([`${proposalId}.json`, `${proposalId}.review.json`]));
    const receipt = JSON.parse(await readFile(join(proposalDir, `${proposalId}.review.json`), "utf8"));
    expect(receipt).toMatchObject({ status: "rejected", decidedAt: expect.any(String) });
    await expect(readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")).rejects.toThrow();

    // Approving after reject fails; rejecting twice is idempotent.
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId, decision: "approve" }, f.ctx)).rejects.toThrow(/already reviewed/i);
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId, decision: "reject" }, f.ctx)).resolves.toEqual({ status: "rejected" });
  });

  it("refuses reviewModelGuideProposal for a member proposal ID and rejects symlinked knowledge storage", async () => {
    const { f, team, lead, leadSession } = await setupTeam();
    const memberProposalId = randomUUID();
    const proposalsDir = join(f.root, `.agents/paseo-agent-swarm/${team.id}/proposals`);
    await mkdir(proposalsDir, { recursive: true });
    await writeFile(join(proposalsDir, `${memberProposalId}.json`), JSON.stringify({
      kind: "members",
      schemaVersion: 2,
      id: memberProposalId,
      createdAt: new Date().toISOString(),
      fromMemberId: "lead",
      fromAgentId: lead.id,
      title: "Member proposal",
      rationale: "Add QA.",
      recommendedCompositionId: "economy",
      roles: [{ id: "qa", name: "QA", promptBody: "Test carefully.", grants: [{ capability: "files.read" }] }],
      compositions: [
        {
          id: "economy",
          label: "Economy",
          tier: "economy",
          rationale: "Single tester.",
          members: [{ id: "qa-1", roleId: "qa", knowledgeRefs: ["test/m"], launchSnapshot: { provider: "test", model: "m" } }],
        },
        {
          id: "balanced",
          label: "Balanced",
          tier: "balanced",
          rationale: "Alternative model.",
          members: [{ id: "qa-1", roleId: "qa", knowledgeRefs: ["test/alternative"], launchSnapshot: { provider: "test", model: "alternative" } }],
        },
      ],
      estimates: [],
    }));

    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: memberProposalId, decision: "approve" }, f.ctx)).rejects.toThrow(/not found/i);

    const outside = await realpath(await mkdtemp(join(tmpdir(), "paseo-outside-kb-")));
    cleanups.push(() => rm(outside, { recursive: true, force: true }));
    await mkdir(join(f.root, ".agents"), { recursive: true });
    await rm(join(f.root, ".agents/swarm-knowledge"), { recursive: true, force: true });
    await symlink(outside, join(f.root, ".agents/swarm-knowledge"));
    const guideTool = leadSession!.tools.find(t => t.name === "swarm_model_guide")!;
    const symlinkRead = await guideTool.execute({}, { agent: { id: lead.id, workspaceId: "wks" } } as never);
    expect(symlinkRead.isError).toBe(true);
    expect(await readdir(outside)).toEqual([]);
    expect((await readResearch({ workspaceId: "wks" }, f.ctx)).team?.id).toBe(team.id);
  });

  it("completes interrupted approval via .approval.json write-ahead without failing baseline check", async () => {
    const { f, team, lead, proposeGuideTool, toolCtx } = await setupTeam();
    const submit = await proposeGuideTool.execute({ upserts: [sampleEntry()] }, toolCtx(lead.id));
    const proposalId = (submit.structuredContent as { proposalId: string }).proposalId;

    const entry = ModelGuideEntrySchema.parse(sampleEntry());
    const approvedBytes = serializeCommentedConfig(
      MODEL_GUIDE_FILE,
      ModelGuideSchema.parse({ version: 3, entries: [entry] }),
    );
    const resultHash = createHash("sha256").update(approvedBytes).digest("hex");
    const dir = join(f.root, `.agents/paseo-agent-swarm/${team.id}/proposals`);
    const rawRecord = JSON.parse(await readFile(join(dir, `${proposalId}.json`), "utf8"));
    const recordHash = createHash("sha256").update(canonical(rawRecord)).digest("hex");
    const entryHash = createHash("sha256").update(canonical(entry)).digest("hex");
    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), approvedBytes);
    await writeFile(join(dir, `${proposalId}.approval.json`), JSON.stringify({
      result: resultHash, recordHash, entryResults: { m: entryHash },
    }) + "\n");

    const beforeRetry = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    // An interrupted approval (models.yaml + .approval.json written without .review.json) remains pending so retry Approve is still offered rather than stale.
    expect(beforeRetry.proposals.find(p => p.id === proposalId)?.status).toBe("pending");
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId, decision: "reject" }, f.ctx)).rejects.toThrow(/already started/i);
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId, decision: "approve" }, f.ctx)).resolves.toEqual({ status: "approved" });
    expect(await readdir(dir)).toContain(`${proposalId}.review.json`);
    const afterRetry = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(afterRetry.proposals.find(p => p.id === proposalId)?.status).toBe("approved");
    expect(await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8")).toBe(approvedBytes);
  });

  it("keeps member proposal UI free of approve/reject and includes 4-language modelGuide UI text", () => {
    const proposalsView = readFileSync(resolve(__dirname, "../client/SwarmProposals.tsx"), "utf8");
    const guideView = readFileSync(resolve(__dirname, "../client/ModelGuideProposal.tsx"), "utf8");
    expect(proposalsView).not.toContain("researchModelGuideReviewRpc");
    expect(proposalsView).not.toMatch(/\b(approve|reject)\b/i);
    expect(guideView).toContain("researchModelGuideReviewRpc");
    expect(guideView).toContain("colors.");
    expect(guideView).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    for (const resource of [en, ko, ja, zh]) {
      expect(Object.keys(resource.modelGuide).sort()).toEqual(Object.keys(en.modelGuide).sort());
      for (const value of Object.values(resource.modelGuide)) expect(value.trim().length).toBeGreaterThan(0);
    }
  });
});

describe("TASK-018 5. model-researcher role template presence and zero auto-loading", () => {
  it("provides templates/roles/model-researcher.md without auto-loading it into teams or prompts", async () => {
    const template = await readFile(join(process.cwd(), "templates/roles/model-researcher.md"), "utf8");
    expect(template).toContain("swarm_propose_model_guide");

    const { f, leadSession, coderSession } = await setupTeam();
    const read = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(read.team?.roles.some(r => r.id.includes("researcher"))).toBe(false);
    expect(leadSession?.appendSystemPrompt?.join("\n")).not.toContain(template);
    expect(coderSession?.appendSystemPrompt?.join("\n")).not.toContain(template);
  });
});
