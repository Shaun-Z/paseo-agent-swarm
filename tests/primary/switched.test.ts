import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError, type KernelV03Params, type KernelV03Result } from "../../server/kernel-client";
import { EffectsBlocked } from "../../server/primary/attachment";
import type { FenceStore } from "../../server/primary/fence-store";
import { SwitchedSwarm } from "../../server/primary/switched";
import { nodeId, suffix, swarmId } from "../kernel-client/fake-kernel";

type Page = KernelV03Result<"message.list">;
type State = Page["messages"][number]["delivery"]["state"];
const session = (member: string) => ({ session_id: `sess_${member}`, epoch: 1 });

function fixture(pageLength = 2) {
  const rows: { state: State; summary: string; expires?: number }[] = [];
  const kernel = { online: true, authority: "kernel", cursors: "a", availability: true, lost: 0, bindings: true };
  const bindings = new Map([["lead", "agent-lead"]]);
  const members = [{ member_id: "lead", state: "active", session: session("lead") }, { member_id: "coder", state: "active", session: session("coder") },
    { member_id: "ended", state: "terminated" }, { member_id: "starting", state: "active" }];
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (!kernel.online) throw new KernelClientError("kernel_unavailable", "fixture outage");
    const as_of = { mode_revision: 1, policy_revision: 1, lineage_revision: 1, placement_revision: 1, driver_epoch: 1, read_at_ms: 77 };
    if (method === "member.release") {
      if (kernel.lost-- > 0) throw new KernelClientError("request_timeout", "fixture outage");
      return { released: true };
    }
    if (method === "swarm.status") return { record: { authority: kernel.authority, placement: { project_ref: "project" } }, members, as_of,
      providers: [] };
    const cursor = params.cursor as string | undefined;
    if (cursor && !cursor.startsWith(kernel.cursors)) throw new KernelClientError("invalid_params", "fixture cursor");
    const start = cursor ? Number(cursor.slice(1)) : 0;
    const end = start + pageLength;
    return { as_of, ...(end < rows.length && { next_cursor: `${kernel.cursors}${end}` }), messages: rows.slice(start, end).map((row, index) => ({
      message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq: start + index + 1 }, from_member_id: "lead", to_member_id: "coder",
      thread_id: "thread", summary: row.summary, body: "Body", admitted_at_ms: 5,
      delivery: { delivery_id: `dlv_${suffix}${start + index}`, state: row.state, outcome_unknown: false, expires_at_ms: row.expires ?? 9 } })) };
  });
  const send = vi.fn(async (params: KernelV03Params<"message.send">, _limitMs: number) =>
    ({ message_id: { swarm_id: params.swarm_id, origin_node: nodeId, origin_seq: 8 }, state: "admitted" as const }) as object);
  const directory = mkdtempSync(join(tmpdir(), "switched-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const terminate = vi.fn(async (_params: KernelV03Params<"member.terminate">, _limitMs: number) =>
    ({ terminated: [{ member_id: "coder", generation: 1, reason: "terminated" as const }], intents: [], lineage_revision: 2, policy_revision: 1 }));
  const swarm = new SwitchedSwarm(swarmId, nodeId, { reader: async () => ({ request, session: { capabilities: kernel.availability ? ["availability"] : [] } }) as never, send: send as never, terminate,
    fence: { directory } as FenceStore,
    bindings: async current => { if (!kernel.bindings) throw new Error("fixture: no sessions"); return new Map(current.map(({ memberId }) => [memberId, { agentId: bindings.get(memberId) ?? `agent-${memberId}`, provider: "test" }])); } });
  const add = (...states: State[]) => { for (const state of states) rows.push({ state, summary: `Message ${rows.length + 1}` }); };
  const listed = () => request.mock.calls.filter(([method]) => method === "message.list").map(([, params]) => params.cursor ?? "start");
  return { kernel, bindings, members, rows, add, request, listed, send, terminate, swarm, directory };
}
const message = { senderMemberId: "lead", senderAgentId: "agent-lead", toMemberId: "coder", thread_id: "thread", summary: "Hello", body: "Hello.", key: "key" };

it("sends as the session that the kernel has bound, and cites by the kernel's number", async () => {
  const x = fixture();
  await expect(x.swarm.send({ ...message, replyToSeq: 3 })).resolves.toEqual({ seq: 8, toAgentId: "agent-coder" });
  expect(x.send).toHaveBeenCalledExactlyOnceWith({ swarm_id: swarmId, from: session("lead"), to: "coder", thread_id: "thread", summary: "Hello",
    body: "Hello.", reply_to: { swarm_id: swarmId, origin_node: nodeId, origin_seq: 3 }, idempotency_key: "key" }, expect.any(Number));
});

