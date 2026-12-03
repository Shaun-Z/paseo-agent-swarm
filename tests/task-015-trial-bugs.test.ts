import type { PluginHookContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyResearch, readResearch, resetResearchMember } from "../server/research-team";
import { createSwarmProposeMembersTool, readSwarmProposals } from "../server/swarm-proposals";
import { serializeTeamConfig } from "../server/team-config";
import { teamSessionEnvironment } from "../server/team-environment";
import { providerCatalogEntries } from "../shared/provider-catalog";
import { validateMemberProposalV2 } from "../shared/member-proposal-v2";
import { MEMBER_LABEL, TEAM_LABEL, validateResearch } from "../shared/research-team";
import codexTrial from "./fixtures/codex-trial-catalog.json";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

type OpenResult = Awaited<ReturnType<typeof teamSessionEnvironment>>;

async function setupFirstOpenHarness() {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);

  await mkdir(join(f.root, "prompts"), { recursive: true });
  await writeFile(join(f.root, "prompts/common.md"), "Common instructions");
  await writeFile(join(f.root, "prompts/anchor.md"), "Anchor instructions");
  await writeFile(join(f.root, "prompts/programmer.md"), "Programmer instructions");

  const openEvents: Array<{
    agentId: string;
    memberId: string | undefined;
    sawAgentInRefresh: boolean;
    result: OpenResult;
  }> = [];

  const baseWorkspacesRef = f.ctx.paseo.workspaces.ref;
  const wrappedPaseo = {
    ...f.ctx.paseo,
    workspaces: {
      ...f.ctx.paseo.workspaces,
      ref: (workspaceId: string) => {
        const baseRef = baseWorkspacesRef(workspaceId);
        return {
          ...baseRef,
          agents: {
            create: async (options: {
              config: { provider: string; systemPrompt?: string };
              env?: Record<string, string>;
              idempotencyKey?: string;
              title?: string;
              labels?: Record<string, string>;
            }) => {
              // Model real Paseo ordering: agent.open.before fires during create BEFORE
              // the new agent is registered in agents.list / agents.ref(id).refresh().
              const pendingId = `agent-${f.agents.length + 1}`;
              const sawAgentInRefresh = Boolean(await wrappedPaseo.agents.ref(pendingId).refresh());
              const request: PluginSessionOpenRequest = {
                agentId: pendingId,
                workspaceId,
                cwd: f.root,
                provider: options.config.provider.split("/")[0] ?? "test",
                purpose: "interactive",
                reason: "create",
                title: options.title ?? pendingId,
                background: false,
                labels: { ...(options.labels ?? {}) },
                metadata: {},
                tools: [],
                mcpServers: {},
                env: { ...(options.env ?? {}) },
              };
              const result = await teamSessionEnvironment({ request }, hookCtx);
              openEvents.push({
                agentId: pendingId,
                memberId: options.labels?.[MEMBER_LABEL],
                sawAgentInRefresh,
                result,
              });
              return baseRef.agents.create(options);
            },
          },
        };
      },
    },
  };

  const ctx = { ...f.ctx, paseo: wrappedPaseo } as typeof f.ctx;
  const hookCtx = { paseo: wrappedPaseo, signal: f.ctx.signal } as unknown as PluginHookContext;
  return { f, ctx, hookCtx, openEvents };
}

