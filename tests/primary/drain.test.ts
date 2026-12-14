import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { KernelV03Params, KernelV03Result } from "../../server/kernel-client";
import { AttachmentManager, DriverAttachment } from "../../server/primary/attachment";
import { ContentBundles } from "../../server/primary/content-bundles";
import { drainManifest, type DrainHost } from "../../server/primary/drain";
import { DrainPermit } from "../../server/primary/drain-permit";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { JournalRetention } from "../../server/primary/journal-retention";
import { ManagedPrimary } from "../../server/primary/managed";
import { MessageExecutor, type NativeMessageOutcome } from "../../server/primary/message-executor";
import { PaseoAdapter } from "../../server/primary/paseo-adapter";
import { settlementManifestDigest } from "../../server/primary/settlement";
import { deferred, flush } from "../fixtures/async";
import { fakeKernel, nodeId, principal, signedHello, suffix, swarmId, type RequestFrame } from "../kernel-client/fake-kernel";
import { reconcileDelivery, reportDelivery, reportIntent } from "./delivery-rules";
import { enrolmentFixture } from "./enrolment-fixture";

type Lease = KernelV03Result<"driver.lease">["leases"][number];
type Intent = KernelV03Result<"driver.intents">["intents"][number];
type Message = { state: Lease["message"]["delivery"]["state"]; unknown: boolean; epoch: number; leasable: boolean; leasedUnder?: number; closed?: boolean; holder?: string };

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
  unknownMessage?: boolean; refuseAvailability?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "primary-drain-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const deadline = Date.now() + 60_000;
  const messages = new Map<string, Message>(Array.from({ length: options.count ?? 2 }, (_, index) =>
    [id("dlv", index + 1), { state: "queued", unknown: !index && !!options.unknownMessage, epoch: 0, leasable: true }]));
  const outside = id("dlv", 9);
  const before = new Map<string, () => void | string>();
  let driverId = principal("driver").principal.id;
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
  const lapse = () => {
    for (const row of messages.values()) if (row.state === "dispatching") Object.assign(row, { state: "uncertain", unknown: true });
    for (const row of intents.values()) if (row.state === "dispatching") Object.assign(row, { state: "uncertain", outcome_unknown: true });
  };
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(frame, connection) {
      connection.reply({ id: frame.id, result: signedHello(frame.params as Parameters<typeof signedHello>[0], {
        version: "0.3", capabilities: [...frame.params.capabilities as string[]].sort() }) });
    },
    auth(frame, connection) {
      const role = connection.frames[0]!.params.role as "driver" | "operator";
      const { principal: value, scopes } = principal(role);
      connection.reply({ id: frame.id, result: { principal: role === "driver" ? { ...value, id: driverId } : value, scopes } });
    },
    request(frame, connection) {
      requests.push(frame);
      const change = before.get(frame.method);
      before.delete(frame.method);
      const refusal = change?.();
      const lost = lose?.method === frame.method ? lose : undefined;
      if (lost) lose = undefined;
      if (lost && !lost.committed) return connection.socket.destroy();
      const reply = (result: object) => lost ? connection.socket.destroy() : connection.reply({ id: frame.id, result });
      const refuse = (code: string, reason?: string) =>
        connection.reply({ id: frame.id, error: { code, message: "Fixture refusal", ...(reason && { data: { reason } }) } });
      // The Operator reads messages without a viewer.
      if (refusal) return refuse(refusal);
      const driverOnly = /^driver\.(?!attach)|^message/.test(frame.method) && !(frame.method === "message.get" && !frame.params.viewer);
      if (driverOnly && attached?.socket !== connection.socket) return refuse("conflict", "not_attached");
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
          // A new attachment ends every lease of the one it replaces, also while that connection is still open.
          lapse();
          record.worker_generation = generation;
          record.driver_epoch++;
          const owner = attached = { socket: connection.socket };
          connection.socket.once("close", () => {
            if (attached !== owner) return;
            lapse();
            if (!stayAttached) attached = undefined;
          });
          return reply({ driver_epoch: record.driver_epoch, mode_revision: 1 });
        }
        case "driver.availability": return options.refuseAvailability
          ? refuse("conflict", "not_kernel_primary") : reply({ state: "unavailable", duplicate: false });
        case "driver.occupancy": return reply({});
        case "driver.lease": {
          const next = [...messages].find(([, row]) => row.state === "queued" && row.leasable);
          if (!next) return reply({ leases: [] });
          const [ref, row] = next;
          Object.assign(row, { state: "dispatching", epoch: row.epoch + 1, leasedUnder: record.driver_epoch, closed: false, holder: driverId });
          return reply({ leases: [{ delivery_id: ref, lease_epoch: row.epoch, lease_ttl_ms: 120_000, message: view(ref),
            recipient: { member_id: "lead", session, binding: { kind: "paseo", agent_id: "agent-lead" } } }] });
        }
        case "message.get": {
          const { origin_seq } = (frame.params as KernelV03Params<"message.get">).message_id;
          return messages.has(id("dlv", origin_seq)) ? reply({ message: view(id("dlv", origin_seq)), as_of: asOf() }) : refuse("not_found");
        }
        case "driver.report": {
          const { delivery_id, lease_epoch, outcome } = frame.params as KernelV03Params<"driver.report">;
          const row = messages.get(delivery_id);
          if (!row || row.holder !== driverId) return refuse("not_found");
          const reported = reportDelivery(row, lease_epoch, outcome, record.driver_epoch);
          return "code" in reported ? refuse(reported.code, reported.reason) : reply(reported);
        }
        case "driver.reconcile": {
          const resolved = (frame.params as KernelV03Params<"driver.reconcile">).deliveries.flatMap(entry => {
            const row = messages.get(entry.delivery_id);
            const state = row && row.holder === driverId ? reconcileDelivery(row, entry.lease_epoch, entry.evidence) : undefined;
            return state ? [{ delivery_id: entry.delivery_id, state }] : [];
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
          const { intent_id, lease_epoch, outcome } = frame.params as KernelV03Params<"driver.intent_report">;
          const row = intents.get(intent_id)!;
          const reported = reportIntent(row, lease_epoch, outcome);
          if ("code" in reported) return refuse(reported.code);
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
  const find = vi.fn<DrainHost["messages"]["find"]>(async () => undefined);
  const execute = vi.fn<DrainHost["intents"]["execute"]>(async () => ({ kind: "unknown" }));
  const lookup = vi.fn<DrainHost["intents"]["lookup"]>(async () => ({ state: "not_attempted" }));
  const host: DrainHost = {
    messages: { verify, send, find },
    intents: { verify: async () => true, execute, lookup },
    target: intent => ({ policyRevision: 3, placementRevision: 1, projectRef: "project", workspaceRef: "workspace",
      ...(intent.member_id && { member: { id: intent.member_id, generation: intent.generation } }) }),
    occupancy: async () => [{ session, state: "idle" }],
  };
  return { ...first, process, operator, driver, host, verify, send, find, execute, lookup, messages, intents, requests, record, outside, deadline,
    states: () => [...messages.values()].map(row => row.state),
    reports: () => requests.filter(frame => frame.method === "driver.report").map(frame => frame.params.outcome),
    /** Change something once, directly before the kernel handles the next request of this kind. A returned code refuses it. */
    before(method: string, change: () => void | string) { before.set(method, change); },
    /** What an adoption or a new credential does: the old Driver is gone, and every later connection is another one. */
    replaceDriver() { driverId = `drv_${suffix.slice(0, -1)}7`; },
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

const lostConnection = new Error("The daemon connection closed.");
const unclear = { item_ref: id("dlv", 1), reason: "outcome_unknown" };

it.each([true, false])("reports members that cannot work before each occupancy report of a drain (the kernel knows this: %s)", slow, async known => {
  const x = await fixture();
  const seen: number[] = [];
  const occupancy = () => x.requests.filter(frame => frame.method === "driver.occupancy").length;
  x.host.availability = vi.fn(async (_attachment, _rows, sessions) => { seen.push(occupancy()); return sessions; });
  await expect(x.managed.drain(x.operator, x.driver(known ? ["lifecycle", "availability"] : ["lifecycle"]), x.worker, 3, x.host)).resolves.toMatchObject({ state: "drained" });
  expect(occupancy()).toBeGreaterThan(0);
  expect(seen).toEqual(known ? Array.from({ length: occupancy() }, (_, index) => index) : []);
});

it.each([false, true])("drains through the real Paseo adapter after reporting an outage (refused: %s)", slow, async refused => {
  const x = await fixture({ count: 1, refuseAvailability: refused });
  const agentId = "agent-lead";
  const adapter = new PaseoAdapter({ agents: { ref: () => ({
    queue: { list: async () => ({ items: [] }) },
    refresh: async () => ({ agent: { id: agentId, status: "idle" } }),
  }) } } as never, "team", {
    view: async () => ({ policyRevision: 3, placementRevision: 1, projectRef: "project",
      members: [{ memberId: "lead", session, binding: { agentId, provider: "claude" } }] }),
    created: async () => new Map(),
    turns: { testing: async () => {}, idle: async () => {},
      read: async () => [{ memberId: "lead", agentId, report: { id: "turn", state: "unavailable", reason: "signed_out" } }] },
  });
  await expect(x.managed.drain(x.operator, x.driver(["lifecycle", "availability"]), x.worker, 3, {
    ...x.host, occupancy: adapter.occupancy, availability: adapter.availability,
  })).resolves.toMatchObject({ state: "drained" });
  const passes = x.requests.filter(frame => ["driver.availability", "driver.occupancy", "driver.lease"].includes(frame.method));
  expect(passes.slice(0, 3).map(frame => frame.method)).toEqual(["driver.availability", "driver.occupancy", "driver.lease"]);
  expect(passes[0]!.params).toEqual({ swarm_id: swarmId, session, report_id: "turn", state: "unavailable", reason: "signed_out" });
  expect(passes.filter(frame => frame.method === "driver.availability")).toHaveLength(1);
  expect(x.states()).toEqual(["handed_off"]);
});

it("keeps the doubt about an unknown send with the kernel, never repeats it, and delivers the rest", slow, async () => {
  const x = await fixture();
  x.send.mockRejectedValueOnce(lostConnection);
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "drained", open: [], uncertain: [unclear] });
  expect(x.reports()).toEqual([{ kind: "uncertain", reason: "native_outcome_unknown" },
    // The second report only confirms the lease.
    { kind: "uncertain", reason: "native_outcome_unknown" }, { kind: "handed_off" }]);
  expect(x.send.mock.calls.map(([command]) => command.delivery_id)).toEqual([id("dlv", 1), id("dlv", 2)]);
  expect(x.find).toHaveBeenCalledExactlyOnceWith("agent-lead", id("dlv", 1));
  expect(await x.gate.pending(x.fence)).toBeUndefined();
  // The record of the attempt stays, also after a compaction, until the kernel shows a final state.
  const attempts = async () => Promise.all((await readdir(x.fence.directory)).filter(name => /^effect-[0-9a-f]{64}\.json$/.test(name))
    .map(name => x.gate.readOutcome(x.fence, name))).then(all => all.map(({ marker, result }) => [marker.claimId, marker.leaseEpoch, marker.nativeHandle, result.outcome]).sort());
  const unresolved = [id("dlv", 1), 1, "agent-lead", "unknown"];
  expect(await attempts()).toEqual([unresolved, [id("dlv", 2), 1, "agent-lead", "accepted"]]);
  const retention = new JournalRetention(x.gate, 0);
  await retention.compact(x.fence, x.operator);
  expect(await attempts()).toEqual([unresolved]);
  x.messages.get(id("dlv", 1))!.state = "failed";
  await retention.compact(x.fence, x.operator);
  expect(await attempts()).toEqual([]);
  await expect(x.managed.transition.prepareHandback(x.operator, 3, digest)).resolves.toMatchObject({ phase: "settling" });
});

it("reports an unknown send as delivered if Paseo shows it after the call", slow, async () => {
  const x = await fixture({ count: 1 });
  x.send.mockRejectedValueOnce(lostConnection);
  x.find.mockResolvedValueOnce("timeline");
  await expect(x.drain(x.host)).resolves.toEqual({ ...clean, state: "drained" });
  expect(x.states()).toEqual(["handed_off"]);
  expect(x.send).toHaveBeenCalledTimes(1);
});

it("stays closed after an unknown send until the kernel holds the doubt and Paseo can be read", slow, async () => {
  const x = await fixture({ count: 1 });
  x.send.mockRejectedValueOnce(lostConnection);
  // The report never arrives, so the kernel has confirmed nothing yet.
  x.lose("driver.report", false);
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "blocked" });
  expect(x.find).not.toHaveBeenCalled();
  const second = await x.process();
  x.find.mockRejectedValueOnce(new Error("offline"));
  await expect(second.drain(x.host)).resolves.toMatchObject({ state: "blocked", reason: "pending_effect" });
  expect(await second.gate.pending(second.fence)).toMatchObject({ claimId: id("dlv", 1) });
  await expect(second.managed.transition.prepareHandback(x.operator, 3, digest)).rejects.toMatchObject({ reason: "pending_effect" });
  // A newer worker finds the lapsed lease as uncertain and lets go without another send.
  await expect((await x.process()).drain(x.host)).resolves.toMatchObject({ state: "drained", uncertain: [{ item_ref: id("dlv", 1) }] });
  expect(x.send).toHaveBeenCalledTimes(1);
  expect(await x.gate.pending(x.fence)).toBeUndefined();
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Process = Awaited<ReturnType<Fixture["process"]>>;

const settling = (x: Fixture) => ({
  async attach({ worker }: Process) {
    const client = x.driver();
    onTestFinished(() => client.close());
    return new AttachmentManager(worker, nodeId, () => client.openV03()).attach(swarmId, 1);
  },
  settle: (process: Process, attachment: DriverAttachment) =>
    new MessageExecutor(process.fence, process.gate, x.host.messages).settleUnknown(attachment, x.operator),
  marker: () => x.gate.pending(x.fence),
  asked: (method: string) => x.requests.filter(frame => frame.method === method).length,
});

/** One send with an unknown outcome whose marker is still there, and the kernel shows it as uncertain with an open lease. */
async function unclearSend(saved: "unknown" | "accepted" = "unknown") {
  const x = await fixture({ count: 1 });
  if (saved === "unknown") x.send.mockRejectedValueOnce(lostConnection);
  // The message arrived, and only the report was lost together with the connection.
  else x.lose("driver.report", false);
  x.find.mockRejectedValue(new Error("offline"));
  const owner = await x.process();
  await owner.drain(x.host).catch(() => {});
  const row = x.messages.get(id("dlv", 1))!;
  expect(row).toMatchObject({ state: "uncertain", epoch: 1 });
  expect(await x.gate.pending(x.fence)).toMatchObject({ claimId: id("dlv", 1), workerGeneration: owner.worker.number });
  x.find.mockReset().mockResolvedValue(undefined);
  x.requests.length = 0;
  return { ...x, ...settling(x), owner, row };
}

it.each(["handed_off", "failed", "expired", "queued", "admitted"] as const)(
  "lets go of an unclear send without a look at Paseo once the kernel shows it as %s", slow, async state => {
    const x = await unclearSend();
    Object.assign(x.row, { state, closed: state === "queued" || state === "admitted" });
    const next = await x.process();
    await expect(x.settle(next, await x.attach(next))).resolves.toBe(true);
    expect(await x.marker()).toBeUndefined();
    expect([x.find.mock.calls.length, x.asked("driver.report"), x.row.state]).toEqual([0, 0, state]);
    expect(x.send).toHaveBeenCalledTimes(1);
  });

it("waits for the kernel if another worker's send still counts as running, and reports its own as uncertain", slow, async () => {
  const x = await unclearSend();
  const next = await x.process();
  const attachment = await x.attach(next);
  x.row.state = "dispatching";
  await expect(x.settle(next, attachment)).resolves.toBe(false);
  expect([x.find.mock.calls.length, x.asked("driver.report"), x.row.state]).toEqual([0, 0, "dispatching"]);
  expect(await x.marker()).toBeDefined();

  // The kernel takes a report only from the attachment that leased the message, so here the first one did not land.
  const y = await fixture({ count: 1 });
  y.send.mockRejectedValueOnce(lostConnection);
  y.before("driver.report", () => "internal");
  await expect(y.drain(y.host)).resolves.toMatchObject({ state: "drained", uncertain: [{ item_ref: id("dlv", 1) }] });
  expect(y.reports()).toEqual(Array(2).fill({ kind: "uncertain", reason: "native_outcome_unknown" }));
  expect(y.find).toHaveBeenCalledOnce();
  expect(await y.gate.pending(y.fence)).toBeUndefined();
});

it("never reports for a lease from before a reconnect, because the kernel would end the connection's work for it", slow, async () => {
  const x = await unclearSend();
  await expect(x.settle(x.owner, await x.attach(x.owner))).resolves.toBe(true);
  expect([x.asked("driver.report"), x.find.mock.calls.length, x.row.state]).toEqual([0, 1, "uncertain"]);
  expect(await x.marker()).toBeUndefined();
});

it.each([false, true])("never lets an older worker, or one that the kernel does not know yet, release the marker; Driver replaced: %s", slow, async replaced => {
  const x = await unclearSend();
  if (replaced) x.replaceDriver();
  const client = x.driver();
  onTestFinished(() => client.close());
  const connection = await client.openV03();
  const unattached = (process: typeof x.owner) => new DriverAttachment(connection, process.worker, swarmId, x.record.driver_epoch, 1);
  // This process started before the owner of the marker.
  await expect(x.settle(x, unattached(x))).resolves.toBe(false);
  const next = await x.process();
  await expect(x.settle(next, unattached(next))).resolves.toBe(false);
  expect(x.find).not.toHaveBeenCalled();
  expect(await x.marker()).toBeDefined();
});

it.each<[string, Partial<Message>, string]>([
  ["abandoned", { state: "failed" }, "failed"],
  // The drain leases it again, sends nothing and returns it as uncertain.
  ["requeued", { state: "queued", closed: true }, "uncertain"],
  ["requeued and let run out of time", { state: "uncertain", closed: true }, "uncertain"],
])("reads the state again if the human %s the message between the read and the report", slow, async (_label, change, state) => {
  const x = await fixture({ count: 1 });
  const row = x.messages.get(id("dlv", 1))!;
  x.send.mockRejectedValueOnce(lostConnection);
  // The second report is the one that confirms the lease.
  x.before("driver.report", () => x.before("driver.report", () => { Object.assign(row, change); }));
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "drained" });
  expect([row.state, x.find.mock.calls.length, x.send.mock.calls.length]).toEqual([state, 0, 1]);
  expect(await x.gate.pending(x.fence)).toBeUndefined();
});

