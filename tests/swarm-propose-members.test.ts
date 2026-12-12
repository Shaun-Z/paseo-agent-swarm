import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { readFileSync as readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, readResearch } from "../server/research-team";
import { createSpawnMemberTool } from "../server/swarm-spawn";
import { readGeneratedEvents } from "../server/generated-events";
import { readSwarmProposals } from "../server/swarm-proposals";
import { serializeTeamConfig } from "../server/team-config";
import { teamSessionEnvironment } from "../server/team-environment";
import { en, ja, ko, zh } from "../shared/messages";
import { LABEL } from "../shared/cleanup";
import { launchIssues } from "../shared/launch-validation";
import { CONFIG_LABEL, MEMBER_LABEL, runtimeFile, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
import { proposalSecretIssues, utf8Bytes } from "../shared/swarm-proposal";
import { SpawnMemberInputSchema, SpawnProposalSchema } from "../shared/swarm-spawn";
import { TEAM_STATE_ENV } from "../shared/team-storage";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, teamLabels, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup()));
});

async function put(root: string, path: string, text: string) {
  await mkdir(join(root, dirname(path)), { recursive: true });
  await writeFile(join(root, path), text, "utf8");
}

function openRequest(f: ServerFixture, agentId: string, team: ResearchTeam, memberId: string): PluginSessionOpenRequest {
  return {
    agentId,
    workspaceId: "wks",
    cwd: f.root,
    provider: "test",
    purpose: "interactive",
    reason: "resume",
    title: memberId,
    background: false,
    labels: teamLabels(team.id, memberId),
    metadata: {},
    tools: [],
    mcpServers: {},
    env: { PATH: "/existing/path", [TEAM_STATE_ENV]: "stale-dir" },
  };
}

function toolCtx(f: ServerFixture, agentId: string, workspaceId = "wks") {
  return {
    agent: { id: agentId, workspaceId, parentAgentId: null, provider: "test", cwd: f.root, title: "Lead", background: false, metadata: {} },
    paseo: f.ctx.paseo,
    signal: new AbortController().signal,
  };
}

function expandedCatalog() {
  return {
    entries: [
      {
        provider: "test",
        enabled: true,
        status: "ready",
        modes: [{ id: "auto" }, { id: "plan" }],
        models: [
          { id: "m", label: "M", isSelectable: true, thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
          { id: "hidden", label: "Hidden", isSelectable: false },
        ],
      },
      {
        provider: "other",
        enabled: true,
        status: "ready",
        models: [{ id: "m", label: "M" }],
      },
      {
        provider: "disabled-prov",
        enabled: false,
        status: "ready",
        models: [{ id: "m", label: "M" }],
      },
      {
        provider: "unready-prov",
        enabled: true,
        status: "needs_auth",
        models: [{ id: "m", label: "M" }],
      },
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
          models: [
            { id: "cm", label: "CM", isSelectable: true, thinkingSet: 0 },
            { id: "cm-hidden", label: "Hidden", isSelectable: false, thinkingSet: 0 },
          ],
        },
        {
          provider: "compact-disabled",
          enabled: false,
          status: "ready",
          models: [{ id: "cm", label: "CM" }],
        },
      ],
      thinkingSets: [
        { options: [{ id: "medium", label: "Medium" }], defaultOptionId: "medium" },
      ],
    },
  };
}

function makeCompositions(members: Array<{
  id: string; roleId: string; name?: string; knowledgeRefs?: string[]; launchSnapshot: Record<string, unknown>;
}>) {
  return [
    {
      id: "economy",
      label: "Economy",
      tier: "economy",
      rationale: "Lower thinking level.",
      members: members.map(m => ({ knowledgeRefs: ["test/m"], ...m })),
    },
    {
      id: "balanced",
      label: "Balanced",
      tier: "balanced",
      rationale: "Standard configuration.",
      members: members.map(m => ({ knowledgeRefs: ["test/m"], ...m })),
    },
  ];
}

function validSpawnRequest(overrides: Record<string, unknown> = {}) {
  return {
    memberId: "qa-1",
    name: "QA One",
    role: {
      id: "qa",
      name: "QA Engineer",
      promptBody: "Verify requirements and edge cases.",
      grants: [{ capability: "files.read", scope: ["src/**"] }, { capability: "team.message", scope: "*" }],
    },
    launchSnapshot: { provider: "test", model: "m", modeId: "plan", thinkingOptionId: "low" },
    ...overrides,
  };
}

