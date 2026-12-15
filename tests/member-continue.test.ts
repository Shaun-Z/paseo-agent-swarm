import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { continueStore, generatedHash } from "../server/generated-layer";
import { automaticContinue, continueUnderPaseo, setAutomaticContinue } from "../server/member-continue";
import { checkOutages, openOutages, outageViews, recordTurn, registerOutages, releaseMember, resumeOutages } from "../server/member-outage";
import { paseoNativeReader } from "../server/primary/native-reader";
import { outboxLock } from "../server/provider-queue";
import { applyResearch, exclusive, readResearch } from "../server/research-team";
import { deleteTeam } from "../server/team-delete";
import { ensureTeamStorage } from "../server/team-environment";
import { createTeamSendMessageTool, drainTeamQueue, readTeamFeed, registerConcurrencyHooks, setTeamConcurrency } from "../server/team-messenger";
import { CONTINUE_ID, continueAt, outageAfterFailure, OUTAGE_REASONS, probing } from "../shared/member-outage";
import { MEMBER_LABEL } from "../shared/research-team";
import { hold } from "./fixtures/async";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const second = 1_000, minute = 60 * second, start = Date.parse("2026-12-14T02:00:00Z");
const limit = "You've hit your 5-hour limit · resets 11:10pm (America/Phoenix) · out of usage credits";
/** 11:10 pm in Phoenix and the margin. */
const reset = Date.parse("2026-12-14T06:11:00Z") - start;
const network = "Unable to connect to API";
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const fence = vi.hoisted(() => ({ on: false }));
vi.mock("../server/shadow/native-guard", async original => {
  const actual = await original<typeof import("../server/shadow/native-guard")>();
  return { ...actual, nativeFence: async () => fence.on ? new Error("Fixture fence") : undefined,
    assertNativeOwned: async () => { if (fence.on) throw new Error("Fixture fence"); } };
});

type Entry = { turnId?: string; item: Record<string, unknown>; seqStart: number };

