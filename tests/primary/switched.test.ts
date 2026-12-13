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
  const rows: { state: State; summary: string }[] = [];
  const kernel = { online: true, authority: "kernel", cursors: "a" };
  const members = [{ member_id: "lead", state: "active", session: session("lead") }, { member_id: "coder", state: "active", session: session("coder") },
    { member_id: "ended", state: "terminated" }, { member_id: "starting", state: "active" }];
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (!kernel.online) throw new KernelClientError("kernel_unavailable", "fixture outage");
    const as_of = { mode_revision: 1, policy_revision: 1, lineage_revision: 1, placement_revision: 1, driver_epoch: 1, read_at_ms: 77 };
    if (method === "swarm.status") return { record: { authority: kernel.authority, placement: { project_ref: "project" } }, members, as_of,
      providers: [] };
    const cursor = params.cursor as string | undefined;
    if (cursor && !cursor.startsWith(kernel.cursors)) throw new KernelClientError("invalid_params", "fixture cursor");
    const start = cursor ? Number(cursor.slice(1)) : 0;
    const end = start + pageLength;
    return { as_of, ...(end < rows.length && { next_cursor: `${kernel.cursors}${end}` }), messages: rows.slice(start, end).map((row, index) => ({
      message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq: start + index + 1 }, from_member_id: "lead", to_member_id: "coder",
      thread_id: "thread", summary: row.summary, body: "Body", admitted_at_ms: 5,
      delivery: { delivery_id: `dlv_${suffix}${start + index}`, state: row.state, outcome_unknown: false, expires_at_ms: 9 } })) };
  });
  const send = vi.fn(async (params: KernelV03Params<"message.send">, _limitMs: number) =>
    ({ message_id: { swarm_id: params.swarm_id, origin_node: nodeId, origin_seq: 8 }, state: "admitted" as const }));
  const directory = mkdtempSync(join(tmpdir(), "switched-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const terminate = vi.fn(async (_params: KernelV03Params<"member.terminate">, _limitMs: number) =>
    ({ terminated: [{ member_id: "coder", generation: 1, reason: "terminated" as const }], intents: [], lineage_revision: 2, policy_revision: 1 }));
  const swarm = new SwitchedSwarm(swarmId, nodeId, { reader: async () => ({ request }) as never, send: send as never, terminate,
    fence: { directory } as FenceStore,
    bindings: async current => new Map(current.map(({ memberId }) => [memberId, { agentId: `agent-${memberId}`, provider: "test" }])) });
  const add = (...states: State[]) => { for (const state of states) rows.push({ state, summary: `Message ${rows.length + 1}` }); };
  const listed = () => request.mock.calls.filter(([method]) => method === "message.list").map(([, params]) => params.cursor ?? "start");
  return { kernel, members, rows, add, request, listed, send, terminate, swarm, directory };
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
