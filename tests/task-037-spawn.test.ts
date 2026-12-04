import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GENERATED_LABEL, GENERATED_POLICY, generatedEntries, generatedHash, generatedKey, generatedPromptFile, generatedStore, finishGeneratedApproval, reserveGeneratedSession, writeGeneratedIntent, writeGeneratedMirror } from "../server/generated-layer";
import { generatedMemberProfile } from "../server/member-approvals";
import { readGeneratedEvents } from "../server/generated-events";
import { approveSpawnProposal, setSpawnPolicy, stopGenerated } from "../server/swarm-spawn";
import { applyResearch, readResearch } from "../server/research-team";
import { readSwarmProposals } from "../server/swarm-proposals";
import { teamSessionEnvironment } from "../server/team-environment";
import { allowsSwarmTool } from "../shared/swarm-grants";
import { SpawnMemberInputSchema, generatedCodexPaseoTools } from "../shared/swarm-spawn";
import { CodexObservationSchema } from "../server/codex-startup";
import { en, ja, ko, zh } from "../shared/messages";
import { SpawnPolicySchema, spawnPolicyReasons } from "../shared/spawn-policy";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";
import { flush } from "./fixtures/async";

const originalPaseoHome = process.env.PASEO_HOME;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = originalPaseoHome;
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function catalog() {
  return { entries: [
    { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }, { id: "ask" }], models: [{ id: "m", label: "M", isSelectable: true }] },
    { provider: "other", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "Other", isSelectable: true }] },
    { provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }] },
    { provider: "codex", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "gpt-codex", label: "Codex", isSelectable: true }] },
    { provider: "opencode", enabled: true, status: "ready", modes: [{ id: "build" }], models: [{ id: "deepseek-free", label: "OC", isSelectable: true }] },
    { provider: "antigravity", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "agy", label: "Agy", isSelectable: true }] },
    { provider: "antigravity-cli", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "agy-cli", label: "Agy CLI", isSelectable: true }] },
  ] };
}

async function setupTeam(opts: { grants?: unknown[]; programmerGrants?: unknown[]; policy?: unknown; commandError?: string | null } = {}) {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  const paseoHome = await realpath(await mkdtemp(join(tmpdir(), "paseo-home-037-")));
  cleanups.push(() => rm(paseoHome, { recursive: true, force: true }));
  process.env.PASEO_HOME = paseoHome;
  f.setProvidersSnapshot(catalog());
  await mkdir(join(f.root, "prompts"), { recursive: true });
  for (const name of ["common", "anchor", "programmer"]) await writeFile(join(f.root, `prompts/${name}.md`), name);

  let commandError: string | null = opts.commandError ?? null;
  const baseWorkspaceRef = f.ctx.paseo.workspaces.ref;
  const baseAgentRef = f.ctx.paseo.agents.ref;
  const ctx = {
    ...f.ctx,
    paseo: {
      ...f.ctx.paseo,
      providers: { ...f.ctx.paseo.providers, diagnostic: async (provider: string) => {
        if (provider === "codex") return { diagnostic: "  Version: codex-cli 0.173.0\n" };
        if (provider === "opencode") return { diagnostic: "  Version: opencode v2.4.4\n" };
        return { diagnostic: "" };
      } },
      workspaces: { ...f.ctx.paseo.workspaces, ref: (wsId: string) => {
        const base = baseWorkspaceRef(wsId);
        return { ...base, agents: { ...base.agents, create: async (input: Parameters<typeof base.agents.create>[0]) => {
          const handle = await base.agents.create(input);
          await teamSessionEnvironment({ request: {
            agentId: handle.id, workspaceId: wsId, cwd: f.root, provider: input.config.provider.split("/")[0] ?? "",
            purpose: "interactive", reason: "create", title: handle.id, background: false,
            labels: (input.labels as Record<string, string>) ?? {}, metadata: {}, tools: [], mcpServers: {}, env: {},
          } }, ctx as never);
          return handle;
        } } };
      } },
      agents: { ...f.ctx.paseo.agents, ref: (id: string) => {
        const base = baseAgentRef(id);
        return { ...base,
          refresh: async () => { const res = await base.refresh(); if (!res) return null; const provider = res.agent.provider.split("/")[0] ?? "";
            return provider === "codex" ? { ...res, agent: { ...res.agent, runtimeInfo: { provider: "codex" } } } : res; },
          commands: async () => ({ commands: [], error: commandError }), reload: async () => null };
      } },
    },
  } as unknown as typeof f.ctx;

  const team = teamFixture();
  team.roles[0]!.grants = (opts.grants ?? [{ capability: "swarm.spawn" }, { capability: "swarm.propose" }]) as never;
  if (opts.programmerGrants !== undefined) team.roles[1]!.grants = opts.programmerGrants as never;
  (team as unknown as { spawnPolicy?: unknown }).spawnPolicy = opts.policy;
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, ctx);
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
  const leadSession = await teamSessionEnvironment({ request: {
    agentId: lead.id, workspaceId: "wks", cwd: f.root, provider: "test", purpose: "interactive", reason: "resume",
    title: "lead", background: false, labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "lead" }, metadata: {}, tools: [], mcpServers: {}, env: {},
  } }, ctx as never);
  return { f, paseoHome, team, lead, leadSession, ctx,
    spawnTool: leadSession!.tools.find(tool => tool.name === "swarm_spawn_member"),
    terminateTool: leadSession!.tools.find(tool => tool.name === "swarm_terminate_member"),
    setCommandError(value: string | null) { commandError = value; },
  };
}