/** Paseo with timelines, queues and turns. Only the date is fake; the tests call `checkOutages` where the plugin's timer would. */
async function setup({ on = true } = {}) {
  fence.on = false;
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-continue-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  const models = [{ id: "m", label: "M", isSelectable: true }];
  f.setProvidersSnapshot({ entries: ["claude", "opencode"].map(provider => ({ provider, enabled: true, status: "ready", modes: [{ id: "auto" }], models })) });
  const team = teamFixture();
  for (const member of team.members) member.launchSnapshot = { ...member.launchSnapshot, provider: "claude" };
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  Object.assign(f.ctx.paseo.providers, { listUsage: async () => { throw new Error("Usage is off on this host."); } });
  const told: string[] = [];
  const notifications = { send: async ({ body }: { body: string }) => { told.push(body); return { status: "sent" }; } };
  const begin = () => [registerOutages({ notifications } as never, { read: async () => ({ status: "ready", revision: "1", values: { sameAs: { "claude-work": "claude" } } }) } as never), registerConcurrencyHooks({ notifications, addHook: () => () => {} } as never)];
  let stops = begin();
  onTestFinished(async () => { stops.forEach(stop => stop()); await f.cleanup(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); });
  const scope = { root: await realpath(f.root), projectId: f.projects[0]!.id, workspaceId: "wks", teamId: team.id };
  const agent = (memberId: string) => f.agents.findLast(entry => entry.labels[MEMBER_LABEL] === memberId && !entry.archivedAt)!;
  const timelines = new Map<string, Entry[]>(), queues = new Map<string, { id: string; held?: boolean }[]>();
  const sends: { to: string; text: string; options: Record<string, unknown> }[] = [];
  const paseo = { during: undefined as undefined | (() => Promise<unknown>), error: undefined as unknown, timeline: true, reading: () => {} };
  let sequence = 0;
  const shown = (agentId: string, item: Record<string, unknown>, turnId?: string) => {
    timelines.set(agentId, [...timelines.get(agentId) ?? [], { item, seqStart: ++sequence, ...(turnId && { turnId }) }]);
  };
  const ref = f.ctx.paseo.agents.ref;
  f.ctx.paseo.agents.ref = ((id: string) => ({ ...ref(id),
    queue: { list: async () => ({ items: queues.get(id) ?? [] }) },
    timeline: { append: async () => ({ seq: 1, epoch: "e" }), refetch: async () => { paseo.reading(); if (!paseo.timeline) throw new Error("The timeline cannot be read."); return { entries: timelines.get(id) ?? [] }; } },
    send: async (text: string, options: Record<string, unknown>) => {
      sends.push({ to: f.agents.find(entry => entry.id === id)!.labels[MEMBER_LABEL]!, text, options });
      await paseo.during?.();
      if (paseo.error) throw paseo.error;
    },
  })) as never;
  let turn = 0;
  const end = async (memberId: string, outcome: object) => {
    const turnId = `turn-${++turn}`, agentId = agent(memberId).id;
    shown(agentId, { type: "user_message", text: "x" }, turnId);
    shown(agentId, { type: "assistant_message", text: "y" }, turnId);
    await recordTurn(scope, f.ctx.paseo, { agentId, memberId, provider: agent(memberId).provider, turnId, outcome: outcome as never });
  };
  const t = { f, home, team, scope, sends, told, agent, paseo, queues, shown,
    /** Who got "continue", in order. */
    continued: () => sends.filter(({ options }) => String(options.messageId).startsWith(CONTINUE_ID)).map(({ to }) => to),
    got: () => sends.map(({ to, text, options }) => String(options.messageId).startsWith(CONTINUE_ID) ? `${to}:continue` : `${to}:${/Summary: (.*)/.exec(text)![1]}`),
    fail: (memberId: string, message = limit) => end(memberId, { kind: "failed", error: { message } }),
    good: (memberId: string) => end(memberId, { kind: "completed" }),
    cancel: (memberId: string) => end(memberId, { kind: "canceled", reason: "user" }),
    later: (ms: number) => { vi.setSystemTime(Date.now() + ms); },
    check: () => checkOutages(scope, f.ctx.paseo),
    drain: () => drainTeamQueue(scope, f.ctx.paseo),
    set: (value: boolean) => setAutomaticContinue({ workspaceId: "wks", on: value }, f.ctx),
    click: (memberId: string) => releaseMember({ workspaceId: "wks", memberId }, f.ctx),
    record: async (memberId: string) => (await openOutages(scope)).find(memberId),
    view: async (memberId: string) => (await outageViews(scope, () => undefined)).views.get(memberId),
    send: async (to: string, summary: string, from = "lead") => await createTeamSendMessageTool({ projectRoot: scope.root, projectId: scope.projectId, projectName: "P", workspaceId: "wks",
      teamId: team.id, senderMemberId: from, senderAgentId: agent(from).id, paseo: f.ctx.paseo, ensureStorage: ensureTeamStorage })
      .execute({ toMemberId: to, threadId: "t", summary, body: "B" }, { agent: { id: agent(from).id, workspaceId: "wks" } } as never),
    feed: async () => ((await readTeamFeed({ workspaceId: "wks" }, f.ctx)).events ?? []).filter(event => event.kind === "member-continued"),
    restart: () => { stops.forEach(stop => stop()); stops = begin(); },
  };
  if (on) await t.set(true);
  return t;
}

describe("the decision", () => {
  const outage = (reason: (typeof OUTAGE_REASONS)[number], more = {}) => ({ ...outageAfterFailure(undefined, { memberId: "a", agentId: "x", provider: "claude", reason, reportId: "r" }, 0), ...more });
  it("plans by itself only for reasons that end, and only a limited number of tries", () => {
    const tries = Object.fromEntries(OUTAGE_REASONS.map(reason => [reason, [0, 1, 2, 3].filter(continues => continueAt(outage(reason, { continues }), true) !== undefined).length]));
    expect(tries).toEqual({ usage_limit: 1, overloaded: 3, network: 3, content_refused: 0, signed_out: 0, runtime_lost: 0, unknown: 0 });
    expect(OUTAGE_REASONS.map(reason => continueAt(outage(reason), false))).toEqual(OUTAGE_REASONS.map(() => undefined));
  });
  it("keeps the number of tries over further failures, and starts again with the next outage", () => {
    const first = outage("network", { continues: 2 });
    expect(outageAfterFailure(first, { memberId: "a", agentId: "x", provider: "claude", reason: "network", reportId: "r2" }, 5)).toMatchObject({ continues: 2, failures: 2 });
    expect(outage("network")).not.toHaveProperty("continues");
  });
  it("lets a click go past the switch and the limit, but not past a use of the session or an open test", () => {
    for (const reason of OUTAGE_REASONS) expect(continueAt(outage(reason, { continues: 9, wish: true }), false)).toBe(0);
    expect(continueAt(outage("network", { wish: true, used: true }), true)).toBeUndefined();
    expect(continueAt(outage("network", { wish: true, probe: { deliveryId: "d", at: 0 } }), true)).toBeUndefined();
    expect(continueAt(probing(outage("network")), true)).toBe(0);
  });
});

