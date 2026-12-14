import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError, type KernelV03Params } from "../../server/kernel-client";
import { availabilityFiles } from "../../server/generated-layer";
import { checkOutages, memberTurns, openOutages, recordTurn, registerOutages } from "../../server/member-outage";
import type { DriverAttachment } from "../../server/primary/attachment";
import { AvailabilityReports } from "../../server/primary/availability-reports";
import type { Members } from "../../server/primary/drain";
import type { SwarmView } from "../../server/primary/paseo-adapter";
import { applyResearch, readResearch } from "../../server/research-team";
import { readTeamFeed } from "../../server/team-messenger";
import { MEMBER_LABEL } from "../../shared/research-team";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";

/** The kernel serves the Swarm of every test here. */
vi.mock("../../server/shadow/native-guard", async original => ({ ...await original<object>(), nativeFence: async () => new Error("Fixture fence") }));

type Report = KernelV03Params<"driver.availability">;
type Record = { state: "unavailable" | "probing"; reason: string; until?: number; id: string; params: string; epoch: number };
const minute = 60_000, start = Date.parse("2026-12-14T02:00:00Z");
const limit = "You've hit your 5-hour limit · resets 11:10pm (America/Phoenix) · out of usage credits";
/** 11:10 pm in Phoenix and the margin. */
const wait = Date.parse("2026-12-14T06:11:00Z") - start;
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

/** The records of SPEC §14.15 for one Swarm, without messages. It outlives a connection, the loop and the plugin. */
class ModelKernel {
  readonly records = new Map<string, Record>();
  readonly epochs = new Map([["lead", 1], ["coder-a", 1], ["coder-b", 1]]);
  readonly calls: { member: string; state: string; id: string; wait?: number; answer: string }[] = [];
  next?: "lose" | "drop" | KernelClientError;
  duringReport?: () => Promise<unknown>;

  attach() {
    const request = async (method: string, params: Report) => {
      if (method !== "driver.availability") throw new Error(`Unexpected ${method}`);
      await this.duringReport?.();
      const next = this.next;
      this.next = undefined;
      if (next === "drop") throw new KernelClientError("kernel_unavailable", "Fixture");
      if (next instanceof KernelClientError) throw next;
      const answer = this.#apply(params);
      if (next === "lose") throw new KernelClientError("kernel_unavailable", "Fixture");
      if (answer instanceof KernelClientError) throw answer;
      return answer;
    };
    return { swarmId: "swarm", availability: true, request } as unknown as DriverAttachment;
  }

  #apply(params: Report) {
    const member = params.session.session_id.slice(5), now = Date.now();
    const call = { member, state: params.state, id: params.report_id, ...("retry_after_ms" in params && { wait: params.retry_after_ms }) };
    const refuse = (code: "conflict", reason?: "operation_conflict") => {
      this.calls.push({ ...call, answer: reason ?? code });
      return new KernelClientError(code, "Fixture", { reason });
    };
    if (params.session.epoch !== this.epochs.get(member)) return refuse("conflict");
    const record = this.records.get(member), text = JSON.stringify(params);
    if (record?.id === params.report_id) {
      if (record.params !== text) return refuse("conflict", "operation_conflict");
      this.calls.push({ ...call, answer: "duplicate" });
      return { state: record.state, duplicate: true };
    }
    this.calls.push({ ...call, answer: "done" });
    if (params.state === "available") this.records.delete(member);
    else this.records.set(member, { state: params.retry_after_ms === 0 ? "probing" : "unavailable", reason: params.reason, id: params.report_id, params: text,
      epoch: params.session.epoch, ...(params.retry_after_ms !== undefined && { until: now + params.retry_after_ms }) });
    return { state: this.records.get(member)?.state ?? "available", duplicate: false };
  }

  rows() {
    return [...this.epochs].map(([member_id, epoch]) => {
      const record = this.records.get(member_id);
      return { member_id, session: { session_id: `sess_${member_id}`, epoch }, ...(record && { availability: { state: record.state, reason: record.reason, for_ms: 0, held: 0 } }) };
    }) as unknown as Members;
  }
}