it.each([false, true])("keeps the marker if the message is requeued and leased again before the report; proof saved: %s", slow, async saved => {
  const x = await fixture({ count: 1 });
  const row = x.messages.get(id("dlv", 1))!;
  x.send.mockRejectedValueOnce(lostConnection);
  const leasedAgain = vi.fn(() => { Object.assign(row, { state: "dispatching", epoch: 2 }); });
  if (saved) {
    x.find.mockResolvedValue("timeline");
    // The proof is saved after the first report. The requeue falls between the next read and the second report.
    x.before("driver.reconcile", () => {
      row.closed = true;
      x.before("driver.report", leasedAgain);
    });
  } else x.before("driver.report", () => x.before("driver.report", leasedAgain));
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "blocked", reason: "outcome_unknown" });
  expect(leasedAgain).toHaveBeenCalledOnce();
  expect(await x.gate.pending(x.fence)).toMatchObject({ claimId: id("dlv", 1), leaseEpoch: 1 });
});

it.each([["an hour ahead", 3_600_000], ["an hour behind", -3_600_000]])("keeps the marker while Paseo cannot be read, and ignores a clock that is %s", slow, async (_label, shift) => {
  const x = await unclearSend();
  const process = await x.process();
  const next = { ...process, gate: new EffectGate(() => Date.now() + shift, process.worker) };
  const attachment = await x.attach(next);
  x.find.mockRejectedValueOnce(new Error("offline"));
  await expect(x.settle(next, attachment)).rejects.toThrow("offline");
  expect(await x.marker()).toBeDefined();
  await expect(x.settle(next, attachment)).resolves.toBe(true);
  expect(x.find).toHaveBeenLastCalledWith("agent-lead", id("dlv", 1));
  expect(await x.marker()).toBeUndefined();
});