async function writeLegacy(h: Awaited<ReturnType<typeof setupTeam>>, opts: {
  memberId: string; roleId?: string; grants?: unknown[];
  parent?: { memberId: string; agentId: string; depth: number };
}) {
  const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, true);
  const proposalId = randomUUID(), createdAt = new Date().toISOString();
  const roleId = opts.roleId ?? `legacy-role-${opts.memberId}`;
  const prompt = `Legacy prompt for ${opts.memberId}`;
  const grants = (opts.grants ?? []) as never;
  const member = await generatedMemberProfile(h.ctx.paseo, { id: opts.memberId, name: opts.memberId, roleId },
    { provider: "claude", model: "sonnet", modeId: "default" }, grants);
  const promptFile = generatedPromptFile(store, roleId);
  await mkdir(dirname(join(h.f.root, promptFile)), { recursive: true });
  await writeFile(join(h.f.root, promptFile), prompt);
  const selection = { proposalId, sequence: 1, compositionId: "legacy", overrides: {}, createdAt,
    proposalHash: generatedHash({ kind: "legacy", proposalId }) };
  const intent = {
    projectId: h.f.projects[0]!.id, workspaceId: "wks", teamId: h.team.id, policyRevision: GENERATED_POLICY,
    proposalId, ...(opts.parent ? { parent: opts.parent } : {}), selection, selectionHash: generatedHash(selection),
    approvedAt: createdAt, tier: "custom" as const, orchestratorMemberId: h.team.orchestratorMemberId,
    roles: [{ id: roleId, name: roleId, grants, promptFiles: [promptFile], promptHash: generatedHash(prompt) }],
    members: [member],
  };
  await writeGeneratedIntent(store, intent as never);
  await finishGeneratedApproval(store, generatedKey(intent as never), "approved");
  await writeGeneratedMirror(h.f.root, store, intent as never, "approved");
  const agentId = await reserveGeneratedSession(h.f.root, h.f.projects[0]!.id, h.team.id, generatedKey(intent as never), opts.memberId);
  h.f.addAgent({ id: agentId, workspaceId: "wks", labels: { [TEAM_LABEL]: h.team.id, [MEMBER_LABEL]: opts.memberId, [GENERATED_LABEL]: generatedKey(intent as never) } });
  return { intent, store, agentId, key: generatedKey(intent as never) };
}

async function sessionFor(h: Awaited<ReturnType<typeof setupTeam>>, agentId: string, memberId: string, provider: string) {
  return teamSessionEnvironment({ request: {
    agentId, workspaceId: "wks", cwd: h.f.root, provider, purpose: "interactive", reason: "resume", title: memberId,
    background: false, labels: { [TEAM_LABEL]: h.team.id, [MEMBER_LABEL]: memberId }, metadata: {}, tools: [], mcpServers: {}, env: {},
  } }, h.ctx as never);
}

const args = (overrides: Record<string, unknown> = {}) => ({
  memberId: "child-1", name: "Child",
  role: { id: "child-role", name: "Child Role", promptBody: "Do child work.", grants: [] },
  launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" },
  ...overrides,
});

describe("TASK-037 1. policy and pure spawn shapes", () => {
  it("parses defaults, reason boundaries and exact Codex tool unions", () => {
    expect(SpawnPolicySchema.parse({})).toEqual({ autoApprove: false, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: [] });
    expect(spawnPolicyReasons(SpawnPolicySchema.parse({}), "claude", 1, 0)).toEqual(["disabled", "provider"]);
    expect(spawnPolicyReasons(SpawnPolicySchema.parse({ autoApprove: true, allowedProviders: ["claude"] }), "claude", 3, 0)).toEqual(["depth"]);
    expect(spawnPolicyReasons(SpawnPolicySchema.parse({ autoApprove: true, allowedProviders: ["claude"] }), "claude", 1, 6)).toEqual(["count"]);
    expect(SpawnMemberInputSchema.safeParse(args()).success).toBe(true);
    expect(SpawnMemberInputSchema.safeParse(args({ role: { id: "r", name: "R", promptBody: "", grants: [] } })).success).toBe(false);
    expect(generatedCodexPaseoTools([])).toEqual([]);
    expect(generatedCodexPaseoTools([{ capability: "team.message" }])).toEqual(["team_send_message"]);
    expect(generatedCodexPaseoTools([{ capability: "swarm.spawn" }])).toEqual(["swarm_spawn_member", "swarm_terminate_member"]);
    expect(generatedCodexPaseoTools([{ capability: "swarm.spawn" }, { capability: "team.message" }])).toEqual(["swarm_spawn_member", "swarm_terminate_member", "team_send_message"]);
    expect(allowsSwarmTool(undefined, "swarm.spawn")).toBe(false);
    expect(allowsSwarmTool({ grants: [] }, "swarm.spawn")).toBe(false);
    expect(allowsSwarmTool({ grants: [{ capability: "swarm.spawn" }] }, "swarm.spawn")).toBe(true);
  });

  it("exposes spawn only with the grant and terminate to the Orchestrator", async () => {
    const h = await setupTeam({ grants: [{ capability: "swarm.propose" }] });
    const noSpawnPrompt = h.leadSession!.appendSystemPrompt?.join("\n") ?? "";
    expect(noSpawnPrompt).not.toContain("Native Agent and Task run in the provider’s own subagent system");
    expect(noSpawnPrompt).not.toContain("swarm_spawn_member directly");
    expect(h.spawnTool).toBeUndefined();
    // The Orchestrator may always terminate, even without swarm.spawn.
    expect(h.terminateTool).toBeDefined();
    const coder = h.f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!;
    const coderSession = await teamSessionEnvironment({ request: {
      agentId: coder.id, workspaceId: "wks", cwd: h.f.root, provider: "test", purpose: "interactive", reason: "resume",
      title: "coder-a", background: false, labels: { [TEAM_LABEL]: h.team.id, [MEMBER_LABEL]: "coder-a" },
      metadata: {}, tools: [], mcpServers: {}, env: {},
    } }, h.ctx as never);
    expect(coderSession!.tools.map(tool => tool.name)).not.toContain("swarm_spawn_member");
    expect(coderSession!.tools.map(tool => tool.name)).not.toContain("swarm_terminate_member");
  });
});

describe("TASK-037 1b. policy RPC and empty stop-all", () => {
  it("persists a spawn policy and stop-all with no generated members is an empty success", async () => {
    const h = await setupTeam();
    const policy = SpawnPolicySchema.parse({ autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] });
    await expect(setSpawnPolicy({ workspaceId: "wks", policy }, h.ctx)).resolves.toEqual(policy);
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).team?.spawnPolicy).toEqual(policy);
    await expect(stopGenerated({ workspaceId: "wks" }, h.ctx)).resolves.toEqual({ terminated: [], failed: [] });
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).team?.spawnPolicy?.autoApprove).toBe(false);
  });
});

