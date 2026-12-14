import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { closeSettledMessages, nativeSettlementAdapter, nativeSettlementItems } from "../../server/primary/native-outbox";
import type { SettlementItem } from "../../server/primary/settlement";
import { openMessageOutbox, type QueueItem } from "../../server/provider-queue";
import type { Enrolment } from "../../server/shadow/control-store";
import { recordTurn } from "../../server/member-outage";
import { drainTeamQueue, registerConcurrencyHooks, setTeamConcurrency } from "../../server/team-messenger";
import { nativeMessaging } from "./native-fixture";

vi.setConfig({ testTimeout: 20_000 });

/** A protected Swarm with messages that the native path did not finish. `lead` writes to the coders. */
async function waiting(cap?: number) {
  const x = await nativeMessaging();
  const hooks = () => registerConcurrencyHooks({ addHook() {}, notifications: {} } as never);
  if (cap) {
    const end = hooks();
    await setTeamConcurrency({ workspaceId: "wks", policy: { perProvider: { [x.agent("coder-a").provider]: cap } } }, x.f.ctx);
    // Saving the limit wakes the queue. Nothing protects this Swarm, so that drain must end before the tests write their messages.
    end();
    await x.reader.exclusive(x.row, async () => {});
  }
  onTestFinished(hooks());
  const { paseo } = x.f.ctx;
  const row = { ...x.row, placementRevision: 3 } as Enrolment;
  const scope = { root: x.f.root, projectId: "prj_1", workspaceId: "wks", teamId: x.team.id };
  /** What Paseo still holds for a session, and how it answers the next send. */
  const inbox = new Map<string, string[]>();
  const answer = { error: undefined as Error | undefined };
  const original = paseo.agents.ref.bind(paseo.agents);
  vi.spyOn(paseo.agents, "ref").mockImplementation(target => {
    const id = typeof target === "string" ? target : target.id;
    const ref = original(id);
    return { ...ref,
      queue: { list: async () => ({ items: (inbox.get(id) ?? []).map(entry => ({ id: entry })) }) },
      send: async (text: string, options: never) => { if (answer.error) throw answer.error; return ref.send(text, options); },
    } as never;
  });
  async function put(seq: number, to: string, status: QueueItem["status"], extra: Partial<QueueItem> = {}) {
    const outbox = await openMessageOutbox(scope, true);
    const deliveryId = `teammsg:${x.team.id}:${seq}:fixture`;
    outbox.items.push({ status, provider: x.agent(to).provider, expiresAt: Date.now() + 60_000, message: { seq, deliveryId, threadId: "t",
      fromMemberId: "lead", fromAgentId: x.orchestratorAgentId, toMemberId: to, toAgentId: x.agent(to).id, summary: `m${seq}`, body: "b",
      timestamp: Date.now() }, ...extra });
    await outbox.save();
    return deliveryId;
  }
  const items = () => nativeSettlementItems(paseo, row);
  const outbox = async () => Object.fromEntries((await openMessageOutbox(scope, true)).items.map(({ message, status, settled }) => [message.seq, [status, settled]]));
  const signal = new AbortController();
  const fenced = vi.fn(() => true);
  const adapter = await nativeSettlementAdapter(paseo, row, fenced);
  const sent = () => x.f.sends.map(({ options }) => (options as { messageId: string }).messageId);
  return { ...x, paseo, row, scope, inbox, answer, put, items, outbox, signal, fenced, adapter, sent };
}
const item = (items: SettlementItem[], deliveryId: string) => items.find(entry => entry.originalId === deliveryId)!;
afterEach(() => { vi.restoreAllMocks(); });

