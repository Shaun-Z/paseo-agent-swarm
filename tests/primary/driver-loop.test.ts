import { accessSync, constants } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError, type KernelV03Params, type KernelV03Result } from "../../server/kernel-client";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { wireV03 } from "../../server/kernel-client/wire-v03";
import { contentDigest } from "../../server/primary/content-bundles";
import { EffectsBlocked, type DriverAttachment } from "../../server/primary/attachment";
import { AvailabilityReports, type MemberTurns } from "../../server/primary/availability-reports";
import type { DrainHost } from "../../server/primary/drain";
import type { DriverLoopInput, LoopStatus } from "../../server/primary/driver-loop";
import type { SwarmView } from "../../server/primary/paseo-adapter";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { ManagedPrimary } from "../../server/primary/managed";
import type { NativeMessageOutcome } from "../../server/primary/message-executor";
import { deferred } from "../fixtures/async";
import { fakeKernel, nodeId, principal, signedHello, suffix, swarmId, type RequestFrame } from "../kernel-client/fake-kernel";
import { reconcileDelivery, reconcileIntent, reportDelivery, reportIntent } from "./delivery-rules";
import { enrolmentFixture } from "./enrolment-fixture";

type State = KernelV03Result<"driver.lease">["leases"][number]["message"]["delivery"]["state"];
type Intent = KernelV03Result<"driver.intents">["intents"][number];
type Message = { state: State; unknown: boolean; epoch: number; leasedUnder?: number; closed?: boolean };

const installation = "88be64d9-e186-452b-a00f-983638e3c88e";
const digest = "sha256:" + "a".repeat(64);
const id = (prefix: string, index: number) => `${prefix}_${suffix.slice(0, -1)}${index}`;
const session = { session_id: "sess_" + suffix, epoch: 1 };
const slow = { timeout: 30_000 };
const handedOff = async (): Promise<NativeMessageOutcome> => ({ kind: "handed_off", evidence: "paseo-accepted" });
const until = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 20 });

/** The loop flushes three files for every message. In memory, the waits below do not depend on how busy the disk is. */
const storage = (() => {
  try { accessSync("/dev/shm", constants.W_OK); return "/dev/shm"; } catch { return tmpdir(); }
})();

