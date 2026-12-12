import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { KernelV03Params, KernelV03Result } from "../../server/kernel-client";
import { ContentBundles } from "../../server/primary/content-bundles";
import { drainManifest, type DrainHost } from "../../server/primary/drain";
import { DrainPermit } from "../../server/primary/drain-permit";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { ManagedPrimary } from "../../server/primary/managed";
import type { NativeMessageOutcome } from "../../server/primary/message-executor";
import { settlementManifestDigest } from "../../server/primary/settlement";
import { deferred, flush } from "../fixtures/async";
import { fakeKernel, nodeId, signedHello, suffix, swarmId, type RequestFrame } from "../kernel-client/fake-kernel";
import { enrolmentFixture } from "./enrolment-fixture";

type Lease = KernelV03Result<"driver.lease">["leases"][number];
type Intent = KernelV03Result<"driver.intents">["intents"][number];
type Message = { state: Lease["message"]["delivery"]["state"]; unknown: boolean; epoch: number; leasable: boolean };

const installation = "88be64d9-e186-452b-a00f-983638e3c88e";
const transitionId = "trn_" + suffix;
const operationId = "reviewed-hand-back";
const digest = "sha256:" + "a".repeat(64);
const id = (prefix: string, index: number) => `${prefix}_${suffix.slice(0, -1)}${index}`;
const session = { session_id: "sess_" + suffix, epoch: 1 };
const clean = { open: [], uncertain: [], failed: [], dropped: [], unlisted: [] };
const foreignSwarm = id("swarm", 2);
const slow = { timeout: 20_000 };
const handedOff = async (): Promise<NativeMessageOutcome> => ({ kind: "handed_off", evidence: "paseo-accepted" });