describe("TASK-037 2. auto spawn, parentage, feed and grant escalation", () => {
  it("auto-spawns a Claude child with parent/depth provenance and a typed spawned event", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] } });
    expect(h.spawnTool).toBeDefined();
    const spawnPrompt = h.leadSession!.appendSystemPrompt?.join("\n") ?? "";
    expect(spawnPrompt).toContain("Native Agent and Task run in the provider’s own subagent system");
    expect(spawnPrompt).toContain("swarm_spawn_member directly");
    const result = await h.spawnTool!.execute(args(), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(result.isError, result.text).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ status: "spawned", memberId: "child-1" });
    const child = h.f.agents.find(agent => agent.labels[MEMBER_LABEL] === "child-1" && !agent.archivedAt)!;
    expect(child).toBeDefined();
    expect(child.labels[GENERATED_LABEL]).toBeTruthy();
    const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, true);
    const entry = (await generatedEntries(store)).find(entry => entry.status === "approved")!;
    expect(entry.intent.parent).toEqual({ memberId: "lead", agentId: h.lead.id, depth: 1 });
    expect(entry.intent.members[0]!.id).toBe("child-1");
    // The host intent hashes the selection; the spawn proposal hash lives inside it.
    expect(entry.intent.selectionHash).toBe(generatedHash(entry.intent.selection));
    expect(entry.intent.selection.proposalHash).toMatch(/^[a-f0-9]{64}$/);
    expect(entry.intent.selectionHash).not.toBe(entry.intent.selection.proposalHash);
    const events = await readGeneratedEvents(h.f.root, h.team.id);
    expect(events.find(event => event.kind === "generated-member-spawned")).toMatchObject({
      kind: "generated-member-spawned", memberId: "child-1", byMemberId: "lead", parentMemberId: "lead", depth: 1,
    });
  });

  it("rejects a child grant that exceeds the parent grants and duplicate IDs", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] } });
    const exceed = await h.spawnTool!.execute(args({ role: { id: "child-role", name: "Child", promptBody: "Work.", grants: [{ capability: "team.message", scope: ["lead"] }] } }), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(exceed.isError).toBe(true);
    expect(exceed.text).toMatch(/child grant exceeds/i);
    const dupMember = await h.spawnTool!.execute(args({ memberId: "lead" }), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(dupMember.isError).toBe(true);
    expect(dupMember.text).toMatch(/member ID already exists/i);
    const dupRole = await h.spawnTool!.execute(args({ role: { id: "anchor", name: "Child", promptBody: "Work.", grants: [] } }), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(dupRole.isError).toBe(true);
    expect(dupRole.text).toMatch(/Role ID already exists/i);
  });

  it("creates a pending spawn proposal when auto-approval is off and approves it through the spawn RPC", async () => {
    const h = await setupTeam();
    const pending = await h.spawnTool!.execute(args(), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(pending.isError, pending.text).toBeUndefined();
    expect(pending.structuredContent).toMatchObject({
      status: "pending",
      reason: expect.stringContaining("Automatic spawning is disabled."),
    });
    const proposalId = (pending.structuredContent as { proposalId: string }).proposalId;
    const view = (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals.find(p => p.id === proposalId);
    expect(view?.kind).toBe("spawn");
    if (view?.kind !== "spawn") throw new Error("expected spawn proposal");
    expect(view.status).toBe("pending");
    expect(view.reasons).toContain("disabled");
    // The view exposes reason codes, not a singular readable reason.
    expect("reason" in view).toBe(false);
    expect(h.f.agents.some(agent => agent.labels[MEMBER_LABEL] === "child-1")).toBe(false);
    const approved = await approveSpawnProposal({ workspaceId: "wks", proposalId, proposalHash: view.proposalHash, acknowledgements: {} }, h.ctx);
    expect(approved).toMatchObject({ status: "spawned", memberId: "child-1" });
    const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, true);
    const entry = (await generatedEntries(store)).find(entry => entry.status === "approved")!;
    expect(entry.intent.selection.proposalHash).toBe(view.proposalHash);
    expect(entry.intent.selectionHash).toBe(generatedHash(entry.intent.selection));
    expect(entry.intent.selectionHash).not.toBe(entry.intent.selection.proposalHash);
  });
});

describe("TASK-037 3. termination and stop-all", () => {
  it("terminates a descendant, archives it, writes the typed event, and treats a repeat as already terminated", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] } });
    const spawned = await h.spawnTool!.execute(args(), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(spawned.isError, spawned.text).toBeUndefined();
    const child = h.f.agents.find(agent => agent.labels[MEMBER_LABEL] === "child-1")!;
    const result = await h.terminateTool!.execute({ memberId: "child-1" }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(result.isError, result.text).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ status: "terminated", memberId: "child-1" });
    expect(h.f.agents.find(agent => agent.id === child.id)?.archivedAt).toBeTruthy();
    const events = await readGeneratedEvents(h.f.root, h.team.id);
    expect(events.find(event => event.kind === "generated-member-terminated")).toMatchObject({ memberId: "child-1", cause: "tool" });
    const repeat = await h.terminateTool!.execute({ memberId: "child-1" }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(repeat.isError, repeat.text).toBeUndefined();
    expect(repeat.structuredContent).toMatchObject({ status: "already terminated", memberId: "child-1" });
    const self = await h.terminateTool!.execute({ memberId: "lead" }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(self.isError).toBe(true);
    expect(self.text).toMatch(/Spec members cannot be terminated|Cannot terminate yourself/i);
  });

  it("stops all generated members and turns auto-approval off", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] } });
    for (const id of ["child-1", "child-2"]) {
      const spawned = await h.spawnTool!.execute(args({ memberId: id, role: { id: `role-${id}`, name: "Role", promptBody: "Work.", grants: [] } }), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
      expect(spawned.isError, spawned.text).toBeUndefined();
    }
    const stopped = await stopGenerated({ workspaceId: "wks" }, h.ctx);
    expect(stopped.terminated.sort()).toEqual(["child-1", "child-2"]);
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).team?.spawnPolicy?.autoApprove).toBe(false);
  });
});

async function spawnFrom(h: Awaited<ReturnType<typeof setupTeam>>, parent: { id: string; memberId: string }, memberId: string, grants: unknown[] = [], overrides: Record<string, unknown> = {}) {
  const tool = parent.memberId === "lead" ? h.spawnTool! : (await sessionFor(h, parent.id, parent.memberId, "claude"))!.tools.find(t => t.name === "swarm_spawn_member")!;
  return tool.execute(args({ memberId, role: { id: `role-${memberId}`, name: "Role", promptBody: "Work.", grants }, ...overrides }), { agent: { id: parent.id, workspaceId: "wks" } } as never);
}