it("freezes every unfinished message by number and leaves out the finished ones", async () => {
  const x = await waiting();
  await x.send("direct");
  const [direct] = x.sent();
  // The confirmation of this direct send is lost.
  const lines = (await readFile(x.file, "utf8")).trim().split("\n");
  await writeFile(x.file, `${lines.filter(line => !line.includes('"delivered"')).join("\n")}\n`);
  await x.put(12, "coder-a", "queued");
  await x.put(3, "coder-b", "sending", { reserved: true });
  await x.put(4, "coder-b", "uncertain");
  await x.put(5, "coder-b", "delivered", { reserved: true });
  await x.put(6, "coder-b", "delivered");
  await x.put(7, "coder-b", "expired");
  await x.put(8, "coder-b", "uncertain", { settled: true });
  const items = await x.items();
  expect(items.map(({ item_ref, state }) => [Number(item_ref.split(":")[1]), state])).toEqual([
    [1, "direct_pending"], [3, "sending"], [4, "uncertain"], [5, "accepted"], [12, "queued"]]);
  expect(items[0]!.originalId).toBe(direct);
  expect(items.map(({ item_ref }) => item_ref)).toEqual(items.map(({ item_ref }) => item_ref).sort());
  expect(items[4]).toMatchObject({ kind: "message", queue: x.agent("coder-a").provider, recipient: "coder-a", evidence: "outbox_not_sent", deadlineMs: expect.any(Number) });
  // The kernel gets these references, so they carry no name of the Swarm.
  expect(items.every(({ item_ref }) => !item_ref.includes(x.team.id))).toBe(true);
});

it("sends a waiting message once, with its own delivery ID", async () => {
  const x = await waiting();
  const id = await x.put(2, "coder-a", "queued");
  const frozen = item(await x.items(), id);
  await expect(x.adapter.lookup(frozen, x.signal.signal)).resolves.toMatchObject({ state: "waiting" });
  await expect(x.adapter.execute(frozen, x.signal.signal)).resolves.toEqual({ state: "accepted", evidence: "paseo_accepted" });
  await expect(x.adapter.execute(frozen, x.signal.signal)).resolves.toMatchObject({ state: "accepted" });
  await expect(x.adapter.lookup(frozen, x.signal.signal)).resolves.toEqual({ state: "accepted", evidence: "outbox_accepted" });
  expect(x.sent()).toEqual([id]);
});

it("keeps the limit of the provider, and counts an interrupted send as busy", async () => {
  const x = await waiting(1);
  // `lead` runs on the same provider as `coder-a`.
  x.agent("lead").status = "running";
  const id = await x.put(2, "coder-a", "queued");
  const frozen = item(await x.items(), id);
  await expect(x.adapter.execute(frozen, x.signal.signal)).resolves.toEqual({ state: "waiting", evidence: "outbox_not_sent" });
  x.agent("lead").status = "idle";
  await x.put(1, "lead", "sending", { reserved: true });
  await expect(x.adapter.execute(frozen, x.signal.signal)).resolves.toMatchObject({ state: "waiting" });
  expect(x.sent()).toEqual([]);
  expect(await x.outbox()).toEqual({ 1: ["sending", undefined], 2: ["queued", undefined] });
});

it.each(["cutoff", "fence"] as const)("sends nothing after the %s", async reason => {
  const x = await waiting();
  const id = await x.put(2, "coder-a", "queued");
  const frozen = item(await x.items(), id);
  if (reason === "cutoff") x.signal.abort();
  else x.fenced.mockReturnValue(false);
  await expect(x.adapter.execute(frozen, x.signal.signal)).resolves.toMatchObject({ state: "waiting" });
  expect(x.sent()).toEqual([]);
});

it("refuses a message whose recipient changed, with proof that nothing was sent", async () => {
  const x = await waiting();
  const id = await x.put(2, "coder-a", "queued");
  x.agent("coder-a").labels = {};
  await expect(x.adapter.execute(item(await x.items(), id), x.signal.signal)).resolves.toEqual({ state: "not_attempted", evidence: "outbox_expired_inactive" });
  expect(x.sent()).toEqual([]);
});

it("finds a message that arrived although Paseo answered with an error, and calls the others unknown", async () => {
  const x = await waiting();
  const id = await x.put(2, "coder-a", "queued"), interrupted = await x.put(3, "coder-a", "sending", { reserved: true });
  x.answer.error = new Error("socket closed");
  const items = await x.items();
  x.inbox.set(x.agent("coder-a").id, [id]);
  await expect(x.adapter.execute(item(items, id), x.signal.signal)).resolves.toEqual({ state: "accepted", evidence: "paseo_queue" });
  await expect(x.adapter.lookup(item(items, interrupted), x.signal.signal)).resolves.toEqual({ state: "unknown" });
});

