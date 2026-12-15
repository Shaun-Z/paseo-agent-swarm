import { chmod, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { registerOutages, checkOutages, openOutages, recordTurn, releaseMember, resumeOutages } from "../server/member-outage";
import { openMessageOutbox, type QueueItem } from "../server/provider-queue";
import { applyResearch, readResearch } from "../server/research-team";
import { readTeamFeed, registerConcurrencyHooks } from "../server/team-messenger";
import { MEMBER_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const minute = 60_000, start = Date.parse("2026-12-14T02:00:00Z");
const limit = "You've hit your 5-hour limit · resets 11:10pm (America/Phoenix) · out of usage credits";
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

/** Only the date is fake. The tests call `checkOutages` where the plugin's timer would. */
async function setup({ usage }: { usage?: () => Promise<unknown> } = {}) {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-outage-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  f.setProvidersSnapshot({ entries: ["test", "other"].map(provider => ({ provider, enabled: true, status: "ready", modes: [{ id: "auto" }],
    models: [{ id: "m", label: "M", isSelectable: true }] })) });
  const team = teamFixture();
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  for (const agent of f.agents) agent.provider = "claude";
  Object.assign(f.ctx.paseo.providers, { listUsage: usage ?? (async () => { throw new Error("Usage is off on this host."); }) });
  const sent: { key: string; title: string; body: string; open: unknown }[] = [];
  const notifications = { answer: "sent", send: vi.fn(async (value: never) => { sent.push(value); return { status: notifications.answer }; }) };
  const scope = { root: await realpath(f.root), projectId: f.projects[0]!.id, workspaceId: "wks", teamId: team.id };
  /** What the host's settings say about providers with their own name. */
  const errors = { read: async (): Promise<unknown> => ({ status: "ready", revision: "1", values: { sameAs: {} } }) };
  let stop = registerOutages({ notifications } as never, errors as never);
  onTestFinished(async () => { stop(); await f.cleanup(); await rm(home, { recursive: true, force: true }); });
  const agent = (memberId: string) => f.agents.findLast(entry => entry.labels[MEMBER_LABEL] === memberId && !entry.archivedAt)!;
  let turn = 0;
  const end = (memberId: string, outcome: object, more: object = {}) => recordTurn(scope, f.ctx.paseo, { agentId: agent(memberId)?.id, memberId,
    provider: "claude", turnId: `turn-${++turn}`, outcome: outcome as never, ...more });
  const fail = (memberId: string, message: string, more: object = {}) => end(memberId, { kind: "failed", error: { message } }, more);
  return { f, home, team, scope, sent, notifications, errors, agent, end, fail,
    good: (memberId: string) => end(memberId, { kind: "completed" }),
    later: (ms: number) => vi.setSystemTime(Date.now() + ms),
    check: () => checkOutages(scope, f.ctx.paseo),
    record: async (memberId: string) => (await openOutages(scope)).find(memberId),
    row: async (memberId: string) => (await readResearch({ workspaceId: "wks" }, f.ctx)).members.find(member => member.id === memberId)!,
    feed: async () => ((await readTeamFeed({ workspaceId: "wks" }, f.ctx)).events ?? []).map(({ kind, memberId }) => `${memberId} ${kind}`),
    reload: () => { stop(); stop = registerOutages({ notifications } as never); },
    file: async () => {
      const folder = (await readdir(home, { recursive: true })).find(path => path.endsWith("/availability"))!;
      return join(home, folder, (await readdir(join(home, folder)))[0]!);
    },
  };
}

it("writes nothing for a good or a cancelled turn", async () => {
  const t = await setup();
  await t.good("coder-a");
  await t.end("coder-a", { kind: "canceled", reason: "user" });
  expect((await readdir(t.home, { recursive: true })).filter(path => path.includes("availability"))).toEqual([]);
  expect(await t.feed()).toEqual([]);
  expect(await t.row("coder-a")).not.toHaveProperty("outage");
});

it("does not end an outage with a cancelled turn", async () => {
  const t = await setup();
  await t.fail("coder-a", limit);
  const before = await t.record("coder-a");
  await t.end("coder-a", { kind: "canceled", reason: "user" });
  expect(await t.record("coder-a")).toEqual(before);
});

it("shows, announces and ends one outage of any member, the Orchestrator included", async () => {
  const t = await setup();
  for (const memberId of ["lead", "coder-a"]) {
    t.sent.length = 0;
    await t.fail(memberId, limit);
    expect(await t.row(memberId)).toMatchObject({ status: "unavailable", outage: { state: "unavailable", reason: "usage_limit", retryAfterMs: 251 * minute } });
    await t.check();
    expect(t.sent).toEqual([]);
    t.later(5_000);
    await t.check();
    await t.check();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ title: "A Swarm member stopped", open: { type: "agent", agentId: t.agent(memberId).id } });
    expect(t.sent[0]!.body).toMatch(/: the usage limit is reached\. It can probably work again in about 4 h 11 min\.$/);
    await t.fail(memberId, limit);
    t.later(10_000);
    await t.check();
    expect(t.sent).toHaveLength(1);
    await t.good(memberId);
    expect(await t.row(memberId)).not.toHaveProperty("outage");
    expect(t.sent).toHaveLength(1);
    vi.setSystemTime(start);
  }
  expect(await t.feed()).toEqual(expect.arrayContaining(["lead member-unavailable", "lead member-available", "coder-a member-unavailable", "coder-a member-available"]));
  expect(await t.feed()).toHaveLength(4);
});

