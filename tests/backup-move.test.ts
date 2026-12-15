import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { parse, stringify } from "yaml";
import { lookAtMoves, moveMember, registerMoves, resumeMoves } from "../server/backup-move";
import { hostFiles } from "../server/generated-layer";
import { openMoves } from "../server/member-moves";
import { confirmMemberPromotion, previewMemberPromotion } from "../server/member-promotion";
import { openOutages, recordTurn, registerOutages } from "../server/member-outage";
import { createSwarmModelGuideTool, createSwarmProposeModelGuideTool } from "../server/model-guide";
import { openMessageOutbox } from "../server/provider-queue";
import { applyResearch, readResearch, resetResearchMember } from "../server/research-team";
import { createSpawnMemberTool, createTerminateMemberTool } from "../server/swarm-spawn";
import { livePolicyProjection } from "../server/shadow/policy";
import { deleteTeam } from "../server/team-delete";
import { ensureTeamStorage, teamSessionEnvironment } from "../server/team-environment";
import { createTeamSendMessageTool, drainTeamQueue, readTeamFeed, registerConcurrencyHooks, withMessagingStopped } from "../server/team-messenger";
import { readResearchRuntime } from "../server/team-runtime";
import { CONTINUE_ID } from "../shared/member-outage";
import { MEMBER_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const minute = 60_000, start = Date.parse("2026-12-14T02:00:00Z");
const limit = "You've hit your 5-hour limit · resets 11:10pm (America/Phoenix) · out of usage credits";
const reset = Date.parse("2026-12-14T06:11:00Z") - start;
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

/** The server takes its timers from Node, out of reach of fake timers. “fast” makes every wait short. */
const clock = vi.hoisted(() => ({ fast: false }));
vi.mock("node:timers", async importOriginal => {
  const timers = await importOriginal<typeof import("node:timers")>();
  return { ...timers, setTimeout: (work: () => void, ms: number) => timers.setTimeout(work, clock.fast ? Math.min(ms, 5) : ms) };
});
const fence = vi.hoisted(() => ({ on: false }));
vi.mock("../server/shadow/native-guard", async original => {
  const actual = await original<typeof import("../server/shadow/native-guard")>();
  return { ...actual, nativeFence: async () => fence.on ? new Error("Fixture fence") : undefined,
    assertNativeOwned: async () => { if (fence.on) throw new Error("Fixture fence"); } };
});

const backup = { launch: { provider: "opencode", model: "m" } };
class Stop extends Error { constructor() { super("The plugin stopped here."); } }

/** Paseo with timelines, queues and background work. The plugin's timers are not used: `look` is what they would call. */
async function setup({ perProvider, other = "claude", grants }: { perProvider?: Record<string, number>; other?: string; grants?: unknown[] } = {}) {
  fence.on = false;
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-move-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  f.setProvidersSnapshot({ entries: ["claude", "opencode"].map(provider => ({ provider, enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "M", isSelectable: true }] })) });
  const team = { ...teamFixture(), ...(perProvider && { concurrency: { perProvider } }) };
  for (const member of team.members) member.launchSnapshot = { ...member.launchSnapshot, provider: "claude", model: "m" };
  team.members.find(member => member.id === "coder-b")!.launchSnapshot.provider = other;
  if (grants) team.roles.find(role => role.id === team.members.find(member => member.id === "coder-a")!.roleId)!.grants = grants as never;
  const coder = team.members.find(member => member.id === "coder-a")! as (typeof team.members)[number] & { backup?: typeof backup };
  coder.backup = backup;
  const applied = () => applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  await applied();
  const usage = { value: undefined as unknown };
  Object.assign(f.ctx.paseo.providers, { listUsage: async () => { if (!usage.value) throw new Error("Usage is off on this host."); return usage.value; } });
  const told: string[] = [];
  const notifications = { send: async ({ body }: { body: string }) => { told.push(body); return { status: "sent" }; } };
  const stops = [registerOutages({ notifications } as never), registerConcurrencyHooks({ notifications, addHook: () => () => {} } as never), registerMoves({ notifications } as never)];
  onTestFinished(async () => {
    stops.forEach(stop => stop());
    // A delivery that a timer has started may still write. It ends before this gets its locks.
    await withMessagingStopped(scope, async () => {});
    await rm(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    await f.cleanup(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); });
  const scope = { root: await realpath(f.root), projectId: f.projects[0]!.id, workspaceId: "wks", teamId: team.id };
  const queues = new Map<string, { id: string; text: string; held?: boolean; sender?: object }[]>(), timelines = new Map<string, unknown[]>();
  const sends: { agentId: string; text: string; id: string }[] = [];
  /** Throw `Stop` at a step to end the plugin there. `after` runs when Paseo has already done it. */
  const at: Partial<Record<"create" | "created" | "archive" | "archived" | "send" | "sent", (agentId: string) => unknown>> = {};
  let sequence = 0;
  const input = (agentId: string, text = "x") => {
    timelines.set(agentId, [...timelines.get(agentId) ?? [], { item: { type: "user_message", text }, seqStart: ++sequence, turnId: `t${sequence}` }]);
  };
  const { ref } = f.ctx.paseo.agents, workspaceRef = f.ctx.paseo.workspaces.ref;
  Object.assign(f.ctx.paseo.providers, { diagnostic: async () => ({ diagnostic: "" }) });
  f.ctx.paseo.agents.ref = ((id: string) => ({ ...ref(id), commands: async () => ({ commands: [], error: null }), reload: async () => null,
    queue: { list: async () => ({ items: queues.get(id) ?? [] }) },
    timeline: { append: async () => ({ seq: 1, epoch: "e" }), refetch: async () => ({ entries: timelines.get(id) ?? [] }) },
    archive: async () => { await at.archive?.(id); const result = await ref(id).archive(); await at.archived?.(id); return result; },
    send: async (text: string, options: { messageId: string }) => { await at.send?.(id); sends.push({ agentId: id, text, id: options.messageId }); input(id, text); await at.sent?.(id); },
  })) as never;
  f.ctx.paseo.workspaces.ref = ((id: string) => { const handle = workspaceRef(id); return { ...handle, agents: { ...handle.agents,
    create: async (options: { agentId: string }) => { await at.create?.(options.agentId); const result = await handle.agents.create(options as never);
      const { id, labels, provider } = f.agents.find(entry => entry.id === result.id)!;
      await teamSessionEnvironment({ request: { agentId: id, workspaceId: "wks", cwd: f.root, provider, purpose: "interactive", reason: "create", title: id, background: false, labels, metadata: {}, tools: [], mcpServers: {}, env: {} } } as never, f.ctx);
      await at.created?.(options.agentId); return result; } } }; }) as never;
  const bound = async (memberId = "coder-a") => (await readResearchRuntime(scope.root, team.id))!.members.find(member => member.id === memberId)!;
  const agent = (id: string) => f.agents.find(entry => entry.id === id)!;
  const messenger = async (memberId: string, agentId?: string) => {
    const senderAgentId = agentId ?? (await bound(memberId)).agentId;
    return { tool: createTeamSendMessageTool({ projectRoot: scope.root, projectId: scope.projectId, projectName: "P", workspaceId: "wks", teamId: team.id,
      senderMemberId: memberId, senderAgentId, paseo: f.ctx.paseo, ensureStorage: ensureTeamStorage }), context: { agent: { id: senderAgentId, workspaceId: "wks" } } as never };
  };
  return { f, home, team, scope, usage, told, queues, sends, at, input, bound, agent, applied,
    move: async (to: "backup" | "primary" = "backup", more: { agentId?: string; launch?: typeof backup.launch; confirmed?: boolean } = {}) =>
      moveMember({ workspaceId: "wks", memberId: "coder-a", to, agentId: (await bound()).agentId, launch: to === "backup" ? backup.launch : coder.launchSnapshot, ...more }, f.ctx),
    look: () => lookAtMoves(scope, f.ctx.paseo),
    drain: () => drainTeamQueue(scope, f.ctx.paseo),
    fail: async (message = limit, memberId = "coder-a") => {
      const { agentId } = await bound(memberId);
      input(agentId);
      await recordTurn(scope, f.ctx.paseo, { agentId, memberId, provider: agent(agentId).provider, turnId: `turn-${++sequence}`, outcome: { kind: "failed", error: { message } } as never });
    },
    send: async (to: string, summary: string, from = "lead", agentId?: string) => {
      const { tool, context } = await messenger(from, agentId);
      return await tool.execute({ toMemberId: to, threadId: "t", summary, body: "B" }, context) as { text: string; isError?: boolean; structuredContent?: { deliveryStatus: string } };
    },
    items: async () => (await openMessageOutbox(scope)).items,
    moves: () => openMoves(scope),
    state: async () => (await readResearch({ workspaceId: "wks" }, f.ctx)).members.find(member => member.id === "coder-a")!,
    live: () => f.agents.filter(entry => entry.labels[MEMBER_LABEL] === "coder-a" && !entry.archivedAt).map(entry => entry.id),
    /** What each session got, "continue" by its name. */
    got: (agentId: string) => sends.filter(send => send.agentId === agentId).map(({ id, text }) => id.startsWith(CONTINUE_ID) ? "continue" : /Summary: (.*)/.exec(text)![1]),
    events: async () => ((await readTeamFeed({ workspaceId: "wks" }, f.ctx)).events ?? []).filter(event => event.kind === "member-moved"),
    later: (ms: number) => { vi.setSystemTime(Date.now() + ms); },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;
type Session = ReturnType<Setup["agent"]>;

it("moves a member that stopped to a new session of its backup, and back", async () => {
  const t = await setup();
  const before = await t.bound(), old = before.agentId;
  t.input(old, "the task");
  await t.fail();
  expect(await t.move()).toEqual({ status: "moved", agentId: expect.any(String), continued: true });
  const now = await t.bound();
  expect(now).toMatchObject({ onBackup: { since: new Date(start).toISOString() }, appliedLaunch: backup.launch });
  expect(now.agentId).not.toBe(old);
  expect(t.agent(now.agentId)).toMatchObject({ provider: "opencode", labels: t.agent(old).labels[MEMBER_LABEL] ? expect.objectContaining({ [MEMBER_LABEL]: "coder-a" }) : {} });
  expect(t.live()).toEqual([now.agentId]);
  expect(t.got(now.agentId)).toEqual(["continue"]);
  const path = /(\.agents\S+\.md)/.exec(t.sends[0]!.text)![1]!;
  expect(await readFile(join(t.f.root, path), "utf8")).toContain("the task");
  expect((await openOutages(t.scope)).find("coder-a")).toBeUndefined();
  expect(await t.state()).toMatchObject({ pending: false, settingsChanged: false, onBackup: { reason: "usage_limit", retryAfterMs: reset } });
  expect(await t.events()).toMatchObject([{ to: "backup", reason: "usage_limit", agentId: now.agentId }]);

  // An Apply leaves it there, and the definition keeps its primary launch.
  const creates = t.f.creates.length;
  await t.applied();
  expect((await t.bound()).agentId).toBe(now.agentId);
  expect(t.f.creates).toHaveLength(creates);

  // The waiting time of the primary is not over, so the user has to agree.
  expect(await t.move("primary")).toEqual({ status: "confirm", provider: "claude", reason: "usage_limit", retryAfterMs: reset });
  t.later(reset);
  await t.look();
  await t.look();
  expect(t.told).toEqual([expect.stringContaining("Select Switch back")]);
  expect(await t.move("primary")).toMatchObject({ status: "moved", continued: true });
  expect(await t.bound()).not.toHaveProperty("onBackup");
  expect(await t.state()).not.toHaveProperty("onBackup");
  expect(t.agent((await t.bound()).agentId).provider).toBe("claude");
  expect(t.live()).toHaveLength(1);
  expect((await t.moves())).toMatchObject({ open: [], leftover: [], away: [] });
});

describe("the messages of a moved member", () => {
  it("follow it if they still wait, in order and after “continue”, and no other one is sent again", async () => {
    const t = await setup();
    await t.send("coder-a", "before");
    await t.fail();
    expect((await t.send("coder-a", "one")).structuredContent!.deliveryStatus).toBe("queued");
    expect((await t.send("coder-a", "two")).structuredContent!.deliveryStatus).toBe("queued");
    await t.fail(limit, "coder-b");
    await t.send("coder-b", "from it", "coder-a");
    await t.send("coder-b", "unrelated");
    const ids = (await t.items()).map(item => item.message.deliveryId), old = (await t.bound()).agentId, other = (await t.bound("coder-b")).agentId;
    expect(await t.move()).toMatchObject({ status: "moved" });
    const { agentId } = await t.bound();
    const items = await t.items();
    expect(items.map(item => item.message.deliveryId)).toEqual(ids);
    expect(items.filter(item => item.message.toMemberId === "coder-a").map(item => [item.message.toAgentId, item.provider, item.hold?.remainingMs])).toEqual([[agentId, "opencode", undefined], [agentId, "opencode", undefined]]);
    expect(items.filter(item => item.message.toMemberId === "coder-b").map(item => [item.message.fromAgentId === agentId, item.message.toAgentId, item.provider])).toEqual([[true, other, "claude"], [false, other, "claude"]]);
    t.later(minute);
    await t.drain();
    expect(t.got(agentId)).toEqual(["continue", "one", "two"]);
    expect(t.got(old)).toEqual(["before"]);
    expect((await t.items()).map(item => item.status)).toEqual(["delivered", "delivered", "queued", "queued"]);
  });

  it("stay where they are if their delivery is not certain", async () => {
    const t = await setup();
    await t.fail();
    await t.send("coder-a", "one");
    const outbox = await openMessageOutbox(t.scope), old = (await t.bound()).agentId;
    outbox.items[0]!.status = "uncertain";
    await outbox.save();
    await t.move();
    expect((await t.items())[0]).toMatchObject({ status: "uncertain", provider: "claude", message: { toAgentId: old } });
    t.later(minute);
    await t.drain();
    expect(t.got((await t.bound()).agentId)).toEqual(["continue"]);
  });

  it("are in the handoff file if Paseo held them in the old session", async () => {
    const t = await setup();
    const lead = (await t.bound("lead")).agentId;
    t.queues.set((await t.bound()).agentId, [{ id: "q", text: "Please also check the docs.", held: true, sender: { kind: "agent_message", agentId: lead } },
      { id: "r", text: "And the tests.", held: true, sender: { kind: "user" } }]);
    expect(await t.move()).toMatchObject({ status: "moved", unhandled: 2 });
    const path = /(\.agents\S+\.md)/.exec(t.sends[0]!.text)![1]!;
    expect(await readFile(join(t.f.root, path), "utf8")).toMatch(/may not have been handled[^]*### From lead\n\nPlease also check the docs\.\n\n### From the user\n\nAnd the tests\./);
    expect(t.sends).toHaveLength(1);
    expect(t.sends[0]!.text).toContain("2 message(s) that may not have been handled");
    expect(await t.events()).toMatchObject([{ unhandled: 2 }]);
  });

  it("stop the move if another one arrives in Paseo's queue after the handoff file was written", async () => {
    const t = await setup(), old = (await t.bound()).agentId;
    t.at.created = () => { t.queues.set(old, [{ id: "q", text: "late", held: true, sender: { kind: "user" } }]); };
    expect(await t.move()).toEqual({ status: "refused", reason: "changed" });
    expect((await t.bound()).agentId).toBe(old);
  });
});

describe("the move is refused and changes nothing", () => {
  const unchanged = async (t: Setup, act: () => Promise<unknown>) => {
    const runtime = await t.bound(), live = t.live();
    const answer = await act();
    expect(await t.bound()).toEqual(runtime);
    expect(t.live()).toEqual(live);
    expect(t.sends).toEqual([]);
    expect((await t.moves()).open).toEqual([]);
    return answer;
  };
  it("while the session works, waits for an answer or runs something in the background", async () => {
    const t = await setup(), session = t.agent((await t.bound()).agentId) as unknown as Record<string, unknown>;
    for (const [change, reason] of [[{ status: "running" }, "running"], [{ attentionReason: "permission" }, "running"], [{ backgroundWork: { count: 1 } }, "background"]] as const) {
      const keep = { status: session.status, attentionReason: undefined, backgroundWork: undefined };
      Object.assign(session, change);
      expect(await unchanged(t, () => t.move())).toEqual({ status: "refused", reason });
      Object.assign(session, keep);
    }
    t.queues.set((await t.bound()).agentId, [{ id: "q", text: "next" }]);
    expect(await unchanged(t, () => t.move())).toEqual({ status: "refused", reason: "running" });
    expect(t.f.creates).toHaveLength(t.team.members.length);
  });
  it("for a session that is not the member's any more, and in the direction that it already has", async () => {
    const t = await setup();
    expect(await unchanged(t, () => t.move("backup", { agentId: "other" }))).toEqual({ status: "refused", reason: "changed" });
    expect(await unchanged(t, () => t.move("primary"))).toEqual({ status: "refused", reason: "changed" });
  });
  it("to a launch that the user has not seen", async () => {
    const t = await setup(), seen = { ...backup.launch };
    const coder = t.team.members.find(member => member.id === "coder-a") as { backup?: { launch: object } };
    coder.backup = { launch: { ...seen, modeId: "auto" } };
    await t.applied();
    expect(await unchanged(t, () => t.move("backup", { launch: seen }))).toEqual({ status: "refused", reason: "changed" });
  });
  it("under the kernel", async () => {
    const t = await setup();
    fence.on = true;
    expect(await unchanged(t, () => t.move())).toEqual({ status: "refused", reason: "kernel" });
  });
  it("without a backup", async () => {
    const t = await setup();
    delete (t.team.members.find(member => member.id === "coder-a") as { backup?: unknown }).backup;
    await t.applied();
    await expect(unchanged(t, () => t.move())).rejects.toThrow("has no backup launch");
  });
  it("if the old session is used while the new one starts", async () => {
    const t = await setup();
    const old = (await t.bound()).agentId;
    t.at.created = () => { t.input(old, "the user writes"); };
    expect(await unchanged(t, () => t.move())).toEqual({ status: "refused", reason: "changed" });
    t.at.created = () => { t.agent(old).status = "running"; };
    expect(await unchanged(t, () => t.move())).toEqual({ status: "refused", reason: "running" });
  });
  it("if Paseo does not create the session", async () => {
    const t = await setup();
    t.at.create = () => { throw new Error("no such model"); };
    await expect(unchanged(t, () => t.move())).rejects.toThrow("no such model");
  });
});

it("asks first if the backup's account is out or low, and goes on only with the user's word", async () => {
  const t = await setup();
  const reading = (remainingPct: number, fetchedAt = start) => ({ fetchedAt: new Date(fetchedAt).toISOString(), providers: [{ providerId: "opencode", status: "available", windows: [{ remainingPct }] }] });
  t.usage.value = reading(10);
  expect(await t.move()).toEqual({ status: "confirm", provider: "opencode", percentLeft: 10 });
  expect(t.live()).toHaveLength(1);
  t.usage.value = reading(0, start - 16 * minute);
  expect(await t.move("backup")).toMatchObject({ status: "moved" });

  const u = await setup();
  u.usage.value = reading(3);
  expect(await u.move("backup", { confirmed: true })).toMatchObject({ status: "moved" });
  const v = await setup();
  v.usage.value = reading(11);
  expect(await v.move()).toMatchObject({ status: "moved" });
});

it("keeps the record of the applied backup through a move and the return", async () => {
  const t = await setup();
  expect((await t.bound()).appliedBackup).toEqual(backup);
  await t.move();
  expect(await t.bound()).toMatchObject({ onBackup: {}, appliedBackup: backup });
  await t.move("primary");
  expect((await t.bound()).appliedBackup).toEqual(backup);
  // Also if the file has other conditions by then: the move does not confirm them.
  const path = join(t.f.root, (await readResearch({ workspaceId: "wks" }, t.f.ctx)).file!), text = await readFile(path, "utf8");
  const changed = parse(text) as { members: Array<{ id: string; backup?: object }> };
  const member = changed.members.find(member => member.id === "coder-a")!;
  member.backup = { ...member.backup, when: { failure: { usageLimitOver: "1m" } } };
  await writeFile(path, stringify(changed));
  for (const to of ["backup", "primary"] as const) {
    expect(await t.move(to)).toMatchObject({ status: "moved" });
    expect((await t.bound()).appliedBackup).toEqual(backup);
    expect((await readResearch({ workspaceId: "wks" }, t.f.ctx)).members.find(member => member.id === "coder-a")).toMatchObject({ conditionsNotApplied: true });
  }
});

it("starts only one move for two clicks at the same time", async () => {
  const t = await setup();
  const { agentId } = await t.bound(), creates = t.f.creates.length;
  const answers = await Promise.all([t.move("backup", { agentId }), t.move("backup", { agentId })]);
  expect(answers.map(answer => answer.status).sort()).toEqual(["moved", "refused"]);
  expect(t.f.creates).toHaveLength(creates + 1);
});

/** With these, only the check of the session can refuse a tool. */
const everyTool = { grants: [{ capability: "swarm.spawn" }, { capability: "swarm.propose" }, { capability: "team.message" }] };
/** Every Swarm tool besides messaging, called by this session as coder-a. */
const toolsOf = (t: Awaited<ReturnType<typeof setup>>, agentId: string) => {
  const own = { projectRoot: t.scope.root, workspaceId: "wks", teamId: t.team.id, senderMemberId: "coder-a", senderAgentId: agentId, paseo: t.f.ctx.paseo };
  const context = { agent: { id: agentId, workspaceId: "wks" } } as never;
  return { spawn: () => createSpawnMemberTool(own).execute({ memberId: "x", role: { id: "x", name: "X", promptBody: "x", grants: [] }, launchSnapshot: { provider: "claude", model: "m" } } as never, context),
    terminate: () => createTerminateMemberTool(own).execute({ memberId: "x" }, context),
    guide: () => createSwarmModelGuideTool(own).execute({} as never, context), propose: () => createSwarmProposeModelGuideTool(own).execute({} as never, context) };
};
it("lets only the bound session act, with every tool, also if the old one is still open", async () => {
  const t = await setup(everyTool);
  const old = (await t.bound()).agentId;
  const tools = (agentId: string) => toolsOf(t, agentId);
  // The new session exists, but the member has not moved to it.
  let early: { text: string } | undefined;
  t.at.created = async id => { early = await t.send("lead", "early", "coder-a", id); };
  t.at.archive = id => { if (id === old) throw new Error("busy"); };
  expect(await t.move()).toMatchObject({ status: "moved", continued: true });
  expect(early).toMatchObject({ isError: true, text: expect.stringContaining("works in another session") });
  expect(t.live()).toHaveLength(2);
  expect(await t.send("lead", "late", "coder-a", old)).toMatchObject({ isError: true, text: expect.stringContaining("works in another session") });
  for (const act of Object.values(tools(old))) expect(await act()).toMatchObject({ isError: true, text: expect.stringContaining("works in another session") });
  expect(await tools((await t.bound()).agentId).guide()).not.toHaveProperty("isError", true);
  expect(await t.send("lead", "now", "coder-a")).not.toHaveProperty("isError", true);
  // Others reach the member, and the dashboard shows no second session.
  expect(await t.send("coder-a", "hello")).toMatchObject({ structuredContent: { deliveryStatus: "accepted" } });
  expect(await t.state()).not.toHaveProperty("staleSessionIds");
  t.at.archive = undefined;
  await t.look();
  expect(t.live()).toEqual([(await t.bound()).agentId]);
  // Somebody opens the old session again.
  t.agent(old).archivedAt = null;
  expect(await t.send("lead", "again", "coder-a", old)).toMatchObject({ isError: true });
});

it("without a binding, refuses a session that the member has left or that an open move names, with every tool", async () => {
  const t = await setup(everyTool), old = (await t.bound()).agentId;
  t.at.archive = id => { if (id === old) throw new Error("busy"); };
  await t.move();
  const now = (await t.bound()).agentId, runtime = join(t.scope.root, ".agents/.runtime/paseo-agent-swarm", `${t.team.id}.json`);
  const [{ home, file }] = await hostFiles("member-moves") as [{ home: string; file: string }], book = join(home, file), saved = JSON.parse(await readFile(book, "utf8"));
  const bindings = JSON.parse(await readFile(runtime, "utf8"));
  const refused = async (agentId: string, text: string) => {
    const before = t.sends.length;
    expect(await t.send("lead", "x", "coder-a", agentId)).toMatchObject({ isError: true, text: expect.stringContaining(text) });
    for (const act of Object.values(toolsOf(t, agentId))) expect(await act()).toMatchObject({ isError: true, text: expect.stringContaining(text) });
    expect(t.sends).toHaveLength(before);
  };
  // The member's row is gone, then the whole file, then it cannot be read.
  for (const lose of [() => writeFile(runtime, JSON.stringify({ ...bindings, members: bindings.members.filter((member: { id: string }) => member.id !== "coder-a") })),
    () => rm(runtime), () => writeFile(runtime, "{")]) {
    await writeFile(book, JSON.stringify(saved));
    await lose();
    await refused(old, "works in another session");
    expect(await t.send("lead", "y", "coder-a", now)).not.toHaveProperty("isError", true);
    expect(await toolsOf(t, now).guide()).not.toHaveProperty("isError", true);
    // Nobody can say which of the two it is while the move is open, nor with a damaged record.
    const [step] = saved.steps;
    await writeFile(book, JSON.stringify({ ...saved, steps: [], open: [{ id: crypto.randomUUID(), memberId: "coder-a", to: "backup", at: start,
      from: { agentId: step.from, provider: "claude", lastInput: 0 }, session: step.to, launch: backup.launch, fingerprint: "f", handoff: "h", queued: [] }] }));
    for (const agentId of [old, now]) await refused(agentId, "has not finished");
    await writeFile(book, "{");
    for (const agentId of [old, now]) await refused(agentId, "is damaged");
  }
});

it("refuses a member with two rows in the runtime file, and names the repair", async () => {
  const t = await setup(everyTool), { agentId } = await t.bound(), file = join(t.scope.root, ".agents/.runtime/paseo-agent-swarm", `${t.team.id}.json`);
  const saved = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...saved, members: [...saved.members, saved.members.find((member: { id: string }) => member.id === "coder-a")] }));
  const { spawn, terminate, guide, propose } = toolsOf(t, agentId);
  expect(await t.send("lead", "x", "coder-a", agentId)).toMatchObject({ isError: true, text: expect.stringContaining("Ask the user to Apply") });
  for (const act of [spawn, terminate]) expect(await act()).toMatchObject({ isError: true, text: expect.stringContaining("Ask the user to Apply") });
  for (const act of [guide, propose]) expect.soft(await act()).toMatchObject({ isError: true, text: expect.stringContaining("Ask the user to Apply") });
});