async function setup() {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-reports-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  const models = [{ id: "m", label: "M", isSelectable: true }];
  f.setProvidersSnapshot({ entries: ["claude", "opencode"].map(provider => ({ provider, enabled: true, status: "ready", modes: [{ id: "auto" }], models })) });
  const team = teamFixture();
  for (const member of team.members) member.launchSnapshot = { ...member.launchSnapshot, provider: "claude" };
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const notifications = { send: vi.fn(async () => ({ status: "sent" })) };
  let stop = registerOutages({ notifications } as never);
  onTestFinished(async () => { stop(); await f.cleanup(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); });
  const scope = { root: await realpath(f.root), projectId: f.projects[0]!.id, workspaceId: "wks", teamId: team.id };
  const agents = new Map(["lead", "coder-a", "coder-b"].map(id => [id, f.agents.findLast(entry => entry.labels[MEMBER_LABEL] === id)!.id]));
  const kernel = new ModelKernel();
  const views = vi.fn(async () => ({ members: kernel.rows().map(({ member_id, session }) => ({ memberId: member_id, session,
    binding: { agentId: agents.get(member_id)!, provider: "claude" } })) }) as unknown as SwarmView);
  const first = vi.fn(async () => "lead" as string | undefined);
  const log: string[] = [];
  const start_ = () => { const turns = memberTurns(async () => scope, first); return { turns, reports: new AvailabilityReports(turns, views, line => { log.push(line); }), attachment: kernel.attach() }; };
  let live = start_(), turn = 0;
  const idle = { lead: "idle", "coder-a": "idle", "coder-b": "idle" } as { [member: string]: string };
  const t = { f, scope, kernel, views, first, idle, notifications, log,
    end: (memberId: string, outcome: object, turnId = `turn-${++turn}`) => recordTurn(scope, f.ctx.paseo, { agentId: agents.get(memberId)!, memberId, provider: "claude", turnId, outcome: outcome as never }),
    fail: (memberId: string, message = limit, turnId?: string) => t.end(memberId, { kind: "failed", error: { message } }, turnId),
    good: (memberId: string) => t.end(memberId, { kind: "completed" }),
    cancel: (memberId: string) => t.end(memberId, { kind: "canceled" }),
    later: (ms: number) => { vi.setSystemTime(Date.now() + ms); },
    /** The plugin hands a message to this member. */
    test: (memberId: string, deliveryId = "dlv") => live.turns.testing(memberId, agents.get(memberId)!, deliveryId, Date.now()),
    /** One pass before an occupancy report. Returns the members that the report names as idle. */
    async pass() {
      const sessions = [...kernel.epochs].map(([id, epoch]) => ({ session: { session_id: `sess_${id}`, epoch }, state: idle[id]! }));
      const shown = await live.reports.beforeOccupancy(live.attachment, kernel.rows(), sessions as never, Date.now());
      return shown.filter(item => item.state === "idle").map(item => item.session.session_id.slice(5));
    },
    /** A pass while the kernel has nothing queued. */
    quiet: () => live.reports.beforeOccupancy(live.attachment, kernel.rows(), [], Date.now()),
    reconnect: () => { live.attachment = kernel.attach(); },
    restartLoop: () => { live = start_(); },
    restartPlugin: () => { stop(); stop = registerOutages({ notifications } as never); live = start_(); },
    replace: (memberId: string) => { agents.set(memberId, `new-${memberId}`); kernel.epochs.set(memberId, kernel.epochs.get(memberId)! + 1); },
    record: async (memberId: string) => (await openOutages(scope)).find(memberId),
    reported: () => kernel.calls.map(({ member, state, wait, answer }) => [member, state, ...(wait === undefined ? [] : [wait / 1000]), answer].join(" ")),
  };
  return t;
}
const everyone = ["lead", "coder-a", "coder-b"];

