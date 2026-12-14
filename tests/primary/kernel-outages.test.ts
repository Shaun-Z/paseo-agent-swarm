import { appendFile, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError } from "../../server/kernel-client";
import { checkOutages, memberTurns, noticeOutages, openOutages, recordTurn, registerOutages, releaseMember } from "../../server/member-outage";
import { ExpiryWatch } from "../../server/primary/expiry-watch";
import type { ExpiredMessage, SwitchedSwarm, SwitchedSwarms } from "../../server/primary/switched";
import { applyResearch, readResearch } from "../../server/research-team";
import { createTeamSendMessageTool, highestNativeSeq, noteKernelExpiry, readTeamFeed, registerConcurrencyHooks } from "../../server/team-messenger";
import { MEMBER_LABEL } from "../../shared/research-team";
import { teamFeedFile } from "../../shared/team-storage";
import { hold } from "../fixtures/async";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";

const fence = vi.hoisted(() => ({ on: true }));
vi.mock("../../server/shadow/native-guard", async original => ({ ...await original<object>(), nativeFence: async () => fence.on ? new Error("Fixture fence.") : undefined }));

const minute = 60_000, start = Date.parse("2026-12-14T02:00:00Z");
const limit = "You've hit your 5-hour limit · resets 11:10pm (America/Phoenix) · out of usage credits";
const wait = Date.parse("2026-12-14T06:11:00Z") - start;
afterEach(() => { fence.on = true; vi.useRealTimers(); vi.unstubAllEnvs(); });

type Row = { state: "unavailable" | "probing"; reason: string; for_ms: number; retry_after_ms?: number; held: number };

async function setup() {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-kernel-outage-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  const models = [{ id: "m", label: "M", isSelectable: true }];
  f.setProvidersSnapshot({ entries: ["claude", "opencode"].map(provider => ({ provider, enabled: true, status: "ready", modes: [{ id: "auto" }], models })) });
  const team = teamFixture();
  for (const member of team.members) member.launchSnapshot = { ...member.launchSnapshot, provider: "claude" };
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const notifications = { answer: "sent", send: vi.fn(async (_notice: { key: string; title: string; body: string; open?: object }) => ({ status: notifications.answer })) };
  const start_ = () => [registerOutages({ notifications } as never), registerConcurrencyHooks({ notifications, addHook: () => () => {} } as never)];
  let stops = start_();
  onTestFinished(async () => { stops.forEach(stop => stop()); await f.cleanup(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); });
  const scope = { root: await realpath(f.root), projectId: f.projects[0]!.id, workspaceId: "wks", teamId: team.id };
  const agent = (memberId: string) => f.agents.findLast(entry => entry.labels[MEMBER_LABEL] === memberId)!;
  /** The kernel as the rest of the plugin sees it. `rows` undefined: it does not answer. */
  const kernel = { rows: new Map<string, Row>() as Map<string, Row> | undefined, old: false, seq: 40, availability: undefined as object | undefined, released: true as boolean | Error };
  const swarm = {
    status: async () => { if (!kernel.rows) throw new KernelClientError("kernel_unavailable", "Fixture"); return { providers: [], as_of: { read_at_ms: start } }; },
    outages: async () => { if (!kernel.rows) throw new KernelClientError("kernel_unavailable", "Fixture"); return kernel.old ? undefined : kernel.rows; },
    get holdsMessages() { return !kernel.old; },
    release: vi.fn(async () => { if (kernel.released instanceof Error) throw kernel.released; return kernel.released; }),
    send: vi.fn(async () => ({ seq: ++kernel.seq, toAgentId: "x", ...(kernel.availability && { availability: kernel.availability }) })),
    feed: async () => ({ messages: [], live: true }),
  };
  const switched = vi.fn(async () => swarm as unknown as SwitchedSwarm | undefined);
  const port = { switched } as unknown as SwitchedSwarms;
  let turn = 0;
  const end = (memberId: string, outcome: object) => recordTurn(scope, f.ctx.paseo, { agentId: agent(memberId).id, memberId, provider: "claude", turnId: `turn-${++turn}`, outcome: outcome as never });
  const tool = (memberId = "lead") => createTeamSendMessageTool({ projectRoot: scope.root, projectId: scope.projectId, projectName: f.projects[0]!.name, workspaceId: "wks", teamId: team.id,
    senderMemberId: memberId, senderAgentId: agent(memberId).id, paseo: f.ctx.paseo, kernel: port, ensureStorage: async () => ({}) });
  const t = { f, scope, team, kernel, swarm, switched, port, notifications, agent,
    fail: (memberId: string, message = limit) => end(memberId, { kind: "failed", error: { message } }),
    good: (memberId: string) => end(memberId, { kind: "completed" }),
    later: (ms: number) => { vi.setSystemTime(Date.now() + ms); },
    /** The kernel has taken the Driver's report. */
    out: (memberId: string, row: Partial<Row> = {}) => { kernel.rows!.set(memberId, { state: "unavailable", reason: "usage_limit", for_ms: 5 * minute, held: 0, ...row }); },
    look: () => noticeOutages(scope, f.ctx.paseo, kernel.rows!),
    told: () => notifications.send.mock.calls.map(([{ title, body }]) => `${title}: ${body}`),
    record: async (memberId: string) => (await openOutages(scope)).find(memberId),
    row: async (memberId: string) => { const read = await readResearch({ workspaceId: "wks" }, f.ctx, port); return { ...read.members.find(member => member.id === memberId)!, unreadable: read.unreadableOutages }; },
    release: (memberId: string) => releaseMember({ workspaceId: "wks", memberId }, f.ctx, port),
    send: async (from = "lead", to = "coder-a") => await tool(from).execute({ toMemberId: to, threadId: "t", summary: "S", body: "B" }, { agent: { id: agent(from).id, workspaceId: "wks" } } as never) as { text: string; structuredContent?: object; isError?: boolean },
    /** The member goes on in a new session. */
    replace: async (memberId: string) => {
      const member = team.members.find(entry => entry.id === memberId)!;
      member.launchSnapshot = { ...member.launchSnapshot, provider: "opencode" };
      fence.on = false;
      await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
      fence.on = true;
    },
    restart: () => { stops.forEach(stop => stop()); stops = start_(); },
    ledger: async () => (await readFile(join(scope.root, teamFeedFile(team.id)), "utf8")).trim().split("\n").map(line => JSON.parse(line) as { seq: number; status?: string }),
  };
  return t;
}
const expired = (t: Awaited<ReturnType<typeof setup>>, seq: number, more: Partial<ExpiredMessage> = {}): ExpiredMessage =>
  ({ seq, deliveryId: `dlv_${seq}`, senderMemberId: "lead", openAgentId: t.agent("lead").id, recipient: "coder-a", minutes: 30, ...more });