it("is off by default, and then nothing is sent", async () => {
  const t = await setup({ on: false });
  expect(await automaticContinue(t.scope)).toBe(false);
  await t.fail("coder-a");
  t.later(reset + minute);
  await t.check();
  expect(t.continued()).toEqual([]);
  expect(await t.record("coder-a")).toMatchObject({ state: "probing" });
});

it("sends one continue after the reset time, as a text of the plugin, and names it in the Feed", async () => {
  const t = await setup();
  await t.fail("coder-a");
  expect(await t.view("coder-a")).toMatchObject({ state: "unavailable", retryAfterMs: reset, continues: "planned" });
  t.later(reset - 1);
  await t.check();
  expect(t.continued()).toEqual([]);
  t.later(1);
  await t.check();
  expect(t.continued()).toEqual(["coder-a"]);
  const { text, options } = t.sends[0]!;
  expect(text).toBe("[Sent by the Paseo Agent Swarm plugin, not by a member or the user]\n\nYour last turn stopped because of a usage limit. Check what is already done before you repeat anything, then continue. If nothing is left to do, say so and stop.");
  // Without a sender, Paseo would interrupt a running turn unless it is told to wait.
  expect(options).toEqual({ activeTurnBehavior: "queue", messageId: expect.stringContaining(CONTINUE_ID) });
  expect(await t.feed()).toEqual([expect.objectContaining({ memberId: "coder-a", agentId: t.agent("coder-a").id, reason: "usage_limit", attempt: 1 })]);
  expect(await t.view("coder-a")).toMatchObject({ state: "probing", continues: "sent" });
  for (let i = 0; i < 3; i++) { t.later(minute); await t.check(); }
  expect(t.continued()).toEqual(["coder-a"]);
  // The limit still holds. Nothing more goes by itself during this outage.
  await t.fail("coder-a", "You've hit your weekly limit");
  t.later(24 * 60 * minute);
  await t.check();
  expect(t.continued()).toEqual(["coder-a"]);
  await t.good("coder-a");
  expect(await t.record("coder-a")).toBeUndefined();
  // Another outage.
  await t.fail("coder-a", "You've hit your weekly limit");
  t.later(40 * minute);
  await t.check();
  expect(t.continued()).toEqual(["coder-a", "coder-a"]);
  expect((await t.feed()).map(event => (event as { attempt: number }).attempt)).toEqual([1, 1]);
});

it("tries a network error after 1, 5 and 15 minutes, and then lets the next message be the test", async () => {
  const t = await setup();
  for (const [index, wait] of [1, 5, 15].entries()) {
    await t.fail("coder-a", network);
    t.later(wait * minute - 1);
    await t.check();
    expect(t.continued()).toHaveLength(index);
    t.later(1);
    await t.check();
    expect(t.continued()).toHaveLength(index + 1);
  }
  await t.fail("coder-a", network);
  await t.send("coder-a", "one");
  t.later(30 * minute);
  await t.check();
  await t.drain();
  expect(t.got()).toEqual(["coder-a:continue", "coder-a:continue", "coder-a:continue", "coder-a:one"]);
  expect((await t.feed()).map(event => (event as { attempt: number }).attempt).sort()).toEqual([1, 2, 3]);
});

it.each(["This content was flagged for possible cybersecurity risk.", "odd error", "Not logged in · Please run /login", "connect ECONNREFUSED"])(
  "never sends it by itself after: %s", async message => {
    const t = await setup();
    if (/flagged/.test(message)) t.agent("coder-a").provider = "codex";
    if (/ECONN/.test(message)) t.agent("coder-a").provider = "opencode";
    await t.fail("coder-a", message);
    expect((await t.record("coder-a"))!.reason).toBe(/flagged/.test(message) ? "content_refused" : /odd/.test(message) ? "unknown" : /login/.test(message) ? "signed_out" : "runtime_lost");
    t.later(24 * 60 * minute);
    await t.check();
    expect(t.sends).toEqual([]);
  });

