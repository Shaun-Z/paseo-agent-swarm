import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectMemberProposal } from "../server/member-selections";
import { applyResearch } from "../server/research-team";
import { readSwarmProposals } from "../server/swarm-proposals";
import { serializeTeamConfig } from "../server/team-config";
import { teamSessionEnvironment } from "../server/team-environment";
import { createTeamSendMessageTool } from "../server/team-messenger";
import { en, ja, ko, zh } from "../shared/messages";
import { MODEL_GUIDE_FILE } from "../shared/model-guide";
import {
  MemberProposalV2Schema,
  StoredMemberProposalV2Schema,
  estimateCompositions,
  validateMemberProposalV2,
} from "../shared/member-proposal-v2";
import { MEMBER_LABEL, ResearchTeamSchema, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
import { PASEO_READ_TOOLS, SwarmGrantSchema, SwarmGrantsSchema, allowsSwarmTool, deniedCapabilityIssue } from "../shared/swarm-grants";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function catalogSnapshot() {
  return {
    entries: [
      {
        provider: "test",
        enabled: true,
        status: "ready",
        modes: [{ id: "auto", label: "Auto" }, { id: "plan", label: "Plan" }, { id: "ask", label: "Ask" }],
        models: [
          {
            id: "m",
            label: "Model M",
            isSelectable: true,
            defaultThinkingOptionId: "medium",
            thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
          },
          {
            id: "alternative",
            label: "Model Alt",
            isSelectable: true,
            thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
          },
          { id: "hidden", label: "Hidden", isSelectable: false },
        ],
      },
      {
        provider: "other",
        enabled: true,
        status: "ready",
        modes: [{ id: "auto", label: "Auto" }],
        models: [{ id: "m", label: "Other M", isSelectable: true }],
      },
      { provider: "disabled-prov", enabled: false, status: "ready", models: [{ id: "m", label: "Disabled" }] },
    ],
  };
}

function compactCatalog() {
  return {
    entries: [],
    compactSnapshot: {
      entries: [
        {
          provider: "compact-prov",
          enabled: true,
          status: "ready",
          modes: [{ id: "ask" }],
          models: [{ id: "cm", label: "CM", isSelectable: true, thinkingSet: 0 }],
        },
      ],
      thinkingSets: [{ options: [{ id: "medium", label: "Medium" }], defaultOptionId: "medium" }],
    },
  };
}

function makeV2Proposal(overrides: Record<string, unknown> = {}) {
  return {
    title: "Add reviewer and specialist",
    rationale: "Need independent verification before landing changes.",
    references: [{ title: "ADR", url: "https://example.com/adr", note: "T1 and T7" }],
    recommendedCompositionId: "economy",
    roles: [
      {
        id: "qa",
        name: "QA",
        promptBody: "Verify behavior independently.",
        grants: [
          { capability: "files.read", scope: ["tests/**", "shared/*.ts"] },
          { capability: "team.message", scope: ["lead", "coder-a"] },
          { capability: "web.fetch", scope: ["docs.example.com"] },
          { capability: "paseo.read", scope: ["list_providers", "list_models"] },
        ],
      },
    ],
    compositions: [
      {
        id: "economy",
        label: "Economy",
        tier: "economy",
        rationale: "Single low-thinking reviewer.",
        members: [{
          id: "qa-1",
          roleId: "qa",
          name: "QA One",
          knowledgeRefs: ["test/m"],
          launchSnapshot: { provider: "test", model: "m", modeId: "plan", thinkingOptionId: "low" },
        }],
      },
      {
        id: "balanced",
        label: "Balanced",
        tier: "balanced",
        rationale: "Higher-cost alternative model.",
        members: [{
          id: "qa-1",
          roleId: "qa",
          name: "QA One",
          knowledgeRefs: ["test/alternative"],
          launchSnapshot: { provider: "test", model: "alternative", modeId: "ask", thinkingOptionId: "high" },
        }],
      },
    ],
    ...overrides,
  };
}

async function setupTeam(teamOverride?: (team: ResearchTeam) => ResearchTeam) {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  f.setProvidersSnapshot(catalogSnapshot());

  await mkdir(join(f.root, "prompts"), { recursive: true });
  await writeFile(join(f.root, "prompts/common.md"), "Common");
  await writeFile(join(f.root, "prompts/anchor.md"), "Anchor");
  await writeFile(join(f.root, "prompts/programmer.md"), "Programmer");

  const base = teamFixture();
  const team = teamOverride ? teamOverride(base) : base;
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const lead = f.agents.find(a => a.labels[MEMBER_LABEL] === "lead")!;
  const coderA = f.agents.find(a => a.labels[MEMBER_LABEL] === "coder-a")!;

  const open = async (agentId: string, memberId: string) =>
    teamSessionEnvironment({
      request: {
        agentId, workspaceId: "wks", cwd: f.root, provider: "test", purpose: "interactive",
        reason: "resume", title: memberId, background: false,
        labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: memberId },
        metadata: {}, tools: [], mcpServers: {}, env: {},
      },
    }, f.ctx as never);

  const leadSession = await open(lead.id, "lead");
  const proposeTool = leadSession!.tools.find(t => t.name === "swarm_propose_members")!;
  const guideTool = leadSession!.tools.find(t => t.name === "swarm_model_guide")!;
  const proposeGuideTool = leadSession!.tools.find(t => t.name === "swarm_propose_model_guide")!;
  const sendTool = leadSession!.tools.find(t => t.name === "team_send_message")!;
  const toolCtx = (agentId = lead.id) => ({ agent: { id: agentId, workspaceId: "wks" } }) as never;

  return { f, team, lead, coderA, leadSession, proposeTool, guideTool, proposeGuideTool, sendTool, toolCtx, open };
}