/** A kernel that is in charge of one Swarm, with real lease and attachment rules. */
async function fixture(options: { count?: number; cleanup?: boolean; lateEvidence?: boolean; availability?: boolean } = {}) {
  const root = await mkdtemp(join(storage, "primary-loop-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const expiry = Date.now() + 600_000;
  const messages = new Map<string, Message>();
  const queue = (index: number, unknown = false) => messages.set(id("dlv", index), { state: "queued", unknown, epoch: 0 });
  for (let index = 1; index <= (options.count ?? 0); index++) queue(index);
  const intents = new Map<string, Intent>(options.cleanup ? [[id("int", 1), { intent_id: id("int", 1), swarm_id: swarmId, kind: "cleanup",
    origin: "restore", replay_key: "cleanup-key", state: "pending", lease_epoch: 0, outcome_unknown: false, issued_at_ms: 1, expires_at_ms: expiry } as Intent]] : []);
  /** Messages for another session than the usual one. */
  const recipients = new Map<string, string>();
  const record = { authority: "kernel", native_mode: "off", mode_revision: 1, driver_epoch: 4, worker_generation: 0, placement_revision: 1,
    placement: { project_ref: "project", workspace_ref: "workspace" } };
  const requests: RequestFrame[] = [];
  let attached: { socket: { destroy(): unknown }; event(name: string): void } | undefined;
  let offline = false;
  let rejected: "operator" | "driver" | undefined;
  let lost: string | undefined;
  let lostAnswer: string | undefined;
  const admitted = new Map<unknown, number>();
  /** What the kernel says about the recipient, in a session with the capability. */
  let unable: { state: "unavailable" | "probing"; held: number } | undefined;
  let refusal: readonly [code: string, reason?: string] | undefined;
  let stopped: { params_digest: string; result: KernelV03Result<"member.terminate"> } | undefined;
  let stopRefusal: string | undefined;
  let laterStopRefusal: string | undefined;
  const asOf = () => ({ mode_revision: 1, policy_revision: 3, lineage_revision: 2, placement_revision: 1, driver_epoch: record.driver_epoch, read_at_ms: 1 });
  const view = (ref: string) => {
    const row = messages.get(ref)!;
    return { message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq: Number(ref.at(-1)) }, from_member_id: "worker", to_member_id: "lead",
      thread_id: "thread", summary: "Waiting message", body: `Body of ${ref}`, admitted_at_ms: 1,
      delivery: { delivery_id: ref, state: row.state, outcome_unknown: row.unknown, expires_at_ms: expiry } };
  };
  const count = (state: State) => [...messages.values()].filter(row => row.state === state).length;
  const lapse = () => {
    for (const row of messages.values()) if (row.state === "dispatching") Object.assign(row, { state: "uncertain", unknown: true });
    for (const row of intents.values()) if (row.state === "dispatching") Object.assign(row, { state: "uncertain", outcome_unknown: true });
  };
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(frame, connection) {
      if (offline) return connection.socket.destroy();
      connection.reply({ id: frame.id, result: signedHello(frame.params as Parameters<typeof signedHello>[0], {
        version: "0.3", capabilities: [...frame.params.capabilities as string[]].sort() }) });
    },
    auth(frame, connection) {
      const role = connection.frames[0]!.params.role as "operator" | "driver";
      connection.reply({ id: frame.id, ...(role === rejected ? { error: { code: "unauthenticated", message: "Fixture refusal" } }
        : { result: principal(role) }) });
    },
    request(frame, connection) {
      requests.push(frame);
      if (frame.method === lost) {
        lost = undefined;
        return connection.socket.destroy();
      }
      const reply = (result: object) => {
        // The client would treat a wrong result like a lost one, so a mistake in this fixture has to fail by itself.
        const checked = wireV03[frame.method as keyof typeof wireV03].result.safeParse(result);
        if (!checked.success) throw new Error(`The fixture answers ${frame.method} wrongly: ${checked.error.message}`);
        if (frame.method !== lostAnswer) return connection.reply({ id: frame.id, result });
        lostAnswer = undefined;
        connection.socket.destroy();
      };
      const refuse = (code: string, reason?: string) =>
        connection.reply({ id: frame.id, error: { code, message: "Fixture refusal", ...(reason && { data: { reason } }) } });
      const driverOnly = /^driver\.(?!attach)|^message/.test(frame.method) && !(frame.method === "message.get" && !frame.params.viewer);
      if (driverOnly && attached?.socket !== connection.socket) return refuse("conflict", "not_attached");
      switch (frame.method) {
        case "swarm.mode.get": return reply({ record, policy_revision: 3, lineage_revision: 2 });
        case "operation.lookup": return reply(stopped ? { status: "committed", ...stopped } : { status: "absent" });
        case "member.terminate": {
          if (stopRefusal) return refuse(stopRefusal);
          stopped ??= { params_digest: contentDigest(serializeObject({ method: frame.method, params: frame.params }, FRAME_MAX, true)),
            result: { terminated: [{ member_id: "helper", generation: 1, reason: "terminated" }], intents: [], lineage_revision: 3, policy_revision: 3 } };
          stopRefusal = laterStopRefusal;
          return reply(stopped.result);
        }
        case "swarm.status": return reply({ record, policy_revision: 3, lineage_revision: 2, members: unable ? [{ member_id: "lead", origin: "configured", state: "configured", session, queued_in: unable.held, queued_out: 0,
          availability: { ...unable, reason: "usage_limit", for_ms: 1 } }] : [],
          providers: [{ provider: "claude", occupied: 0, dispatching: count("dispatching"), queued: count("queued"), uncertain: count("uncertain") }],
          intents: { pending: [...intents.values()].filter(row => row.state === "pending").length, dispatching: 0, uncertain: 0 },
          attached: attached !== undefined, as_of: asOf() });
        case "driver.attach": {
          const generation = Number(frame.params.worker_generation);
          if (generation < record.worker_generation) return refuse("conflict", "stale_worker");
          // A new attachment ends every lease of the one it replaces, also while that connection is still open.
          lapse();
          record.worker_generation = generation;
          record.driver_epoch++;
          const owner = attached = { socket: connection.socket, event: name => connection.reply({ event: name, params: {} }) };
          connection.socket.once("close", () => {
            if (attached !== owner) return;
            lapse();
            attached = undefined;
          });
          return reply({ driver_epoch: record.driver_epoch, mode_revision: 1 });
        }
        case "driver.occupancy": return reply({});
        case "driver.lease": {
          const next = [...messages].find(([, row]) => row.state === "queued");
          if (!next) return reply({ leases: [] });
          const [ref, row] = next;
          Object.assign(row, { state: "dispatching", epoch: row.epoch + 1, leasedUnder: record.driver_epoch, closed: false });
          return reply({ leases: [{ delivery_id: ref, lease_epoch: row.epoch, lease_ttl_ms: 120_000, message: view(ref),
            recipient: { member_id: "lead", session, binding: { kind: "paseo", agent_id: recipients.get(ref) ?? "agent-lead" } } }] });
        }
        case "message.send": {
          const { idempotency_key, to } = frame.params as KernelV03Params<"message.send">;
          // Like the kernel, refuse before looking for a repeated key.
          if (refusal && (to === "stranger" || admitted.has(idempotency_key))) return refuse(...refusal);
          const duplicate = admitted.has(idempotency_key);
          if (!duplicate) {
            admitted.set(idempotency_key, messages.size + 1);
            queue(messages.size + 1);
          }
          return reply({ message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq: admitted.get(idempotency_key)! },
            delivery_id: id("dlv", admitted.get(idempotency_key)!), state: "admitted", duplicate });
        }
        case "message.get": return reply({ message: view(id("dlv", (frame.params as KernelV03Params<"message.get">).message_id.origin_seq)), as_of: asOf() });
        case "driver.report": {
          const { delivery_id, lease_epoch, outcome } = frame.params as KernelV03Params<"driver.report">;
          const reported = reportDelivery(messages.get(delivery_id)!, lease_epoch, outcome, record.driver_epoch);
          return "code" in reported ? refuse(reported.code, reported.reason) : reply(reported);
        }
        case "driver.reconcile":
          // Kernels before P3-34 ignore evidence for an uncertain intent.
          for (const entry of (frame.params as KernelV03Params<"driver.reconcile">).intents ?? []) {
            reconcileIntent(intents.get(entry.intent_id)!, entry.lease_epoch, entry.evidence, options.lateEvidence !== false);
          }
          return reply({ stale_sessions: [],
          resolved: (frame.params as KernelV03Params<"driver.reconcile">).deliveries.flatMap(entry => {
            const state = reconcileDelivery(messages.get(entry.delivery_id)!, entry.lease_epoch, entry.evidence);
            return state ? [{ delivery_id: entry.delivery_id, state }] : [];
          }) });
        case "driver.intents": {
          const next = [...intents.values()].find(row => row.state === "pending");
          if (next) Object.assign(next, { state: "dispatching", lease_epoch: next.lease_epoch + 1 });
          return reply({ intents: next ? [next] : [] });
        }
        case "intent.list": return reply({ intents: [...intents.values()], as_of: asOf() });
        case "driver.intent_report": {
          const { intent_id, lease_epoch, outcome } = frame.params as KernelV03Params<"driver.intent_report">;
          const reported = reportIntent(intents.get(intent_id)!, lease_epoch, outcome);
          return "code" in reported ? refuse(reported.code) : reply(reported);
        }
        default: throw new Error(`Unexpected request ${frame.method}`);
      }
    },
  });

  const scope = { installation, swarmId, nodeId, projectRef: "project", kernelHome: peer.home };
  const enrolment = enrolmentFixture(scope);
  await initializeWorkerGenerations(root, installation);
  const send = vi.fn<DrainHost["messages"]["send"]>(handedOff);
  const find = vi.fn<DrainHost["messages"]["find"]>(async () => undefined);
  const reloading = new Set<string>();
  const execute = vi.fn<DrainHost["intents"]["execute"]>(async () => ({ kind: "done", evidence: "cleaned" }));
  const lookup = vi.fn<DrainHost["intents"]["lookup"]>(async () => ({ state: "unknown" }));
  const ended = vi.fn<NonNullable<DrainHost["intents"]["ended"]>>(async () => undefined);
  const occupancy = vi.fn<DrainHost["occupancy"]>(async () => [{ session, state: "idle" }]);
  const host: DrainHost = { messages: { verify: async () => true, send, find, closed: agentId => reloading.has(agentId) }, occupancy,
    intents: { verify: async () => true, execute, lookup, ended },
    target: () => ({ policyRevision: 3, placementRevision: 1, projectRef: "project", workspaceRef: "workspace" }) };
  // Every call is a new plugin process: a higher worker generation and no shared memory.
  const process = async () => {
    const worker = (await WorkerGeneration.start(root, enrolment.control()))!;
    const fence = new FenceStore(root, scope, enrolment.control);
    const managed = new ManagedPrimary(fence, new EffectGate(Date.now, worker), enrolment.ports);
    const log: string[] = [];
    const connect = vi.fn(async (wake: () => void) => ({ operator: peer.client({ versions: ["0.3"], role: "operator" }),
      driver: peer.client({ versions: ["0.3"], capabilities: options.availability ? ["lifecycle", "availability"] : ["lifecycle"], onEvent: wake }) }));
    const serve = (maintain?: (attachment: DriverAttachment) => Promise<unknown>, notice?: DriverLoopInput["notice"]) => managed.serve({ worker, host, connect, maintain, notice, now: () => clock.stopped ?? Date.now(), log: line => log.push(line) });
    onTestFinished(() => managed.stopServing(1_000).then(() => {}));
    const clock: { stopped?: number } = {};
    const reached = (state: LoopStatus["state"], reason?: string) => until(() =>
      expect(managed.loopStatus).toMatchObject({ state, ...(reason && { reason }) }));
    return { worker, fence, managed, log, connect, clock, serve, reached, pending: () => new EffectGate().pending(fence) };
  };
  const first = await process();
  await first.fence.initialize("kernel_primary", { control: 1, mode: 1, driver: 4, worker: 0, placement: 1, policy: 3, lineage: 2 });
  return { ...first, process, peer, record, messages, intents, requests, queue, recipients, reloading, host, send, find, execute, lookup, ended, occupancy,
    intent: () => intents.get(id("int", 1))!,
    lose(method: string) { lost = method; },
    loseAnswer(method: string) { lostAnswer = method; },
    refuseSends(...value: [code: string, reason?: string]) { refusal = value; },
    /** Refuse at once, or only after a first stop has committed. */
    refuseStops(code: string, when: "now" | "later") { if (when === "now") stopRefusal = code; else laterStopRefusal = code; },
    states: () => [...messages.values()].map(row => row.state),
    unable(value?: typeof unable) { unable = value; },
    /** What `delivery.resolve` with `requeue` does. */
    requeue: (index: number) => Object.assign(messages.get(id("dlv", index))!, { state: "queued", closed: true }),
    event: () => attached!.event("delivery.available"),
    disconnect() { attached?.socket.destroy(); },
    setOffline(value: boolean) { offline = value; },
    reject(role?: "operator" | "driver") { rejected = role; } };
}