it("keeps no text of the provider in any file, notice or Feed entry", async () => {
  const t = await setup();
  const secret = "account someone@example.com failed";
  await t.fail("coder-a", secret);
  t.later(5_000);
  await t.check();
  const files = async (root: string) => Promise.all((await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
    .map(entry => readFile(join(entry.parentPath, entry.name), "utf8")));
  expect([...await files(t.home), ...await files(t.f.root), JSON.stringify(t.sent)].join("\n")).not.toContain("someone");
  expect(t.sent[0]!.body).toContain("an error that the plugin does not recognise");
});

it("puts members that stop together into one notice, and a later one into its own", async () => {
  const t = await setup();
  await t.fail("lead", limit);
  t.later(3_000);
  await t.fail("coder-a", limit);
  await t.fail("coder-b", "The operation timed out.", { provider: "opencode" });
  t.later(2_000);
  await t.check();
  expect(t.sent).toHaveLength(1);
  expect(t.sent[0]!.title).toBe("2 Swarm members stopped");
  expect(t.sent[0]!.body).toContain("They can probably work again");
  t.later(3_000);
  await t.check();
  expect(t.sent).toHaveLength(2);
  expect(t.sent[0]!.key).not.toBe(t.sent[1]!.key);
});

it("says once that nothing waits for the member when the waiting time is over", async () => {
  const t = await setup();
  await t.fail("coder-a", "The operation timed out.", { provider: "opencode" });
  t.later(5_000);
  await t.check();
  t.later(minute);
  await t.check();
  expect(await t.row("coder-a")).toMatchObject({ outage: { state: "probing" } });
  expect(t.sent.map(notice => notice.title)).toEqual(["A Swarm member stopped", "A Swarm member can go on"]);
  expect(t.sent[1]!.body).toMatch(/can probably work again, but nothing waits for it\. Write to it to go on\.$/);
  await t.fail("coder-a", "The operation timed out.", { provider: "opencode" });
  t.later(10 * minute);
  await t.check();
  await t.check();
  expect(t.sent).toHaveLength(2);
});

it("sends no such notice while a message waits or the member works", async () => {
  const t = await setup();
  const outbox = await openMessageOutbox(t.scope, true);
  outbox.items.push({ provider: "claude", status: "queued", expiresAt: start + 99 * minute, message: { seq: 1, deliveryId: "d", threadId: "t",
    fromMemberId: "lead", fromAgentId: t.agent("lead").id, toMemberId: "coder-a", toAgentId: t.agent("coder-a").id, summary: "s", body: "b", timestamp: start } } as QueueItem);
  await outbox.save();
  for (const memberId of ["coder-a", "coder-b"]) await t.fail(memberId, "The operation timed out.", { provider: "opencode" });
  t.later(5_000);
  await t.check();
  t.agent("coder-b").status = "running";
  t.later(minute);
  await t.check();
  expect(t.sent).toHaveLength(1);
  expect((await t.record("coder-a"))?.readyNotice).toBeUndefined();
});

it("sends one notice, not two, for a member that can be tried at once", async () => {
  const t = await setup();
  await t.fail("coder-a", "odd error");
  await t.check();
  expect(t.sent).toEqual([]);
  t.later(5_000);
  await t.check();
  await t.check();
  expect(t.sent.map(notice => notice.body)).toEqual([expect.stringMatching(/No message waits for it\. Write to it to go on\.$/)]);
});

it("still tells the user about an outage that was shorter than the delay", async () => {
  const t = await setup();
  await t.fail("coder-a", "This content was flagged for possible cybersecurity risk.", { provider: "codex" });
  t.later(1_000);
  await t.good("coder-a");
  expect(t.sent.map(notice => notice.body)).toEqual(["coder-a: the provider refused the content. The member works again."]);
});

it("tries a notice again that Paseo refused for now", async () => {
  const t = await setup();
  t.notifications.answer = "rate_limited";
  await t.fail("coder-a", limit);
  t.later(5_000);
  await t.check();
  expect(await t.record("coder-a")).not.toHaveProperty("stoppedNotice");
  t.notifications.answer = "sent";
  await t.check();
  expect(await t.record("coder-a")).toMatchObject({ stoppedNotice: true });
  expect(t.sent).toHaveLength(2);
});

it("prefers the usage data of Paseo, and asks a second time when the first answer is old", async () => {
  let usedPct = 97;
  const t = await setup({ usage: async () => ({ providers: [{ providerId: "claude", status: "available",
    windows: [{ usedPct, resetsAt: "2026-12-14T05:00:00Z", durationSeconds: 5 * 3600 }] }] }) });
  await t.fail("coder-a", "You've hit your weekly limit");
  expect(await t.record("coder-a")).toMatchObject({ nextTryAt: start + 30 * minute, usageCheckAt: start + 6 * minute });
  usedPct = 100;
  t.later(6 * minute);
  await t.check();
  expect(await t.record("coder-a")).toMatchObject({ nextTryAt: Date.parse("2026-12-14T05:01:00Z") });
  expect(await t.record("coder-a")).not.toHaveProperty("usageCheckAt");
  await t.fail("coder-b", limit);
  await vi.waitFor(async () => expect((await t.record("coder-b"))?.nextTryAt).toBe(Date.parse("2026-12-14T05:01:00Z")));
});

it("keeps the state over a plugin reload and goes on by itself with the first call", async () => {
  const t = await setup();
  await t.fail("coder-a", limit);
  t.reload();
  expect(await t.row("coder-a")).toMatchObject({ outage: { state: "unavailable" } });
  t.later(5_000);
  resumeOutages(t.f.ctx.paseo);
  resumeOutages(t.f.ctx.paseo);
  await vi.waitFor(() => expect(t.sent).toHaveLength(1));
  t.reload();
  resumeOutages(t.f.ctx.paseo);
  await t.check();
  expect(t.sent).toHaveLength(1);
});

it("lets the user and a new session start a new try, but only a good turn ends the outage", async () => {
  const t = await setup();
  await t.fail("coder-a", limit);
  expect(await releaseMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx)).toEqual({ released: true });
  expect(await releaseMember({ workspaceId: "wks", memberId: "coder-a" }, t.f.ctx)).toEqual({ released: false });
  expect(await t.row("coder-a")).toMatchObject({ outage: { state: "probing" } });
  await t.fail("coder-a", limit);
  const before = t.agent("coder-a");
  const runtime = (await readdir(t.f.root, { recursive: true })).find(path => path.endsWith(`${t.team.id}.json`) && path.includes(".runtime"))!;
  const file = join(t.f.root, runtime);
  t.f.addAgent({ id: "new-session", workspaceId: "wks", labels: before.labels });
  before.archivedAt = "now";
  await writeFile(file, (await readFile(file, "utf8")).replaceAll(before.id, "new-session"));
  expect(await t.row("coder-a")).toMatchObject({ agentId: "new-session", outage: { state: "probing" } });
  t.later(5_000);
  await t.check();
  expect(await t.record("coder-a")).toMatchObject({ agentId: "new-session", state: "probing" });
  // A late report of the old session says nothing about the new one.
  await t.end("coder-a", { kind: "completed" }, { agentId: before.id });
  expect(await t.record("coder-a")).toBeDefined();
  await t.good("coder-a");
  expect(await t.record("coder-a")).toBeUndefined();
  expect(JSON.parse(await readFile(await t.file(), "utf8")).turns["coder-a"]).toMatchObject({ agentId: "new-session", ids: [expect.any(String)] });
});