it("waits for a free slot of the backup's provider before it sends “continue”, and holds the messages until then", async () => {
  const t = await setup({ perProvider: { opencode: 1 } });
  t.agent((await t.bound("coder-b")).agentId).provider = "opencode";
  t.agent((await t.bound("coder-b")).agentId).status = "running";
  await t.fail();
  await t.send("coder-a", "one");
  expect(await t.move()).toMatchObject({ status: "moved", continued: false });
  const { agentId } = await t.bound();
  expect(await t.state()).toMatchObject({ moving: "backup" });
  await t.look();
  await t.drain();
  expect(t.got(agentId)).toEqual([]);
  t.agent((await t.bound("coder-b")).agentId).status = "idle";
  await t.look();
  expect(t.got(agentId)).toEqual(["continue"]);
  await t.look();
  // The new turn may not show yet, but it counts for the limit.
  await t.send("coder-b", "other");
  expect(t.got((await t.bound("coder-b")).agentId)).toEqual([]);
  t.later(minute);
  await t.drain();
  expect(t.got(agentId)).toEqual(["continue", "one"]);
  expect(await t.state()).not.toHaveProperty("moving");
});

/** The plugin stops at a step. Afterwards only the files and Paseo are left, and the next start looks at them. */
describe("after a stop in the middle", () => {
  const prepare = async () => {
    const t = await setup();
    await t.fail();
    await t.send("coder-a", "one");
    const old = (await t.bound()).agentId;
    return { t, old };
  };
  const finished = async (t: Setup, old: string, continues: number) => {
    await t.look();
    await t.look();
    const { agentId, onBackup } = await t.bound();
    expect(agentId).not.toBe(old);
    expect(onBackup).toBeTruthy();
    expect(t.live()).toEqual([agentId]);
    t.later(minute);
    await t.drain();
    expect(t.got(agentId)).toEqual([...Array(continues).fill("continue"), "one"]);
    expect(t.got(old)).toEqual([]);
    expect((await t.moves()).open).toEqual([]);
    expect(await t.events()).toHaveLength(1);
  };
  const stayed = async (t: Setup, old: string) => {
    await t.look();
    expect((await t.bound()).agentId).toBe(old);
    expect(t.live()).toEqual([old]);
    expect((await t.moves()).open).toEqual([]);
    expect((await openOutages(t.scope)).find("coder-a")).toBeDefined();
    expect((await t.items())[0]).toMatchObject({ status: "queued", message: { toAgentId: old } });
    expect(t.sends).toEqual([]);
  };
  /** What the files said at that moment, written back after the plugin has handled the error in its own way. */
  const stopAt = async (t: Setup, step: keyof Setup["at"]) => {
    const files = async () => [join(t.f.root, ".agents/.runtime/paseo-agent-swarm", `${t.team.id}.json`), ...(await hostFiles("member-moves")).map(({ home, file }) => join(home, file))];
    let saved: [string, string][] = [], agents: [string, string | null][] = [];
    t.at[step] = async () => {
      if (saved.length) return;
      saved = await Promise.all((await files()).map(async file => [file, await readFile(file, "utf8")] as [string, string]));
      agents = t.f.agents.map(entry => [entry.id, entry.archivedAt]);
      throw new Stop();
    };
    await t.move().catch(error => { if (!(error instanceof Stop)) throw error; });
    expect(saved).toHaveLength(2);
    for (const [file, text] of saved) await writeFile(file, text);
    for (const [id, archivedAt] of agents) t.agent(id).archivedAt = archivedAt;
    t.at[step] = undefined;
  };

  it("before Paseo got the new session, the member stays", async () => {
    const { t, old } = await prepare();
    await stopAt(t, "create");
    expect((await t.moves()).open).toHaveLength(1);
    await stayed(t, old);
  });
  it("after Paseo created it, the move goes on with that session", async () => {
    const { t, old } = await prepare(), creates = t.f.creates.length;
    await stopAt(t, "created");
    expect(t.live()).toHaveLength(2);
    // Until then only the old session is the member, and Apply waits.
    expect(await t.send("lead", "x", "coder-a", t.live().find(id => id !== old))).toMatchObject({ isError: true });
    await expect(t.applied()).rejects.toThrow("has not finished");
    await finished(t, old, 1);
    expect(t.f.creates).toHaveLength(creates + 1);
  });
  it.each([
    ["Workspace", (session: Session) => { session.workspaceId = "elsewhere"; }],
    ["Swarm", (session: Session) => { session.labels["paseo-agent-team.team"] = "other"; }],
    ["member", (session: Session) => { session.labels["paseo-agent-team.member"] = "coder-b"; }],
  ])("after the created session went to another %s, the member stays and that session is left alone", async (_what, change) => {
    const { t, old } = await prepare();
    await stopAt(t, "created");
    const created = t.agent((await t.moves()).open[0]!.session);
    change(created);
    await t.look();
    expect((await t.bound()).agentId).toBe(old);
    expect(await t.moves()).toMatchObject({ open: [], leftover: [], steps: [] });
    expect([created.archivedAt, t.agent(old).archivedAt].some(Boolean)).toBe(false);
    expect(t.sends).toEqual([]);
  });
  it("after Paseo created it and the old session was used, the member stays", async () => {
    const { t, old } = await prepare();
    await stopAt(t, "created");
    t.input(old, "the user writes");
    await stayed(t, old);
  });
  it("after the commit and before the messages moved, nothing expires and they follow", async () => {
    const { t, old } = await prepare();
    await stopAt(t, "created");
    const [move] = (await t.moves()).open, file = join(t.f.root, ".agents/.runtime/paseo-agent-swarm", `${t.team.id}.json`);
    const runtime = JSON.parse(await readFile(file, "utf8"));
    runtime.members = runtime.members.map((member: { id: string }) => member.id === "coder-a"
      ? { id: "coder-a", agentId: move!.session, fingerprint: move!.fingerprint, appliedLaunch: move!.launch, onBackup: { since: new Date(start).toISOString() } } : member);
    await writeFile(file, JSON.stringify(runtime));
    await t.drain();
    expect((await t.items())[0]!.status).toBe("queued");
    expect(await t.send("lead", "old", "coder-a", old)).toMatchObject({ isError: true });
    await finished(t, old, 1);
  });
  it.each(["archive", "archived"] as const)("at the archive of the old session (%s)", async step => {
    const { t, old } = await prepare();
    await stopAt(t, step);
    expect((await t.bound()).agentId).not.toBe(old);
    // The stopped plugin had gone on to "continue" in this fixture, so its count starts again.
    t.sends.length = 0;
    await finished(t, old, 1);
  });
  it("after “continue” was saved and before it was sent, it is not sent", async () => {
    const { t, old } = await prepare();
    await stopAt(t, "send");
    await finished(t, old, 0);
  });
  it("after Paseo got “continue”, it is not sent again", async () => {
    const { t, old } = await prepare();
    await stopAt(t, "sent");
    await finished(t, old, 1);
  });
  it("the next start finds the move by itself", async () => {
    const { t, old } = await prepare();
    await stopAt(t, "created");
    resumeMoves(t.f.ctx.paseo);
    await vi.waitFor(async () => expect((await t.bound()).agentId).not.toBe(old), 5_000);
    await vi.waitFor(async () => expect((await t.moves()).open).toEqual([]), 5_000);
  });
});