async function setupOrchestrator(catalog: unknown = expandedCatalog(), storageRoot?: ".agents/paseo-agent-team") {
  const f = await createServerFixture();
  fixtures.push(f);
  f.setProvidersSnapshot(catalog);
  const team = teamFixture();
  team.roles[0] = {
    ...team.roles[0]!,
    grants: [
      { capability: "swarm.spawn" },
      { capability: "files.read", scope: ["src/**"] },
      { capability: "team.message", scope: "*" },
    ],
  };
  if (storageRoot === ".agents/paseo-agent-team") {
    await put(f.root, `${storageRoot}/${team.id}/PROJECT_STATE.md`, "# Legacy state\n");
  }
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
  const tool = createSpawnMemberTool({
    projectRoot: f.root, workspaceId: "wks", teamId: team.id,
    senderMemberId: "lead", senderAgentId: lead.id, paseo: f.ctx.paseo,
  });
  return { f, team, lead, tool };
}

describe("TASK-012 1. swarm_propose_members session removal & Orchestrator model-guide injection", () => {
  it("does not inject swarm_propose_members into Orchestrator or member interactive sessions", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);

    const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
    const coderA = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!;
    const coderB = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-b")!;

    const leadSession = await teamSessionEnvironment({ request: openRequest(f, lead.id, team, "lead") }, f.ctx);
    expect(leadSession?.tools.map(tool => tool.name)).not.toContain("swarm_propose_members");
    expect(leadSession?.tools.map(tool => tool.name)).toContain("team_send_message");
    expect(leadSession?.tools.map(tool => tool.name)).toContain("swarm_model_guide");
    expect(leadSession?.tools.map(tool => tool.name)).toContain("swarm_propose_model_guide");
    expect(leadSession?.appendSystemPrompt?.join("\n")).not.toContain("swarm_propose_members");

    for (const member of [
      { agent: coderA, id: "coder-a" },
      { agent: coderB, id: "coder-b" },
    ]) {
      const opened = await teamSessionEnvironment({ request: openRequest(f, member.agent.id, team, member.id) }, f.ctx);
      expect(opened?.tools.map(tool => tool.name)).toContain("team_send_message");
      expect(opened?.tools.map(tool => tool.name)).not.toContain("swarm_propose_members");
      expect(opened?.appendSystemPrompt?.join("\n")).not.toContain("swarm_propose_members");
    }

    const history = await teamSessionEnvironment({
      request: { ...openRequest(f, lead.id, team, "lead"), purpose: "history" },
    }, f.ctx);
    expect(history).toBeUndefined();
  });

  it("uses orchestratorMemberId even when agent labels are stale", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);

    const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
    const coderA = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!;
    expect(lead.labels[LABEL]).toBe("orchestrator");
    expect(coderA.labels[LABEL]).toBeUndefined();

    // Switch orchestratorMemberId in definition without resetting sessions: labels are now stale.
    const switched: ResearchTeam = { ...team, orchestratorMemberId: "coder-a" };
    await put(f.root, ".agents/swarms/research.yaml", serializeTeamConfig("research.yaml", switched));

    const leadSession = await teamSessionEnvironment({ request: openRequest(f, lead.id, switched, "lead") }, f.ctx);
    const coderSession = await teamSessionEnvironment({ request: openRequest(f, coderA.id, switched, "coder-a") }, f.ctx);

    expect(leadSession?.tools.map(tool => tool.name)).not.toContain("swarm_propose_members");
    expect(leadSession?.tools.map(tool => tool.name)).not.toContain("swarm_model_guide");
    expect(coderSession?.tools.map(tool => tool.name)).not.toContain("swarm_propose_members");
    expect(coderSession?.tools.map(tool => tool.name)).toContain("swarm_model_guide");
  });

  it("does not alter member fingerprints or pending state", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);

    const beforeRead = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(beforeRead.members.every(member => !member.pending)).toBe(true);
    const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
    const beforeFingerprint = lead.labels[CONFIG_LABEL];

    await teamSessionEnvironment({ request: openRequest(f, lead.id, team, "lead") }, f.ctx);
    expect(lead.labels[CONFIG_LABEL]).toBe(beforeFingerprint);
    expect(lead.labels[TEAM_LABEL]).toBe(team.id);

    const afterRead = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(afterRead.members.every(member => !member.pending)).toBe(true);
  });
});

