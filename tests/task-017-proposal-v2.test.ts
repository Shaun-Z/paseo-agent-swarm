import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyResearch } from "../server/research-team";
import { readSwarmProposals } from "../server/swarm-proposals";
import { createSpawnMemberTool } from "../server/swarm-spawn";
import { serializeTeamConfig } from "../server/team-config";
import { teamSessionEnvironment } from "../server/team-environment";
import { createTeamSendMessageTool } from "../server/team-messenger";
import { MEMBER_LABEL, ResearchTeamSchema, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
import { PASEO_READ_TOOLS, SwarmGrantSchema, SwarmGrantsSchema, allowsSwarmTool, deniedCapabilityIssue, withinSwarmGrant, type SwarmGrant } from "../shared/swarm-grants";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

/** The request passed validation and grant checks; the default spawn policy then refuses the fixture's non-spawn provider. */
function expectPolicyRefusal(result: { text?: string; structuredContent?: unknown }) {
  expect(result.structuredContent, result.text).toMatchObject({ status: "refused", reasons: ["provider"] });
}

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

function makeSpawnRequest(overrides: Record<string, unknown> = {}) {
  return {
    memberId: "qa-1",
    name: "QA One",
    role: {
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
    launchSnapshot: { provider: "test", model: "m", modeId: "plan", thinkingOptionId: "low" },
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
  const spawnTool = createSpawnMemberTool({
    projectRoot: f.root, workspaceId: "wks", teamId: team.id,
    senderMemberId: "lead", senderAgentId: lead.id, paseo: f.ctx.paseo,
  });
  const guideTool = leadSession!.tools.find(t => t.name === "swarm_model_guide")!;
  const proposeGuideTool = leadSession!.tools.find(t => t.name === "swarm_propose_model_guide")!;
  const sendTool = leadSession!.tools.find(t => t.name === "team_send_message")!;
  const toolCtx = (agentId = lead.id) => ({ agent: { id: agentId, workspaceId: "wks" } }) as never;

  return { f, team, lead, coderA, leadSession, spawnTool, guideTool, proposeGuideTool, sendTool, toolCtx, open };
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

  it("enforces Swarm-owned grant subset ceiling against Orchestrator parent grants in spawn validation", async () => {
    const parentGrants: SwarmGrant[] = [
      { capability: "swarm.spawn" },
      { capability: "paseo.read", scope: ["list_providers"] },
      { capability: "team.message", scope: ["coder-a"] },
    ];
    const { f, lead, spawnTool, toolCtx } = await setupTeam(team => ({
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? { ...role, grants: parentGrants } : role),
    }));

    // Exceeding parent team.message recipient scope -> rejected.
    expect(withinSwarmGrant({ capability: "team.message", scope: ["coder-a", "coder-b"] }, parentGrants)).toBe(false);
    const exceedMsg = await spawnTool.execute(makeSpawnRequest({
      role: { id: "qa", name: "QA", promptBody: "Check", grants: [{ capability: "team.message", scope: ["coder-a", "coder-b"] }] },
    }), toolCtx(lead.id));
    expect(exceedMsg.isError).toBe(true);
    expect(exceedMsg.text).toMatch(/team\.message|scope|grant/i);

    // Exceeding parent paseo.read tool scope -> rejected.
    expect(withinSwarmGrant({ capability: "paseo.read" }, parentGrants)).toBe(false);
    const exceedPaseo = await spawnTool.execute(makeSpawnRequest({
      role: { id: "qa", name: "QA", promptBody: "Check", grants: [{ capability: "paseo.read" }] },
    }), toolCtx(lead.id));
    expect(exceedPaseo.isError).toBe(true);
    expect(exceedPaseo.text).toMatch(/paseo\.read|scope|grant/i);

    // A parent Role without swarm.spawn cannot delegate or execute spawn.
    expect(withinSwarmGrant({ capability: "swarm.spawn" }, [{ capability: "swarm.propose" }])).toBe(false);

    // Denied capabilities reported cleanly via pure helper & tool execute.
    for (const cap of ["paseo.manage", "connectors.cloud"] as const) {
      expect(deniedCapabilityIssue({ capability: cap })).toMatch(/denied/i);
      const denied = await spawnTool.execute(makeSpawnRequest({
        role: { id: "qa", name: "QA", promptBody: "Check", grants: [{ capability: cap }] },
      }), toolCtx(lead.id));
      expect(denied.isError, cap).toBe(true);
    }

    // Native capabilities (files.read, shell) stay advisory for withinSwarmGrant alongside Swarm subset grants;
    // spawnTool delegates a subset of parent grants cleanly; the spawn policy then refuses the fixture provider without a session.
    expect(withinSwarmGrant({ capability: "files.read", scope: ["tests/**"] }, parentGrants)).toBe(true);
    expect(withinSwarmGrant({ capability: "shell" }, parentGrants)).toBe(true);
    const ok = await spawnTool.execute(makeSpawnRequest({
      role: {
        id: "qa",
        name: "QA",
        promptBody: "Check",
        grants: [
          { capability: "team.message", scope: ["coder-a"] },
          { capability: "paseo.read", scope: ["list_providers"] },
        ],
      },
    }), toolCtx(lead.id));
    expectPolicyRefusal(ok);
    expect(f.agents.some(a => a.labels[MEMBER_LABEL] === "qa-1")).toBe(false);
  });

  it("allows a parent Role with swarm.spawn to delegate it to a child Role and respects no-spawn parent grants", async () => {
    const { spawnTool: noSpawnTool, lead: noSpawnLead, toolCtx: noSpawnCtx } = await setupTeam(team => ({
      ...team,
      roles: team.roles.map(role => role.id === "anchor"
        ? { ...role, grants: [{ capability: "swarm.propose" }] }
        : role),
    }));
    const rejected = await noSpawnTool.execute(makeSpawnRequest({
      role: { id: "qa", name: "QA", promptBody: "Check", grants: [{ capability: "swarm.spawn" }] },
    }), noSpawnCtx(noSpawnLead.id));
    expect(rejected.isError).toBe(true);

    const { spawnTool, lead, toolCtx } = await setupTeam(team => ({
      ...team,
      roles: team.roles.map(role => role.id === "anchor"
        ? { ...role, grants: [{ capability: "swarm.propose" }, { capability: "swarm.spawn" }] }
        : role),
    }));
    const spawn = await spawnTool.execute(makeSpawnRequest({
      role: { id: "qa", name: "QA", promptBody: "Check", grants: [{ capability: "swarm.spawn" }] },
    }), toolCtx(lead.id));
    expectPolicyRefusal(spawn);
    const plain = await spawnTool.execute(makeSpawnRequest({
      memberId: "qa-2",
      role: { id: "qa2", name: "QA2", promptBody: "Check", grants: [] },
    }), toolCtx(lead.id));
    expectPolicyRefusal(plain);
  });
});

describe("TASK-017 4. Cold compact catalog waitForReady, legacy read filter, and UI static guards", () => {
  it("waits on cold compact catalog, ignores legacy member proposals in readSwarmProposals, and keeps Apply removed from SwarmProposals", async () => {
    const { f, team, lead, spawnTool, toolCtx } = await setupTeam(t => ({
      ...t,
      roles: t.roles.map(role => role.id === "anchor"
        ? { ...role, grants: [{ capability: "swarm.spawn" }] }
        : role),
    }));
    const waitForReady = vi.fn(async () => compactCatalog());
    const snapshotMock = vi.fn(async () => ({ entries: [{ provider: "compact-prov", enabled: true, status: "loading" }] }));
    (f.ctx.paseo.providers as unknown as { snapshot: typeof snapshotMock; waitForReady: typeof waitForReady }).snapshot = snapshotMock;
    (f.ctx.paseo.providers as unknown as { waitForReady: typeof waitForReady }).waitForReady = waitForReady;

    const coldRes = await spawnTool.execute(makeSpawnRequest({
      launchSnapshot: { provider: "compact-prov", model: "cm", modeId: "ask", thinkingOptionId: "medium" },
      role: { id: "qa", name: "QA", promptBody: "Compact test.", grants: [] },
    }), toolCtx(lead.id));
    expectPolicyRefusal(coldRes);
    expect(waitForReady).toHaveBeenCalledTimes(1);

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
    const listed = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(listed.proposals).toEqual([]);

    expect(existsSync(resolve(__dirname, "../client/MemberProposalReview.tsx"))).toBe(false);
    const proposalsUi = readFileSync(resolve(__dirname, "../client/SwarmProposals.tsx"), "utf8");
    expect(proposalsUi).not.toMatch(/\bresearchApplyRpc\b|\bapplyResearch\b/i);
  });
});

describe("TASK-017 5. Server-side Role grants enforcement on every tool invocation", () => {
  it("enforces team.message recipient scope and live revocation without session reset, keeping omitted grants backward-compatible", async () => {
    // 1) Omitted grants preserve the default recipient permissions for a verified session.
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

  it("enforces swarm.spawn and swarm.propose and either read grant on swarm_model_guide across live revocations", async () => {
    const { f, team, lead, spawnTool, guideTool, proposeGuideTool, toolCtx } = await setupTeam();
    expect(ResearchTeamSchema.safeParse({
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? { ...role, grants: [{ capability: "swarm.propose" }, { capability: "paseo.read" }] } : role),
    }).success).toBe(true);

    // Grant only paseo.read -> swarm_model_guide allowed, spawnTool & swarm_propose_model_guide denied.
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig("research.yaml", {
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? { ...role, grants: [{ capability: "paseo.read" }] } : role),
    }));
    expect((await guideTool.execute({}, toolCtx(lead.id))).isError).toBeUndefined();
    expect((await spawnTool.execute(makeSpawnRequest(), toolCtx(lead.id))).isError).toBe(true);
    expect((await proposeGuideTool.execute({
      upserts: [{
        modelId: "m", vendor: "V", routes: [{ provider: "test", model: "m" }], strengths: ["coding"], weaknesses: [],
        costTier: { value: 2, basis: "inferred" }, speedTier: { value: 4, basis: "inferred" }, sources: [], verifiedAt: "2026-12-03",
      }],
    }, toolCtx(lead.id))).isError).toBe(true);

    // Switch to only swarm.propose -> model guide reads and guide proposals pass, spawn remains denied without swarm.spawn.
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig("research.yaml", {
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? { ...role, grants: [{ capability: "swarm.propose" }] } : role),
    }));
    expect((await guideTool.execute({}, toolCtx(lead.id))).isError).toBeUndefined();
    expect((await spawnTool.execute(makeSpawnRequest({
      role: { id: "qa", name: "QA", promptBody: "Check.", grants: [{ capability: "files.read" }] },
    }), toolCtx(lead.id))).isError).toBe(true);
    expect((await proposeGuideTool.execute({
      upserts: [{
        modelId: "m", vendor: "V", routes: [{ provider: "test", model: "m" }], strengths: ["coding"], weaknesses: [],
        costTier: { value: 2, basis: "inferred" }, speedTier: { value: 4, basis: "inferred" }, sources: [], verifiedAt: "2026-12-03",
      }],
    }, toolCtx(lead.id))).isError).toBeUndefined();

    // Switch to only swarm.spawn -> empty-grant spawn allowed immediately, model guide tools denied.
    const noExtraGrantsSpawn = makeSpawnRequest({
      role: { id: "qa", name: "QA", promptBody: "Check.", grants: [] },
    });
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig("research.yaml", {
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? { ...role, grants: [{ capability: "swarm.spawn" }] } : role),
    }));
    expectPolicyRefusal(await spawnTool.execute(noExtraGrantsSpawn, toolCtx(lead.id)));
    expect((await guideTool.execute({}, toolCtx(lead.id))).isError).toBe(true);
    expect((await proposeGuideTool.execute({
      upserts: [{
        modelId: "m", vendor: "V", routes: [{ provider: "test", model: "m" }], strengths: ["coding"], weaknesses: [],
        costTier: { value: 2, basis: "inferred" }, speedTier: { value: 4, basis: "inferred" }, sources: [], verifiedAt: "2026-12-03",
      }],
    }, toolCtx(lead.id))).isError).toBe(true);

    // grants: [] denies all three tools immediately.
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig("research.yaml", {
      ...team,
      roles: team.roles.map(role => role.id === "anchor" ? { ...role, grants: [] } : role),
    }));
    expect((await guideTool.execute({}, toolCtx(lead.id))).isError).toBe(true);
    expect((await spawnTool.execute(noExtraGrantsSpawn, toolCtx(lead.id))).isError).toBe(true);
    expect((await proposeGuideTool.execute({
      upserts: [{
        modelId: "m", vendor: "V", routes: [{ provider: "test", model: "m" }], strengths: ["coding"], weaknesses: [],
        costTier: { value: 2, basis: "inferred" }, speedTier: { value: 4, basis: "inferred" }, sources: [], verifiedAt: "2026-12-03",
      }],
    }, toolCtx(lead.id))).isError).toBe(true);
  });
});
