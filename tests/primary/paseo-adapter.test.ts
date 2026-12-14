import { expect, it, vi } from "vitest";
import type { KernelV03Params, KernelV03Result } from "../../server/kernel-client";
import type { DrainHost } from "../../server/primary/drain";
import type { Intent, NativeIntentCommand } from "../../server/primary/intent-executor";
import type { NativeMessageCommand } from "../../server/primary/message-executor";
import { PaseoAdapter, readSwarmView, type SwarmView } from "../../server/primary/paseo-adapter";
import { parseTeamEnvelope } from "../../shared/message-digest";
import { MEMBER_LABEL, TEAM_LABEL } from "../../shared/research-team";
import { nodeId, suffix, swarmId } from "../kernel-client/fake-kernel";

type Agent = { id: string; workspaceId: string; provider: string; status: string; attentionReason?: string; archivedAt?: string; labels: Record<string, string> };
type Queued = { id: string; held: boolean };
const deliveryId = `dlv_${suffix}`;
const ref = (index: number) => ({ session_id: `sess_${suffix.slice(0, -1)}${index}`, epoch: 1 });
const digest = `sha256:${"a".repeat(64)}`;

function setup() {
  const agents = new Map<string, Agent>();
  const queues = new Map<string, Queued[]>();
  const timelines = new Map<string, object[]>();
  const add = (id: string, memberId: string, patch: Partial<Agent> = {}) => agents.set(id, { id, workspaceId: "wks", provider: "claude",
    status: "idle", labels: { [TEAM_LABEL]: "team", [MEMBER_LABEL]: memberId }, ...patch });
  add("agent-lead", "lead");
  add("agent-coder", "coder", { provider: "codex" });
  const calls: string[] = [];
  const api = {
    refresh: vi.fn(async (id: string) => { calls.push("refresh"); const agent = agents.get(id); return agent ? { agent: { ...agent }, project: null } : null; }),
    queue: vi.fn(async (id: string) => { calls.push("queue");
      // These three errors are the daemon's own answers, seen in check A.
      if (!agents.has(id)) throw new Error(`Unknown agent '${id}'`);
      if (agents.get(id)!.archivedAt) throw new Error(`Agent is archived: ${id}`);
      return { items: queues.get(id) ?? [] }; }),
    timeline: vi.fn(async (id: string, _options: object) => { calls.push("timeline");
      if (!agents.has(id)) throw new Error(`Agent not found: ${id}`);
      return { entries: (timelines.get(id) ?? []).map(item => ({ item })) }; }),
    send: vi.fn(async (_id: string, _text: string, _options: object) => { calls.push("send"); }),
    archive: vi.fn(async (id: string) => { calls.push("archive"); agents.get(id)!.archivedAt = "now"; }),
  };
  const paseo = { agents: { ref: (id: string) => ({ id, refresh: () => api.refresh(id), queue: { list: () => api.queue(id) },
    timeline: { refetch: (options: object) => api.timeline(id, options) }, send: (text: string, options: object) => api.send(id, text, options),
    archive: () => api.archive(id) }) } };
  let view: SwarmView = { policyRevision: 4, placementRevision: 2, projectRef: "prj_1", workspaceRef: "wks", members: [
    { memberId: "lead", session: ref(1), binding: { agentId: "agent-lead", provider: "claude" } },
    { memberId: "coder", session: ref(2), binding: { agentId: "agent-coder", provider: "codex" } },
  ] };
  const created = new Map<string, string>(), reloading = new Set<string>();
  const adapter = new PaseoAdapter(paseo as never, "team", { view: async () => view, created: async () => created, reloading });
  return { agents, queues, timelines, add, calls, api, adapter, created, reloading,
    get view() { return view; }, change: (patch: Partial<SwarmView>) => { view = { ...view, ...patch }; } };
}