it.each([false, true])("saves the proof of an arrival first, and keeps the marker until the kernel agrees; report landed: %s", slow, async landed => {
  const x = await unclearSend();
  const next = await x.process();
  x.find.mockResolvedValue("timeline");
  x.lose("driver.reconcile", landed);
  await expect(x.settle(next, await x.attach(next))).rejects.toThrow();
  expect(await x.marker()).toBeDefined();
  expect(x.row.state).toBe(landed ? "handed_off" : "uncertain");
  // Paseo is not needed any more: the saved proof is enough.
  x.find.mockReset().mockRejectedValue(new Error("offline"));
  const last = await x.process();
  await expect(x.settle(last, await x.attach(last))).resolves.toBe(true);
  expect(x.find).not.toHaveBeenCalled();
  expect(x.row.state).toBe("handed_off");
  expect(await x.marker()).toBeUndefined();
  expect(x.send).toHaveBeenCalledTimes(1);
});

it("lets go of a found message without the kernel's agreement once a requeue has closed the lease", slow, async () => {
  const x = await unclearSend();
  const next = await x.process();
  x.find.mockResolvedValue("timeline");
  x.before("driver.reconcile", () => { x.row.closed = true; });
  await expect(x.settle(next, await x.attach(next))).resolves.toBe(true);
  expect([x.asked("driver.reconcile"), x.row.state]).toEqual([1, "uncertain"]);
  expect(await x.marker()).toBeUndefined();
});