/** A kernel that is draining `count` queued messages, with real lease and attachment rules. */
async function fixture(options: { count?: number; workspaceIntent?: "new" | "unknown"; cleanupIntent?: boolean; createIntent?: boolean;
  unknownMessage?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "primary-drain-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const deadline = Date.now() + 60_000;
  const messages = new Map<string, Message>(Array.from({ length: options.count ?? 2 }, (_, index) =>
    [id("dlv", index + 1), { state: "queued", unknown: !index && !!options.unknownMessage, epoch: 0, leasable: true }]));
  const outside = id("dlv", 9);
  const intents = new Map<string, Intent>(options.workspaceIntent ? [[id("int", 1), {
    intent_id: id("int", 1), swarm_id: swarmId, kind: "workspace", origin: "restore", project_ref: "project", replay_key: "workspace-key",
    state: "pending", lease_epoch: 0, outcome_unknown: options.workspaceIntent === "unknown", issued_at_ms: 1, expires_at_ms: deadline + 60_000,
  } as Intent]] : []);
  if (options.workspaceIntent === "new") {
    intents.set(id("int", 2), {
      intent_id: id("int", 2), swarm_id: swarmId, kind: "publish", origin: "restore", publication_digest: digest, replay_key: "dependent-key",
      depends_on: [id("int", 1)], state: "pending", lease_epoch: 0, outcome_unknown: false, issued_at_ms: 1, expires_at_ms: deadline + 60_000,
    } as Intent);
  }
  if (options.cleanupIntent) {
    intents.set(id("int", 1), {
      intent_id: id("int", 1), swarm_id: swarmId, kind: "cleanup", origin: "restore", replay_key: "cleanup-key",
      state: "pending", lease_epoch: 0, outcome_unknown: false, issued_at_ms: 1, expires_at_ms: deadline + 60_000,
    } as Intent);
  }
  if (options.createIntent) {
    const bundles = new ContentBundles(root);
    intents.set(id("int", 1), {
      intent_id: id("int", 1), swarm_id: swarmId, kind: "create", origin: "spawn", member_id: "worker", generation: 1, replay_key: "create-key",
      launch_digest: await bundles.put("launch", "{}"), prompt_digest: await bundles.put("prompt", "Approved prompt"),
      state: "pending", lease_epoch: 0, outcome_unknown: false, issued_at_ms: 1, expires_at_ms: deadline + 60_000,
    } as Intent);
  }
  const unknownAtBegin = new Set([...(options.workspaceIntent === "unknown" ? [id("int", 1)] : []), ...(options.unknownMessage ? [id("dlv", 1)] : [])]);
  const manifest = () => [
    ...[...messages].filter(([ref]) => ref !== outside).map(([item_ref, row]) => ({ item_ref, kind: "message" as const,
      state_at_begin: "queued", outcome_unknown_at_begin: unknownAtBegin.has(item_ref), state: row.state, outcome_unknown: row.unknown })),
    ...[...intents].map(([item_ref, row]) => ({ item_ref, kind: "intent" as const,
      state_at_begin: "pending", outcome_unknown_at_begin: unknownAtBegin.has(item_ref), state: row.state,
      outcome_unknown: row.outcome_unknown, ...(row.reason && { reason: row.reason }) })),
  ];
  const begin = { transition_id: transitionId, phase: "draining_out", drain_deadline_ms: deadline, driver_epoch: 4,
    manifest_digest: settlementManifestDigest(manifest()), manifest_count: manifest().length };
  const record = { authority: "kernel", native_mode: "off", mode_revision: 1, driver_epoch: 4, worker_generation: 0, placement_revision: 1,
    placement: { project_ref: "project", workspace_ref: "workspace" }, transition: { transition_id: transitionId, operation_id: operationId,
      from: "kernel", to: "native", phase: "draining_out", started_at_ms: 1, drain_deadline_ms: deadline } };
  const requests: RequestFrame[] = [];
  let attached: { socket: unknown } | undefined;
  let stayAttached = false;
  let foreign = false;
  let lose: { method: string; committed: boolean } | undefined;
  const asOf = () => ({ mode_revision: 1, policy_revision: 3, lineage_revision: 2, placement_revision: 1,
    driver_epoch: record.driver_epoch, read_at_ms: 1 });
  const view = (ref: string) => {
    const row = messages.get(ref)!;
    return { message_id: { swarm_id: ref === outside && foreign ? foreignSwarm : swarmId, origin_node: nodeId, origin_seq: Number(ref.at(-1)) },
      from_member_id: "worker", to_member_id: "lead", thread_id: "thread", summary: "Waiting message", body: `Body of ${ref}`, admitted_at_ms: 1,
      delivery: { delivery_id: ref, state: row.state, outcome_unknown: row.unknown, expires_at_ms: deadline + 60_000 } };
  };
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(frame, connection) {
      connection.reply({ id: frame.id, result: signedHello(frame.params as Parameters<typeof signedHello>[0], {
        version: "0.3", capabilities: [...frame.params.capabilities as string[]].sort() }) });
    },
    request(frame, connection) {
      requests.push(frame);
      const lost = lose?.method === frame.method ? lose : undefined;
      if (lost) lose = undefined;
      if (lost && !lost.committed) return connection.socket.destroy();
      const reply = (result: object) => lost ? connection.socket.destroy() : connection.reply({ id: frame.id, result });
      const refuse = (code: string, reason?: string) =>
        connection.reply({ id: frame.id, error: { code, message: "Fixture refusal", ...(reason && { data: { reason } }) } });
      if (/^driver\.(?!attach)|^message/.test(frame.method) && attached?.socket !== connection.socket) return refuse("conflict", "not_attached");
      switch (frame.method) {
        case "swarm.mode.get": return reply({ record, policy_revision: 3, lineage_revision: 2 });
        case "operation.lookup": return reply(frame.params.method === "session.bind" ? { status: "absent" }
          : { status: "committed", params_digest: digest, result: begin });
        case "swarm.mode.manifest": return reply({ transition_id: transitionId, to: "native", phase: "draining_out",
          manifest_digest: begin.manifest_digest, manifest_count: begin.manifest_count, items: manifest(), as_of: asOf() });
        case "swarm.status": return reply({ record, policy_revision: 3, lineage_revision: 2, providers: [], members: [],
          intents: { pending: 0, dispatching: 0, uncertain: 0 }, attached: attached !== undefined, as_of: asOf() });
        case "driver.attach": {
          const generation = Number(frame.params.worker_generation);
          if (generation < record.worker_generation) return refuse("conflict", "stale_worker");
          record.worker_generation = generation;
          record.driver_epoch++;
          const owner = attached = { socket: connection.socket };
          connection.socket.once("close", () => {
            for (const row of messages.values()) if (row.state === "dispatching") Object.assign(row, { state: "uncertain", unknown: true });
            if (attached === owner && !stayAttached) attached = undefined;
          });
          return reply({ driver_epoch: record.driver_epoch, mode_revision: 1 });
        }
        case "driver.occupancy": return reply({});
        case "driver.lease": {
          const next = [...messages].find(([, row]) => row.state === "queued" && row.leasable);
          if (!next) return reply({ leases: [] });
          const [ref, row] = next;
          row.state = "dispatching";
          row.epoch++;
          return reply({ leases: [{ delivery_id: ref, lease_epoch: row.epoch, lease_ttl_ms: 120_000, message: view(ref),
            recipient: { member_id: "lead", session, binding: { kind: "paseo", agent_id: "agent-lead" } } }] });
        }
        case "message.get": {
          const { origin_seq } = (frame.params as KernelV03Params<"message.get">).message_id;
          return reply({ message: view(id("dlv", origin_seq)), as_of: asOf() });
        }
        case "driver.report": {
          const { delivery_id, lease_epoch, outcome } = frame.params as KernelV03Params<"driver.report">;
          const row = messages.get(delivery_id)!;
          if (row.state !== "dispatching" || row.epoch !== lease_epoch) return refuse("stale_lease");
          row.state = outcome.kind === "handed_off" ? "handed_off" : outcome.kind === "uncertain" ? "uncertain" : outcome.retryable ? "queued" : "failed";
          if (row.state === "uncertain") row.unknown = true;
          return reply({ state: row.state });
        }
        case "driver.reconcile": {
          const resolved = (frame.params as KernelV03Params<"driver.reconcile">).deliveries.flatMap(entry => {
            const row = messages.get(entry.delivery_id)!;
            if (row.state !== "uncertain" || row.epoch !== entry.lease_epoch) return [];
            row.state = entry.evidence === "handed_off" ? "handed_off" : "failed";
            return [{ delivery_id: entry.delivery_id, state: row.state }];
          });
          return reply({ resolved, stale_sessions: [] });
        }
        case "driver.intents": {
          const next = [...intents.values()].find(row => row.state === "pending" &&
            (row.depends_on ?? []).every(ref => intents.get(ref)!.state === "done"));
          if (!next) return reply({ intents: [] });
          next.state = "dispatching";
          next.lease_epoch++;
          return reply({ intents: [next] });
        }
        case "intent.list": return reply({ intents: [...intents.values()], as_of: asOf() });
        case "member.terminate": {
          // Stop All: every member in this fixture counts as generated.
          for (const row of messages.values()) {
            if (row.state === "queued") row.state = "expired";
            else if (row.state === "dispatching") Object.assign(row, { state: "uncertain", unknown: true });
          }
          for (const row of intents.values()) {
            if (!row.member_id || !["pending", "dispatching", "uncertain"].includes(row.state)) continue;
            // Work that may have run ends as failed, also when it was uncertain. The kernel then issues a cleanup outside the manifest.
            const untouched = row.state === "pending" && !row.outcome_unknown;
            Object.assign(row, { state: untouched ? "cancelled" : "failed", reason: "superseded" });
          }
          return reply({ terminated: [{ member_id: "worker", generation: 1, reason: "stop_all" }], intents: [], lineage_revision: 3, policy_revision: 4 });
        }
        case "session.bind": {
          const row = intents.get(String(frame.params.intent_id))!;
          if (row.state !== "dispatching") return refuse("conflict", "intent_stale");
          row.state = "done";
          return reply({ session });
        }
        case "driver.intent_report": {
          const { intent_id, outcome } = frame.params as KernelV03Params<"driver.intent_report">;
          const row = intents.get(intent_id)!;
          if (row.state !== "dispatching") return refuse("conflict");
          row.state = outcome.kind === "done" ? "done" : outcome.kind === "refused" ? outcome.retryable ? "pending" : "failed" : "uncertain";
          if (row.state === "uncertain") row.outcome_unknown = true;
          if (row.state === "failed") {
            for (const dependent of intents.values()) {
              if (dependent.depends_on?.includes(intent_id)) Object.assign(dependent, { state: "failed", reason: "dependency_failed" });
            }
          }
          return reply({ state: row.state });
        }
        default: throw new Error(`Unexpected request ${frame.method}`);
      }
    },
  });

  const scope = { installation, swarmId, nodeId, projectRef: "project", kernelHome: peer.home };
  const enrolment = enrolmentFixture(scope);
  await initializeWorkerGenerations(root, installation);
  const operator = await peer.client({ versions: ["0.3"], role: "operator" }).openV03();
  const driver = (capabilities = ["lifecycle"]) => peer.client({ versions: ["0.3"], capabilities });
  // Every call is a new plugin process: a higher worker generation and no shared memory.
  const process = async () => {
    const worker = (await WorkerGeneration.start(root, enrolment.control()))!;
    const fence = new FenceStore(root, scope, enrolment.control);
    const gate = new EffectGate(Date.now, worker);
    const managed = new ManagedPrimary(fence, gate, enrolment.ports);
    const drain = (host: DrainHost) => managed.drain(operator, driver(), worker, 3, host);
    return { worker, fence, gate, managed, drain };
  };
  const first = await process();
  const expected = { control: 1, mode: 1, driver: 4, worker: 0, placement: 1, policy: 3, lineage: 2 };
  await first.fence.initialize("kernel_primary", expected);
  await first.fence.advance(1, { phase: "requested", operatorId: operator.session.principal.id, plan: { operationId, target: "shadow", expected,
    approvalExpiresAt: deadline, paramsDigest: digest, policyDigest: digest, lineageDigest: digest, differencesDigest: digest } });
  await first.fence.advance(2, { phase: "blocking", barrier: { closedAt: 1, deadline } });
  const send = vi.fn<DrainHost["messages"]["send"]>(handedOff);
  const verify = vi.fn<DrainHost["messages"]["verify"]>(async () => true);
  const execute = vi.fn<DrainHost["intents"]["execute"]>(async () => ({ kind: "unknown" }));
  const lookup = vi.fn<DrainHost["intents"]["lookup"]>(async () => ({ state: "not_attempted" }));
  const host: DrainHost = {
    messages: { verify, send },
    intents: { verify: async () => true, execute, lookup },
    target: intent => ({ policyRevision: 3, placementRevision: 1, projectRef: "project", workspaceRef: "workspace",
      ...(intent.member_id && { member: { id: intent.member_id, generation: intent.generation } }) }),
    occupancy: async () => [{ session, state: "idle" }],
  };
  return { ...first, process, operator, driver, host, verify, send, execute, lookup, messages, intents, requests, record, outside, deadline,
    states: () => [...messages.values()].map(row => row.state),
    reports: () => requests.filter(frame => frame.method === "driver.report").map(frame => frame.params.outcome),
    lose(method: string, committed: boolean) { lose = { method, committed }; },
    /** Another Swarm's message, leased through the same Driver credential. */
    addForeign(unknown: boolean) {
      foreign = true;
      messages.set(outside, { state: "queued", unknown, epoch: 0, leasable: true });
    },
    keepAttached() { stayAttached = true; },
  };
}