it("never archives a session that the member is bound to, and forgets its records with the Swarm", async () => {
  const t = await setup();
  await t.move();
  const { agentId } = await t.bound(), book = await t.moves();
  book.leftover.push({ agentId, memberId: "coder-a", since: start });
  await book.save();
  await t.look();
  expect(t.live()).toEqual([agentId]);
  expect(await hostFiles("member-moves")).toHaveLength(1);
  const { file } = await readResearch({ workspaceId: "wks" }, t.f.ctx);
  await deleteTeam({ projectId: t.scope.projectId, file: file! }, t.f.ctx);
  expect(await hostFiles("member-moves")).toEqual([]);
});

it("leaves the old session alone if it belongs to another Workspace by the time it would be archived", async () => {
  const t = await setup(), old = (await t.bound()).agentId;
  t.at.archive = id => { if (id === old) throw new Error("busy"); };
  await t.move();
  expect((await t.moves()).leftover).toHaveLength(1);
  t.at.archive = undefined;
  t.agent(old).workspaceId = "elsewhere";
  await t.look();
  expect((await t.moves()).leftover).toEqual([]);
  expect(t.agent(old).archivedAt).toBeFalsy();
});

it("reports a damaged record once, however often it looks", async () => {
  const t = await setup();
  await t.move();
  const [{ home, file }] = await hostFiles("member-moves") as [{ home: string; file: string }], book = join(home, file);
  await writeFile(book, JSON.stringify({ scope: JSON.parse(await readFile(book, "utf8")).scope, open: 1 }));
  const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  const damaged = () => logged.mock.calls.filter(([text]) => String(text).includes("is damaged")).length;
  // Every look asks Paseo for the Workspace, then finds the damage and sets the timer for the next look.
  const { workspaces } = t.f.ctx.paseo, { ref } = workspaces;
  let looks = 0;
  workspaces.ref = ((id: string) => { looks++; return ref(id); }) as never;
  clock.fast = true;
  onTestFinished(() => { clock.fast = false; });
  resumeMoves(t.f.ctx.paseo);
  await vi.waitFor(() => expect(looks).toBeGreaterThan(5), 4_000);
  expect(damaged()).toBe(1);
});

