import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { readFileSync as readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyResearch, readResearch } from "../server/research-team";
import { readSwarmProposals } from "../server/swarm-proposals";
import { serializeTeamConfig } from "../server/team-config";
import { teamSessionEnvironment } from "../server/team-environment";
import { en, ja, ko, zh } from "../shared/messages";
import { LABEL } from "../shared/cleanup";
import { CONFIG_LABEL, MEMBER_LABEL, runtimeFile, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
import { StoredMemberProposalV2Schema, validateMemberProposalV2 } from "../shared/member-proposal-v2";
import { validateSwarmProposal } from "../shared/swarm-proposal";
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

function validProposal(overrides: Record<string, unknown> = {}) {
  const defaultMembers = [
    {
      id: "qa-1",
      roleId: "qa",
      name: "QA One",
      knowledgeRefs: ["test/m"],
      launchSnapshot: { provider: "test", model: "m", modeId: "plan", thinkingOptionId: "high" },
    },
  ];
  return {
    title: "Add QA specialist",
    rationale: "Need independent verification before merge.",
    references: [{ title: "Testing guide", url: "https://example.com/testing", note: "Baseline spec" }],
    recommendedCompositionId: "economy",
    roles: [
      {
        id: "qa",
        name: "QA Engineer",
        promptBody: "Verify requirements and edge cases.",
        grants: [{ capability: "files.read", scope: ["src/**"] }, { capability: "team.message", scope: "*" }],
      },
    ],
    compositions: [
      {
        id: "economy",
        label: "Economy",
        tier: "economy",
        rationale: "Low thinking.",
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
        rationale: "High thinking.",
        members: defaultMembers,
      },
    ],
    ...overrides,
  };
}

function legacyV1Proposal(overrides: Record<string, unknown> = {}) {
  return {
    title: "Add QA specialist",
    rationale: "Need independent verification before merge.",
    references: [{ title: "Testing guide", url: "https://example.com/testing", note: "Baseline spec" }],
    roles: [
      {
        id: "qa",
        name: "QA Engineer",
        promptBody: "Verify requirements and edge cases.",
        tools: { allow: ["read_file", "custom_unlisted_tool"], permissionMode: "ask", canSpawn: true },
      },
    ],
    members: [
      {
        id: "qa-1",
        roleId: "qa",
        name: "QA One",
        launchSnapshot: { provider: "test", model: "m", modeId: "plan", thinkingOptionId: "high" },
      },
    ],
    ...overrides,
  };
}

async function setupOrchestrator(catalog: unknown = expandedCatalog(), storageRoot?: ".agents/paseo-agent-team") {
  const f = await createServerFixture();
  fixtures.push(f);
  f.setProvidersSnapshot(catalog);
  const team = teamFixture();
  // Match teamFixture's existing member launchSnapshot against expanded/compact catalog when applying.
  if (storageRoot === ".agents/paseo-agent-team") {
    await put(f.root, `${storageRoot}/${team.id}/PROJECT_STATE.md`, "# Legacy state\n");
  }
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
  const opened = await teamSessionEnvironment({ request: openRequest(f, lead.id, team, "lead") }, f.ctx);
  const tool = opened!.tools.find(entry => entry.name === "swarm_propose_members")!;
  return { f, team, lead, tool };
}

describe("TASK-012 1. swarm_propose_members session injection", () => {
  it("injects swarm_propose_members only into the Orchestrator interactive session", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);

    const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
    const coderA = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!;
    const coderB = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-b")!;

    const leadSession = await teamSessionEnvironment({ request: openRequest(f, lead.id, team, "lead") }, f.ctx);
    expect(leadSession?.tools.map(tool => tool.name)).toContain("swarm_propose_members");
    expect(leadSession?.tools.map(tool => tool.name)).toContain("team_send_message");
    expect(leadSession?.appendSystemPrompt?.join("\n")).toContain("swarm_propose_members");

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
    expect(coderSession?.tools.map(tool => tool.name)).toContain("swarm_propose_members");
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
  it("accepts up to 8 roles and 8 members per composition, and rejects >8 roles or >8 members", async () => {
    const { f, lead, tool } = await setupOrchestrator();
    const roles8 = Array.from({ length: 8 }, (_, i) => ({ id: `role-${i}`, name: `Role ${i}`, promptBody: "Prompt", grants: [{ capability: "files.read" }] }));
    const members8 = Array.from({ length: 8 }, (_, i) => ({
      id: `mem-${i}`, roleId: `role-${i}`, launchSnapshot: { provider: "test", model: "m" },
    }));

    const ok = await tool.execute(validProposal({ roles: roles8, compositions: makeCompositions(members8) }), toolCtx(f, lead.id));
    expect(ok.isError).toBeUndefined();

    const tooManyRoles = await tool.execute(validProposal({
      roles: [...roles8, { id: "role-8", name: "Role 8", promptBody: "Prompt", grants: [] }],
      compositions: makeCompositions([{ id: "mem-0", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } }]),
    }), toolCtx(f, lead.id));
    expect(tooManyRoles.isError).toBe(true);
    expect(tooManyRoles.text).toContain("roles");

    const tooManyMembers = await tool.execute(validProposal({
      roles: roles8,
      compositions: makeCompositions([...members8, { id: "mem-8", roleId: "role-0", launchSnapshot: { provider: "test", model: "m" } }]),
    }), toolCtx(f, lead.id));
    expect(tooManyMembers.isError).toBe(true);
    expect(tooManyMembers.text).toContain("compositions.0.members");
  });

  it("enforces 64 KiB UTF-8 limit per promptBody and 256 KiB total proposal limit", async () => {
    const { f, lead, tool } = await setupOrchestrator();

    // Exactly 64 KiB passes.
    const exact64 = await tool.execute(validProposal({
      roles: [{ id: "qa", name: "QA", promptBody: "a".repeat(64 * 1024), grants: [] }],
      compositions: makeCompositions([{ id: "mem-0", roleId: "qa", launchSnapshot: { provider: "test", model: "m" } }]),
    }), toolCtx(f, lead.id));
    expect(exact64.isError).toBeUndefined();

    // 64 KiB + 1 byte fails (including multi-byte UTF-8: 21,846 * 3 = 65,538 > 65,536 bytes).
    const over64 = await tool.execute(validProposal({
      roles: [{ id: "qa", name: "QA", promptBody: "中".repeat(21_846), grants: [] }],
      compositions: makeCompositions([{ id: "mem-0", roleId: "qa", launchSnapshot: { provider: "test", model: "m" } }]),
    }), toolCtx(f, lead.id));
    expect(over64.isError).toBe(true);
    expect(over64.text).toContain("roles.0.promptBody");

    // 6 roles * 48 KiB = 288 KiB > 256 KiB total fails even though each promptBody <= 64 KiB.
    const bigRoles = Array.from({ length: 6 }, (_, i) => ({
      id: `big-${i}`, name: `Big ${i}`, promptBody: "b".repeat(48 * 1024), grants: [],
    }));
    const over256 = await tool.execute(validProposal({
      roles: bigRoles,
      compositions: makeCompositions([{ id: "mem-0", roleId: "big-0", launchSnapshot: { provider: "test", model: "m" } }]),
    }), toolCtx(f, lead.id));
    expect(over256.isError).toBe(true);
    expect(over256.text).toContain("256 KiB");
  });
});

