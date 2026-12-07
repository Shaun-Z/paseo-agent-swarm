import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import {
  finishGeneratedApproval,
  generatedHash,
  generatedKey,
  generatedPromptFile,
  generatedStore,
  GENERATED_LABEL,
  GENERATED_POLICY,
  reserveGeneratedSession,
  writeGeneratedIntent,
  writeGeneratedMirror,
} from "../server/generated-layer";
import { generatedMemberProfile } from "../server/generated-members";
import { confirmMemberMigration, memberMigrationTargets, previewMemberMigration } from "../server/member-migration";
import { confirmMemberPromotion, previewMemberPromotion } from "../server/member-promotion";
import { reviewModelGuideProposal } from "../server/model-guide";
import { applyResearch, readResearch } from "../server/research-team";
import { readSwarmProposals, swarmProposalPrompt } from "../server/swarm-proposals";
import { approveSpawnProposal } from "../server/swarm-spawn";
import { teamSessionEnvironment } from "../server/team-environment";
import { MODEL_GUIDE_FILE } from "../shared/model-guide";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { teamStateDirectory } from "../shared/team-storage";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const originalPaseoHome = process.env.PASEO_HOME;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = originalPaseoHome;
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function catalog() {
  return {
    entries: [
      { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }, { id: "ask" }], models: [{ id: "m", label: "M", isSelectable: true }] },
      { provider: "other", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "Other", isSelectable: true }] },
      { provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }] },
    ],
  };
}

async function setupHarness(opts: { anchorGrants?: unknown[]; workerGrants?: unknown[] } = {}) {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  const paseoHome = await realpath(await mkdtemp(join(tmpdir(), "paseo-home-042-")));
  cleanups.push(() => rm(paseoHome, { recursive: true, force: true }));
  process.env.PASEO_HOME = paseoHome;
  f.setProvidersSnapshot(catalog());

  await mkdir(join(f.root, "prompts"), { recursive: true });
  for (const name of ["common", "anchor", "programmer"]) {
    await writeFile(join(f.root, `prompts/${name}.md`), `${name} instructions`);
  }

  const baseWorkspaceRef = f.ctx.paseo.workspaces.ref;
  const baseAgentRef = f.ctx.paseo.agents.ref;
  const ctx = {
    ...f.ctx,
    paseo: {
      ...f.ctx.paseo,
      workspaces: {
        ...f.ctx.paseo.workspaces,
        ref: (wsId: string) => {
          const base = baseWorkspaceRef(wsId);
          return {
            ...base,
            agents: {
              ...base.agents,
              create: async (input: Parameters<typeof base.agents.create>[0]) => {
                const handle = await base.agents.create(input);
                await teamSessionEnvironment({
                  request: {
                    agentId: handle.id,
                    workspaceId: wsId,
                    cwd: f.root,
                    provider: input.config.provider.split("/")[0] ?? "",
                    purpose: "interactive",
                    reason: "create",
                    title: handle.id,
                    background: false,
                    labels: (input.labels as Record<string, string>) ?? {},
                    metadata: {},
                    tools: [],
                    mcpServers: {},
                    env: {},
                  },
                }, ctx as never);
                return handle;
              },
            },
          };
        },
      },
      agents: {
        ...f.ctx.paseo.agents,
        ref: (id: string) => ({
          ...baseAgentRef(id),
          commands: async () => ({ commands: [], error: null }),
          reload: async () => null,
        }),
      },
    },
  } as unknown as typeof f.ctx;

  const team = teamFixture();
  team.roles[0]!.grants = (opts.anchorGrants ?? [{ capability: "swarm.spawn" }]) as never;
  if (opts.workerGrants !== undefined) team.roles[1]!.grants = opts.workerGrants as never;
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, ctx);
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
  const worker = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!;

  const openMember = (
    agentId: string,
    memberId: string,
    extraTools: Array<{ name: string }> = [],
    extraPrompts: string[] = [],
  ) =>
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
        tools: extraTools as never,
        mcpServers: {},
        env: {},
        appendSystemPrompt: extraPrompts,
      },
    }, ctx as never);

  return { f, paseoHome, team, lead, worker, ctx, openMember };
}

