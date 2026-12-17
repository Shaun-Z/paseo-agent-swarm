import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { stringify } from "yaml";
import { checkSwitches, registerSwitches } from "../server/backup-auto";
import { lookAtMoves, moveMember, registerMoves } from "../server/backup-move";
import { setAutomaticContinue } from "../server/member-continue";
import { hostFiles } from "../server/generated-layer";
import { noteQuotaGap } from "../server/member-backup";
import { openMoves } from "../server/member-moves";
import { confirmMemberPromotion, previewMemberPromotion } from "../server/member-promotion";
import { createSpawnMemberTool } from "../server/swarm-spawn";
import { checkOutages, openOutages, recordTurn, registerOutages, releaseMember, resumeOutages } from "../server/member-outage";
import { applyResearch, confirmLiveSync, readResearch, resetResearchMember } from "../server/research-team";
import { createTeamSendMessageTool, drainTeamQueue, readTeamFeed, registerConcurrencyHooks, withMessagingStopped } from "../server/team-messenger";
import { ensureTeamStorage, teamSessionEnvironment } from "../server/team-environment";
import { restoreTeam } from "../server/team-directory";
import { readResearchRuntime } from "../server/team-runtime";
import { CONTINUE_ID, RESET_MARGIN_MS } from "../shared/member-outage";
import { MEMBER_LABEL, type ResearchTeam } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const second = 1_000, minute = 60 * second, hour = 60 * minute, start = Date.parse("2026-12-14T02:00:00Z");
/** The reset is 4 h 10 min after `start`. */
const limit = "You've hit your 5-hour limit · resets 11:10pm (America/Phoenix) · out of usage credits";
const texts = { limit, unknownReset: "You've hit your weekly limit", signedOut: "Not logged in · Please run /login", strange: "Something else" };
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

/** Only the date is fake. `fast` makes the plugin's own timers short; otherwise the tests call what a timer would. */
const clock = vi.hoisted(() => ({ fast: false, planned: new Map<unknown, number>() }));
vi.mock("node:timers", async importOriginal => {
  const timers = await importOriginal<typeof import("node:timers")>();
  return { ...timers,
    setTimeout: (work: () => void, ms: number) => { const timer = timers.setTimeout(work, clock.fast ? Math.min(ms, 5) : Math.max(ms, 60_000)); clock.planned.set(timer, ms); return timer; },
    clearTimeout: (timer: never) => { clock.planned.delete(timer); timers.clearTimeout(timer); } };
});
/** Runs before the plugin reads a file. */
const files = vi.hoisted(() => ({ reading: undefined as ((path: string) => Promise<void>) | undefined }));
vi.mock("../server/guarded-files", async original => {
  const actual = await original<typeof import("../server/guarded-files")>();
  return { ...actual, readFile: async (...options: [string]) => { await files.reading?.(String(options[0])); return actual.readFile(...options); } };
});
const fence = vi.hoisted(() => ({ on: false }));
vi.mock("../server/shadow/native-guard", async original => {
  const actual = await original<typeof import("../server/shadow/native-guard")>();
  return { ...actual, nativeFence: async () => fence.on ? new Error("Fixture fence") : undefined,
    assertNativeOwned: async () => { if (fence.on) throw new Error("Fixture fence"); } };
});

type When = { failure?: Record<string, string>; quota?: { remainingAtMost: number; resetsLaterThan?: string } };
const all: When = { failure: { usageLimitOver: "2h", signedOutAfter: "10m", runtimeLostAfter: "10m" } };
const ids = ["coder-a", "coder-b"] as const;