describe("TASK-012 3. Validation, expanded/compact catalogs, and secret detection", () => {
  it("reports issue paths for bad IDs, case-insensitive collisions, and dangling roleIds", async () => {
    const { f, lead, tool } = await setupOrchestrator();

    const badIds = await tool.execute(validProposal({
      roles: [{ id: "bad id!", name: "Bad", promptBody: "Prompt", grants: [] }],
      compositions: makeCompositions([{ id: "-bad", roleId: "bad id!", launchSnapshot: { provider: "test", model: "m" } }]),
    }), toolCtx(f, lead.id));
    expect(badIds.isError).toBe(true);
    expect(badIds.text).toContain("roles.0.id");
    expect(badIds.text).toContain("compositions.0.members.0.id");

    const defCollision = await tool.execute(validProposal({
      roles: [{ id: "ANCHOR", name: "Dup", promptBody: "Prompt", grants: [] }],
      compositions: makeCompositions([{ id: "CODER-A", roleId: "ANCHOR", launchSnapshot: { provider: "test", model: "m" } }]),
    }), toolCtx(f, lead.id));
    expect(defCollision.isError).toBe(true);
    expect(defCollision.text).toContain("roles.0.id");
    expect(defCollision.text).toContain("compositions.0.members.0.id");

    const innerCollision = await tool.execute(validProposal({
      roles: [
        { id: "qa", name: "QA 1", promptBody: "Prompt", grants: [] },
        { id: "QA", name: "QA 2", promptBody: "Prompt", grants: [] },
      ],
      compositions: makeCompositions([
        { id: "qa-1", roleId: "qa", launchSnapshot: { provider: "test", model: "m" } },
        { id: "QA-1", roleId: "qa", launchSnapshot: { provider: "test", model: "m" } },
      ]),
    }), toolCtx(f, lead.id));
    expect(innerCollision.isError).toBe(true);
    expect(innerCollision.text).toContain("roles.1.id");
    expect(innerCollision.text).toContain("compositions.0.members.1.id");

    const dangling = await tool.execute(validProposal({
      roles: [],
      compositions: makeCompositions([{ id: "qa-1", roleId: "nonexistent", launchSnapshot: { provider: "test", model: "m" } }]),
    }), toolCtx(f, lead.id));
    expect(dangling.isError).toBe(true);
    expect(dangling.text).toContain("compositions.0.members.0.roleId");

    const wrongCaseRole = await tool.execute(validProposal({
      compositions: makeCompositions([{ id: "qa-1", roleId: "QA", launchSnapshot: { provider: "test", model: "m" } }]),
    }), toolCtx(f, lead.id));
    expect(wrongCaseRole.isError).toBe(true);
    expect(wrongCaseRole.text).toContain("compositions.0.members.0.roleId");
  });

  it("validates provider/model/mode/thinking against expanded and compact catalogs (v2 + legacy pure validator)", async () => {
    const { f, lead, tool } = await setupOrchestrator();

    for (const [label, launch, expectedPath] of [
      ["missing provider", { provider: "unknown", model: "m" }, "compositions.0.members.0.launchSnapshot.provider"],
      ["disabled provider", { provider: "disabled-prov", model: "m" }, "compositions.0.members.0.launchSnapshot.provider"],
      ["unready provider", { provider: "unready-prov", model: "m" }, "compositions.0.members.0.launchSnapshot.provider"],
      ["missing model", { provider: "test", model: "nope" }, "compositions.0.members.0.launchSnapshot.model"],
      ["non-selectable model", { provider: "test", model: "hidden" }, "compositions.0.members.0.launchSnapshot.model"],
      ["invalid mode", { provider: "test", model: "m", modeId: "nope" }, "compositions.0.members.0.launchSnapshot.modeId"],
      ["invalid thinking", { provider: "test", model: "m", thinkingOptionId: "ultra" }, "compositions.0.members.0.launchSnapshot.thinkingOptionId"],
    ] as const) {
      const res = await tool.execute(validProposal({
        compositions: makeCompositions([{ id: "qa-1", roleId: "qa", launchSnapshot: launch }]),
      }), toolCtx(f, lead.id));
      expect(res.isError, label).toBe(true);
      expect(res.text, label).toContain(expectedPath);
    }

    // Compact catalog checks (v2 and legacy pure validator).
    const compact = compactCatalog();
    const compactV2Ok = validateMemberProposalV2(validProposal({
      compositions: makeCompositions([{ id: "qa-1", roleId: "qa", launchSnapshot: { provider: "compact-prov", model: "cm", modeId: "ask", thinkingOptionId: "medium" } }]),
    }), { roles: [], members: [] }, compact);
    expect(compactV2Ok.proposal).toBeDefined();
    expect(compactV2Ok.issues).toEqual([]);

    const compactLegacyOk = validateSwarmProposal(legacyV1Proposal({
      members: [{ id: "qa-1", roleId: "qa", launchSnapshot: { provider: "compact-prov", model: "cm", modeId: "ask", thinkingOptionId: "medium" } }],
    }), { roles: [], members: [] }, compact);
    expect(compactLegacyOk.proposal).toBeDefined();
    expect(compactLegacyOk.issues).toEqual([]);

    for (const [launch, expectedPath] of [
      [{ provider: "compact-disabled", model: "cm" }, "compositions.0.members.0.launchSnapshot.provider"],
      [{ provider: "compact-prov", model: "cm-hidden" }, "compositions.0.members.0.launchSnapshot.model"],
      [{ provider: "compact-prov", model: "cm", modeId: "plan" }, "compositions.0.members.0.launchSnapshot.modeId"],
      [{ provider: "compact-prov", model: "cm", thinkingOptionId: "high" }, "compositions.0.members.0.launchSnapshot.thinkingOptionId"],
    ] as const) {
      const bad = validateMemberProposalV2(validProposal({
        compositions: makeCompositions([{ id: "qa-1", roleId: "qa", launchSnapshot: launch }]),
      }), { roles: [], members: [] }, compact);
      expect(bad.proposal).toBeUndefined();
      expect(bad.issues.map(i => i.path)).toContain(expectedPath);
    }
  });

  it("rejects secret-like strings in any field, names the path, and never echoes the secret", async () => {
    const { f, lead, tool } = await setupOrchestrator();
    const anthropic40 = `sk-ant-api03-${"aB3dE5fG7h".repeat(4)}`;
    const mixedCaseNoDigits = "mKpQxRzTwYvBnCdFgHjLnPqStVxZyAbCdEfGhJkM";
    const cases = [
      { secret: "sk-proj-abc1234567890123456", path: "title", input: validProposal({ title: "Use sk-proj-abc1234567890123456" }) },
      { secret: anthropic40, path: "roles.0.promptBody", input: validProposal({ roles: [{ id: "qa", name: "QA", promptBody: `key ${anthropic40}`, grants: [] }] }) },
      { secret: "AKIAIOSFODNN7EXAMPLE", path: "rationale", input: validProposal({ rationale: "AWS AKIAIOSFODNN7EXAMPLE" }) },
      { secret: "ghp_1234567890abcdef1234567890abcdef1234", path: "references.0.note", input: validProposal({ references: [{ title: "Ref", note: "ghp_1234567890abcdef1234567890abcdef1234" }] }) },
      { secret: "xoxb-1234567890-abcdef123456", path: "roles.0.grants.0.scope.0", input: validProposal({ roles: [{ id: "qa", name: "QA", promptBody: "ok", grants: [{ capability: "files.read", scope: ["xoxb-1234567890-abcdef123456"] }] }] }) },
      { secret: mixedCaseNoDigits, path: "roles.0.promptBody", input: validProposal({ roles: [{ id: "qa", name: "QA", promptBody: `Use token ${mixedCaseNoDigits} carefully.`, grants: [] }] }) },
      { secret: "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7d", path: "compositions.0.members.0.launchSnapshot.featureValues.token", input: validProposal({ compositions: makeCompositions([{ id: "qa-1", roleId: "qa", launchSnapshot: { provider: "test", model: "m", featureValues: { token: "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7d" } } }]) }) },
      { secret: "sk-key-12345678901234567890", path: "compositions.0.members.0.launchSnapshot.featureValues.[redacted]", input: validProposal({ compositions: makeCompositions([{ id: "qa-1", roleId: "qa", launchSnapshot: { provider: "test", model: "m", featureValues: { "sk-key-12345678901234567890": "v" } } }]) }) },
    ];

    for (const { secret, path, input } of cases) {
      const res = await tool.execute(input, toolCtx(f, lead.id));
      expect(res.isError).toBe(true);
      expect(res.text).toContain(path);
      expect(res.text).not.toContain(secret);
      expect(JSON.stringify(res.structuredContent ?? {})).not.toContain(secret);
    }
    expect(existsSync(join(f.root, ".agents/paseo-agent-swarm/research/proposals"))).toBe(false);

    // (d) SDK-level input validation preserves secret-shaped extra keys for redacted execute rejection
    // and never echoes secret values in ZodError messages on malformed input.
    const extraSecretKey = `sk-ant-api03-${"zY9xW7vU5t".repeat(4)}`;
    const parsedWithExtra = await tool.input.parseAsync({
      ...validProposal(),
      [extraSecretKey]: "extra",
    });
    const extraRes = await tool.execute(parsedWithExtra, toolCtx(f, lead.id));
    expect(extraRes.isError).toBe(true);
    expect(extraRes.text).toContain("[redacted]");
    expect(extraRes.text).not.toContain(extraSecretKey);

    const malformedInputs = [
      validProposal({ references: [{ title: "Bad URL", url: `not-a-url-${anthropic40}` }] }),
      validProposal({ roles: [{ id: `${anthropic40}!`, name: "Bad ID", promptBody: "ok", grants: [] }] }),
    ];
    for (const badInput of malformedInputs) {
      const zodError = await tool.input.parseAsync(badInput).then(() => null, (error: Error) => error);
      expect(zodError).toBeInstanceOf(Error);
      expect(zodError?.message).not.toContain(anthropic40);
    }

    // (a) Common prose with -sk- substrings and (b) commit-pinned GitHub URLs + UUIDs are accepted.
    const proseAndCommitOk = await tool.execute(validProposal({
      title: "Add task-specific and risk-based QA",
      rationale: "Run desk-research with ask-before-acting for 550e8400-e29b-41d4-a716-446655440000.",
      references: [{ title: "Commit", url: "https://github.com/org/repo/commit/4e6c89d1234567890abcdef1234567890abcdef12" }],
      roles: [{
        id: "qa",
        name: "QA Engineer",
        promptBody: "Perform task-specific, risk-based desk-research with ask-before-acting (ref 550e8400-e29b-41d4-a716-446655440000).",
        grants: [{ capability: "files.read" }],
      }],
    }), toolCtx(f, lead.id));
    expect(proseAndCommitOk.isError).toBeUndefined();

    const querySecret = "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7d";
    const queryBad = await tool.execute(validProposal({
      references: [{ title: "Leaked", url: `https://example.com/auth?token=${querySecret}` }],
    }), toolCtx(f, lead.id));
    expect(queryBad.isError).toBe(true);
    expect(queryBad.text).toContain("references.0.url");
    expect(queryBad.text).not.toContain(querySecret);
  });
});