const message = (patch: object = {}) => ({ delivery_id: deliveryId, recipient: { member_id: "coder", session: ref(2), binding: { kind: "paseo", agent_id: "agent-coder" } },
  message: { message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq: 12 }, from_member_id: "lead", to_member_id: "coder", thread_id: "kernel",
    reply_to: { swarm_id: swarmId, origin_node: nodeId, origin_seq: 7 }, summary: "A short summary", tag: "task", body: "The body.", ...patch } }) as NativeMessageCommand;

function intent(kind: Intent["kind"], patch: Partial<Intent> = {}): NativeIntentCommand {
  const value = { intent_id: `int_${suffix}`, swarm_id: swarmId, kind, member_id: "helper", generation: 1, origin: "terminate", replay_key: "key",
    state: "dispatching", lease_epoch: 1, outcome_unknown: false, issued_at_ms: 1, expires_at_ms: 2,
    ...(kind === "archive" && { expected_session: ref(3), binding: { kind: "paseo", agent_id: "agent-helper" } }), ...patch } as Intent;
  return { intent: value, requestKey: value.replay_key, fingerprint: digest, target: { policyRevision: 4, placementRevision: 2, projectRef: "prj_1" } };
}

const confirm = async () => {};

async function deliver(x: ReturnType<typeof setup>, command = message()) {
  expect(await x.adapter.messages.verify(command)).toBe(true);
  return x.adapter.messages.send(command, confirm);
}

it("hands a message to Paseo's queue under its delivery ID, right after a last look at the session", async () => {
  const x = setup();
  await expect(deliver(x)).resolves.toEqual({ kind: "handed_off", evidence: "paseo_accepted" });
  const [id, text, options] = x.api.send.mock.calls[0]!;
  expect([id, options]).toEqual(["agent-coder", { sourceAgentId: "agent-lead", activeTurnBehavior: "queue", messageId: deliveryId }]);
  expect(parseTeamEnvelope(text)).toEqual({ seq: 12, threadId: "kernel", replyToSeq: 7, tag: "task", summary: "A short summary", body: "The body." });
  expect(x.calls).toEqual(["queue", "refresh", "queue", "refresh", "send"]);
});

it("marks a message as the test of a member that cannot work before anything is sent, and sends it also when that fails", async () => {
  const x = setup();
  const testing = vi.fn(async (..._args: unknown[]) => { x.calls.push("mark"); throw new Error("The disk is full."); });
  const adapter = new PaseoAdapter({ agents: { ref: (id: string) => ({ id, refresh: () => x.api.refresh(id), queue: { list: () => x.api.queue(id) },
    send: (text: string, options: object) => x.api.send(id, text, options) }) } } as never, "team",
  { view: async () => x.view, created: async () => x.created, turns: { testing, read: async () => [], idle: async () => {} } });
  expect(await adapter.messages.verify(message())).toBe(true);
  await expect(adapter.messages.send(message(), async () => { x.calls.push("confirm"); })).resolves.toMatchObject({ kind: "handed_off" });
  expect(testing).toHaveBeenCalledWith("coder", "agent-coder", deliveryId, expect.any(Number));
  expect(x.calls.slice(-3)).toEqual(["mark", "confirm", "send"]);
});

it("looks at the sessions again before it reports without an occupancy look", async () => {
  const x = setup();
  const report = { id: "turn", state: "unavailable" as const, reason: "signed_out" as const };
  const adapter = new PaseoAdapter({ agents: {} } as never, "team", { view: async () => x.view, created: async () => x.created,
    turns: { testing: async () => {}, idle: async () => {}, read: async () => [{ memberId: "coder", agentId: "agent-new", report }] } });
  const request = vi.fn(async (..._args: unknown[]) => ({}));
  const rows = () => [{ member_id: "coder", session: x.view.members[1]!.session }] as never;
  await adapter.availability!({ swarmId, request } as never, rows(), [], 0);
  expect(request).not.toHaveBeenCalled();
  x.change({ members: [x.view.members[0]!, { memberId: "coder", session: ref(3), binding: { agentId: "agent-new", provider: "codex" } }] });
  await adapter.availability!({ swarmId, request } as never, rows(), [], 0);
  expect(request).toHaveBeenCalledWith("driver.availability", { swarm_id: swarmId, session: ref(3), report_id: "turn", state: "unavailable", reason: "signed_out" });
});