it("gives up “continue” when Reset has replaced the session", async () => {
  const t = await setup({ perProvider: { opencode: 1 }, other: "opencode" });
  t.agent((await t.bound("coder-b")).agentId).status = "running";
  expect(await t.move()).toMatchObject({ continued: false });
  await resetResearchMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx);
  await t.look();
  expect((await t.moves()).open).toEqual([]);
  expect(t.sends).toEqual([]);
  expect(await t.bound()).toMatchObject({ onBackup: {} });
});

it("says so if Paseo refuses “continue”, and does not try again", async () => {
  const t = await setup();
  t.at.send = () => { throw Object.assign(new Error("Agent is archived"), { code: "agent_archived" }); };
  expect(await t.move()).toMatchObject({ status: "moved" });
  t.at.send = undefined;
  await t.look();
  expect(t.sends).toEqual([]);
  expect(t.told).toEqual([expect.stringContaining("moved to its backup launch, but")]);
});

it("archives a session that Paseo creates after the move was given up", async () => {
  const t = await setup(), old = (await t.bound()).agentId;
  let late = "";
  t.at.create = id => { late = id; throw new Error("timeout"); };
  await expect(t.move()).rejects.toThrow("timeout");
  t.at.create = undefined;
  t.f.addAgent({ ...t.agent(old), id: late, provider: "opencode", archivedAt: null } as never);
  expect(await t.send("lead", "x", "coder-a", late)).toMatchObject({ isError: true });
  await t.look();
  expect(t.live()).toEqual([old]);
});