it("delivers every queued message once, detaches the Driver, and only then lets the hand-back continue", slow, async () => {
  const x = await fixture();
  const entered = deferred(), leave = deferred();
  x.send.mockImplementationOnce(async () => { entered.resolve(); await leave.promise; return handedOff(); });
  const draining = x.drain(x.host);
  await entered.promise;
  // The send holds the Swarm gate, so the hand-back waits for it and then finds the drain still open.
  const early = expect(x.managed.transition.prepareHandback(x.operator, 3, digest)).rejects.toMatchObject({ reason: "fence_changed" });
  await expect(x.drain(x.host)).rejects.toMatchObject({ reason: "drain_in_progress" });
  await flush();
  expect(x.states()).toEqual(["dispatching", "queued"]);
  leave.resolve();
  await early;
  await expect(draining).resolves.toEqual({ ...clean, state: "drained" });
  expect(x.send.mock.calls.map(([command]) => [command.delivery_id, command.recipient.binding.agent_id])).toEqual(
    [[id("dlv", 1), "agent-lead"], [id("dlv", 2), "agent-lead"]]);
  expect(x.states()).toEqual(["handed_off", "handed_off"]);
  expect(await x.gate.pending(x.fence)).toBeUndefined();
  await expect(x.managed.transition.prepareHandback(x.operator, 3, digest)).resolves.toMatchObject({ phase: "settling" });
  // The saved transition has moved on, so the same permit can no longer be opened.
  await expect(x.drain(x.host)).rejects.toMatchObject({ reason: "fence_changed" });
});