it("keeps a found message's marker if another worker took the Swarm while the evidence was on its way", slow, async () => {
  const x = await unclearSend();
  const next = await x.process();
  x.find.mockResolvedValue("timeline");
  // The kernel ignores evidence from a replaced attachment without saying so.
  x.before("driver.reconcile", () => { Object.assign(x.row, { closed: true }); x.record.driver_epoch++; });
  await expect(x.settle(next, await x.attach(next))).resolves.toBe(false);
  expect(await x.marker()).toBeDefined();
});

it.each(["uncertain", "queued", "handed_off", "failed", "expired"] as const)(
  "lets go of a replaced Driver's send once the kernel shows it as %s, and offers no evidence", slow, async state => {
    const x = await unclearSend();
    Object.assign(x.row, { state, closed: state === "queued" });
    x.replaceDriver();
    const next = await x.process();
    await expect(x.settle(next, await x.attach(next))).resolves.toBe(true);
    expect([x.asked("driver.report"), x.asked("driver.reconcile"), x.find.mock.calls.length, x.row.state]).toEqual([0, 0, 0, state]);
    expect(await x.marker()).toBeUndefined();
  });

it("waits for the lapse of a replaced Driver's send, also in the process that made it", slow, async () => {
  const x = await unclearSend();
  x.replaceDriver();
  const attachment = await x.attach(x.owner);
  x.row.state = "dispatching";
  await expect(x.settle(x.owner, attachment)).resolves.toBe(false);
  expect(x.asked("driver.report")).toBe(0);
  x.row.state = "uncertain";
  await expect(x.settle(x.owner, attachment)).resolves.toBe(true);
  expect(await x.marker()).toBeUndefined();
});

