import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError } from "../../server/kernel-client";
import { setAutomaticContinue } from "../../server/member-continue";
import { kernelOutageViews, memberTurns, noticeOutages, openOutages, outageViews, recordTurn, registerOutages, releaseMember } from "../../server/member-outage";
import { AvailabilityReports } from "../../server/primary/availability-reports";
import { EffectGate } from "../../server/primary/effect-gate";
import { continueNextSession } from "../../server/primary/session-continue";
import type { SwitchedSwarm, SwitchedSwarms } from "../../server/primary/switched";
import { applyResearch } from "../../server/research-team";
import { CONTINUE_ID } from "../../shared/member-outage";
import { MEMBER_LABEL } from "../../shared/research-team";
import { hold } from "../fixtures/async";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";

/** The kernel serves the Swarm of every test here. */
vi.mock("../../server/shadow/native-guard", async original => ({ ...await original<object>(), nativeFence: async () => new Error("Fixture fence") }));

const second = 1_000, minute = 60 * second, start = Date.parse("2026-12-14T02:00:00Z");
const limit = "You've hit your 5-hour limit · resets 11:10pm (America/Phoenix) · out of usage credits";
const reset = Date.parse("2026-12-14T06:11:00Z") - start;
const swarmId = "swarm_fixture";
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

type Session = { session_id: string; epoch: number };