/** Their approval names the session that spawned them. */
describe("members that a moved member spawned", () => {
  const grants = [{ capability: "swarm.spawn" }, { capability: "team.message" }];
  const prepare = async () => {
    const t = await setup({ grants });
    const tool = async (agentId?: string) => {
      const senderAgentId = agentId ?? (await t.bound()).agentId;
      return [{ projectRoot: t.scope.root, workspaceId: "wks", teamId: t.team.id, senderMemberId: "coder-a", senderAgentId, paseo: t.f.ctx.paseo },
        { agent: { id: senderAgentId, workspaceId: "wks" } } as never] as const;
    };
    const spawn = async (id: string) => {
      const [own, context] = await tool();
      const result = await createSpawnMemberTool(own).execute({ memberId: id, name: id, role: { id: `${id}-role`, name: id, promptBody: "Help.", grants: [{ capability: "team.message" }] },
        launchSnapshot: { provider: "claude", model: "m", modeId: "auto" } } as never, context) as { structuredContent?: { agentId: string }; text?: string };
      expect(result).toMatchObject({ structuredContent: { status: "spawned" } });
      const { agentId } = result.structuredContent!, { labels } = t.agent(agentId);
      const key = labels["paseo-agent-team.generated"];
      return { agentId, write: async (to = "coder-a") => {
        const tool = createTeamSendMessageTool({ projectRoot: t.scope.root, projectId: t.scope.projectId, projectName: "P", workspaceId: "wks", teamId: t.team.id,
          senderMemberId: id, senderAgentId: agentId, generatedKey: key, paseo: t.f.ctx.paseo, ensureStorage: ensureTeamStorage });
        return await tool.execute({ toMemberId: to, threadId: "t", summary: "S", body: "B" }, { agent: { id: agentId, workspaceId: "wks" } } as never) as { isError?: boolean; text: string };
      } };
    };
    const terminate = async (memberId: string, agentId?: string) => {
      const [own, context] = await tool(agentId);
      return createTerminateMemberTool(own).execute({ memberId }, context);
    };
    const parents = async () => Object.fromEntries((await livePolicyProjection(t.team, { id: t.scope.projectId, root: t.scope.root }, "wks", t.f.ctx.paseo)).policy.members
      .filter(member => member.parent_member_id).map(member => [member.member_id, member.parent_member_id]));
    const bookFile = async () => { const [{ home, file }] = await hostFiles("member-moves") as [{ home: string; file: string }]; return join(home, file); };
    return { t, spawn, terminate, parents, bookFile };
  };
  const passed = { text: expect.not.stringContaining("another session") };

  it("write, and can be terminated, after the move and after the return", async () => {
    const { t, spawn, terminate, parents } = await prepare();
    const [one, two] = [await spawn("one"), await spawn("two")], old = (await t.bound()).agentId;
    await t.move();
    expect(await one.write()).not.toHaveProperty("isError", true);
    expect(await terminate("two", old)).toMatchObject({ isError: true });
    expect(await terminate("two")).not.toHaveProperty("isError", true);
    expect(t.agent(two.agentId).archivedAt).toBeTruthy();
    const three = await spawn("three");
    expect(await t.move("primary")).toMatchObject({ status: "moved" });
    expect(await one.write("lead")).toMatchObject(passed);
    expect(await one.write("lead")).not.toHaveProperty("isError", true);
    expect(await three.write()).not.toHaveProperty("isError", true);
    // The kernel would import them with the same parent.
    expect(await parents()).toEqual({ one: "coder-a", three: "coder-a" });
    expect(await terminate("three")).not.toHaveProperty("isError", true);
  });

  it("lose their parent at a Reset, also after a move", async () => {
    const { t, spawn, terminate, parents } = await prepare(), child = await spawn("one");
    await t.move();
    await resetResearchMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx);
    expect(await child.write()).toMatchObject({ isError: true, text: expect.stringContaining("another session now") });
    expect(await terminate("one")).toMatchObject({ isError: true });
    expect(await parents()).toEqual({});
    // A later move does not join the two lines.
    await t.look();
    expect(await t.move("primary")).toMatchObject({ status: "moved" });
    expect(await child.write()).toMatchObject({ isError: true });
  });

  it("are refused while the move is open, and with a step of another member, Workspace, Team or Project", async () => {
    const { t, spawn, bookFile } = await prepare(), child = await spawn("one");
    await t.move();
    const file = await bookFile(), saved = JSON.parse(await readFile(file, "utf8"));
    const [step] = saved.steps;
    expect(saved.steps).toHaveLength(1);
    const write = async (change: object) => { await writeFile(file, JSON.stringify({ ...saved, ...change })); return child.write(); };
    expect(await write({})).not.toHaveProperty("isError", true);
    expect(await write({ steps: [] })).toMatchObject({ isError: true, text: expect.stringContaining("another session now") });
    const open = { id: crypto.randomUUID(), memberId: "coder-a", to: "backup", at: start, from: { agentId: step.from, provider: "claude", lastInput: 0 }, session: step.to, launch: backup.launch, fingerprint: "f", handoff: "h", queued: [] };
    expect(await write({ steps: [], open: [open] })).toMatchObject({ isError: true });
    expect(await write({ steps: [{ ...step, memberId: "coder-b" }] })).toMatchObject({ isError: true });
    for (const field of ["workspaceId", "teamId", "projectId"]) {
      expect(await write({ scope: { ...saved.scope, [field]: "other" } })).toMatchObject({ isError: true, text: expect.stringContaining("is damaged") });
    }
    await writeFile(file, "{");
    expect(await child.write()).toMatchObject({ isError: true, text: expect.stringContaining(file) });
    await rm(file);
    expect(await child.write()).toMatchObject({ isError: true, text: expect.stringContaining("another session now") });
  });

  it("keep their waiting messages if the plugin stopped right after the commit", async () => {
    const { t, spawn, bookFile } = await prepare(), child = await spawn("one");
    await t.fail(limit, "coder-b");
    expect(await child.write("coder-b")).toMatchObject({ structuredContent: { deliveryStatus: "queued" } });
    await t.move();
    const file = await bookFile(), saved = await readFile(file, "utf8"), [step] = JSON.parse(saved).steps;
    await writeFile(file, JSON.stringify({ ...JSON.parse(saved), steps: [], open: [{ id: crypto.randomUUID(), memberId: "coder-a", to: "backup", at: start,
      from: { agentId: step.from, provider: "claude", lastInput: 0 }, session: step.to, launch: backup.launch, fingerprint: "f", handoff: "h", queued: [] }] }));
    const outages = await openOutages(t.scope);
    outages.put("coder-b", undefined);
    await outages.save();
    await t.drain();
    expect((await t.items()).map(item => item.status)).toEqual(["queued"]);
    expect(await child.write("lead")).toMatchObject({ isError: true, text: expect.stringContaining("has not finished") });
    await writeFile(file, saved);
    await t.drain();
    expect((await t.items()).map(item => item.status)).toEqual(["delivered"]);
  });

  it("keep a parent that returned to a session of before, and end at a circle without it", async () => {
    const { t, spawn, bookFile } = await prepare(), child = await spawn("one"), first = (await t.bound()).agentId;
    await t.move();
    const file = await bookFile(), saved = JSON.parse(await readFile(file, "utf8")), now = (await t.bound()).agentId;
    const steps = (...pairs: [string, string][]) => writeFile(file, JSON.stringify({ ...saved, steps: pairs.map(([from, to]) => ({ memberId: "coder-a", from, to })) }));
    await steps([first, "x"], ["x", first], [first, now]);
    expect(await child.write()).not.toHaveProperty("isError", true);
    await steps([first, "x"], ["x", first]);
    expect(await child.write()).toMatchObject({ isError: true });
  });
});