it("settles the same way when a member fails and works again in the middle of a switch", async () => {
  const run = async (outage: boolean) => {
    const x = await waiting();
    const turn = async (outcome: object) => {
      if (outage) await recordTurn(x.scope, x.paseo, { agentId: x.agent("coder-a").id, memberId: "coder-a", provider: "claude", turnId: JSON.stringify(outcome), outcome: outcome as never });
    };
    const saved = async () => (await openMessageOutbox(x.scope, true)).items;
    const ids = [await x.put(2, "coder-a", "queued"), await x.put(3, "coder-a", "queued"), await x.put(4, "coder-a", "sending", { reserved: true }),
      await x.put(5, "coder-a", "expired", { settled: true }), await x.put(6, "coder-a", "delivered", { settled: true })];
    const items = await x.items(), finished = (await saved()).slice(2);
    await turn({ kind: "failed", error: { message: "odd error" } });
    // It reached the waiting rows. That is the case this test is about.
    expect((await saved()).map(({ hold }) => !!hold)).toEqual([outage, outage, false, false, false]);
    expect((await saved()).slice(2)).toEqual(finished);
    // The same list would be frozen again, apart from the time.
    expect((await x.items()).map(({ deadlineMs: _time, ...rest }) => rest)).toEqual(items.map(({ deadlineMs: _time, ...rest }) => rest));
    const first = await x.adapter.execute(item(items, ids[0]!), x.signal.signal);
    x.signal.abort();
    const answers = [first, await x.adapter.execute(item(items, ids[1]!), x.signal.signal), await x.adapter.lookup(item(items, ids[2]!), x.signal.signal)];
    const settled = ids.slice(0, 3).map((id, index) => ({ item: item(items, id), outcome: { disposition: (["delivered", "abandoned", "uncertain"] as const)[index]! } })) as never;
    const lost = await closeSettledMessages(x.paseo, x.row, settled);
    const closed = await saved();
    await turn({ kind: "failed", error: { message: "another error" } });
    await turn({ kind: "completed" });
    expect(await saved()).toEqual(closed);
    expect(await x.items()).toEqual([]);
    return { answers, lost, rows: await x.outbox(), sent: x.sent().length };
  };
  const result = await run(true);
  expect(result).toEqual(await run(false));
  expect(result).toMatchObject({ answers: [{ state: "accepted" }, { state: "waiting" }, { state: "unknown" }], sent: 1,
    rows: { 2: ["delivered", true], 3: ["expired", true], 4: ["uncertain", true], 5: ["expired", true], 6: ["delivered", true] } });
});

it("closes the settled messages, so that a later hand-back sends none of them", async () => {
  const x = await waiting(1);
  const ids = [await x.put(2, "coder-a", "queued"), await x.put(3, "coder-a", "sending", { reserved: true }), await x.put(4, "coder-a", "sending", { reserved: true })];
  const items = await x.items();
  const last = await x.last();
  const dispositions = ["abandoned", "uncertain", "delivered"] as const;
  const settled = ids.map((id, index) => ({ item: item(items, id), outcome: { disposition: dispositions[index]! } })) as never;
  await closeSettledMessages(x.paseo, x.row, settled);
  await closeSettledMessages(x.paseo, x.row, settled);
  expect(await x.outbox()).toEqual({ 2: ["expired", true], 3: ["uncertain", true], 4: ["delivered", true] });
  expect(await x.items()).toEqual([]);
  expect(await x.last()).toBe(last);
  const notices = (await readFile(x.file, "utf8")).split("\n").filter(line => line.includes("queue-expired"));
  expect(notices.map(line => JSON.parse(line))).toMatchObject([{ seq: 2, recipient: "coder-a", switched: true }]);

  await drainTeamQueue(x.scope, x.paseo);
  expect(x.sent()).toEqual([]);
});