it("goes before the held messages, and they follow after a good turn", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.send("coder-a", "one");
  t.later(reset);
  // The queue looks first.
  await t.drain();
  expect(t.got()).toEqual([]);
  await t.check();
  await t.drain();
  expect(t.got()).toEqual(["coder-a:continue"]);
  await t.good("coder-a");
  await t.drain();
  expect(t.got()).toEqual(["coder-a:continue", "coder-a:one"]);
});

it("starts the members of one provider one after the other, the Orchestrator first", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.later(second);
  await t.fail("lead");
  t.later(reset);
  await t.check();
  expect(t.continued()).toEqual(["lead"]);
  t.later(29 * second);
  await t.check();
  expect(t.continued()).toEqual(["lead"]);
  t.later(second);
  await t.check();
  expect(t.continued()).toEqual(["lead", "coder-a"]);
});

it("waits for a free slot of the provider, and its turn takes one", async () => {
  const t = await setup();
  await setTeamConcurrency({ workspaceId: "wks", policy: { perProvider: { claude: 1 } } }, t.f.ctx);
  await t.fail("coder-a");
  t.agent("coder-b").status = "running";
  t.later(reset);
  await t.check();
  expect(t.continued()).toEqual([]);
  expect(await t.view("coder-a")).toMatchObject({ continues: "planned", retryAfterMs: 0 });
  t.agent("coder-b").status = "idle";
  await t.check();
  expect(t.continued()).toEqual(["coder-a"]);
  // Paseo does not show the turn yet.
  await t.send("coder-b", "two");
  await t.drain();
  expect(t.got()).toEqual(["coder-a:continue"]);
});