it("waits for a native call of this process that still runs under the replaced Driver", slow, async () => {
  const x = await fixture({ count: 1 });
  const { attach, settle, marker } = settling(x);
  const entered = deferred(), leave = deferred();
  x.send.mockImplementationOnce(async () => { entered.resolve(); await leave.promise; return handedOff(); });
  const draining = x.drain(x.host).catch(() => {});
  await entered.promise;
  x.replaceDriver();
  const attachment = await attach(x);
  // Even if the kernel already counts the lease as lapsed.
  x.messages.get(id("dlv", 1))!.state = "uncertain";
  let ended = false;
  const first = settle(x, attachment).finally(() => { ended = true; });
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(ended).toBe(false);
  expect(await marker()).toMatchObject({ claimId: id("dlv", 1) });
  leave.resolve();
  await draining;
  await first;
  await vi.waitFor(async () => expect(await settle(x, attachment)).toBe(true));
  expect(await marker()).toBeUndefined();
  expect(x.send).toHaveBeenCalledTimes(1);
});

it("treats an old record without a principal as its own", slow, async () => {
  const x = await unclearSend();
  const path = join(x.fence.directory, "pending-effect.json");
  const { principalId, ...old } = JSON.parse(await readFile(path, "utf8")) as { principalId?: string };
  expect(principalId).toBeDefined();
  await writeFile(path, JSON.stringify(old));
  const next = await x.process();
  await expect(x.settle(next, await x.attach(next))).resolves.toBe(true);
  expect([x.asked("driver.report"), x.find.mock.calls.length]).toEqual([0, 1]);
  expect(await x.marker()).toBeUndefined();
});