it("ends only the messages that the user gave up, and only while the recipient cannot work", async () => {
  const x = await waiting();
  const turn = (outcome: object) => recordTurn(x.scope, x.paseo, { agentId: x.agent("coder-a").id, memberId: "coder-a", provider: "claude", turnId: randomUUID(), outcome: outcome as never });
  const ids = [await x.put(2, "coder-a", "queued"), await x.put(3, "coder-a", "queued"), await x.put(4, "coder-b", "queued")];
  await turn({ kind: "failed", error: { message: "Not logged in · Please run /login" } });
  const items = await x.items(), adapter = await nativeSettlementAdapter(x.paseo, x.row, x.fenced, new Set([2, 4]));
  const send = (index: number) => adapter.execute(item(items, ids[index]!), x.signal.signal);
  expect(await send(0)).toEqual({ state: "not_attempted", evidence: "recipient_unavailable" });
  expect(await send(1)).toEqual({ state: "waiting", evidence: "recipient_unavailable", held: true });
  expect(await send(2)).toMatchObject({ state: "accepted" });
  // The switch can still be cancelled, so the outbox keeps the message.
  expect(await x.outbox()).toMatchObject({ 2: ["queued", undefined] });
  await turn({ kind: "completed" });
  expect(await send(0)).toMatchObject({ state: "accepted" });
  expect(x.sent()).toEqual([ids[2], ids[0]]);
});

it("says whether the recipient or the limit of the provider stops a message, and never exceeds the limit", async () => {
  const x = await waiting(1);
  for (const memberId of ["coder-b", "lead"]) x.agent(memberId).provider = x.agent("coder-a").provider;
  const ids = [await x.put(2, "coder-a", "queued"), await x.put(3, "coder-b", "queued")];
  await recordTurn(x.scope, x.paseo, { agentId: x.agent("coder-a").id, memberId: "coder-a", provider: "claude", turnId: randomUUID(),
    outcome: { kind: "failed", error: { message: "Not logged in · Please run /login" } } as never });
  // The user gave up the second message while its recipient could not work. It can work again now.
  const items = await x.items(), adapter = await nativeSettlementAdapter(x.paseo, x.row, x.fenced, new Set([3]));
  const send = (index: number) => adapter.execute(item(items, ids[index]!), x.signal.signal);
  expect(new Set(items.map(({ queue }) => queue)).size).toBe(1);
  expect(await send(0)).toEqual({ state: "waiting", evidence: "recipient_unavailable", held: true });
  x.agent("lead").status = "running";
  expect(await send(1)).toEqual({ state: "waiting", evidence: "outbox_not_sent" });
  expect(x.sent()).toEqual([]);
  x.agent("lead").status = "idle";
  expect(await send(1)).toMatchObject({ state: "accepted" });
  expect(x.sent()).toEqual([ids[1]]);
});

it("keeps a previously given-up message queued if its wait ends while the provider is full", async () => {
  const x = await waiting(1);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  x.agent("lead").provider = x.agent("coder-a").provider;
  x.agent("lead").status = "running";
  await x.put(1, "lead", "delivered", { reserved: true });
  const id = await x.put(2, "coder-a", "queued");
  const fail = () => recordTurn(x.scope, x.paseo, { agentId: x.agent("coder-a").id, memberId: "coder-a", provider: "claude", turnId: randomUUID(),
    outcome: { kind: "failed", error: { message: "odd error" } } as never });
  await fail();
  await fail();
  const items = await x.items();
  const adapter = await nativeSettlementAdapter(x.paseo, x.row, x.fenced, new Set([2]));
  const ref = vi.mocked(x.paseo.agents.ref);
  const original = ref.getMockImplementation()!;
  ref.mockImplementation(target => {
    const agent = original(target);
    if ((typeof target === "string" ? target : target.id) !== x.agent("lead").id) return agent;
    return { ...agent, queue: { ...agent.queue, list: async () => {
      // This read happens after the adapter's first outage check.
      now += 60_000;
      return agent.queue.list();
    } } } as typeof agent;
  });
  expect(await adapter.execute(item(items, id), x.signal.signal)).toEqual({ state: "waiting", evidence: "outbox_not_sent" });
  expect(x.sent()).toEqual([]);
  x.agent("lead").status = "idle";
  expect(await adapter.execute(item(items, id), x.signal.signal)).toMatchObject({ state: "accepted" });
  expect(x.sent()).toEqual([id]);
});