it("counts a damaged file as no outage, names it, and replaces it with the next failure", async () => {
  const t = await setup();
  await t.fail("coder-a", limit);
  const file = await t.file();
  await writeFile(file, "{");
  const read = await readResearch({ workspaceId: "wks" }, t.f.ctx);
  expect(read.unreadableOutages).toBe(file);
  expect(read.errors).toEqual([]);
  expect(read.members.every(member => !member.outage)).toBe(true);
  t.reload();
  resumeOutages(t.f.ctx.paseo);
  await t.fail("coder-a", limit);
  expect((await readResearch({ workspaceId: "wks" }, t.f.ctx)).unreadableOutages).toBeUndefined();
  expect(await t.row("coder-a")).toHaveProperty("outage");
});

it("ignores a turn that it has handled, also after a good turn, a reload and many other turns", async () => {
  const t = await setup();
  const turn = (turnId: string, kind: "failed" | "completed") => t.end("coder-a", kind === "failed" ? { kind, error: { message: limit } } : { kind }, { turnId });
  const saved = async () => readFile(await t.file(), "utf8");
  await turn("before", "completed");
  await turn("a", "failed");
  await turn("b", "failed");
  let now = await saved();
  await turn("a", "failed");
  await turn("before", "completed");
  expect(await saved()).toBe(now);
  await turn("good", "completed");
  now = await saved();
  for (const again of ["a", "b"]) await turn(again, "failed");
  expect(await saved()).toBe(now);
  t.reload();
  for (const again of ["a", "b", "good"]) await turn(again, again === "good" ? "completed" : "failed");
  expect(await saved()).toBe(now);
  expect(await t.record("coder-a")).toBeUndefined();

  await turn("c", "failed");
  await turn("good", "completed");
  expect(await t.record("coder-a")).toBeDefined();
  for (let index = 0; index < 20; index++) await turn(`more-${index}`, "failed");
  expect(JSON.parse(await saved()).turns["coder-a"].ids).toHaveLength(16);
  t.reload();
  now = await saved();
  for (const index of [4, 10, 19]) await turn(`more-${index}`, "failed");
  expect(await saved()).toBe(now);
});