it("shows the kernel's state and the waiting messages, not the record of the Driver", async () => {
  const t = await setup();
  await t.fail("coder-a", "Not logged in · Please run /login");
  expect(await t.row("coder-a")).not.toHaveProperty("outage");
  t.out("coder-a", { retry_after_ms: wait, held: 3 });
  t.out("coder-b", { state: "probing", reason: "network" });
  expect((await t.row("coder-a"))).toMatchObject({ status: "unavailable", outage: { state: "unavailable", reason: "usage_limit", forMs: 5 * minute, retryAfterMs: wait, waiting: 3 } });
  expect((await t.row("coder-b")).outage).toEqual({ state: "probing", reason: "network", forMs: 5 * minute, waiting: 0 });
  expect((await t.row("coder-a")).outage).not.toHaveProperty("lastKnown");
});

it.each(["no answer", "a switch is open"])("shows the plugin's record as last known when there is %s", async why => {
  const t = await setup();
  await t.fail("coder-a");
  if (why === "no answer") t.kernel.rows = undefined;
  else t.switched.mockResolvedValue(undefined);
  expect((await t.row("coder-a")).outage).toEqual({ state: "unavailable", reason: "usage_limit", forMs: 0, retryAfterMs: wait, lastKnown: true });
});

it("shows and tells nothing with a kernel that does not know about outages", async () => {
  const t = await setup();
  t.kernel.old = true;
  await t.fail("coder-a");
  expect(await t.row("coder-a")).not.toHaveProperty("outage");
  t.kernel.rows = undefined;
  expect(await t.row("coder-a")).not.toHaveProperty("outage");
  await t.good("coder-a");
  expect(t.told()).toEqual([]);
});

it("releases a member through the kernel and remembers it for a hand-back", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await expect(t.release("coder-a")).resolves.toEqual({ released: true });
  expect(t.swarm.release).toHaveBeenCalledExactlyOnceWith("coder-a");
  expect(await t.record("coder-a")).toMatchObject({ state: "probing" });
  // The kernel decides, also when the plugin has no record.
  await expect(t.release("coder-b")).resolves.toEqual({ released: true });
});

