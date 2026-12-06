import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openMessageOutbox } from "../server/provider-queue";
import { applyResearch } from "../server/research-team";
import { ensureTeamStorage } from "../server/team-environment";
import { createTeamSendMessageTool, drainTeamQueue, registerConcurrencyHooks, setTeamConcurrency } from "../server/team-messenger";
import { en, ja, ko, zh } from "../shared/messages";
import { MEMBER_LABEL } from "../shared/research-team";
import { teamFeedFile } from "../shared/team-storage";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const originalPaseoHome = process.env.PASEO_HOME;
const fixtures: ServerFixture[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = originalPaseoHome;
  for (const fn of cleanups.splice(0)) await fn();
  await Promise.all(fixtures.splice(0).map(f => f.cleanup()));
});

async function setupTeam(opts: { cappedLimit?: number } = {}) {
  const paseoHome = await realpath(await mkdtemp(join(tmpdir(), "paseo-home-066-")));
  cleanups.push(() => rm(paseoHome, { recursive: true, force: true }));
  process.env.PASEO_HOME = paseoHome;
  const f = await createServerFixture();
  fixtures.push(f);
  f.setProvidersSnapshot({
    entries: [
      { provider: "test", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "M", isSelectable: true }] },
      { provider: "other", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "Other M", isSelectable: true }] },
    ],
  });
  const team = teamFixture();
  const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  if (opts.cappedLimit !== undefined) {
    cleanups.push(registerConcurrencyHooks({ addHook() {}, notifications: {} } as never));
    await setTeamConcurrency({ workspaceId: "wks", policy: { perProvider: { test: opts.cappedLimit } } }, f.ctx);
  }
  const lead = f.agents.find(a => a.id === applied.orchestratorAgentId)!;
  const coderA = f.agents.find(a => a.labels[MEMBER_LABEL] === "coder-a")!;
  const tool = createTeamSendMessageTool({
    projectRoot: f.root,
    projectId: f.projects[0]!.id,
    projectName: "Demo",
    workspaceId: "wks",
    teamId: team.id,
    senderMemberId: "lead",
    senderAgentId: lead.id,
    paseo: f.ctx.paseo,
    ensureStorage: ensureTeamStorage,
  });
  const ctx = { agent: { id: lead.id, workspaceId: "wks" } } as never;
  return { f, team, lead, coderA, tool, ctx };
}