/** The Driver's side over a kernel that only answers. `pass` is one pass of the loop with nothing to deliver. */
async function setup({ on = true } = {}) {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-driver-continue-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  const models = [{ id: "m", label: "M", isSelectable: true }];
  f.setProvidersSnapshot({ entries: [{ provider: "claude", enabled: true, status: "ready", modes: [{ id: "auto" }], models }] });
  const team = teamFixture();
  for (const member of team.members) member.launchSnapshot = { ...member.launchSnapshot, provider: "claude" };
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const told: string[] = [];
  const stop = registerOutages({ notifications: { send: async ({ body }: { body: string }) => { told.push(body); return { status: "sent" }; } } } as never);
  const directory = join(home, "fence");
  await mkdir(directory, { mode: 0o700 });
  onTestFinished(async () => { stop(); await f.cleanup(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); });
  const scope = { root: await realpath(f.root), projectId: f.projects[0]!.id, workspaceId: "wks", teamId: team.id };
  const ids = ["lead", "coder-a", "coder-b"];
  const agent = (memberId: string) => f.agents.findLast(entry => entry.labels[MEMBER_LABEL] === memberId)!;
  const bound = new Map(ids.map(id => [id, { agentId: agent(id).id, provider: "claude" }]));
  const member = (id: string) => ({ member_id: id, state: "active", generation: 1, session: { session_id: `sess_${id}`, epoch: 1 } as Session | undefined });
  const kernel = { members: ids.map(member), providers: [{ provider: "claude", cap: undefined as number | undefined, occupied: 0, dispatching: 0, queued: 0, uncertain: 0 }],
    rows: new Map<string, object>() as Map<string, object> | undefined, reports: [] as { member: string; state: string; wait?: number }[], open: false };
  const checkAuthority = vi.fn(async (_placement: number) => { if (kernel.open) throw new KernelClientError("conflict", "Fixture", { reason: "transition_in_progress" }); });
  const attachment = { swarmId, modeRevision: 1, availability: true, checkAuthority, request: async (method: string, params: Record<string, any>) => {
    if (method === "driver.availability") {
      kernel.reports.push({ member: params.session.session_id.slice(5), state: params.state, ...("retry_after_ms" in params && { wait: params.retry_after_ms / second }) });
      return { state: params.state, duplicate: false };
    }
    return { members: kernel.members, providers: kernel.providers, record: { placement: { project_ref: "p", workspace_ref: "w" } },
      as_of: { policy_revision: 1, lineage_revision: 1, placement_revision: 7, driver_epoch: 1 } };
  } };
  const record = { phase: "stable", mode: "kernel_primary" } as Record<string, unknown>;
  const fence = { directory, scope: { swarmId }, read: async () => record };
  const gate = new EffectGate(), reloading = new Set<string>(), sends: { to: string; options: Record<string, unknown> }[] = [];
  const timelines = new Map<string, object[]>(), paseo = { during: undefined as undefined | (() => Promise<unknown>), error: undefined as unknown };
  let sequence = 0, turn = 0;
  const shown = (agentId: string, turnId: string) => { timelines.set(agentId, [...timelines.get(agentId) ?? [], { turnId, seqStart: ++sequence, item: { type: "user_message", text: "x" } }]); };
  const ref = f.ctx.paseo.agents.ref;
  f.ctx.paseo.agents.ref = ((id: string) => ({ ...ref(id), queue: { list: async () => ({ items: [] }) }, timeline: { refetch: async () => ({ entries: timelines.get(id) ?? [] }) },
    send: async (_text: string, options: Record<string, unknown>) => {
      sends.push({ to: f.agents.find(entry => entry.id === id)!.labels[MEMBER_LABEL]!, options });
      await paseo.during?.();
      if (paseo.error) throw paseo.error;
    } })) as never;
  const first = async () => "lead" as string | undefined;
  const turns = memberTurns(async () => scope, first);
  const view = async () => ({ members: kernel.members.map(({ member_id, session }) => ({ memberId: member_id, session, binding: bound.get(member_id) })) });
  const reports = new AvailabilityReports(turns, view as never);
  const release = vi.fn(async () => true), wake = vi.fn(async () => {});
  const swarm = { release, wake, outages: async () => { if (!kernel.rows) throw new KernelClientError("kernel_unavailable", "Fixture"); return kernel.rows; }, holdsMessages: true };
  const port = { switched: async () => swarm as unknown as SwitchedSwarm } as unknown as SwitchedSwarms;
  const end = async (memberId: string, outcome: object) => {
    const agentId = bound.get(memberId)!.agentId, turnId = `turn-${++turn}`;
    shown(agentId, turnId);
    await recordTurn(scope, f.ctx.paseo, { agentId, memberId, provider: "claude", turnId, outcome: outcome as never });
  };
  const t = { f, scope, kernel, record, gate, fence, reloading, bound, agent, sends, paseo, release, wake, checkAuthority, attachment, told, shown, turns,
    fail: (memberId: string, message = limit) => end(memberId, { kind: "failed", error: { message } }),
    good: (memberId: string) => end(memberId, { kind: "completed" }),
    cancel: (memberId: string) => end(memberId, { kind: "canceled" }),
    later: (ms: number) => { vi.setSystemTime(Date.now() + ms); },
    set: (value: boolean) => setAutomaticContinue({ workspaceId: "wks", on: value }, f.ctx, port),
    click: (memberId: string) => releaseMember({ workspaceId: "wks", memberId }, f.ctx, port),
    outage: async (memberId: string) => (await openOutages(scope)).find(memberId),
    maintain: () => continueNextSession({ fence, gate, paseo: f.ctx.paseo, scope: async () => scope, orchestrator: first, reloading, bindings: async () => bound } as never, attachment as never),
    report: (sessions: { memberId: string; state: string }[] = []) => reports.beforeOccupancy(attachment as never, kernel.members.map(row => ({ ...row, availability: kernel.rows!.get(row.member_id) })) as never,
      sessions.map(({ memberId, state }) => ({ session: { session_id: `sess_${memberId}`, epoch: 1 }, state })) as never, Date.now()),
    async pass() { await t.report(); return t.maintain(); },
    to: () => sends.map(({ to }) => to),
    views: () => kernelOutageViews(swarm as never, () => outageViews(scope, memberId => bound.get(memberId)?.agentId)),
  };
  if (on) await t.set(true);
  return t;
}

it("sends continue directly to Paseo at the real end, and tells the kernel a longer wait before and after", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.pass();
  expect(t.kernel.reports).toEqual([{ member: "coder-a", state: "unavailable", wait: (reset + 5 * minute) / second }]);
  expect(t.sends).toEqual([]);
  t.later(reset);
  expect(await t.pass()).toBe(true);
  expect(t.sends).toEqual([{ to: "coder-a", options: { activeTurnBehavior: "queue", messageId: expect.stringContaining(CONTINUE_ID) } }]);
  expect(t.checkAuthority).toHaveBeenCalledExactlyOnceWith(7);
  t.later(10 * second);
  await t.pass();
  expect(t.kernel.reports.slice(1)).toEqual([{ member: "coder-a", state: "unavailable", wait: 30 * 60 - 10 }]);
  t.later(20 * minute);
  await t.pass();
  expect(t.to()).toEqual(["coder-a"]);
  await t.good("coder-a");
  t.kernel.rows!.set("coder-a", { state: "unavailable" });
  await t.pass();
  expect(t.kernel.reports.at(-1)).toEqual({ member: "coder-a", state: "available" });
});