it("keeps a newer outage when the good turn that ended the last one is reported again after a reload", async () => {
  const t = await setup();
  await t.fail("coder-a", limit);
  await t.end("coder-a", { kind: "completed" }, { turnId: "good" });
  await t.fail("coder-a", limit);
  t.reload();
  await t.end("coder-a", { kind: "completed" }, { turnId: "good" });
  expect(await t.record("coder-a")).toBeDefined();
});

it("handles a turn again when its record could not be saved", async () => {
  const t = await setup();
  await t.fail("coder-a", limit);
  const folder = dirname(await t.file());
  const failed = () => t.fail("coder-a", limit, { turnId: "a" });
  await chmod(folder, 0o500);
  await expect(failed()).rejects.toThrow();
  await chmod(folder, 0o700);
  await failed();
  expect(await t.record("coder-a")).toMatchObject({ failures: 2 });
});

it("counts each report of a turn without an ID", async () => {
  const t = await setup();
  for (let count = 0; count < 2; count++) await t.fail("coder-a", limit, { turnId: null });
  expect(await t.record("coder-a")).toMatchObject({ failures: 2 });
});

it("forgets a member that is not in the Swarm any more", async () => {
  const t = await setup();
  await t.fail("gone", limit, { agentId: "gone-agent" });
  await t.fail("gone-after-recovery", limit, { agentId: "other-agent" });
  await t.end("gone-after-recovery", { kind: "completed" }, { agentId: "other-agent" });
  t.sent.length = 0;
  t.later(5_000);
  await t.check();
  expect(await t.record("gone")).toBeUndefined();
  expect(JSON.parse(await readFile(await t.file(), "utf8")).turns).toEqual({});
  expect(t.sent).toEqual([]);
});

it("wakes the kernel's delivery only after the failed turn was recorded", async () => {
  const t = await setup();
  const hooks = new Map<string, (event: never, context: never) => Promise<void>>();
  const seen = vi.fn(async () => t.record("coder-a"));
  onTestFinished(registerConcurrencyHooks({ addHook: (name: string, handler: never) => { hooks.set(name, handler); }, notifications: {} } as never, undefined, seen));
  await hooks.get("agent.turn.after")!({ agent: { id: t.agent("coder-a").id, workspaceId: "wks" }, turnId: "turn", outcome: { kind: "failed", error: { message: "odd error" } } } as never, t.f.ctx as never);
  await vi.waitFor(() => expect(seen).toHaveBeenCalledOnce());
  await expect(seen.mock.results[0]!.value).resolves.toMatchObject({ reason: "unknown" });
});

it("records turns in their order through the hook, and counts a turn without an ID", async () => {
  const t = await setup();
  const hooks = new Map<string, (event: never, context: never) => Promise<void>>();
  onTestFinished(registerConcurrencyHooks({ addHook: (name: string, handler: never) => { hooks.set(name, handler); }, notifications: {} } as never));
  const turn = (outcome: object) => hooks.get("agent.turn.after")!({ agent: { id: t.agent("coder-a").id, workspaceId: "wks" }, turnId: null, outcome } as never, t.f.ctx as never);
  void turn({ kind: "failed", error: { message: limit } });
  void turn({ kind: "completed" });
  void turn({ kind: "failed", error: { message: "odd error" } });
  await vi.waitFor(async () => expect(await t.record("coder-a")).toMatchObject({ reason: "unknown", failures: 1 }));
  expect(await t.feed()).toHaveLength(3);
});