describe("TASK-012 2. Input limits", () => {
  it("enforces UTF-8 promptBody size limits on spawn requests", async () => {
    const { f, lead, tool } = await setupOrchestrator();

    // 64,000 byte UTF-8 prompt passes, 64,001+ bytes (including multibyte UTF-8) fails cleanly.
    const within = await tool.execute(validSpawnRequest({
      role: { id: "qa", name: "QA", promptBody: "a".repeat(64_000), grants: [] },
    }), toolCtx(f, lead.id));
    // Within the size limit, so only the spawn policy refuses the fixture's "test" provider.
    expect(within.structuredContent).toMatchObject({ status: "refused", reasons: ["provider"] });

    const over64 = await tool.execute(validSpawnRequest({
      role: { id: "qa", name: "QA", promptBody: "中".repeat(21_846), grants: [] },
    }), toolCtx(f, lead.id));
    expect(over64.isError).toBe(true);
    expect(over64.text).toMatch(/Invalid spawn request or prompt size/i);
    expect(utf8Bytes("中".repeat(21_846))).toBe(65_538);
  });
});

describe("TASK-012 3. Validation, expanded/compact catalogs, and secret detection", () => {
  it("reports issue paths for bad IDs and case-insensitive collisions", async () => {
    const { f, lead, tool } = await setupOrchestrator();

    const badIdsInput = validSpawnRequest({
      memberId: "-bad",
      role: { id: "bad id!", name: "Bad", promptBody: "Prompt", grants: [] },
    });
    const badIdsParsed = SpawnMemberInputSchema.safeParse(badIdsInput);
    expect(badIdsParsed.success).toBe(false);
    if (!badIdsParsed.success) {
      expect(badIdsParsed.error.issues.map(i => i.path.join("."))).toEqual(expect.arrayContaining(["memberId", "role.id"]));
    }
    const badIds = await tool.execute(badIdsInput, toolCtx(f, lead.id));
    expect(badIds.isError).toBe(true);
    expect(badIds.text).toMatch(/Invalid spawn request or prompt size/i);

    const defCollision = await tool.execute(validSpawnRequest({
      memberId: "CODER-A",
      role: { id: "ANCHOR", name: "Dup", promptBody: "Prompt", grants: [] },
    }), toolCtx(f, lead.id));
    expect(defCollision.isError).toBe(true);
    expect(defCollision.text).toMatch(/memberId|role\.id|already|in use/i);
  });

  it("validates provider/model/mode/thinking against expanded and compact catalogs", async () => {
    const { f, lead, tool } = await setupOrchestrator();

    for (const [label, launch, expectedPath] of [
      ["missing provider", { provider: "unknown", model: "m" }, "launchSnapshot.provider"],
      ["disabled provider", { provider: "disabled-prov", model: "m" }, "launchSnapshot.provider"],
      ["unready provider", { provider: "unready-prov", model: "m" }, "launchSnapshot.provider"],
      ["missing model", { provider: "test", model: "nope" }, "launchSnapshot.model"],
      ["non-selectable model", { provider: "test", model: "hidden" }, "launchSnapshot.model"],
      ["invalid mode", { provider: "test", model: "m", modeId: "nope" }, "launchSnapshot.modeId"],
      ["invalid thinking", { provider: "test", model: "m", thinkingOptionId: "ultra" }, "launchSnapshot.thinkingOptionId"],
    ] as const) {
      const res = await tool.execute(validSpawnRequest({ launchSnapshot: launch }), toolCtx(f, lead.id));
      expect(res.isError, label).toBe(true);
      const issues = launchIssues(launch, expandedCatalog() as never, "launchSnapshot");
      expect(issues.map(i => i.path), label).toContain(expectedPath);
    }

    // Compact catalog checks via neutral launchIssues validator.
    const compact = compactCatalog();
    expect(launchIssues(
      { provider: "compact-prov", model: "cm", modeId: "ask", thinkingOptionId: "medium" },
      compact as never,
      "launchSnapshot",
    )).toEqual([]);

    for (const [launch, expectedPath] of [
      [{ provider: "compact-disabled", model: "cm" }, "launchSnapshot.provider"],
      [{ provider: "compact-prov", model: "cm-hidden" }, "launchSnapshot.model"],
      [{ provider: "compact-prov", model: "cm", modeId: "plan" }, "launchSnapshot.modeId"],
      [{ provider: "compact-prov", model: "cm", thinkingOptionId: "high" }, "launchSnapshot.thinkingOptionId"],
    ] as const) {
      const bad = launchIssues(launch, compact as never, "launchSnapshot");
      expect(bad.map(i => i.path)).toContain(expectedPath);
    }
  });

  it("rejects secret-like strings in any field, names the path, and never echoes the secret", async () => {
    const { f, lead, tool } = await setupOrchestrator();
    const anthropic40 = `sk-ant-api03-${"aB3dE5fG7h".repeat(4)}`;
    const mixedCaseNoDigits = "mKpQxRzTwYvBnCdFgHjLnPqStVxZyAbCdEfGhJkM";
    const cases = [
      { secret: "sk-proj-abc1234567890123456", path: "name", input: validSpawnRequest({ name: "Use sk-proj-abc1234567890123456" }) },
      { secret: anthropic40, path: "role.promptBody", input: validSpawnRequest({ role: { id: "qa", name: "QA", promptBody: `key ${anthropic40}`, grants: [] } }) },
      { secret: "xoxb-1234567890-abcdef123456", path: "role.grants.0.scope.0", input: validSpawnRequest({ role: { id: "qa", name: "QA", promptBody: "ok", grants: [{ capability: "files.read", scope: ["xoxb-1234567890-abcdef123456"] }] } }) },
      { secret: mixedCaseNoDigits, path: "role.promptBody", input: validSpawnRequest({ role: { id: "qa", name: "QA", promptBody: `Use token ${mixedCaseNoDigits} carefully.`, grants: [] } }) },
      { secret: "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7d", path: "launchSnapshot.featureValues.token", input: validSpawnRequest({ launchSnapshot: { provider: "test", model: "m", featureValues: { token: "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7d" } } }) },
      { secret: "sk-key-12345678901234567890", path: "launchSnapshot.featureValues.[redacted]", input: validSpawnRequest({ launchSnapshot: { provider: "test", model: "m", featureValues: { "sk-key-12345678901234567890": "v" } } }) },
    ];

    for (const { secret, path, input } of cases) {
      expect(proposalSecretIssues(input).map(i => i.path)).toContain(path);
      const res = await tool.execute(input, toolCtx(f, lead.id));
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/possible secret/i);
      expect(res.text).not.toContain(secret);
      expect(JSON.stringify(res.structuredContent ?? {})).not.toContain(secret);
    }
    expect(existsSync(join(f.root, ".agents/paseo-agent-swarm/research/proposals"))).toBe(false);

    // Pure secret scanner checks AKIA, ghp_, query tokens, and redacted extra keys directly, while allowing prose & commit URLs/UUIDs.
    expect(proposalSecretIssues({ rationale: "AWS AKIAIOSFODNN7EXAMPLE" })).toEqual([{ path: "rationale", message: "Possible secret" }]);
    expect(proposalSecretIssues({ note: "ghp_1234567890abcdef1234567890abcdef1234" })).toEqual([{ path: "note", message: "Possible secret" }]);
    const querySecret = "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7d";
    expect(proposalSecretIssues({ url: `https://example.com/auth?token=${querySecret}` })).toEqual([{ path: "url", message: "Possible secret" }]);

    const extraSecretKey = `sk-ant-api03-${"zY9xW7vU5t".repeat(4)}`;
    expect(proposalSecretIssues({ ...validSpawnRequest(), [extraSecretKey]: "extra" }).map(i => i.path)).toContain("[redacted]");
    const extraRes = await tool.execute({
      ...validSpawnRequest(),
      [extraSecretKey]: "extra",
    } as never, toolCtx(f, lead.id));
    expect(extraRes.isError).toBe(true);
    expect(extraRes.text).not.toContain(extraSecretKey);

    const proseAndCommitOk = await tool.execute(validSpawnRequest({
      name: "Add task-specific and risk-based QA",
      role: {
        id: "qa",
        name: "QA Engineer",
        promptBody: "Perform task-specific, risk-based desk-research with ask-before-acting (ref 550e8400-e29b-41d4-a716-446655440000).",
        grants: [{ capability: "files.read", scope: ["src/**"] }],
      },
    }), toolCtx(f, lead.id));
    // Past the secret scan; the fixture's "test" provider is then refused by the spawn policy.
    expect(proseAndCommitOk.structuredContent).toMatchObject({ status: "refused", reasons: ["provider"] });
    expect(proposalSecretIssues({
      url: "https://github.com/org/repo/commit/4e6c89d1234567890abcdef1234567890abcdef12",
    })).toEqual([]);
  });
});

