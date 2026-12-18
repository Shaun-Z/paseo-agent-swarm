import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as outages from "../server/member-outage";
import { openOutages, recordTurn, registerOutages, releaseMember, resumeOutages } from "../server/member-outage";
import { drainMessageOutbox, holdExpiry, openMessageOutbox, type QueueItem } from "../server/provider-queue";
import { applyResearch } from "../server/research-team";
import { ensureTeamStorage } from "../server/team-environment";
import { createTeamSendMessageTool, drainTeamQueue, registerConcurrencyHooks, setTeamConcurrency } from "../server/team-messenger";
import { MEMBER_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";
import { readFileSync } from "node:fs";
import { protocolDir } from "../scripts/kernel";
import Ajv2020 from "ajv/dist/2020.js";
import { drainMessageOutbox as drainItems, expireOverdueMessages } from "../server/provider-queue";
import { shadowRuntime, startShadowRuntime } from "../server/shadow/runtime";
import { sendWaitingMessage } from "../server/team-messenger";

const minute = 60_000, hour = 60 * minute, start = Date.parse("2026-12-14T02:00:00Z");
const limit = "You've hit your 5-hour limit · resets 11:10pm (America/Phoenix) · out of usage credits";
/** 11:10 pm in Phoenix and the margin. */
const open = Date.parse("2026-12-14T06:11:00Z");
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

/** Only the date is fake. The tests call `drain` where the plugin's timers would. */
async function setup({ limits }: { limits?: Record<string, number> } = {}) {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-hold-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  const models = [{ id: "m", label: "M", isSelectable: true }];
  f.setProvidersSnapshot({ entries: ["claude", "opencode"].map(provider => ({ provider, enabled: true, status: "ready", modes: [{ id: "auto" }], models })) });
  const team = teamFixture();
  for (const member of team.members) member.launchSnapshot = { ...member.launchSnapshot, provider: "claude" };
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  // Paseo's own queue is empty: it has taken each message into a turn.
  const ref = f.ctx.paseo.agents.ref.bind(f.ctx.paseo.agents);
  f.ctx.paseo.agents.ref = (id: string) => Object.assign(ref(id), { queue: { list: async () => ({ items: [] }) } }) as never;
  const notifications = { send: vi.fn(async () => ({ status: "sent" })) };
  let stopOutages = registerOutages({ notifications } as never);
  const startQueue = () => registerConcurrencyHooks({ addHook() {}, notifications } as never);
  let stopQueue = startQueue();
  onTestFinished(async () => { stopOutages(); stopQueue(); await f.cleanup(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); });
  if (limits) await setTeamConcurrency({ workspaceId: "wks", policy: { perProvider: limits } }, f.ctx);
  const scope = { root: await realpath(f.root), projectId: f.projects[0]!.id, workspaceId: "wks", teamId: team.id };
  const agent = (memberId: string) => f.agents.findLast(entry => entry.labels[MEMBER_LABEL] === memberId && !entry.archivedAt)!;
  let turn = 0;
  const end = (memberId: string, outcome: object, turnId = `turn-${++turn}`) => recordTurn(scope, f.ctx.paseo, { agentId: agent(memberId).id, memberId,
    provider: agent(memberId).provider, turnId, outcome: outcome as never });
  const tools = new Map<string, ReturnType<typeof createTeamSendMessageTool>>();
  return { f, home, scope, agent, notifications, end,
    reload: () => { stopOutages(); stopOutages = registerOutages({ notifications } as never); },
    stopQueue: () => { stopQueue(); stopQueue = () => {}; }, startQueue: () => { stopQueue = startQueue(); },
    fail: (memberId: string, message = limit) => end(memberId, { kind: "failed", error: { message } }),
    good: (memberId: string) => end(memberId, { kind: "completed" }),
    cancel: (memberId: string) => end(memberId, { kind: "canceled", reason: "user" }),
    async send(from: string, to: string, body: string) {
      const sender = agent(from);
      tools.set(from, tools.get(from) ?? createTeamSendMessageTool({ projectRoot: f.root, projectId: scope.projectId, projectName: "Demo", workspaceId: "wks",
        teamId: team.id, senderMemberId: from, senderAgentId: sender.id, paseo: f.ctx.paseo, ensureStorage: ensureTeamStorage }));
      return tools.get(from)!.execute({ toMemberId: to, threadId: "t", summary: body, body }, { agent: { id: sender.id, workspaceId: "wks" } } as never);
    },
    drain: () => drainTeamQueue(scope, f.ctx.paseo),
    later: (ms: number) => vi.setSystemTime(Date.now() + ms),
    /** What Paseo got, as "member:body". */
    got: () => f.sends.map(({ agentId, text }) => `${f.agents.find(entry => entry.id === agentId)!.labels[MEMBER_LABEL]}:${text.trim().split("\n").at(-1)}`),
    items: async () => (await openMessageOutbox(scope)).items,
    outage: async (memberId: string) => (await openOutages(scope)).find(memberId),
  };
}

describe("messages for a member that cannot work", () => {
  it("sends directly, without the outbox, while everybody works", async () => {
    const t = await setup();
    const result = await t.send("lead", "coder-a", "one");
    expect(result.structuredContent).toMatchObject({ deliveryStatus: "accepted" });
    expect(result.structuredContent).not.toHaveProperty("recipientAvailability");
    await t.fail("coder-b");
    await t.send("lead", "coder-a", "two");
    expect(t.got()).toEqual(["coder-a:one", "coder-a:two"]);
    expect(await t.items()).toEqual([]);
  });

  it.each([["without a limit", undefined], ["with a limit", { claude: 3 }]])("holds them, then sends one, then the rest after a good turn (%s)", async (_name, limits) => {
    const t = await setup({ limits });
    await t.fail("coder-a");
    const held = await t.send("lead", "coder-a", "one");
    expect(held.isError).toBeUndefined();
    expect(held.text).toBe("Message #1 waits because coder-a cannot work now. It can probably work again in about 4 h 11 min.");
    expect(held.structuredContent).toMatchObject({ deliveryStatus: "queued", recipientAvailability: { state: "unavailable", retryAfterMs: 251 * minute } });
    expect(JSON.stringify(held)).not.toMatch(/limit/);
    expect(held.structuredContent).not.toHaveProperty("recipientAvailability.reason");
    await t.send("coder-b", "coder-a", "two");
    await t.send("lead", "coder-b", "for b");
    // Far beyond the normal 30 minutes.
    vi.setSystemTime(open - 1);
    expect(await t.drain()).toBe(true);
    expect(t.got()).toEqual(["coder-b:for b"]);
    t.later(1);
    await t.drain();
    await t.drain();
    expect(t.got()).toEqual(["coder-b:for b", "coder-a:one"]);
    const third = await t.send("lead", "coder-a", "three");
    expect(third.text).toBe("Message #4 waits until coder-a has shown that it can work again.");
    expect(third.structuredContent).toMatchObject({ recipientAvailability: { state: "probing" } });
    await t.good("coder-a");
    await t.drain();
    expect(t.got()).toEqual(["coder-b:for b", "coder-a:one", "coder-a:two", "coder-a:three"]);
    expect((await t.items()).every(item => item.status === "delivered")).toBe(true);
  });

  it("holds the rest again when the first message fails, and never sends that one again", async () => {
    const t = await setup();
    await t.fail("coder-a", "odd error");
    await t.send("lead", "coder-a", "one");
    await t.send("lead", "coder-a", "two");
    expect(t.got()).toEqual(["coder-a:one"]);
    t.later(10 * minute);
    t.agent("coder-a").status = "running";
    await t.drain();
    expect(t.got()).toEqual(["coder-a:one"]);
    // The session is idle a moment before the plugin hears of the failure.
    t.agent("coder-a").status = "error";
    await t.drain();
    await t.fail("coder-a", "odd error");
    await t.drain();
    expect(t.got()).toEqual(["coder-a:one"]);
    t.later(minute);
    await t.drain();
    expect(t.got()).toEqual(["coder-a:one", "coder-a:two"]);
  });

  it("does not let a held member block others of the same provider under a limit", async () => {
    const t = await setup({ limits: { claude: 1 } });
    await t.fail("coder-a");
    await t.send("lead", "coder-a", "one");
    await t.send("lead", "coder-b", "two");
    expect(t.got()).toEqual(["coder-b:two"]);
  });

  it("preserves the held expiry while provider capacity prevents even the first probe", async () => {
    const t = await setup({ limits: { claude: 1 } });
    await t.fail("coder-a");
    await t.send("lead", "coder-a", "one");
    await t.send("lead", "coder-a", "two");
    expect((await t.items()).map(item => item.hold?.remainingMs)).toEqual([30 * minute, 30 * minute]);

    t.agent("coder-b").status = "running";
    vi.setSystemTime(open);
    await t.drain();
    expect(t.got()).toEqual([]);
    t.later(31 * minute);
    await t.drain();
    expect(t.got()).toEqual([]);
    expect((await t.items()).map(({ status, hold }) => [status, hold?.remainingMs]))
      .toEqual([["queued", 30 * minute], ["queued", 30 * minute]]);
  });

  it("starts a message held when it is submitted during probing", async () => {
    const t = await setup({ limits: { claude: 1 } });
    t.agent("coder-b").status = "running";
    await t.fail("coder-a", "Not logged in · Please run /login");
    await expect(releaseMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx)).resolves.toEqual({ released: true });

    const result = await t.send("lead", "coder-a", "submitted during probing");
    expect(result.structuredContent).toMatchObject({ deliveryStatus: "queued", recipientAvailability: { state: "probing" } });
    expect(await t.items()).toMatchObject([{
      status: "queued", expiresAt: start + 24 * hour,
      hold: { hardEnd: start + 24 * hour, remainingMs: 30 * minute },
    }]);
    expect(t.got()).toEqual([]);
  });

  it("persists a message submitted during probing as held before the first drain", async () => {
    const t = await setup({ limits: { claude: 1 } });
    t.agent("coder-b").status = "running";
    await t.fail("coder-a", "Not logged in · Please run /login");
    await expect(releaseMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx)).resolves.toEqual({ released: true });

    let atFirstDrain: QueueItem[] | undefined;
    const original = outages.outageGate;
    const gate = vi.spyOn(outages, "outageGate").mockImplementationOnce(async (...args) => {
      atFirstDrain = await t.items();
      return original(...args);
    });
    onTestFinished(() => { gate.mockRestore(); });
    await t.send("lead", "coder-a", "during probing");

    expect(atFirstDrain).toMatchObject([{
      status: "queued", expiresAt: start + 24 * hour,
      hold: { hardEnd: start + 24 * hour, remainingMs: 30 * minute },
    }]);
  });

  it("resumes each waiting message with its saved lifetime after a good turn", async () => {
    const t = await setup({ limits: { claude: 1 } });
    t.agent("coder-b").status = "running";
    expect((await t.send("lead", "coder-a", "before the outage")).structuredContent)
      .toMatchObject({ deliveryStatus: "queued" });
    t.later(7 * minute);
    await t.fail("coder-a", "Not logged in · Please run /login");
    await t.drain();
    expect((await t.send("lead", "coder-a", "during the outage")).structuredContent)
      .toMatchObject({ deliveryStatus: "queued" });
    expect((await t.items()).map(item => item.hold?.remainingMs)).toEqual([23 * minute, 30 * minute]);

    t.later(2 * hour);
    await t.good("coder-a");
    const resumedAt = Date.now();
    await t.drain();
    expect(await t.outage("coder-a")).toBeUndefined();
    expect((await t.items()).map(({ status, expiresAt, hold }) => [status, expiresAt, hold?.remainingMs])).toEqual([
      ["queued", resumedAt + 23 * minute, undefined],
      ["queued", resumedAt + 30 * minute, undefined],
    ]);
    expect(t.got()).toEqual([]);
  });

  it("holds a waiting message if the outage was recorded before its deadline and draining runs later", async () => {
    const t = await setup({ limits: { claude: 1 } });
    t.agent("coder-b").status = "running";
    expect((await t.send("lead", "coder-a", "already queued")).structuredContent).toMatchObject({ deliveryStatus: "queued" });
    t.stopQueue();
    t.later(30 * minute - 1);
    await t.fail("coder-a", "Not logged in · Please run /login");
    expect(await t.outage("coder-a")).toMatchObject({ state: "unavailable" });

    t.later(2);
    t.startQueue();
    await t.drain();
    expect(await t.items()).toMatchObject([{
      status: "queued", expiresAt: start + 24 * hour,
      hold: { hardEnd: start + 24 * hour, remainingMs: 1 },
    }]);
    expect(t.got()).toEqual([]);
  });

  it("counts time after the good turn if the outbox is drained later", async () => {
    const t = await setup({ limits: { claude: 1 } });
    t.agent("coder-b").status = "running";
    await t.fail("coder-a", "Not logged in · Please run /login");
    await t.send("lead", "coder-a", "held");
    expect(await t.items()).toMatchObject([{ status: "queued", hold: { remainingMs: 30 * minute } }]);
    t.stopQueue();
    t.later(hour);
    await t.good("coder-a");
    expect(await t.outage("coder-a")).toBeUndefined();

    t.later(31 * minute);
    t.startQueue();
    await t.drain();
    expect(await t.items()).toMatchObject([{ status: "expired", expiryReason: "timeout" }]);
    expect(t.got()).toEqual([]);
  });

  it("keeps the order when a member works again while older messages still wait", async () => {
    const t = await setup();
    await t.fail("coder-a");
    await t.send("lead", "coder-a", "one");
    await t.good("coder-a");
    await t.send("lead", "coder-a", "two");
    expect(t.got()).toEqual(["coder-a:one", "coder-a:two"]);
  });

  it("tries members of one provider one after the other, the Orchestrator first", async () => {
    const t = await setup();
    for (const memberId of ["coder-a", "coder-b", "lead"]) await t.fail(memberId);
    await t.send("lead", "coder-a", "a");
    await t.send("lead", "coder-b", "b");
    await t.send("coder-a", "lead", "lead");
    vi.setSystemTime(open);
    await t.drain();
    await t.drain();
    expect(t.got()).toEqual(["lead:lead"]);
    t.later(29_999);
    await t.drain();
    expect(t.got()).toHaveLength(1);
    t.later(1);
    await t.drain();
    expect(t.got()).toEqual(["lead:lead", "coder-a:a"]);
    t.later(30_000);
    await t.drain();
    expect(t.got()).toEqual(["lead:lead", "coder-a:a", "coder-b:b"]);
  });

  it.each(["still running", "failed"] as const)("spaces same-provider probes when the first is %s at 30 seconds", async outcome => {
    const t = await setup();
    for (const member of ["coder-a", "coder-b"]) await t.fail(member);
    await t.send("lead", "coder-a", "first probe");
    await t.send("lead", "coder-a", "must wait for the first probe");
    await t.send("lead", "coder-b", "peer probe");
    vi.setSystemTime(open);
    await t.drain();
    expect(t.got()).toEqual(["coder-a:first probe"]);

    t.agent("coder-a").status = "running";
    t.later(29_999);
    await t.drain();
    expect(t.got()).toEqual(["coder-a:first probe"]);
    if (outcome === "failed") {
      t.agent("coder-a").status = "error";
      await t.fail("coder-a", limit.replace("11:10pm", "4:10am"));
    }

    t.later(1);
    await t.drain();
    if (outcome === "failed") {
      expect(t.got()).toEqual(["coder-a:first probe"]);
      expect(await t.outage("coder-b")).toMatchObject({ state: "unavailable", nextTryAt: open + 5 * hour });
    } else {
      expect(t.got()).toEqual(["coder-a:first probe", "coder-b:peer probe"]);
      expect((await t.items()).find(item => item.message.body === "must wait for the first probe")?.status).toBe("queued");
    }
  });

  it("moves the others when the first try shows that the limit still holds", async () => {
    const t = await setup();
    for (const memberId of ["coder-a", "coder-b"]) await t.fail(memberId);
    await t.send("lead", "coder-a", "a");
    await t.send("lead", "coder-b", "b");
    vi.setSystemTime(open);
    await t.drain();
    await t.fail("coder-a", limit.replace("11:10pm", "4:10am"));
    t.later(30_000);
    await t.drain();
    expect(t.got()).toEqual(["coder-a:a"]);
    expect(await t.outage("coder-b")).toMatchObject({ state: "unavailable", nextTryAt: open + 5 * hour, failures: 1 });
  });

  it("sends nothing more, and holds nothing again, when a turn is reported again after a reload", async () => {
    const t = await setup();
    const failed = { kind: "failed", error: { message: "odd error" } }, canceled = { kind: "canceled", reason: "user" };
    await t.end("coder-a", failed, "failed");
    for (const body of ["one", "two", "three"]) await t.send("lead", "coder-a", body);
    await t.end("coder-a", canceled, "canceled");
    t.later(minute);
    await t.drain();
    expect(t.got()).toEqual(["coder-a:one", "coder-a:two"]);
    t.reload();
    await t.end("coder-a", canceled, "canceled");
    t.later(minute);
    t.agent("coder-a").status = "running";
    await t.drain();
    expect(t.got()).toHaveLength(2);
    t.agent("coder-a").status = "idle";
    await t.end("coder-a", { kind: "completed" }, "good");
    await t.drain();
    t.reload();
    await t.end("coder-a", failed, "failed");
    await t.send("lead", "coder-a", "four");
    expect(t.got()).toEqual(["one", "two", "three", "four"].map(body => `coder-a:${body}`));
  });

  it("goes on when the user cancels the test turn, or when its end was never reported", async () => {
    const t = await setup();
    await t.fail("coder-a", "odd error");
    for (const body of ["one", "two", "three"]) await t.send("lead", "coder-a", body);
    t.agent("coder-a").status = "running";
    t.later(30_000);
    t.agent("coder-a").status = "idle";
    await t.cancel("coder-a");
    await t.drain();
    expect(t.got()).toEqual(["coder-a:one", "coder-a:two"]);
    t.agent("coder-a").status = "running";
    t.later(hour);
    await t.drain();
    expect(t.got()).toHaveLength(2);
    t.agent("coder-a").status = "idle";
    await t.drain();
    t.later(29_999);
    await t.drain();
    expect(t.got()).toHaveLength(2);
    t.later(1);
    await t.drain();
    expect(t.got()).toEqual(["coder-a:one", "coder-a:two", "coder-a:three"]);
  });

  it("goes on after the user's click", async () => {
    const t = await setup();
    await t.fail("coder-a");
    await t.send("lead", "coder-a", "one");
    await releaseMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx);
    await vi.waitFor(() => expect(t.got()).toEqual(["coder-a:one"]));
  });

  it("goes on by itself after a plugin reload", async () => {
    const t = await setup();
    await t.fail("coder-a");
    await t.send("lead", "coder-a", "one");
    t.stopQueue();
    // The member works again, so nothing but the waiting message is left to do.
    await t.good("coder-a");
    t.startQueue();
    onTestFinished(registerOutages({ notifications: t.notifications } as never));
    resumeOutages(t.f.ctx.paseo);
    await vi.waitFor(() => expect(t.got()).toEqual(["coder-a:one"]));
  });

  it("gives a message up after 24 hours and tells the sender and the user, as today", async () => {
    const t = await setup();
    await t.fail("coder-a", "Not logged in · Please run /login");
    const held = await t.send("lead", "coder-a", "one");
    expect(held.text).toBe("Message #1 waits because coder-a cannot work now. It is not known how long this takes.");
    t.later(24 * hour - 1);
    await t.drain();
    expect((await t.items())[0]).toMatchObject({ status: "queued" });
    t.later(1);
    await t.drain();
    expect((await t.items())[0]).toMatchObject({ status: "expired", expiryReason: "timeout", notified: true });
    expect(t.notifications.send).toHaveBeenCalledWith(expect.objectContaining({ title: "Swarm message expired" }));
    expect(t.got()).toEqual([]);
    expect((await t.send("lead", "coder-b", "two")).text).toContain("Your message #1 to coder-a expired after 1440 min.");
  });

  it("stops the expiry until the outage ends, also for a test that Paseo did not take and for the messages behind it", async () => {
    const t = await setup();
    await t.fail("coder-a", "Not logged in · Please run /login");
    for (const body of ["one", "two"]) await t.send("lead", "coder-a", body);
    const ref = t.f.ctx.paseo.agents.ref;
    t.f.ctx.paseo.agents.ref = (id: string) => Object.assign(ref(id), { send: async () => { throw new Error("The daemon is busy."); } }) as never;
    await releaseMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx);
    await vi.waitFor(async () => expect((await t.items())[0]).toMatchObject({ status: "sending" }));
    for (const ms of [0, 31 * minute, 22 * hour]) {
      t.later(ms);
      await t.drain();
      expect(await t.items()).toMatchObject([{ status: "sending", hold: { remainingMs: 30 * minute } }, { status: "queued", hold: { remainingMs: 30 * minute } }]);
    }
    await t.good("coder-a");
    await t.drain();
    for (const item of await t.items()) {
      expect(item).toMatchObject({ expiresAt: Date.now() + 30 * minute });
      expect(item.hold).not.toHaveProperty("remainingMs");
    }
    t.f.ctx.paseo.agents.ref = ref;
    await t.drain();
    expect(t.got()).toEqual(["coder-a:one", "coder-a:two"]);
  });

  it("stops and goes on when the outage begins and ends, also if the queue runs much later", async () => {
    const t = await setup({ limits: { claude: 1 } });
    t.agent("coder-b").status = "running";
    for (const to of ["coder-a", "lead"]) await t.send("coder-b", to, to);
    t.stopQueue();
    const left = async () => (await t.items()).map(({ expiresAt, hold }) => [hold?.remainingMs, expiresAt - Date.now()]);
    t.later(10 * minute);
    await t.fail("coder-a", "Not logged in · Please run /login");
    expect(await left()).toEqual([[20 * minute, 24 * hour - 10 * minute], [undefined, 20 * minute]]);
    t.later(5 * minute);
    await t.fail("coder-a", "Not logged in · Please run /login");
    expect((await left())[0]).toEqual([20 * minute, 24 * hour - 15 * minute]);
    await t.good("coder-a");
    expect(await left()).toEqual([[undefined, 20 * minute], [undefined, 15 * minute]]);
    t.later(20 * minute);
    t.startQueue();
    await t.drain();
    expect((await t.items()).map(item => item.status)).toEqual(["expired", "expired"]);
  });

  it("records the outage and its end also when the outbox is damaged", async () => {
    const t = await setup({ limits: { claude: 1 } });
    t.agent("coder-b").status = "running";
    await t.send("lead", "coder-a", "one");
    t.stopQueue();
    const name = (await readdir(t.home, { recursive: true })).find(path => /\/outbox\/.*json$/.test(path))!;
    const before = await readFile(join(t.home, name), "utf8");
    await writeFile(join(t.home, name), "{");
    await t.fail("coder-a");
    expect(await t.outage("coder-a")).toMatchObject({ state: "unavailable" });
    expect(await readFile(join(t.home, name), "utf8")).toBe("{");
    // The next pass stops the expiry when the outbox can be read again.
    await writeFile(join(t.home, name), before);
    t.startQueue();
    await t.drain();
    expect(await t.items()).toMatchObject([{ status: "queued", hold: { remainingMs: 30 * minute } }]);
    await writeFile(join(t.home, name), "{");
    await t.good("coder-a");
    expect(await t.outage("coder-a")).toBeUndefined();
  });

  it("does not stop the expiry of a message that Paseo may have from before the outage", async () => {
    const t = await setup({ limits: { claude: 1 } });
    const ref = t.f.ctx.paseo.agents.ref;
    t.f.ctx.paseo.agents.ref = (id: string) => Object.assign(ref(id), { send: async () => { throw new Error("The daemon is busy."); } }) as never;
    await t.send("lead", "coder-a", "one");
    expect(await t.items()).toMatchObject([{ status: "sending" }]);
    await t.fail("coder-a", "Not logged in · Please run /login");
    await t.drain();
    expect((await t.items())[0]).not.toHaveProperty("hold");
    t.later(30 * minute);
    await t.drain();
    expect(await t.items()).toMatchObject([{ status: "uncertain" }]);
  });

  it("gives a message to a session that was replaced up at once, as today", async () => {
    const t = await setup();
    await t.fail("coder-a");
    await t.send("lead", "coder-a", "one");
    t.agent("coder-a").archivedAt = "now";
    await t.drain();
    expect((await t.items())[0]).toMatchObject({ status: "expired", expiryReason: "inactive" });
  });

  it("sends directly, as always, when the recipient is not bound", async () => {
    const t = await setup();
    await t.fail("coder-a");
    const name = (await readdir(t.f.root, { recursive: true })).find(path => path.includes(".runtime") && path.endsWith(`${t.scope.teamId}.json`))!;
    const file = join(t.f.root, name), runtime = JSON.parse(await readFile(file, "utf8"));
    runtime.members = runtime.members.filter((member: { id: string }) => member.id !== "coder-a");
    await writeFile(file, JSON.stringify(runtime));
    const result = await t.send("lead", "coder-a", "one");
    expect(result.structuredContent).toMatchObject({ deliveryStatus: "accepted" });
    expect(result.text).toContain("The Swarm runtime bindings need repair.");
    expect(t.got()).toEqual(["coder-a:one"]);
  });

  it("keeps the expiry stopped when a switch tried the message and was cancelled", async () => {
    const t = await setup({ limits: { claude: 1 } });
    t.agent("coder-b").status = "running";
    await t.fail("coder-a");
    await t.send("lead", "coder-a", "one");
    const { message: { deliveryId } } = (await t.items())[0]!;
    const tried = await sendWaitingMessage(t.scope, t.f.ctx.paseo, deliveryId, async () => {});
    expect(tried).toMatchObject({ status: "queued", hold: { remainingMs: 30 * minute } });
    t.later(31 * minute);
    await t.drain();
    expect(await t.items()).toMatchObject([{ status: "queued", expiresAt: start + 24 * hour }]);
  });

  it("looks less often while nothing can go out", async () => {
    const t = await setup();
    await t.fail("coder-a", "Not logged in · Please run /login");
    await t.send("lead", "coder-a", "one");
    expect(await t.drain()).toBe("held");
    await t.good("coder-a");
    expect(await t.drain()).toBe(true);
  });

  it("refuses an uncapped send if the recipient is out and its existing outbox is damaged", async () => {
    const t = await setup();
    await t.fail("coder-a");
    await t.send("lead", "coder-a", "already held");
    t.stopQueue();
    const name = (await readdir(t.home, { recursive: true })).find(path => /\/outbox\/.*json$/.test(path))!;
    const file = join(t.home, name);
    await writeFile(file, "{");
    t.startQueue();

    expect(await t.send("lead", "coder-a", "must not bypass")).toMatchObject({ isError: true });
    expect(t.got()).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("{");
  });

  it("sends at once when the outbox or the record of a Swarm without a limit is damaged", async () => {
    const t = await setup();
    await t.fail("coder-a");
    await t.send("lead", "coder-a", "one");
    await t.good("coder-a");
    await vi.waitFor(async () => expect(await t.drain()).toBe(false));
    const files = (await readdir(t.home, { recursive: true })).filter(path => /\/(availability|outbox)\/.*json$/.test(path));
    expect(files).toHaveLength(2);
    for (const file of files) await writeFile(join(t.home, file), "{");
    expect((await t.send("lead", "coder-a", "two")).structuredContent).toMatchObject({ deliveryStatus: "accepted" });
    for (const file of files) expect(await readFile(join(t.home, file), "utf8")).toBe("{");
  });
});