it("changes nothing when the kernel does not release the member", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.kernel.released = false;
  await expect(t.release("coder-a")).resolves.toEqual({ released: false });
  t.kernel.released = new KernelClientError("kernel_unavailable", "Fixture");
  await expect(t.release("coder-a")).rejects.toThrow("did not confirm");
  t.switched.mockResolvedValue(undefined);
  await expect(t.release("coder-a")).rejects.toThrow("switching");
  expect(await t.record("coder-a")).toMatchObject({ state: "unavailable" });
});

it("tells the user once that members stopped, after the kernel knows it", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.fail("coder-b");
  t.later(10_000);
  await t.look();
  expect(t.told()).toEqual([]);
  t.out("coder-a", { retry_after_ms: wait });
  t.out("coder-b", { retry_after_ms: wait });
  await t.look();
  await t.look();
  t.restart();
  await t.look();
  expect(t.told()).toEqual([expect.stringMatching(/^2 Swarm members stopped: .*usage limit is reached.*about 4 h 11 min/)]);
});

it("does not name a stopped member in the notice about another one before the kernel knows it", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.fail("coder-b");
  t.later(10_000);
  t.out("coder-a", { retry_after_ms: wait });
  await t.look();
  expect(t.told()).toHaveLength(1);
  expect(t.told()[0]).not.toMatch(/^2 Swarm members/);
  t.out("coder-b", { retry_after_ms: wait });
  await t.look();
  expect(t.told()).toHaveLength(2);
});

it.each([["nothing waits", 0, 1], ["a message waits", 2, 0]])("says that a member can go on only when nothing waits (%s)", async (_label, held, count) => {
  const t = await setup();
  await t.fail("coder-a");
  t.later(10_000);
  t.out("coder-a");
  await t.look();
  t.later(wait);
  // The kernel ends the waiting time, not the plugin.
  await t.look();
  expect(await t.record("coder-a")).toMatchObject({ state: "unavailable" });
  t.out("coder-a", { state: "probing", held });
  await t.look();
  await t.look();
  expect(t.told().slice(1)).toEqual(Array.from({ length: count }, () => expect.stringContaining("can probably work again, but nothing waits")));
  expect(await t.record("coder-a")).toMatchObject({ state: "probing" });
});

it("keeps a new failure that the kernel's answer does not show yet, and the mark of a running test", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.out("coder-a", { state: "probing" });
  t.later(10_000);
  await t.look();
  expect(await t.record("coder-a")).toMatchObject({ state: "unavailable", nextTryAt: start + wait });
  t.later(wait);
  const turns = memberTurns(async () => t.scope, async () => "lead");
  await turns.testing("coder-a", t.agent("coder-a").id, "dlv", Date.now());
  const told = t.told().length;
  await t.look();
  expect(await t.record("coder-a")).toMatchObject({ probe: { deliveryId: "dlv" } });
  expect(t.told()).toHaveLength(told);
});

it("does not write to the user about a member that is at work", async () => {
  const t = await setup();
  await t.fail("coder-a", "odd error");
  t.out("coder-a", { state: "probing" });
  t.agent("coder-a").status = "running";
  t.later(10_000);
  await t.look();
  expect(t.told()).toEqual([expect.stringContaining("will be tried again with the next message")]);
});

it("tells of an outage that ended before its notice, but only if the kernel can hold messages", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.good("coder-a");
  expect(t.told()).toEqual([]);
  await memberTurns(async () => t.scope, async () => "lead").read(Date.now());
  await t.fail("coder-a");
  await t.good("coder-a");
  expect(t.told()).toEqual([expect.stringContaining("The member works again.")]);
});

it("tells the sender that the recipient cannot work and for how long, without the reason", async () => {
  const t = await setup();
  expect((await t.send()).text).toBe('The kernel took #41 for coder-a in thread "t" and delivers it when the recipient can take it.');
  t.kernel.availability = { state: "unavailable", retry_after_ms: 2 * minute };
  expect(await t.send()).toMatchObject({ text: 'The kernel took #42 for coder-a in thread "t". Message #42 waits because coder-a cannot work now. It can probably work again in about 2 min.',
    structuredContent: { deliveryStatus: "queued", recipientAvailability: { state: "unavailable", retryAfterMs: 2 * minute } } });
  t.kernel.availability = { state: "unavailable" };
  expect((await t.send()).text).toContain("It is not known how long this takes.");
  t.kernel.availability = { state: "probing" };
  expect((await t.send()).text).toContain("waits until coder-a has shown that it can work again");
});