describe("TASK-066 Paseo acceptance vs Swarm queue status and busy hint", () => {
  it("documents accepted vs queued distinction in tool metadata and all 4 locales", () => {
    expect(en.concurrency.delivered).toBe("Accepted by Paseo (may wait for the recipient’s current turn)");
    const values = [en, ko, ja, zh].map(locale => locale.concurrency.delivered);
    for (const v of values) expect(v.trim().length).toBeGreaterThan(0);
    expect(new Set(values).size).toBe(4);
  });

  it("returns accepted without recipientBusy when uncapped recipient is idle or unknown, while persisting delivered marker", async () => {
    const { f, team, tool, ctx, coderA } = await setupTeam();
    expect(tool.description).toContain("Accepted");
    expect(tool.description).toContain("Queued");

    coderA.status = "idle";
    const idleRes = await tool.execute({
      toMemberId: "coder-a",
      threadId: "alpha",
      summary: "Check idle acceptance",
      body: "Body 1",
    }, ctx);
    expect(idleRes.isError).toBeUndefined();
    expect(idleRes.text).toBe('Paseo accepted #1 for coder-a in thread "alpha".');
    expect(idleRes.text).not.toContain("mid-turn");
    expect(idleRes.structuredContent).toEqual({
      seq: 1,
      messageId: "#1",
      threadId: "alpha",
      toMemberId: "coder-a",
      toAgentId: coderA.id,
      deliveryStatus: "accepted",
    });
    expect("recipientBusy" in (idleRes.structuredContent as object)).toBe(false);

    // Non-running ("attention" / unknown) also omits recipientBusy
    coderA.status = "attention";
    const attnRes = await tool.execute({
      toMemberId: "coder-a",
      threadId: "alpha",
      summary: "Check attention recipient",
      body: "Body 2",
    }, ctx);
    expect(attnRes.isError).toBeUndefined();
    expect(attnRes.text).toBe('Paseo accepted #2 for coder-a in thread "alpha".');
    expect("recipientBusy" in (attnRes.structuredContent as object)).toBe(false);

    const ledgerLines = (await readFile(join(f.root, teamFeedFile(team.id)), "utf8")).trim().split("\n").map(l => JSON.parse(l));
    expect(ledgerLines.filter(l => l.status === "delivered").map(l => l.seq)).toEqual([1, 2]);
  });

  it("returns recipientBusy: true and exact mid-turn sentence when uncapped accepted recipient is running", async () => {
    const { tool, ctx, coderA } = await setupTeam();
    coderA.status = "running";

    const busyRes = await tool.execute({
      toMemberId: "coder-a",
      threadId: "beta",
      summary: "Check running hint",
      body: "Body busy",
    }, ctx);
    expect(busyRes.isError).toBeUndefined();
    expect(busyRes.text).toBe(
      'Paseo accepted #1 for coder-a in thread "beta".\nThe recipient is mid-turn; it will see this when its current turn ends.',
    );
    expect(busyRes.structuredContent).toEqual({
      seq: 1,
      messageId: "#1",
      threadId: "beta",
      toMemberId: "coder-a",
      toAgentId: coderA.id,
      deliveryStatus: "accepted",
      recipientBusy: true,
    });
  });

  it("never claims acceptance or recipientBusy when native send rejects even if recipient is running", async () => {
    const { f, team, tool, ctx, coderA } = await setupTeam();
    coderA.status = "running";
    const originalRef = f.ctx.paseo.agents.ref.bind(f.ctx.paseo.agents);
    f.ctx.paseo.agents.ref = (id: string) => ({
      ...originalRef(id),
      send: async () => { throw new Error("native send exploded"); },
    });

    const failedRes = await tool.execute({
      toMemberId: "coder-a",
      threadId: "fail-case",
      summary: "Native send failure",
      body: "Should fail cleanly",
    }, ctx);
    expect(failedRes.isError).toBe(true);
    expect(failedRes.text).toContain("Message #1 was not delivered.");
    expect(failedRes.text).not.toContain("Paseo accepted");
    expect(failedRes.text).not.toContain("mid-turn");
    expect(failedRes.structuredContent).toBeUndefined();

    const ledgerLines = (await readFile(join(f.root, teamFeedFile(team.id)), "utf8")).trim().split("\n").map(l => JSON.parse(l));
    expect(ledgerLines.some(l => l.seq === 1 && l.status === "failed")).toBe(true);
    expect(ledgerLines.some(l => l.seq === 1 && l.status === "delivered")).toBe(false);
  });

  it("returns accepted without recipientBusy when a capped message drains immediately to an idle recipient", async () => {
    const capOpen = await setupTeam({ cappedLimit: 2 });
    capOpen.coderA.status = "idle";
    const cappedIdleRes = await capOpen.tool.execute({
      toMemberId: "coder-a",
      threadId: "cap-open",
      summary: "Capped immediate idle",
      body: "Immediate idle body",
    }, capOpen.ctx);
    expect(cappedIdleRes.isError).toBeUndefined();
    expect(cappedIdleRes.text).toBe('Paseo accepted #1 for coder-a in thread "cap-open".');
    expect(cappedIdleRes.structuredContent).toMatchObject({ seq: 1, deliveryStatus: "accepted" });
    expect("recipientBusy" in (cappedIdleRes.structuredContent as object)).toBe(false);
    const openOutbox = await openMessageOutbox({ root: capOpen.f.root, projectId: capOpen.f.projects[0]!.id, workspaceId: "wks", teamId: capOpen.team.id });
    expect(openOutbox.items[0]?.status).toBe("delivered");
  });

  it("returns accepted with recipientBusy and exact busy sentence when a capped send enters Paseo queue for a running recipient", async () => {
    const capRunning = await setupTeam({ cappedLimit: 1 });
    capRunning.lead.status = "running";
    capRunning.coderA.status = "running";
    const cappedBusyRes = await capRunning.tool.execute({
      toMemberId: "coder-a",
      threadId: "cap-busy",
      summary: "Capped running target",
      body: "Running target body",
    }, capRunning.ctx);
    expect(cappedBusyRes.isError).toBeUndefined();
    expect(cappedBusyRes.text).toBe(
      'Paseo accepted #1 for coder-a in thread "cap-busy".\nThe recipient is mid-turn; it will see this when its current turn ends.',
    );
    expect(cappedBusyRes.structuredContent).toMatchObject({ seq: 1, deliveryStatus: "accepted", recipientBusy: true });
    const runningOutbox = await openMessageOutbox({ root: capRunning.f.root, projectId: capRunning.f.projects[0]!.id, workspaceId: "wks", teamId: capRunning.team.id });
    expect(runningOutbox.items[0]?.status).toBe("delivered");
  });

  it("preserves deliveryStatus queued without recipientBusy on deferred Swarm cap wait until slot frees", async () => {
    const capDeferred = await setupTeam({ cappedLimit: 1 });
    capDeferred.lead.status = "running";
    capDeferred.coderA.status = "idle";
    const queuedRes = await capDeferred.tool.execute({
      toMemberId: "coder-a",
      threadId: "cap-wait",
      summary: "Deferred queue",
      body: "Waiting for slot",
    }, capDeferred.ctx);
    expect(queuedRes.isError).toBeUndefined();
    expect(queuedRes.text).toBe("Message #1 queued until a test slot frees.");
    expect(queuedRes.text).not.toContain("Paseo accepted");
    expect(queuedRes.text).not.toContain("mid-turn");
    expect(queuedRes.structuredContent).toMatchObject({ seq: 1, deliveryStatus: "queued" });
    expect("recipientBusy" in (queuedRes.structuredContent as object)).toBe(false);
    expect(capDeferred.f.sends).toHaveLength(0);

    capDeferred.lead.status = "idle";
    await drainTeamQueue({ root: capDeferred.f.root, projectId: capDeferred.f.projects[0]!.id, workspaceId: "wks", teamId: capDeferred.team.id }, capDeferred.f.ctx.paseo);
    expect(capDeferred.f.sends).toHaveLength(1);
    expect(capDeferred.f.sends[0]?.options).toMatchObject({ activeTurnBehavior: "queue" });
    const drainedOutbox = await openMessageOutbox({ root: capDeferred.f.root, projectId: capDeferred.f.projects[0]!.id, workspaceId: "wks", teamId: capDeferred.team.id });
    expect(drainedOutbox.items[0]?.status).toBe("delivered");
  });
});