it("says nothing while everybody works, and reads no session for it", async () => {
  const t = await setup();
  await t.good("coder-a");
  expect(await t.pass()).toEqual(everyone);
  expect(t.kernel.calls).toEqual([]);
  expect(t.views).not.toHaveBeenCalled();
});

it("reports a failed turn once, before the session is named idle, and the good turn that ends it", async () => {
  const t = await setup();
  await t.fail("coder-a");
  const order: string[] = [];
  t.kernel.duringReport = async () => { order.push("report"); };
  order.push(...(await t.pass()).filter(id => id === "coder-a"));
  expect(order).toEqual(["report", "coder-a"]);
  await t.pass();
  expect(t.reported()).toEqual([`coder-a unavailable ${wait / 1000} done`]);
  await t.good("coder-a");
  await t.pass();
  await t.good("coder-a");
  await t.pass();
  expect(t.reported().slice(1)).toEqual(["coder-a available done"]);
  expect(t.kernel.records.size).toBe(0);
});

it("reports without a time when nobody knows one, and also when nothing is queued", async () => {
  const t = await setup();
  await t.fail("coder-a", "Not logged in · Please run /login");
  await t.quiet();
  expect(t.reported()).toEqual(["coder-a unavailable done"]);
  // An idle loop reads Paseo only when it has something to say.
  const reads = t.views.mock.calls.length;
  await t.quiet();
  expect(t.views).toHaveBeenCalledTimes(reads);
});

it("says nothing for a canceled turn, and the next message is the test again", async () => {
  const t = await setup();
  await t.fail("coder-a", "odd error");
  await t.pass();
  await t.test("coder-a");
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  await t.cancel("coder-a");
  expect(await t.pass()).toEqual(everyone);
  expect(t.reported()).toEqual(["coder-a unavailable 0 done"]);
});

it("reports a member whose test was canceled as ready for the next test to a kernel that does not know the outage", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.test("coder-a");
  await t.cancel("coder-a");
  await t.pass();
  // Without a time, the kernel would hold the messages until the user acts.
  expect(t.reported()).toEqual(["coder-a unavailable 0 done"]);
  expect(t.kernel.records.get("coder-a")).toMatchObject({ state: "probing" });
});

it.each(["lose", "drop"] as const)("compares again after a lost answer (%s)", async how => {
  const t = await setup();
  await t.fail("coder-a");
  t.kernel.next = how;
  await expect(t.pass()).rejects.toMatchObject({ code: "kernel_unavailable" });
  t.reconnect();
  t.later(minute);
  expect(await t.pass()).toEqual(everyone);
  // The kernel keeps the time of the first report.
  expect(t.reported()).toEqual(how === "lose" ? [`coder-a unavailable ${wait / 1000} done`, `coder-a unavailable ${wait / 1000 - 60} operation_conflict`]
    : [`coder-a unavailable ${wait / 1000 - 60} done`]);
  expect(t.kernel.records.get("coder-a")).toMatchObject({ until: start + wait });
});

it("never repeats an unanswered report after a newer turn", async () => {
  const t = await setup();
  await t.fail("coder-a", "odd error", "turn-old");
  t.kernel.next = "drop";
  await expect(t.pass()).rejects.toThrow();
  await t.fail("coder-a", "Not logged in · Please run /login", "turn-new");
  t.reconnect();
  await t.pass();
  expect(t.reported()).toEqual(["coder-a unavailable done"]);

  t.kernel.next = "lose";
  await t.fail("coder-a", "odd error");
  await expect(t.pass()).rejects.toThrow();
  await t.good("coder-a");
  t.reconnect();
  await t.pass();
  expect(t.reported().at(-1)).toBe("coder-a available done");
  expect(t.kernel.records.size).toBe(0);
});