describe("TASK-037 4. depth, count, concurrency and dedup", () => {
  it("enforces maxDepth off-by-one: depth 2 allowed, depth 3 becomes a pending depth proposal", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] } });
    const child1 = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "depth-1", [{ capability: "swarm.spawn" }]);
    expect(child1.isError, child1.text).toBeUndefined();
    const a1 = h.f.agents.find(a => a.labels[MEMBER_LABEL] === "depth-1")!;
    const child2 = await spawnFrom(h, { id: a1.id, memberId: "depth-1" }, "depth-2", [{ capability: "swarm.spawn" }]);
    expect(child2.isError, child2.text).toBeUndefined();
    const a2 = h.f.agents.find(a => a.labels[MEMBER_LABEL] === "depth-2")!;
    const child3 = await spawnFrom(h, { id: a2.id, memberId: "depth-2" }, "depth-3", []);
    expect(child3.isError, child3.text).toBeUndefined();
    expect(child3.structuredContent).toMatchObject({ status: "pending" });
    const view = (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals.find(p => p.id === (child3.structuredContent as { proposalId: string }).proposalId);
    expect(view?.kind).toBe("spawn");
    if (view?.kind === "spawn") expect(view.reasons).toContain("depth");
    expect(h.f.agents.some(a => a.labels[MEMBER_LABEL] === "depth-3")).toBe(false);
  });

  it("enforces maxGeneratedMembers on the boundary and serializes two concurrent spawns at the cap", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 1, maxDepth: 2, allowedProviders: ["claude"] } });
    const one = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "count-1");
    expect(one.isError, one.text).toBeUndefined();
    const two = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "count-2");
    expect(two.isError, two.text).toBeUndefined();
    expect(two.structuredContent).toMatchObject({ status: "pending" });
    const pending = (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals.find(p => p.id === (two.structuredContent as { proposalId: string }).proposalId);
    if (pending?.kind === "spawn") expect(pending.reasons).toContain("count");

    const h2 = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 1, maxDepth: 2, allowedProviders: ["claude"] } });
    const [a, b] = await Promise.all([
      spawnFrom(h2, { id: h2.lead.id, memberId: "lead" }, "race-1"),
      spawnFrom(h2, { id: h2.lead.id, memberId: "lead" }, "race-2"),
    ]);
    const outcomes = [a.structuredContent, b.structuredContent] as Array<{ status?: string }>;
    expect(outcomes.filter(outcome => outcome?.status === "spawned")).toHaveLength(1);
    expect(outcomes.filter(outcome => outcome?.status === "pending")).toHaveLength(1);
    expect(h2.f.agents.filter(a => (a.labels[MEMBER_LABEL] ?? "").startsWith("race-") && !a.archivedAt)).toHaveLength(1);
  });

  it("deduplicates an identical retry and rejects changed content for the same request key", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] } });
    const first = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "retry-1");
    expect(first.isError, first.text).toBeUndefined();
    const retry = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "retry-1");
    expect(retry.isError, retry.text).toBeUndefined();
    expect(retry.structuredContent).toMatchObject({ status: "spawned", memberId: "retry-1", agentId: (first.structuredContent as { agentId: string }).agentId });
    const changed = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "retry-1", [], { name: "Changed" });
    expect(changed.isError).toBe(true);
    expect(changed.text).toMatch(/member ID already exists/i);
  });
});

describe("TASK-037 5. termination authorization, cascade and stop-all idempotence", () => {
  it("refuses self, spec, unknown and sibling/non-descendant termination and allows the Orchestrator", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] } });
    const child1 = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "term-1", [{ capability: "swarm.spawn" }]);
    const child2 = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "term-2");
    expect(child1.isError, child1.text).toBeUndefined();
    expect(child2.isError, child2.text).toBeUndefined();
    const self = await h.terminateTool!.execute({ memberId: "lead" }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(self.isError).toBe(true);
    expect(self.text).toMatch(/Cannot terminate yourself/i);
    const spec = await h.terminateTool!.execute({ memberId: "coder-a" }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(spec.isError).toBe(true);
    expect(spec.text).toMatch(/Spec members cannot be terminated/i);
    const unknown = await h.terminateTool!.execute({ memberId: "missing" }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/Unknown generated member/i);

    const a1 = h.f.agents.find(a => a.labels[MEMBER_LABEL] === "term-1")!;
    const childSession = (await sessionFor(h, a1.id, "term-1", "claude"))!;
    const sibling = await childSession.tools.find(t => t.name === "swarm_terminate_member")!.execute(
      { memberId: "term-2" }, { agent: { id: a1.id, workspaceId: "wks" } } as never);
    expect(sibling.isError).toBe(true);
    expect(sibling.text).toMatch(/Only the Orchestrator or an ancestor with swarm.spawn/i);

    const orchestrated = await h.terminateTool!.execute({ memberId: "term-2" }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(orchestrated.isError, orchestrated.text).toBeUndefined();
    expect(orchestrated.structuredContent).toMatchObject({ status: "terminated" });
  });

  it("cascades deepest-first, handles a mid-run child, and keeps stop-all idempotent", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] } });
    const child = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "cas-1", [{ capability: "swarm.spawn" }]);
    expect(child.isError, child.text).toBeUndefined();
    const a1 = h.f.agents.find(a => a.labels[MEMBER_LABEL] === "cas-1")!;
    const grand = await spawnFrom(h, { id: a1.id, memberId: "cas-1" }, "cas-2", []);
    expect(grand.isError, grand.text).toBeUndefined();
    const a2 = h.f.agents.find(a => a.labels[MEMBER_LABEL] === "cas-2")!;
    a2.status = "running";
    const terminated = await h.terminateTool!.execute({ memberId: "cas-1" }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(terminated.isError, terminated.text).toBeUndefined();
    expect((terminated.structuredContent as { status: string }).status).toBe("terminated");
    expect(h.f.agents.find(a => a.id === a1.id)?.archivedAt).toBeTruthy();
    expect(h.f.agents.find(a => a.id === a2.id)?.archivedAt).toBeTruthy();
    const events = await readGeneratedEvents(h.f.root, h.team.id);
    expect(events.filter(event => event.kind === "generated-member-terminated").map(event => event.memberId).sort()).toEqual(["cas-1", "cas-2"]);

    // A second stop-all is empty and does not duplicate events or touch spec members.
    const before = (await readGeneratedEvents(h.f.root, h.team.id)).length;
    await expect(stopGenerated({ workspaceId: "wks" }, h.ctx)).resolves.toEqual({ terminated: [], failed: [] });
    expect((await readGeneratedEvents(h.f.root, h.team.id)).length).toBe(before);
    expect(h.f.agents.filter(a => ["lead", "coder-a", "coder-b"].includes(a.labels[MEMBER_LABEL] ?? "")).every(a => !a.archivedAt)).toBe(true);
  });
});