it("tells the user once of an expired message, and its sender in the next answer", async () => {
  const t = await setup();
  await expect(noteKernelExpiry(t.scope, [expired(t, 7)])).resolves.toBe(true);
  await expect(noteKernelExpiry(t.scope, [expired(t, 7)])).resolves.toBe(true);
  t.restart();
  await expect(noteKernelExpiry(t.scope, [expired(t, 7)])).resolves.toBe(true);
  expect(t.told()).toEqual(["Swarm message expired: Your message #7 to coder-a expired after 30 min."]);
  expect(t.notifications.send.mock.calls[0]![0]).toMatchObject({ open: { type: "agent", agentId: t.agent("lead").id } });
  expect((await t.send("coder-b")).text).not.toContain("#7");
  expect((await t.send()).text).toContain("Note: Your message #7 to coder-a expired after 30 min.");
  expect((await t.send()).text).not.toContain("#7");
});

it("keeps the sender's line for after a hand-back, and shows no such message twice", async () => {
  const t = await setup();
  await noteKernelExpiry(t.scope, [expired(t, 7)]);
  fence.on = false;
  expect((await readTeamFeed({ workspaceId: "wks" }, t.f.ctx)).messages).toEqual([]);
  expect((await t.send()).text).toContain("Note: Your message #7 to coder-a expired after 30 min.");
  // Native numbers never repeat one of the kernel.
  expect(await highestNativeSeq(t.scope)).toBe(8);
});

it("gives the sender's line to the member, also in a new session and after a restart, and to nobody else", async () => {
  const t = await setup();
  // The host could not read the sessions when the message expired.
  await noteKernelExpiry(t.scope, [expired(t, 7, { openAgentId: undefined })]);
  expect(t.notifications.send.mock.calls[0]![0]).not.toHaveProperty("open");
  expect((await t.ledger()).find(line => line.status === "queue-expired")).toEqual({ seq: 7, deliveryId: "dlv_7", senderMemberId: "lead", recipient: "coder-a", minutes: 30, status: "queue-expired" });
  t.restart();
  const before = t.agent("lead").id;
  await t.replace("lead");
  expect(t.agent("lead").id).not.toBe(before);
  expect((await t.send("coder-b")).text).not.toContain("#7");
  expect((await t.send()).text).toContain("Note: Your message #7 to coder-a expired after 30 min.");
  expect((await t.send()).text).not.toContain("#7");
});

it("tells the sender of a message that the hand-back ended, and says nothing twice", async () => {
  const t = await setup();
  await noteKernelExpiry(t.scope, [expired(t, 7)]);
  await noteKernelExpiry(t.scope, [expired(t, 7, { minutes: undefined, returned: true }), expired(t, 8, { minutes: undefined, returned: true })]);
  expect(t.told()).toEqual([expect.stringContaining("#7"), "Swarm message expired: Your message #8 to coder-a was not delivered before this Swarm returned to Paseo."]);
  fence.on = false;
  expect((await t.send()).text).toContain("Note: Your message #7 to coder-a expired after 30 min. Your message #8 to coder-a was not delivered before this Swarm returned to Paseo.");
});

it("keeps the line of a native message for the session that sent it", async () => {
  const t = await setup();
  const line = (seq: number, senderAgentId: string) => JSON.stringify({ seq, deliveryId: `native_${seq}`, senderAgentId, recipient: "coder-a", minutes: 30, status: "queue-expired" }) + "\n";
  await noteKernelExpiry(t.scope, [expired(t, 7)]);
  await appendFile(join(t.scope.root, teamFeedFile(t.scope.teamId)), line(5, "agent-before") + line(6, t.agent("lead").id));
  const { text } = await t.send();
  expect(text).toContain("#6 to coder-a expired");
  expect(text).not.toContain("#5 to coder-a expired");
});

it("puts many messages into one notice, and asks again when Paseo takes no more now", async () => {
  const t = await setup();
  const all = [1, 2, 3, 4, 5, 6, 7].map(seq => expired(t, seq, { ...(seq === 1 && { senderMemberId: "gone", openAgentId: undefined }), minutes: undefined }));
  t.notifications.answer = "rate_limited";
  await expect(noteKernelExpiry(t.scope, all)).resolves.toBe(false);
  t.notifications.answer = "sent";
  await expect(noteKernelExpiry(t.scope, all)).resolves.toBe(true);
  expect(t.told().slice(1)).toEqual(["7 Swarm messages expired: They were not delivered: #1 to coder-a, #2 to coder-a, #3 to coder-a, #4 to coder-a, #5 to coder-a and 2 more."]);
  expect(t.notifications.send.mock.calls[1]![0]).toMatchObject({ open: { agentId: t.agent("lead").id } });
  const lines = (await t.ledger()).filter(line => line.status === "queue-expired");
  expect(lines).toHaveLength(7);
  // The kernel does not know which session sent a message, so nothing saves one.
  expect(JSON.stringify(lines)).not.toContain(t.agent("lead").id);
});