describe("the last look", () => {
  /** The wait is over. `change` happens between the failure and the send. */
  const after = async (change: (t: Awaited<ReturnType<typeof setup>>) => unknown) => {
    const t = await setup();
    await t.fail("coder-a");
    t.later(reset);
    await change(t);
    await t.check();
    return t;
  };
  it("sends nothing after the switch was turned off while waiting", async () => {
    const t = await after(t => t.set(false));
    expect(t.continued()).toEqual([]);
    expect(await t.record("coder-a")).toMatchObject({ state: "probing" });
  });
  it("sends nothing when the switch is turned off while the plugin already wants to send", async () => {
    const t = await setup();
    await t.fail("coder-a");
    t.later(reset);
    const lock = hold();
    const busy = exclusive(outboxLock(t.scope), async () => { lock.markReached(); await lock.wait; });
    await lock.reached;
    const off = t.set(false), check = t.check();
    lock.release();
    await Promise.all([busy, off, check]);
    await t.check();
    expect(t.continued()).toEqual([]);
  });
  it("reads the switch again after it has waited for the lock", async () => {
    const t = await setup();
    await t.fail("coder-a");
    t.later(reset);
    const lock = hold(), store = (await continueStore(t.scope.root, t.scope.projectId, t.scope.teamId))!;
    // `setAutomaticContinue` writes the same file under the same lock.
    const off = exclusive(outboxLock(t.scope), async () => {
      lock.markReached();
      await lock.wait;
      await writeFile(join(store.home, store.directory, `${generatedHash([t.scope.workspaceId])}.json`), JSON.stringify({ on: false }));
    });
    await lock.reached;
    const sent = continueUnderPaseo(t.scope, t.f.ctx.paseo);
    await new Promise(resolve => setTimeout(resolve, 200));
    lock.release();
    await off;
    expect(await sent).toBe(false);
    expect(t.continued()).toEqual([]);
  });
  it("sends nothing to a session in which the user stopped a turn since, and plans nothing any more", async () => {
    const t = await setup();
    await t.fail("coder-a");
    await t.cancel("coder-a");
    expect(await t.view("coder-a")).toMatchObject({ state: "unavailable" });
    expect((await t.view("coder-a"))!.continues).toBeUndefined();
    t.later(reset);
    await t.check();
    expect(t.continued()).toEqual([]);
  });
  it.each(["turn", "message", "agent message"])("sends nothing to a session with a newer %s that the plugin has missed", async what => {
    const t = await after(t => t.shown(t.agent("coder-a").id, what === "agent message" ? { type: "tool_call", callId: "paseo-agent-message:m1" } : { type: "user_message", text: "Hi", messageId: "m1" },
      what === "turn" ? "turn-unseen" : undefined));
    expect(t.continued()).toEqual([]);
    expect(await t.record("coder-a")).toMatchObject({ used: true });
    // The next message is the test again.
    await t.send("coder-a", "one");
    await t.drain();
    expect(t.got()).toEqual(["coder-a:one"]);
  });
  it("ignores entries that are no input", async () => {
    const t = await after(t => t.shown(t.agent("coder-a").id, { type: "plugin", kind: "swarm-message-delivery" }));
    expect(t.continued()).toEqual(["coder-a"]);
  });
  it("sends nothing while it cannot read the timeline, and sends when it can", async () => {
    const t = await after(t => { t.paseo.timeline = false; });
    expect(t.continued()).toEqual([]);
    t.paseo.timeline = true;
    await t.check();
    expect(t.continued()).toEqual(["coder-a"]);
  });
  it("waits while the session works or a message waits in it, and respects a message that the user keeps there", async () => {
    const t = await after(t => { t.agent("coder-a").status = "running"; });
    t.agent("coder-a").status = "idle";
    t.queues.set(t.agent("coder-a").id, [{ id: "m" }]);
    await t.check();
    expect(t.continued()).toEqual([]);
    expect(await t.record("coder-a")).not.toHaveProperty("used");
    t.queues.set(t.agent("coder-a").id, [{ id: "m", held: true }]);
    await t.check();
    expect(t.continued()).toEqual([]);
    expect(await t.record("coder-a")).toMatchObject({ used: true });
  });
  it("sends nothing to an archived, a replaced or a removed member", async () => {
    const archived = await after(t => { t.agent("coder-a").archivedAt = "now"; });
    expect(archived.sends).toEqual([]);
    const replaced = await after(async t => {
      const old = t.agent("coder-a");
      const file = join(t.f.root, (await readdir(t.f.root, { recursive: true })).find(path => path.endsWith(`${t.team.id}.json`) && path.includes(".runtime"))!);
      t.f.addAgent({ id: "new-session", workspaceId: "wks", labels: old.labels, provider: "claude" } as never);
      await writeFile(file, (await readFile(file, "utf8")).replaceAll(old.id, "new-session"));
    });
    expect(replaced.sends).toEqual([]);
    const removed = await after(async t => {
      const file = join(t.f.root, (await readdir(t.f.root, { recursive: true })).find(path => path.endsWith(`${t.team.id}.json`) && path.includes(".runtime"))!);
      const runtime = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...runtime, members: runtime.members.filter((member: { id: string }) => member.id !== "coder-a") }));
    });
    expect(removed.sends).toEqual([]);
  });
  it("sends nothing when the kernel took the Swarm, also directly before the call", async () => {
    const t = await setup();
    await t.fail("coder-a");
    t.later(reset);
    // The fence closes after the first look at it, while the plugin reads the timeline.
    t.paseo.reading = () => { fence.on = true; };
    await t.check();
    expect(fence.on).toBe(true);
    expect(t.sends).toEqual([]);
  });
  it("costs no try when Paseo's side may not send for a moment, and names the cause once in the log", async () => {
    const t = await setup(), warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    await t.fail("coder-a");
    t.later(reset);
    const before = await t.record("coder-a");
    // The fence closes after the first look at it, and is open again for the next pass.
    t.paseo.reading = () => { fence.on = true; };
    for (let pass = 0; pass < 2; pass++) {
      await t.check();
      expect(fence.on).toBe(true);
      fence.on = false;
      // Only the notice about the stop is new.
      expect(await t.record("coder-a")).toEqual({ ...before, stoppedNotice: true });
    }
    expect(t.sends).toEqual([]);
    expect(warned.mock.calls.filter(([text]) => String(text).includes("was not sent to a Swarm member"))).toHaveLength(1);
    t.paseo.reading = () => {};
    await t.check();
    await t.check();
    expect(t.continued()).toEqual(["coder-a"]);
    expect(await t.record("coder-a")).toMatchObject({ continues: 1 });
  });
  it("lets a switch to the kernel close the path only after the call has ended, and sends none after that", async () => {
    const t = await setup();
    await t.fail("coder-a");
    t.later(reset);
    const call = hold(), order: string[] = [];
    t.paseo.during = async () => { call.markReached(); await call.wait; order.push("Paseo answered"); };
    const check = t.check();
    await call.reached;
    // Enrolment closes the fence inside this lock.
    const { file } = await readResearch({ workspaceId: "wks" }, t.f.ctx);
    const closing = paseoNativeReader(t.f.ctx.paseo).exclusive({ ...t.scope, definition: file! } as never, async () => { order.push("closed"); fence.on = true; });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(order).toEqual([]);
    call.release();
    await Promise.all([check, closing]);
    expect(order).toEqual(["Paseo answered", "closed"]);
    t.later(60 * minute);
    await t.check();
    expect(t.continued()).toEqual(["coder-a"]);
  });
});