it("delivers what is queued, then rests without reading any session until the kernel has news", slow, async () => {
  const x = await fixture({ count: 2, cleanup: true });
  x.serve();
  await until(() => expect(x.states()).toEqual(["handed_off", "handed_off"]));
  expect(x.execute).toHaveBeenCalledTimes(1);
  await x.reached("running");
  await new Promise(resolve => setTimeout(resolve, 300));
  const [reads, asked] = [x.occupancy.mock.calls.length, x.requests.length];
  await new Promise(resolve => setTimeout(resolve, 6_000));
  expect(x.occupancy).toHaveBeenCalledTimes(reads);
  // One idle pass is one status request, at most every five seconds.
  expect(x.requests.slice(asked).map(frame => frame.method).filter(method => method !== "swarm.status")).toEqual([]);
  expect(x.requests.length - asked).toBeLessThanOrEqual(2);
  // Now no wait of the loop can end by time any more, so only the event can bring the next message out.
  x.clock.stopped = Date.now();
  x.queue(3);
  x.event();
  await until(() => expect(x.states()[2]).toBe("handed_off"));
  expect(x.log).toEqual([expect.stringContaining("connecting"), expect.stringContaining("running")]);
});

it("tells the kernel who cannot work before every occupancy report, and names only the sessions that may be named", slow, async () => {
  const x = await fixture({ count: 1, availability: true });
  const order: string[] = [];
  x.occupancy.mockImplementation(async () => { order.push("look"); return [{ session, state: "idle" }]; });
  let named = false;
  const availability = vi.fn<NonNullable<DrainHost["availability"]>>(async (_attachment, _rows, sessions) => {
    order.push(`report:${sessions.length}`);
    expect(x.requests.filter(frame => frame.method === "driver.occupancy")).toHaveLength(0);
    return named ? sessions : [];
  });
  x.host.availability = availability;
  x.unable({ state: "probing", held: 1 });
  x.queue(2);
  x.serve();
  await until(() => expect(x.states()[0]).toBe("handed_off"));
  expect(order.slice(0, 2)).toEqual(["look", "report:1"]);
  expect(availability.mock.calls[0]![1]).toMatchObject([{ member_id: "lead", availability: { state: "probing" } }]);
  expect(x.requests.map(frame => frame.method)).not.toContain("driver.occupancy");
  availability.mockImplementation(async (_attachment, _rows, sessions) => { named = true; return sessions; });
  x.queue(3);
  x.event();
  await until(() => expect(x.requests.map(frame => frame.method)).toContain("driver.occupancy"));
  expect(named).toBe(true);
});