it("sends a turn that ends while a report is on its way with the next pass", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.kernel.duringReport = async () => { t.kernel.duringReport = undefined; await t.good("coder-a"); };
  await t.pass();
  await t.pass();
  expect(t.reported()).toEqual([`coder-a unavailable ${wait / 1000} done`, "coder-a available done"]);
});

it("keeps the idle session back while the kernel takes no further report, also for longer than 30 s", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.kernel.next = new KernelClientError("busy", "Fixture", { retryAfterMs: minute });
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  t.later(minute - 1);
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  expect(t.kernel.calls).toEqual([]);
  t.later(1);
  expect(await t.pass()).toEqual(everyone);
  expect(t.reported()).toEqual([`coder-a unavailable ${wait / 1000 - 60} done`]);
});

it("tells the kernel about a good turn at once, although it takes no further outage now", async () => {
  const t = await setup();
  await t.fail("coder-a", "odd error");
  await t.pass();
  await t.fail("coder-a", "odd error");
  t.kernel.next = new KernelClientError("busy", "Fixture", { retryAfterMs: minute });
  await t.pass();
  await t.good("coder-a");
  expect(await t.pass()).toEqual(everyone);
  expect(t.reported().at(-1)).toBe("coder-a available done");
});

it("goes on when the kernel refuses a report, and compares again with the next connection", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.kernel.next = new KernelClientError("conflict", "Fixture", { reason: "not_kernel_primary" });
  expect(await t.pass()).toEqual(everyone);
  await t.pass();
  expect(t.kernel.calls).toEqual([]);
  t.reconnect();
  await t.pass();
  expect(t.reported()).toEqual([`coder-a unavailable ${wait / 1000} done`]);
});

it("looks again at a session that did not match after the next connection", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.views.mockImplementationOnce(async () => ({ members: [] }) as unknown as SwarmView);
  await t.pass();
  await t.pass();
  expect(t.kernel.calls).toEqual([]);
  t.reconnect();
  await t.pass();
  expect(t.reported()).toEqual([`coder-a unavailable ${wait / 1000} done`]);
});

it("reports nothing about a session that was replaced", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.replace("coder-a");
  expect(await t.pass()).toEqual(everyone);
  const reads = t.views.mock.calls.length;
  await t.pass();
  await t.quiet();
  expect(t.kernel.calls).toEqual([]);
  expect(t.views).toHaveBeenCalledTimes(reads);
  // A message for the new session tests it, but that is no failure of it.
  await t.test("coder-a");
  t.restartLoop();
  await t.pass();
  expect(t.kernel.calls).toEqual([]);
});

it("holds an idle session back until its turn was reported, at most 30 s, over a restart of the loop and the plugin", async () => {
  const t = await setup();
  await t.fail("coder-a", "odd error");
  await t.pass();
  await t.test("coder-a");
  t.idle["coder-a"] = "running";
  await t.pass();
  t.later(60 * minute);
  t.idle["coder-a"] = "idle";
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  t.later(10_000);
  t.restartLoop();
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  t.later(10_000);
  t.restartPlugin();
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  t.later(9_999);
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  t.later(1);
  expect(await t.pass()).toEqual(everyone);
  expect(await t.pass()).toEqual(everyone);

  // The next message starts its own time, and so does a session that worked in between.
  await t.test("coder-a", "next");
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  t.later(20_000);
  t.idle["coder-a"] = "running";
  await t.pass();
  t.idle["coder-a"] = "idle";
  t.later(20_000);
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  await t.fail("coder-a", "odd error");
  expect(await t.pass()).toEqual(everyone);
});

it("keeps the waiting time when a message that was leased before the failure goes out after it", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.test("coder-a");
  t.idle["coder-a"] = "running";
  await t.pass();
  expect(t.reported()).toEqual([`coder-a unavailable ${wait / 1000} done`]);
});