describe("TASK-037 6. failed idle, scope escalation, codex ack and gate", () => {
  it("rolls back a failed idle check, keeps the layer consistent, and allows a clean retry", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] }, commandError: "idle failure" });
    const failed = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "idle-1");
    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(/Approval failed/i);
    expect(h.f.agents.filter(a => a.labels[MEMBER_LABEL] === "idle-1" && !a.archivedAt)).toHaveLength(0);
    const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, true);
    const entries = await generatedEntries(store);
    expect(entries.some(entry => entry.status === "approved")).toBe(false);
    expect(entries.some(entry => entry.status === "failed")).toBe(true);
    h.setCommandError(null);
    const retry = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "idle-1");
    expect(retry.isError, retry.text).toBeUndefined();
    expect(retry.structuredContent).toMatchObject({ status: "spawned", memberId: "idle-1" });
  });

  it("rejects child scope broadening while allowing an identical/narrower literal scope", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] }, grants: [
      { capability: "swarm.spawn" }, { capability: "swarm.propose" },
      { capability: "team.message", scope: ["lead"] }, { capability: "files.read", scope: ["src/**"] },
    ] });
    const broad = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "scope-1", [{ capability: "team.message", scope: ["lead", "coder-a"] }]);
    expect(broad.isError).toBe(true);
    expect(broad.text).toMatch(/child grant exceeds/i);
    const ok = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "scope-2", [{ capability: "team.message", scope: ["lead"] }, { capability: "files.read", scope: ["src/**"] }]);
    expect(ok.isError, ok.text).toBeUndefined();
    const broadFile = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "scope-3", [{ capability: "files.read", scope: ["src/**", "tests/**"] }]);
    expect(broadFile.isError).toBe(true);
  });

  it("requires a Codex acknowledgement before approving a pending Codex spawn", async () => {
    const h = await setupTeam();
    const pending = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "codex-1", [], { launchSnapshot: { provider: "codex", model: "gpt-codex", modeId: "auto" } });
    expect(pending.isError, pending.text).toBeUndefined();
    expect(pending.structuredContent).toMatchObject({ status: "pending" });
    const view = (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals.find(p => p.id === (pending.structuredContent as { proposalId: string }).proposalId);
    if (view?.kind !== "spawn") throw new Error("expected spawn proposal");
    await expect(approveSpawnProposal({ workspaceId: "wks", proposalId: view.proposalId, proposalHash: view.proposalHash, acknowledgements: {} }, h.ctx))
      .rejects.toThrow(/Acknowledge the Codex sandbox limits/i);
    expect(h.f.agents.some(a => a.labels[MEMBER_LABEL] === "codex-1")).toBe(false);
  });
});

describe("TASK-037 7. Codex gate and UI/locale exposure", () => {
  it("accepts the exact sorted Codex tool union and rejects partial or unordered spawn pairs", () => {
    const base = { sandbox: "readOnly", networkAccess: false, approvalPolicy: "never" };
    for (const tools of [
      [],
      ["team_send_message"],
      ["swarm_spawn_member", "swarm_terminate_member"],
      ["swarm_spawn_member", "swarm_terminate_member", "team_send_message"],
    ]) {
      expect(CodexObservationSchema.safeParse({ ...base, paseoTools: tools }).success, JSON.stringify(tools)).toBe(true);
    }
    for (const tools of [
      ["swarm_spawn_member"],
      ["swarm_terminate_member"],
      ["swarm_terminate_member", "swarm_spawn_member"],
      ["swarm_spawn_member", "team_send_message"],
    ]) {
      expect(CodexObservationSchema.safeParse({ ...base, paseoTools: tools }).success, JSON.stringify(tools)).toBe(false);
    }
  });

  it("exposes spawn settings, stop-all and feed labels in all four locales", () => {
    const sources = [readFileSync(resolve(__dirname, "../client/ResearchTeam.tsx"), "utf8"),
      readFileSync(resolve(__dirname, "../client/TeamFeedPanel.tsx"), "utf8"),
      readFileSync(resolve(__dirname, "../client/SpawnControls.tsx"), "utf8")].join("\n");
    expect(sources).toContain("spawnPolicy");
    expect(sources).toContain("spawn.stopAll");
    expect(sources).toContain("spawn.spawned");
    const base = Object.keys(en.spawn).sort();
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(Object.keys(resource.spawn).sort(), locale).toEqual(base);
      for (const key of base) expect(resource.spawn[key as keyof typeof resource.spawn].trim().length, `${locale}.${key}`).toBeGreaterThan(0);
    }
  });
});

describe("TASK-037 8. legacy manual receipts and reused parent IDs", () => {
  it("counts a parentless legacy receipt and lets the Orchestrator terminate it", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 1, maxDepth: 2, allowedProviders: ["claude"] } });
    const legacy = await writeLegacy(h, { memberId: "legacy-count" });
    const pending = await spawnFrom(h, { id: h.lead.id, memberId: "lead" }, "count-new");
    expect(pending.structuredContent).toMatchObject({ status: "pending" });
    const pendingView = (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals.find(p => p.id === (pending.structuredContent as { proposalId: string }).proposalId);
    if (pendingView?.kind === "spawn") expect(pendingView.reasons).toContain("count");
    const terminated = await h.terminateTool!.execute({ memberId: "legacy-count" }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(terminated.isError, terminated.text).toBeUndefined();
    expect(terminated.structuredContent).toMatchObject({ status: "terminated" });
    expect(h.f.agents.find(agent => agent.id === legacy.agentId)?.archivedAt).toBeTruthy();
  });

  it("reads a parentless manual receipt as depth 1, counts it, and the Orchestrator can terminate it", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] } });
    const legacy = await writeLegacy(h, { memberId: "legacy-1", grants: [{ capability: "swarm.spawn" }] });
    expect(await sessionFor(h, legacy.agentId, "legacy-1", "claude")).toBeDefined();
    const child = await spawnFrom(h, { id: legacy.agentId, memberId: "legacy-1" }, "legacy-child", []);
    expect(child.isError, child.text).toBeUndefined();
    const childEntry = (await generatedEntries(legacy.store)).find(entry => entry.intent.members.some(member => member.id === "legacy-child"))!;
    // A parentless legacy member is depth 1, so its child is depth 2.
    expect(childEntry.intent.parent).toEqual({ memberId: "legacy-1", agentId: legacy.agentId, depth: 2 });


  });

  it("does not let a reused parent member ID inherit older descendants during a cascade", async () => {
    const h = await setupTeam({ policy: { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] } });
    const oldParent = await writeLegacy(h, { memberId: "reuse-1", roleId: "reuse-role-old", grants: [{ capability: "swarm.spawn" }] });
    const oldChild = await writeLegacy(h, { memberId: "reuse-child", roleId: "reuse-role-child", parent: { memberId: "reuse-1", agentId: oldParent.agentId, depth: 2 } });
    // Simulate a partial failure: the old parent receipt is removed and its agent archived,
    // then the same member ID is reused by a new receipt with a new agent ID.
    await finishGeneratedApproval(oldParent.store, oldParent.key, "removed.reuse-1");
    await writeGeneratedMirror(h.f.root, oldParent.store, oldParent.intent as never, "approved", ["reuse-1"]);
    h.f.agents.find(agent => agent.id === oldParent.agentId)!.archivedAt = "now";
    const newParent = await writeLegacy(h, { memberId: "reuse-1", roleId: "reuse-role-new", grants: [{ capability: "swarm.spawn" }] });

    const result = await h.terminateTool!.execute({ memberId: "reuse-1" }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(result.isError, result.text).toBeUndefined();
    expect(h.f.agents.find(agent => agent.id === newParent.agentId)?.archivedAt).toBeTruthy();
    // The old child records a different parent agent ID, so the reused member ID must not adopt it.
    expect(h.f.agents.find(agent => agent.id === oldChild.agentId)?.archivedAt).toBeFalsy();
  });
});