it.each(["read", "write"] as const)("delivers to the other members while the plugin cannot %s its record of one that cannot work", slow, async action => {
  const x = await fixture({ count: 1, availability: true });
  const other = { session_id: session.session_id.slice(0, -1) + "Z", epoch: 1 };
  x.occupancy.mockImplementation(async () => [{ session, state: "idle" }, { session: other, state: "idle" }]);
  const fail = async () => { throw new Error("ENOSPC: no space left on device"); };
  const turns = { testing: fail, idle: vi.fn(fail),
    read: vi.fn(action === "read" ? fail : async () => [{ memberId: "worker", agentId: "agent-worker", probe: { deliveryId: "dlv", at: 1 } }]) } as unknown as MemberTurns;
  const view = async () => ({ members: [{ memberId: "lead", session, binding: { agentId: "agent-lead", provider: "claude" } },
    { memberId: "worker", session: other, binding: { agentId: "agent-worker", provider: "claude" } }] }) as unknown as SwarmView;
  x.host.availability = new AvailabilityReports(turns, view, line => { x.log.push(line); }).beforeOccupancy;
  x.serve();
  await until(() => expect(x.states()).toEqual(["handed_off"]));
  x.queue(2);
  x.event();
  await until(() => expect(x.states()).toEqual(["handed_off", "handed_off"]));
  await x.reached("running");
  expect(action === "read" ? turns.read : turns.idle).toHaveBeenCalled();
  const named = x.requests.filter(frame => frame.method === "driver.occupancy").map(frame => (frame.params as KernelV03Params<"driver.occupancy">).sessions.length);
  expect(new Set(named)).toEqual(new Set([action === "read" ? 2 : 1]));
  // The connection was never given up, and the cause is in the log once.
  expect(x.connect).toHaveBeenCalledTimes(1);
  expect(x.log).toEqual([expect.stringContaining("connecting"), expect.stringContaining(`could not ${action} its record`), expect.stringContaining("running")]);
});

it("never calls driver.availability on a 0.3 kernel without the capability, over delivery and the next event", slow, async () => {
  const x = await fixture({ count: 1 });
  const availability = vi.fn<NonNullable<DrainHost["availability"]>>(async (_attachment, _rows, sessions) => sessions);
  x.host.availability = availability;
  x.serve();
  await until(() => expect(x.states()).toEqual(["handed_off"]));
  await x.reached("running");
  x.queue(2);
  x.event();
  await until(() => expect(x.states()).toEqual(["handed_off", "handed_off"]));
  expect(availability).not.toHaveBeenCalled();
  expect(x.requests.map(frame => frame.method)).not.toContain("driver.availability");
});

it("reads no session for messages that nobody can deliver now, but goes on reporting", slow, async () => {
  const x = await fixture({ availability: true });
  x.host.availability = vi.fn(async () => []);
  x.unable({ state: "unavailable", held: 2 });
  // The fixture's kernel would lease them, so a lease shows that the loop took them for work.
  for (const index of [1, 2]) x.queue(index);
  x.serve();
  await x.reached("running");
  const calls = vi.mocked(x.host.availability).mock.calls.length;
  await until(() => expect(vi.mocked(x.host.availability!).mock.calls.length).toBeGreaterThan(calls));
  expect(x.occupancy).not.toHaveBeenCalled();
  expect(x.states()).toEqual(["queued", "queued"]);
  // The messages of a member that the kernel tests are work.
  x.unable({ state: "probing", held: 2 });
  x.event();
  await until(() => expect(x.states()).toEqual(["handed_off", "handed_off"]));
});