async function seedModelsYaml(root: string, opts: { testMTier?: number; altTier?: number; verifiedAt?: string } = {}) {
  const verifiedAt = opts.verifiedAt ?? new Date().toISOString().slice(0, 10);
  await mkdir(join(root, ".agents/swarm-knowledge"), { recursive: true });
  await writeFile(join(root, MODEL_GUIDE_FILE), [
    "version: 1",
    "staleAfterDays: 90",
    "entries:",
    ...(opts.testMTier !== undefined ? [
      "  - provider: test",
      "    model: m",
      "    vendor: TestVendor",
      "    strengths: [coding]",
      "    weaknesses: []",
      `    costTier: ${opts.testMTier}`,
      "    speedTier: 4",
      "    sources: []",
      `    verifiedAt: ${verifiedAt}`,
      "    confidence: inferred",
    ] : []),
    ...(opts.altTier !== undefined ? [
      "  - provider: test",
      "    model: alternative",
      "    vendor: TestVendor",
      "    strengths: [coding, research-synthesis]",
      "    weaknesses: []",
      `    costTier: ${opts.altTier}`,
      "    speedTier: 2",
      "    sources: []",
      `    verifiedAt: ${verifiedAt}`,
      "    confidence: inferred",
    ] : []),
    "",
  ].join("\n"));
}