it("logs why it could not read which members cannot work", async () => {
  const x = setup(), log = vi.fn();
  const adapter = new PaseoAdapter({ agents: {} } as never, "team", { view: async () => x.view, created: async () => x.created, log,
    turns: { testing: async () => {}, idle: async () => {}, read: async () => { throw new Error("disk full"); } } });
  await expect(adapter.availability!({ swarmId } as never, [], [], 0)).resolves.toEqual([]);
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("disk full"));
});

it("asks whether it is still in charge after its last look, and sends nothing if it is not", async () => {
  const x = setup();
  expect(await x.adapter.messages.verify(message())).toBe(true);
  await expect(x.adapter.messages.send(message(), async () => {
    expect(x.calls.slice(-2)).toEqual(["queue", "refresh"]);
    throw new Error("superseded");
  })).rejects.toThrow("superseded");
  expect(x.api.send).not.toHaveBeenCalled();
});

it.each<[string, (x: ReturnType<typeof setup>) => unknown, object]>([
  ["the queue", x => x.queues.set("agent-coder", [{ id: deliveryId, held: false }]), { kind: "handed_off", evidence: "paseo_queue" }],
  ["a peer message in the timeline", x => x.timelines.set("agent-coder", [{ type: "tool_call", callId: `paseo-agent-message:${deliveryId}` }]),
    { kind: "handed_off", evidence: "paseo_timeline" }],
  ["a prompt in the timeline", x => x.timelines.set("agent-coder", [{ type: "user_message", text: "x", clientMessageId: deliveryId }]),
    { kind: "handed_off", evidence: "paseo_timeline" }],
  ["the timeline while the queue cannot be read", x => {
    x.timelines.set("agent-coder", [{ type: "user_message", text: "x", messageId: deliveryId }]);
    x.api.queue.mockRejectedValue(new Error("offline"));
  }, { kind: "handed_off", evidence: "paseo_timeline" }],
  ["nothing", x => {
    x.queues.set("agent-coder", [{ id: "other", held: false }]);
    x.timelines.set("agent-coder", [{ type: "assistant_message", text: deliveryId }, { type: "tool_call", callId: deliveryId }]);
  }, { kind: "unknown" }],
  ["no answer", x => { x.api.queue.mockRejectedValue(new Error("offline")); x.api.timeline.mockRejectedValue(new Error("offline")); }, { kind: "unknown" }],
])("believes only a read after Paseo took a message and then failed: %s", async (_label, arrange, expected) => {
  const x = setup();
  x.api.send.mockImplementationOnce(async () => {
    arrange(x);
    throw new Error("Agent is archived; nothing was sent");
  });
  await expect(deliver(x)).resolves.toEqual(expected);
  expect(x.api.send).toHaveBeenCalledOnce();
});

const coder = (x: ReturnType<typeof setup>) => x.agents.get("agent-coder")!;
const blockers: [string, (x: ReturnType<typeof setup>) => unknown][] = [
  ["session_archived", x => { coder(x).archivedAt = "now"; }],
  ["session_gone", x => x.agents.delete("agent-coder")],
  ["session_labels", x => { coder(x).labels[MEMBER_LABEL] = "lead"; }],
  ["session_labels", x => { coder(x).labels[TEAM_LABEL] = "other"; }],
  ["session_provider", x => { coder(x).provider = "claude"; }],
  ["session_moved", x => { coder(x).workspaceId = "elsewhere"; }],
];
it.each(blockers)("sends nothing to a session that no longer fits: %s", async (reason, change) => {
  const early = setup();
  change(early);
  await expect(early.adapter.messages.verify(message())).resolves.toBe(false);
  // The same change between the check and the send.
  const late = setup();
  expect(await late.adapter.messages.verify(message())).toBe(true);
  change(late);
  await expect(late.adapter.messages.send(message(), confirm)).resolves.toEqual({ kind: "refused", reason, retryable: false, evidence: "nothing_sent" });
  for (const x of [early, late]) expect(x.api.send).not.toHaveBeenCalled();
});