it("stops at an unknown send, never repeats it, and keeps the hand-back closed until it is resolved", slow, async () => {
  const x = await fixture();
  x.send.mockRejectedValueOnce(new Error("The daemon connection closed."));
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "blocked", reason: "outcome_unknown",
    open: [{ item_ref: id("dlv", 2) }], uncertain: [{ item_ref: id("dlv", 1) }] });
  expect(x.reports()).toEqual([{ kind: "uncertain", reason: "native_outcome_unknown" }]);
  const next = await x.process();
  await expect(next.drain(x.host)).resolves.toMatchObject({ state: "blocked", reason: "pending_effect" });
  expect(x.send).toHaveBeenCalledTimes(1);
  await expect(next.managed.transition.prepareHandback(x.operator, 3, digest)).rejects.toMatchObject({ reason: "pending_effect" });
});

it("never sends a message whose earlier attempt is unknown", slow, async () => {
  const x = await fixture({ unknownMessage: true });
  const unresolved = { state: "drained", uncertain: [{ item_ref: id("dlv", 1), reason: "earlier_outcome_unknown" }] };
  await expect(x.drain(x.host)).resolves.toMatchObject(unresolved);
  expect(x.send.mock.calls.map(([command]) => command.delivery_id)).toEqual([id("dlv", 2)]);
  // A later process never saw the lease, but still gives the reason.
  await expect((await x.process()).drain(x.host)).resolves.toMatchObject(unresolved);
  expect(x.send).toHaveBeenCalledTimes(1);
  expect(x.reports()[0]).toEqual({ kind: "uncertain", reason: "earlier_outcome_unknown" });
});