it("finishes a drain after a replaced Driver, and keeps its saved proof of delivery for the human", slow, async () => {
  const x = await unclearSend("accepted");
  x.replaceDriver();
  const next = await x.process();
  await expect(next.drain(x.host)).resolves.toMatchObject({ state: "drained", uncertain: [{ item_ref: id("dlv", 1) }] });
  expect([x.asked("driver.report"), x.asked("driver.reconcile"), x.find.mock.calls.length]).toEqual([0, 0, 0]);
  const names = (await readdir(x.fence.directory)).filter(name => /^effect-[0-9a-f]{64}\.json$/.test(name));
  expect(await Promise.all(names.map(name => x.gate.readOutcome(x.fence, name)))).toMatchObject([
    { marker: { claimId: id("dlv", 1) }, result: { outcome: "accepted", evidence: "paseo-accepted" } }]);
  expect(x.send).toHaveBeenCalledTimes(1);
});

it("lets go of a proved arrival that the replaced Driver could not report", slow, async () => {
  const x = await unclearSend();
  const next = await x.process();
  x.find.mockResolvedValue("timeline");
  x.lose("driver.reconcile", false);
  await expect(x.settle(next, await x.attach(next))).rejects.toThrow();
  x.replaceDriver();
  const last = await x.process();
  await expect(x.settle(last, await x.attach(last))).resolves.toBe(true);
  expect(x.row.state).toBe("uncertain");
  expect(await x.marker()).toBeUndefined();
});