it("gives the kernel the plain wait again when the switch is turned off, and sends nothing", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.pass();
  t.later(reset - minute);
  await t.set(false);
  expect(t.wake).toHaveBeenCalled();
  await t.pass();
  expect(t.kernel.reports.at(-1)).toEqual({ member: "coder-a", state: "unavailable", wait: 60 });
  t.later(minute);
  await t.pass();
  expect(t.sends).toEqual([]);
  // On again: the wait of the kernel becomes the longer one.
  await t.set(true);
  await t.report();
  expect(t.kernel.reports.at(-1)).toEqual({ member: "coder-a", state: "unavailable", wait: 300 });
});

it("reports a session that just got continue as busy, so that its slot is not given away", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.later(reset);
  await t.pass();
  const sessions = [{ memberId: "coder-a", state: "idle" }, { memberId: "coder-b", state: "idle" }];
  const states = async () => (await t.report(sessions)).map(({ state }) => state);
  expect(await states()).toEqual(["running", "idle"]);
  // The turn never showed. Nothing blocks the slot for good.
  t.later(31 * second);
  expect(await states()).toEqual(["idle", "idle"]);
});

it("starts one member at a time, the Orchestrator first, and only with a free slot", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.fail("lead");
  await t.report();
  t.later(reset);
  Object.assign(t.kernel.providers[0]!, { cap: 2, occupied: 1, dispatching: 1 });
  expect(await t.pass()).toBe(false);
  t.kernel.providers[0]!.dispatching = 0;
  await t.pass();
  expect(t.to()).toEqual(["lead"]);
  await t.pass();
  expect(t.to()).toEqual(["lead"]);
  t.later(30 * second);
  t.reloading.add(t.agent("coder-a").id);
  await t.pass();
  expect(t.to()).toEqual(["lead"]);
  t.reloading.clear();
  await t.pass();
  expect(t.to()).toEqual(["lead", "coder-a"]);
});

describe("the last look", () => {
  it.each<[string, (t: Awaited<ReturnType<typeof setup>>) => unknown]>([
    ["the user stopped a turn since", t => t.cancel("coder-a")],
    ["the user had a turn that the plugin missed", t => t.shown(t.agent("coder-a").id, "unseen")],
    ["the member was reset or replaced", t => t.bound.set("coder-a", { agentId: t.agent("coder-b").id, provider: "claude" })],
    ["the member was terminated", t => { t.kernel.members.splice(1, 1); }],
    ["the member has no session", t => { t.kernel.members[1]!.session = undefined; }],
    ["the session is archived", t => { t.agent("coder-a").archivedAt = "now"; }],
    ["the host has no record of its session", t => t.bound.delete("coder-a")],
    ["a turn runs", t => { t.agent("coder-a").status = "running"; }],
    ["a switch or a hand-back has begun", t => { t.record.phase = "blocking"; }],
    ["the Swarm went back to Paseo", t => { t.record.mode = "shadow"; }],
    ["the kernel is too old to hold messages", t => { t.attachment.availability = false; }],
  ])("sends nothing when %s", async (_when, change) => {
    const t = await setup();
    await t.fail("coder-a");
    t.later(reset);
    await change(t);
    await t.maintain();
    expect(t.sends).toEqual([]);
  });
  it("asks the kernel directly before the call, and a moment without its consent costs no try", async () => {
    const t = await setup();
    await t.fail("coder-a");
    t.later(reset);
    const before = await t.outage("coder-a");
    t.kernel.open = true;
    for (let pass = 0; pass < 2; pass++) await expect(t.maintain()).rejects.toMatchObject({ reason: "transition_in_progress" });
    expect(t.sends).toEqual([]);
    expect(await t.outage("coder-a")).toEqual(before);
    t.kernel.open = false;
    expect(await t.maintain()).toBe(true);
    expect(await t.maintain()).toBe(false);
    expect(t.sends.map(({ to }) => to)).toEqual(["coder-a"]);
    expect(await t.outage("coder-a")).toMatchObject({ continues: 1 });
  });
});

it("holds the gate until Paseo has answered, so nothing else of this worker changes the Swarm meanwhile", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.later(reset);
  const call = hold(), order: string[] = [];
  t.paseo.during = async () => { call.markReached(); await call.wait; order.push("sent"); };
  const pass = t.maintain();
  await call.reached;
  expect(await t.outage("coder-a")).toMatchObject({ continues: 1 });
  const other = t.gate.withSwarms([swarmId], async () => { order.push("switch"); });
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(order).toEqual([]);
  call.release();
  await Promise.all([pass, other]);
  expect(order).toEqual(["sent", "switch"]);
});