async function seedHistoricalGenerated(h: Awaited<ReturnType<typeof setupHarness>>, opts: { memberId: string; roleId: string }) {
  const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, true);
  const proposalId = randomUUID();
  const createdAt = new Date().toISOString();
  const prompt = `Historical prompt for ${opts.memberId}`;
  const grants = [{ capability: "files.read", scope: ["src/**"] }] as never;
  const member = await generatedMemberProfile(
    h.ctx.paseo,
    { id: opts.memberId, name: opts.memberId, roleId: opts.roleId },
    { provider: "claude", model: "sonnet", modeId: "default" },
    grants,
  );
  const promptFile = generatedPromptFile(store, opts.roleId);
  await mkdir(dirname(join(h.f.root, promptFile)), { recursive: true });
  await writeFile(join(h.f.root, promptFile), prompt);
  const selection = {
    proposalId,
    sequence: 1,
    compositionId: "historical",
    overrides: {},
    createdAt,
    proposalHash: generatedHash({ kind: "historical", proposalId }),
  };
  const intent = {
    projectId: h.f.projects[0]!.id,
    workspaceId: "wks",
    teamId: h.team.id,
    policyRevision: GENERATED_POLICY,
    proposalId,
    selection,
    selectionHash: generatedHash(selection),
    approvedAt: createdAt,
    tier: "custom" as const,
    orchestratorMemberId: h.team.orchestratorMemberId,
    roles: [{ id: opts.roleId, name: opts.roleId, grants, promptFiles: [promptFile], promptHash: generatedHash(prompt) }],
    members: [member],
  };
  await writeGeneratedIntent(store, intent as never);
  await finishGeneratedApproval(store, generatedKey(intent as never), "approved");
  await writeGeneratedMirror(h.f.root, store, intent as never, "approved");
  const agentId = await reserveGeneratedSession(h.f.root, h.f.projects[0]!.id, h.team.id, generatedKey(intent as never), opts.memberId);
  const agent = h.f.addAgent({
    id: agentId,
    workspaceId: "wks",
    labels: { [TEAM_LABEL]: h.team.id, [MEMBER_LABEL]: opts.memberId, [GENERATED_LABEL]: generatedKey(intent as never) },
  });
  return { store, intent, agent, key: generatedKey(intent as never) };
}

describe("TASK-042 step 1: removed Orchestrator member-proposal entry points", () => {
  it("unregisters research.member-proposal.{select,preview,approve} while keeping spawn, model-guide, promotion, and migration RPCs", async () => {
    const handled = new Set<string>();
    const hooks: string[] = [];
    const server = {
      handle: vi.fn((rpc: { name: string }) => { handled.add(rpc.name); }),
      addHook: vi.fn((name: string) => { hooks.push(name); }),
      registerSettings: vi.fn(),
    } as unknown as PluginServerContext;

    const cleanup = contribute(server);
    try {
      expect(hooks).toContain("agent.open.before");
      expect(handled.has("research.member-proposal.select")).toBe(false);
      expect(handled.has("research.member-proposal.preview")).toBe(false);
      expect(handled.has("research.member-proposal.approve")).toBe(false);

      for (const retained of [
        "research.proposals",
        "research.model-guide.review",
        "research.spawn-proposal.approve",
        "research.spawn-policy.set",
        "research.generated.stop-all",
        "research.generated-member.remove",
        "research.generated-member.promotion-preview",
        "research.generated-member.promote",
        "research.member-migration.targets",
        "research.member-migration.preview",
        "research.member-migration.confirm",
      ]) {
        expect(handled.has(retained), `missing retained RPC ${retained}`).toBe(true);
      }
    } finally {
      await cleanup?.();
    }
  });

  it("removes swarm_propose_members tool and prompt from Orchestrator while keeping messenger, model-guide, and spawn tools", async () => {
    const h = await setupHarness({
      anchorGrants: [{ capability: "swarm.spawn" }, { capability: "swarm.propose" }],
      workerGrants: [{ capability: "swarm.spawn" }],
    });

    const leadSession = await h.openMember(
      h.lead.id,
      "lead",
      [{ name: "swarm_propose_members" }],
      ["Keep user prompt.", swarmProposalPrompt],
    );
    const leadTools = leadSession!.tools.map(tool => tool.name);
    expect(leadTools).not.toContain("swarm_propose_members");
    expect(leadTools).toContain("team_send_message");
    expect(leadTools).toContain("swarm_model_guide");
    expect(leadTools).toContain("swarm_propose_model_guide");
    expect(leadTools).toContain("swarm_spawn_member");
    expect(leadTools).toContain("swarm_terminate_member");
    expect(leadSession?.appendSystemPrompt).toContain("Keep user prompt.");
    expect(leadSession?.appendSystemPrompt).not.toContain(swarmProposalPrompt);
    expect(leadSession?.appendSystemPrompt?.join("\n")).not.toContain("swarm_propose_members");

    const workerSession = await h.openMember(
      h.worker.id,
      "coder-a",
      [{ name: "swarm_propose_members" }],
      ["Keep worker prompt.", swarmProposalPrompt],
    );
    const workerTools = workerSession!.tools.map(tool => tool.name);
    expect(workerTools).not.toContain("swarm_propose_members");
    expect(workerTools).toContain("team_send_message");
    expect(workerTools).toContain("swarm_spawn_member");
    expect(workerTools).toContain("swarm_terminate_member");
    expect(workerSession?.appendSystemPrompt).toContain("Keep worker prompt.");
    expect(workerSession?.appendSystemPrompt).not.toContain(swarmProposalPrompt);
    expect(workerSession?.appendSystemPrompt?.join("\n")).not.toContain("swarm_propose_members");
  });
});