describe("never twice", () => {
  it("has saved the try before Paseo gets the call", async () => {
    const t = await setup();
    await t.fail("coder-a");
    t.later(reset);
    let saved: unknown;
    t.paseo.during = async () => { saved = await t.record("coder-a"); };
    await t.check();
    expect(saved).toMatchObject({ continues: 1, probe: { deliveryId: t.sends[0]!.options.messageId } });
  });
  it.each(["agent_request_outcome_unknown", "No response to send_agent_message_request after 150000ms"])("does not repeat one without an answer: %s", async message => {
    const t = await setup();
    await t.fail("coder-a");
    t.later(reset);
    t.paseo.error = new Error(message);
    await t.check();
    t.restart();
    for (let i = 0; i < 4; i++) { t.later(10 * minute); await t.check(); }
    expect(t.continued()).toEqual(["coder-a"]);
    expect(await t.feed()).toEqual([expect.objectContaining({ attempt: 1, unconfirmed: true })]);
  });
  it("does not repeat one after the plugin died during the call", async () => {
    const t = await setup();
    await t.fail("coder-a");
    t.later(reset);
    const call = hold();
    t.paseo.during = async () => { call.markReached(); await call.wait; };
    const dying = t.check();
    await call.reached;
    // What the next plugin process reads.
    expect(await t.record("coder-a")).toMatchObject({ continues: 1 });
    call.release();
    await dying;
    t.restart();
    t.later(10 * minute);
    await t.check();
    expect(t.continued()).toEqual(["coder-a"]);
  });
});