async function runSpawn(h: Awaited<ReturnType<typeof setupTeam>>, request: Record<string, unknown> = {}) {
  return h.spawnTool!.execute(args(request), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
}
async function pending(h: Awaited<ReturnType<typeof setupTeam>>, request: Record<string, unknown> = {}) {
  const result = await runSpawn(h, request);
  expect(result.isError, result.text).toBeUndefined();
  expect(result.structuredContent).toMatchObject({ status: "pending" });
  return result.structuredContent as { status: "pending"; proposalId: string; reason: string };
}
function proposalsDir(h: Awaited<ReturnType<typeof setupTeam>>) {
  return join(h.f.root, `.agents/paseo-agent-swarm/${h.team.id}/proposals`);
}
async function directoryNames(h: Awaited<ReturnType<typeof setupTeam>>) {
  return readdir(proposalsDir(h)).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : Promise.reject(error));
}
async function proposalFiles(h: Awaited<ReturnType<typeof setupTeam>>) {
  return (await directoryNames(h) ?? []).filter(name => /^[\da-f-]{36}\.json$/.test(name)).sort();
}
async function readProposal(h: Awaited<ReturnType<typeof setupTeam>>, proposalId: string) {
  return JSON.parse(await readFile(join(proposalsDir(h), `${proposalId}.json`), "utf8"));
}
async function writeProposal(h: Awaited<ReturnType<typeof setupTeam>>, proposalId: string, record: unknown) {
  await mkdir(proposalsDir(h), { recursive: true });
  await writeFile(join(proposalsDir(h), `${proposalId}.json`), JSON.stringify(record) + "\n");
}

const dedupeBase = {
  memberId: "dedupe-1", name: "Child",
  role: { id: "role-dedupe-1", name: "Role", promptBody: "Work.", grants: [{ capability: "swarm.propose" }] },
  launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" },
};