it("keeps a newer failure when the answer to an earlier release arrives late", async () => {
  const t = await setup();
  await t.fail("coder-a");
  t.swarm.release.mockImplementationOnce(async () => {
    t.later(1000);
    await t.fail("coder-a", "Not logged in · Please run /login");
    return true;
  });
  await expect(t.release("coder-a")).resolves.toEqual({ released: true });
  expect(await t.record("coder-a")).toMatchObject({ state: "unavailable", reason: "signed_out" });
  // Also when the member worked again in between, so that this is another outage.
  t.swarm.release.mockImplementationOnce(async () => {
    await t.good("coder-a");
    await t.fail("coder-a");
    return true;
  });
  await t.release("coder-a");
  expect(await t.record("coder-a")).toMatchObject({ state: "unavailable", reason: "usage_limit" });
  // Nothing new happened, so this click counts.
  await t.release("coder-a");
  expect(await t.record("coder-a")).toMatchObject({ state: "probing" });
});

it("keeps a new waiting time from the second look at the usage when a release answer arrives late", async () => {
  const t = await setup();
  let usedPct = 97;
  Object.assign(t.f.ctx.paseo.providers, { listUsage: async () => ({ providers: [{ providerId: "claude", status: "available",
    windows: [{ usedPct, resetsAt: "2026-12-14T05:00:00Z", durationSeconds: 5 * 3600 }] }] }) });
  await t.fail("coder-a", "You've hit your weekly limit");
  const before = await t.record("coder-a");
  t.swarm.release.mockImplementationOnce(async () => {
    usedPct = 100;
    t.later(6 * minute);
    await checkOutages(t.scope, t.f.ctx.paseo);
    return true;
  });
  await expect(t.release("coder-a")).resolves.toEqual({ released: true });
  // The same failure, but with another time.
  expect(await t.record("coder-a")).toMatchObject({ state: "unavailable", outageId: before!.outageId, reportId: before!.reportId, revision: 1,
    nextTryAt: Date.parse("2026-12-14T05:01:00Z") });
});

it("looks for expired messages after a start, then only while something can have expired", async () => {
  const found: ExpiredMessage[] = [{ seq: 1, deliveryId: "a", senderMemberId: "x", recipient: "y" }];
  const read = vi.fn(async () => found), note = vi.fn(async (_messages: readonly ExpiredMessage[]) => true);
  const watch = new ExpiryWatch(read, note);
  let now = start;
  const look = async (queued: number, after = 0) => { now += after; await watch.look(queued, now); };
  await look(0);
  expect(note).toHaveBeenCalledExactlyOnceWith(found);
  await look(0, 5 * minute);
  expect(read).toHaveBeenCalledTimes(1);
  // One pass saw a queued message, and it was gone by the next look.
  await look(1, 5_000);
  found.push({ seq: 2, deliveryId: "b", senderMemberId: "x", recipient: "y" });
  await look(0, minute);
  expect(note.mock.calls.at(-1)).toEqual([[found[1]]]);
  const reads = read.mock.calls.length;
  await look(0, 5_000);
  await look(0, minute);
  expect(read).toHaveBeenCalledTimes(reads);
  await look(0, 10 * minute);
  expect(read).toHaveBeenCalledTimes(reads + 1);
});

it("asks again a minute later when the kernel did not answer or the notice was not taken", async () => {
  const read = vi.fn(async (): Promise<ExpiredMessage[]> => [{ seq: 1, deliveryId: "a", senderMemberId: "x", recipient: "y" }]).mockRejectedValueOnce(new Error("away"));
  const note = vi.fn(async () => true).mockResolvedValueOnce(false);
  const watch = new ExpiryWatch(read, note);
  await expect(watch.look(0, start)).rejects.toThrow("away");
  await watch.look(0, start + minute);
  await watch.look(0, start + 2 * minute);
  expect(note).toHaveBeenCalledTimes(2);
  await watch.look(0, start + 20 * minute);
  expect(note).toHaveBeenCalledTimes(2);
});