it("keeps the previous session refused when its committed move is known but the binding is absent", async () => {
  const t = await setup();
  const old = (await t.bound()).agentId;
  t.at.archive = id => { if (id === old) throw new Error("busy"); };
  const result = await t.move();
  expect(result).toMatchObject({ status: "moved" });
  expect(t.live()).toContain(old);
  expect(await t.send("lead", "old before repair", "coder-a", old)).toMatchObject({ isError: true });
  const file = join(t.scope.root, ".agents/.runtime/paseo-agent-swarm", `${t.team.id}.json`);
  const runtime = JSON.parse(await readFile(file, "utf8"));
  runtime.members = runtime.members.filter((member: { id: string }) => member.id !== "coder-a");
  await writeFile(file, JSON.stringify(runtime));
  expect((await t.moves()).steps).toContainEqual(expect.objectContaining({ memberId: "coder-a", from: old }));
  const before = t.sends.length;
  expect(await t.send("lead", "old while binding is absent", "coder-a", old)).toMatchObject({ isError: true });
  expect(t.sends).toHaveLength(before);
});

it("does not commit a reserved session that no longer belongs to the Workspace", async () => {
  const t = await setup();
  const old = (await t.bound()).agentId;
  t.at.created = id => { t.agent(id).workspaceId = "another-workspace"; };
  const result = await t.move();
  expect(result).toMatchObject({ status: "refused" });
  expect((await t.bound()).agentId).toBe(old);
  expect(t.agent(old).archivedAt).toBeFalsy();
  expect(t.sends).toEqual([]);
});