it("asks for nothing that a kernel without the capability does not know", slow, async () => {
  const x = await fixture({ count: 1 });
  x.host.availability = vi.fn(async () => []);
  x.serve();
  await until(() => expect(x.states()).toEqual(["handed_off"]));
  await x.reached("running");
  expect(x.host.availability).not.toHaveBeenCalled();
  expect(x.requests.map(frame => frame.method)).toContain("driver.occupancy");
});

it("does other work only when nothing is due, and goes on when that fails", slow, async () => {
  const x = await fixture({ count: 2 });
  const states: State[][] = [];
  const maintain = vi.fn(async (attachment: DriverAttachment) => {
    attachment.assertLive();
    states.push(x.states());
    throw new Error("no session");
  });
  x.serve(maintain);
  await until(() => expect(maintain).toHaveBeenCalled());
  expect(states[0]).toEqual(["handed_off", "handed_off"]);
  x.queue(3);
  x.event();
  await until(() => expect(x.states()[2]).toBe("handed_off"));
  expect(x.managed.loopStatus).toMatchObject({ state: "running" });
  expect(x.connect).toHaveBeenCalledOnce();
});

it("passes the last status on for notices, and goes on when they fail", slow, async () => {
  const x = await fixture({ availability: true });
  x.unable({ state: "unavailable", held: 1 });
  const notice = vi.fn<NonNullable<DriverLoopInput["notice"]>>(async () => { throw new Error("no notice"); });
  x.serve(undefined, notice);
  x.queue(1);
  await until(() => { x.event(); expect(notice.mock.calls.length).toBeGreaterThan(2); });
  expect(notice.mock.calls.at(-1)![0]).toMatchObject({ queued: 1, members: expect.arrayContaining([expect.objectContaining({ availability: expect.objectContaining({ held: 1 }) })]) });
  expect(x.log.filter(line => line.includes("notices are late (Error: no notice)"))).toHaveLength(1);
  expect(x.connect).toHaveBeenCalledOnce();
});

it("says once why the other work fails, and again only after a pass that worked", slow, async () => {
  const x = await fixture();
  let failure: Error | undefined = new Error("damaged list");
  const maintain = vi.fn(async () => { if (failure) throw failure; });
  const passes = async (count: number) => {
    const before = maintain.mock.calls.length;
    await until(() => { x.event(); expect(maintain.mock.calls.length).toBeGreaterThanOrEqual(before + count); });
  };
  const lines = () => x.log.filter(line => line.includes("session reloads"));
  x.serve(maintain);
  await passes(3);
  expect(lines()).toEqual([expect.stringContaining("the open session reloads cannot be checked (Error: damaged list)")]);
  failure = new EffectsBlocked("binding_unknown");
  await passes(2);
  expect(lines()).toHaveLength(2);
  failure = undefined;
  await passes(2);
  failure = new EffectsBlocked("binding_unknown");
  await passes(2);
  expect(lines()).toHaveLength(3);
  expect(x.managed.loopStatus).toMatchObject({ state: "running" });
});

it("waits while the kernel is away, says so once, and goes on after it returns", slow, async () => {
  const x = await fixture();
  x.serve();
  await x.reached("running");
  x.setOffline(true);
  x.queue(1);
  x.disconnect();
  await x.reached("waiting");
  expect(x.send).not.toHaveBeenCalled();
  const attempts = x.connect.mock.calls.length;
  await until(() => expect(x.connect.mock.calls.length).toBeGreaterThan(attempts + 1));
  expect(x.managed.loopStatus).toMatchObject({ state: "waiting", reason: "kernel_unavailable", since: expect.any(Number) });
  x.setOffline(false);
  await until(() => expect(x.states()).toEqual(["handed_off"]));
  expect(x.log.filter(line => line.includes("(kernel_unavailable)"))).toHaveLength(1);
  expect(x.send).toHaveBeenCalledTimes(1);
});

it.each(["operator", "driver"] as const)("names a rejected %s token instead of a missing kernel, and goes on with a new one", slow, async role => {
  const x = await fixture({ count: 1 });
  x.reject(role);
  x.serve();
  await x.reached("blocked", "credential_rejected");
  expect(x.log.at(-1)).toContain(`(credential_rejected): ${role} token`);
  expect(x.requests).toEqual([]);
  x.reject();
  await until(() => expect(x.states()).toEqual(["handed_off"]));
});

it("goes on after one unclear message, and sends it again only after the human's requeue", slow, async () => {
  const x = await fixture({ count: 2 });
  x.send.mockRejectedValueOnce(new Error("The daemon connection closed."));
  x.serve();
  await until(() => expect(x.states()).toEqual(["uncertain", "handed_off"]));
  expect(x.send).toHaveBeenCalledTimes(2);
  x.requeue(1);
  x.event();
  await until(() => expect(x.states()).toEqual(["handed_off", "handed_off"]));
  expect(x.send.mock.calls.map(([command]) => command.delivery_id)).toEqual([id("dlv", 1), id("dlv", 2), id("dlv", 1)]);
  expect(x.messages.get(id("dlv", 1))).toMatchObject({ epoch: 2 });
});