/** Never the same turn twice: the plugin remembers the turns of a session, and two fixtures in one test have the same session names. */
let sequence = 0;
async function setup({ when = all, primary = "claude" }: { when?: When; primary?: string } = {}) {
  fence.on = false; clock.fast = false; clock.planned.clear(); files.reading = undefined;
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-auto-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  f.setProvidersSnapshot({ entries: ["claude", "opencode", "agy"].map(provider => ({ provider, enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "M", isSelectable: true }] })) });
  const build = (when: When) => {
    const team = teamFixture();
    for (const member of team.members) {
      member.launchSnapshot = { ...member.launchSnapshot, provider: primary, model: "m" };
      if ((ids as readonly string[]).includes(member.id)) Object.assign(member, { backup: { launch: { provider: "opencode", model: "m" }, when } });
    }
    return team;
  };
  const team = build(when);
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const usage = { value: undefined as unknown, reads: 0 };
  Object.assign(f.ctx.paseo.providers, { diagnostic: async () => ({ diagnostic: "" }), listUsage: async () => { usage.reads++; if (!usage.value) throw new Error("Usage is off on this host."); return usage.value; } });
  const told: string[] = [];
  const notifications = { send: async ({ body }: { body: string }) => { told.push(body); return { status: "sent" }; } };
  const begin = () => [registerOutages({ notifications } as never), registerConcurrencyHooks({ notifications, addHook: () => () => {} } as never), registerMoves({ notifications } as never), registerSwitches()];
  let stops = begin();
  const scope = { root: await realpath(f.root), projectId: f.projects[0]!.id, workspaceId: "wks", teamId: team.id };
  onTestFinished(async () => {
    stops.forEach(stop => stop());
    await withMessagingStopped(scope, async () => {});
    await rm(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    await f.cleanup(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); });
  const queues = new Map<string, { id: string; text: string; held?: boolean; sender: object }[]>(), timelines = new Map<string, unknown[]>();
  const sends: { agentId: string; text: string; id: string }[] = [];
  /** Throws at a step, before or after Paseo has done it. */
  const at: Partial<Record<"create" | "created" | "archive" | "send" | "sent", (agentId: string) => unknown>> = {};
  const creates: string[] = [], prompts = new Map<string, string>();
  const input = (agentId: string, turnId = `t${sequence}`) => {
    timelines.set(agentId, [...timelines.get(agentId) ?? [], { item: { type: "user_message", text: "x" }, seqStart: ++sequence, turnId }]);
  };
  const { ref } = f.ctx.paseo.agents, workspaceRef = f.ctx.paseo.workspaces.ref;
  f.ctx.paseo.agents.ref = ((id: string) => ({ ...ref(id), commands: async () => ({ commands: [], error: null }), reload: async () => null,
    queue: { list: async () => ({ items: queues.get(id) ?? [] }) },
    timeline: { append: async () => ({ seq: 1, epoch: "e" }), refetch: async () => ({ entries: timelines.get(id) ?? [] }) },
    archive: async () => { await at.archive?.(id); return ref(id).archive(); },
    send: async (text: string, options: { messageId: string }) => { await at.send?.(id); sends.push({ agentId: id, text, id: options.messageId }); input(id); await at.sent?.(id); },
  })) as never;
  f.ctx.paseo.workspaces.ref = ((id: string) => { const handle = workspaceRef(id); return { ...handle, agents: { ...handle.agents,
    create: async (options: { agentId: string }) => { creates.push(options.agentId); prompts.set(options.agentId, JSON.stringify(options)); await at.create?.(options.agentId); const result = await handle.agents.create(options as never);
      const { id, labels, provider } = f.agents.find(entry => entry.id === result.id)!;
      await teamSessionEnvironment({ request: { agentId: id, workspaceId: "wks", cwd: f.root, provider, purpose: "interactive", reason: "create", title: id, background: false, labels, metadata: {}, tools: [], mcpServers: {}, env: {} } } as never, f.ctx);
      await at.created?.(options.agentId); return result; } } }; }) as never;
  const bound = async (memberId = "coder-a") => (await readResearchRuntime(scope.root, team.id))!.members.find(member => member.id === memberId)!;
  const agent = (id: string) => f.agents.find(entry => entry.id === id)!;
  return { f, scope, usage, told, queues, sends, at, creates, prompts, input, bound, agent, build,
    look: () => checkSwitches(scope, f.ctx.paseo),
    moves: () => openMoves(scope),
    outage: async (memberId = "coder-a") => (await openOutages(scope)).find(memberId),
    fail: async (message = limit, memberId = "coder-a", code?: string) => {
      const { agentId } = await bound(memberId), turnId = `turn-${++sequence}`;
      input(agentId, turnId);
      await recordTurn(scope, f.ctx.paseo, { agentId, memberId, provider: agent(agentId).provider, turnId, outcome: { kind: "failed", error: { message, ...(code && { code }) } } as never });
    },
    done: async (memberId = "coder-a") => {
      const { agentId } = await bound(memberId), turnId = `turn-${++sequence}`;
      input(agentId, turnId);
      await recordTurn(scope, f.ctx.paseo, { agentId, memberId, provider: agent(agentId).provider, turnId, outcome: { kind: "completed" } as never });
    },
    /** What is left in each window, and the hours until it resets. The backup's account has plenty. */
    left: (windows: Record<string, [number, number]>, backup = 90) => {
      const window = (id: string, [remainingPct, hours]: [number, number]) => ({ id, label: `${id} limit`, remainingPct, resetsAt: new Date(Date.now() + hours * hour).toISOString() });
      usage.value = { fetchedAt: new Date(Date.now()).toISOString(), providers: [
        { providerId: "claude", status: "available", windows: Object.entries(windows).map(([id, value]) => window(id, value)) },
        { providerId: "opencode", status: "available", windows: [window("five", [backup, 1])] }] };
    },
    back: async (memberId = "coder-a") => moveMember({ workspaceId: "wks", memberId, to: "primary", agentId: (await bound(memberId)).agentId, launch: team.members.find(member => member.id === memberId)!.launchSnapshot, confirmed: true }, f.ctx),
    send: async (to: string, summary: string) => {
      const senderAgentId = (await bound("lead")).agentId;
      return createTeamSendMessageTool({ projectRoot: scope.root, projectId: scope.projectId, projectName: "P", workspaceId: "wks", teamId: team.id, senderMemberId: "lead", senderAgentId, paseo: f.ctx.paseo, ensureStorage: ensureTeamStorage })
        .execute({ toMemberId: to, threadId: "t", summary, body: "B" }, { agent: { id: senderAgentId, workspaceId: "wks" } } as never);
    },
    moved: async (memberId = "coder-a") => !!(await bound(memberId)).onBackup,
    live: (memberId = "coder-a") => f.agents.filter(entry => entry.labels[MEMBER_LABEL] === memberId && !entry.archivedAt).length,
    got: (agentId: string) => sends.filter(send => send.agentId === agentId).map(({ id, text }) => id.startsWith(CONTINUE_ID) ? "continue" : /Summary: (.*)/.exec(text)![1]),
    events: async () => ((await readTeamFeed({ workspaceId: "wks" }, f.ctx)).events ?? []).filter(event => event.kind === "member-moved" || event.kind === "backup-not-used"),
    team, save: async (next: ResearchTeam) => { await writeFile(join(f.root, (await readResearch({ workspaceId: "wks" }, f.ctx)).file!), stringify(next)); return next; },
    edit: async (when: When) => writeFile(join(f.root, (await readResearch({ workspaceId: "wks" }, f.ctx)).file!), stringify(build(when))),
    restart: () => { stops.forEach(stop => stop()); stops = begin(); },
    later: (ms: number) => { vi.setSystemTime(Date.now() + ms); },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** The plugin stops after Paseo created the session and before the member is bound to it. */
const interrupted = async (t: Setup, start: () => Promise<unknown> = t.look) => {
  const { agentId } = await t.bound(), { ref } = t.f.ctx.paseo.agents;
  let stopped = false;
  t.at.created = () => { stopped = true; };
  t.f.ctx.paseo.agents.ref = ((id: string) => { const handle = ref(id); return { ...handle, ...(id === agentId && { queue: { list: async () => { if (stopped) throw new Error("Stopped"); return handle.queue.list(); } } }) }; }) as never;
  await start();
  stopped = false; delete t.at.created;
  expect([(await t.moves()).open.length, await t.moved(), t.live()]).toEqual([1, false, 2]);
  t.restart();
  return agentId;
};

describe("the automatic switch after a failure (REQ-1e)", () => {
  it("looks soon at a member that failed while another one was being switched", async () => {
    const t = await setup(), soon = () => [...clock.planned.values()].filter(ms => ms === second).length;
    await t.fail(texts.signedOut);
    t.later(11 * minute);
    t.at.create = () => t.fail(texts.signedOut, "coder-b");
    await t.look();
    expect(await t.moved()).toBe(true);
    expect(soon()).toBe(1);
  });

  it("moves a member with a long usage limit once, with one “continue”, one notice and one Feed entry", async () => {
    const t = await setup(), old = (await t.bound()).agentId;
    await t.fail();
    await t.send("coder-a", "waiting");
    await t.look();
    const now = await t.bound();
    expect(now).toMatchObject({ onBackup: {} });
    expect(t.agent(now.agentId).provider).toBe("opencode");
    expect(t.live()).toBe(1);
    expect(t.got(now.agentId)[0]).toBe("continue");
    expect(t.sends[0]!.text).toMatch(/because its primary launch cannot work now \(the usage limit is reached\)\. This is its backup launch\./);
    expect(t.told).toEqual(["coder-a: the usage limit is reached. The plugin switched it to its backup launch. Its primary can probably work again in about 4 h 11 min. Then select Switch back in the dashboard."]);
    expect(await t.events()).toEqual([expect.objectContaining({ kind: "member-moved", to: "backup", automatic: true, reason: "usage_limit" })]);
    expect(t.got(old)).toEqual([]);
    for (let round = 0; round < 3; round++) { t.later(hour); await t.look(); await lookAtMoves(t.scope, t.f.ctx.paseo); }
    expect(t.creates).toHaveLength(1);
    expect(t.told).toHaveLength(1);
  });

  it.each([
    ["signed out", texts.signedOut, undefined, 10 * minute],
    ["a lost runtime", "x", "agy_exit", 10 * minute],
    ["a usage limit without a known reset", texts.unknownReset, undefined, 2 * hour],
  ])("waits for the user's time after %s", async (_what, message, code, wait) => {
    const t = await setup({ primary: code ? "agy" : "claude" });
    await t.fail(message, "coder-a", code);
    t.later(wait - 1); await t.look();
    expect(await t.moved()).toBe(false);
    t.later(1); await t.look();
    expect(await t.moved()).toBe(true);
  });

  it("stays without a met condition: a short limit, an unknown error, no such key, button only", async () => {
    for (const [when, message, later] of [
      [{ failure: { usageLimitOver: "5h" } }, limit, 0], [all, texts.strange, 100 * hour], [{ failure: { signedOutAfter: "1m" } }, limit, 0],
      [{ quota: { remainingAtMost: 50 } }, limit, 0],
    ] as const) {
      const t = await setup({ when });
      await t.fail(message); expect(await t.outage()).toBeDefined();
      t.later(later); await t.look();
      expect(await t.moved()).toBe(false);
    }
  });

  it.each([
    ["reset passed", limit, 12 * hour, false], ["reset within the limit", limit, 3 * hour, false], ["reset beyond the limit", limit, hour, true],
    ["no known reset, old", texts.unknownReset, 3 * hour, true], ["no known reset, young", texts.unknownReset, hour, false],
    ["signed out", texts.signedOut, 11 * minute, true],
  ])("finds an old outage at the plugin's start: %s", async (_what, message, later, moves) => {
    const t = await setup();
    await t.fail(message);
    t.later(later);
    t.restart();
    clock.fast = true;
    resumeOutages(t.f.ctx.paseo);
    if (moves) await vi.waitFor(async () => expect(await t.moved()).toBe(true), { timeout: 5_000 });
    else { await new Promise(resolve => setTimeout(resolve, 150)); expect(await t.moved()).toBe(false); }
  });

  it("takes a later reset time from the usage data, and looks by itself after a failure", async () => {
    const t = await setup();
    t.usage.value = { fetchedAt: new Date(start).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "w", usedPct: 100, resetsAt: new Date(start + 5 * hour).toISOString() }] }] };
    clock.fast = true;
    await t.fail(texts.unknownReset);
    await vi.waitFor(async () => expect(await t.moved()).toBe(true), { timeout: 5_000 });
    // The record of the move follows the binding of the new session.
    await vi.waitFor(async () => expect((await t.moves()).away).toMatchObject([{ memberId: "coder-a", readyAt: start + 5 * hour + RESET_MARGIN_MS }]), { timeout: 5_000 });
  });

  it("says nothing about a primary that the member has left, and nothing while somebody uses the session", async () => {
    const t = await setup();
    await t.fail(); await t.look();
    expect(await t.moved()).toBe(true);
    const told = t.told.length;
    await t.fail("fetch failed", "coder-a", "ECONNREFUSED");
    expect(await t.outage()).toMatchObject({ reason: "runtime_lost", provider: "opencode" });
    t.later(11 * minute); fence.on = true; await t.look();
    expect(t.told.slice(told).filter(text => text.includes("would switch"))).toEqual([]);

    const used = await setup();
    await writeFile(join(used.f.root, "prompts/common.md"), "Other rules\n");
    await used.fail(); used.input((await used.bound()).agentId, "other"); await used.look();
    expect([used.told, await used.events()]).toEqual([[], []]);
  });

  it("acts only on conditions that the user applied, and at once after they were", async () => {
    const t = await setup({ when: { failure: { usageLimitOver: "5h" } } });
    await t.edit(all);
    await t.fail(); await t.look();
    expect(await t.moved()).toBe(false);
    clock.fast = true;
    await applyResearch({ workspaceId: "wks", team: t.build(all), bindings: {} }, t.f.ctx);
    await vi.waitFor(async () => expect(await t.moved()).toBe(true), { timeout: 5_000 });
  });

  it.each<[string, (t: Setup) => Promise<ResearchTeam>]>([
    ["a prompt file", async t => { await writeFile(join(t.f.root, "prompts/common.md"), "Other rules\n"); return t.team; }],
    ["its Role", async t => { const team = t.build(all); for (const role of team.roles) role.promptFiles = ["prompts/common.md"]; return t.save(team); }],
    ["its primary launch", async t => { const team = t.build(all); team.members.find(({ id }) => id === "coder-a")!.launchSnapshot.modeId = "other"; return t.save(team); }],
    ["its backup", async t => { const team = t.build({ failure: { usageLimitOver: "1h" } }); return t.save(team); }],
  ])("does not put a change of %s into force that was not applied, says so once, and switches after Apply", async (_what, change) => {
    const t = await setup();
    const team = await change(t);
    await t.fail(); await t.look(); t.later(5 * minute); await t.look();
    expect(t.creates).toEqual([]);
    expect(t.told).toEqual([expect.stringContaining("it has changes that are not applied")]);
    expect(await t.events()).toEqual([expect.objectContaining({ kind: "backup-not-used", changed: true })]);
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, t.f.ctx);
    await t.look(); t.later(minute); await t.look();
    expect(await t.moved()).toBe(true);
    expect(t.creates).toHaveLength(1);
  });

  /** An Apply or another writer that leaves the new mode of coder-a for an open client to confirm. */
  const otherMode = (t: Setup) => { const team = t.build(all); team.members.find(({ id }) => id === "coder-a")!.launchSnapshot.modeId = "other"; return team; };
  const common = (t: Setup) => writeFile(join(t.f.root, "prompts/common.md"), "Other rules\n");
  const apply = (t: Setup, team: ResearchTeam) => applyResearch({ workspaceId: "wks", team, bindings: {} }, t.f.ctx);

  it("switches after an Apply whose setting no client has confirmed, and a late confirmation changes nothing", async () => {
    const t = await setup();
    await apply(t, otherMode(t));
    const { agentId, pendingFingerprint } = await t.bound();
    expect(pendingFingerprint).toBeDefined();
    await t.fail(); await t.look();
    expect(await t.moved()).toBe(true);
    expect(t.told).not.toContainEqual(expect.stringContaining("not applied"));
    t.agent(agentId).currentModeId = "other";
    const row = await t.bound();
    for (const id of [agentId, row.agentId]) expect(await confirmLiveSync({ workspaceId: "wks", memberId: "coder-a", agentId: id, fingerprint: pendingFingerprint! }, t.f.ctx)).toEqual({ synced: false });
    expect(await t.bound()).toEqual(row);
    // The return takes the launch that was applied.
    t.later(minute);
    expect(await moveMember({ workspaceId: "wks", memberId: "coder-a", to: "primary", agentId: row.agentId, launch: otherMode(t).members.find(({ id }) => id === "coder-a")!.launchSnapshot, confirmed: true }, t.f.ctx)).toMatchObject({ status: "moved" });
    expect((await t.bound()).appliedLaunch).toMatchObject({ modeId: "other" });
  });

  it("stays if a prompt file changed after such an Apply", async () => {
    const t = await setup();
    await apply(t, otherMode(t));
    await common(t);
    await t.fail(); await t.look(); await t.look();
    expect(t.creates).toEqual([]);
    expect(t.told).toEqual([expect.stringContaining("Review them and select Apply.")]);
  });

  it.each<[string, (t: Setup) => Promise<unknown>]>([
    ["Reset of another member", t => resetResearchMember({ workspaceId: "wks", memberId: "coder-b" }, t.f.ctx)],
    ["Restore", async t => restoreTeam({ projectId: t.scope.projectId, file: (await readResearch({ workspaceId: "wks" }, t.f.ctx)).file! }, t.f.ctx)],
  ])("does not take a pending setting for applied after a %s", async (_what, write) => {
    const t = await setup();
    await t.save(otherMode(t));
    await write(t);
    expect((await t.bound()).pendingFingerprint).toBeDefined();
    t.creates.length = 0;
    await t.fail(); await t.look();
    expect(await t.moved()).toBe(false);
    expect(t.creates).toEqual([]);
    expect(t.told).toEqual([expect.stringContaining("it has changes that are not applied")]);
  });

  it("keeps the record of what was applied through every other writer of the runtime file", async () => {
    const t = await setup(), workspaceId = "wks";
    const team = t.build(all);
    team.roles.find(({ id }) => id === team.members.find(({ id }) => id === "coder-a")!.roleId)!.grants = [{ capability: "swarm.spawn" }, { capability: "team.message" }] as never;
    await apply(t, team);
    const applied = (await t.bound()).appliedFingerprint;
    expect(applied).toBe((await t.bound()).fingerprint);
    const changed = structuredClone(team);
    changed.members.find(({ id }) => id === "coder-a")!.launchSnapshot.modeId = "other";
    await t.save(changed);
    const keeps = async (what: string, write: () => Promise<unknown>) => {
      await write();
      expect([what, (await t.bound()).appliedFingerprint]).toEqual([what, applied]);
    };
    const launch = (to: "backup" | "primary") => { const member = changed.members.find(({ id }) => id === "coder-a")!; return to === "backup" ? member.backup!.launch : member.launchSnapshot; };
    await keeps("Restore", async () => restoreTeam({ projectId: t.scope.projectId, file: (await readResearch({ workspaceId }, t.f.ctx)).file! }, t.f.ctx));
    await keeps("live sync", async () => {
      const { agentId, pendingFingerprint } = await t.bound();
      t.agent(agentId).currentModeId = "other";
      expect(await confirmLiveSync({ workspaceId, memberId: "coder-a", agentId, fingerprint: pendingFingerprint! }, t.f.ctx)).toEqual({ synced: true });
    });
    await keeps("spawn", async () => {
      const { agentId } = await t.bound();
      expect(await createSpawnMemberTool({ projectRoot: t.scope.root, workspaceId, teamId: team.id, senderMemberId: "coder-a", senderAgentId: agentId, paseo: t.f.ctx.paseo })
        .execute({ memberId: "child", role: { id: "child-role", name: "Child", promptBody: "Help.", grants: [{ capability: "team.message" }] }, launchSnapshot: { provider: "claude", model: "m", modeId: "auto" } } as never,
          { agent: { id: agentId, workspaceId } } as never)).toMatchObject({ structuredContent: { status: "spawned" } });
    });
    await keeps("promotion", async () => {
      const request = { workspaceId, members: [{ memberId: "child" }] }, { promotionId, previewHash } = await previewMemberPromotion(request, t.f.ctx);
      await confirmMemberPromotion({ ...request, promotionId, previewHash }, t.f.ctx);
    });
    for (const to of ["backup", "primary"] as const) await keeps(`move to ${to}`, async () =>
      expect(await moveMember({ workspaceId, memberId: "coder-a", to, agentId: (await t.bound()).agentId, launch: launch(to), confirmed: true }, t.f.ctx)).toMatchObject({ status: "moved" }));
    await keeps("Reset", () => resetResearchMember({ workspaceId, memberId: "coder-a" }, t.f.ctx));
    await keeps("Reset of another member", () => resetResearchMember({ workspaceId, memberId: "coder-b" }, t.f.ctx));
    // Apply while the member works on its backup records the primary launch.
    await moveMember({ workspaceId, memberId: "coder-a", to: "backup", agentId: (await t.bound()).agentId, launch: launch("backup"), confirmed: true }, t.f.ctx);
    await apply(t, team);
    expect(await t.bound()).toMatchObject({ onBackup: {}, appliedFingerprint: applied });
  });

  it("takes a prompt that was applied during a turn for applied, and the new session has it", async () => {
    const t = await setup(), { agentId } = await t.bound();
    t.agent(agentId).status = "running";
    await common(t);
    await apply(t, t.team);
    expect(await t.bound()).toMatchObject({ reloadPending: true });
    t.agent(agentId).status = "idle";
    await t.fail(); await t.look();
    expect(await t.moved()).toBe(true);
    expect(JSON.stringify(t.f.creates.at(-1))).toContain("Other rules");
  });

  it.each(["failure", "quota"])("looks at the other members when one cannot be looked at (%s)", async kind => {
    const t = await setup(kind === "quota" ? { when: { quota: { remainingAtMost: 10 } } } : {}), { agentId } = await t.bound();
    if (kind === "quota") { await t.done(); t.later(second); await t.done("coder-b"); t.left({ five: [5, 3] }); }
    else { await t.fail(); t.later(second); await t.fail(limit, "coder-b"); }
    const { ref } = t.f.ctx.paseo.agents;
    let reads = 0;
    t.f.ctx.paseo.agents.ref = ((id: string) => ({ ...ref(id), ...(id === agentId && { timeline: { refetch: async () => {
      // Both looks at its use work, and then its last input cannot be read.
      if (++reads > 2) throw new Error("The timeline cannot be read.");
      return ref(id).timeline.refetch({ direction: "tail", limit: 50 });
    } } }) })) as never;
    await t.look();
    expect(reads).toBe(3);
    expect([await t.moved(), await t.moved("coder-b")]).toEqual([false, true]);
  });

  it("asks again under the lock whether everything is applied", async () => {
    const t = await setup();
    await t.fail();
    // The usage of the backup is read under the lock, after the first look and before the session is created.
    const { withProjectWriteLock } = await import("../server/research-team");
    let looking: Promise<void> | undefined;
    await withProjectWriteLock(t.scope.root, async () => {
      looking = t.look();
      await new Promise(resolve => setTimeout(resolve, 300));
      await writeFile(join(t.f.root, "prompts/common.md"), "Other rules\n");
    });
    await looking;
    expect(t.creates).toEqual([]);
  });

  it("keeps the primary if its prompt changes during the backup usage check", async () => {
    const t = await setup(), { agentId } = await t.bound();
    await t.fail(texts.signedOut);
    t.later(10 * minute);
    const listUsage = vi.fn(async () => {
      await writeFile(join(t.f.root, "prompts/common.md"), "Changes not applied\n");
      throw new Error("Usage is off on this host.");
    });
    Object.assign(t.f.ctx.paseo.providers, { listUsage });
    await t.look();
    expect(listUsage).toHaveBeenCalledTimes(1);
    expect(await t.bound()).toMatchObject({ agentId });
    expect(t.creates).toEqual([]);
    expect(t.sends).toEqual([]);
  });

  it.each<[string, (t: Setup) => Promise<unknown>, boolean]>([
    ["the common prompt", t => writeFile(join(t.f.root, "prompts/common.md"), "Unapplied text\n"), false],
    ["the Role prompt", t => writeFile(join(t.f.root, "prompts/programmer.md"), "Unapplied text\n"), false],
    ["the definition", t => { const team = t.build(all); for (const member of team.members) if (member.backup) member.backup.launch.model = "Unapplied text"; team.roles.forEach(role => { role.name = "Unapplied text"; }); return t.save(team); }, true],
  ])("never uses an edit of %s during the usage lookup", async (_what, edit, moves) => {
    const t = await setup();
    await t.fail();
    Object.assign(t.f.ctx.paseo.providers, { listUsage: async () => { await edit(t); throw new Error("Usage is off on this host."); } });
    await t.look();
    expect(await t.moved()).toBe(moves);
    expect([...t.prompts.values()].join("\n")).not.toContain("Unapplied text");
  });

  it.each<[string, (t: Setup) => unknown]>([
    ["the reset has passed", t => t.later(12 * hour)],
    ["the conditions were changed", t => t.edit({ failure: { usageLimitOver: "1h" } })],
    ["the user wants the primary to be tried", t => releaseMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx)],
  ])("ends a move that was interrupted before its commit if %s", async (_what, change) => {
    const t = await setup();
    await t.fail();
    const old = await interrupted(t);
    await change(t);
    await lookAtMoves(t.scope, t.f.ctx.paseo);
    const moves = await t.moves();
    expect([moves.open, moves.causes, (await t.bound()).agentId, t.live()]).toEqual([[], [], old, 1]);
    expect([t.sends.filter(({ agentId }) => agentId !== old), await t.events()]).toEqual([[], []]);
  });

  it("switches for a new outage after it has ended an interrupted move", async () => {
    const t = await setup();
    await t.fail();
    await interrupted(t);
    t.later(12 * hour);
    await lookAtMoves(t.scope, t.f.ctx.paseo); await t.look();
    expect(await t.moved()).toBe(false);
    const { agentId } = await t.bound(), turnId = `turn-${++sequence}`;
    t.input(agentId, turnId);
    await recordTurn(t.scope, t.f.ctx.paseo, { agentId, memberId: "coder-a", provider: "claude", turnId, outcome: { kind: "completed" } as never });
    expect(await t.outage()).toBeUndefined();
    await t.fail(texts.signedOut); t.later(11 * minute); await t.look();
    expect(await t.moved()).toBe(true);
  });

  it("finishes an interrupted move once if it is still due, and a move by button at any time", async () => {
    for (const button of [false, true]) {
      const t = await setup();
      await t.fail();
      const { agentId } = await t.bound();
      await interrupted(t, button ? () => moveMember({ workspaceId: "wks", memberId: "coder-a", to: "backup", agentId, launch: { provider: "opencode", model: "m" } }, t.f.ctx).catch(() => {}) : t.look);
      t.later(button ? 12 * hour : 10 * minute);
      for (let round = 0; round < 2; round++) { await lookAtMoves(t.scope, t.f.ctx.paseo); await t.look(); t.later(2 * minute); }
      expect([await t.moved(), t.creates.length, t.live(), t.sends.filter(({ id }) => id.startsWith(CONTINUE_ID)).length]).toEqual([true, 1, 1, 1]);
    }
  });

  it("checks the prompt that the new session would get, not the file as it is by then", async () => {
    const t = await setup(), file = join(t.f.root, "prompts/common.md"), applied = await readFile(file, "utf8");
    await t.fail();
    let reverted = 0;
    Object.assign(t.f.ctx.paseo.providers, { listUsage: async () => {
      await writeFile(file, "Unapplied text\n");
      // The prompt is compiled first. Then the check reads the outage, and by that time the edit is undone.
      files.reading = async path => { if (path.includes("availability")) { files.reading = undefined; reverted++; await writeFile(file, applied); } };
      throw new Error("Usage is off on this host.");
    } });
    await t.look();
    expect([reverted, t.creates, await t.moved()]).toEqual([1, [], false]);
  });

  it("gives the new session the prompt that was checked, also if the file changes right after it", async () => {
    const t = await setup();
    await t.fail();
    const { ref } = t.f.ctx.paseo.agents, { agentId } = await t.bound();
    let reads = 0;
    t.f.ctx.paseo.agents.ref = ((id: string) => ({ ...ref(id), ...(id === agentId && { timeline: { refetch: async () => {
      // The second look at its use is the last question before the move begins.
      if (++reads === 2) await writeFile(join(t.f.root, "prompts/common.md"), "Changes not applied\n");
      return ref(id).timeline.refetch({ direction: "tail", limit: 50 });
    } } }) })) as never;
    await t.look();
    const now = await t.bound();
    expect(now).toMatchObject({ onBackup: {} });
    expect(t.prompts.get(now.agentId)).toEqual(expect.not.stringContaining("Changes not applied"));
  });

  it("does not move a session that somebody used, or that is at work", async () => {
    const t = await setup(), { agentId } = await t.bound();
    await t.fail();
    t.agent(agentId).status = "running"; await t.look();
    t.agent(agentId).status = "idle";
    Object.assign(t.agent(agentId), { backgroundWork: { count: 1 } }); await t.look();
    Object.assign(t.agent(agentId), { backgroundWork: undefined });
    expect(t.creates).toEqual([]);
    t.input(agentId, "the user's turn"); await t.look();
    expect(t.creates).toEqual([]);
  });

  it("stops if the session is used while the new one starts, and counts no failed try", async () => {
    const t = await setup(), { agentId } = await t.bound();
    await t.fail();
    t.at.created = () => t.input(agentId, "the user's turn");
    await t.look();
    expect(await t.moved()).toBe(false);
    expect(t.live()).toBe(1);
    expect((await t.moves()).causes).toEqual([]);
  });

  it("keeps the primary when Try again is accepted before the backup binding commits", async () => {
    const t = await setup(), { agentId } = await t.bound();
    await t.fail();
    const primary = t.agent(agentId);
    const originalStatus = primary.status;
    const accepted: unknown[] = [];
    t.at.created = async () => {
      primary.status = "running";
      try {
        accepted.push(await releaseMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx));
        accepted.push((await t.outage())?.wish);
      } finally {
        primary.status = originalStatus;
      }
    };
    await t.look();
    expect(accepted).toEqual([{ released: true }, true]);
    expect(t.creates).toHaveLength(1);
    expect((await t.bound()).agentId).toBe(agentId);
    expect(t.live()).toBe(1);
    expect((await t.moves()).causes).toEqual([]);
    expect(t.sends.filter(send => send.agentId !== agentId)).toEqual([]);
  });

  it("sends “continue” to the primary after such a click, and switches only when that fails too", async () => {
    const t = await setup(), { agentId } = await t.bound();
    await t.fail();
    t.at.created = async () => {
      t.agent(agentId).status = "running";
      await releaseMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx);
      t.agent(agentId).status = "idle";
    };
    await t.look();
    delete t.at.created;
    t.later(minute); await checkOutages(t.scope, t.f.ctx.paseo); await t.look();
    expect([t.got(agentId), await t.moved(), t.creates.length]).toEqual([["continue"], false, 1]);
    await t.fail(); t.later(minute); await t.look();
    expect([await t.moved(), t.live()]).toEqual([true, 1]);
  });

  it("keeps the primary after a click that Paseo's held message turns into a wait for the next one, also before the commit", async () => {
    for (const during of [false, true]) {
      const t = await setup(), { agentId } = await t.bound();
      t.queues.set(agentId, [{ id: "q", text: "Held", held: true, sender: { kind: "user" } }]);
      await t.fail();
      const click = async () => {
        expect(await releaseMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx)).toEqual({ released: true });
        expect(await t.outage()).toMatchObject({ state: "probing", asked: true });
        expect((await t.outage())!.wish).toBeUndefined();
      };
      if (during) t.at.created = click; else await click();
      await t.look(); delete t.at.created;
      t.later(hour); await t.look();
      expect([(await t.bound()).agentId, t.creates.length, t.live(), (await t.moves()).causes]).toEqual([agentId, during ? 1 : 0, 1, []]);
      // The next turn is the test. It fails, so the conditions count again.
      await t.fail(); t.later(minute); await t.look(); await t.look();
      expect([await t.moved(), t.live()]).toEqual([true, 1]);
      expect((await t.events()).filter(({ kind }) => kind === "member-moved")).toHaveLength(1);
    }
  });

  it("changes nothing for a click after the commit", async () => {
    const t = await setup();
    await t.fail(); await t.look();
    const { agentId } = await t.bound();
    expect(await releaseMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx)).toEqual({ released: false });
    await t.look();
    expect([(await t.bound()).agentId, await t.moved(), await t.outage(), t.got(agentId)]).toEqual([agentId, true, undefined, ["continue"]]);
  });

  it("switches an idle member whose waiting time ended without a click", async () => {
    const t = await setup();
    await t.fail(texts.unknownReset);
    t.later(31 * minute); await checkOutages(t.scope, t.f.ctx.paseo); await t.look();
    expect([(await t.outage())!.state, await t.moved()]).toEqual(["probing", false]);
    t.later(90 * minute); await t.look(); await t.look();
    expect([await t.moved(), t.creates.length]).toEqual([true, 1]);

    const u = await setup({ primary: "agy" });
    await u.fail("gone", "coder-a", "agy_exit");
    u.later(2 * minute); await checkOutages(u.scope, u.f.ctx.paseo); await u.look();
    expect([(await u.outage())!.state, await u.moved()]).toEqual(["probing", false]);
    u.later(8 * minute); await u.look(); await u.look();
    expect([await u.moved(), u.creates.length]).toEqual([true, 1]);
  });

  it("does not switch after a click whose test the user stopped, nor after a restart", async () => {
    const t = await setup(), { agentId } = await t.bound();
    await t.fail();
    await releaseMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx);
    expect(t.got(agentId)).toEqual(["continue"]);
    t.later(minute);
    await recordTurn(t.scope, t.f.ctx.paseo, { agentId, memberId: "coder-a", provider: "claude", turnId: `turn-${++sequence}`, outcome: { kind: "canceled" } as never });
    expect(await t.outage()).toMatchObject({ state: "probing", asked: true });
    await t.look();
    t.restart(); clock.fast = true; resumeOutages(t.f.ctx.paseo);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect([await t.moved(), t.creates]).toEqual([false, []]);

    const u = await setup();
    await u.fail(texts.signedOut);
    u.at.send = () => { throw new Error("The session is closed."); };
    await releaseMember({ workspaceId: "wks", memberId: "coder-a" }, u.f.ctx);
    expect(await u.outage()).toMatchObject({ refused: true, asked: true });
    // The dashboard still names the refusal, for a member with a backup too.
    expect((await readResearch({ workspaceId: "wks" }, u.f.ctx)).members.find(({ id }) => id === "coder-a")!.outage).toMatchObject({ asked: true, refusal: expect.stringContaining("The session is closed") });
    u.restart(); u.later(11 * minute); clock.fast = true; resumeOutages(u.f.ctx.paseo);
    await new Promise(resolve => setTimeout(resolve, 150));
    await u.look();
    expect([await u.moved(), u.creates]).toEqual([false, []]);
  });

  it("takes messages along that Paseo still holds for the old session", async () => {
    const t = await setup(), { agentId } = await t.bound();
    await t.fail();
    t.queues.set(agentId, [{ id: "q", text: "held", held: true, sender: { kind: "user" } }]);
    await t.look();
    expect(await t.moved()).toBe(true);
    expect(t.sends[0]!.text).toContain("1 message(s) that may not have been handled");
  });

  it("switches before a “continue” that is due at the same time, but never against a click on Try again", async () => {
    const t = await setup();
    await setAutomaticContinue({ workspaceId: "wks", on: true }, t.f.ctx);
    await t.fail(texts.unknownReset);
    const old = (await t.bound()).agentId;
    t.later(3 * hour); await checkOutages(t.scope, t.f.ctx.paseo);
    expect(await t.moved()).toBe(true);
    expect(t.got(old)).toEqual([]);
    expect(t.got((await t.bound()).agentId)).toEqual(["continue"]);

    const u = await setup();
    await u.fail();
    await withMessagingStopped(u.scope, async () => {
      const book = await openOutages(u.scope);
      book.put("coder-a", { ...book.find("coder-a")!, wish: true, asked: true });
      await book.save();
    });
    await u.look();
    expect(await u.moved()).toBe(false);
    await withMessagingStopped(u.scope, async () => {
      const book = await openOutages(u.scope);
      book.put("coder-a", { ...book.find("coder-a")!, wish: undefined, asked: undefined });
      await book.save();
    });
    await u.look();
    expect(await u.moved()).toBe(true);
  });

  it("waits while a test message to the primary may still start its turn", async () => {
    const t = await setup();
    await t.fail();
    await withMessagingStopped(t.scope, async () => {
      const book = await openOutages(t.scope);
      book.put("coder-a", { ...book.find("coder-a")!, probe: { deliveryId: "d", at: Date.now() } });
      await book.save();
    });
    t.later(29 * second); await t.look();
    expect(await t.moved()).toBe(false);
    t.later(second); await t.look();
    expect(await t.moved()).toBe(true);
  });

  it("switches members of one account 30 seconds apart, in the order in which they became due", async () => {
    const t = await setup();
    await t.fail(limit, "coder-b"); t.later(second); await t.fail();
    await t.look();
    expect([await t.moved("coder-b"), await t.moved()]).toEqual([true, false]);
    t.later(29 * second); await t.look();
    expect(await t.moved()).toBe(false);
    t.later(second); await t.look();
    expect(await t.moved()).toBe(true);
  });

  it("stays while the backup's account is out or low, says so once, and looks again", async () => {
    const t = await setup();
    const reading = (remainingPct: number) => ({ fetchedAt: new Date(Date.now()).toISOString(), providers: [{ providerId: "opencode", status: "available", windows: [{ id: "w", remainingPct }] }] });
    t.usage.value = reading(6);
    await t.fail(); await t.look();
    t.later(5 * minute); t.usage.value = reading(6); await t.look();
    expect(await t.moved()).toBe(false);
    expect(await t.events()).toEqual([expect.objectContaining({ kind: "backup-not-used", memberId: "coder-a", percentLeft: 6 })]);
    expect(t.told).toEqual([]);
    t.later(5 * minute); t.usage.value = reading(60); await t.look();
    expect(await t.moved()).toBe(true);
  });

  it("checks the backup's account again for the second member", async () => {
    const t = await setup();
    const reading = (remainingPct: number) => { t.usage.value = { fetchedAt: new Date(Date.now()).toISOString(), providers: [{ providerId: "opencode", status: "available", windows: [{ id: "w", remainingPct }] }] }; };
    reading(60);
    await t.fail(); await t.fail(limit, "coder-b"); await t.look();
    t.later(minute); reading(9); await t.look();
    expect([await t.moved(), await t.moved("coder-b")]).toEqual([true, false]);
  });

  it("gives up after three sessions that Paseo did not create, also across a restart, and says so once", async () => {
    const t = await setup();
    t.at.create = () => { throw new Error("Paseo is full."); };
    await t.fail(); await t.look();
    t.later(minute - 1); await t.look();
    expect(t.creates).toHaveLength(1);
    t.later(1); t.restart(); await t.look();
    t.later(5 * minute - 1); await t.look();
    expect(t.creates).toHaveLength(2);
    t.later(1); await t.look();
    expect(t.told).toEqual([expect.stringContaining("did not start the backup session of coder-a in 3 tries")]);
    t.later(hour); await t.look();
    expect(t.creates).toHaveLength(3);
    expect(await t.moved()).toBe(false);
    expect((await t.outage())?.agentId).toBe((await t.bound()).agentId);
    // The button still works.
    t.at.create = undefined;
    const { agentId } = await t.bound();
    expect(await moveMember({ workspaceId: "wks", memberId: "coder-a", to: "backup", agentId, launch: { provider: "opencode", model: "m" } }, t.f.ctx)).toMatchObject({ status: "moved" });
  });

  it("after a return, switches again only for a new outage", async () => {
    const t = await setup();
    await t.fail(); await t.look();
    expect(await t.back()).toMatchObject({ status: "moved" });
    t.later(minute); await t.look();
    expect(await t.moved()).toBe(false);
    await t.fail(); await t.look();
    expect(await t.moved()).toBe(true);
    expect(t.creates).toHaveLength(3);
  });

  it("says once that it has switched a member, also while “continue” has to wait", async () => {
    const t = await setup();
    t.at.created = id => { t.agent(id).status = "running"; };
    await t.fail(); await t.look();
    await lookAtMoves(t.scope, t.f.ctx.paseo); await lookAtMoves(t.scope, t.f.ctx.paseo);
    expect([(await t.moves()).open.length, t.sends, t.told.length]).toEqual([1, [], 1]);
  });

  it("never switches a member that works on its backup", async () => {
    const t = await setup();
    await t.fail(); await t.look();
    await t.fail("The operation timed out"); t.later(50 * hour); await t.look();
    expect(t.creates).toHaveLength(1);
  });

  it("says both in one notice if the backup stopped and the primary's time is over, in either order", async () => {
    const both = "coder-a works on its backup, and the backup cannot work now either: network error. The waiting time of its primary is over. Select Switch back in the dashboard to return.";
    const t = await setup();
    await t.fail(); await t.look();
    await t.fail("The operation timed out");
    t.later(5 * hour); t.told.length = 0;
    await lookAtMoves(t.scope, t.f.ctx.paseo); await lookAtMoves(t.scope, t.f.ctx.paseo);
    expect(t.told).toEqual([both]);

    const u = await setup();
    await u.fail(); await u.look();
    u.later(5 * hour); await lookAtMoves(u.scope, u.f.ctx.paseo);
    u.told.length = 0;
    await u.fail("The operation timed out"); await lookAtMoves(u.scope, u.f.ctx.paseo);
    u.later(10 * second); await checkOutages(u.scope, u.f.ctx.paseo); await lookAtMoves(u.scope, u.f.ctx.paseo);
    expect(u.told).toEqual([both]);

    // The failure itself starts the look.
    const v = await setup();
    await v.fail(); await v.look();
    v.later(5 * hour); await lookAtMoves(v.scope, v.f.ctx.paseo);
    v.told.length = 0; clock.fast = true;
    await v.fail("The operation timed out");
    await vi.waitFor(() => expect(v.told).toContain(both), { timeout: 5_000 });
    expect(u.told.filter(text => text.includes("stopped"))).toEqual([]);
  });

  it("only says so while the kernel serves the Swarm", async () => {
    const t = await setup();
    await t.fail();
    fence.on = true;
    await t.look(); t.later(hour); await t.look();
    expect(t.creates).toEqual([]);
    expect(t.told).toEqual(["coder-a would switch to its backup now. That is not available while the swarm kernel manages this Swarm."]);
  });
});

