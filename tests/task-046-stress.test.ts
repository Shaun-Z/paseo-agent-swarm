import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyResearch, readResearch } from "../server/research-team";
import { activeGenerated, effectiveGenerated } from "../server/generated-layer";
import { approveMemberProposal } from "../server/member-approvals";
import { selectMemberProposal } from "../server/member-selections";
import { reviewModelGuideProposal } from "../server/model-guide";
import { MODEL_GUIDE_FILE } from "../shared/model-guide";
import { setSpawnPolicy, stopGenerated } from "../server/swarm-spawn";
import { SpawnPolicySchema } from "../shared/spawn-policy";
import { teamSessionEnvironment } from "../server/team-environment";
import { readSwarmProposals } from "../server/swarm-proposals";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { ModelGuideSchema } from "../shared/model-guide";
import { modelGuideToolView } from "../server/model-guide-view";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { confirmMemberPromotion, previewMemberPromotion } from "../server/member-promotion";
import { confirmMemberMigration, memberMigrationTargets, previewMemberMigration } from "../server/member-migration";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";
import { drainTeamQueue, registerConcurrencyHooks } from "../server/team-messenger";
import { openMessageOutbox } from "../server/provider-queue";

const fault = vi.hoisted(() => ({ code: null as string | null, match: null as string | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
    if (fault.code && (!fault.match || String(args[0]).includes(fault.match))) {
      const error = new Error(`injected ${fault.code}`) as NodeJS.ErrnoException; error.code = fault.code; throw error;
    }
    return actual.writeFile(...args);
  } };
});

const enabled = process.env.PASEO_STRESS === "1";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map(fn => fn())); });

async function fixture(policy = { autoApprove: true, maxGeneratedMembers: 2, maxDepth: 2, allowedProviders: ["claude"] }) {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  const home = await mkdtemp(join(tmpdir(), "paseo-stress-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  process.env.PASEO_HOME = home;
  f.setProvidersSnapshot({ entries: [
    { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }, { id: "ask" }], models: [{ id: "m", label: "M", isSelectable: true }] },
    { provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "k", label: "K", isSelectable: true }] },
    { provider: "other", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "Other", isSelectable: true }] },
  ] });
  await mkdir(join(f.root, "prompts"), { recursive: true });
  for (const name of ["common", "anchor", "programmer"]) await writeFile(join(f.root, `prompts/${name}.md`), name);
  const team = teamFixture();
  team.roles[0]!.grants = [{ capability: "swarm.spawn" }, { capability: "swarm.propose" }] as never;
  (team as unknown as { spawnPolicy: unknown }).spawnPolicy = policy;
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
  const session = await teamSessionEnvironment({ request: { agentId: lead.id, workspaceId: "wks", cwd: f.root, provider: "test",
    purpose: "interactive", reason: "resume", title: "lead", background: false,
    labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "lead" }, metadata: {}, tools: [], mcpServers: {}, env: {} } }, f.ctx as never);
  const tool = session!.tools.find(candidate => candidate.name === "swarm_spawn_member")!;
  return { f, team, lead, session, tool, home };
}

const args = (id: string, grants: unknown[] = []) => ({ memberId: id, role: { id: `role-${id}`, name: "Stress", promptBody: "Work.", grants },
  launchSnapshot: { provider: "claude", model: "k", modeId: "default" } });