it("lets go of an arrival whose requeue ran out of time before a reconnect, and delivers the next message", slow, async () => {
  const x = await fixture({ count: 1 });
  x.send.mockRejectedValueOnce(new Error("The daemon connection closed."));
  x.find.mockRejectedValue(new Error("offline"));
  x.serve();
  await x.reached("blocked");
  await x.managed.stopServing(5_000);
  expect(await x.pending()).toMatchObject({ claimId: id("dlv", 1) });

  // The kernel still shows the message as uncertain, but takes no evidence for the old lease any more.
  Object.assign(x.messages.get(id("dlv", 1))!, { state: "uncertain", closed: true });
  x.messages.set(id("dlv", 2), { state: "queued", unknown: false, epoch: 0 });
  x.find.mockReset().mockResolvedValue("timeline");
  const before = x.requests.length;
  const next = await x.process();
  next.serve();
  await until(() => expect(x.states()).toEqual(["uncertain", "handed_off"]));
  await until(async () => expect(await x.pending()).toBeUndefined());
  const asked = x.requests.slice(before).map(frame => frame.method);
  // One connection and one offer of the evidence were enough.
  expect([asked.filter(method => method === "driver.attach").length, asked.filter(method => method === "driver.reconcile").length]).toEqual([1, 1]);
  expect(x.send.mock.calls.map(([command]) => command.delivery_id)).toEqual([id("dlv", 1), id("dlv", 2)]);
});

it("looks again before it repeats a requeued message: an earlier arrival counts, and a failed look sends nothing", slow, async () => {
  const x = await fixture({ count: 1 });
  x.send.mockRejectedValueOnce(new Error("The daemon connection closed."));
  x.serve();
  await until(() => expect(x.states()).toEqual(["uncertain"]));
  await x.reached("running");
  const looks = x.find.mock.calls.length;
  x.find.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("timeline");
  x.requeue(1);
  x.event();
  await until(() => expect(x.states()).toEqual(["handed_off"]));
  expect(x.find).toHaveBeenCalledTimes(looks + 2);
  expect(x.send).toHaveBeenCalledTimes(1);
  // The failed look gave the message back, so a later lease could try again.
  expect(x.requests.filter(frame => frame.method === "driver.report").map(frame => frame.params.outcome).slice(-2))
    .toEqual([{ kind: "refused", retryable: true, reason: "not_attempted" }, { kind: "handed_off" }]);
  // The marker goes only after the kernel has answered the report.
  await until(async () => expect(await x.pending()).toBeUndefined());
});

it("stops at a Workspace change with an unknown outcome and keeps the reason", slow, async () => {
  const x = await fixture({ count: 1, cleanup: true });
  Object.assign(x.intent(), { kind: "workspace", project_ref: "project" });
  x.execute.mockResolvedValue({ kind: "unknown" });
  x.serve();
  await x.reached("blocked");
  await until(() => expect(x.connect.mock.calls.length).toBeGreaterThan(1));
  // The new connection finds the marker of the first attempt and stops there.
  await until(() => expect(x.managed.loopStatus).toMatchObject({ state: "blocked", reason: "pending_effect" }));
  expect(x.execute).toHaveBeenCalledTimes(1);
  expect(x.send).not.toHaveBeenCalled();
});

it("reports a finished cleanup after a lost connection, without a second call", slow, async () => {
  const x = await fixture({ count: 1, cleanup: true });
  x.lose("driver.intent_report");
  x.serve();
  await until(() => expect(x.states()).toEqual(["handed_off"]));
  expect(x.intent().state).toBe("done");
  expect(x.execute).toHaveBeenCalledTimes(1);
  expect(x.ended).not.toHaveBeenCalled();
  await until(async () => expect(await x.pending()).toBeUndefined());
});

it.each(["retry", "abandon", "nothing"] as const)("never blocks on a saved cleanup that the kernel does not take; the human does: %s", slow, async action => {
  const x = await fixture({ count: 1, cleanup: true, lateEvidence: false });
  x.lose("driver.intent_report");
  x.serve();
  await until(() => expect(x.states()).toEqual(["handed_off"]));
  expect(x.intent().state).toBe("uncertain");
  if (action === "nothing") return;
  if (action === "abandon") x.intent().state = "failed";
  else {
    // Running a cleanup again is harmless, so the retry may do it.
    x.lookup.mockResolvedValue({ state: "repeatable" });
    x.intent().state = "pending";
  }
  x.event();
  if (action === "retry") await until(() => expect(x.intent()).toMatchObject({ state: "done", lease_epoch: 2 }));
  x.queue(2);
  x.event();
  await until(() => expect(x.states()).toEqual(["handed_off", "handed_off"]));
  expect(x.execute).toHaveBeenCalledTimes(action === "retry" ? 2 : 1);
});

it.each([["has ended", "session_archived", "done"], ["is still there", undefined, "uncertain"]] as const)(
  "lets go of a cleanup with an unknown outcome if its session %s", slow, async (_label, found, state) => {
    const x = await fixture({ count: 1, cleanup: true });
    x.execute.mockResolvedValue({ kind: "unknown" });
    x.ended.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(found);
    x.serve();
    // While the session cannot be read, nothing else starts.
    await until(() => expect(x.ended).toHaveBeenCalledTimes(1));
    expect(x.send).not.toHaveBeenCalled();
    await until(() => expect(x.states()).toEqual(["handed_off"]));
    expect(x.intent().state).toBe(state);
    expect(x.execute).toHaveBeenCalledTimes(1);
  });