describe("TASK-012 4. Proposal storage and non-mutation across swarm and legacy roots", () => {
  it.each([
    [".agents/paseo-agent-swarm", undefined],
    [".agents/paseo-agent-team", ".agents/paseo-agent-team" as const],
  ])("refuses an out-of-policy spawn under %s without a proposal file or changes to definition, prompts, runtime or sessions", async (storageRoot, seedLegacy) => {
    const { f, team, lead, tool } = await setupOrchestrator(expandedCatalog(), seedLegacy);
    const defBefore = await readFile(join(f.root, ".agents/swarms/research.yaml"), "utf8");
    const rtBefore = await readFile(join(f.root, runtimeFile(team.id)), "utf8");
    const promptBefore = await readFile(join(f.root, "prompts/common.md"), "utf8");
    const createsBefore = f.creates.length;

    const result = await tool.execute(validSpawnRequest(), toolCtx(f, lead.id));
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ status: "refused", memberId: "qa-1", reasons: ["provider"] });
    expect(existsSync(join(f.root, `${storageRoot}/${team.id}/proposals`))).toBe(false);
    expect(await readdir(join(f.root, `${storageRoot}/${team.id}/generated-events`))).toHaveLength(1);
    expect(await readGeneratedEvents(f.root, team.id)).toEqual([expect.objectContaining({
      kind: "generated-member-refused", memberId: "qa-1", agentId: lead.id, byMemberId: "lead", reasons: ["provider"],
    })]);

    // Non-mutation invariants.
    expect(await readFile(join(f.root, ".agents/swarms/research.yaml"), "utf8")).toBe(defBefore);
    expect(await readFile(join(f.root, runtimeFile(team.id)), "utf8")).toBe(rtBefore);
    expect(await readFile(join(f.root, "prompts/common.md"), "utf8")).toBe(promptBefore);
    expect(f.creates).toHaveLength(createsBefore);
    expect(f.agents.every(agent => !agent.archivedAt)).toBe(true);

    // Grant revocation after open rejects execution too.
    await put(f.root, ".agents/swarms/research.yaml", serializeTeamConfig("research.yaml", {
      ...team,
      orchestratorMemberId: "coder-a",
      roles: team.roles.map(r => r.id === "anchor" ? { ...r, grants: [] } : r),
    }));
    const denied = await tool.execute(validSpawnRequest({
      memberId: "qa-2-mem",
      role: { id: "qa-2", name: "QA2", promptBody: "Prompt", grants: [] },
    }), toolCtx(f, lead.id));
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/swarm\.spawn grant/);
    expect(await readdir(join(f.root, `${storageRoot}/${team.id}/generated-events`))).toHaveLength(1);
  });
});

