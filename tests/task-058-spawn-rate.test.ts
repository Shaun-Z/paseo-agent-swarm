import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generatedApprovalState } from "../server/generated-layer";
import { applyResearch, readResearch } from "../server/research-team";
import { readSwarmProposals } from "../server/swarm-proposals";
import { approveSpawnProposal, createSpawnMemberTool, removeGeneratedMember, stopGenerated } from "../server/swarm-spawn";
import { MEMBER_LABEL } from "../shared/research-team";
import { SpawnPolicySchema } from "../shared/spawn-policy";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
const cleanups: Array<() => Promise<void>> = [];
const originalHome = process.env.PASEO_HOME;
afterEach(async () => {
  if (originalHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = originalHome;
  await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup()));
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

async function freshHome() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "task058-home-")));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  process.env.PASEO_HOME = home;
}

const catalog = { entries: [
  { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }, { id: "ask" }], models: [{ id: "m", label: "M", isSelectable: true }] },
  { provider: "other", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "Other", isSelectable: true }] },
  { provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }] },
] };

const policy = (autoApprove: boolean, maxSpawns: number, windowMinutes = 60) => SpawnPolicySchema.parse({
  autoApprove, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"],
  rate: { windowMinutes, maxSpawns },
});

async function addTeam(f: ServerFixture, team: ReturnType<typeof teamFixture>, workspaceId: string) {
  if (!f.workspaces.some(workspace => workspace.id === workspaceId)) f.addWorkspace({ id: workspaceId, title: team.workspace });
  team.roles[0]!.grants = [{ capability: "swarm.spawn" }] as never;
  const applied = await applyResearch({ workspaceId, team, bindings: {} }, f.ctx);
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead" && agent.workspaceId === workspaceId)!;
  return { team, lead, applied };
}

async function setup(policyValue: unknown, options: { id?: string; workspace?: string; workspaceId?: string } = {}) {
  const f = await createServerFixture();
  fixtures.push(f);
  await freshHome();
  f.setProvidersSnapshot(catalog);
  const team = teamFixture();
  team.id = options.id ?? "rate-swarm";
  team.workspace = options.workspace ?? "research";
  (team as unknown as { spawnPolicy: unknown }).spawnPolicy = SpawnPolicySchema.parse(policyValue);
  const workspaceId = options.workspaceId ?? "wks";
  const { lead, applied } = await addTeam(f, team, workspaceId);
  let now = Date.now();
  const tool = createSpawnMemberTool({
    projectRoot: f.root, workspaceId, teamId: team.id, senderMemberId: "lead", senderAgentId: lead.id, paseo: f.ctx.paseo,
  } as never, () => now);
  const args = (id: string) => ({
    memberId: id, name: id,
    role: { id: `role-${id}`, name: `Role ${id}`, promptBody: "Work.", grants: [] },
    launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" },
  });
  const run = (id: string) => tool.execute(args(id), { agent: { id: lead.id, workspaceId } } as never);
  return { f, team, lead, tool, workspaceId, applied, run, setNow(value: number) { now = value; }, getNow() { return now; } };
}

const status = async (f: ServerFixture, workspaceId = "wks") => (await readResearch({ workspaceId }, f.ctx)).spawnRateStatus;