it("waits longer after every refusal, without holding up the other kind of work", slow, async () => {
  const x = await fixture({ count: 1, cleanup: true });
  const at: number[] = [];
  x.send.mockImplementation(async () => {
    at.push(Date.now());
    return { kind: "refused", reason: "recipient_queue_full", retryable: true, evidence: "nothing_sent" };
  });
  x.serve();
  await until(() => expect(at.length).toBe(3));
  expect(x.managed.loopStatus).toMatchObject({ state: "waiting", reason: "recipient_queue_full" });
  expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(950);
  expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(1_950);
  expect([...x.intents.values()].map(row => row.state)).toEqual(["done"]);
  x.send.mockImplementation(handedOff);
  await until(() => expect(x.states()).toEqual(["handed_off"]));
  await x.reached("running");
});

it("keeps the messages for a session that reloads, and delivers all others meanwhile", slow, async () => {
  const x = await fixture({ count: 3 });
  for (const index of [1, 2]) x.recipients.set(id("dlv", index), "agent-other");
  x.reloading.add("agent-other");
  x.serve();
  await until(() => expect(x.states()).toEqual(["queued", "queued", "handed_off"]));
  await until(() => expect(x.managed.loopStatus).toMatchObject({ state: "waiting", reason: "session_reloading" }));
  // After several passes without anything to send, a new message still has not to wait long.
  const passes = () => x.requests.filter(({ method, params }) => method === "driver.report" &&
    (params as KernelV03Params<"driver.report">).outcome.kind === "refused").length;
  await until(() => expect(passes()).toBeGreaterThanOrEqual(8));
  const at = Date.now();
  x.queue(4);
  await until(() => expect(x.states()).toEqual(["queued", "queued", "handed_off", "handed_off"]));
  expect(Date.now() - at).toBeLessThan(6_000);
  x.reloading.clear();
  await until(() => expect(x.states()).toEqual(["handed_off", "handed_off", "handed_off", "handed_off"]));
  expect(x.send.mock.calls.map(([command]) => command.delivery_id)).toEqual([3, 4, 1, 2].map(index => id("dlv", index)));
  await x.reached("running");
});

it("leaves a running native call at the limit, and the next worker settles it without a second send", slow, async () => {
  const x = await fixture({ count: 1 });
  const entered = deferred(), leave = deferred();
  x.send.mockImplementationOnce(async () => { entered.resolve(); await leave.promise; return handedOff(); });
  x.serve();
  await entered.promise;
  // The native call cannot end before `leave`, so only the limit can end this wait.
  await expect(x.managed.stopServing(200)).resolves.toBe(false);
  expect(await x.pending()).toMatchObject({ claimId: id("dlv", 1), workerGeneration: x.worker.number });
  const next = await x.process();
  next.serve();
  await until(() => expect(x.states()).toEqual(["uncertain"]));
  await next.reached("running");
  expect(await x.pending()).toBeUndefined();
  leave.resolve();
  await until(() => expect(x.managed.loopStatus).toMatchObject({ state: "stopped" }));
  expect(x.send).toHaveBeenCalledTimes(1);
});

it("gives the Swarm up for good once a newer worker has it", slow, async () => {
  const x = await fixture();
  x.serve();
  await x.reached("running");
  const next = await x.process();
  next.serve();
  await next.reached("running");
  await x.reached("blocked", "stale_worker");
  const attempts = x.connect.mock.calls.length;
  x.queue(1);
  x.event();
  await until(() => expect(x.states()).toEqual(["handed_off"]));
  await new Promise(resolve => setTimeout(resolve, 2_500));
  expect(x.connect).toHaveBeenCalledTimes(attempts);
  expect(x.record.worker_generation).toBe(next.worker.number);
});

it("keeps a hand-back, a drain and a Reset out until the loop has ended and no Driver is attached", slow, async () => {
  const x = await fixture();
  const operator = await x.peer.client({ versions: ["0.3"], role: "operator" }).openV03();
  x.serve();
  await x.reached("running");
  await expect(x.managed.drain(operator, x.peer.client({ versions: ["0.3"] }), x.worker, 1, x.host)).rejects.toMatchObject({ reason: "driver_loop_running" });
  await expect(x.managed.reset(operator, operator, x.worker, "lead", {} as never)).rejects.toMatchObject({ reason: "driver_loop_running" });
  await x.managed.quiesce(operator, 5_000);
  expect(x.managed.serving).toBe(false);
  expect((await operator.request("swarm.status", { swarm_id: swarmId })).attached).toBe(false);
});

it("counts as ended once the kernel has given the Swarm back, and no other refusal proves that", slow, async () => {
  const x = await fixture();
  const answers = (reason: "not_kernel_primary" | "transition_in_progress") =>
    ({ request: async () => { throw new KernelClientError("conflict", "fixture", { reason }); } }) as never;
  x.serve();
  await x.reached("running");
  await expect(x.managed.quiesce(answers("transition_in_progress"), 5_000)).rejects.toMatchObject({ reason: "transition_in_progress" });
  await x.managed.quiesce(answers("not_kernel_primary"), 5_000);
  expect(x.managed.serving).toBe(false);
});