it("never takes an older good turn for the last one when a failure could not be saved", async () => {
  const t = await setup();
  await t.fail("coder-b", "odd error");
  await t.good("coder-a");
  t.kernel.records.set("coder-a", { state: "probing", reason: "unknown", id: "x", params: "", epoch: 1 });
  const { home, file } = (await availabilityFiles())[0]!, folder = dirname(join(home, file));
  await chmod(folder, 0o500);
  await expect(t.fail("coder-a", "odd error")).rejects.toThrow().finally(() => chmod(folder, 0o700));
  await t.pass();
  expect(t.reported()).toEqual(["coder-b unavailable 0 done"]);
});

it("compares after a restart: a failure with the time that is left, a good turn, and nothing it does not know", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.fail("coder-b", "Not logged in · Please run /login");
  await t.pass();
  // The kernel is away.
  t.later(2 * wait);
  await t.good("coder-b");
  t.kernel.records.delete("coder-a");
  // No turn of the Orchestrator was ever seen during an outage.
  t.kernel.records.set("lead", { state: "probing", reason: "unknown", id: "x", params: "", epoch: 1 });
  t.restartPlugin();
  await t.pass();
  expect(t.reported().slice(2)).toEqual(["coder-a unavailable 0 done", "coder-b available done"]);
});

it("takes a damaged record for nothing, and repairs the kernel with the next good turn", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.pass();
  const { unreadable: _none, ...book } = await openOutages(t.scope);
  expect(book.members).toHaveLength(1);
  const { home, file } = (await availabilityFiles())[0]!;
  await writeFile(join(home, file), "{");
  t.restartPlugin();
  expect(await t.pass()).toEqual(everyone);
  expect(t.kernel.calls).toHaveLength(1);
  await t.good("coder-a");
  await t.pass();
  expect(t.reported().at(-1)).toBe("coder-a available done");
});

it("knows nothing while its record cannot be read, names everybody as idle, and logs it once for each connection", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.fail("coder-b");
  // Both wait for the same time, so it has to ask for the Orchestrator.
  t.first.mockRejectedValue(new Error("The Project\ncannot be found."));
  expect(await t.pass()).toEqual(everyone);
  await t.quiet();
  expect(await t.pass()).toEqual(everyone);
  expect(t.kernel.calls).toEqual([]);
  expect(t.log).toEqual(["Swarm swarm: the plugin could not read its record of members that cannot work. Delivery goes on (The Project cannot be found.)"]);
  t.reconnect();
  await t.pass();
  expect(t.log).toHaveLength(2);
  t.first.mockResolvedValue("lead");
  await t.pass();
  expect(t.reported()).toEqual([expect.stringMatching(/^coder-. unavailable/), expect.stringMatching(/^coder-. unavailable/)]);
});

it("ends the 30 s also when the idle time cannot be saved, and forgets it when the session works again", async () => {
  const t = await setup();
  await t.fail("coder-a", "odd error");
  await t.pass();
  await t.test("coder-a");
  const { home, file } = (await availabilityFiles())[0]!, folder = dirname(join(home, file));
  await chmod(folder, 0o500);
  onTestFinished(() => chmod(folder, 0o700));
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  t.later(29_999);
  t.reconnect();
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  expect((await t.record("coder-a"))!.probe).not.toHaveProperty("idleSince");
  t.later(1);
  expect(await t.pass()).toEqual(everyone);
  expect(t.log).toEqual(Array.from({ length: 2 }, () => expect.stringContaining("could not write its record")));

  t.idle["coder-a"] = "running";
  await t.pass();
  t.idle["coder-a"] = "idle";
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  // What could not be saved is saved later, with the time of then.
  const seen = Date.now();
  t.later(10_000);
  await chmod(folder, 0o700);
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  expect(await t.record("coder-a")).toMatchObject({ probe: { idleSince: seen } });
  // A saved time that cannot be removed does not count for the next idle time.
  await chmod(folder, 0o500);
  t.idle["coder-a"] = "running";
  await t.pass();
  t.idle["coder-a"] = "idle";
  t.later(20_000);
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
});