describe("TASK-042 step 1: historical records untouched and retained spawn/guide/promotion/migration", () => {
  it("reads spawn and model-guide proposals without crashing and leaves legacy/v2 member-proposal files untouched on disk", async () => {
    const h = await setupHarness({
      anchorGrants: [{ capability: "swarm.spawn" }, { capability: "swarm.propose" }],
    });
    const proposalsDir = join(h.f.root, teamStateDirectory(h.team.id), "proposals");
    await mkdir(proposalsDir, { recursive: true });

    const legacyId = randomUUID();
    const legacyPath = join(proposalsDir, `${legacyId}.json`);
    const legacyText = JSON.stringify({
      id: legacyId,
      createdAt: "2026-12-01T00:00:00.000Z",
      fromMemberId: "lead",
      fromAgentId: h.lead.id,
      proposal: {
        title: "Legacy proposal",
        rationale: "Old v1 record",
        roles: [{ id: "old-role", name: "Old Role", promptBody: "Old prompt" }],
        members: [{ id: "old-m", roleId: "old-role", launchSnapshot: { provider: "test", model: "m" } }],
      },
    }) + "\n";

    const v2Id = randomUUID();
    const v2Path = join(proposalsDir, `${v2Id}.json`);
    const v2Text = JSON.stringify({
      kind: "members",
      schemaVersion: 2,
      id: v2Id,
      createdAt: "2026-12-02T00:00:00.000Z",
      fromMemberId: "lead",
      fromAgentId: h.lead.id,
      proposal: {
        title: "Historical v2 proposal",
        rationale: "Should remain untouched on disk",
        compositions: [
          {
            id: "eco",
            label: "Economy",
            rationale: "Low cost",
            roles: [{ id: "gen-role", name: "Gen Role", promptBody: "Do work", grants: [] }],
            members: [{ id: "gen-1", roleId: "gen-role", launchSnapshot: { provider: "claude", model: "sonnet" } }],
          },
          {
            id: "bal",
            label: "Balanced",
            rationale: "Balanced",
            roles: [{ id: "gen-role", name: "Gen Role", promptBody: "Do work", grants: [] }],
            members: [{ id: "gen-1", roleId: "gen-role", launchSnapshot: { provider: "claude", model: "sonnet" } }],
          },
        ],
      },
      estimates: [],
    }) + "\n";

    const selectionPath = join(proposalsDir, `${v2Id}.selection.json`);
    const selectionText = JSON.stringify({
      proposalId: v2Id,
      sequence: 1,
      compositionId: "eco",
      overrides: {},
      createdAt: "2026-12-02T00:01:00.000Z",
      proposalHash: "0".repeat(64),
    }) + "\n";

    await writeFile(legacyPath, legacyText, "utf8");
    await writeFile(v2Path, v2Text, "utf8");
    await writeFile(selectionPath, selectionText, "utf8");

    // Create a real spawn proposal and a real model-guide proposal via the retained tools.
    const leadSession = await h.openMember(h.lead.id, "lead");
    const spawnTool = leadSession!.tools.find(tool => tool.name === "swarm_spawn_member")!;
    const guideProposeTool = leadSession!.tools.find(tool => tool.name === "swarm_propose_model_guide")!;
    const toolCtx = { agent: { id: h.lead.id, workspaceId: "wks" }, cwd: h.f.root } as never;

    const spawnRes = await spawnTool.execute({
      memberId: "spawned-1",
      role: { id: "spawned-role", name: "Spawned Role", promptBody: "Do extra work", grants: [] },
      launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" },
    }, toolCtx);
    expect(spawnRes).not.toMatchObject({ isError: true });

    const guideRes = await guideProposeTool.execute({
      upserts: [{
        modelId: "sonnet",
        vendor: "Anthropic",
        routes: [{ provider: "claude", model: "sonnet" }],
        strengths: ["coding"],
        weaknesses: [],
        costTier: { value: 3, basis: "inferred" },
        speedTier: { value: 4, basis: "inferred" },
        sources: [],
        verifiedAt: new Date().toISOString().slice(0, 10),
      }],
      removals: [],
    }, toolCtx);
    expect(guideRes).not.toMatchObject({ isError: true });

    const listed = await readSwarmProposals({ workspaceId: "wks" }, h.ctx);
    const spawnRecord = listed.proposals.find(record => record.kind === "spawn");
    const guideRecord = listed.proposals.find(record => record.kind === "model-guide");
    expect(spawnRecord).toBeDefined();
    expect(guideRecord).toBeDefined();

    // Member-proposal files on disk remain completely untouched.
    expect(await readFile(legacyPath, "utf8")).toBe(legacyText);
    expect(await readFile(v2Path, "utf8")).toBe(v2Text);
    expect(await readFile(selectionPath, "utf8")).toBe(selectionText);

    // Approve the model-guide proposal via retained RPC handler.
    const guideReview = await reviewModelGuideProposal({
      workspaceId: "wks",
      proposalId: guideRecord!.id,
      decision: "approve",
    }, h.ctx);
    expect(guideReview.status).toBe("approved");
    expect(await readFile(join(h.f.root, MODEL_GUIDE_FILE), "utf8")).toContain("modelId: sonnet");

    // Approve the manual spawn proposal via retained RPC handler.
    if (spawnRecord?.kind !== "spawn") throw new Error("Expected spawn proposal");
    const spawned = await approveSpawnProposal({
      workspaceId: "wks",
      proposalId: spawnRecord.proposalId,
      proposalHash: spawnRecord.proposalHash,
    }, h.ctx);
    expect(spawned.status).toBe("spawned");
    expect(spawned.memberId).toBe("spawned-1");

    // Terminate the spawned member cleanly.
    const terminateTool = leadSession!.tools.find(tool => tool.name === "swarm_terminate_member")!;
    const terminated = await terminateTool.execute({ memberId: "spawned-1", reason: "done" }, toolCtx);
    expect(terminated).toMatchObject({ text: expect.stringMatching(/terminated|archived/i) });
  });

  it("keeps historical generated receipts readable and supports promotion and member migration", async () => {
    const h = await setupHarness();
    const historical = await seedHistoricalGenerated(h, { memberId: "hist-1", roleId: "hist-role" });

    // Recognized by readResearch and reopenable via teamSessionEnvironment.
    const read = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(read.errors).toEqual([]);
    expect(read.generatedMembers?.some(member => member.id === "hist-1")).toBe(true);
    expect(read.members.find(member => member.id === "hist-1")?.agentId).toBe(historical.agent.id);

    const reopened = await teamSessionEnvironment({
      request: {
        agentId: historical.agent.id,
        workspaceId: "wks",
        cwd: h.f.root,
        provider: "claude",
        purpose: "interactive",
        reason: "resume",
        title: "hist-1",
        background: false,
        labels: historical.agent.labels,
        metadata: {},
        tools: [],
        mcpServers: {},
        env: {},
      },
    }, h.ctx as never);
    expect(reopened?.tools.map(tool => tool.name)).not.toContain("swarm_propose_members");
    expect(reopened?.tools.map(tool => tool.name)).toContain("team_send_message");

    // Promote historical generated member to spec.
    const promoPreview = await previewMemberPromotion({
      workspaceId: "wks",
      members: [{ memberId: "hist-1" }],
    }, h.ctx);
    const promoResult = await confirmMemberPromotion({
      workspaceId: "wks",
      members: [{ memberId: "hist-1" }],
      promotionId: promoPreview.promotionId,
      previewHash: promoPreview.previewHash,
    }, h.ctx);
    expect(promoResult.memberIds).toEqual(["hist-1"]);

    const afterPromote = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(afterPromote.team?.members.some(member => member.id === "hist-1")).toBe(true);
    expect(afterPromote.generatedMembers).toEqual([]);

    // Member migration works on the promoted/spec member.
    const targets = await memberMigrationTargets({ workspaceId: "wks" }, h.ctx);
    expect(targets.pending).toEqual([]);
    const migPreview = await previewMemberMigration({
      workspaceId: "wks",
      target: { kind: "new", name: "migrated-swarm", workspace: "migrated-ws" },
      members: [{ memberId: "hist-1" }],
    }, h.ctx);
    expect(migPreview.conflicts).toEqual([]);
    const migConfirmed = await confirmMemberMigration({
      workspaceId: "wks",
      target: { kind: "new", name: "migrated-swarm", workspace: "migrated-ws" },
      members: [{ memberId: "hist-1" }],
      migrationId: migPreview.migrationId,
      previewHash: migPreview.previewHash!,
    }, h.ctx);
    expect(migConfirmed.target.workspaceId).toBeTruthy();
  });
});