it("treats a session that Paseo found by name as gone", async () => {
  const x = setup();
  x.api.refresh.mockResolvedValue({ agent: { ...coder(x), id: "agent-other" }, project: null });
  await expect(x.adapter.messages.verify(message())).resolves.toBe(false);
});

it.each<[string, (x: ReturnType<typeof setup>) => unknown, string | undefined | Error]>([
  ["in the timeline of an archived session", x => {
    x.agents.get("agent-coder")!.archivedAt = "now";
    x.timelines.set("agent-coder", [{ type: "tool_call", callId: `paseo-agent-message:${deliveryId}` }]);
  }, "timeline"],
  ["nowhere in an archived session", x => { x.agents.get("agent-coder")!.archivedAt = "now"; }, undefined],
  ["nowhere, because the session is gone", x => x.agents.delete("agent-coder"), undefined],
  ["nowhere in a live session", () => {}, undefined],
  ["unknown, because the queue of a live session cannot be read", x => x.api.queue.mockRejectedValue(new Error("offline")), new Error()],
  ["unknown, because the timeline of a live session cannot be read", x => x.api.timeline.mockRejectedValue(new Error("offline")), new Error()],
  ["unknown, because the timeline of an archived session cannot be read", x => {
    x.agents.get("agent-coder")!.archivedAt = "now";
    x.api.timeline.mockRejectedValue(new Error("offline"));
  }, new Error()],
  ["unknown, because the session cannot be read either", x => {
    x.agents.get("agent-coder")!.archivedAt = "now";
    x.api.refresh.mockRejectedValue(new Error("offline"));
  }, new Error()],
])("finds a delivery %s", async (_label, arrange, expected) => {
  const x = setup();
  arrange(x);
  const found = x.adapter.findDelivery("agent-coder", deliveryId);
  if (expected instanceof Error) await expect(found).rejects.toThrow();
  else await expect(found).resolves.toBe(expected);
});

it("takes no message for a session while its reload has not ended", () => {
  const x = setup();
  x.reloading.add("agent-coder");
  expect([x.adapter.messages.closed!("agent-coder"), x.adapter.messages.closed!("agent-lead")]).toEqual([true, false]);
  x.reloading.clear();
  expect(x.adapter.messages.closed!("agent-coder")).toBe(false);
});

it("sends nothing and keeps the message while the queue of a live session cannot be read", async () => {
  const x = setup();
  x.api.queue.mockRejectedValue(new Error("offline"));
  await expect(x.adapter.messages.verify(message())).rejects.toMatchObject({ reason: "queue_unreadable" });
  expect(x.calls).not.toContain("send");
});

it("returns a message for a full queue, and refuses it if the queue filled up after the check", async () => {
  const x = setup();
  x.queues.set("agent-coder", Array.from({ length: 99 }, (_, index) => ({ id: `${index}`, held: false })));
  expect(await x.adapter.messages.verify(message())).toBe(true);
  x.queues.get("agent-coder")!.push({ id: "last", held: false });
  await expect(x.adapter.messages.send(message(), confirm)).resolves.toMatchObject({ kind: "refused", reason: "recipient_queue_full", retryable: true });
  await expect(x.adapter.messages.verify(message())).rejects.toMatchObject({ reason: "recipient_queue_full" });
  expect(x.api.send).not.toHaveBeenCalled();
});