it.each(["unknown", "accepted"] as const)("treats a message that the kernel has removed as final; saved outcome: %s", slow, async saved => {
  const x = await unclearSend(saved);
  x.messages.delete(id("dlv", 1));
  const next = await x.process();
  const attachment = await x.attach(next);
  const executor = new MessageExecutor(next.fence, next.gate, x.host.messages);
  await expect(executor.recover(attachment, x.operator).then(done => done || executor.settleUnknown(attachment, x.operator))).resolves.toBe(true);
  expect([x.asked("driver.report"), x.find.mock.calls.length]).toEqual([0, 0]);
  expect(await x.marker()).toBeUndefined();
  await expect(new JournalRetention(next.gate, 0).compact(next.fence, x.operator)).resolves.toMatchObject({ removedOutcomes: 1 });
});

it("keeps the marker if the Swarm cannot be read, if the kernel's store is older, or on any other error", slow, async () => {
  const x = await unclearSend();
  const next = await x.process();
  const attachment = await x.attach(next);
  x.before("message.get", () => "internal");
  await expect(x.settle(next, attachment)).rejects.toMatchObject({ code: "internal" });
  x.messages.delete(id("dlv", 1));
  x.before("swarm.mode.get", () => "not_found");
  await expect(x.settle(next, attachment)).rejects.toMatchObject({ code: "not_found" });
  const epoch = x.record.driver_epoch;
  x.record.driver_epoch = 1;
  await expect(x.settle(next, attachment)).resolves.toBe(false);
  expect(await x.marker()).toBeDefined();
  x.record.driver_epoch = epoch;
  await expect(x.settle(next, attachment)).resolves.toBe(true);
});