it.each([
  ["another session of the member", { senderAgentId: "agent-old" }, "sender_changed"],
  ["a member the kernel does not have", { senderMemberId: "stranger" }, "sender_changed"],
  ["a member that has ended", { senderMemberId: "ended" }, "sender_changed"],
  ["a recipient without a session", { toMemberId: "starting" }, "recipient_inactive"],
])("sends nothing for %s", async (_label, patch, reason) => {
  const x = fixture();
  await expect(x.swarm.send({ ...message, ...patch })).rejects.toMatchObject({ reason });
  expect(x.send).not.toHaveBeenCalled();
});

it("sends nothing once the kernel is not in charge any more", async () => {
  const x = fixture();
  x.kernel.authority = "native";
  await expect(x.swarm.send(message)).rejects.toMatchObject({ reason: "authority_changed" });
  expect(x.send).not.toHaveBeenCalled();
});

it("ends a member as the session that the kernel has bound, and repeats the same operation after a lost answer", async () => {
  const x = fixture();
  x.terminate.mockRejectedValueOnce(new EffectsBlocked("outcome_unknown"));
  await expect(x.swarm.terminate("lead", "agent-lead", "coder")).rejects.toMatchObject({ reason: "outcome_unknown" });
  x.terminate.mockImplementationOnce(async () => {
    x.members.splice(x.members.findIndex(member => member.member_id === "coder"), 1);
    return { terminated: [{ member_id: "coder", generation: 1, reason: "terminated" as const }], intents: [], lineage_revision: 2, policy_revision: 1 };
  });
  await expect(x.swarm.terminate("lead", "agent-lead", "coder")).resolves.toMatchObject([{ member_id: "coder" }]);
  const [first, second] = x.terminate.mock.calls.map(([params]) => params);
  expect(first).toEqual({ swarm_id: swarmId, scope: "one", actor: session("lead"), target_member_id: "coder", operation_id: expect.any(String) });
  expect(second).toEqual(first);
  expect(readdirSync(x.directory)).toEqual([]);
});

it("ends nobody for a session that the kernel has not bound, or without an answer", async () => {
  const x = fixture();
  await expect(x.swarm.terminate("lead", "agent-old", "coder")).rejects.toMatchObject({ reason: "sender_changed" });
  x.kernel.online = false;
  await expect(x.swarm.terminate("lead", "agent-lead", "coder")).rejects.toMatchObject({ reason: "kernel_unavailable" });
  expect(x.terminate).not.toHaveBeenCalled();
  expect(readdirSync(x.directory)).toEqual([]);
});

it("shows every state, and reads only pages again that can still change", async () => {
  const x = fixture();
  x.add("handed_off", "expired", "uncertain", "failed", "dispatching");
  const first = await x.swarm.feed();
  expect(first).toMatchObject({ live: true, confirmedAt: 77 });
  expect(first.messages.map(item => [item.seq, item.deliveryStatus])).toEqual(
    [[1, "delivered"], [2, "expired"], [3, "uncertain"], [4, "failed"], [5, "queued"]]);
  expect(first.messages[0]).toMatchObject({ fromAgentId: "agent-lead", toAgentId: "agent-coder", threadId: "thread", timestamp: 5 });
  expect(x.listed()).toEqual(["start", "a2", "a4"]);

  x.request.mockClear();
  x.rows[2]!.state = "handed_off";
  x.add("queued", "queued");
  expect((await x.swarm.feed()).messages.map(item => item.deliveryStatus)).toEqual(
    ["delivered", "expired", "delivered", "failed", "queued", "queued", "queued"]);
  expect(x.listed()).toEqual(["a2", "a4", "a6"]);
});

it("keeps the last confirmed messages during an outage and says that they are not live", async () => {
  const x = fixture();
  await expect((x.kernel.online = false, x.swarm.feed())).resolves.toEqual({ live: false, messages: [] });
  x.kernel.online = true;
  x.add("queued");
  await x.swarm.feed();
  x.kernel.online = false;
  await expect(x.swarm.feed()).resolves.toMatchObject({ live: false, confirmedAt: 77, messages: [{ seq: 1, deliveryStatus: "queued" }] });
});

it("names unclear messages by number and recipient alone, and never from an old answer", async () => {
  const x = fixture();
  x.add("handed_off", "uncertain", "queued");
  const { toMemberId } = (await x.swarm.feed()).messages[1]!;
  await expect(x.swarm.unclear()).resolves.toEqual([{ seq: 2, toMemberId }]);
  x.kernel.online = false;
  await expect(x.swarm.unclear()).rejects.toThrow();
});

it("starts again once when the kernel no longer takes a saved cursor", async () => {
  const x = fixture();
  x.add("handed_off", "handed_off", "handed_off", "handed_off", "queued");
  await x.swarm.feed();
  x.kernel.cursors = "b";
  x.request.mockClear();
  await expect(x.swarm.feed()).resolves.toMatchObject({ live: true, messages: { length: 5 } });
  expect(x.listed()).toEqual(["a4", "start", "b2", "b4"]);
});