describe("a stop in the middle of an automatic switch", () => {
  class Stop extends Error {}
  const steps: [string, (t: Setup) => void][] = [
    ["before the session exists", t => { t.at.create = () => { throw new Stop(); }; }],
    ["after the session was created", t => { t.at.created = () => { throw new Stop(); }; }],
    ["at the archive of the old session", t => { t.at.archive = () => { throw new Stop(); }; }],
    ["before “continue”", t => { t.at.send = () => { throw new Stop("connection lost"); }; }],
    ["after “continue”", t => { t.at.sent = () => { throw new Stop("connection lost"); }; }],
  ];
  it.each(steps)("%s: one session, at most one “continue”", async (_step, plant) => {
    const t = await setup();
    await t.fail();
    plant(t);
    await t.look();
    for (const key of Object.keys(t.at)) delete t.at[key as keyof typeof t.at];
    t.restart();
    for (let round = 0; round < 3; round++) { t.later(2 * minute); await lookAtMoves(t.scope, t.f.ctx.paseo); await t.look(); await drainTeamQueue(t.scope, t.f.ctx.paseo); }
    expect(await t.moved()).toBe(true);
    expect(t.live()).toBe(1);
    expect(t.sends.filter(({ id }) => id.startsWith(CONTINUE_ID)).length).toBeLessThanOrEqual(1);
    expect((await t.moves()).open).toEqual([]);
    expect((await t.events()).filter(event => event.kind === "member-moved")).toHaveLength(1);
  });
});