it("opens no connection for a Swarm whose fence is not stable", slow, async () => {
  const x = await fixture({ count: 1 });
  const operatorId = "op_" + suffix;
  await x.fence.advance(1, { phase: "requested", operatorId, plan: { operationId: "hand-back", target: "shadow",
    expected: { control: 1, mode: 1, driver: 4, worker: 0, placement: 1, policy: 3, lineage: 2 }, approvalExpiresAt: Date.now() + 60_000,
    paramsDigest: digest, policyDigest: digest, lineageDigest: digest, differencesDigest: digest } });
  x.serve();
  await x.reached("blocked", "fence_changed");
  expect(x.connect).not.toHaveBeenCalled();
  expect(x.requests).toEqual([]);
});

const outgoing = (key: string, to = "lead"): KernelV03Params<"message.send"> => ({ swarm_id: swarmId, from: session, to, thread_id: "thread",
  summary: "From a member", body: "Hello.", idempotency_key: key });

it.each(["lose", "loseAnswer"] as const)("sends a member's message once when the connection breaks (%s)", slow, async how => {
  const x = await fixture();
  x.serve();
  await x.reached("running");
  x[how]("message.send");
  await expect(x.managed.send(outgoing("one"), 15_000)).resolves.toMatchObject({ message_id: { origin_seq: 1 } });
  const asked = x.requests.filter(frame => frame.method === "message.send");
  expect(asked.map(frame => frame.params.idempotency_key)).toEqual(["one", "one"]);
  await until(() => expect(x.states()).toEqual(["handed_off"]));
  expect(x.send).toHaveBeenCalledTimes(1);
});

it("says whether the kernel can have a message that was not confirmed", slow, async () => {
  const x = await fixture();
  await expect(x.managed.send(outgoing("early"), 300)).rejects.toMatchObject({ reason: "kernel_unavailable" });
  x.serve();
  await x.reached("running");
  x.refuseSends("forbidden");
  await expect(x.managed.send(outgoing("refused", "stranger"), 5_000)).rejects.toMatchObject({ code: "forbidden" });
  expect(x.requests.filter(frame => frame.method === "message.send")).toHaveLength(1);

  x.loseAnswer("message.send");
  x.setOffline(true);
  await expect(x.managed.send(outgoing("unclear"), 1_500)).rejects.toMatchObject({ reason: "outcome_unknown" });
  await expect(x.managed.send(outgoing("later"), 300)).rejects.toMatchObject({ reason: "kernel_unavailable" });
  expect(x.messages.size).toBe(1);
});

it.each([["forbidden", "not_live"], ["forbidden"], ["not_found"], ["conflict", "transition_in_progress"]] as [string, string?][])(
  "does not call a message unsent when %s %s follows a lost answer", slow, async (...refusal) => {
    const x = await fixture();
    x.serve();
    await x.reached("running");
    x.refuseSends(...refusal);
    // Without a lost answer before it, the same refusal is certain.
    await expect(x.managed.send(outgoing("refused", "stranger"), 5_000)).rejects.toMatchObject({ code: refusal[0] });
    x.loseAnswer("message.send");
    await expect(x.managed.send(outgoing("one"), 15_000)).rejects.toMatchObject({ reason: "outcome_unknown" });
    expect(x.messages.size).toBe(1);
    // The refusal ended it, not the time limit.
    expect(x.requests.filter(frame => frame.params.idempotency_key === "one")).toHaveLength(2);
  });

const ending = (operation_id: string): KernelV03Params<"member.terminate"> & { scope: "one" } => ({ swarm_id: swarmId, scope: "one",
  actor: session, target_member_id: "helper", operation_id });

it.each(["lose", "loseAnswer"] as const)("ends a member once for another member when the connection breaks (%s)", slow, async how => {
  const x = await fixture();
  x.serve();
  await x.reached("running");
  x[how]("member.terminate");
  await expect(x.managed.terminate(ending("stop-one"), 15_000)).resolves.toMatchObject({ terminated: [{ member_id: "helper" }] });
  expect(x.requests.filter(frame => frame.method === "member.terminate").map(frame => frame.params.operation_id)).toEqual(["stop-one", "stop-one"]);
});

it("finds the first result of an ended member when the repeat is refused", slow, async () => {
  const x = await fixture();
  x.serve();
  await x.reached("running");
  x.refuseStops("not_found", "later");
  x.loseAnswer("member.terminate");
  await expect(x.managed.terminate(ending("stop-one"), 15_000)).resolves.toMatchObject({ terminated: [{ member_id: "helper" }] });
});

it("says whether a member can have ended when nothing confirmed it", slow, async () => {
  const x = await fixture();
  await expect(x.managed.terminate(ending("early"), 300)).rejects.toMatchObject({ reason: "kernel_unavailable" });
  x.serve();
  await x.reached("running");
  x.refuseStops("forbidden", "now");
  await expect(x.managed.terminate(ending("refused"), 5_000)).rejects.toMatchObject({ code: "forbidden" });
  // The request was lost before the kernel took it, so a later refusal and an absent operation prove nothing.
  x.lose("member.terminate");
  await expect(x.managed.terminate(ending("unclear"), 15_000)).rejects.toMatchObject({ reason: "outcome_unknown" });
});