describe("Try again", () => {
  it("sends continue at once, with the switch off and after the last automatic try", async () => {
    const t = await setup({ on: false });
    await t.fail("coder-a", "Not logged in · Please run /login");
    await t.send("coder-a", "one");
    expect(await t.click("coder-a")).toEqual({ released: true });
    expect(t.got()).toEqual(["coder-a:continue"]);
    await t.drain();
    expect(t.got()).toEqual(["coder-a:continue"]);
    await t.fail("coder-a", "Not logged in · Please run /login");
    await t.click("coder-a");
    expect(t.continued()).toHaveLength(2);
    expect((await t.record("coder-a"))!.continues).toBe(2);
  });
  it("counts as a try", async () => {
    const t = await setup();
    await t.fail("coder-a");
    await t.click("coder-a");
    await t.fail("coder-a");
    t.later(reset + minute);
    await t.check();
    expect(t.continued()).toEqual(["coder-a"]);
  });
  it("lets the next message be the test after a refused content check, and when the session was used", async () => {
    const t = await setup();
    t.agent("coder-a").provider = "codex";
    await t.fail("coder-a", "This content was flagged for possible cybersecurity risk.");
    await t.fail("coder-a", "This content was flagged for possible cybersecurity risk.");
    expect(await t.click("coder-a")).toEqual({ released: true });
    expect(await t.record("coder-a")).toMatchObject({ state: "probing" });
    await t.fail("coder-b");
    await t.cancel("coder-b");
    await t.click("coder-b");
    expect(await t.record("coder-b")).toMatchObject({ state: "probing" });
    expect(t.continued()).toEqual([]);
  });
  it("shows a refusal by Paseo as one, keeps the member marked and lets no held message go", async () => {
    const t = await setup({ on: false });
    await t.fail("coder-a", "Not logged in · Please run /login");
    await t.send("coder-a", "one");
    t.paseo.error = new Error("Pi process exited. Reload agent before sending another message.");
    await t.click("coder-a");
    t.later(minute);
    await t.check();
    await t.drain();
    expect(t.got()).toEqual(["coder-a:continue"]);
    const row = (await readResearch({ workspaceId: "wks" }, t.f.ctx)).members.find(member => member.id === "coder-a")!;
    expect(row).toMatchObject({ status: "unavailable", outage: { state: "unavailable", reason: "signed_out", refusal: "Pi process exited. Reload agent before sending another message." } });
    expect(row.outage).not.toHaveProperty("continues");
    expect(await t.feed()).toEqual([]);
    // No file keeps the text.
    const files = (await readdir(t.home, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
    expect((await Promise.all(files.map(entry => readFile(join(entry.parentPath, entry.name), "utf8")))).join()).not.toContain("Pi process");
    // Paseo keeps the refused prompt without a turn. The next click still works.
    t.shown(t.agent("coder-a").id, { type: "user_message", clientMessageId: t.sends[0]!.options.messageId });
    t.paseo.error = undefined;
    await t.click("coder-a");
    expect(t.continued()).toHaveLength(2);
    expect(await t.view("coder-a")).not.toHaveProperty("refusal");
  });
  it("continues a member after its first unknown error, once, while it waits for a test message", async () => {
    const t = await setup({ on: false });
    await t.fail("coder-a", "Something new");
    await t.check();
    expect(await t.view("coder-a")).toMatchObject({ state: "probing", reason: "unknown", canContinue: true });
    expect(await t.click("coder-a")).toEqual({ released: true });
    expect(t.got()).toEqual(["coder-a:continue"]);
    expect(await t.view("coder-a")).toMatchObject({ state: "probing", continues: "sent" });
    expect(await t.view("coder-a")).not.toHaveProperty("canContinue");
    expect(await t.click("coder-a")).toEqual({ released: false });
    expect(t.got()).toEqual(["coder-a:continue"]);
  });
  it("sends one continue when Try again is clicked twice at once while waiting for a test", async () => {
    const t = await setup({ on: false });
    await t.fail("coder-a", "Something new");
    await t.check();
    expect(await t.view("coder-a")).toMatchObject({ state: "probing", reason: "unknown", canContinue: true });
    await Promise.all([t.click("coder-a"), t.click("coder-a")]);
    expect(t.continued()).toEqual(["coder-a"]);
    expect(await t.record("coder-a")).toMatchObject({ continues: 1, probe: { deliveryId: t.sends[0]!.options.messageId } });
    await t.check();
    await t.drain();
    expect(t.continued()).toEqual(["coder-a"]);
  });
  it("sends no continue when Try again is clicked while a waiting message is already on its way", async () => {
    const t = await setup({ on: false });
    await t.fail("coder-a", "Something new");
    await t.check();
    const call = hold();
    t.paseo.during = async () => { call.markReached(); await call.wait; };
    const sending = t.send("coder-a", "one");
    await call.reached;
    expect(await t.view("coder-a")).not.toHaveProperty("canContinue");
    const clicked = t.click("coder-a");
    call.release();
    await sending;
    expect(await clicked).toEqual({ released: false });
    expect(t.got()).toEqual(["coder-a:one"]);
    expect(t.continued()).toEqual([]);
  });
  it("offers no continue in that state after refused content, after a use of the session and while a test message is on its way", async () => {
    const t = await setup({ on: false });
    t.agent("coder-a").provider = "codex";
    await t.fail("coder-a", "This content was flagged for possible cybersecurity risk.");
    await t.fail("coder-b", "Something new");
    await t.cancel("coder-b");
    await t.check();
    for (const member of ["coder-a", "coder-b"]) {
      expect(await t.view(member)).toMatchObject({ state: "probing" });
      expect(await t.view(member)).not.toHaveProperty("canContinue");
      expect(await t.click(member)).toEqual({ released: false });
    }
    await t.fail("coder-b", "Something new");
    t.later(5 * minute); await t.check();
    expect(await t.view("coder-b")).toMatchObject({ state: "probing", canContinue: true });
    await t.send("coder-b", "one");
    expect(t.got()).toEqual(["coder-b:one"]);
    expect(await t.view("coder-b")).not.toHaveProperty("canContinue");
    expect(await t.click("coder-b")).toEqual({ released: false });
    expect(t.continued()).toEqual([]);
  });
  it("waits for a free slot and then goes without another click", async () => {
    const t = await setup({ on: false });
    await setTeamConcurrency({ workspaceId: "wks", policy: { perProvider: { claude: 1 } } }, t.f.ctx);
    t.agent("coder-b").status = "running";
    await t.fail("coder-a");
    await t.click("coder-a");
    expect(t.continued()).toEqual([]);
    expect(await t.view("coder-a")).toMatchObject({ continues: "planned" });
    t.agent("coder-b").status = "idle";
    await t.check();
    expect(t.continued()).toEqual(["coder-a"]);
  });
});

describe("the switch", () => {
  it("is saved on the host only, for one Workspace, and ends with the Swarm", async () => {
    const t = await setup();
    const files = async () => (await readdir(t.home, { recursive: true })).filter(path => path.includes("automatic-continue") && path.endsWith(".json"));
    expect(await files()).toHaveLength(1);
    expect((await readdir(t.f.root, { recursive: true })).filter(path => path.includes("continue"))).toEqual([]);
    expect(await automaticContinue({ ...t.scope, workspaceId: "other" })).toBe(false);
    expect((await readResearch({ workspaceId: "wks" }, t.f.ctx)).automaticContinue).toBe(true);
    await writeFile(join(t.home, (await files())[0]!), "{");
    expect(await automaticContinue(t.scope)).toBe(false);
    await t.set(true);
    expect(await files()).toHaveLength(1);
    const { file } = await readResearch({ workspaceId: "wks" }, t.f.ctx);
    expect(await deleteTeam({ projectId: t.scope.projectId, file: file! }, t.f.ctx)).toMatchObject({ files: [file], fileFailures: [] });
    expect(await files()).toEqual([]);
    expect(await automaticContinue(t.scope)).toBe(false);
  });
  it("continues a member whose wait is already over when it is turned on, also after a plugin restart", async () => {
    const t = await setup({ on: false });
    await t.fail("coder-a");
    t.later(reset);
    await t.check();
    expect(await t.record("coder-a")).toMatchObject({ state: "probing" });
    await t.set(true);
    expect(t.continued()).toEqual(["coder-a"]);
  });
  it("looks again by itself after a plugin restart", async () => {
    const t = await setup();
    t.agent("coder-a").status = "running";
    await t.fail("coder-a");
    t.later(reset);
    await t.check();
    expect(t.continued()).toEqual([]);
    t.agent("coder-a").status = "idle";
    t.restart();
    resumeOutages(t.f.ctx.paseo);
    await vi.waitFor(() => expect(t.continued()).toEqual(["coder-a"]), { timeout: 8_000 });
  }, 15_000);
  it("says in the notice that the plugin goes on by itself", async () => {
    const t = await setup();
    await t.fail("coder-a");
    t.later(5 * second);
    await t.check();
    expect(t.told).toEqual([expect.stringMatching(/the usage limit is reached\. The plugin sends "continue" to it in about 4 h 11 min\.$/)]);
    t.later(reset);
    await t.check();
    expect(t.told).toHaveLength(1);
  });
});

it("sends only once after denied ownership, a lost answer, and a restart", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.later(reset);
  const fencedAtSend: boolean[] = [];
  t.paseo.during = async () => { fencedAtSend.push(fence.on); };
  t.paseo.reading = () => { fence.on = true; };
  await t.check();

  fence.on = false;
  t.paseo.reading = () => {};
  t.paseo.error = new Error("agent_request_outcome_unknown");
  await t.check();
  t.restart();
  t.later(10 * minute);
  await t.check();

  expect(t.continued()).toEqual(["coder-a"]);
  expect(fencedAtSend).toEqual([false]);
  expect(await t.record("coder-a")).toMatchObject({ continues: 1 });
});

it("sends “continue” to a member of a provider with its own name, after the time in its text", async () => {
  const t = await setup();
  t.agent("coder-a").provider = "claude-work";
  await t.fail("coder-a");
  await t.check();
  expect(t.continued()).toEqual([]);
  t.later(reset);
  await t.check();
  expect(t.continued()).toEqual(["coder-a"]);
});