it.each([["before", false], ["after", true]] as const)(
  "finishes a send whose report was lost %s the kernel saved it, with a newer worker and no second send", slow, async (_moment, committed) => {
    const x = await fixture({ count: 1 });
    x.lose("driver.report", committed);
    await expect(x.drain(x.host)).resolves.toMatchObject({ state: "blocked" });
    expect(await x.gate.pending(x.fence)).toMatchObject({ claimId: id("dlv", 1) });
    const next = await x.process();
    expect(next.worker.number).toBeGreaterThan(x.worker.number);
    await expect(next.drain(x.host)).resolves.toEqual({ ...clean, state: "drained" });
    expect(x.record.worker_generation).toBe(next.worker.number);
    expect(x.states()).toEqual(["handed_off"]);
    expect(x.send).toHaveBeenCalledTimes(1);
    expect(await next.gate.pending(next.fence)).toBeUndefined();
  });

it("gives back a delivery outside the manifest without sending it", slow, async () => {
  const x = await fixture({ count: 1 });
  x.messages.get(id("dlv", 1))!.leasable = false;
  x.messages.set(x.outside, { state: "queued", unknown: false, epoch: 0, leasable: true });
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "stalled", reason: "manifest_mismatch", open: [{ item_ref: id("dlv", 1) }] });
  expect(x.send).not.toHaveBeenCalled();
  expect(x.messages.get(x.outside)).toMatchObject({ state: "queued", unknown: false, epoch: 3 });
});

it.each([
  ["another transition", x => { x.record.transition.transition_id = id("trn", 1); }],
  ["another operation", x => { x.record.transition.operation_id = "another"; }],
  ["another placement", x => { x.record.placement_revision++; }],
  ["a settled delivery", x => { x.messages.get(id("dlv", 1))!.state = "expired"; }],
] satisfies [string, (x: Awaited<ReturnType<typeof fixture>>) => void][])(
  "sends nothing when the kernel shows %s after the lease", slow, async (_label, change) => {
  const x = await fixture({ count: 1 });
  // The change lands between the lease and the send, after the manifest was verified.
  x.verify.mockImplementation(async () => { change(x); return true; });
  await x.drain(x.host).catch(() => {});
  expect(x.verify).toHaveBeenCalled();
  expect(x.send).not.toHaveBeenCalled();
  expect(x.reports()[0]).toEqual({ kind: "refused", retryable: true, reason: "not_attempted" });
  expect(await x.gate.pending(x.fence)).toBeUndefined();
});

it("stops when a newer worker takes over, without sending", slow, async () => {
  const x = await fixture({ count: 1 });
  x.verify.mockImplementationOnce(async () => {
    x.record.driver_epoch++;
    x.record.worker_generation++;
    return true;
  });
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "blocked", reason: "epoch_advanced" });
  expect(x.send).not.toHaveBeenCalled();
});

it("records a definite refusal as failed and goes on", slow, async () => {
  const x = await fixture();
  x.verify.mockResolvedValueOnce(false);
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "drained", open: [], uncertain: [],
    failed: [{ item_ref: id("dlv", 1), reason: "native_precondition_changed" }] });
  expect(x.states()).toEqual(["failed", "handed_off"]);
  expect(x.reports()[0]).toEqual({ kind: "refused", retryable: false, reason: "native_precondition_changed" });
});