describe("the automatic switch for little remaining quota (REQ-1e)", () => {
  const low: When = { quota: { remainingAtMost: 10 } };
  const ready = async (when: When = low) => { const t = await setup({ when }); return { ...t, old: (await t.bound()).agentId }; };
  type Ready = Awaited<ReturnType<typeof ready>>;
  /** A turn ends and the plugin looks at once, with a reading that is not older. */
  const turn = async (t: Ready, windows: Record<string, [number, number]>, memberId = "coder-a") => {
    t.later(2 * minute); t.left(windows);
    await t.done(memberId); await t.look();
    return t.moved(memberId);
  };

  it("moves the member after a turn, without “continue”, and names the quota and its reset", async () => {
    const t = await ready();
    expect(await turn(t, { five: [11, 3] })).toBe(false);
    expect(await turn(t, { five: [8, 3], week: [40, 90] })).toBe(true);
    expect(t.sends).toEqual([]);
    expect(t.told).toEqual(["coder-a: the primary launch has 8% of its quota left (five limit). The plugin switched it to its backup launch. That quota resets in about 3 h 1 min. Then select Switch back in the dashboard."]);
    expect(await t.events()).toEqual([expect.objectContaining({ kind: "member-moved", to: "backup", automatic: true, percentLeft: 8, window: "five limit" })]);
    expect((await t.moves()).open).toEqual([]);
    const { members } = await readResearch({ workspaceId: "wks" }, t.f.ctx);
    expect(members.find(({ id }) => id === "coder-a")!.onBackup).toMatchObject({ retryAfterMs: 3 * hour + RESET_MARGIN_MS });
    t.later(3 * hour + RESET_MARGIN_MS);
    await lookAtMoves(t.scope, t.f.ctx.paseo);
    expect(t.told).toHaveLength(2);
    expect(t.told[1]).toContain("Select Switch back");
  });

  it("reuses the quota reading for the backup account in the same automatic move", async () => {
    const t = await ready();
    expect(await turn(t, { five: [8, 3] })).toBe(true);
    expect(t.usage.reads).toBe(1);
  });

  it("uses only the deciding reading even if the backup becomes low during session creation", async () => {
    const t = await ready();
    t.at.created = () => {
      t.later(2 * minute);
      t.left({ five: [8, 3] }, 5);
    };
    expect(await turn(t, { five: [8, 3] })).toBe(true);
    expect(t.usage.reads).toBe(1);
    expect((await t.moves()).windows).toEqual([
      { memberId: "coder-a", used: [expect.objectContaining({ provider: "claude", window: "five" })] },
    ]);
    expect(await t.events()).toEqual([
      expect.objectContaining({ kind: "member-moved", percentLeft: 8, window: "five limit" }),
    ]);
  });

  it("keeps the deciding windows and Feed entry if the usage list changes during creation", async () => {
    const t = await ready();
    t.at.created = () => {
      t.later(2 * minute);
      t.left({ five: [90, 3], week: [4, 90] });
    };
    expect(await turn(t, { five: [8, 3], week: [90, 90] })).toBe(true);
    expect(t.usage.reads).toBe(1);
    expect((await t.moves()).windows).toEqual([
      { memberId: "coder-a", used: [expect.objectContaining({ provider: "claude", window: "five" })] },
    ]);
    expect(await t.events()).toEqual([
      expect.objectContaining({ kind: "member-moved", percentLeft: 8, window: "five limit" }),
    ]);
  });

  it.each([
    ["the intent is older than fifteen minutes", 30, 15 * minute + 1],
    ["the deciding window reaches its reset", 0.1, 6 * minute],
  ])("drops an uncommitted quota move at recovery when %s", async (_case, resetHours, elapsed) => {
    const t = await ready();
    t.left({ five: [5, resetHours] });
    await t.done();
    await interrupted(t);
    const reads = t.usage.reads;
    t.later(elapsed);
    t.left({ five: [4, 30] });
    await lookAtMoves(t.scope, t.f.ctx.paseo);
    const book = await t.moves();
    expect(t.usage.reads).toBe(reads);
    expect([(await t.bound()).agentId, t.live(), book.open, book.windows, t.sends, await t.events()]).toEqual([t.old, 1, [], [], [], []]);
  });

  it("does not use a quota decision made under a condition that Apply has since replaced", async () => {
    const t = await ready();
    t.left({ five: [5, 3] });
    const stricter = t.build({ quota: { remainingAtMost: 4 } });
    let applied = false;
    await t.done();
    files.reading = async path => {
      if (!path.endsWith("/prompts/common.md")) return;
      files.reading = undefined;
      await applyResearch({ workspaceId: "wks", team: stricter, bindings: {} }, t.f.ctx);
      applied = true;
    };
    await t.look();
    expect(applied).toBe(true);
    expect((await t.bound()).appliedBackup?.when?.quota).toEqual({ remainingAtMost: 4 });
    expect((await t.bound()).agentId).toBe(t.old);
    expect(t.creates).toEqual([]);
    expect((await t.moves()).windows).toEqual([]);
  });

  it("leaves the quota windows unused if the deciding reading puts the backup below threshold", async () => {
    const t = await ready();
    t.left({ five: [8, 3], week: [6, 90] }, 5);
    await t.done();
    await t.look();
    expect(t.usage.reads).toBe(1);
    expect((await t.bound()).agentId).toBe(t.old);
    expect(t.creates).toEqual([]);
    expect((await t.moves()).windows).toEqual([]);
    expect(await t.events()).toEqual([
      expect.objectContaining({ kind: "backup-not-used", percentLeft: 5 }),
    ]);
  });

  it("honors the new reset of a window that became eligible again after its previous reset", async () => {
    const t = await ready();
    expect(await turn(t, { five: [8, 0.1] })).toBe(true);
    expect(await t.back()).toMatchObject({ status: "moved" });
    expect(await turn(t, { five: [8, 0.1] })).toBe(false);
    const { agentId } = await t.bound();
    t.later(5 * minute);
    t.left({ five: [5, 0.1] });
    await t.done();
    await interrupted(t);
    t.later(6 * minute);
    await lookAtMoves(t.scope, t.f.ctx.paseo);
    const book = await t.moves();
    expect((await t.bound()).agentId).toBe(agentId);
    expect([t.live(), book.open]).toEqual([1, []]);
  });

  it("recovers both deciding windows after the binding was written but the move record could not be read", async () => {
    const t = await ready();
    let interruptedAfterBinding = false;
    files.reading = async path => {
      if (!path.includes("/member-moves/") || interruptedAfterBinding || !await t.moved()) return;
      interruptedAfterBinding = true;
      throw new Error("The move record could not be read");
    };
    await turn(t, { five: [8, 3], week: [6, 90] });
    files.reading = undefined;
    expect(interruptedAfterBinding).toBe(true);
    const before = await t.moves();
    expect(before.windows).toEqual([]);
    expect(before.open).toHaveLength(1);
    expect(before.open[0]?.moved).toBeUndefined();
    const reserved = (await t.bound()).agentId;
    const reads = t.usage.reads;
    t.restart();
    t.left({ five: [90, 3], week: [90, 90] }, 5);
    await lookAtMoves(t.scope, t.f.ctx.paseo);
    await lookAtMoves(t.scope, t.f.ctx.paseo);
    const after = await t.moves();
    expect(after.open).toEqual([]);
    expect(after.windows).toEqual([{ memberId: "coder-a", used: [
      expect.objectContaining({ window: "five" }), expect.objectContaining({ window: "week" }),
    ] }]);
    expect((await t.bound()).agentId).toBe(reserved);
    expect(t.usage.reads).toBe(reads);
    expect(t.sends).toEqual([]);
  });

  it("starts exactly one turn for a later message", async () => {
    const t = await ready();
    await turn(t, { five: [8, 3] });
    await t.send("coder-a", "later");
    await drainTeamQueue(t.scope, t.f.ctx.paseo);
    expect(t.sends.map(({ agentId }) => agentId)).toEqual([(await t.bound()).agentId]);
    expect(t.got((await t.bound()).agentId)).toEqual(["later"]);
  });

  it("sends “continue” once when Paseo still held a message for the old session", async () => {
    const t = await ready();
    t.queues.set(t.old, [{ id: "q", text: "Lost", held: true, sender: { kind: "user" } }]);
    await turn(t, { five: [8, 3] });
    expect(t.got((await t.bound()).agentId)).toEqual(["continue"]);
    expect(t.sends[0]!.text).toContain("because its primary launch has 8% of its quota left (five limit). This is its backup launch.");
  });

  it("does nothing without a fresh reading, and when the member stopped, was used or is on its backup", async () => {
    const t = await ready();
    await t.done(); await t.look();
    t.later(2 * minute); t.left({ five: [5, 3] });
    await t.done(); t.input(t.old, "other"); await t.look();
    t.later(2 * minute); t.left({ five: [5, 3] });
    await t.done(); await t.fail(); await t.look();
    expect([await t.moved(), t.creates]).toEqual([false, []]);
    // What was cancelled stays so.
    const { reads } = t.usage;
    t.later(10 * minute); t.left({ five: [5, 3] }); await t.look();
    expect([t.creates, t.usage.reads]).toEqual([[], reads]);
  });

  it("asks for the usage at most every two minutes, also for two members, and looks again for a turn that ended in between", async () => {
    const t = await ready(), before = t.usage.reads;
    t.left({ five: [50, 3] });
    await t.done(); await t.done("coder-b"); await t.look();
    expect(t.usage.reads - before).toBe(1);
    t.later(minute); t.left({ five: [5, 3] });
    await t.done(); await t.look(); await t.look();
    expect([t.usage.reads - before, await t.moved()]).toEqual([1, false]);
    t.later(minute); await t.look();
    expect(await t.moved()).toBe(true);
  });

  it("waits for a busy session and tries again", async () => {
    const t = await ready();
    t.later(2 * minute); t.left({ five: [5, 3] });
    await t.done(); t.agent(t.old).status = "running"; await t.look();
    expect(await t.moved()).toBe(false);
    t.agent(t.old).status = "idle"; t.later(minute); await t.look();
    expect(await t.moved()).toBe(true);
  });

  it("does not move the member again after “Switch back” while a sliding window stays low, also after a switch by button", async () => {
    for (const button of [false, true]) {
      const t = await ready();
      if (button) await moveMember({ workspaceId: "wks", memberId: "coder-a", to: "backup", agentId: t.old, launch: t.team.members.find(({ id }) => id === "coder-a")!.backup!.launch, confirmed: true }, t.f.ctx);
      else await turn(t, { five: [5, 5] });
      expect(await t.moved()).toBe(true);
      expect(await t.back()).toMatchObject({ status: "moved" });
      for (let step = 0; step < 4; step++) expect(await turn(t, { five: [5, 5] })).toBe(false);
      expect(await turn(t, { five: [60, 5] })).toBe(false);
      expect(await turn(t, { five: [5, 5] })).toBe(true);
    }
  });

  it("switches once more when the week is empty after the return, and names the weekly reset", async () => {
    const t = await ready();
    expect(await turn(t, { five: [90, 3], week: [8, 90] })).toBe(true);
    t.left({ five: [90, 3], week: [8, 90] });
    await t.back();
    expect(await turn(t, { five: [90, 3], week: [4, 90] })).toBe(false);
    expect(await turn(t, { five: [90, 3], week: [0, 90] })).toBe(true);
    expect(t.told.at(-1)).toContain("0% of its quota left (week limit)");
    expect(t.sends.filter(({ agentId }) => agentId === t.creates.at(-1))).toEqual([]);
    t.left({ five: [90, 3], week: [0, 90] });
    await t.back();
    for (let step = 0; step < 3; step++) expect(await turn(t, { five: [90, 3], week: [0, 90] })).toBe(false);
  });

  it("switches when the first turn after the return uses up the rest, but not after a return at 0%", async () => {
    for (const [left, moved] of [[3, true], [0, false]] as const) {
      const t = await ready();
      await turn(t, { week: [8, 90] });
      t.left({ week: [left, 90] });
      await t.back();
      expect(await turn(t, { week: [0, 90] })).toBe(moved);
    }
  });

  it("takes the first reading after the return as the state of the return if the quota could not be read then", async () => {
    const t = await ready();
    await turn(t, { week: [8, 90] });
    t.usage.value = undefined;
    expect(await t.back()).toMatchObject({ status: "moved" });
    expect((await t.moves()).windows).toEqual([expect.not.objectContaining({ withQuota: expect.anything() })]);
    expect(await turn(t, { week: [0, 90] })).toBe(false);
    expect(await turn(t, { week: [0, 90] })).toBe(false);
  });

  it("keeps the used window if the member is busy when the week gets empty, and reads records without the new fields", async () => {
    const t = await ready();
    await turn(t, { week: [8, 90] });
    t.left({ week: [8, 90] });
    await t.back();
    await turn(t, { week: [8, 90] });
    const before = (await t.moves()).windows;
    expect(before).toEqual([{ memberId: "coder-a", used: [expect.not.objectContaining({ empty: expect.anything() })] }]);
    const { agentId } = await t.bound();
    t.later(2 * minute); t.left({ week: [0, 90] });
    await t.done(); t.agent(agentId).status = "running"; await t.look();
    expect([await t.moved(), (await t.moves()).windows]).toEqual([false, before]);
    t.agent(agentId).status = "idle"; t.later(minute); await t.look();
    expect(await t.moved()).toBe(true);
  });

  it("reads the quota once on Switch back and saves the windows that still had something left", async () => {
    const t = await ready();
    expect(await turn(t, { five: [90, 3], week: [8, 90] })).toBe(true);
    t.left({ five: [90, 3], week: [8, 90] });
    const before = t.usage.reads;
    expect(await t.back()).toMatchObject({ status: "moved" });
    expect(t.usage.reads - before).toBe(1);
    const saved = (await t.moves()).windows;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ memberId: "coder-a", returned: true, withQuota: ["five", "week"] });
    // The first turn after the return uses up the rest of the week: the member switches once more.
    expect(await turn(t, { five: [90, 3], week: [0, 90] })).toBe(true);
  });

  it("names the latest-reset window in the notice and Feed, and uses its reset for the backup state", async () => {
    const t = await ready();
    expect(await turn(t, { five: [3, 3], week: [4, 90] })).toBe(true);
    expect(t.told.at(-1)).toContain("4% of its quota left (week limit)");
    expect(t.told.at(-1)).toContain("resets in about 90 h");
    expect(await t.events()).toEqual([expect.objectContaining({ kind: "member-moved", percentLeft: 4, window: "week limit" })]);
    const { members } = await readResearch({ workspaceId: "wks" }, t.f.ctx);
    expect(members.find(({ id }) => id === "coder-a")!.onBackup).toMatchObject({ retryAfterMs: 90 * hour + RESET_MARGIN_MS });
  });
  it("names no time when the selected low window has none, and still names its own label and percentage", async () => {
    const t = await ready();
    t.later(2 * minute);
    const reset = new Date(Date.now() + 3 * hour).toISOString();
    t.usage.value = { fetchedAt: new Date().toISOString(), providers: [
      { providerId: "claude", status: "available", windows: [{ id: "five", label: "5-hour limit", remainingPct: 3, resetsAt: reset }, { id: "week", label: "Weekly", remainingPct: 9 }] },
      { providerId: "opencode", status: "available", windows: [{ id: "five", remainingPct: 90, resetsAt: reset }] }] };
    await t.done(); await t.look();
    expect(await t.moved()).toBe(true);
    expect(t.told.at(-1)).toContain("9% of its quota left (Weekly)");
    expect(t.told.at(-1)).not.toContain("resets in about");
    expect(await t.events()).toEqual([expect.objectContaining({ kind: "member-moved", percentLeft: 9, window: "Weekly" })]);
    const { members } = await readResearch({ workspaceId: "wks" }, t.f.ctx);
    expect(members.find(({ id }) => id === "coder-a")!.onBackup).not.toHaveProperty("retryAfterMs");
  });

  it("gives up a second switch that Paseo cannot create, and does not try again until the window recovers", async () => {
    const t = await ready();
    expect(await turn(t, { week: [8, 90] })).toBe(true);
    t.left({ week: [8, 90] });
    await t.back();
    expect(await turn(t, { week: [4, 90] })).toBe(false);
    t.at.create = () => { throw new Error("No"); };
    const created = t.creates.length;
    expect(await turn(t, { week: [0, 90] })).toBe(false);
    for (const wait of [minute, 5 * minute]) { t.later(wait - second); await t.look(); t.later(second); t.left({ week: [0, 90] }); await t.look(); }
    expect(t.creates.length - created).toBe(3);
    expect(await t.moved()).toBe(false);
    expect((await t.moves()).windows).toEqual([{ memberId: "coder-a", used: [expect.objectContaining({ window: "week", empty: true })] }]);
    t.at.create = undefined;
    expect(await turn(t, { week: [0, 90] })).toBe(false);
    expect(await t.moved()).toBe(false);
    expect(await turn(t, { week: [0, 90] })).toBe(false);
    expect(await turn(t, { week: [50, 90] })).toBe(false);
    expect(await turn(t, { week: [5, 90] })).toBe(true);
  });

  it("reads a move record written before empty and withQuota existed", async () => {
    const t = await ready();
    expect(await turn(t, { week: [8, 90] })).toBe(true);
    t.left({ week: [8, 90] });
    await t.back();
    const [{ home, file }] = await hostFiles("member-moves") as [{ home: string; file: string }];
    const saved = JSON.parse(await readFile(join(home, file), "utf8"));
    saved.windows = [{ memberId: "coder-a", returned: true, used: saved.windows[0].used.map(({ provider, window, resetsAt }: Record<string, unknown>) => ({ provider, window, resetsAt })) }];
    await writeFile(join(home, file), JSON.stringify(saved));
    expect((await t.moves()).windows).toEqual(saved.windows);
    // Without withQuota, the first reading after the return counts as the state at the return.
    expect(await turn(t, { week: [0, 90] })).toBe(false);
  });

  it("switches a member that came back with enough quota when that runs low later", async () => {
    const t = await ready();
    await moveMember({ workspaceId: "wks", memberId: "coder-a", to: "backup", agentId: t.old, launch: t.team.members.find(({ id }) => id === "coder-a")!.backup!.launch, confirmed: true }, t.f.ctx);
    await t.back();
    expect(await turn(t, { five: [60, 5] })).toBe(false);
    expect(await turn(t, { five: [5, 5] })).toBe(true);
  });

  it("switches for a condition that was added after the return", async () => {
    const t = await setup({ when: all }), t2 = { ...t, old: (await t.bound()).agentId };
    await t.fail(); await t.look(); await t.back();
    await applyResearch({ workspaceId: "wks", team: t.build(low), bindings: {} }, t.f.ctx);
    expect(await turn(t2, { five: [5, 5] })).toBe(true);
  });

  it("uses up every low window with one switch", async () => {
    const t = await ready();
    await turn(t, { five: [5, 2], week: [8, 90] });
    t.later(3 * hour);
    await t.back();
    expect(await turn(t, { five: [90, 5], week: [8, 87] })).toBe(false);
    expect(await turn(t, { five: [85, 5], week: [8, 87] })).toBe(false);
    expect(await turn(t, { five: [80, 5], week: [60, 87] })).toBe(false);
    expect(await turn(t, { five: [70, 5], week: [9, 87] })).toBe(true);
  });

  it("keeps a second member of the account on its primary when the first one has used the backup's quota", async () => {
    const t = await ready();
    t.later(2 * minute); t.left({ five: [5, 3] });
    await t.done(); t.later(second); t.left({ five: [5, 3] });
    await t.done("coder-b"); t.later(2 * minute); t.left({ five: [5, 3] });
    await t.look();
    expect([await t.moved(), await t.moved("coder-b")]).toEqual([true, false]);
    // The reading from before the first switch says nothing about the backup's account now.
    t.later(minute); t.left({ five: [5, 3] }, 6); await t.look();
    expect([await t.moved("coder-b"), (await t.events()).length]).toEqual([false, 1]);
    t.later(minute); await t.look();
    expect(await t.moved("coder-b")).toBe(false);
    expect((await t.events()).filter(({ memberId }) => memberId === "coder-b")).toEqual([expect.objectContaining({ kind: "backup-not-used", percentLeft: 6 })]);
    // An idle member asks nothing. It is said once for as long as the quota stays low, and the next turn asks again.
    const { reads } = t.usage;
    t.later(6 * minute); t.left({ five: [5, 3] }); await t.look();
    expect([await t.moved("coder-b"), t.usage.reads]).toEqual([false, reads]);
    t.later(2 * minute); t.left({ five: [4, 3] }, 6); await t.done("coder-b"); await t.look();
    expect((await t.events()).filter(({ kind }) => kind === "backup-not-used")).toHaveLength(1);
    expect(await turn(t, { five: [4, 3] }, "coder-b")).toBe(true);
  });

  it("puts nothing into force that was not applied, says so once, and switches once after Apply", async () => {
    const t = await ready();
    await writeFile(join(t.f.root, "prompts/common.md"), "Other rules\n");
    expect(await turn(t, { five: [5, 3] })).toBe(false);
    const { reads } = t.usage;
    t.later(5 * minute); await t.look();
    expect([t.usage.reads, t.creates, t.told]).toEqual([reads, [], [expect.stringContaining("if its quota is still low")]]);
    await applyResearch({ workspaceId: "wks", team: t.team, bindings: {} }, t.f.ctx);
    t.left({ five: [5, 3] }); await t.look(); await t.look();
    expect([await t.moved(), t.creates.length]).toEqual([true, 1]);
  });

  it("takes a prompt along that was applied during the turn", async () => {
    const t = await ready();
    t.agent(t.old).status = "running";
    await writeFile(join(t.f.root, "prompts/common.md"), "Other rules\n");
    await applyResearch({ workspaceId: "wks", team: t.team, bindings: {} }, t.f.ctx);
    t.agent(t.old).status = "idle";
    expect(await turn(t, { five: [5, 3] })).toBe(true);
    expect([t.creates.length, t.told.length]).toEqual([1, 1]);
  });

  it("gives up after three sessions that Paseo did not create, until the window recovers", async () => {
    const t = await ready();
    t.at.create = () => { throw new Error("No"); };
    await turn(t, { five: [5, 30] });
    for (const wait of [minute, 5 * minute]) { t.later(wait - second); await t.look(); t.later(second); t.left({ five: [5, 30] }); await t.look(); }
    expect(t.creates).toHaveLength(3);
    expect(t.told).toEqual([expect.stringContaining("does not try again for this quota window")]);
    t.at.create = undefined;
    expect(await turn(t, { five: [5, 30] })).toBe(false);
    await turn(t, { five: [50, 30] });
    expect(await turn(t, { five: [5, 30] })).toBe(true);
  });

  it("only says it once under the kernel", async () => {
    const t = await ready();
    fence.on = true;
    await turn(t, { five: [5, 3] }); await turn(t, { five: [4, 3] });
    expect([t.creates, t.told]).toEqual([[], [expect.stringContaining("not available while the swarm kernel")]]);
    await turn(t, { five: [50, 3] }); await turn(t, { five: [5, 3] });
    expect(t.told).toHaveLength(2);
  });

  it("keeps the used windows over a stop between the commit and its records", async () => {
    const t = await ready();
    t.at.archive = () => { throw new Error("Stopped"); };
    await turn(t, { five: [5, 30] });
    t.at.archive = undefined;
    t.restart(); await lookAtMoves(t.scope, t.f.ctx.paseo);
    expect((await t.moves()).windows).toEqual([{ memberId: "coder-a", used: [expect.objectContaining({ provider: "claude", window: "five" })] }]);
    expect(t.live()).toBe(1);
    await t.back();
    expect(await turn(t, { five: [5, 30] })).toBe(false);
  });

  it.each<[string, number, number, (t: Ready) => unknown, boolean]>([
    ["finishes after 15 minutes", 30, 15 * minute, () => {}, true],
    ["ends after 16 minutes", 30, 16 * minute, () => {}, false],
    ["ends after the reset of its window", 0.1, 10 * minute, () => {}, false],
    ["ends after a change of the condition that was not applied", 30, minute, t => t.edit({ quota: { remainingAtMost: 4 } }), false],
  ])("%s a move that was interrupted before its commit, and reads no usage", async (_what, reset, later, change, moves) => {
    const t = await ready();
    t.left({ five: [5, reset] }); await t.done();
    await interrupted(t);
    const { reads } = t.usage;
    t.later(later); t.left({ five: [90, 30] }, 2); await change(t);
    await lookAtMoves(t.scope, t.f.ctx.paseo);
    const { open, windows } = await t.moves();
    expect([open, await t.moved(), t.live(), windows.length, t.sends, t.usage.reads]).toEqual([[], moves, 1, moves ? 1 : 0, [], reads]);
  });

  it("refuses Apply while a move is open, so the condition that decided it cannot change", async () => {
    const t = await ready();
    t.left({ five: [5, 30] }); await t.done();
    await interrupted(t);
    const before = (await t.bound()).appliedBackup;
    await expect(applyResearch({ workspaceId: "wks", team: t.build({ quota: { remainingAtMost: 4 } }), bindings: {} }, t.f.ctx)).rejects.toThrow(/has not finished/);
    expect((await t.bound()).appliedBackup).toEqual(before);
    await lookAtMoves(t.scope, t.f.ctx.paseo);
    expect(await t.moved()).toBe(true);
  });

  it("finishes an interrupted move although a window that was used up earlier has reset meanwhile", async () => {
    const t = await ready();
    await turn(t, { week: [8, 0.5], five: [50, 3] });
    await t.back();
    expect(await turn(t, { week: [8, 0.5], five: [50, 3] })).toBe(false);
    t.later(20 * minute); t.left({ week: [8, 0.2], five: [5, 3] }); await t.done();
    await interrupted(t);
    t.later(13 * minute);
    await lookAtMoves(t.scope, t.f.ctx.paseo);
    expect(await t.moved()).toBe(true);
  });

  it("stays if the reading that shows little quota shows the same for the backup", async () => {
    const t = await ready();
    t.later(2 * minute); t.left({ five: [5, 3] }, 10); await t.done(); await t.look();
    expect([t.creates, t.usage.reads, (await t.moves()).windows]).toEqual([[], 1, []]);
    expect(await t.events()).toEqual([expect.objectContaining({ kind: "backup-not-used", percentLeft: 10 })]);
  });

  it("keeps the used windows over another move, also while a reading does not name them", async () => {
    const t = await ready({ ...all, ...low });
    await turn(t, { week: [8, 90] });
    await t.back();
    expect(await turn(t, { week: [8, 90] })).toBe(false);
    await t.fail(texts.signedOut); t.later(11 * minute); await t.look();
    expect(await t.moved()).toBe(true);
    await t.back();
    expect(await turn(t, { five: [50, 3] })).toBe(false);
    expect(await turn(t, { five: [50, 3], week: [8, 89] })).toBe(false);
  });

  it("acts only on an applied condition, and reads no usage without one", async () => {
    const t = await ready(all);
    await t.edit(low);
    const { reads } = t.usage;
    expect(await turn(t, { five: [5, 3] })).toBe(false);
    expect(t.usage.reads).toBe(reads);
  });

  it("asks by itself after a turn", async () => {
    const t = await ready();
    t.later(2 * minute); t.left({ five: [5, 3] }); clock.fast = true;
    await t.done();
    await vi.waitFor(async () => expect(await t.moved()).toBe(true), { timeout: 5_000 });
  });

  describe("when a reading does not count (F13)", () => {
    /** As Paseo gives it: one time for the whole list, the oldest of all accounts, also of one that the list does not name. */
    const listed = (t: Ready, age: number, { others = [] as object[], primary = "claude", windows = { five: [5, 3] } as Record<string, [number, number]> } = {}) => {
      t.left(windows);
      const { providers } = t.usage.value as { providers: { providerId: string }[] };
      t.usage.value = { fetchedAt: new Date(Date.now() - age).toISOString(), providers: [...providers.map(entry => entry.providerId === "claude" ? { ...entry, providerId: primary } : entry), ...others] };
    };
    const ends = async (t: Ready, memberId = "coder-a") => { await t.done(memberId); await t.look(); };
    const row = async (t: Ready, id = "coder-a") => (await readResearch({ workspaceId: "wks" }, t.f.ctx)).members.find(member => member.id === id)!.quotaGap;
    const apply = (t: Ready, team = t.team) => applyResearch({ workspaceId: "wks", team, bindings: {} }, t.f.ctx);
    /** A list that came and does not name the primary's account. */
    const without = (t: Ready) => { t.left({}); t.usage.value = { ...t.usage.value as object, providers: [old] }; };
    const settled = () => new Promise(resolve => setTimeout(resolve, 20));
    const old = { providerId: "antigravity", status: "available", windows: [{ id: "g", label: "G", remainingPct: 70 }] };

    it.each([["named in the list", [old]], ["missing from the list", []]])("switches although another account was read 10 hours ago, %s", async (_what, others) => {
      const t = await ready();
      t.later(2 * minute); listed(t, 10 * hour, { others });
      await ends(t);
      expect([await t.moved(), t.usage.reads, await row(t)]).toEqual([true, 1, undefined]);
    });

    it("reads once more about 6 minutes after the turn, then says so in the dashboard, and does not ask again", async () => {
      const t = await ready(), gone = { five: [5, 3], week: [40, -0.1] } as Record<string, [number, number]>;
      t.later(2 * minute); listed(t, 0, { windows: gone });
      await ends(t);
      expect([await t.moved(), t.usage.reads, await row(t)]).toEqual([false, 1, undefined]);
      t.later(6 * minute - 1); await t.look();
      expect([t.usage.reads, await row(t)]).toEqual([1, undefined]);
      t.later(1); await t.look();
      expect([t.usage.reads, await row(t), await row(t, "coder-b"), await row(t, "lead")]).toEqual([2, "old", "old", undefined]);
      for (let round = 0; round < 3; round++) { t.later(hour); await t.look(); await row(t); }
      expect([t.usage.reads, await t.moved(), t.told]).toEqual([2, false, []]);
      // The next turn that gets a reading takes the notice away.
      expect(await turn(t, { five: [50, 3] })).toBe(false);
      expect(await row(t)).toBeUndefined();
    });

    it("switches with the second reading, and then reads nothing more", async () => {
      const t = await ready();
      t.later(2 * minute); t.usage.value = undefined;
      await ends(t);
      t.later(6 * minute); t.left({ five: [5, 3] }); await t.look();
      expect([await t.moved(), t.usage.reads, t.creates.length, await row(t)]).toEqual([true, 2, 1, undefined]);
    });

    it("looks for the second reading by itself", async () => {
      const t = await ready();
      t.later(2 * minute);
      await ends(t);
      expect([...clock.planned.values()].at(-1)).toBe(6 * minute);
    });

    it.each<[string, (t: Ready) => unknown]>([["was used", t => t.input(t.old, "other")], ["runs", t => { t.agent(t.old).status = "running"; }]])("does not read again for a session that %s since", async (_what, change) => {
      const t = await ready();
      t.later(2 * minute);
      await ends(t);
      await change(t);
      t.later(6 * minute); t.left({ five: [5, 3] }); await t.look(); await t.look();
      expect([await t.moved(), t.usage.reads, await row(t)]).toEqual([false, 1, undefined]);
    });

    it("also says so for a member with one short turn after the other", async () => {
      const t = await ready();
      for (let round = 0; round < 4; round++) { t.later(2 * minute); await ends(t); }
      expect(await row(t)).toBe("none");
    });

    it.each([["1 minute", minute, [true, undefined]], ["16 minutes", 16 * minute, [false, "byHand"]]])("follows the strict rule for an account that Paseo may read only by hand: a list of %s", async (_what, age, expected) => {
      const setting = await setup({ when: low, primary: "agy" }), t = { ...setting, old: (await setting.bound()).agentId };
      t.later(2 * minute); listed(t, age, { primary: "agy" });
      await ends(t);
      t.later(6 * minute); if (!await t.moved()) listed(t, age, { primary: "agy" });
      await t.look();
      expect([await t.moved(), await row(t)]).toEqual(expected);
    });

    it("says so at once after Apply, and neither switches nor reads for a dashboard", async () => {
      const t = await ready();
      await row(t);
      expect(t.usage.reads).toBe(0);
      without(t);
      await apply(t);
      await vi.waitFor(async () => expect(await row(t)).toBe("none"));
      expect(t.usage.reads).toBe(1);
      t.later(2 * minute); t.left({ five: [5, 3] });
      await apply(t);
      await vi.waitFor(async () => expect(await row(t)).toBeUndefined());
      await t.look();
      expect([t.usage.reads, await t.moved()]).toEqual([2, false]);
    });

    it("says nothing after Apply when no list came, and only after the next turn and its second look", async () => {
      const t = await ready();
      await apply(t); await settled();
      expect([t.usage.reads, await row(t)]).toEqual([1, undefined]);
      t.later(10 * minute);
      await ends(t);
      expect(await row(t)).toBeUndefined();
      t.later(6 * minute); await t.look();
      expect([t.usage.reads, await row(t)]).toEqual([3, "none"]);
      // A missing list takes nothing back either.
      t.later(2 * minute); await apply(t); await settled();
      expect(await row(t)).toBe("none");
    });

    it("reads nothing at Apply without a condition for quota", async () => {
      const t = await ready(all);
      await apply(t); await settled();
      expect(t.usage.reads).toBe(0);
    });

    it("says nothing where the condition would not act: changed conditions, the kernel, the backup", async () => {
      const t = await ready();
      without(t);
      await apply(t);
      await vi.waitFor(async () => expect(await row(t)).toBe("none"));
      await t.edit({ quota: { remainingAtMost: 20 } });
      expect(await row(t)).toBeUndefined();
      await t.edit(low);
      expect(await row(t)).toBe("none");
      fence.on = true;
      expect(await row(t)).toBeUndefined();
      fence.on = false;
      await moveMember({ workspaceId: "wks", memberId: "coder-a", to: "backup", agentId: t.old, launch: t.team.members.find(({ id }) => id === "coder-a")!.backup!.launch, confirmed: true }, t.f.ctx);
      // Also if a condition of another member finds no reading of the account that the backup uses.
      noteQuotaGap("opencode", "old");
      expect([await t.moved(), await row(t), await row(t, "coder-b")]).toEqual([true, undefined, "none"]);
    });

    it("does not use a reading after a turn that comes after a stop of the plugin", async () => {
      const t = await ready();
      t.later(2 * minute); t.left({ five: [5, 3] });
      const { value } = t.usage;
      let answer: (() => void) | undefined;
      Object.assign(t.f.ctx.paseo.providers, { listUsage: () => new Promise(resolve => { answer = () => resolve(value); }) });
      await t.done();
      const looking = t.look();
      await vi.waitFor(() => expect(answer).toBeDefined());
      t.restart(); answer!();
      await looking;
      expect([await t.moved(), t.creates]).toEqual([false, []]);
    });

    it("forgets everything at a stop of the plugin, also an answer that comes after it", async () => {
      const t = await ready();
      t.later(2 * minute);
      await ends(t);
      t.restart();
      t.later(6 * minute); await t.look();
      expect([t.usage.reads, await row(t)]).toEqual([1, undefined]);
      let answer = () => {};
      Object.assign(t.f.ctx.paseo.providers, { listUsage: () => new Promise(resolve => { answer = () => resolve({ fetchedAt: new Date().toISOString(), providers: [old] }); }) });
      await apply(t); await settled();
      t.restart(); answer(); await settled();
      expect(await row(t)).toBeUndefined();
      await apply(t); await settled(); answer();
      await vi.waitFor(async () => expect(await row(t)).toBe("none"));
      t.restart();
      expect(await row(t)).toBeUndefined();
    });

    it("drops a late successful answer after a stop with no switch and no row", async () => {
      const t = await ready();
      t.later(2 * minute); t.left({ five: [5, 3] });
      const { value } = t.usage;
      let answer: (() => void) | undefined;
      Object.assign(t.f.ctx.paseo.providers, { listUsage: () => new Promise(resolve => { answer = () => resolve(value); }) });
      await t.done();
      const looking = t.look();
      await vi.waitFor(() => expect(answer).toBeDefined());
      t.restart(); answer!();
      await looking;
      expect([await t.moved(), t.creates, await row(t)]).toEqual([false, [], undefined]);
    });

    it("stops retrying after a usable reading that is not low, without a row", async () => {
      const t = await ready();
      t.later(2 * minute);
      await ends(t);
      expect([t.usage.reads, await row(t)]).toEqual([1, undefined]);
      t.later(6 * minute); t.left({ five: [50, 3] }); await t.look();
      expect([t.usage.reads, await t.moved(), await row(t)]).toEqual([2, false, undefined]);
      t.later(hour); await t.look();
      expect([t.usage.reads, await row(t)]).toEqual([2, undefined]);
    });

    it("takes the row away when Apply removes the quota condition, without another reading", async () => {
      const t = await ready();
      t.left({});
      await apply(t);
      await vi.waitFor(async () => expect(await row(t)).toBe("none"));
      const reads = t.usage.reads;
      await apply(t, t.build({ failure: { usageLimitOver: "2h" } }));
      await settled();
      expect([await row(t), t.usage.reads]).toEqual([undefined, reads]);
    });

    it("records nothing after Apply when Paseo gives no list, then reports after the next turn and its second look", async () => {
      const t = await ready();
      Object.assign(t.f.ctx.paseo.providers, { listUsage: async () => { throw new Error("Usage is off"); } });
      await apply(t); await settled(); await settled();
      expect(await row(t)).toBeUndefined();
      t.later(10 * minute); await t.done(); await t.look();
      expect(await row(t)).toBeUndefined();
      t.later(6 * minute); await t.look();
      expect(await row(t)).toBe("none");
    });

    it("keeps an existing row when a later Apply gets no list, and clears it with a list that counts", async () => {
      const t = await ready();
      t.left({});
      await apply(t);
      await vi.waitFor(async () => expect(await row(t)).toBe("none"));
      t.later(3 * minute);
      const original = t.f.ctx.paseo.providers.listUsage;
      Object.assign(t.f.ctx.paseo.providers, { listUsage: async () => { throw new Error("Usage is off"); } });
      await apply(t); await settled();
      expect(await row(t)).toBe("none");
      Object.assign(t.f.ctx.paseo.providers, { listUsage: original });
      t.later(2 * minute); t.left({ five: [50, 3] });
      await apply(t);
      await vi.waitFor(async () => expect(await row(t)).toBeUndefined());
    });
  });
});