describe("TASK-015 F4: first-create and reset tool injection", () => {
  it("injects team_send_message (and swarm_propose_members only for the Orchestrator) on first Apply open before agent registration", async () => {
    const { ctx, openEvents } = await setupFirstOpenHarness();
    const team = teamFixture();

    await applyResearch({ workspaceId: "wks", team, bindings: {} }, ctx);

    expect(openEvents).toHaveLength(3);
    for (const event of openEvents) expect(event.sawAgentInRefresh).toBe(false);

    const lead = openEvents.find(event => event.memberId === "lead")?.result;
    const coderA = openEvents.find(event => event.memberId === "coder-a")?.result;
    const coderB = openEvents.find(event => event.memberId === "coder-b")?.result;

    expect(lead?.tools.map(tool => tool.name)).toContain("team_send_message");
    expect(lead?.tools.map(tool => tool.name)).toContain("swarm_propose_members");
    expect(lead?.appendSystemPrompt?.join("\n")).toContain("team_send_message");
    expect(lead?.appendSystemPrompt?.join("\n")).toContain("swarm_propose_members");
    expect(lead?.env.PASEO_TEAM_STATE_DIR).toBeDefined();
    expect(lead?.env.PASEO_TEAM_PROMPTS_DIR).toBeDefined();

    for (const nonLead of [coderA, coderB]) {
      expect(nonLead?.tools.map(tool => tool.name)).toContain("team_send_message");
      expect(nonLead?.tools.map(tool => tool.name)).not.toContain("swarm_propose_members");
      expect(nonLead?.appendSystemPrompt?.join("\n")).toContain("team_send_message");
      expect(nonLead?.appendSystemPrompt?.join("\n")).not.toContain("swarm_propose_members");
      expect(nonLead?.env.PASEO_TEAM_STATE_DIR).toBeDefined();
      expect(nonLead?.env.PASEO_TEAM_PROMPTS_DIR).toBeDefined();
    }

    const after = await readResearch({ workspaceId: "wks" }, ctx);
    expect(after.members.every(member => !member.pending)).toBe(true);
  });

  it("injects tools on the first open of freshly reset members (non-Orchestrator and Orchestrator)", async () => {
    const { ctx, openEvents } = await setupFirstOpenHarness();
    const team = teamFixture();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, ctx);
    openEvents.length = 0;

    await resetResearchMember({ workspaceId: "wks", memberId: "coder-a" }, ctx);
    expect(openEvents).toHaveLength(1);
    expect(openEvents[0]?.sawAgentInRefresh).toBe(false);
    expect(openEvents[0]?.result?.tools.map(tool => tool.name)).toEqual(["team_send_message"]);

    openEvents.length = 0;
    await resetResearchMember({ workspaceId: "wks", memberId: "lead" }, ctx);
    expect(openEvents).toHaveLength(1);
    expect(openEvents[0]?.sawAgentInRefresh).toBe(false);
    expect(openEvents[0]?.result?.tools.map(tool => tool.name)).toEqual(
      expect.arrayContaining(["team_send_message", "swarm_propose_members"]),
    );
  });

  it("injects nothing for foreign, unlabelled, unknown-member, non-interactive, other-Workspace, or archived sessions", async () => {
    const { f, hookCtx } = await setupFirstOpenHarness();
    const team = teamFixture();
    await mkdir(join(f.root, ".agents/swarms"), { recursive: true });
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig("research.yaml", team));
    f.addWorkspace({ id: "other-wks", title: "unrelated" });

    const baseRequest = (overrides: Partial<PluginSessionOpenRequest>): PluginSessionOpenRequest => ({
      agentId: "unregistered-agent",
      workspaceId: "wks",
      cwd: f.root,
      provider: "test",
      purpose: "interactive",
      reason: "create",
      title: "Probe",
      background: false,
      labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "coder-a" },
      metadata: {},
      tools: [],
      mcpServers: {},
      env: {},
      ...overrides,
    });

    // Unlabelled, foreign team, unknown member, non-interactive, and other Workspace (before registration)
    expect(await teamSessionEnvironment({ request: baseRequest({ labels: {} }) }, hookCtx)).toBeUndefined();
    expect(await teamSessionEnvironment({ request: baseRequest({ labels: { [TEAM_LABEL]: "foreign-team", [MEMBER_LABEL]: "coder-a" } }) }, hookCtx)).toBeUndefined();
    expect(await teamSessionEnvironment({ request: baseRequest({ labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "ghost" } }) }, hookCtx)).toBeUndefined();
    expect(await teamSessionEnvironment({ request: baseRequest({ purpose: "history" }) }, hookCtx)).toBeUndefined();
    expect(await teamSessionEnvironment({ request: baseRequest({ workspaceId: "other-wks" }) }, hookCtx)).toBeUndefined();

    // Existing archived agent or agent belonging to a different Workspace (even if request.labels looks valid)
    f.addAgent({ id: "archived-member", workspaceId: "wks", labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "coder-a" }, archivedAt: "2026-12-03T00:00:00Z" });
    expect(await teamSessionEnvironment({ request: baseRequest({ agentId: "archived-member" }) }, hookCtx)).toBeUndefined();

    f.addAgent({ id: "other-wks-member", workspaceId: "other-wks", labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "coder-a" } });
    expect(await teamSessionEnvironment({ request: baseRequest({ agentId: "other-wks-member" }) }, hookCtx)).toBeUndefined();

    // Non-create reasons (e.g. resume) require a live registered agent and must not trust request.labels on null refresh
    expect(await teamSessionEnvironment({ request: baseRequest({ reason: "resume" }) }, hookCtx)).toBeUndefined();

    // cwd outside the Project checkout must not receive team tools/env on create
    const outsideRoot = await f.addProject("outside-cwd");
    expect(await teamSessionEnvironment({ request: baseRequest({ cwd: outsideRoot }) }, hookCtx)).toBeUndefined();
  });
});