describe("TASK-017 1. Canonical capability grants and typed scopes", () => {
  it("accepts the fixed capability vocabulary with valid typed scopes and rejects invalid scopes/aliases/denied caps", () => {
    expect(PASEO_READ_TOOLS).toEqual(["list_providers", "list_models", "inspect_provider"]);
    expect(SwarmGrantsSchema.safeParse([
      { capability: "files.read", scope: ["src/**/*.ts", "README.md"] },
      { capability: "files.write", scope: ["tests/*.test.ts"] },
      { capability: "shell" },
      { capability: "web.search" },
      { capability: "web.fetch", scope: ["Docs.Anthropic.com"] },
      { capability: "team.message", scope: "*" },
      { capability: "team.message", scope: ["coder-a", "lead"] },
      { capability: "swarm.propose" },
      { capability: "swarm.spawn" },
      { capability: "paseo.read", scope: ["list_providers", "list_models", "inspect_provider"] },
    ]).success).toBe(true);

    // Denied capabilities give distinct reasons; spawn is now a canonical capability.
    expect(deniedCapabilityIssue({ capability: "swarm.spawn" })).toBeUndefined();
    expect(deniedCapabilityIssue({ capability: "paseo.manage" })).toMatch(/denied/i);
    expect(deniedCapabilityIssue({ capability: "connectors.cloud" })).toMatch(/denied/i);

    // Unknown/alias capabilities and denied capabilities fail schema parse.
    for (const bad of [
      { capability: "read_file" },
      { capability: "bash" },
      { capability: "paseo.manage" },
      { capability: "connectors.cloud" },
      { capability: "shell", scope: ["ls"] },
      { capability: "web.search", scope: ["google.com"] },
      { capability: "swarm.propose", scope: ["members"] },
      { capability: "files.read", scope: ["/etc/passwd"] },
      { capability: "files.read", scope: ["../secret.txt"] },
      { capability: "files.write", scope: ["src/../outside"] },
      { capability: "files.write", scope: ["C:\\temp\\a"] },
      { capability: "team.message", scope: ["*"] },
      { capability: "web.fetch", scope: ["https://example.com"] },
      { capability: "web.fetch", scope: ["example.com:8443"] },
      { capability: "web.fetch", scope: ["example.com/path"] },
      { capability: "paseo.read", scope: ["run_command"] },
    ]) {
      expect(SwarmGrantSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("enforces Swarm-owned grant subset ceiling against Orchestrator parent grants in proposal validation", async () => {
    const { f, lead, proposeTool, toolCtx } = await setupTeam(team => ({
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? {
        ...role,
        grants: [
          { capability: "swarm.propose" },
          { capability: "paseo.read", scope: ["list_providers"] },
          { capability: "team.message", scope: ["coder-a"] },
        ],
      } : role),
    }));

    // Exceeding parent team.message recipient scope -> rejected.
    const exceedMsg = await proposeTool.execute(makeV2Proposal({
      roles: [{ id: "qa", name: "QA", promptBody: "Check", grants: [{ capability: "team.message", scope: ["coder-a", "coder-b"] }] }],
    }), toolCtx(lead.id));
    expect(exceedMsg.isError).toBe(true);
    expect(exceedMsg.text).toContain("roles.0.grants.0");

    // Exceeding parent paseo.read tool scope -> rejected.
    const exceedPaseo = await proposeTool.execute(makeV2Proposal({
      roles: [{ id: "qa", name: "QA", promptBody: "Check", grants: [{ capability: "paseo.read" }] }],
    }), toolCtx(lead.id));
    expect(exceedPaseo.isError).toBe(true);
    expect(exceedPaseo.text).toContain("roles.0.grants.0");

    // A parent Role without swarm.spawn cannot delegate it.
    const noSpawn = await proposeTool.execute(makeV2Proposal({
      roles: [{ id: "qa", name: "QA", promptBody: "Check", grants: [{ capability: "swarm.spawn" }] }],
    }), toolCtx(lead.id));
    expect(noSpawn.isError).toBe(true);
    expect(noSpawn.text).toMatch(/roles\.0\.grants\.0.*exceeds the Orchestrator/i);

    // Denied capabilities reported cleanly even in tool execute.
    for (const [cap, expected] of [
      ["paseo.manage", /denied/i],
      ["connectors.cloud", /denied/i],
    ] as const) {
      const denied = await proposeTool.execute(makeV2Proposal({
        roles: [{ id: "qa", name: "QA", promptBody: "Check", grants: [{ capability: cap }] }],
      }), toolCtx(lead.id));
      expect(denied.isError, cap).toBe(true);
      expect(denied.text, cap).toMatch(expected);
    }

    // Native capabilities (files.read, shell) stay advisory alongside Swarm subset grants -> accepted.
    const ok = await proposeTool.execute(makeV2Proposal({
      roles: [{
        id: "qa",
        name: "QA",
        promptBody: "Check",
        grants: [
          { capability: "files.read", scope: ["tests/**"] },
          { capability: "shell" },
          { capability: "team.message", scope: ["coder-a"] },
          { capability: "paseo.read", scope: ["list_providers"] },
        ],
      }],
    }), toolCtx(lead.id));
    expect(ok.isError).toBeUndefined();
    expect(f.agents.some(a => a.labels[MEMBER_LABEL] === "qa-1")).toBe(false);
  });

  it("allows a parent Role with swarm.spawn to delegate it to a child Role", async () => {
    const { proposeTool, lead, toolCtx } = await setupTeam(team => ({
      ...team,
      roles: team.roles.map(role => role.id === "anchor"
        ? { ...role, grants: [{ capability: "swarm.propose" }, { capability: "swarm.spawn" }] }
        : role),
    }));
    const spawn = await proposeTool.execute(makeV2Proposal({
      roles: [{ id: "qa", name: "QA", promptBody: "Check", grants: [{ capability: "swarm.spawn" }] }],
    }), toolCtx(lead.id));
    expect(spawn.isError, spawn.text).toBeUndefined();
    const plain = await proposeTool.execute(makeV2Proposal({
      roles: [{ id: "qa", name: "QA", promptBody: "Check", grants: [] }],
    }), toolCtx(lead.id));
    expect(plain.isError, plain.text).toBeUndefined();
  });
});

describe("TASK-017 2 & 3. Compositions, cost computation, recommendation rationale, and legacy v1 handling", () => {
  it("requires 2-4 compositions, supports all 4 tiers, rejects raw featureValues/cost claims, and checks compact + loading catalogs", async () => {
    const team = teamFixture();
    const snap = catalogSnapshot();

    // <2 and >4 compositions rejected.
    const comps = makeV2Proposal().compositions;
    expect(validateMemberProposalV2(makeV2Proposal({ compositions: [comps[0]] }), team, snap).proposal).toBeUndefined();
    const fourOk = validateMemberProposalV2(makeV2Proposal({
      compositions: [
        comps[0],
        { ...comps[1], id: "balanced", tier: "balanced" },
        { ...comps[1], id: "premium", tier: "premium" },
        { ...comps[1], id: "custom", tier: "custom" },
      ],
    }), team, snap);
    expect(fourOk.proposal).toBeDefined();
    expect(validateMemberProposalV2(makeV2Proposal({
      compositions: [
        comps[0], comps[1],
        { ...comps[1], id: "c3", tier: "premium" },
        { ...comps[1], id: "c4", tier: "custom" },
        { ...comps[1], id: "c5", tier: "custom" },
      ],
    }), team, snap).proposal).toBeUndefined();

    // Unknown tier, raw featureValues, and client cost claims rejected.
    expect(validateMemberProposalV2(makeV2Proposal({
      compositions: [{ ...comps[0], tier: "ultra" }, comps[1]],
    }), team, snap).proposal).toBeUndefined();
    expect(validateMemberProposalV2(makeV2Proposal({
      compositions: [
        { ...comps[0], members: [{ ...comps[0].members[0], launchSnapshot: { provider: "test", model: "m", featureValues: { a: true } } }] },
        comps[1],
      ],
    }), team, snap).proposal).toBeUndefined();
    expect(validateMemberProposalV2(makeV2Proposal({
      compositions: [{ ...comps[0], estimatedCost: 1 }, comps[1]],
    }), team, snap).proposal).toBeUndefined();

    // Secret in recommendationRationale is never echoed.
    const secret = "sk-ant-api03-SecretRationaleNeverEcho1234567890";
    const secretRes = validateMemberProposalV2(makeV2Proposal({ recommendationRationale: `because ${secret}` }), team, snap);
    expect(secretRes.proposal).toBeUndefined();
    expect(JSON.stringify(secretRes)).not.toContain(secret);

    // Compact catalog + cold loading catalog work via tool.
    const { f, lead, proposeTool, toolCtx } = await setupTeam();
    const waitForReady = vi.fn(async () => compactCatalog());
    const snapshotMock = vi.fn(async () => ({ entries: [{ provider: "compact-prov", enabled: true, status: "loading" }] }));
    (f.ctx.paseo.providers as unknown as { snapshot: typeof snapshotMock; waitForReady: typeof waitForReady }).snapshot = snapshotMock;
    (f.ctx.paseo.providers as unknown as { waitForReady: typeof waitForReady }).waitForReady = waitForReady;

    const compactProposal = makeV2Proposal({
      compositions: [
        {
          id: "economy", label: "Eco", tier: "economy", rationale: "Compact 1.",
          members: [{ id: "qa-1", roleId: "qa", knowledgeRefs: ["compact-prov/cm"], launchSnapshot: { provider: "compact-prov", model: "cm", modeId: "ask", thinkingOptionId: "medium" } }],
        },
        {
          id: "balanced", label: "Bal", tier: "balanced", rationale: "Compact 2.",
          members: [{ id: "qa-1", roleId: "qa", knowledgeRefs: ["compact-prov/cm"], launchSnapshot: { provider: "compact-prov", model: "cm", modeId: "ask", thinkingOptionId: "medium" } }],
        },
      ],
    });
    const coldRes = await proposeTool.execute(compactProposal, toolCtx(lead.id));
    expect(coldRes.isError).toBeUndefined();
    expect(waitForReady).toHaveBeenCalledTimes(1);
  });

  it("computes relative cost from models.yaml, tracks missing/stale knowledge refs, and requires rationale when not cheapest known", async () => {
    const { f, team, lead, proposeTool, toolCtx } = await setupTeam();
    await seedModelsYaml(f.root, { testMTier: 2, altTier: 5, verifiedAt: "2026-09-04" });

    // Balanced (cost 5) recommended over Economy (cost 2) without recommendationRationale -> rejected.
    const noRationale = await proposeTool.execute(makeV2Proposal({
      recommendedCompositionId: "balanced",
    }), toolCtx(lead.id));
    expect(noRationale.isError).toBe(true);
    expect(noRationale.text).toContain("recommendationRationale");

    // With recommendationRationale -> accepted; verify estimates & stale/current status on boundary dates.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z")); // 2026-09-04 is day 90 (current)
    const withRationale = await proposeTool.execute(makeV2Proposal({
      recommendedCompositionId: "balanced",
      recommendationRationale: "Higher synthesis tier justifies extra cost.",
    }), toolCtx(lead.id));
    expect(withRationale.isError).toBeUndefined();

    const day90View = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals[0]!;
    expect(day90View.kind === "members" && day90View.schemaVersion === 2).toBe(true);
    if (day90View.kind === "members" && day90View.schemaVersion === 2) {
      expect(day90View.estimates).toEqual([
        { id: "economy", knownSum: 2, missingMemberIds: [], knowledge: [{ reference: "test/m", status: "current" }] },
        { id: "balanced", knownSum: 5, missingMemberIds: [], knowledge: [{ reference: "test/alternative", status: "current" }] },
      ]);
    }

    // Advance one day -> day 91 -> knowledge refs become stale; remove altTier -> partially unknown (missingMemberIds).
    vi.setSystemTime(new Date("2026-12-04T12:00:00Z"));
    const day91View = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals[0]!;
    if (day91View.kind === "members" && day91View.schemaVersion === 2) {
      expect(day91View.estimates.every(e => e.knowledge[0]?.status === "stale")).toBe(true);
    }

    await seedModelsYaml(f.root, { testMTier: 2, verifiedAt: "2026-12-03" }); // altTier removed
    const missingView = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals[0]!;
    if (missingView.kind === "members" && missingView.schemaVersion === 2) {
      expect(missingView.estimates.find(e => e.id === "balanced")).toEqual({
        id: "balanced", knownSum: 0, missingMemberIds: ["qa-1"], knowledge: [{ reference: "test/alternative", status: "missing" }],
      });
    }

    // Partially unknown composition recommended over complete known-cost composition without rationale -> rejected.
    const partialNoRationale = validateMemberProposalV2(makeV2Proposal({ recommendedCompositionId: "balanced" }), team, catalogSnapshot(), undefined);
    // When both lack knowledge entries, neither is known complete, so estimateCompositions records missingMemberIds for both.
    expect(estimateCompositions(MemberProposalV2Schema.parse(makeV2Proposal()), undefined, new Date())).toEqual([
      { id: "economy", knownSum: 0, missingMemberIds: ["qa-1"], knowledge: [{ reference: "test/m", status: "missing" }] },
      { id: "balanced", knownSum: 0, missingMemberIds: ["qa-1"], knowledge: [{ reference: "test/alternative", status: "missing" }] },
    ]);
    expect(partialNoRationale.proposal).toBeDefined();

    const mixedRes = await proposeTool.execute(makeV2Proposal({ recommendedCompositionId: "balanced" }), toolCtx(lead.id));
    expect(mixedRes.isError).toBe(true);
    expect(mixedRes.text).toContain("recommendationRationale");
  });

  it("rejects new v1 submissions and renders legacy v1 files as needs-resubmission and non-selectable", async () => {
    const { f, team, lead, proposeTool, toolCtx } = await setupTeam();
    const v1Reject = await proposeTool.execute({
      title: "Old v1", rationale: "Legacy",
      roles: [{ id: "qa", name: "QA", promptBody: "Test" }],
      members: [{ id: "qa-1", roleId: "qa", launchSnapshot: { provider: "test", model: "m" } }],
    }, toolCtx(lead.id));
    expect(v1Reject.isError).toBe(true);

    const legacyId = "22222222-2222-4222-8222-222222222222";
    const dir = join(f.root, `.agents/paseo-agent-swarm/${team.id}/proposals`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${legacyId}.json`), JSON.stringify({
      id: legacyId, createdAt: "2026-12-03T01:00:00.000Z", fromMemberId: "lead", fromAgentId: lead.id,
      proposal: {
        title: "Old v1", rationale: "Legacy",
        roles: [{ id: "qa", name: "QA", promptBody: "Test", tools: { allow: ["read_file"] } }],
        members: [{ id: "qa-1", roleId: "qa", launchSnapshot: { provider: "test", model: "m" } }],
      },
      validation: { checkedAt: "2026-12-03T01:00:00.000Z", issues: [], canSpawnRoleIds: [] },
    }) + "\n");

    const list = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(list.proposals).toHaveLength(1);
    expect(list.proposals[0]).toMatchObject({ kind: "members", schemaVersion: 1, status: "needs-resubmission" });

    await expect(selectMemberProposal({
      workspaceId: "wks", proposalId: legacyId, compositionId: "economy", overrides: {},
    }, f.ctx)).rejects.toThrow(/version 2/i);
  });
});

describe("TASK-017 4. Selection, catalog validation, append-only concurrency, no Apply, and 4 languages", () => {
  it("validates catalog choices/features, saves append-only <id>.selection.<n>.json without mutating earlier files, preserves overrides across nulls/concurrency, and has no Apply", async () => {
    const { f, team, lead, proposeTool, toolCtx } = await setupTeam();
    (f.ctx.paseo.providers as unknown as {
      listFeatures: (opts: { featureValues?: Record<string, unknown> }) => Promise<unknown>;
    }).listFeatures = vi.fn(async () => ({
      provider: "test/alternative",
      requestId: "f1",
      fetchedAt: new Date().toISOString(),
      error: null,
      features: [
        { id: "sandbox", type: "toggle" },
        { id: "effort", type: "select", options: [{ id: "max", label: "Max" }] },
      ],
    }));

    const submit = await proposeTool.execute(makeV2Proposal(), toolCtx(lead.id));
    expect(submit.isError).toBeUndefined();
    const proposalId = (submit.structuredContent as { proposalId: string }).proposalId;

    // Off-catalog overrides (provider, model, mode, thinking, feature, unknown member/composition) rejected.
    await expect(selectMemberProposal({
      workspaceId: "wks", proposalId, compositionId: "missing-comp", overrides: {},
    }, f.ctx)).rejects.toThrow(/composition not found/i);
    await expect(selectMemberProposal({
      workspaceId: "wks", proposalId, compositionId: "economy", overrides: { ghost: { model: "alternative" } },
    }, f.ctx)).rejects.toThrow(/member of the selected composition/i);
    await expect(selectMemberProposal({
      workspaceId: "wks", proposalId, compositionId: "economy", overrides: { "qa-1": { model: "hidden" } },
    }, f.ctx)).rejects.toThrow(/launch settings/i);
    await expect(selectMemberProposal({
      workspaceId: "wks", proposalId, compositionId: "economy", overrides: { "qa-1": { thinkingOptionId: "ultra" } },
    }, f.ctx)).rejects.toThrow(/launch settings/i);
    await expect(selectMemberProposal({
      workspaceId: "wks", proposalId, compositionId: "economy", overrides: { "qa-1": { model: "alternative", featureValues: { effort: "bogus" } } },
    }, f.ctx)).rejects.toThrow(/provider features/i);

    // Selection 1 with custom overrides + features.
    const sel1 = await selectMemberProposal({
      workspaceId: "wks",
      proposalId,
      compositionId: "balanced",
      overrides: { "qa-1": { model: "m", modeId: "auto", thinkingOptionId: "medium", featureValues: { sandbox: true } } },
    }, f.ctx);
    expect(sel1).toMatchObject({
      proposalId,
      sequence: 1,
      compositionId: "balanced",
      overrides: { "qa-1": { model: "m", modeId: "auto", thinkingOptionId: "medium", featureValues: { sandbox: true } } },
    });

    const dir = join(f.root, `.agents/paseo-agent-swarm/${team.id}/proposals`);
    const sourcePath = join(dir, `${proposalId}.json`);
    const sourceBytes = await readFile(sourcePath, "utf8");
    const sel1Path = join(dir, `${proposalId}.selection.1.json`);
    const sel1Bytes = await readFile(sel1Path, "utf8");

    // Concurrent selections serialize under Project lock and append .selection.2.json & .selection.3.json without modifying .selection.1.json or source proposal.
    const [r2, r3] = await Promise.all([
      selectMemberProposal({
        workspaceId: "wks", proposalId, compositionId: "economy",
        overrides: { "qa-1": { modeId: null, thinkingOptionId: null, featureValues: null } },
      }, f.ctx),
      selectMemberProposal({
        workspaceId: "wks", proposalId, compositionId: "economy",
        overrides: { "qa-1": { provider: "other", model: "m", modeId: "auto", thinkingOptionId: null } },
      }, f.ctx),
    ]);
    expect([r2.sequence, r3.sequence].sort()).toEqual([2, 3]);
    expect(await readFile(sourcePath, "utf8")).toBe(sourceBytes);
    expect(await readFile(sel1Path, "utf8")).toBe(sel1Bytes);
    expect(existsSync(join(dir, `${proposalId}.selection.2.json`))).toBe(true);
    expect(existsSync(join(dir, `${proposalId}.selection.3.json`))).toBe(true);

    // Malformed stored proposal JSON fails with a generic error without leaking raw JSON syntax errors.
    const corruptId = "33333333-3333-4333-8333-333333333333";
    await writeFile(join(dir, `${corruptId}.json`), "{broken_json");
    await expect(selectMemberProposal({
      workspaceId: "wks", proposalId: corruptId, compositionId: "economy", overrides: {},
    }, f.ctx)).rejects.toThrow("The stored member proposal is invalid.");

    // Reading proposals preserves latest selection without overwriting user overrides or creating sessions.
    const views = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    const v = views.proposals[0]!;
    if (v.kind === "members" && v.schemaVersion === 2) {
      expect(v.selection?.sequence).toBe(3);
      expect(v.selection?.overrides).toEqual(r3.sequence === 3 ? r3.overrides : r2.overrides);
    }
    expect(f.creates.some(c => c.labels[MEMBER_LABEL] === "qa-1")).toBe(false);

    // UI static guards: catalogOnly & Map-backed drafts in MemberProposalReview, NO Apply action, 4-language parity.
    const reviewUi = readFileSync(resolve(__dirname, "../client/MemberProposalReview.tsx"), "utf8");
    const proposalsUi = readFileSync(resolve(__dirname, "../client/SwarmProposals.tsx"), "utf8");
    expect(reviewUi).toContain("catalogOnly");
    expect(reviewUi).toContain("new Map");
    expect(reviewUi).toContain("researchMemberSelectionRpc");
    expect(reviewUi).not.toMatch(/\bresearchApplyRpc\b|\bapplyResearch\b/i);
    expect(proposalsUi).not.toMatch(/\bresearchApplyRpc\b|\bapplyResearch\b/i);
    expect(proposalsUi).toContain("memberProposal.legacy");
    expect(reviewUi).toContain("colors.");
    expect(reviewUi).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(en.memberProposal.legacy).toMatch(/v1|resubmission/i);
    for (const resource of [en, ko, ja, zh]) {
      expect(Object.keys(resource.memberProposal).sort()).toEqual(Object.keys(en.memberProposal).sort());
      for (const value of Object.values(resource.memberProposal)) expect(value.trim().length).toBeGreaterThan(0);
    }
  });
});

describe("TASK-017 5. Server-side Role grants enforcement on every tool invocation", () => {
  it("enforces team.message recipient scope and live revocation without session reset, keeping omitted grants backward-compatible", async () => {
    // 1) Omitted grants preserves defaults (even standalone createTeamSendMessageTool without session agent).
    const { f, team, lead, sendTool, toolCtx } = await setupTeam();
    const defaultSend = await sendTool.execute({
      toMemberId: "coder-a", threadId: "t1", summary: "Hello", body: "Default grants allow send.",
    }, toolCtx(lead.id));
    expect(defaultSend.isError).toBeUndefined();

    // 2) Grant team.message scoped to coder-a only -> coder-a allowed, coder-b denied.
    const scoped: ResearchTeam = {
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? { ...role, grants: [{ capability: "team.message", scope: ["coder-a"] }] } : role),
    };
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig("research.yaml", scoped));

    const toA = await sendTool.execute({
      toMemberId: "coder-a", threadId: "t1", summary: "For A", body: "In scope.",
    }, toolCtx(lead.id));
    expect(toA.isError).toBeUndefined();

    const toB = await sendTool.execute({
      toMemberId: "coder-b", threadId: "t1", summary: "For B", body: "Out of scope.",
    }, toolCtx(lead.id));
    expect(toB.isError).toBe(true);
    expect(toB.text).toMatch(/team\.message/i);

    // 3) Revoke team.message in saved definition (grants: []) -> immediately denied on next call with NO session reset.
    const revoked: ResearchTeam = {
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? { ...role, grants: [] } : role),
    };
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig("research.yaml", revoked));

    const afterRevoke = await sendTool.execute({
      toMemberId: "coder-a", threadId: "t1", summary: "Blocked", body: "Should fail closed.",
    }, toolCtx(lead.id));
    expect(afterRevoke.isError).toBe(true);

    // 4) Archived/mismatched agent fails closed when grants are configured.
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig("research.yaml", scoped));
    lead.archivedAt = "now";
    const archivedCall = await sendTool.execute({
      toMemberId: "coder-a", threadId: "t1", summary: "Archived", body: "Should fail closed.",
    }, toolCtx(lead.id));
    expect(archivedCall.isError).toBe(true);
    lead.archivedAt = null;

    // 5) Direct missing role or corrupt definition fails closed.
    expect(allowsSwarmTool(undefined, "team.message", "coder-a")).toBe(false);
    const directSend = createTeamSendMessageTool({
      projectRoot: f.root, projectId: "prj", projectName: "prj", workspaceId: "wks", teamId: team.id,
      senderMemberId: "lead", senderAgentId: lead.id, paseo: f.ctx.paseo, ensureStorage: async () => ({}),
    });
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), "broken: [");
    const corrupt = await directSend.execute({ toMemberId: "coder-a", threadId: "t1", summary: "Fail", body: "Closed" }, toolCtx(lead.id));
    expect(corrupt.isError).toBe(true);
  });

  it("enforces swarm.propose on propose tools and paseo.read on swarm_model_guide across live definition revocations", async () => {
    const { f, team, lead, proposeTool, guideTool, proposeGuideTool, toolCtx } = await setupTeam();
    expect(ResearchTeamSchema.safeParse({
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? { ...role, grants: [{ capability: "swarm.propose" }, { capability: "paseo.read" }] } : role),
    }).success).toBe(true);

    // Grant only paseo.read -> swarm_model_guide allowed, swarm_propose_members & swarm_propose_model_guide denied.
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig("research.yaml", {
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? { ...role, grants: [{ capability: "paseo.read" }] } : role),
    }));
    expect((await guideTool.execute({}, toolCtx(lead.id))).isError).toBeUndefined();
    expect((await proposeTool.execute(makeV2Proposal(), toolCtx(lead.id))).isError).toBe(true);
    expect((await proposeGuideTool.execute({
      upserts: [{
        modelId: "m", vendor: "V", routes: [{ provider: "test", model: "m" }], strengths: ["coding"], weaknesses: [],
        costTier: { value: 2, basis: "inferred" }, speedTier: { value: 4, basis: "inferred" }, sources: [], verifiedAt: "2026-12-03",
      }],
    }, toolCtx(lead.id))).isError).toBe(true);

    // Switch to only swarm.propose -> propose tools pass, swarm_model_guide denied (no session reset).
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig("research.yaml", {
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? { ...role, grants: [{ capability: "swarm.propose" }] } : role),
    }));
    expect((await guideTool.execute({}, toolCtx(lead.id))).isError).toBe(true);
    // Proposing team.message / paseo.read exceeds the Orchestrator's swarm.propose-only grant ceiling:
    expect((await proposeTool.execute(makeV2Proposal(), toolCtx(lead.id))).isError).toBe(true);
    // Proposing only advisory native capabilities succeeds under swarm.propose:
    const nativeOnlyProposal = makeV2Proposal({
      roles: [{ id: "qa", name: "QA", promptBody: "Check.", grants: [{ capability: "files.read" }] }],
    });
    expect((await proposeTool.execute(nativeOnlyProposal, toolCtx(lead.id))).isError).toBeUndefined();
    expect((await proposeGuideTool.execute({
      upserts: [{
        modelId: "m", vendor: "V", routes: [{ provider: "test", model: "m" }], strengths: ["coding"], weaknesses: [],
        costTier: { value: 2, basis: "inferred" }, speedTier: { value: 4, basis: "inferred" }, sources: [], verifiedAt: "2026-12-03",
      }],
    }, toolCtx(lead.id))).isError).toBeUndefined();

    // grants: [] denies all three tools immediately.
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig("research.yaml", {
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? { ...role, grants: [] } : role),
    }));
    expect((await guideTool.execute({}, toolCtx(lead.id))).isError).toBe(true);
    expect((await proposeTool.execute(nativeOnlyProposal, toolCtx(lead.id))).isError).toBe(true);
    expect((await proposeGuideTool.execute({
      upserts: [{
        modelId: "m", vendor: "V", routes: [{ provider: "test", model: "m" }], strengths: ["coding"], weaknesses: [],
        costTier: { value: 2, basis: "inferred" }, speedTier: { value: 4, basis: "inferred" }, sources: [], verifiedAt: "2026-12-03",
      }],
    }, toolCtx(lead.id))).isError).toBe(true);
  });
});