it("declines a Workspace intent, because its completion would block every commit", slow, async () => {
  const x = await fixture({ count: 1, workspaceIntent: "new" });
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "drained", open: [], uncertain: [], failed: [
    { item_ref: id("int", 1), reason: "switch_in_progress" }, { item_ref: id("int", 2), reason: "dependency_failed" }] });
  expect(x.execute).not.toHaveBeenCalled();
  expect(x.intents.get(id("int", 1))).toMatchObject({ state: "failed" });
  expect(x.requests.find(frame => frame.method === "driver.intent_report")?.params).toMatchObject({
    outcome: { kind: "refused", retryable: false, reason: "switch_in_progress" } });
  expect(x.states()).toEqual(["handed_off"]);
});

it("leaves a Workspace intent uncertain when its earlier attempt may have run", slow, async () => {
  const x = await fixture({ count: 1, workspaceIntent: "unknown" });
  x.lookup.mockResolvedValue({ state: "unknown" });
  await expect(x.drain(x.host)).resolves.toMatchObject({ uncertain: [{ item_ref: id("int", 1), reason: "earlier_outcome_unknown" }], failed: [] });
  expect(x.execute).not.toHaveBeenCalled();
  expect(x.requests.filter(frame => frame.method === "driver.intent_report").map(frame => frame.params.outcome)).toEqual([{ kind: "uncertain" }]);
  // Nothing was started here, so no local effect blocks the messages or the hand-back.
  expect(x.states()).toEqual(["handed_off"]);
  expect(await x.gate.pending(x.fence)).toBeUndefined();
});

it("fails a Workspace intent whose earlier attempt is proved never to have started", slow, async () => {
  const x = await fixture({ count: 1, workspaceIntent: "unknown" });
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "drained", uncertain: [], failed: [
    { item_ref: id("int", 1), reason: "switch_in_progress" }] });
  expect(x.execute).not.toHaveBeenCalled();
});

it("asks for an abort and a new begin when a Workspace intent completes during the drain anyway", slow, async () => {
  const x = await fixture({ count: 1, workspaceIntent: "new" });
  let reported = false;
  const occupancy = async () => {
    if (!reported) {
      // A late report lands after the manifest was verified and before this drain leases anything.
      reported = true;
      x.intents.get(id("int", 1))!.state = "done";
      x.record.placement_revision++;
    }
    return x.host.occupancy();
  };
  await expect(x.drain({ ...x.host, occupancy })).resolves.toMatchObject({ state: "blocked", reason: "handback_restart_required" });
  const refused = { reason: "handback_restart_required" };
  await expect(x.drain(x.host)).rejects.toMatchObject(refused);
  await expect(x.managed.transition.prepareHandback(x.operator, 3, digest)).rejects.toMatchObject(refused);
  expect(x.send).not.toHaveBeenCalled();
});

it.each(["idempotent_deliver", "idempotent_lifecycle"])("refuses a Driver that declares %s, before it attaches", slow, async capability => {
  const x = await fixture({ count: 1 });
  await expect(x.managed.drain(x.operator, x.driver(["lifecycle", capability]), x.worker, 3, x.host))
    .rejects.toMatchObject({ reason: "invalid_driver_connection" });
  expect(x.requests.filter(frame => frame.method.startsWith("driver."))).toEqual([]);
});

it.each([false, true])("returns another Swarm's message unchanged and names it, with its earlier outcome unknown: %s", slow, async unknown => {
  const x = await fixture({ count: 1 });
  x.messages.get(id("dlv", 1))!.leasable = false;
  x.addForeign(unknown);
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "stalled", reason: "foreign_delivery",
    unlisted: [{ item_ref: x.outside, reason: "foreign_delivery" }], open: [{ item_ref: id("dlv", 1) }] });
  expect(x.send).not.toHaveBeenCalled();
  expect(x.reports()).toEqual(Array(3).fill({ kind: "refused", retryable: true, reason: "not_attempted" }));
  expect(x.messages.get(x.outside)).toMatchObject({ state: "queued", unknown });
});