it("gives the next test its own 30 s when the idle time of the one before could not be saved", async () => {
  const t = await setup();
  await t.fail("coder-a", "odd error");
  await t.pass();
  await t.test("coder-a");
  const { home, file } = (await availabilityFiles())[0]!, folder = dirname(join(home, file));
  onTestFinished(() => chmod(folder, 0o700));
  await chmod(folder, 0o500);
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  t.later(30_000);
  expect(await t.pass()).toEqual(everyone);
  await chmod(folder, 0o700);
  await t.test("coder-a", "next");
  await chmod(folder, 0o500);
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  t.later(30_000);
  expect(await t.pass()).toEqual(everyone);
});

it("writes into the Feed only what a kernel that knows about outages holds messages for", async () => {
  const t = await setup();
  const feed = async () => ((await readTeamFeed({ workspaceId: "wks" }, t.f.ctx)).events ?? []).map(({ kind, memberId }) => `${memberId} ${kind}`);
  // No connection has asked for reports: the kernel is older, or away since the plugin start.
  await t.fail("coder-a");
  await t.good("coder-a");
  await t.fail("coder-a", "odd error");
  expect(await feed()).toEqual([]);
  await t.quiet();
  // The outage goes on, and its next failure is listed once.
  await t.fail("coder-a", "odd error");
  await t.fail("coder-a", "odd error");
  expect(await feed()).toEqual(["coder-a member-unavailable"]);
  t.restartPlugin();
  await t.fail("coder-a", "odd error");
  await t.good("coder-a");
  expect(await feed()).toEqual(["coder-a member-unavailable", "coder-a member-available"]);
});

it("tries members that wait for the same time 30 s apart, the Orchestrator first, also when it comes last", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.pass();
  await t.fail("coder-b");
  await t.pass();
  expect(t.reported()).toEqual([`coder-a unavailable ${wait / 1000} done`, `coder-b unavailable ${wait / 1000 + 30} done`]);
  await t.fail("lead");
  await t.pass();
  expect(t.reported().slice(2).sort()).toEqual([`coder-a unavailable ${wait / 1000 + 60} done`, `lead unavailable ${wait / 1000} done`]);
  // The distance is saved, so nothing moves with a restart.
  t.restartPlugin();
  await t.pass();
  expect(t.reported().slice(4).sort()).toEqual(["coder-a", "coder-b", "lead"].map((id, index) => `${id} unavailable ${wait / 1000 + [60, 30, 0][index]!} duplicate`));
});

it("gives the others the new time under a new ID when the first one reaches the limit again", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.fail("coder-b");
  await t.pass();
  t.later(wait);
  await t.test("coder-a");
  await t.fail("coder-a", "You've hit your weekly limit");
  await t.pass();
  expect(t.kernel.calls.map(call => call.answer)).toEqual(["done", "done", "done", "done"]);
  expect(new Set(t.kernel.calls.map(call => call.id)).size).toBe(4);
  expect(t.reported().slice(2).sort()).toEqual(["coder-a unavailable 1800 done", "coder-b unavailable 1830 done"]);
});

it("leaves notices, waiting times and the plugin's own queue alone while the kernel serves the Swarm", async () => {
  const t = await setup();
  await t.fail("coder-a", "odd error");
  t.later(10 * minute);
  await checkOutages(t.scope, t.f.ctx.paseo);
  expect(await t.record("coder-a")).toMatchObject({ state: "unavailable", nextTryAt: start });
  // The panel shows this record only as last known. The kernel has the state.
  expect((await readResearch({ workspaceId: "wks" }, t.f.ctx)).members.flatMap(member => member.outage ?? [])).toEqual([expect.objectContaining({ lastKnown: true })]);
  await t.good("coder-a");
  expect(t.notifications.send).not.toHaveBeenCalled();
  expect(await t.record("coder-a")).toBeUndefined();
});