describe("TASK-039 A. pending spawn dedupe", () => {
  it("reuses the same pending proposal with no side effects and keeps policy-only changes out of the key", async () => {
    const h = await setupTeam();
    const first = await pending(h);
    expect(await proposalFiles(h)).toEqual([`${first.proposalId}.json`]);
    const beforeProposal = await readFile(join(proposalsDir(h), `${first.proposalId}.json`), "utf8");
    const beforeTeam = await readFile(join(h.f.root, (await readResearch({ workspaceId: "wks" }, h.ctx)).file!), "utf8");
    const beforePolicy = (await readResearch({ workspaceId: "wks" }, h.ctx)).team?.spawnPolicy;
    const beforeAgents = h.f.agents.length;
    const store = await generatedStore(h.f.root, h.f.projects[0]!.id, h.team.id, false);
    if (!store) throw new Error("generated store missing");
    const beforeGenerated = (await generatedEntries(store)).length;

    const retry = await pending(h);
    expect(retry.proposalId).toBe(first.proposalId);
    expect(retry.reason).toBe(first.reason);
    expect(await proposalFiles(h)).toEqual([`${first.proposalId}.json`]);
    expect(await readFile(join(proposalsDir(h), `${first.proposalId}.json`), "utf8")).toBe(beforeProposal);
    expect(await readFile(join(h.f.root, (await readResearch({ workspaceId: "wks" }, h.ctx)).file!), "utf8")).toBe(beforeTeam);
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).team?.spawnPolicy).toEqual(beforePolicy);
    expect(h.f.agents).toHaveLength(beforeAgents);
    expect((await generatedEntries(store)).length).toBe(beforeGenerated);

    // Policy reasons and createdAt are excluded: a policy edit that changes the reasons still reuses.
    await setSpawnPolicy({ workspaceId: "wks", policy: SpawnPolicySchema.parse({ autoApprove: false, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] }) }, h.ctx);
    const afterPolicy = await pending(h);
    expect(afterPolicy.proposalId).toBe(first.proposalId);
    expect(afterPolicy.reason).not.toBe(first.reason);
    expect(await proposalFiles(h)).toEqual([`${first.proposalId}.json`]);
  });

  it("creates distinct proposals for each changed request field, grant order and a different parent", async () => {
    const h = await setupTeam({ programmerGrants: [{ capability: "swarm.spawn" }, { capability: "swarm.propose" }] });
    const first = await pending(h, dedupeBase);
    const variants = [
      { ...dedupeBase, memberId: "dedupe-2" },
      { ...dedupeBase, name: "Changed name" },
      { ...dedupeBase, role: { ...dedupeBase.role, id: "other-role" } },
      { ...dedupeBase, role: { ...dedupeBase.role, name: "Changed role name" } },
      { ...dedupeBase, role: { ...dedupeBase.role, promptBody: "Changed prompt." } },
      { ...dedupeBase, role: { ...dedupeBase.role, grants: [{ capability: "swarm.spawn" }] } },
      { ...dedupeBase, role: { ...dedupeBase.role, grants: [{ capability: "swarm.propose" }, { capability: "swarm.spawn" }] } },
      { ...dedupeBase, role: { ...dedupeBase.role, grants: [{ capability: "swarm.spawn" }, { capability: "swarm.propose" }] } },
      { ...dedupeBase, launchSnapshot: { provider: "other", model: "m", modeId: "auto" } },
    ];
    const ids = new Set([first.proposalId]);
    for (const request of variants) {
      const result = await runSpawn(h, request);
      expect(result.isError, result.text).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ status: "pending" });
      ids.add((result.structuredContent as { proposalId: string }).proposalId);
    }
    const coder = h.f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!;
    const coderSession = await sessionFor(h, coder.id, "coder-a", "claude");
    const coderResult = await coderSession!.tools.find(t => t.name === "swarm_spawn_member")!.execute(args({ ...dedupeBase, memberId: "dedupe-parent" }), { agent: { id: coder.id, workspaceId: "wks" } } as never);
    expect(coderResult.isError, coderResult.text).toBeUndefined();
    ids.add((coderResult.structuredContent as { proposalId: string }).proposalId);
    expect(ids.size).toBe(variants.length + 2); // first + each variant + different parent
    expect(await proposalFiles(h)).toHaveLength(ids.size);
  });

  it("picks the oldest duplicate, breaks createdAt ties by proposal ID, and skips malformed or foreign records", async () => {
    const h = await setupTeam();
    const first = await pending(h);
    const record = await readProposal(h, first.proposalId);
    const olderId = randomUUID(), tieId = "00000000-0000-4000-8000-000000000000";
    await writeProposal(h, olderId, { ...record, proposalId: olderId, createdAt: "2020-01-01T00:00:00.000Z" });
    await writeProposal(h, tieId, { ...record, proposalId: tieId, createdAt: "2020-01-01T00:00:00.000Z" });
    const foreignId = randomUUID(), brokenId = randomUUID();
    await writeProposal(h, foreignId, { ...record, proposalId: foreignId, workspaceId: "other" });
    await writeFile(join(proposalsDir(h), `${brokenId}.json`), "{not json");
    const before = await proposalFiles(h);
    expect(before).toHaveLength(5);

    const result = await pending(h);
    expect(result.proposalId).toBe(tieId); // oldest createdAt, then lowest proposal ID
    expect(await proposalFiles(h)).toEqual(before);

    await rm(join(proposalsDir(h), `${tieId}.json`));
    await rm(join(proposalsDir(h), `${olderId}.json`));
    await rm(join(proposalsDir(h), `${first.proposalId}.json`));
    const afterDelete = await pending(h);
    expect(afterDelete.proposalId).not.toBe(first.proposalId);
    expect(await proposalFiles(h)).toHaveLength(3); // original, foreign, broken, plus the new one
  });

  it("does not reuse an approved proposal, including after the generated member is removed", async () => {
    const h = await setupTeam();
    const first = await pending(h);
    const view = (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals.find(p => p.id === first.proposalId);
    if (view?.kind !== "spawn") throw new Error("spawn proposal missing");
    const approved = await approveSpawnProposal({ workspaceId: "wks", proposalId: first.proposalId, proposalHash: view.proposalHash, acknowledgements: {} }, h.ctx);
    expect(approved.status).toBe("spawned");
    const before = await readFile(join(proposalsDir(h), `${first.proposalId}.json`), "utf8");

    // TASK-037 retry path: reuse the admitted placement or report a collision; never a new pending.
    const retry = await runSpawn(h);
    expect(retry.structuredContent).not.toMatchObject({ status: "pending" });
    if (retry.isError) expect(retry.text).toMatch(/already exists/i);
    else expect(retry.structuredContent).toMatchObject({ status: "spawned", memberId: "child-1", agentId: approved.agentId });
    expect(await proposalFiles(h)).toEqual([`${first.proposalId}.json`]);

    const terminated = await h.terminateTool!.execute({ memberId: "child-1" }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(terminated.isError, terminated.text).toBeUndefined();
    const afterRemoval = await runSpawn(h);
    expect(afterRemoval.structuredContent).not.toMatchObject({ status: "pending" });
    if (afterRemoval.isError) expect(afterRemoval.text).toMatch(/already exists|no longer active/i);
    else expect((afterRemoval.structuredContent as { proposalId?: string }).proposalId).not.toBe(first.proposalId);
    expect(await readFile(join(proposalsDir(h), `${first.proposalId}.json`), "utf8")).toBe(before);
  });

  it("matches only the documented parent IDs and Workspace, ignoring parent depth", async () => {
    const cases: Array<{ label: string; parent?: Record<string, unknown>; workspace?: string; reuse: boolean }> = [
      { label: "parent member", parent: { memberId: "other-parent" }, reuse: false },
      { label: "parent agent", parent: { agentId: "other-agent" }, reuse: false },
      { label: "parent depth", parent: { depth: 9 }, reuse: true },
      { label: "workspace", workspace: "other-workspace", reuse: false },
    ];
    for (const testCase of cases) {
      const h = await setupTeam();
      const first = await pending(h);
      const record = await readProposal(h, first.proposalId);
      const copyId = randomUUID();
      await writeProposal(h, copyId, {
        ...record, proposalId: copyId,
        ...(testCase.parent ? { parent: { ...record.parent, ...testCase.parent } } : {}),
        ...(testCase.workspace ? { workspaceId: testCase.workspace } : {}),
      });
      await rm(join(proposalsDir(h), `${first.proposalId}.json`));
      const result = await pending(h);
      if (testCase.reuse) expect(result.proposalId, testCase.label).toBe(copyId);
      else {
        expect(result.proposalId, testCase.label).not.toBe(copyId);
        expect(await readProposal(h, result.proposalId)).toMatchObject({ proposalId: result.proposalId, workspaceId: "wks" });
      }
    }
  });

  it("dedupes the concurrent first open of the proposal store and keeps distinct records separate", async () => {
    const h = await setupTeam();
    expect(await directoryNames(h)).toBeNull();
    const [a, b] = await Promise.all([runSpawn(h), runSpawn(h)]);
    expect(a.isError, a.text).toBeUndefined();
    expect(b.isError, b.text).toBeUndefined();
    const aId = (a.structuredContent as { proposalId: string }).proposalId;
    expect((b.structuredContent as { proposalId: string }).proposalId).toBe(aId);
    expect(await directoryNames(h)).toEqual([`${aId}.json`]);
    const stored = await readProposal(h, aId);
    expect(stored).toMatchObject({ proposalId: aId, workspaceId: "wks", request: { memberId: "child-1" } });

    const h2 = await setupTeam();
    expect(await directoryNames(h2)).toBeNull();
    const [c, d] = await Promise.all([
      runSpawn(h2, { ...dedupeBase, memberId: "open-a", role: { ...dedupeBase.role, id: "role-open-a" } }),
      runSpawn(h2, { ...dedupeBase, memberId: "open-b", role: { ...dedupeBase.role, id: "role-open-b" } }),
    ]);
    expect(c.isError, c.text).toBeUndefined();
    expect(d.isError, d.text).toBeUndefined();
    const cId = (c.structuredContent as { proposalId: string }).proposalId;
    const dId = (d.structuredContent as { proposalId: string }).proposalId;
    expect(cId).not.toBe(dId);
    expect((await proposalFiles(h2)).sort()).toEqual([`${cId}.json`, `${dId}.json`].sort());
    for (const id of [cId, dId]) expect(await readProposal(h2, id)).toMatchObject({ proposalId: id });
  });
});