it("returns a message while the host records and the kernel disagree, or Paseo does not answer", async () => {
  const x = setup();
  const [lead, recipient] = x.view.members;
  for (const [members, reason] of [
    [[lead!, { ...recipient!, session: ref(5) }], "recipient_changed"], [[lead!], "recipient_changed"],
    [[lead!, { ...recipient!, binding: undefined }], "binding_unknown"],
    [[lead!, { ...recipient!, binding: { agentId: "agent-old", provider: "codex" } }], "binding_unknown"],
    [[{ ...lead!, binding: undefined }, recipient!], "binding_unknown"],
  ] as const) {
    x.change({ members });
    await expect(x.adapter.messages.verify(message())).rejects.toMatchObject({ reason });
  }
  x.change({ members: [lead!, recipient!] });
  x.api.refresh.mockRejectedValueOnce(new Error("offline"));
  await expect(x.adapter.messages.verify(message())).rejects.toThrow("offline");
  expect(await x.adapter.messages.verify(message())).toBe(true);
  x.api.refresh.mockRejectedValueOnce(new Error("offline"));
  await expect(x.adapter.messages.send(message(), confirm)).resolves.toEqual({ kind: "refused", reason: "session_unreadable", retryable: true, evidence: "nothing_sent" });
  expect(x.api.send).not.toHaveBeenCalled();
});

it("never shows the message of an ended sender as the user's own", async () => {
  const x = setup();
  x.change({ members: x.view.members.slice(1) });
  await expect(x.adapter.messages.verify(message())).resolves.toBe(false);
  await expect(x.adapter.messages.send(message(), confirm)).resolves.toMatchObject({ kind: "refused", reason: "sender_ended", retryable: false });
  expect(x.api.send).not.toHaveBeenCalled();
});

it.each<["archive" | "cleanup"]>([["archive"], ["cleanup"]])("ends the session of an %s and reports what it found", async kind => {
  const run = async (arrange: (x: ReturnType<typeof setup>) => unknown = () => {}) => {
    const x = setup();
    x.add("agent-helper", "helper");
    if (kind === "cleanup") x.created.set("key", "agent-helper");
    arrange(x);
    const command = intent(kind);
    expect(await x.adapter.intents.verify(command)).toBe(true);
    return { x, outcome: await x.adapter.intents.execute(command), archived: x.api.archive.mock.calls.length };
  };
  const helper = (x: ReturnType<typeof setup>) => x.agents.get("agent-helper")!;
  const inUse = (x: ReturnType<typeof setup>) => x.change({ members: [...x.view.members, { memberId: "next", session: ref(4), binding: { agentId: "agent-helper", provider: "claude" } }] });

  await expect(run()).resolves.toMatchObject({ outcome: { kind: "done", evidence: "paseo_archived" }, archived: 1 });
  // Nothing is left to end.
  await expect(run(x => x.agents.delete("agent-helper"))).resolves.toMatchObject({ outcome: { kind: "done", evidence: "session_gone" }, archived: 0 });
  await expect(run(x => { helper(x).archivedAt = "by hand"; })).resolves.toMatchObject({ outcome: { kind: "done", evidence: "session_archived" }, archived: 0 });
  // A current member uses it (SPEC 14.7).
  await expect(run(inUse)).resolves.toMatchObject({ archived: 0, outcome: kind === "cleanup" ? { kind: "done", evidence: "session_in_use" }
    : { kind: "refused", reason: "session_in_use", retryable: false } });
  // It belongs to something else.
  for (const labels of [{}, { [TEAM_LABEL]: "other", [MEMBER_LABEL]: "helper" }, { [TEAM_LABEL]: "team", [MEMBER_LABEL]: "coder" }, { [TEAM_LABEL]: "team" }]) {
    await expect(run(x => { helper(x).labels = labels as Record<string, string>; })).resolves
      .toMatchObject({ outcome: { kind: "refused", reason: "session_labels", retryable: false }, archived: 0 });
  }
  // Nobody can tell yet.
  await expect(run(x => x.change({ members: [...x.view.members, { memberId: "next", session: ref(4) }] }))).resolves
    .toMatchObject({ outcome: { kind: "refused", reason: "binding_unknown", retryable: true }, archived: 0 });
  await expect(run(x => x.api.refresh.mockRejectedValue(new Error("offline")))).resolves
    .toMatchObject({ outcome: { kind: "refused", reason: "session_unreadable", retryable: true }, archived: 0 });

  // Paseo's error decides nothing.
  const failing = (after: (x: ReturnType<typeof setup>) => unknown) => run(x => x.api.archive.mockImplementation(async () => { after(x); throw new Error("Agent not found"); }));
  await expect(failing(x => { helper(x).archivedAt = "now"; })).resolves.toMatchObject({ outcome: { kind: "done", evidence: "session_archived" }, archived: 1 });
  await expect(failing(() => {})).resolves.toMatchObject({ outcome: { kind: "refused", reason: "archive_unconfirmed", retryable: true }, archived: 1 });
  await expect(failing(x => x.api.refresh.mockRejectedValue(new Error("offline")))).resolves.toMatchObject({ outcome: { kind: "unknown" }, archived: 1 });
});