it("permits only an exact manifest item of this transition, up to its deadline", slow, async () => {
  const x = await fixture({ count: 1 });
  const permit = await DrainPermit.open(x.fence, x.operator, 3);
  const record = await x.fence.read();
  if (record.phase !== "blocking") throw new Error("The fixture did not block.");
  const claim = { kind: "delivery" as const, claimId: id("dlv", 1), expiresAt: x.deadline, placementRevision: 1 };
  expect(permit.allows(record, claim)).toBe(true);
  // Another process may have cancelled this hand-back and begun the next one.
  expect(permit.allows({ ...record, revision: 4 }, claim)).toBe(false);
  expect(permit.allows({ ...record, plan: { ...record.plan, operationId: "next-hand-back" } }, claim)).toBe(false);
  expect(permit.allows({ ...record, plan: { ...record.plan, target: "kernel_primary" } }, claim)).toBe(false);
  expect(permit.allows({ ...record, mode: "shadow" }, claim)).toBe(false);
  for (const change of [{ kind: "intent" as const }, { claimId: x.outside }, { expiresAt: x.deadline + 1 }, { placementRevision: 2 }]) {
    expect(permit.allows(record, { ...claim, ...change })).toBe(false);
  }
  const { revision } = await x.managed.transition.prepareHandback(x.operator, 3, digest);
  expect(revision).toBe(4);
  expect(permit.allows(await x.fence.read(), claim)).toBe(false);
});

it.each(["declined intent", "completed intent", "message"] as const)("never reports a finished %s as not attempted when the gate fails after removing its marker", slow, async kind => {
  const x = await fixture({ count: 1, ...(kind === "declined intent" && { workspaceIntent: "new" as const }),
    cleanupIntent: kind === "completed intent" });
  x.execute.mockResolvedValue({ kind: "done", evidence: "cleanup-finished" });
  const run = x.gate.run.bind(x.gate);
  vi.spyOn(x.gate, "run").mockImplementationOnce(async options => {
    await run(options);
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    throw new Error("The fixture directory sync failed.");
  });
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "drained", open: [], uncertain: [] });
  const outcome = { "declined intent": { kind: "refused", retryable: false, reason: "switch_in_progress" },
    "completed intent": { kind: "done" }, message: undefined }[kind];
  expect(x.requests.filter(frame => frame.method === "driver.intent_report").map(frame => frame.params.outcome)).toEqual(outcome ? [outcome] : []);
  expect(x.intents.get(id("int", 1))?.state).toBe(outcome && (outcome.kind === "done" ? "done" : "failed"));
  expect(x.execute).toHaveBeenCalledTimes(kind === "completed intent" ? 1 : 0);
  expect(x.reports()).toEqual([{ kind: "handed_off" }]);
  expect(x.send).toHaveBeenCalledTimes(1);
});

it("stops members while a send is still running, and lists what was never delivered", slow, async () => {
  const x = await fixture();
  const entered = deferred(), leave = deferred();
  x.send.mockImplementationOnce(async () => { entered.resolve(); await leave.promise; return handedOff(); });
  const draining = x.drain(x.host);
  await entered.promise;
  // The send holds the Swarm gate and has left a marker. A stop waits for neither.
  await expect(x.managed.stop(x.operator, { scope: "stop_all" }, "stop-everything")).resolves.toEqual({
    terminated: [{ member_id: "worker", generation: 1, reason: "stop_all" }], running: [] });
  expect(await x.gate.pending(x.fence)).toMatchObject({ claimId: id("dlv", 1) });
  leave.resolve();
  const { dropped, ...result } = await draining;
  expect(result).toMatchObject({ state: "drained", open: [], uncertain: [], failed: [], unlisted: [] });
  expect(dropped).toEqual([expect.objectContaining({ item_ref: id("dlv", 2), state: "expired" })]);
  expect(dropped[0]).not.toHaveProperty("reason");
  expect(x.states()).toEqual(["handed_off", "expired"]);
  expect(x.send).toHaveBeenCalledTimes(1);
});

it.each(["message", "intent"] as const)("never starts the native call when a stop lands after the %s was leased", slow, async kind => {
  const x = await fixture({ count: 1, createIntent: kind === "intent" });
  const stop = async () => { await x.managed.stop(x.operator, { scope: "stop_all" }, "stop-everything"); return true; };
  if (kind === "message") x.verify.mockImplementationOnce(stop);
  const host = kind === "intent" ? { ...x.host, intents: { ...x.host.intents, verify: stop } } : x.host;
  const result = await x.drain(host);
  expect(x.send).not.toHaveBeenCalled();
  expect(x.execute).not.toHaveBeenCalled();
  expect(await x.gate.pending(x.fence)).toBeUndefined();
  expect(result).toMatchObject({ state: "drained", open: [],
    ...(kind === "message" ? { uncertain: [{ item_ref: id("dlv", 1) }] } : { failed: [{ item_ref: id("int", 1) }], dropped: [{ item_ref: id("dlv", 1) }] }) });
});