describe.skipIf(!enabled)("TASK-046 mocked stress", () => {
  it("drains provider FIFO once under concurrent completions and reload after a lost acknowledgement", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    const home = await mkdtemp(join(tmpdir(), "paseo-queue-stress-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    process.env.PASEO_HOME = home;
    const ids = Array.from({ length: 12 }, (_, i) => `recipient-${i}`);
    const team = teamFixture();
    team.roles = [{ id: "anchor", name: "Anchor", promptFiles: ["lead.md"] }];
    team.commonPromptFiles = [];
    team.members = ["lead", ...ids].map(id => ({ id, roleId: "anchor", launchSnapshot: { provider: id === "lead" ? "other" : "test", model: "m" } }));
    team.concurrency = { perProvider: { test: 2 } };
    await writeFile(join(f.root, "lead.md"), "Lead");
    const { orchestratorAgentId } = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    const scope = { root: f.root, teamId: team.id, workspaceId: "wks", projectId: f.projects[0]!.id };
    const outbox = await openMessageOutbox(scope, true);
    const now = Date.now();
    const recipients = ids.map(id => f.agents.find(agent => agent.labels[MEMBER_LABEL] === id)!);
    for (const [i, agent] of recipients.entries()) {
      outbox.items.push({ provider: "test", status: "queued", expiresAt: now + 30 * 60_000, message: {
        seq: i + 1, deliveryId: `queued-${i + 1}`, threadId: "stress", fromMemberId: "lead", fromAgentId: orchestratorAgentId,
        toMemberId: ids[i]!, toAgentId: agent.id, summary: "Queued work", body: "Work.", timestamp: now,
      } });
    }
    await outbox.save();
    const accepted: string[] = [];
    const attempts: string[] = [];
    let peak = 0;
    const originalRef = f.ctx.paseo.agents.ref;
    f.ctx.paseo.agents.ref = input => {
      const id = typeof input === "string" ? input : input.id;
      const base = originalRef(id);
      return { ...base, queue: { ...base.queue, list: async () => ({ items: [], held: false }) },
        timeline: { ...base.timeline, append: async () => ({ seq: 1, epoch: "stress" }) },
        send: async (_text: string, options?: { messageId?: string }) => {
          const key = options?.messageId;
          expect(key).toBeTruthy();
          attempts.push(key!);
          if (accepted.includes(key!)) return;
          accepted.push(key!);
          recipients.find(agent => agent.id === id)!.status = "running";
          peak = Math.max(peak, recipients.filter(agent => agent.status === "running").length);
          if (key === "queued-1") throw new Error("Lost acknowledgement after daemon acceptance");
        } };
    };
    const hooks = { addHook() {}, notifications: {} } as never;
    let stop = registerConcurrencyHooks(hooks);
    cleanups.push(async () => stop());
    await drainTeamQueue(scope, f.ctx.paseo);
    expect(accepted).toEqual(["queued-1"]);
    expect((await openMessageOutbox(scope)).items[0]?.status).toBe("sending");
    stop();
    stop = registerConcurrencyHooks(hooks);
    await Promise.all(Array.from({ length: 8 }, () => drainTeamQueue(scope, f.ctx.paseo)));
    expect(accepted).toEqual(["queued-1", "queued-2"]);
    for (let i = 0; i < recipients.length; i += 2) {
      for (const agent of recipients.slice(i, i + 2)) agent.status = "idle";
      await Promise.all(Array.from({ length: 8 }, () => drainTeamQueue(scope, f.ctx.paseo)));
    }
    expect(accepted).toEqual(ids.map((_, index) => `queued-${index + 1}`));
    expect(attempts.filter(id => id === "queued-1")).toHaveLength(2);
    expect(attempts).toHaveLength(accepted.length + 1);
    expect(peak).toBe(2);
    expect((await openMessageOutbox(scope)).items.every(item => item.status === "delivered" && !item.reserved)).toBe(true);
  }, 120_000);

  it("keeps 100 concurrent spawns within the cap and leaves a usable Swarm", async () => {
    const h = await fixture();
    const results = await Promise.all(Array.from({ length: 100 }, (_, index) =>
      h.tool.execute(args(`stress-${index}`), { agent: { id: h.lead.id, workspaceId: "wks" } } as never)));
    const spawned = results.filter(result => (result.structuredContent as { status?: string })?.status === "spawned");
    const pending = results.filter(result => (result.structuredContent as { status?: string })?.status === "pending");
    expect(spawned.length).toBeLessThanOrEqual(2);
    expect(spawned.length + pending.length).toBe(100);
    const agents = h.f.agents.filter(agent => !agent.archivedAt && (agent.labels[MEMBER_LABEL] ?? "").startsWith("stress-"));
    expect(agents.length).toBe(spawned.length);
    const read = await readResearch({ workspaceId: "wks" }, h.f.ctx);
    expect(read.errors).toEqual([]);
    expect(read.team?.members.filter(member => member.id.startsWith("stress-")).length).toBe(0);
    const proposals = await readSwarmProposals({ workspaceId: "wks" }, h.f.ctx);
    expect(proposals.proposals.length).toBe(pending.length);
    console.log(JSON.stringify({ metric: "concurrency", spawned: spawned.length, pending: pending.length, active: agents.length }));
  }, 120_000);

  it("runs seeded interleavings of spawn, terminate, policy, Stop All, Apply and reads", async () => {
    const seeds = [46001, 46002, 46003, 46004, 46005];
    for (const seed of seeds) {
      const h = await fixture();
      const terminate = h.session!.tools.find(candidate => candidate.name === "swarm_terminate_member")!;
      let state = seed;
      const random = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
      let live: string[] = [];
      for (let operation = 0; operation < 200; operation++) {
        try {
          const choice = random();
          if (choice < 0.35) {
            const id = `race-${seed}-${operation}`;
            const result = await h.tool.execute(args(id), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
            expect(result.isError, result.text).toBeUndefined();
            const content = result.structuredContent as { status?: string; agentId?: string };
            if (content.status === "spawned" && content.agentId) live.push(id);
          } else if (choice < 0.55 && live.length) {
            const id = live.shift()!;
            const result = await terminate.execute({ memberId: id }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
            expect(result.isError, result.text).toBeUndefined();
          } else if (choice < 0.7) {
            await setSpawnPolicy({ workspaceId: "wks", policy: SpawnPolicySchema.parse({ autoApprove: random() < 0.5,
              maxGeneratedMembers: 2, maxDepth: 2, allowedProviders: ["claude"] }) }, h.f.ctx);
          } else if (choice < 0.75) {
            await stopGenerated({ workspaceId: "wks" }, h.f.ctx);
            live = [];
          } else if (choice < 0.9) {
            const read = await readResearch({ workspaceId: "wks" }, h.f.ctx);
            expect(read.errors).toEqual([]);
          } else {
            const read = await readResearch({ workspaceId: "wks" }, h.f.ctx);
            if (read.team) await applyResearch({ workspaceId: "wks", team: read.team as typeof h.team, bindings: {} }, h.f.ctx);
          }
        } catch (error) {
          // Expected policy/cap conflicts are allowed; unexpected escapes are not.
          expect(String(error)).toMatch(/already|exists|not active|no longer|cap|maximum|switch|workspace|apply|limit|spawn|session/i);
        }
        const read = await readResearch({ workspaceId: "wks" }, h.f.ctx);
        expect(read.errors).toEqual([]);
        if (live.length > 2) live = live.slice(0, 2);
      }
      const finalRead = await readResearch({ workspaceId: "wks" }, h.f.ctx);
      expect(finalRead.errors).toEqual([]);
      if (finalRead.team) await applyResearch({ workspaceId: "wks", team: finalRead.team as typeof h.team, bindings: {} }, h.f.ctx);
      console.log(JSON.stringify({ metric: "interleavings", seed, operations: 200 }));
    }
  }, 300_000);

  it("churns 30 spawn/terminate/re-spawn cycles at cap 2 without duplicate active sessions", async () => {
    const h = await fixture();
    const terminate = h.session!.tools.find(candidate => candidate.name === "swarm_terminate_member")!;
    let lastAgent: string | undefined;
    for (let index = 0; index < 30; index++) {
      const spawned = await h.tool.execute(args("churn-1"), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
      expect(spawned.isError, spawned.text).toBeUndefined();
      expect(spawned.structuredContent).toMatchObject({ status: "spawned", memberId: "churn-1" });
      const agentId = (spawned.structuredContent as { agentId: string }).agentId;
      if (lastAgent) expect(agentId).not.toBe(lastAgent);
      lastAgent = agentId;
      const stopped = await terminate.execute({ memberId: "churn-1" }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
      expect(stopped.isError, stopped.text).toBeUndefined();
      expect(h.f.agents.find(agent => agent.id === agentId)?.archivedAt).toBeTruthy();
      const active = h.f.agents.filter(agent => !agent.archivedAt && agent.labels[MEMBER_LABEL] === "churn-1");
      expect(active).toHaveLength(0);
      const read = await readResearch({ workspaceId: "wks" }, h.f.ctx);
      expect(read.errors).toEqual([]);
    }
    expect((await readResearch({ workspaceId: "wks" }, h.f.ctx)).errors).toEqual([]);
    console.log(JSON.stringify({ metric: "churn", cycles: 30, finalActive: h.f.agents.filter(agent => !agent.archivedAt && agent.labels[MEMBER_LABEL] === "churn-1").length }));
  }, 120_000);

  it("measures 40 generated members in depth-2 trees and deepest-first Stop All", async () => {
    const h = await fixture({ autoApprove: true, maxGeneratedMembers: 60, maxDepth: 2, allowedProviders: ["claude"] });
    const parents: string[] = [];
    for (let index = 0; index < 20; index++) {
      const result = await h.tool.execute(args(`tree-p-${index}`, [{ capability: "swarm.spawn" }]), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
      expect(result.isError, result.text).toBeUndefined();
      parents.push((result.structuredContent as { agentId: string }).agentId);
    }
    for (let index = 0; index < 20; index++) {
      const parentId = h.f.agents.find(agent => agent.id === parents[index])!;
      const session = await teamSessionEnvironment({ request: { agentId: parentId.id, workspaceId: "wks", cwd: h.f.root, provider: "claude",
        purpose: "interactive", reason: "resume", title: `tree-p-${index}`, background: false, labels: parentId.labels,
        metadata: {}, tools: [], mcpServers: {}, env: {} } }, h.f.ctx as never);
      const spawn = session!.tools.find(tool => tool.name === "swarm_spawn_member")!;
      const child = await spawn.execute(args(`tree-c-${index}`), { agent: { id: parentId.id, workspaceId: "wks" } } as never);
      expect(child.isError, child.text).toBeUndefined();
    }
    const heapBefore = process.memoryUsage().heapUsed;
    const readStart = performance.now();
    const read = await readResearch({ workspaceId: "wks" }, h.f.ctx);
    const readMs = performance.now() - readStart;
    const effectiveStart = performance.now();
    const generated = effectiveGenerated(read.team as never, await activeGenerated(h.f.root, h.f.projects[0]!.id, read.team as never, "wks"));
    const effectiveMs = performance.now() - effectiveStart;
    const stopStart = performance.now();
    const stopped = await stopGenerated({ workspaceId: "wks" }, h.f.ctx);
    const stopMs = performance.now() - stopStart;
    const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / 2 ** 20;
    expect(read.errors).toEqual([]);
    expect(generated.members.length).toBe(40);
    expect(stopped.terminated).toHaveLength(40);
    console.log(JSON.stringify({ metric: "generated-volume", members: 40, readMs, effectiveMs, stopMs, heapDeltaMb, over2s: stopMs > 2000 }));
    expect(readMs).toBeLessThan(2_000);
    expect(effectiveMs).toBeLessThan(2_000);
    expect(stopMs).toBeLessThan(5_000);
  }, 180_000);

  it("measures a 300-entry guide compact/detail tool view", async () => {
    const baseline = ModelGuideSchema.parse(parse(readFileSync(join(process.cwd(), "templates/swarm-knowledge/models.yaml"), "utf8")));
    const template = baseline.entries[0]!;
    const entries = Array.from({ length: 300 }, (_, index) => ({ ...template, modelId: `stress-model-${index}`, routes: [] }));
    const guide = ModelGuideSchema.parse({ ...baseline, entries, ignoredRoutes: [], migrationConflicts: [] });
    const start = performance.now();
    const compact = modelGuideToolView(guide, { entries: [] } as never, {}, new Date(), "/project");
    const compactMs = performance.now() - start;
    const startDetail = performance.now();
    const detail = modelGuideToolView(guide, { entries: [] } as never, { detail: true, modelIds: ["stress-model-0"] }, new Date(), "/project");
    const detailMs = performance.now() - startDetail;
    expect(compact).toBeTruthy();
    expect(detail).toBeTruthy();
    console.log(JSON.stringify({ metric: "guide-volume", entries: 300, compactMs, detailMs }));
    expect(compactMs).toBeLessThan(2_000);
    expect(detailMs).toBeLessThan(2_000);
  }, 120_000);

  it("measures 2,000 generated feed events", async () => {
    const h = await fixture();
    const directory = join(h.f.root, `.agents/paseo-agent-swarm/${h.team.id}/generated-events`);
    await mkdir(directory, { recursive: true });
    for (let index = 0; index < 2000; index++) {
      await writeFile(join(directory, `event-${index}.json`), JSON.stringify({ eventId: `event-${index}`, at: new Date(Date.now() - index * 1000).toISOString(),
        memberId: `m-${index % 40}`, agentId: `agent-${index}`, byMemberId: "lead", kind: "generated-member-terminated", cause: "tool" }) + "\n");
    }
    const { readTeamFeed } = await import("../server/team-messenger");
    const start = performance.now();
    const feed = await readTeamFeed({ workspaceId: "wks" }, h.f.ctx as never);
    const feedMs = performance.now() - start;
    expect(feed.events).toHaveLength(2000);
    console.log(JSON.stringify({ metric: "feed-volume", events: 2000, feedMs }));
    expect(feedMs).toBeLessThan(2_000);
  }, 120_000);

  it("fails and retries apply, promote and migrate under injected write faults", async () => {
    const h = await fixture();
    const team = { ...h.team, members: [...h.team.members, { id: "fault-member", roleId: "programmer", launchSnapshot: { provider: "test", model: "m", modeId: "plan" } }] };
    fault.code = "EACCES";
    await expect(applyResearch({ workspaceId: "wks", team: team as never, bindings: {} }, h.f.ctx)).rejects.toThrow(/Approval failed|injected EACCES|EACCES|guide|write|failed/i);
    fault.code = null;
    await applyResearch({ workspaceId: "wks", team: team as never, bindings: {} }, h.f.ctx);
    expect((await readResearch({ workspaceId: "wks" }, h.f.ctx)).errors).toEqual([]);

    const spawned = await h.tool.execute(args("fault-promote"), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(spawned.isError, spawned.text).toBeUndefined();
    const promotion = await previewMemberPromotion({ workspaceId: "wks", members: [{ memberId: "fault-promote" }] }, h.f.ctx as never);
    fault.code = "ENOSPC";
    await expect(confirmMemberPromotion({ workspaceId: "wks", members: [{ memberId: "fault-promote" }], promotionId: promotion.promotionId, previewHash: promotion.previewHash } as never, h.f.ctx as never))
      .rejects.toThrow(/injected ENOSPC|ENOSPC/i);
    fault.code = null;
    const confirmed = await confirmMemberPromotion({ workspaceId: "wks", members: [{ memberId: "fault-promote" }], promotionId: promotion.promotionId, previewHash: promotion.previewHash } as never, h.f.ctx as never);
    expect(confirmed.memberIds).toContain("fault-promote");

    const migration = await previewMemberMigration({ workspaceId: "wks", target: { kind: "new", name: "fault-target", workspace: "fault-workspace" }, members: [{ memberId: "coder-a" }] } as never, h.f.ctx as never);
    expect(migration.conflicts).toEqual([]);
    fault.code = "EEXIST";
    await expect(confirmMemberMigration({ workspaceId: "wks", target: { kind: "new", name: "fault-target", workspace: "fault-workspace" }, members: [{ memberId: "coder-a" }],
      migrationId: migration.migrationId, previewHash: migration.previewHash! } as never, h.f.ctx as never)).rejects.toThrow(/injected EEXIST|EEXIST|already exists/i);
    fault.code = null;
    const migrated = await confirmMemberMigration({ workspaceId: "wks", target: { kind: "new", name: "fault-target", workspace: "fault-workspace" }, members: [{ memberId: "coder-a" }],
      migrationId: migration.migrationId, previewHash: migration.previewHash! } as never, h.f.ctx as never);
    expect(migrated.migrationId).toBe(migration.migrationId);
    console.log(JSON.stringify({ metric: "faults", operations: ["apply", "promote", "migrate"], codes: ["EACCES", "ENOSPC", "EEXIST"] }));
  }, 120_000);

  it("runs reduced full-mix interleavings including promote, migrate, member approval and guide review", async () => {
    const proposeMembers = async (h: Awaited<ReturnType<typeof fixture>>) => {
      const tool = h.session!.tools.find(candidate => candidate.name === "swarm_propose_members")!;
      const result = await tool.execute({ title: "Mix member", rationale: "mix", recommendedCompositionId: "one",
        roles: [{ id: "mix-role", name: "Mix Role", promptBody: "Mix prompt.", grants: [] }],
        compositions: [
          { id: "one", label: "One", tier: "economy", rationale: "one", members: [{ id: "mix-a", roleId: "mix-role", knowledgeRefs: [], launchSnapshot: { provider: "claude", model: "k", modeId: "default" } }] },
          { id: "two", label: "Two", tier: "balanced", rationale: "two", members: [{ id: "mix-b", roleId: "mix-role", knowledgeRefs: [], launchSnapshot: { provider: "claude", model: "k", modeId: "default" } }] },
        ] }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
      expect(result.isError, result.text).toBeUndefined();
      return (result.structuredContent as { proposalId: string }).proposalId;
    };
    for (const seed of [46006, 46007]) {
      const h = await fixture({ autoApprove: true, maxGeneratedMembers: 10, maxDepth: 2, allowedProviders: ["claude"] });
      const memberProposal = await proposeMembers(h);
      const memberSelection = await selectMemberProposal({ workspaceId: "wks", proposalId: memberProposal, compositionId: "one", overrides: {},
        edits: { roleOverrides: { "mix-role": { name: "Edited Mix" } } }, expectedSequence: null } as never, h.f.ctx);
      const memberView = (await readSwarmProposals({ workspaceId: "wks" }, h.f.ctx)).proposals.find(item => item.id === memberProposal);
      if (memberView?.kind !== "members" || memberView.schemaVersion !== 2) throw new Error("mix member proposal missing");
      const guideTool = h.session!.tools.find(candidate => candidate.name === "swarm_propose_model_guide")!;
      const guideSubmit = await guideTool.execute({ upserts: [{ modelId: "mix-guide-model", vendor: "Mix", displayName: "Mix Model",
        routes: [{ provider: "test", model: "m" }], strengths: ["coding"], weaknesses: ["low-latency"],
        contextWindowTokens: { value: 1000, basis: "cited", sourceIndexes: [0] }, costTier: { value: 1, basis: "cited", sourceIndexes: [0] },
        speedTier: { value: 1, basis: "cited", sourceIndexes: [0] }, sources: [{ title: "Source", url: "https://example.com" }], verifiedAt: "2026-12-05" }], removals: [] },
        { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
      expect(guideSubmit.isError, guideSubmit.text).toBeUndefined();
      const guideId = (guideSubmit.structuredContent as { proposalId: string }).proposalId;
      const generated = await h.tool.execute(args("mix-generated"), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
      expect(generated.isError, generated.text).toBeUndefined();
      let memberDone = false, guideDone = false, promoted = false, migrated = false;
      let migrationId: string | undefined, targetWorkspace: string | undefined;
      let state = seed;
      const random = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
      for (let operation = 0; operation < 100; operation++) {
        const choice = random();
        if (choice < 0.2 && !memberDone) {
          await approveMemberProposal({ workspaceId: "wks", proposalId: memberProposal, sequence: memberSelection.sequence, selectionHash: memberView.selectionHash! }, h.f.ctx);
          memberDone = true;
        } else if (choice < 0.35 && !guideDone) {
          await reviewModelGuideProposal({ workspaceId: "wks", proposalId: guideId, decision: "approve" }, h.f.ctx);
          guideDone = true;
        } else if (choice < 0.5 && !promoted) {
          const request = { workspaceId: "wks", members: [{ memberId: "mix-generated", specMemberId: "mix-promoted" }] };
          const preview = await previewMemberPromotion(request as never, h.f.ctx as never);
          await confirmMemberPromotion({ ...request, promotionId: preview.promotionId, previewHash: preview.previewHash! } as never, h.f.ctx as never);
          promoted = true;
        } else if (choice < 0.65 && !migrated) {
          const request = { workspaceId: "wks", target: { kind: "new", name: "mix-target", workspace: "mix-target-ws" }, members: [{ memberId: "coder-a" }] } as never;
          const preview = await previewMemberMigration(request, h.f.ctx as never);
          expect(preview.conflicts).toEqual([]);
          const result = await confirmMemberMigration({ ...(request as object), migrationId: preview.migrationId, previewHash: preview.previewHash! } as never, h.f.ctx as never);
          migrationId = result.migrationId; targetWorkspace = result.target.workspaceId!; migrated = true;
        } else if (choice < 0.8) {
          const read = await readResearch({ workspaceId: "wks" }, h.f.ctx);
          expect(read.errors).toEqual([]);
        } else {
          const read = await readResearch({ workspaceId: "wks" }, h.f.ctx);
          if (read.team) await applyResearch({ workspaceId: "wks", team: read.team as typeof h.team, bindings: {} }, h.f.ctx);
        }
        const read = await readResearch({ workspaceId: "wks" }, h.f.ctx);
        expect(read.errors).toEqual([]);
        if (migrationId) expect((await memberMigrationTargets({ workspaceId: "wks" }, h.f.ctx)).pending).toEqual([]);
      }
      expect(memberDone || guideDone || promoted || migrated).toBe(true);
      if (targetWorkspace) expect((await readResearch({ workspaceId: targetWorkspace }, h.f.ctx)).errors).toEqual([]);
      console.log(JSON.stringify({ metric: "full-mix", seed, memberDone, guideDone, promoted, migrated }));
    }
  }, 300_000);

  it("faults migration at prompts, target, source, archive and workspace boundaries and retries", async () => {
    const boundaries = ["prompts", "target", "source", "archived", "workspace"] as const;
    for (const boundary of boundaries) {
      const h = await fixture();
      const request = { workspaceId: "wks", target: { kind: "new", name: `step-${boundary}`, workspace: `step-${boundary}-ws` }, members: [{ memberId: "coder-a" }] } as never;
      const preview = await previewMemberMigration(request, h.f.ctx as never);
      expect(preview.conflicts).toEqual([]);
      const sourceFile = (await readResearch({ workspaceId: "wks" }, h.f.ctx)).file!;
      fault.code = "EACCES";
      fault.match = boundary === "prompts" ? "roles/" : boundary === "target" ? preview.target!.file
        : boundary === "source" ? sourceFile : `.json.${boundary}`;
      const input = { ...(request as object), migrationId: preview.migrationId, previewHash: preview.previewHash! } as never;
      await expect(confirmMemberMigration(input, h.f.ctx as never)).rejects.toThrow();
      fault.code = null; fault.match = null;
      const retried = await confirmMemberMigration(input, h.f.ctx as never);
      expect(retried.migrationId).toBe(preview.migrationId);
      const target = await readResearch({ workspaceId: retried.target.workspaceId! }, h.f.ctx);
      expect(target.team?.members.filter(member => member.id === "coder-a")).toHaveLength(1);
      console.log(JSON.stringify({ metric: "migration-fault", boundary, retried: true }));
    }
  }, 180_000);

  it("faults member approval create/commit and guide approval YAML, then retries", async () => {
    const h = await fixture();
    const propose = h.session!.tools.find(candidate => candidate.name === "swarm_propose_members")!;
    const submitted = await propose.execute({
      title: "Fault member", rationale: "fault test", recommendedCompositionId: "one",
      roles: [{ id: "fault-role", name: "Fault Role", promptBody: "Fault prompt.", grants: [] }],
      compositions: [
        { id: "one", label: "One", tier: "economy", rationale: "one", members: [{ id: "fault-a", roleId: "fault-role", knowledgeRefs: [], launchSnapshot: { provider: "claude", model: "k", modeId: "default" } }] },
        { id: "two", label: "Two", tier: "balanced", rationale: "two", members: [{ id: "fault-b", roleId: "fault-role", knowledgeRefs: [], launchSnapshot: { provider: "claude", model: "k", modeId: "default" } }] },
      ],
    }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(submitted.isError, submitted.text).toBeUndefined();
    const proposalId = (submitted.structuredContent as { proposalId: string }).proposalId;
    const selection = await selectMemberProposal({ workspaceId: "wks", proposalId, compositionId: "one", overrides: {},
      edits: { roleOverrides: { "fault-role": { name: "Edited" } } }, expectedSequence: null }, h.f.ctx);
    const view = (await readSwarmProposals({ workspaceId: "wks" }, h.f.ctx)).proposals.find(item => item.id === proposalId);
    if (view?.kind !== "members" || view.schemaVersion !== 2) throw new Error("member proposal missing");
    fault.code = "EACCES";
    fault.match = "generated";
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId, sequence: selection.sequence, selectionHash: view.selectionHash! }, h.f.ctx))
      .rejects.toThrow(/Approval failed|injected EACCES|EACCES|guide|write|failed/i);
    fault.code = null; fault.match = null;
    const approved = await approveMemberProposal({ workspaceId: "wks", proposalId, sequence: selection.sequence, selectionHash: view.selectionHash! }, h.f.ctx);
    expect(approved.memberIds).toEqual(["fault-a"]);

    const second = await propose.execute({ title: "Fault commit", rationale: "commit", recommendedCompositionId: "one",
      roles: [{ id: "commit-role", name: "Commit Role", promptBody: "Commit.", grants: [] }],
      compositions: [
        { id: "one", label: "One", tier: "economy", rationale: "one", members: [{ id: "commit-a", roleId: "commit-role", knowledgeRefs: [], launchSnapshot: { provider: "claude", model: "k", modeId: "default" } }] },
        { id: "two", label: "Two", tier: "balanced", rationale: "two", members: [{ id: "commit-b", roleId: "commit-role", knowledgeRefs: [], launchSnapshot: { provider: "claude", model: "k", modeId: "default" } }] },
      ] }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(second.isError, second.text).toBeUndefined();
    const secondId = (second.structuredContent as { proposalId: string }).proposalId;
    const secondSelection = await selectMemberProposal({ workspaceId: "wks", proposalId: secondId, compositionId: "one", overrides: {}, expectedSequence: null }, h.f.ctx);
    const secondView = (await readSwarmProposals({ workspaceId: "wks" }, h.f.ctx)).proposals.find(item => item.id === secondId);
    if (secondView?.kind !== "members" || secondView.schemaVersion !== 2) throw new Error("commit proposal missing");
    fault.code = "EACCES"; fault.match = ".approved";
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId: secondId, sequence: secondSelection.sequence, selectionHash: secondView.selectionHash! }, h.f.ctx)).rejects.toThrow();
    fault.code = null; fault.match = null;
    await expect(approveMemberProposal({ workspaceId: "wks", proposalId: secondId, sequence: secondSelection.sequence, selectionHash: secondView.selectionHash! }, h.f.ctx)).resolves.toMatchObject({ status: "approved" });

    const guide = h.session!.tools.find(candidate => candidate.name === "swarm_propose_model_guide");
    expect(guide).toBeDefined();
    const guideSubmit = await guide!.execute({ upserts: [{
      modelId: "stress-guide-model", vendor: "Stress", displayName: "Stress Model", routes: [{ provider: "test", model: "m" }],
      strengths: ["coding"], weaknesses: ["low-latency"],
      contextWindowTokens: { value: 1000, basis: "cited", sourceIndexes: [0] },
      costTier: { value: 1, basis: "cited", sourceIndexes: [0] }, speedTier: { value: 1, basis: "cited", sourceIndexes: [0] },
      sources: [{ title: "Source", url: "https://example.com" }], verifiedAt: "2026-12-05",
    }], removals: [] }, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
    expect(guideSubmit.isError, guideSubmit.text).toBeUndefined();
    const guideId = (guideSubmit.structuredContent as { proposalId: string }).proposalId;
    fault.code = "EACCES"; fault.match = MODEL_GUIDE_FILE;
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: guideId, decision: "approve" }, h.f.ctx))
      .rejects.toThrow(/injected EACCES|EACCES/i);
    fault.code = null; fault.match = null;
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: guideId, decision: "approve" }, h.f.ctx)).resolves.toEqual({ status: "approved" });
    console.log(JSON.stringify({ metric: "faults", operations: ["member-approve", "guide-approve"] }));
  }, 120_000);

  it("reports a clean error when the generated approval store is unwritable", async () => {
    const h = await fixture();
    const pluginDir = join(h.home, "plugin-data");
    await mkdir(pluginDir, { recursive: true });
    await chmod(pluginDir, 0o555);
    try {
      const result = await h.tool.execute(args("fault-1"), { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
      expect(result.isError).toBe(true);
      expect(h.f.agents.some(agent => agent.labels[MEMBER_LABEL] === "fault-1")).toBe(false);
      expect((await readResearch({ workspaceId: "wks" }, h.f.ctx)).errors).toEqual([]);
      console.log(JSON.stringify({ metric: "fault", operation: "spawn-approval-store-readonly", cleanError: true }));
    } finally {
      await chmod(pluginDir, 0o755);
    }
  }, 60_000);

  it("does not let malformed tool inputs throw out of the handler", async () => {
    const h = await fixture();
    const bad = [
      args("x".repeat(300)),
      { memberId: "../../etc/passwd", role: { id: "r", name: "R", promptBody: "x", grants: [] }, launchSnapshot: { provider: "claude", model: "k" } },
      { memberId: "deep", role: { id: "r", name: "R", promptBody: "x", grants: [] }, launchSnapshot: { provider: "claude", model: "k", featureValues: JSON.parse("{\"a\":".repeat(200) + "1" + "}".repeat(200)) } },
    ];
    for (const input of bad) {
      const result = await h.tool.execute(input as never, { agent: { id: h.lead.id, workspaceId: "wks" } } as never);
      expect(result.isError).toBe(true);
    }
    expect((await readResearch({ workspaceId: "wks" }, h.f.ctx)).errors).toEqual([]);
    console.log(JSON.stringify({ metric: "malformed", cases: bad.length, escaped: 0 }));
  }, 60_000);

  it("measures a 60-member read and 500-proposal list", async () => {
    const h = await fixture();
    const members = Array.from({ length: 57 }, (_, index) => ({ id: `member-${index}`, roleId: "programmer",
      launchSnapshot: { provider: "test", model: "m", modeId: "plan" } }));
    const team = { ...teamFixture(), members: [...teamFixture().members, ...members] };
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, h.f.ctx);
    const directory = join(h.f.root, `.agents/paseo-agent-swarm/${team.id}/proposals`);
    await mkdir(directory, { recursive: true });
    const { randomUUID } = await import("node:crypto");
    for (let index = 0; index < 500; index++) {
      const id = randomUUID();
      await writeFile(join(directory, `${id}.json`), JSON.stringify({ kind: "spawn", proposalId: id, workspaceId: "wks",
        createdAt: new Date().toISOString(), parent: { memberId: "lead", agentId: h.lead.id, depth: 1 },
        request: args(`proposal-${index}`), reasons: ["disabled"] }) + "\n");
    }
    const startRead = performance.now();
    const read = await readResearch({ workspaceId: "wks" }, h.f.ctx);
    const readMs = performance.now() - startRead;
    const startList = performance.now();
    const list = await readSwarmProposals({ workspaceId: "wks" }, h.f.ctx);
    const listMs = performance.now() - startList;
    expect(read.errors).toEqual([]);
    expect(list.proposals.length).toBe(500);
    console.log(JSON.stringify({ metric: "volume", readMs, listMs, proposals: list.proposals.length, members: read.team?.members.length }));
    expect(readMs).toBeLessThan(2_000);
    expect(listMs).toBeLessThan(2_000);
  }, 120_000);
});