it("takes the provider's reset time under the kernel too, and reports it under a new ID", async () => {
  const t = await setup();
  const resetsAt = start + 90 * minute;
  t.f.ctx.paseo.providers.listUsage = (async () => ({ providers: [{ providerId: "claude", status: "available",
    windows: [{ usedPct: 100, resetsAt: new Date(resetsAt).toISOString(), durationSeconds: 18_000 }] }] })) as never;
  await t.fail("coder-a", "You've hit your weekly limit");
  await vi.waitFor(async () => expect(await t.record("coder-a")).toMatchObject({ resetAt: resetsAt, revision: 1 }));
  vi.setSystemTime(start);
  await t.pass();
  expect(t.reported()).toEqual(["coder-a unavailable 5460 done"]);
  expect(t.kernel.calls[0]!.id).toMatch(/-1$/);
});

it("asks a second time for the usage under the kernel too, without a new turn", async () => {
  const t = await setup();
  const usage = vi.fn(async () => ({ providers: [] }));
  t.f.ctx.paseo.providers.listUsage = usage as never;
  await t.fail("coder-a", "You've hit your weekly limit");
  await vi.waitFor(() => expect(usage).toHaveBeenCalledTimes(1));
  // Only the clock is simulated, so the timer runs for the rest of the time. `waitFor` moves the clock.
  vi.setSystemTime(start + 6 * minute - 50);
  await checkOutages(t.scope, t.f.ctx.paseo);
  expect(usage).toHaveBeenCalledTimes(1);
  t.later(50);
  await vi.waitFor(async () => expect(await t.record("coder-a")).not.toHaveProperty("usageCheckAt"));
  expect(usage).toHaveBeenCalledTimes(2);
});

it.each(["lose", "drop"] as const)("after a lost answer to A, a newer failure B is the only report sent after reconnect (%s)", async how => {
  const t = await setup();
  await t.fail("coder-a", "odd error", "turn-A");
  t.kernel.next = how;
  await expect(t.pass()).rejects.toMatchObject({ code: "kernel_unavailable" });
  const beforeReconnect = t.kernel.calls.length;
  // The newer failure is recorded before the reconnect; A's answer never arrived.
  await t.fail("coder-a", "Not logged in · Please run /login", "turn-B");
  t.reconnect();
  expect(await t.pass()).toEqual(everyone);
  expect(t.kernel.calls.length - beforeReconnect).toBe(1);
  expect(t.kernel.calls.at(-1)).toMatchObject({ member: "coder-a", state: "unavailable", answer: "done" });
  expect(t.kernel.records.get("coder-a")).toMatchObject({ reason: "signed_out" });
  if (how === "lose") expect(t.kernel.calls[0]!.id).not.toBe(t.kernel.calls.at(-1)!.id);
});

it("reports available at once while an outage report is still waiting for its busy time", async () => {
  const t = await setup();
  await t.fail("coder-a", "odd error");
  await t.pass();
  await t.fail("coder-a", "another error");
  t.kernel.next = new KernelClientError("busy", "Fixture", { retryAfterMs: 5 * minute });
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  expect(t.kernel.calls).toHaveLength(1);
  await t.good("coder-a");
  // No clock advance: available is never held back by busy.
  expect(await t.pass()).toEqual(everyone);
  expect(t.reported().at(-1)).toBe("coder-a available done");
  expect(t.kernel.records.size).toBe(0);
});

it("keeps the saved idle start of the 30 s limit across a restart of the plugin", async () => {
  const t = await setup();
  await t.fail("coder-a", "odd error");
  await t.pass();
  await t.test("coder-a");
  t.idle["coder-a"] = "running";
  await t.pass();
  t.idle["coder-a"] = "idle";
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  const since = Date.now();
  expect(await t.record("coder-a")).toMatchObject({ probe: { idleSince: since } });
  t.restartPlugin();
  t.later(29_999);
  expect(await t.pass()).toEqual(["lead", "coder-b"]);
  t.later(1);
  expect(await t.pass()).toEqual(everyone);
});