describe("Try again", () => {
  it("saves the wish and wakes the Driver instead of letting a message through", async () => {
    const t = await setup({ on: false });
    await t.fail("coder-a", "Not logged in · Please run /login");
    await t.report();
    t.kernel.rows!.set("coder-a", { state: "unavailable", reason: "signed_out", for_ms: 0, held: 2 });
    expect(await t.click("coder-a")).toEqual({ released: true });
    expect(t.wake).toHaveBeenCalledOnce();
    expect(t.release).not.toHaveBeenCalled();
    expect(t.sends).toEqual([]);
    expect((await t.views()).views.get("coder-a")).toMatchObject({ state: "unavailable", continues: "planned", waiting: 2 });
    await t.pass();
    expect(t.to()).toEqual(["coder-a"]);
    await t.report();
    expect(t.kernel.reports.at(-1)).toEqual({ member: "coder-a", state: "unavailable", wait: 1800 });
    expect((await t.views()).views.get("coder-a")).toMatchObject({ state: "probing", continues: "sent", waiting: 2 });
  });
  it("continues a member that the kernel already lets test, without a release by the kernel", async () => {
    const t = await setup({ on: false });
    await t.fail("coder-a", "Something new");
    await t.report();
    t.kernel.rows!.set("coder-a", { state: "probing", reason: "unknown", for_ms: 0, held: 0 });
    expect((await t.views()).views.get("coder-a")).toMatchObject({ state: "probing", canContinue: true });
    expect(await t.click("coder-a")).toEqual({ released: true });
    expect(t.release).not.toHaveBeenCalled();
    await t.pass();
    expect(t.to()).toEqual(["coder-a"]);
    expect((await t.views()).views.get("coder-a")).toMatchObject({ continues: "sent" });
    await t.pass();
    expect(t.to()).toEqual(["coder-a"]);
  });
  it("asks the kernel to let a message through only after a refused content check or a use of the session", async () => {
    const t = await setup();
    const { agentId } = t.bound.get("coder-a")!;
    t.shown(agentId, "refused");
    await recordTurn(t.scope, t.f.ctx.paseo, { agentId, memberId: "coder-a", provider: "codex", turnId: "refused", outcome: { kind: "failed", error: { message: "This content was flagged for possible cybersecurity risk." } } });
    await t.click("coder-a");
    expect(t.release).toHaveBeenCalledTimes(1);
    await t.fail("coder-b");
    await t.cancel("coder-b");
    await t.click("coder-b");
    expect(t.release).toHaveBeenCalledTimes(2);
    expect(t.wake).toHaveBeenCalledTimes(1);
  });
  it("saves nothing when the kernel does not answer", async () => {
    const t = await setup({ on: false });
    await t.fail("coder-a");
    t.kernel.rows = undefined;
    await expect(t.click("coder-a")).rejects.toThrow("did not confirm");
    expect(await t.outage("coder-a")).not.toHaveProperty("wish");
  });
  it("shows a refusal by Paseo, keeps the member out and lets no message through", async () => {
    const t = await setup({ on: false });
    await t.fail("coder-a", "Not logged in · Please run /login");
    await t.report();
    await t.click("coder-a");
    t.paseo.error = new Error("Pi process exited. Reload agent before sending another message.");
    await t.pass();
    t.kernel.rows!.set("coder-a", { state: "unavailable", reason: "signed_out", for_ms: 0, held: 1 });
    await t.pass();
    expect(t.to()).toEqual(["coder-a"]);
    expect(t.release).not.toHaveBeenCalled();
    // No time again: only the user can end this wait.
    expect(t.kernel.reports.at(-1)).toEqual({ member: "coder-a", state: "unavailable" });
    expect((await t.views()).views.get("coder-a")).toEqual({ state: "unavailable", reason: "signed_out", forMs: 0, waiting: 1,
      refusal: "Pi process exited. Reload agent before sending another message." });
  });
});

it("shows the plugin's own time while it plans continue, and the kernel's otherwise", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.kernel.rows!.set("coder-a", { state: "unavailable", reason: "usage_limit", for_ms: 0, held: 1, retry_after_ms: reset + 5 * minute });
  expect((await t.views()).views.get("coder-a")).toMatchObject({ retryAfterMs: reset, continues: "planned", waiting: 1 });
  await t.set(false);
  expect((await t.views()).views.get("coder-a")).toMatchObject({ retryAfterMs: reset + 5 * minute });
});