describe("TASK-012 5. Proposal view sorting, read-time re-validation, read-only UI, and i18n", () => {
  it("ignores stored member proposals on readSwarmProposals without crashing or leaking secrets", async () => {
    const { f } = await setupOrchestrator();
    const proposalId = randomUUID();
    await put(f.root, `.agents/paseo-agent-swarm/research/proposals/${proposalId}.json`, JSON.stringify({
      kind: "members",
      schemaVersion: 2,
      id: proposalId,
      createdAt: new Date().toISOString(),
      fromMemberId: "lead",
      fromAgentId: "agent-1",
      title: "Historical member proposal",
      rationale: "leaked ghp_1234567890abcdef1234567890abcdef1234",
      recommendedCompositionId: "economy",
      roles: [],
      compositions: [],
      estimates: [],
    }));
    const filtered = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(filtered.proposals).toEqual([]);
    expect(JSON.stringify(filtered)).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
  });

  it("rejects symlinked proposal storage", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const outside = await createServerFixture();
    fixtures.push(outside);
    const team = teamFixture();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    await symlink(outside.root, join(f.root, ".agents/paseo-agent-swarm/research/proposals"));
    await expect(readSwarmProposals({ workspaceId: "wks" }, f.ctx)).rejects.toThrow(/regular Project path/i);
  });

  it("keeps SwarmProposals view strictly read-only with RN primitives, theme colors, and all 4 languages", () => {
    const viewSource = readSync(resolve(__dirname, "../client/SwarmProposals.tsx"), "utf8");
    expect(viewSource).toContain("researchProposalsRpc");
    // Proposal and Team records stay read-only. The only write path is the
    // explicitly requested host-local hint preference control (TASK-054).
    expect(viewSource).not.toMatch(/\b(apply|delete|reset)\b/i);
    expect(viewSource).not.toMatch(/research(?:Apply|Reset|Delete|MemberApproval|SpawnApproval|GeneratedRemove|SpawnPolicy|ConcurrencySet)Rpc/);
    // The empty-state explanation is always visible, not a dismissable tip.
    expect(viewSource).toContain('"emptyHow"');
    expect(viewSource).toContain("colors.");
    expect(viewSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    for (const resource of [en, ko, ja, zh]) {
      expect(Object.keys(resource.proposals).sort()).toEqual(Object.keys(en.proposals).sort());
      for (const value of Object.values(resource.proposals)) expect(value.trim().length).toBeGreaterThan(0);
    }
  });
});