describe("TASK-015 Docs: Development instance MCP config", () => {
  it("documents daemon.mcp.injectIntoAgents true and ENABLE_CLAUDEAI_MCP_SERVERS=false in README Development instance", async () => {
    const readme = await readFile(join(process.cwd(), "README.md"), "utf8");
    const marker = "### Development instance";
    const start = readme.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    const section = readme.slice(start);
    expect(section).toContain("daemon.mcp.injectIntoAgents true");
    expect(section).toContain("ENABLE_CLAUDEAI_MCP_SERVERS=false");
  });
});

function codexTeam() {
  const team = teamFixture();
  team.members = team.members.map(member => ({
    ...member,
    launchSnapshot: { provider: "codex", model: "gpt-6.2-sol", modeId: "auto", thinkingOptionId: "medium" },
  }));
  return team;
}

function codexProposal(overrides: Record<string, unknown> = {}) {
  return {
    title: "Add Codex specialist",
    rationale: "Need Codex session with real host catalog entry.",
    references: [{ title: "Spec", url: "https://example.com/spec", note: "Baseline" }],
    recommendedCompositionId: "economy",
    roles: [{ id: "qa", name: "QA", promptBody: "Verify edge cases.", grants: [{ capability: "files.read" }] }],
    compositions: [
      {
        id: "economy",
        label: "Economy",
        tier: "economy",
        rationale: "Low thinking.",
        members: [{
          id: "codex-qa",
          roleId: "qa",
          knowledgeRefs: ["codex/gpt-6.2-sol"],
          launchSnapshot: { provider: "codex", model: "gpt-6.2-sol", modeId: "auto", thinkingOptionId: "low" },
        }],
      },
      {
        id: "balanced",
        label: "Balanced",
        tier: "balanced",
        rationale: "Medium thinking.",
        members: [{
          id: "codex-qa",
          roleId: "qa",
          knowledgeRefs: ["codex/gpt-6.2-sol"],
          launchSnapshot: { provider: "codex", model: "gpt-6.2-sol", modeId: "auto", thinkingOptionId: "medium" },
        }],
      },
    ],
    ...overrides,
  };
}

async function setupCatalogHarness(options: {
  snapshot: (...args: unknown[]) => Promise<unknown>;
  waitForReady?: (...args: unknown[]) => Promise<unknown>;
}) {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);

  await mkdir(join(f.root, "prompts"), { recursive: true });
  await writeFile(join(f.root, "prompts/common.md"), "Common instructions");
  await writeFile(join(f.root, "prompts/anchor.md"), "Anchor instructions");
  await writeFile(join(f.root, "prompts/programmer.md"), "Programmer instructions");

  const snapshotMock = vi.fn(options.snapshot);
  const waitForReadyMock = vi.fn(options.waitForReady ?? (async () => codexTrial.checkoutReady));
  const ctx = {
    ...f.ctx,
    paseo: {
      ...f.ctx.paseo,
      providers: {
        ...f.ctx.paseo.providers,
        snapshot: snapshotMock,
        waitForReady: waitForReadyMock,
      },
    },
  } as typeof f.ctx;

  return { f, ctx, snapshotMock, waitForReadyMock };
}