it("continues the drain after a termination closed the create that was running", slow, async () => {
  const x = await fixture({ count: 1, createIntent: true });
  x.execute.mockImplementationOnce(async () => {
    Object.assign(x.intents.get(id("int", 1))!, { state: "failed", reason: "superseded" });
    return { kind: "bound", binding: { kind: "paseo", agent_id: "agent-created" }, ready: true, evidence: "created" };
  });
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "drained", open: [], uncertain: [],
    failed: [{ item_ref: id("int", 1), reason: "superseded" }] });
  expect(x.execute).toHaveBeenCalledTimes(1);
  expect(x.reports()).toEqual([{ kind: "handed_off" }]);
  expect(await x.gate.pending(x.fence)).toBeUndefined();
});

it("gives up on a claim that has to be recovered every time", slow, async () => {
  const x = await fixture({ count: 1, cleanupIntent: true });
  x.execute.mockResolvedValue({ kind: "refused", retryable: true, reason: "native_retry", evidence: "verified-refusal" });
  const run = x.gate.run.bind(x.gate);
  vi.spyOn(x.gate, "run").mockImplementation(async options => {
    if (options.claim.kind !== "intent") return run(options);
    // The kernel takes the refusal and offers the intent again, but the reply never arrives.
    return run({ ...options, report: async (result, attachment) => {
      await options.report(result, attachment);
      throw new Error("The fixture lost the reply.");
    } });
  });
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "stalled", open: [{ item_ref: id("int", 1), state: "pending" }] });
  expect(x.execute).toHaveBeenCalledTimes(3);
  expect(x.states()).toEqual(["handed_off"]);
  expect(await x.gate.pending(x.fence)).toBeUndefined();
});

it("stops the drain when nothing proves that the running create was closed", slow, async () => {
  const x = await fixture({ count: 1, createIntent: true });
  x.execute.mockImplementationOnce(async () => {
    Object.assign(x.intents.get(id("int", 1))!, { state: "uncertain", outcome_unknown: true });
    return { kind: "bound", binding: { kind: "paseo", agent_id: "agent-created" }, ready: true, evidence: "created" };
  });
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "blocked", reason: "intent_stale" });
  expect(x.execute).toHaveBeenCalledTimes(1);
  expect(x.send).not.toHaveBeenCalled();
  expect(await x.gate.pending(x.fence)).toMatchObject({ claimId: id("int", 1) });
});

it("keeps the ordinary effect route and Reset closed during the drain", slow, async () => {
  const x = await fixture({ count: 1 });
  const outcome = deferred<unknown>();
  x.send.mockImplementationOnce(async () => {
    const reset = x.managed.reset(x.operator, x.operator, x.worker, "lead", { target: x.host.target({} as never)!, native: x.host.intents });
    outcome.resolve(await reset.catch(error => error));
    return handedOff();
  });
  await x.drain(x.host);
  await expect(outcome.promise).resolves.toMatchObject({ reason: "drain_in_progress" });
  await expect(x.managed.reset(x.operator, x.operator, x.worker, "lead", { target: x.host.target({} as never)!, native: x.host.intents }))
    .rejects.toMatchObject({ reason: "target_changed" });
});

it("leaves work that never became leasable open at the deadline", slow, async () => {
  const x = await fixture({ count: 1 });
  x.messages.get(id("dlv", 1))!.leasable = false;
  let time = Date.now();
  const next = await x.process();
  const driver = { openV03: vi.fn(async () => { throw new Error("The Driver is unavailable."); }), close: vi.fn() };
  const input = { fence: next.fence, gate: next.gate, operator: x.operator, worker: next.worker, revision: 3, host: x.host };
  await expect(drainManifest({ ...input, driver })).rejects.toThrow("unavailable");
  expect(driver.close).toHaveBeenCalled();
  const waits: number[] = [];
  await expect(drainManifest({ ...input, driver: x.driver(), now: () => time, wait: async ms => { waits.push(ms); time += Math.max(ms, 30_000); } }))
    .resolves.toMatchObject({ state: "deadline", open: [{ item_ref: id("dlv", 1) }], uncertain: [] });
  expect(waits[0]).toBe(1_000);
  expect(x.send).not.toHaveBeenCalled();
});

it("reports a Driver that the kernel still shows as attached", slow, async () => {
  const x = await fixture({ count: 1 });
  x.keepAttached();
  await expect(x.drain(x.host)).rejects.toMatchObject({ reason: "driver_not_quiesced" });
  expect(x.states()).toEqual(["handed_off"]);
});