it("keeps a newer failure when an earlier release answer arrives late", async () => {
  const t = await setup();
  await t.fail("coder-a");
  const release = hold();
  t.swarm.release.mockImplementationOnce(async () => {
    release.markReached();
    await release.wait;
    return true;
  });
  const clicked = t.release("coder-a");
  await release.reached;
  try {
    t.later(1000);
    await t.fail("coder-a", "Not logged in · Please run /login");
  } finally {
    release.release();
    await clicked;
  }
  expect(await t.record("coder-a")).toMatchObject({ state: "unavailable", reason: "signed_out" });
  const turns = memberTurns(async () => t.scope, async () => "lead");
  const report = (await turns.read(Date.now())).find(row => row.memberId === "coder-a")?.report;
  expect(report).toMatchObject({ state: "unavailable", reason: "signed_out" });
  expect(report).not.toHaveProperty("retryAfterMs");
});

it.each([true, false])("gives the replacement member its expiry note once (kernel serves: %s)", async kernelServes => {
  const t = await setup();
  await expect(noteKernelExpiry(t.scope, [expired(t, 7)])).resolves.toBe(true);
  const previous = t.agent("lead");
  await t.replace("lead");
  expect(t.agent("lead").id).not.toBe(previous.id);
  t.restart();
  fence.on = kernelServes;

  const peer = await t.send("coder-b");
  expect(peer.isError).toBeUndefined();
  expect(peer.text).not.toContain("#7");
  const replacement = await t.send("lead");
  expect(replacement.isError).toBeUndefined();
  expect(replacement.text).toContain("Note: Your message #7 to coder-a expired after 30 min.");
  const repeat = await t.send("lead");
  expect(repeat.isError).toBeUndefined();
  expect(repeat.text).not.toContain("#7");

  const rows = (await t.ledger()).filter(row => row.seq === 7);
  expect(rows.filter(row => row.status === "queue-expired")).toEqual([{
    seq: 7, deliveryId: "dlv_7", senderMemberId: "lead", recipient: "coder-a", minutes: 30, status: "queue-expired",
  }]);
  expect(rows.filter(row => row.status === "expiry-noted")).toHaveLength(1);
});

it("keeps a newer report for the same outage when the release answer arrives late", async () => {
  const t = await setup();
  await t.fail("coder-a");
  await t.fail("coder-b");
  const before = await t.record("coder-b");
  expect(before).toMatchObject({ state: "unavailable", reason: "usage_limit" });
  const release = hold();
  t.swarm.release.mockImplementationOnce(async () => {
    release.markReached();
    await release.wait;
    return true;
  });
  const clicked = t.release("coder-b");
  await release.reached;
  let revised;
  try {
    t.later(wait);
    await t.fail("coder-a", "You've hit your weekly limit");
    revised = await t.record("coder-b");
    expect(revised).toMatchObject({
      state: "unavailable", outageId: before!.outageId, reportId: before!.reportId, revision: 1,
      nextTryAt: expect.any(Number),
    });
    expect(revised!.nextTryAt).toBeGreaterThan(before!.nextTryAt!);
  } finally {
    release.release();
    await clicked;
  }
  expect(await t.record("coder-b")).toEqual(revised);
});

it("finds an expiry from while the watch was stopped without repeating the previous notice", async () => {
  const t = await setup();
  const history = [expired(t, 7)];
  const readExpired = vi.fn(async () => history);
  const startWatch = () => new ExpiryWatch(readExpired, found => noteKernelExpiry(t.scope, found));

  await startWatch().look(0, Date.now());
  expect((await t.send()).text).toContain("Note: Your message #7 to coder-a expired after 30 min.");
  history.push(expired(t, 8));
  t.restart();
  await startWatch().look(0, Date.now());

  expect(readExpired).toHaveBeenCalledTimes(2);
  expect(t.told()).toEqual([
    "Swarm message expired: Your message #7 to coder-a expired after 30 min.",
    "Swarm message expired: Your message #8 to coder-a expired after 30 min.",
  ]);
  const sender = await t.send();
  expect(sender.text).toContain("Note: Your message #8 to coder-a expired after 30 min.");
  expect(sender.text).not.toContain("#7");
  expect((await t.send()).text).not.toContain("#8");
  const rows = await t.ledger();
  expect(rows.filter(row => row.status === "expiry-told").map(row => row.seq)).toEqual([7, 8]);
  expect(rows.filter(row => row.status === "expiry-noted").map(row => row.seq)).toEqual([7, 8]);
});