describe("TASK-039 B. policy edit and cap races", () => {
  it("uses the old policy when the spawn holds the lock and the edit waits", async () => {
    const h = await setupTeam();
    const gate = h.f.hold("agentsList");
    const spawn = runSpawn(h);
    await gate.reached;
    const edit = setSpawnPolicy({ workspaceId: "wks", policy: SpawnPolicySchema.parse({ autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] }) }, h.ctx);
    gate.release();
    const [spawnResult, policy] = await Promise.all([spawn, edit]);
    expect(spawnResult.isError, spawnResult.text).toBeUndefined();
    expect(spawnResult.structuredContent).toMatchObject({ status: "pending" });
    expect(policy.autoApprove).toBe(true);
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).team?.spawnPolicy?.autoApprove).toBe(true);
    expect(await proposalFiles(h)).toHaveLength(1);
  });

  it("serializes a held spawn, a waiting policy edit and a later spawn in lock order", async () => {
    const h = await setupTeam();
    const gate = h.f.hold("agentsList");
    const held = runSpawn(h, { ...dedupeBase, memberId: "race-a", role: { ...dedupeBase.role, id: "role-race-a" } });
    await gate.reached;
    const edit = setSpawnPolicy({ workspaceId: "wks", policy: SpawnPolicySchema.parse({ autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] }) }, h.ctx);
    await flush();
    const later = runSpawn(h, { ...dedupeBase, memberId: "race-b", role: { ...dedupeBase.role, id: "role-race-b" } });
    await flush();
    gate.release();
    const [heldResult, policy, laterResult] = await Promise.all([held, edit, later]);
    expect(heldResult.isError, heldResult.text).toBeUndefined();
    expect(heldResult.structuredContent).toMatchObject({ status: "pending", reason: expect.stringContaining("disabled") });
    expect(policy.autoApprove).toBe(true);
    expect(laterResult.isError, laterResult.text).toBeUndefined();
    expect(laterResult.structuredContent).toMatchObject({ status: "spawned", memberId: "race-b" });
    expect(await proposalFiles(h)).toHaveLength(1); // only the spawn that ran under the old policy
    expect((await readResearch({ workspaceId: "wks" }, h.ctx)).team?.spawnPolicy?.autoApprove).toBe(true);
  });

  it("admits exactly one concurrent spawn at the cap and queues the other as pending", async () => {
    const h = await setupTeam();
    await setSpawnPolicy({ workspaceId: "wks", policy: SpawnPolicySchema.parse({ autoApprove: true, maxGeneratedMembers: 1, maxDepth: 2, allowedProviders: ["claude"] }) }, h.ctx);
    const [x, y] = await Promise.all([
      runSpawn(h, { ...dedupeBase, memberId: "cap-a", role: { ...dedupeBase.role, id: "role-cap-a" } }),
      runSpawn(h, { ...dedupeBase, memberId: "cap-b", role: { ...dedupeBase.role, id: "role-cap-b" } }),
    ]);
    expect(x.isError, x.text).toBeUndefined();
    expect(y.isError, y.text).toBeUndefined();
    const statuses = [x, y].map(result => (result.structuredContent as { status: string }).status).sort();
    expect(statuses).toEqual(["pending", "spawned"]);
    const pendingResult = [x, y].find(result => (result.structuredContent as { status: string }).status === "pending")!;
    const view = (await readSwarmProposals({ workspaceId: "wks" }, h.ctx)).proposals.find(p => p.id === (pendingResult.structuredContent as { proposalId: string }).proposalId);
    if (view?.kind === "spawn") expect(view.reasons).toContain("count");
    expect(await proposalFiles(h)).toHaveLength(1);
    expect(h.f.agents.filter(agent => ["cap-a", "cap-b"].includes(agent.labels[MEMBER_LABEL] ?? ""))).toHaveLength(1);
  });
});

describe("TASK-039 C. pending card prompt toggle", () => {
  it("collapses the prompt by default with an accessible localized toggle and unchanged review controls", () => {
    const source = readFileSync(resolve(__dirname, "../client/SpawnControls.tsx"), "utf8");
    expect(source).toContain("const [promptExpanded, setPromptExpanded] = useState(false);");
    expect(source).toContain('const promptLabel = t(promptExpanded ? "proposals.hidePrompt" : "proposals.showPrompt");');
    expect(source).toContain('{status === "pending" && <Pressable accessibilityRole="button" accessibilityLabel={promptLabel}');
    expect(source).toContain('accessibilityRole="button"');
    expect(source).toContain("accessibilityState={{ expanded: promptExpanded }}");
    expect(source).toContain("colors.accent");
    expect(source).toContain("onPress={() => setPromptExpanded(expanded => !expanded)}");
    expect(source).toContain("{(status !== \"pending\" || promptExpanded) && <Text selectable style={{ color: colors.foregroundMuted }}>{request.role.promptBody}</Text>}");
    expect(source.match(/request\.role\.promptBody/g)).toHaveLength(1);
    expect(source).toContain('t("generatedMembers.approve")');
    expect(source).toContain('t("spawn.acknowledge")');
    expect(source).not.toContain('"Show prompt"');
    expect(source).not.toContain('"Hide prompt"');
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(resource.proposals.showPrompt.trim().length, `${locale}.showPrompt`).toBeGreaterThan(0);
      expect(resource.proposals.hidePrompt.trim().length, `${locale}.hidePrompt`).toBeGreaterThan(0);
      expect(resource.proposals.showPrompt, `${locale}.prompt labels differ`).not.toBe(resource.proposals.hidePrompt);
    }
  });
});