describe("TASK-058 spawn rate tool path", () => {
  it("records automatic approvals with the injected clock and reports usage", async () => {
    const h = await setup(policy(true, 2));
    const result = await h.run("gen-a");
    expect(result.isError, result.text).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ status: "spawned", memberId: "gen-a" });
    expect(await status(h.f)).toMatchObject({ windowMinutes: 60, maxSpawns: 2, used: 1, nextAvailableAt: null });
    const { history } = await generatedApprovalState(h.f.root, h.f.projects[0]!.id, h.team, h.workspaceId);
    expect(history.find(entry => entry.intent.members.some(member => member.id === "gen-a"))?.intent.automaticSpawn).toBe(true);
    await applyResearch({ workspaceId: h.workspaceId, team: h.team, bindings: {} }, h.f.ctx);
    expect(await status(h.f)).toMatchObject({ used: 1 });
  });

  it("turns an over-limit request into one deduped pending proposal with nextAvailableAt", async () => {
    const h = await setup(policy(true, 2));
    await h.run("gen-a");
    await h.run("gen-b");
    const pending = await h.run("gen-c");
    expect(pending.structuredContent).toMatchObject({ status: "pending", reason: expect.stringContaining("rate limit") });
    const first = pending.structuredContent as { proposalId: string; nextAvailableAt: string };
    expect(Date.parse(first.nextAvailableAt)).toBe(h.getNow() + 60 * 60_000);
    const view = (await readSwarmProposals({ workspaceId: h.workspaceId }, h.f.ctx)).proposals.find(proposal => proposal.id === first.proposalId);
    expect(view?.kind).toBe("spawn");
    if (view?.kind === "spawn") expect(view.reasons).toContain("rate");
    expect((await h.run("gen-c")).structuredContent).toEqual(pending.structuredContent);
    expect((await readSwarmProposals({ workspaceId: h.workspaceId }, h.f.ctx)).proposals.filter(proposal => proposal.kind === "spawn")).toHaveLength(1);
    expect((await readResearch({ workspaceId: h.workspaceId }, h.f.ctx)).generatedMembers).toHaveLength(2);
    expect(await status(h.f)).toMatchObject({ used: 2, nextAvailableAt: new Date(h.getNow() + 60 * 60_000).toISOString() });
  });

  it("sends every request to pending with null nextAvailableAt when maxSpawns is zero", async () => {
    const h = await setup(policy(true, 0));
    const pending = await h.run("gen-a");
    expect(pending.structuredContent).toMatchObject({ status: "pending", nextAvailableAt: null });
    expect((await h.run("gen-a")).structuredContent).toEqual(pending.structuredContent);
    expect(await status(h.f)).toMatchObject({ used: 0, maxSpawns: 0, nextAvailableAt: null });
  });

  it("does not count a manually approved pending proposal", async () => {
    const h = await setup(policy(false, 2));
    const pending = await h.run("gen-a");
    const proposalId = (pending.structuredContent as { proposalId: string }).proposalId;
    const view = (await readSwarmProposals({ workspaceId: h.workspaceId }, h.f.ctx)).proposals.find(proposal => proposal.id === proposalId);
    if (view?.kind !== "spawn") throw new Error("expected a spawn proposal");
    await approveSpawnProposal({ workspaceId: h.workspaceId, proposalId, proposalHash: view.proposalHash, acknowledgements: {} }, h.f.ctx);
    expect(await status(h.f)).toMatchObject({ used: 0 });
    const { history } = await generatedApprovalState(h.f.root, h.f.projects[0]!.id, h.team, h.workspaceId);
    expect(history.find(entry => entry.intent.proposalId === proposalId)?.intent.automaticSpawn).toBeUndefined();
  });

  it("lets only one concurrent request win the last slot", async () => {
    const h = await setup(policy(true, 1));
    const results = await Promise.all([h.run("gen-a"), h.run("gen-b")]);
    const states = results.map(result => (result.structuredContent as { status: string }).status).sort();
    expect(states).toEqual(["pending", "spawned"]);
    expect((await readResearch({ workspaceId: h.workspaceId }, h.f.ctx)).generatedMembers).toHaveLength(1);
    expect(await status(h.f)).toMatchObject({ used: 1 });
  });

  it("counts approved automatic receipts after termination and leaves Stop All's rate intact", async () => {
    const h = await setup(policy(true, 2));
    await h.run("gen-a");
    await removeGeneratedMember({ workspaceId: h.workspaceId, memberId: "gen-a" }, h.f.ctx);
    expect(await status(h.f)).toMatchObject({ used: 1 });
    await stopGenerated({ workspaceId: h.workspaceId }, h.f.ctx);
    const after = await readResearch({ workspaceId: h.workspaceId }, h.f.ctx);
    expect(after.team?.spawnPolicy?.autoApprove).toBe(false);
    expect(after.team?.spawnPolicy?.rate).toEqual({ windowMinutes: 60, maxSpawns: 2 });
  });

  it("keeps two Swarms in the same Project isolated", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await freshHome();
    f.setProvidersSnapshot(catalog);
    const first = teamFixture(), second = { ...teamFixture(), id: "rate-two", workspace: "research-two" };
    first.id = "rate-one";
    (first as unknown as { spawnPolicy: unknown }).spawnPolicy = policy(true, 1);
    (second as unknown as { spawnPolicy: unknown }).spawnPolicy = policy(true, 1);
    const a = await addTeam(f, first, "wks");
    const b = await addTeam(f, second, "wks2");
    const tool = createSpawnMemberTool({ projectRoot: f.root, workspaceId: "wks", teamId: first.id,
      senderMemberId: "lead", senderAgentId: a.lead.id, paseo: f.ctx.paseo } as never, () => Date.now());
    const result = await tool.execute({ memberId: "gen-a", role: { id: "role-a", name: "A", promptBody: "Work.", grants: [] },
      launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" } }, { agent: { id: a.lead.id, workspaceId: "wks" } } as never);
    expect(result.structuredContent).toMatchObject({ status: "spawned" });
    expect(await status(f, "wks")).toMatchObject({ used: 1 });
    expect(await status(f, "wks2")).toMatchObject({ used: 0 });
    expect(b.lead.id).not.toBe(a.lead.id);
  });

  it("round-trips a legacy policy without adding a rate field", async () => {
    const h = await setup({ autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] });
    expect(await status(h.f)).toBeUndefined();
    expect(await readFile(h.applied.file, "utf8")).not.toContain("rate:");
  });

  it("counts a future-dated valid automatic receipt", async () => {
    const h = await setup(policy(true, 2));
    h.setNow(Date.now() + 3_600_000);
    await h.run("gen-future");
    expect(await status(h.f)).toMatchObject({ used: 1 });
  });
});