it("archives nothing when no record names the session of a cleanup", async () => {
  const x = setup();
  x.add("agent-helper", "helper");
  await expect(x.adapter.intents.execute(intent("cleanup"))).resolves.toMatchObject({ kind: "refused", reason: "session_unknown", retryable: true });
  expect(x.api.archive).not.toHaveBeenCalled();
});

it("proves an earlier archive only with a session that has ended", async () => {
  const x = setup();
  x.add("agent-helper", "helper");
  await expect(x.adapter.intents.lookup("key")).resolves.toEqual({ state: "unknown" });
  await x.adapter.intents.verify(intent("archive", { outcome_unknown: true }));
  // The session is still there, and archiving twice is harmless.
  await expect(x.adapter.intents.lookup("key")).resolves.toEqual({ state: "repeatable" });
  x.agents.get("agent-helper")!.archivedAt = "now";
  await expect(x.adapter.intents.lookup("key")).resolves.toEqual({ state: "completed", fingerprint: digest, outcome: { kind: "done", evidence: "session_archived" } });
  await expect(x.adapter.intents.lookup("another-key")).resolves.toEqual({ state: "unknown" });
});

it("tells whether the session of an archive has ended, and fails if that cannot be read", async () => {
  const x = setup();
  x.add("agent-helper", "helper");
  const ended = (kind: "archive" | "cleanup" = "archive") => x.adapter.intents.ended!(intent(kind).intent);
  await expect(ended()).resolves.toBeUndefined();
  // No record names the session of this cleanup.
  await expect(ended("cleanup")).resolves.toBeUndefined();
  x.agents.get("agent-helper")!.archivedAt = "now";
  await expect(ended()).resolves.toBe("session_archived");
  x.agents.delete("agent-helper");
  await expect(ended()).resolves.toBe("session_gone");
  x.api.refresh.mockRejectedValueOnce(new Error("offline"));
  await expect(ended()).rejects.toThrow("offline");
});

it.each<Intent["kind"]>(["create", "reset", "rebind", "publish", "workspace"])("refuses a %s without a guess", async kind => {
  const x = setup();
  const command = intent(kind);
  expect(await x.adapter.intents.verify(command)).toBe(true);
  await expect(x.adapter.intents.execute(command)).resolves.toEqual({ kind: "refused", reason: "not_supported", retryable: false, evidence: "nothing_changed" });
  await expect(x.adapter.intents.lookup("key")).resolves.toEqual({ state: "unknown" });
  expect(x.calls).toEqual([]);
});

it("names the retained session as the target, under the newest policy revision it has read", async () => {
  const x = setup();
  const archive = intent("archive").intent;
  expect(x.adapter.target(archive)).toBeUndefined();
  await x.adapter.occupancy();
  expect(x.adapter.target(archive)).toEqual({ policyRevision: 4, placementRevision: 2, projectRef: "prj_1", workspaceRef: "wks",
    member: { id: "helper", generation: 1, session: ref(3), binding: { kind: "paseo", agent_id: "agent-helper" } } });
  // Stop All raises the revision while the intent is being prepared.
  x.change({ policyRevision: 5 });
  await x.adapter.intents.verify(intent("archive"));
  expect(x.adapter.target(archive)).toMatchObject({ policyRevision: 5 });
  expect(x.adapter.target(intent("cleanup").intent)?.member).toEqual({ id: "helper", generation: 1 });
  expect(x.adapter.target(intent("reset", { member_id: "coder", generation: undefined, expected_session: ref(2) }).intent)?.member)
    .toEqual({ id: "coder", session: ref(2), binding: { kind: "paseo", agent_id: "agent-coder" } });
});