it("names who cannot work, and says when the kernel does not know about it", async () => {
  const x = fixture();
  const availability = { state: "unavailable", reason: "network", for_ms: 1, held: 2 };
  Object.assign(x.members[1]!, { availability });
  expect(await x.swarm.outages()).toEqual(new Map([["coder", availability]]));
  x.kernel.availability = false;
  const asked = x.request.mock.calls.length;
  expect(await x.swarm.outages()).toBeUndefined();
  expect(x.swarm.holdsMessages).toBe(false);
  // An unknown method would close the connection.
  await expect(x.swarm.release("coder")).resolves.toBe(false);
  expect(x.request).toHaveBeenCalledTimes(asked);
  x.kernel.online = false;
  x.kernel.availability = true;
  await expect(x.swarm.outages()).rejects.toMatchObject({ code: "kernel_unavailable" });
  expect(x.swarm.holdsMessages).toBe(true);
});

it("lists the messages that wait for members that cannot work, and only those", async () => {
  const x = fixture();
  x.add("queued", "handed_off", "queued", "dispatching");
  expect(await x.swarm.held()).toEqual([]);
  Object.assign(x.members[1]!, { availability: { state: "probing", reason: "network", for_ms: 1, held: 2 } });
  expect(await x.swarm.held()).toEqual([1, 3].map(seq => ({ seq, from: "lead", to: "coder", summary: `Message ${seq}` })));
  x.members.splice(1, 1, { member_id: "other", state: "active", session: session("other"), availability: { state: "unavailable", reason: "network", for_ms: 1, held: 0 } } as never);
  expect(await x.swarm.held()).toEqual([]);
  x.kernel.online = false;
  await expect(x.swarm.held()).rejects.toMatchObject({ code: "kernel_unavailable" });
});

it("releases a member with one operation for each click, also after a lost answer", async () => {
  const x = fixture();
  x.kernel.lost = 1;
  await expect(x.swarm.release("coder")).resolves.toBe(true);
  await expect(x.swarm.release("coder")).resolves.toBe(true);
  x.kernel.lost = 2;
  await expect(x.swarm.release("coder")).rejects.toMatchObject({ code: "request_timeout" });
  const ids = x.request.mock.calls.filter(([method]) => method === "member.release").map(([, params]) => params.operation_id);
  expect(ids.map(value => ids.indexOf(value))).toEqual([0, 0, 2, 3, 3]);
});

it("passes on that the recipient cannot work", async () => {
  const x = fixture();
  x.send.mockResolvedValueOnce({ message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq: 8 }, state: "admitted", recipient_availability: { state: "probing" } });
  await expect(x.swarm.send(message)).resolves.toEqual({ seq: 8, toAgentId: "agent-coder", availability: { state: "probing" } });
});

it("names expired messages with their sender, and their time only if it was over", async () => {
  const x = fixture();
  x.add("expired", "handed_off", "expired", "queued");
  // The fixture reads at 77 and messages end at 9.
  expect(await x.swarm.expired()).toEqual([1, 3].map(seq => ({ seq, deliveryId: `dlv_${suffix}${seq - 1}`, senderMemberId: "lead", openAgentId: "agent-lead", recipient: "coder", minutes: 1 })));
  // One that the kernel ended before its time, for example at a hand-back.
  x.rows[2]!.expires = 78;
  expect((await x.swarm.expired())[1]).toEqual({ seq: 3, deliveryId: `dlv_${suffix}2`, senderMemberId: "lead", openAgentId: "agent-lead", recipient: "coder" });
  x.kernel.online = false;
  await expect(x.swarm.expired()).rejects.toMatchObject({ code: "kernel_unavailable" });
});

it("names the sending member of an expired message also when its session cannot be read", async () => {
  const x = fixture();
  x.add("expired");
  x.kernel.bindings = false;
  expect(await x.swarm.expired()).toEqual([{ seq: 1, deliveryId: `dlv_${suffix}0`, senderMemberId: "lead", recipient: "coder", minutes: 1 }]);
});

it("keeps the expiry addressed to the sender member when its session changes", async () => {
  const x = fixture();
  x.add("queued");
  await expect(x.swarm.feed()).resolves.toMatchObject({ messages: [{ fromAgentId: "agent-lead" }] });
  x.bindings.set("lead", "agent-lead-new");
  x.members[0]!.session = { session_id: "sess_lead_new", epoch: 2 };
  x.rows[0]!.state = "expired";
  expect(await x.swarm.expired()).toEqual([{
    seq: 1, deliveryId: `dlv_${suffix}0`, senderMemberId: "lead", openAgentId: "agent-lead-new", recipient: "coder", minutes: 1,
  }]);
});