describe("TASK-012 4. Proposal storage and non-mutation across swarm and legacy roots", () => {
  it.each([
    [".agents/paseo-agent-swarm", undefined],
    [".agents/paseo-agent-team", ".agents/paseo-agent-team" as const],
  ])("stores proposal create-only under %s without modifying definition, prompts, runtime, or sessions", async (storageRoot, seedLegacy) => {
    const { f, team, lead, tool } = await setupOrchestrator(expandedCatalog(), seedLegacy);
    const defBefore = await readFile(join(f.root, ".agents/swarms/research.yaml"), "utf8");
    const rtBefore = await readFile(join(f.root, runtimeFile(team.id)), "utf8");
    const promptBefore = await readFile(join(f.root, "prompts/common.md"), "utf8");
    const createsBefore = f.creates.length;

    const result = await tool.execute(validProposal(), toolCtx(f, lead.id));
    expect(result.isError).toBeUndefined();
    const proposalId = (result.structuredContent as { proposalId: string }).proposalId;

    const storedPath = join(f.root, `${storageRoot}/${team.id}/proposals/${proposalId}.json`);
    expect(existsSync(storedPath)).toBe(true);
    const stored = StoredMemberProposalV2Schema.parse(JSON.parse(await readFile(storedPath, "utf8")));
    expect(stored.schemaVersion).toBe(2);
    expect(stored.fromMemberId).toBe("lead");
    expect(stored.fromAgentId).toBe(lead.id);
    expect(stored.proposal.roles[0]?.grants).toEqual([{ capability: "files.read", scope: ["src/**"] }, { capability: "team.message", scope: "*" }]);
    expect(stored.estimates).toHaveLength(2);

    // Non-mutation invariants.
    expect(await readFile(join(f.root, ".agents/swarms/research.yaml"), "utf8")).toBe(defBefore);
    expect(await readFile(join(f.root, runtimeFile(team.id)), "utf8")).toBe(rtBefore);
    expect(await readFile(join(f.root, "prompts/common.md"), "utf8")).toBe(promptBefore);
    expect(f.creates).toHaveLength(createsBefore);
    expect(f.agents.every(agent => !agent.archivedAt)).toBe(true);

    // Role switch after open rejects execution too.
    await put(f.root, ".agents/swarms/research.yaml", serializeTeamConfig("research.yaml", { ...team, orchestratorMemberId: "coder-a" }));
    const denied = await tool.execute(validProposal({
      roles: [{ id: "qa-2", name: "QA2", promptBody: "Prompt", grants: [] }],
      compositions: makeCompositions([{ id: "qa-2-mem", roleId: "qa-2", launchSnapshot: { provider: "test", model: "m" } }]),
    }), toolCtx(f, lead.id));
    expect(denied.isError).toBe(true);
    expect(await readdir(join(f.root, `${storageRoot}/${team.id}/proposals`))).toEqual([`${proposalId}.json`]);
  });
});