it("goes on after an unclear cleanup and lists it, so that the hand-back can look for its session", slow, async () => {
  const x = await fixture({ count: 1, cleanupIntent: true });
  x.host.intents.ended = async () => undefined;
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "drained", open: [], uncertain: [{ item_ref: id("int", 1), kind: "intent" }] });
  expect(x.states()).toEqual(["handed_off"]);
  expect(x.execute).toHaveBeenCalledTimes(1);
});

it("takes a session as bound if the kernel finished the intent under the same lease, also for a replaced Driver", slow, async () => {
  const x = await fixture({ count: 1, createIntent: true });
  x.execute.mockResolvedValue({ kind: "bound", binding: { kind: "paseo", agent_id: "agent-new" }, ready: true, evidence: "started" });
  x.lose("session.bind", true);
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "blocked" });
  expect(x.intents.get(id("int", 1))!.state).toBe("done");
  x.replaceDriver();
  await expect((await x.process()).drain(x.host)).resolves.toMatchObject({ state: "drained", open: [], uncertain: [] });
  expect(x.execute).toHaveBeenCalledTimes(1);
});

it("still stops at an intent that may have started a session", slow, async () => {
  const x = await fixture({ count: 1, createIntent: true });
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "blocked", reason: "outcome_unknown", open: [{ item_ref: id("dlv", 1) }] });
  await expect((await x.process()).drain(x.host)).resolves.toMatchObject({ state: "blocked", reason: "pending_effect" });
  expect(x.send).not.toHaveBeenCalled();
});

it("sends nothing if another worker takes over right before the native call", slow, async () => {
  const x = await fixture({ count: 1 });
  const native = vi.fn();
  x.send.mockImplementationOnce(async (_command, confirm) => {
    x.record.driver_epoch++;
    x.record.worker_generation = x.worker.number + 1;
    await confirm();
    native();
    return handedOff();
  });
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "blocked", reason: "epoch_advanced" });
  expect(native).not.toHaveBeenCalled();
  // The next worker knows from the journal that nothing was sent. The kernel keeps the lapsed lease as uncertain.
  await expect((await x.process()).drain(x.host)).resolves.toMatchObject({ state: "drained", uncertain: [{ item_ref: id("dlv", 1) }] });
  expect(x.find).not.toHaveBeenCalled();
  expect(x.send).toHaveBeenCalledTimes(1);
});

it("offers a message again after a refusal that can pass, and ends it after one that cannot", slow, async () => {
  const x = await fixture({ count: 1 });
  x.send.mockResolvedValueOnce({ kind: "refused", reason: "recipient_queue_full", retryable: true, evidence: "nothing_sent" });
  await expect(x.drain(x.host)).resolves.toEqual({ ...clean, state: "drained" });
  expect(x.reports()).toEqual([{ kind: "refused", retryable: true, reason: "recipient_queue_full" }, { kind: "handed_off" }]);
  const y = await fixture({ count: 1 });
  y.send.mockResolvedValueOnce({ kind: "refused", reason: "session_archived", evidence: "nothing_sent" });
  await expect(y.drain(y.host)).resolves.toMatchObject({ state: "drained", failed: [{ item_ref: id("dlv", 1), reason: "session_archived" }] });
});

it("stops repeating an intent that is refused for now", slow, async () => {
  const x = await fixture({ count: 1, cleanupIntent: true });
  x.execute.mockResolvedValue({ kind: "refused", retryable: true, reason: "session_unreadable", evidence: "nothing_changed" });
  await expect(x.drain(x.host)).resolves.toMatchObject({ state: "stalled", reason: "session_unreadable", open: [{ item_ref: id("int", 1), state: "pending" }] });
  expect(x.execute).toHaveBeenCalledTimes(3);
  expect(x.states()).toEqual(["handed_off"]);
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