it("reports a session with a waiting message as busy, and an ended one as free", async () => {
  const x = setup();
  const host: DrainHost = x.adapter;
  const states = async () => (await host.occupancy()).map(item => item.state);
  await expect(host.occupancy()).resolves.toEqual([{ session: ref(1), state: "idle" }, { session: ref(2), state: "idle" }]);
  x.queues.set("agent-coder", [{ id: deliveryId, held: false }]);
  x.agents.get("agent-lead")!.status = "running";
  expect(await states()).toEqual(["running", "running"]);
  // A message that the user paused with Stop starts nothing.
  x.queues.set("agent-coder", [{ id: deliveryId, held: true }]);
  Object.assign(x.agents.get("agent-lead")!, { attentionReason: "permission" });
  expect(await states()).toEqual(["awaiting_permission", "idle"]);
  x.agents.delete("agent-coder");
  Object.assign(x.agents.get("agent-lead")!, { archivedAt: "now" });
  expect(await states()).toEqual(["idle", "idle"]);
  // The kernel keeps its last state for a session that is not reported.
  x.change({ members: [...x.view.members, { memberId: "next", session: ref(4) }, { memberId: "new" }] });
  await expect(host.occupancy()).resolves.toHaveLength(2);
  x.api.refresh.mockRejectedValueOnce(new Error("offline"));
  await expect(host.occupancy()).rejects.toThrow("offline");
});

it("reads every page of the kernel's members, and refuses pages of two revisions", async () => {
  type Status = KernelV03Result<"swarm.status">;
  const page = (members: object[], patch: object = {}, revision = 4) => ({ record: { placement: { project_ref: "prj_1", workspace_ref: "wks" } }, members,
    as_of: { policy_revision: revision, lineage_revision: 1, placement_revision: 2, driver_epoch: 3 }, ...patch }) as unknown as Status;
  const row = (member_id: string, index: number, state = "configured") => ({ member_id, state, session: ref(index) });
  const read = (pages: Status[]) => {
    const status = vi.fn(async (_params: KernelV03Params<"swarm.status">) => pages.shift()!);
    const bindings = vi.fn(async () => new Map([["lead", { agentId: "agent-lead", provider: "claude" }]]));
    return { status, bindings, view: readSwarmView(swarmId, status, bindings) };
  };
  const good = read([page([row("lead", 1), row("gone", 2, "terminated")], { members_next_cursor: "next" }),
    page([{ ...row("helper", 3, "active"), generation: 2 }, { member_id: "new", state: "admitted", generation: 1 }])]);
  await expect(good.view).resolves.toEqual({ policyRevision: 4, placementRevision: 2, projectRef: "prj_1", workspaceRef: "wks", members: [
    { memberId: "lead", session: ref(1), binding: { agentId: "agent-lead", provider: "claude" } },
    { memberId: "helper", generation: 2, session: ref(3) }, { memberId: "new", generation: 1 },
  ] });
  expect(good.status.mock.calls.map(([params]) => params)).toEqual([{ swarm_id: swarmId }, { swarm_id: swarmId, member_cursor: "next" }]);
  expect(good.bindings).toHaveBeenCalledWith([{ memberId: "lead", session: ref(1) }, { memberId: "helper", generation: 2, session: ref(3) }]);
  await expect(read([page([], { members_next_cursor: "next" }), page([], {}, 5)]).view).rejects.toMatchObject({ reason: "view_changed" });
  await expect(read([page([], { members_next_cursor: "next" }), page([], { members_next_cursor: "next" })]).view).rejects.toMatchObject({ reason: "view_page_cycle" });
  await expect(read([page([], { record: {} })]).view).rejects.toMatchObject({ reason: "placement_unknown" });
});