describe("Shadow beside held messages", () => {
  /** The observation must fit the protocol, or the kernel refuses it. */
  const drainStage = () => {
    const ajv = new Ajv2020({ strict: false });
    for (const name of ["common", "shadow"]) ajv.addSchema(JSON.parse(readFileSync(join(protocolDir(), "schema", `${name}.json`), "utf8")), name);
    return ajv.compile({ $ref: "shadow#/$defs/stage.drain" });
  };

  it.each([undefined, { claude: 3 }])("observes a held message and goes on to the next recipient (limits %j)", async limits => {
    const t = await setup({ limits });
    onTestFinished(startShadowRuntime());
    const { observer } = shadowRuntime(t.f.ctx.paseo)!;
    const seen: { operation: string; stage: string; outcome: string; data: Record<string, unknown> }[] = [];
    vi.spyOn(observer, "active").mockReturnValue(true);
    vi.spyOn(observer, "attempt").mockImplementation((_scope, operation) => (stage, outcome, data = {}) => { seen.push({ operation, stage, outcome, data }); });
    for (const member of ["coder-a", "coder-b"]) await t.fail(member, member === "coder-a" ? limit : "odd error");
    await t.send("lead", "coder-a", "held");
    await t.send("lead", "coder-b", "test");
    expect(t.got()).toEqual(["coder-b:test"]);
    const stages = seen.filter(({ operation, stage }) => operation === "drain" && stage === "drain");
    const validate = drainStage();
    for (const { data } of stages) expect(validate(data), JSON.stringify(validate.errors)).toBe(true);
    const of = (member: string) => stages.filter(({ data }) => data.to_member_id === member);
    for (const held of of("coder-a")) expect(held).toMatchObject({ outcome: "queued", data: { claimed: false, unavailable: expect.arrayContaining(["availability"]),
      sender_binding: "unchecked", recipient_binding: "unchecked" } });
    expect(of("coder-a").length).toBeGreaterThan(1);
    expect(of("coder-b")).toMatchObject([{ outcome: "allow", data: { claimed: true, sender_binding: "matched", recipient_binding: "matched" } }]);
    t.stopQueue();
  });

  it.each(["the start", "every stage", "the occupancy"])("delivers, holds and expires as usual when %s of an observation fails", async part => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const fail = () => { throw new Error("capture"); };
    const capture = () => part === "the start" ? fail() : part === "every stage" ? fail : () => {};
    const session = { provider: "claude", running: false, occupied: false, state: "idle" as const };
    const item = (seq: number, to: string): QueueItem => ({ provider: "claude", status: "queued", expiresAt: minute, message: { seq, deliveryId: `d${seq}`, threadId: "t",
      fromMemberId: "a", fromAgentId: "a", toMemberId: to, toAgentId: to, summary: "s", body: "b", timestamp: 0 } });
    const items = [item(1, "held"), item(2, "denied"), item(3, "works")], outbox = { items, save: async () => {} };
    await drainItems(outbox, undefined, { sessions: new Map(["held", "denied", "works"].map(id => [id, { ...session, memberId: id }])),
      authorized: async ({ message }) => message.toMemberId !== "denied", settled: async () => undefined, send: async () => {},
      held: ({ message }) => message.toMemberId === "held", capture, occupancy: part === "the occupancy" ? fail : () => {} }, () => 0);
    expect(items.map(({ status }) => status)).toEqual(["queued", "expired", "delivered"]);
    await expireOverdueMessages(outbox, 25 * hour, capture);
    expect(items[0]!.status).toBe("expired");
    expect(warn).toHaveBeenCalled();
  });
});