it("does not tell the user to write to a member that gets continue", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.later(reset + 6 * minute);
  await noticeOutages(t.scope, t.f.ctx.paseo, new Map([["coder-a", { state: "probing", held: 0 }]]));
  expect(t.told).toEqual([expect.stringMatching(/The plugin sends "continue" to it now\.$/)]);
  expect(await t.outage("coder-a")).toMatchObject({ state: "unavailable" });
});

it("changes the report ID for every wait of memberTurns, and keeps it while the wait is unchanged", async () => {
  const t = await setup({ on: false });
  const read = async (memberId = "coder-a") => {
    const turn = (await t.turns.read(Date.now())).find(item => item.memberId === memberId);
    expect(turn?.report).toBeDefined();
    return turn!.report!;
  };
  const seen = new Map<string, string>();
  const keep = <T extends { id: string }>(report: T) => {
    const content = JSON.stringify(report);
    if (seen.has(report.id)) expect(seen.get(report.id)).toBe(content); else seen.set(report.id, content);
    return report;
  };
  const unchanged = async (expected: object, memberId = "coder-a") => {
    const first = keep(await read(memberId)), second = keep(await read(memberId));
    expect(first).toEqual(second);
    expect(first).toMatchObject(expected);
    return first;
  };

  await t.fail("coder-a", "Unable to connect to API");
  const plain = await unchanged({ state: "unavailable", reason: "network", retryAfterMs: minute });
  expect(plain.id).not.toMatch(/-[cs]\d+$/);
  await t.set(true);
  const planned0 = await unchanged({ state: "unavailable", reason: "network", retryAfterMs: minute + 5 * minute });
  expect(planned0.id).toBe(`${plain.id}-c0`);

  t.later(minute);
  await t.pass();
  const sent1 = await unchanged({ state: "unavailable", reason: "network", retryAfterMs: 30 * minute });
  expect(sent1.id).toBe(`${plain.id}-s1`);

  await t.fail("coder-a", "Unable to connect to API");
  const planned1 = await unchanged({ state: "unavailable", reason: "network", retryAfterMs: 5 * minute + 5 * minute });
  const base2 = planned1.id.replace(/-c\d+$/, "");
  expect(base2).not.toBe(plain.id);
  expect(planned1.id).toBe(`${base2}-c1`);

  t.later(5 * minute);
  await t.pass();
  const sent2 = await unchanged({ state: "unavailable", reason: "network", retryAfterMs: 30 * minute });
  expect(sent2.id).toBe(`${base2}-s2`);

  await t.fail("coder-a", "Unable to connect to API");
  const planned2 = await unchanged({ state: "unavailable", reason: "network", retryAfterMs: 15 * minute + 5 * minute });
  const base3 = planned2.id.replace(/-c\d+$/, "");
  expect(new Set([plain.id, base2, base3]).size).toBe(3);
  expect(planned2.id).toBe(`${base3}-c2`);

  t.later(15 * minute);
  await t.pass();
  const sent3 = await unchanged({ state: "unavailable", reason: "network", retryAfterMs: 30 * minute });
  expect(sent3.id).toBe(`${base3}-s3`);

  await t.fail("coder-a", "Unable to connect to API");
  const exhausted = await unchanged({ state: "unavailable", reason: "network", retryAfterMs: 30 * minute });
  expect(exhausted.id).not.toMatch(/-[cs]\d+$/);
  expect(exhausted.id).not.toBe(plain.id);
  expect(new Set([plain.id, base2, base3, exhausted.id]).size).toBe(4);

  await t.fail("coder-b", "Not logged in · Please run /login");
  const signedOut = await unchanged({ state: "unavailable", reason: "signed_out" }, "coder-b");
  expect(signedOut).not.toHaveProperty("retryAfterMs");
  expect(signedOut.id).not.toMatch(/-[cs]\d+$/);
  t.kernel.rows = new Map([["coder-b", { state: "unavailable", reason: "signed_out", for_ms: 0, held: 0 }]]);
  expect(await t.click("coder-b")).toEqual({ released: true });
  const clicked = await unchanged({ state: "unavailable", reason: "signed_out", retryAfterMs: 5 * minute }, "coder-b");
  expect(clicked.id).toBe(`${signedOut.id}-c0`);

  // No earlier report ID came back with another state or time (keep checked every revisit).
  expect(seen.size).toBeGreaterThanOrEqual(10);
});