async function seedAppliedTeamWithTool(ctx: Awaited<ReturnType<typeof setupCatalogHarness>>["ctx"], f: Awaited<ReturnType<typeof setupCatalogHarness>>["f"]) {
  const readyTeam = teamFixture();
  await applyResearch({ workspaceId: "wks", team: readyTeam, bindings: {} }, f.ctx);
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
  const tool = createSwarmProposeMembersTool({
    projectRoot: f.root,
    workspaceId: "wks",
    teamId: readyTeam.id,
    senderMemberId: "lead",
    senderAgentId: lead.id,
    paseo: ctx.paseo,
  });
  return {
    tool,
    toolCtx: { agent: { id: lead.id, workspaceId: "wks" } } as unknown as Parameters<typeof tool.execute>[1],
  };
}

describe("TASK-015 F5: catalog readiness and cold-checkout wait consistency", () => {
  it("waits for cold-checkout loading Codex on Apply and succeeds with the settled real fixture", async () => {
    expect(codexTrial.hostTool).toEqual({ id: "codex", enabled: true, status: "available" });
    expect(codexTrial.host.entries[0]?.status).toBe("ready");
    expect(codexTrial.checkoutLoading.entries[0]?.status).toBe("loading");

    const { f, ctx, snapshotMock, waitForReadyMock } = await setupCatalogHarness({
      snapshot: async () => codexTrial.checkoutLoading,
      waitForReady: async () => codexTrial.checkoutReady,
    });

    await expect(applyResearch({ workspaceId: "wks", team: codexTeam(), bindings: {} }, ctx)).resolves.toMatchObject({ workspaceId: "wks" });
    expect(snapshotMock).toHaveBeenCalledTimes(1);
    expect(snapshotMock).toHaveBeenCalledWith({ cwd: f.root });
    expect(waitForReadyMock).toHaveBeenCalledTimes(1);
    expect(waitForReadyMock).toHaveBeenCalledWith({ cwd: f.root, timeoutMs: 5000 });

    snapshotMock.mockClear();
    waitForReadyMock.mockClear();
    await expect(resetResearchMember({ workspaceId: "wks", memberId: "coder-a" }, ctx)).resolves.toMatchObject({ agentId: expect.any(String) });
    expect(snapshotMock).toHaveBeenCalledTimes(1);
    expect(waitForReadyMock).toHaveBeenCalledTimes(1);
  });

  it("waits for cold-checkout loading Codex on swarm_propose_members and readSwarmProposals", async () => {
    const { f, ctx, snapshotMock, waitForReadyMock } = await setupCatalogHarness({
      snapshot: async () => codexTrial.checkoutLoading,
      waitForReady: async () => codexTrial.checkoutReady,
    });
    const { tool, toolCtx } = await seedAppliedTeamWithTool(ctx, f);

    const submit = await tool.execute(codexProposal(), toolCtx);
    expect(submit.isError).toBeUndefined();
    expect((submit.structuredContent as { proposalId?: string })?.proposalId).toEqual(expect.any(String));
    expect(waitForReadyMock).toHaveBeenCalledTimes(1);
    expect(waitForReadyMock).toHaveBeenCalledWith({ cwd: f.root, timeoutMs: 5000 });

    snapshotMock.mockClear();
    waitForReadyMock.mockClear();
    const list = await readSwarmProposals({ workspaceId: "wks" }, ctx);
    expect(list.proposals).toHaveLength(1);
    expect(list.proposals[0]?.status).toBe("valid");
    expect(list.proposals[0]?.issues).toEqual([]);
    expect(waitForReadyMock).toHaveBeenCalledTimes(1);

    snapshotMock.mockResolvedValueOnce({
      entries: [{ provider: "codex", enabled: true, status: "error", error: "Not authenticated; secret-raw-msg" }],
    });
    const staleList = await readSwarmProposals({ workspaceId: "wks" }, ctx);
    expect(staleList.proposals[0]?.status).toBe("stale");
    const staleMessages = staleList.proposals[0]?.issues.map(issue => issue.message).join("\n") ?? "";
    expect(staleMessages).toMatch(/not authenticated/i);
    expect(staleMessages).not.toContain("secret-raw-msg");
  });

  it("triggers waitForReady only when a requested enabled provider is loading", async () => {
    const { f, ctx, waitForReadyMock } = await setupCatalogHarness({
      snapshot: async () => ({
        entries: [
          { provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "M" }], modes: [{ id: "plan" }, { id: "ask" }] },
          { provider: "other", enabled: true, status: "ready", models: [{ id: "m", label: "M" }] },
          { provider: "slow-unrequested", enabled: true, status: "loading" },
          { provider: "disabled-loading", enabled: false, status: "loading" },
        ],
      }),
    });
    const { tool, toolCtx } = await seedAppliedTeamWithTool(ctx, f);

    await expect(applyResearch({ workspaceId: "wks", team: teamFixture(), bindings: {} }, ctx)).resolves.toMatchObject({ workspaceId: "wks" });
    const submit = await tool.execute(
      codexProposal({
        compositions: [
          {
            id: "economy",
            label: "Economy",
            tier: "economy",
            rationale: "Plan mode.",
            members: [{ id: "test-qa", roleId: "qa", knowledgeRefs: ["test/m"], launchSnapshot: { provider: "test", model: "m", modeId: "plan" } }],
          },
          {
            id: "balanced",
            label: "Balanced",
            tier: "balanced",
            rationale: "Ask mode.",
            members: [{ id: "test-qa", roleId: "qa", knowledgeRefs: ["test/m"], launchSnapshot: { provider: "test", model: "m", modeId: "ask" } }],
          },
        ],
      }),
      toolCtx,
    );
    expect(submit.isError).toBeUndefined();
    expect(waitForReadyMock).not.toHaveBeenCalled();
  });

  it("resnapshots when waitForReady times out and succeeds if requested provider is now ready", async () => {
    let calls = 0;
    const { f, ctx, snapshotMock, waitForReadyMock } = await setupCatalogHarness({
      snapshot: async () => (++calls % 2 === 1 ? codexTrial.checkoutLoading : codexTrial.checkoutReady),
      waitForReady: async () => { throw new Error("Timed out waiting for providers: slow-sibling"); },
    });

    await expect(applyResearch({ workspaceId: "wks", team: codexTeam(), bindings: {} }, ctx)).resolves.toMatchObject({ workspaceId: "wks" });
    expect(waitForReadyMock).toHaveBeenCalledTimes(1);
    expect(snapshotMock).toHaveBeenCalledTimes(2);

    const { tool, toolCtx } = await seedAppliedTeamWithTool(ctx, f);
    snapshotMock.mockClear();
    waitForReadyMock.mockClear();
    const submit = await tool.execute(codexProposal(), toolCtx);
    expect(submit.isError).toBeUndefined();
    expect(waitForReadyMock).toHaveBeenCalledTimes(1);
    expect(snapshotMock).toHaveBeenCalledTimes(2);
  });

  it("reports still-loading distinctly from disabled and not-authenticated after waitForReady timeout", async () => {
    const { f, ctx, snapshotMock, waitForReadyMock } = await setupCatalogHarness({
      snapshot: async () => codexTrial.checkoutLoading,
      waitForReady: async () => { throw new Error("Timed out waiting for providers: codex"); },
    });

    await expect(applyResearch({ workspaceId: "wks", team: codexTeam(), bindings: {} }, ctx)).rejects.toThrow(/still loading/i);
    await expect(applyResearch({ workspaceId: "wks", team: codexTeam(), bindings: {} }, ctx)).rejects.not.toThrow(/disabled|authenticated|unavailable/i);
    expect(waitForReadyMock).toHaveBeenCalledTimes(2);
    expect(snapshotMock).toHaveBeenCalledTimes(4);

    const { tool, toolCtx } = await seedAppliedTeamWithTool(ctx, f);
    const submit = await tool.execute(codexProposal(), toolCtx);
    expect(submit.isError).toBe(true);
    expect(submit.text).toMatch(/still loading/i);
    expect(submit.text).not.toMatch(/disabled|authenticated|unavailable/i);
  });

  it("distinguishes unknown, disabled, loading, not-authenticated, probe error, and unavailable in both Apply and proposal validation (expanded and compact)", async () => {
    const team = codexTeam();
    const baseTeam = teamFixture();
    const proposal = codexProposal();

    const cases: Array<{
      name: string;
      snapshot: { entries: unknown[]; compactSnapshot?: unknown };
      expected: RegExp;
      forbidden: RegExp;
    }> = [
      {
        name: "unknown provider",
        snapshot: { entries: [] },
        expected: /unknown on this host/i,
        forbidden: /disabled|loading|authenticated|catalog discovery failed/i,
      },
      {
        name: "disabled provider",
        snapshot: { entries: [{ provider: "codex", enabled: false, status: "ready", models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }] }] },
        expected: /is disabled/i,
        forbidden: /unknown|loading|authenticated|catalog discovery failed|unavailable/i,
      },
      {
        name: "still loading provider",
        snapshot: codexTrial.checkoutLoading,
        expected: /still loading/i,
        forbidden: /unknown|disabled|authenticated|catalog discovery failed|unavailable/i,
      },
      {
        name: "not authenticated (status=error with auth message)",
        snapshot: { entries: [{ provider: "codex", enabled: true, status: "error", error: "Not authenticated; run codex login sk-raw-secret-123" }] },
        expected: /not authenticated/i,
        forbidden: /unknown|disabled|loading|catalog discovery failed|unavailable|run codex login|sk-raw-secret-123/i,
      },
      {
        name: "not authenticated in compactSnapshot (status=unavailable with 401)",
        snapshot: {
          entries: [],
          compactSnapshot: {
            entries: [{ provider: "codex", enabled: true, status: "unavailable", error: "401 Unauthorized raw-bearer-token" }],
            thinkingSets: [],
          },
        },
        expected: /not authenticated/i,
        forbidden: /unknown|disabled|loading|catalog discovery failed|unavailable|401 Unauthorized|raw-bearer-token/i,
      },
      {
        name: "probe error (non-auth process exit)",
        snapshot: { entries: [{ provider: "codex", enabled: true, status: "error", error: "Codex process exited with status 1: /private/stderr" }] },
        expected: /catalog discovery failed/i,
        forbidden: /unknown|disabled|loading|authenticated|unavailable|exited with status 1|\/private\/stderr/i,
      },
      {
        name: "unavailable without auth error",
        snapshot: { entries: [{ provider: "codex", enabled: true, status: "unavailable" }] },
        expected: /unavailable on this host/i,
        forbidden: /unknown|disabled|loading|authenticated|catalog discovery failed/i,
      },
    ];

    for (const scenario of cases) {
      const { f, ctx } = await setupCatalogHarness({
        snapshot: async () => scenario.snapshot,
        waitForReady: async () => scenario.snapshot,
      });
      await expect(applyResearch({ workspaceId: "wks", team, bindings: {} }, ctx), scenario.name).rejects.toThrow(scenario.expected);
      await expect(applyResearch({ workspaceId: "wks", team, bindings: {} }, ctx), scenario.name).rejects.not.toThrow(scenario.forbidden);

      const directApply = validateResearch(team, providerCatalogEntries(scenario.snapshot as never));
      expect(directApply.join("\n"), scenario.name).toMatch(scenario.expected);
      expect(directApply.join("\n"), scenario.name).not.toMatch(scenario.forbidden);

      const { tool, toolCtx } = await seedAppliedTeamWithTool(ctx, f);
      const submit = await tool.execute(proposal, toolCtx);
      expect(submit.isError, scenario.name).toBe(true);
      expect(submit.text, scenario.name).toMatch(scenario.expected);
      expect(submit.text, scenario.name).not.toMatch(scenario.forbidden);

      const validated = validateMemberProposalV2(proposal, baseTeam, scenario.snapshot as never);
      expect(validated.proposal, scenario.name).toBeUndefined();
      const validatedText = validated.issues.map(issue => issue.message).join("\n");
      expect(validatedText, scenario.name).toMatch(scenario.expected);
      expect(validatedText, scenario.name).not.toMatch(scenario.forbidden);
    }
  });
});