describe("the expiry of a held message", () => {
  const item = (expiresAt: number): QueueItem => ({ provider: "claude", status: "queued", expiresAt, message: { seq: 1, deliveryId: "d", threadId: "t",
    fromMemberId: "a", fromAgentId: "a", toMemberId: "b", toAgentId: "b", summary: "s", body: "b", timestamp: 0 } });
  it("continues to a healthy recipient when Shadow observes a held delivery", async () => {
    const held = item(minute);
    const healthy = item(minute);
    healthy.message = { ...healthy.message, seq: 2, deliveryId: "healthy", toMemberId: "c", toAgentId: "c" };
    const session = { provider: "claude", running: false, occupied: false, state: "idle" as const };
    const send = vi.fn(async (_queued: QueueItem) => {});

    await drainMessageOutbox({ items: [held, healthy], save: async () => {} }, undefined, {
      sessions: new Map([["b", { ...session, memberId: "b" }], ["c", { ...session, memberId: "c" }]]),
      authorized: async () => true,
      settled: async () => undefined,
      send,
      held: queued => queued === held,
      capture: () => vi.fn(),
    }, () => 0);

    expect(send.mock.calls).toEqual([[healthy]]);
    expect(held.status).toBe("queued");
    expect(healthy.status).toBe("delivered");
  });

  it("does not add lifetime before a message was admitted when recording the outage", () => {
    const queued = item(31 * minute);
    queued.message = { ...queued.message, timestamp: minute };

    expect(holdExpiry(queued, true, 0)).toBe(true);
    expect(queued.hold).toEqual({ hardEnd: minute + 24 * hour, remainingMs: 30 * minute });
  });

  it("does not claim a probe if authorization reaches the held message's hard end", async () => {
    const queued = item(30 * minute);
    expect(holdExpiry(queued, true, 0)).toBe(true);
    const hardEnd = 24 * hour;
    let now = hardEnd - 1;
    const send = vi.fn(async (_queued: QueueItem) => {});
    const claiming = vi.fn(async (_queued: QueueItem) => {});
    const outbox = { items: [queued], save: async () => {} };
    const delivery = {
      sessions: new Map([["b", { provider: "claude", running: false, occupied: false }]]),
      authorized: async () => {
        now = hardEnd;
        return true;
      },
      settled: async () => undefined,
      send,
      claiming,
      out: () => true,
      held: () => false,
    };

    await drainMessageOutbox(outbox, undefined, delivery, () => now);
    expect(queued.status).toBe("queued");
    expect(claiming).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    await drainMessageOutbox(outbox, undefined, delivery, () => now);
    expect(queued).toMatchObject({ status: "expired", expiryReason: "timeout" });
    expect(claiming).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("stops and goes on with the time that was left", () => {
    const value = item(30 * minute);
    expect(holdExpiry(value, false, 0)).toBe(false);
    expect(holdExpiry(value, true, 10 * minute)).toBe(true);
    expect(holdExpiry(value, true, 11 * minute)).toBe(false);
    expect(value.expiresAt).toBe(24 * hour);
    holdExpiry(value, false, 5 * hour);
    expect(value.expiresAt).toBe(5 * hour + 20 * minute);
    holdExpiry(value, true, 5 * hour + minute);
    holdExpiry(value, false, 23 * hour + 50 * minute);
    expect(value.expiresAt).toBe(24 * hour);
  });
  it("never shortens a longer deadline of the policy, and revives nothing", () => {
    const long = item(48 * hour);
    holdExpiry(long, true, hour);
    expect(long.expiresAt).toBe(48 * hour);
    holdExpiry(long, false, 2 * hour);
    expect(long.expiresAt).toBe(48 * hour);
    const over = item(minute);
    expect(holdExpiry(over, true, minute)).toBe(false);
    expect(over.expiresAt).toBe(minute);
  });
});