describe("TASK-012 5. Proposal view sorting, read-time re-validation, read-only UI, and i18n", () => {
  it("lists proposals newest-first and re-validates them on read against catalog and definition changes", async () => {
    const { f, team, lead, tool } = await setupOrchestrator();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-03T01:00:00.000Z"));
      const first = await tool.execute(validProposal({ title: "Older proposal" }), toolCtx(f, lead.id));
      vi.setSystemTime(new Date("2026-12-03T02:00:00.000Z"));
      const second = await tool.execute(validProposal({
        title: "Newer proposal",
        roles: [{ id: "reviewer", name: "Reviewer", promptBody: "Review code", grants: [{ capability: "files.read" }] }],
        compositions: makeCompositions([{ id: "rev-1", roleId: "reviewer", launchSnapshot: { provider: "test", model: "m" } }]),
      }), toolCtx(f, lead.id));
      expect(first.isError).toBeUndefined();
      expect(second.isError).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }

    const initial = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    const memberProposals = initial.proposals.filter((p): p is Extract<typeof p, { kind: "members" }> => p.kind === "members");
    expect(memberProposals).toHaveLength(initial.proposals.length);
    expect(memberProposals.map(p => p.proposal.title)).toEqual(["Newer proposal", "Older proposal"]);
    expect(memberProposals.map(p => p.status)).toEqual(["valid", "valid"]);

    // 1) Definition change collides with Older proposal's role/member ID -> Older becomes stale.
    await put(f.root, ".agents/swarms/research.yaml", serializeTeamConfig("research.yaml", {
      ...team,
      roles: [...team.roles, { id: "qa", name: "QA", promptFiles: ["prompts/anchor.md"] }],
    }));
    const afterDef = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    const afterDefMembers = afterDef.proposals.filter((p): p is Extract<typeof p, { kind: "members" }> => p.kind === "members");
    expect(afterDefMembers.find(p => p.proposal.title === "Newer proposal")?.status).toBe("valid");
    const olderStale = afterDefMembers.find(p => p.proposal.title === "Older proposal")!;
    expect(olderStale.status).toBe("stale");
    expect(olderStale.issues.map(i => i.path)).toContain("roles.0.id");

    // 2) Catalog change disables provider -> both become stale.
    f.setProvidersSnapshot({ entries: [{ provider: "test", enabled: false, status: "ready", models: [{ id: "m", label: "M" }] }] });
    const afterCat = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(afterCat.proposals.every(p => p.status === "stale")).toBe(true);

    // 3) Snapshot unavailability -> status unavailable with empty issues.
    vi.spyOn(f.ctx.paseo.providers, "snapshot").mockRejectedValueOnce(new Error("offline"));
    const unavailable = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(unavailable.proposals.every(p => p.status === "unavailable" && p.issues.length === 0)).toBe(true);

    // 4) A stored proposal edited on disk to include a secret is filtered out of readSwarmProposals.
    const [firstId] = await readdir(join(f.root, ".agents/paseo-agent-swarm/research/proposals"));
    const file = join(f.root, `.agents/paseo-agent-swarm/research/proposals/${firstId}`);
    const parsed = JSON.parse(await readFile(file, "utf8"));
    parsed.proposal.rationale = "leaked ghp_1234567890abcdef1234567890abcdef1234";
    await writeFile(file, JSON.stringify(parsed));
    const filtered = await readSwarmProposals({ workspaceId: "wks" }, f.ctx);
    expect(filtered.proposals).toHaveLength(1);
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
    expect(viewSource).toContain("DismissibleHint");
    expect(viewSource).toContain('hintId="proposals-empty"');
    expect(viewSource).toContain("colors.");
    expect(viewSource).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    for (const resource of [en, ko, ja, zh]) {
      expect(Object.keys(resource.proposals).sort()).toEqual(Object.keys(en.proposals).sort());
      for (const value of Object.values(resource.proposals)) expect(value.trim().length).toBeGreaterThan(0);
    }
  });
});