it("ignores a repeated failed turn after a newer failure in the same session", async () => {
  const t = await setup();
  const failure = { provider: "opencode", turnId: "turn-first" };
  await t.fail("coder-a", "The operation timed out.", failure);
  t.later(minute);
  await t.fail("coder-a", "The operation timed out.", { ...failure, turnId: "turn-second" });
  const current = await t.record("coder-a");
  expect(current).toMatchObject({ failures: 2, nextTryAt: start + 6 * minute });

  await t.fail("coder-a", "The operation timed out.", failure);
  expect(await t.record("coder-a")).toEqual(current);
});

it("ignores a repeated failed turn after a good turn ended the outage", async () => {
  const t = await setup();
  const failure = { provider: "opencode", turnId: "turn-before-recovery" };
  await t.fail("coder-a", "The operation timed out.", failure);
  t.later(5_000);
  await t.check();
  await t.good("coder-a");
  expect(await t.record("coder-a")).toBeUndefined();

  t.reload();
  await t.fail("coder-a", "The operation timed out.", failure);
  expect(await t.record("coder-a")).toBeUndefined();
  expect(await t.feed()).toEqual(["coder-a member-unavailable", "coder-a member-available"]);
  expect(t.sent).toHaveLength(1);
});

it("ignores a repeated successful turn from before a later outage", async () => {
  const t = await setup();
  const success = { turnId: "turn-before-failure" };
  await t.end("coder-a", { kind: "completed" }, success);
  await t.fail("coder-a", "The operation timed out.", { provider: "opencode" });
  const persisted = await t.record("coder-a");
  expect(persisted).toMatchObject({ state: "unavailable", reason: "network" });

  await t.end("coder-a", { kind: "completed" }, success);
  expect(await t.record("coder-a")).toEqual(persisted);
});

it("reads the errors of a provider with its own name as the user said", async () => {
  const t = await setup();
  const own = { provider: "claude-work" };
  await t.fail("coder-a", limit, own);
  expect(await t.record("coder-a")).toMatchObject({ provider: "claude-work", reason: "unknown" });
  expect(await t.record("coder-a")).not.toHaveProperty("resetAt");
  t.errors.read = async () => ({ status: "ready", revision: "2", values: { sameAs: { "claude-work": "claude" } } });
  await t.fail("coder-a", limit, own);
  expect(await t.record("coder-a")).toMatchObject({ provider: "claude-work", reason: "usage_limit", resetAt: expect.any(Number) });
  // Settings that cannot be read never stop the record of a failure.
  for (const read of [async () => ({ status: "invalid", revision: "3", error: "x" }), async () => { throw new Error("gone"); }]) {
    t.errors.read = read;
    await t.fail("coder-b", limit, own);
    expect(await t.record("coder-b")).toMatchObject({ reason: "unknown" });
  }
  await t.fail("coder-b", limit);
  expect(await t.record("coder-b")).toMatchObject({ reason: "usage_limit" });
});

it("takes the reset time of a provider with its own name only from that account", async () => {
  const at = (hours: number) => new Date(Date.now() + hours * 60 * 60_000).toISOString();
  const account = (providerId: string, hours: number) => ({ providerId, status: "available", windows: [{ usedPct: 100, resetsAt: at(hours) }] });
  let providers = () => [account("claude", 1)];
  const asked = vi.fn(async () => ({ providers: providers() }));
  const t = await setup({ usage: asked });
  t.errors.read = async () => ({ status: "ready", revision: "1", values: { sameAs: { "claude-work": "claude" } } });
  const weekly = "You've hit your weekly limit";
  await t.fail("coder-a", weekly, { provider: "claude-work" });
  await vi.waitFor(() => expect(asked).toHaveBeenCalled());
  await new Promise(done => setImmediate(done));
  expect(await t.record("coder-a")).toMatchObject({ reason: "usage_limit" });
  expect(await t.record("coder-a")).not.toHaveProperty("resetAt");
  providers = () => [account("claude", 1), account("claude-work", 3)];
  const reset = Date.parse(at(3));
  await t.fail("coder-a", weekly, { provider: "claude-work" });
  await vi.waitFor(async () => expect(await t.record("coder-a")).toMatchObject({ resetAt: reset }));
});