it("does not apply changed backup conditions when a member spawns a child or when the child is promoted", async () => {
  const t = await setup(everyTool);
  const member = t.team.members.find(entry => entry.id === "coder-a")!;
  const consented = { ...backup, when: { quota: { remainingAtMost: 17 } } };
  member.backup = consented;
  await t.applied();
  expect((await t.bound()).appliedBackup).toEqual(consented);

  const saved = await readResearch({ workspaceId: "wks" }, t.f.ctx);
  const changed = { ...t.team, members: t.team.members.map(entry => entry.id === "coder-a"
    ? { ...entry, backup: { ...backup, when: { quota: { remainingAtMost: 40 } } } } : entry) };
  await writeFile(join(t.scope.root, saved.file!), stringify(changed));
  const { agentId } = await t.bound(), creates = t.f.creates.length;
  const spawn = createSpawnMemberTool({ projectRoot: t.scope.root, workspaceId: "wks", teamId: t.team.id,
    senderMemberId: "coder-a", senderAgentId: agentId, paseo: t.f.ctx.paseo });
  const result = await spawn.execute({ memberId: "consent-child", role: {
    id: "consent-child-role", name: "Child", promptBody: "Help the parent.", grants: [{ capability: "team.message" }],
  }, launchSnapshot: { provider: "claude", model: "m", modeId: "auto" } } as never, { agent: { id: agentId, workspaceId: "wks" } } as never);
  expect(result).toMatchObject({ structuredContent: { status: "spawned" } });
  expect(t.f.creates).toHaveLength(creates + 1);
  expect(await t.bound()).toMatchObject({ agentId, appliedBackup: consented });
  expect(await t.state()).toMatchObject({ conditionsNotApplied: true });

  const request = { workspaceId: "wks", members: [{ memberId: "consent-child" }] };
  const preview = await previewMemberPromotion(request, t.f.ctx);
  await confirmMemberPromotion({ ...request, promotionId: preview.promotionId, previewHash: preview.previewHash }, t.f.ctx);
  expect(await t.bound()).toMatchObject({ agentId, appliedBackup: consented });
  expect(await t.state()).toMatchObject({ conditionsNotApplied: true });
});
