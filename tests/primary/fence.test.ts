import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KernelClientError } from "../../server/kernel-client";
import { initializeWorkerGenerations, provisionWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { AttachmentManager, sessionBindingKey } from "../../server/primary/attachment";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { deliveryId, fakeKernel, nodeId, signedHello, suffix, swarmId } from "../kernel-client/fake-kernel";
import { enrolmentRow, operatorId } from "./enrolment-fixture";

const installation = "88be64d9-e186-452b-a00f-983638e3c88e";
const control = { state: "ready", index: {
  format: 1, installation, operationId: installation, revision: 1, changedAt: 0, action: "test", enrolments: [],
} } as const;
const controlSnapshot = () => ({ ...control, index: { ...control.index, enrolments: [enrolmentRow({ installation, projectRef: "project", swarmId, nodeId })] } });
const sessionId = "sess_" + suffix;
const now = () => 100;
const baseline = { control: 1, mode: 1, driver: 0, worker: 0, placement: 1, policy: 1, lineage: 0 };
const paths: string[] = [];
afterEach(async () => {
  for (const path of paths.splice(0)) await rm(path, { recursive: true, force: true });
});

async function host(provision = true) {
  const root = await mkdtemp(join(tmpdir(), "primary-worker-"));
  paths.push(root);
  if (provision) await initializeWorkerGenerations(root, installation);
  return root;
}

async function counter(root: string) {
  const worker = await WorkerGeneration.start(root, controlSnapshot());
  if (!worker) throw new Error("Expected provisioned worker");
  return worker;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function kernel() {
  let generation = 0;
  let epoch = 0;
  let attached = 0;
  let transition: "draining_out" | undefined;
  let authority: "kernel" | "native" = "kernel";
  let modeRevision = 1;
  let epochOfLease = 0;
  let leaseEpoch = 0;
  const operations: string[] = [];
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(request, connection) {
      connection.reply({ id: request.id, result: signedHello(request.params as Parameters<typeof signedHello>[0], { version: "0.3" }) });
    },
    request(request, connection, ordinal) {
      const result = (value: object) => connection.reply({ id: request.id, result: value });
      const refuse = (reason: string) => connection.reply({ id: request.id, error: { code: "conflict", message: "Refused", data: { reason } } });
      if (request.method === "driver.attach") {
        operations.push(String(request.params.operation_id));
        if (Number(request.params.worker_generation) < generation) return refuse("stale_worker");
        if (authority !== "kernel" || request.params.expected_mode_revision !== modeRevision) return refuse("revision_mismatch");
        generation = Number(request.params.worker_generation);
        attached = ordinal;
        return result({ driver_epoch: ++epoch, mode_revision: modeRevision });
      }
      if (request.method === "swarm.mode.get") {
        return result({
          record: {
            authority, native_mode: "shadow", worker_generation: generation, mode_revision: modeRevision,
            driver_epoch: epoch, placement_revision: 1,
            ...(transition && { transition: { transition_id: "trn_" + suffix, operation_id: "downgrade-op",
              phase: transition, from: "kernel", to: "native", started_at_ms: 0, drain_deadline_ms: 1000 } }),
          },
          policy_revision: 1, lineage_revision: 0,
        });
      }
      if (request.method === "driver.report" && epochOfLease !== epoch) return refuse("epoch_advanced");
      if (ordinal !== attached) return refuse(ordinal < attached ? "attachment_revoked" : "not_attached");
      if (request.method === "driver.lease") {
        epochOfLease = epoch;
        return result({ leases: [{
          delivery_id: deliveryId, lease_epoch: ++leaseEpoch, lease_ttl_ms: 900,
          message: {
            message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq: 1 }, summary: "test", body: "test",
            to_member_id: "receiver", from_member_id: "sender", thread_id: "thread", admitted_at_ms: 0,
            delivery: { delivery_id: deliveryId, state: "dispatching", outcome_unknown: false, expires_at_ms: 1000 },
          },
          recipient: { member_id: "receiver", session: { session_id: sessionId, epoch: 1 }, binding: { kind: "paseo", agent_id: "native-agent" } },
        }] });
      }
      if (request.method === "driver.report") return result({ state: "handed_off" });
      if (request.method === "driver.intents") return result({ intents: [] });
      throw new Error(`Unexpected fixture method ${request.method}`);
    },
  });
  return {
    peer, operations,
    draining() { transition = "draining_out"; },
    downgrade() { transition = undefined; authority = "native"; modeRevision++; epoch++; attached = 0; },
  };
}

async function driver(fixture: Awaited<ReturnType<typeof kernel>>, worker: WorkerGeneration) {
  const client = fixture.peer.client({ versions: ["0.3"] });
  const manager = new AttachmentManager(worker, nodeId, () => client.openV03(), undefined, now);
  return { client, manager, attachment: await manager.attach(swarmId, 1) };
}

async function gateFixture() {
  const root = await host();
  const fixture = await kernel();
  const driverSide = await driver(fixture, await counter(root));
  const fence = new FenceStore(
    root, { installation, projectRef: "project", swarmId, nodeId, kernelHome: fixture.peer.home }, controlSnapshot,
  );
  const record = await fence.initialize("kernel_primary", baseline);
  const gate = new EffectGate(now);
  const { attachment } = driverSide;
  const { leases: [lease] } = await attachment.request("driver.lease", {});
  const claim = {
    kind: "delivery", claimId: lease.delivery_id, leaseEpoch: lease.lease_epoch, operationId: "effect-1",
    requestKey: "native-request-1", expectedBinding: sessionBindingKey(lease.recipient.session),
    nativeHandle: "native-agent", expiresAt: 900,
    fenceRevision: record.revision, controlRevision: 1, placementRevision: 1,
  } as const;
  return { root, fixture, ...driverSide, fence, gate, lease, claim };
}

// Keep the real file and directory fsyncs in these tests. Their wall time varies with disk load.
describe("primary worker generation", { timeout: 15_000 }, () => {
  it("writes nothing on an unprovisioned Off host and blocks missing state on a provisioned host", async () => {
    const root = await host(false);
    await expect(WorkerGeneration.start(root, { state: "off" })).resolves.toBeUndefined();
    expect(await readdir(root)).toEqual([]);
    await expect(counter(root)).rejects.toThrow("blocked");
    await expect(WorkerGeneration.start(root, { state: "unavailable" })).rejects.toThrow("blocked");
  });

  it("allocates distinct generations across two colliding startups", async () => {
    const root = await host();
    const workers = await Promise.all([counter(root), counter(root)]);
    expect(workers.map(worker => worker.number).sort()).toEqual([1, 2]);
  });

  it("keeps generation records owner-only and refuses unsafe permissions", async () => {
    const root = await host();
    expect((await counter(root)).number).toBe(1);
    const path = join(root, "worker-generations", "1.slot");
    await chmod(path, 0o644);
    await expect(counter(root)).rejects.toThrow("blocked");
  });

  it("skips a reservation left before witness publication", async () => {
    const root = await host();
    const reservations = join(root, "worker-generations");
    await writeFile(join(reservations, "1.slot"), `${installation}\n1\n`, { mode: 0o600, flag: "wx" });
    expect((await counter(root)).number).toBe(2);
  });

  it("blocks a lost or rolled-back slot without rebuilding the namespace", async () => {
    const root = await host();
    const reservations = join(root, "worker-generations");
    expect((await counter(root)).number).toBe(1);
    await unlink(join(reservations, "1.slot"));
    await expect(counter(root)).rejects.toThrow("blocked");
    await rm(reservations, { recursive: true });
    await expect(counter(root)).rejects.toThrow("blocked");
    await expect(initializeWorkerGenerations(root, installation)).rejects.toThrow();
    expect(await readdir(root)).toEqual(["worker-generation-witness"]);
  });
});

describe("worker generations of the first switch", () => {
  const names = ["worker-generations", "worker-generation-witness"];

  it("finishes what a crash left half done, and never starts a used namespace again", async () => {
    for (const before of [[], names.slice(0, 1), names]) {
      const root = await host(false);
      // A crash between creating a directory and its identity.
      for (const name of before) await mkdir(join(root, name), { mode: 0o700 });
      await provisionWorkerGenerations(root, installation);
      expect((await counter(root)).number).toBe(1);
      await provisionWorkerGenerations(root, installation);
      expect((await counter(root)).number).toBe(2);
    }
  });

  it("lets two workers provision at the same time", async () => {
    const root = await host(false);
    await Promise.all([1, 2, 3].map(() => provisionWorkerGenerations(root, installation)));
    expect((await Promise.all([counter(root), counter(root)])).map(worker => worker.number).sort()).toEqual([1, 2]);
  });

  it("refuses a lost side and a foreign namespace", async () => {
    for (const name of names) {
      const root = await host();
      await counter(root);
      await rm(join(root, name), { recursive: true });
      await expect(provisionWorkerGenerations(root, installation)).rejects.toThrow("lost");
    }
    await expect(provisionWorkerGenerations(await host(), randomUUID())).rejects.toThrow();
  });
});

describe("primary attachment and effect fence", { timeout: 15_000 }, () => {
  it("reattaches an equal generation and rejects a lower generation after supersession", async () => {
    const root = await host();
    const fixture = await kernel();
    const old = await driver(fixture, await counter(root));
    const reattached = await old.manager.attach(swarmId, 1);
    expect(reattached.driverEpoch).toBe(2);
    expect(old.attachment.signal.aborted).toBe(true);
    const { leases: [lease] } = await reattached.request("driver.lease", {});
    const newer = await driver(fixture, await counter(root));
    expect(newer.attachment.driverEpoch).toBe(3);
    await expect(reattached.request("driver.report", {
      delivery_id: deliveryId, lease_epoch: lease.lease_epoch, outcome: { kind: "handed_off" },
    })).rejects.toMatchObject({ reason: "epoch_advanced" });
    await expect(old.manager.attach(swarmId, 1)).rejects.toMatchObject({ reason: "stale_worker" });
    const count = fixture.operations.length;
    await expect(old.manager.attach(swarmId, 1)).rejects.toMatchObject({ reason: "stale_worker" });
    expect(fixture.operations).toHaveLength(count);
    expect(new Set(fixture.operations).size).toBe(count);
  });

  it("invalidates exact socket contexts on close and accepts fresh attach during draining_out", async () => {
    const x = await gateFixture();
    x.fixture.peer.received[0].socket.destroy();
    await x.fixture.peer.received[0].closed;
    await expect.poll(() => x.attachment.signal.aborted).toBe(true);
    await expect(x.attachment.request("driver.lease", {})).rejects.toMatchObject({ reason: "disconnected" });
    expect(x.fixture.peer.received).toHaveLength(1);
    x.fixture.draining();
    const next = await x.manager.attach(swarmId, 1);
    expect(next.driverEpoch).toBe(2);
    expect(next.worker).toBe(x.attachment.worker);
    expect(() => next.assertClaim(x.lease, x.claim)).toThrow();
    await expect(next.checkAuthority(1)).rejects.toMatchObject({ reason: "authority_changed" });
    x.fixture.downgrade();
    await expect(next.checkAuthority(1)).rejects.toMatchObject({ reason: "epoch_advanced" });
  });

  it("maps both attached-only refusal reasons to local invalidation", async () => {
    const fixture = await kernel();
    const root = await host();
    const unattached = fixture.peer.client({ versions: ["0.3"] });
    const socket = await unattached.openV03();
    await expect(socket.request("driver.lease", {})).rejects.toMatchObject({ reason: "not_attached" });
    const old = await driver(fixture, await counter(root));
    await driver(fixture, await counter(root));
    await expect(old.attachment.request("driver.lease", {})).rejects.toMatchObject({ reason: "attachment_revoked" });
    expect(old.attachment.signal.aborted).toBe(true);
  });

  it("keeps the permit through the durable outcome and report, with a reentrant read of the reservation", async () => {
    const x = await gateFixture();
    const reporting = deferred();
    const finish = deferred();
    let entered = false;
    const effect = x.gate.run({
      ...x, isCurrent: () => true,
      invoke: async () => {
        expect(await x.gate.pending(x.fence)).toMatchObject({
          status: "may_have_run", operationId: "effect-1", leaseEpoch: x.claim.leaseEpoch,
        });
        return { outcome: "accepted", evidence: "native-receipt", value: "done" };
      },
      report: async (result, attachment) => {
        const evidence = (await readdir(x.fence.directory)).find(name => /^effect-/.test(name))!;
        expect(JSON.parse(await readFile(join(x.fence.directory, evidence), "utf8"))).toMatchObject({ result: { outcome: result.outcome } });
        reporting.resolve();
        await finish.promise;
        await attachment.request("driver.report", { delivery_id: deliveryId, lease_epoch: x.claim.leaseEpoch, outcome: { kind: "handed_off" } });
      },
    });
    await Promise.race([reporting.promise, effect]);
    const waiting = x.gate.withSwarms([swarmId], async () => { entered = true; });
    expect(entered).toBe(false);
    finish.resolve();
    await expect(effect).resolves.toBe("done");
    await waiting;
    expect(entered).toBe(true);
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    const { leases: [lease] } = await x.attachment.request("driver.lease", {});
    await expect(new EffectGate(now).run({
      ...x, lease, claim: { ...x.claim, leaseEpoch: lease.lease_epoch }, isCurrent: () => true,
      invoke: async () => { throw new Error("must not repeat a recorded effect"); }, report: async () => {},
    })).rejects.toMatchObject({ reason: "operation_already_recorded" });
  });

  it("keeps the may-have-run evidence on disconnect during a Paseo request and blocks the replacement worker", async () => {
    const x = await gateFixture();
    const invoked = deferred();
    const finish = deferred();
    const effect = x.gate.run({
      ...x, isCurrent: () => true,
      invoke: async () => {
        invoked.resolve();
        await finish.promise;
        return { outcome: "accepted", evidence: "known-native-result", value: null };
      },
      report: async () => { throw new Error("Disconnected worker must not report"); },
    });
    const failure = expect(effect).rejects.toMatchObject({ reason: "disconnected" });
    await Promise.race([invoked.promise, effect]);
    x.client.close();
    finish.resolve();
    await failure;
    expect(await new EffectGate(now).pending(x.fence)).toMatchObject({ claimId: deliveryId });
    const next = await driver(x.fixture, await counter(x.root));
    const { leases: [lease] } = await next.attachment.request("driver.lease", {});
    await expect(new EffectGate(now).run({
      ...x, attachment: next.attachment, lease, claim: { ...x.claim, leaseEpoch: lease.lease_epoch },
      isCurrent: () => true, invoke: async () => { throw new Error("must not invoke"); }, report: async () => {},
    })).rejects.toMatchObject({ reason: "unresolved_effect" });
  });

  it("rechecks an invalidated claim and refuses blocked, stale or revoked effects before native I/O", async () => {
    const x = await gateFixture();
    const never = async () => { throw new Error("must not invoke"); };
    await expect(x.gate.run({
      ...x, claim: { ...x.claim, expectedBinding: sessionBindingKey({ session_id: sessionId, epoch: 2 }) },
      isCurrent: () => true, invoke: never, report: never,
    })).rejects.toMatchObject({ reason: "claim_changed" });
    let calls = 0;
    await expect(x.gate.run({
      ...x, isCurrent: () => ++calls === 1, invoke: never, report: never,
    })).rejects.toMatchObject({ reason: "claim_changed" });
    expect(await x.gate.pending(x.fence)).toBeUndefined();

    await x.fence.advance(1, {
      phase: "requested", operatorId,
      plan: { operationId: "switch-1", target: "shadow", approvalExpiresAt: Date.now() + 5000, expected: baseline,
        paramsDigest: "sha256:" + "a".repeat(64), policyDigest: "sha256:" + "a".repeat(64),
        lineageDigest: "sha256:" + "a".repeat(64), differencesDigest: "sha256:" + "a".repeat(64) },
    });
    await expect(x.gate.run({ ...x, isCurrent: () => true, invoke: never, report: never })).rejects.toMatchObject({ reason: "fence_changed" });
    await x.fence.advance(2, { phase: "cancel_preflight", operatorId });
    x.client.close();
    await expect(x.gate.run({ ...x, isCurrent: () => true, invoke: never, report: never })).rejects.toMatchObject({ reason: "disconnected" });
  });

  it("orders multi-Swarm gates by stable key even when called in reverse order", async () => {
    const gate = new EffectGate();
    const trace: string[] = [];
    const first = deferred();
    const left = gate.withSwarms(["B", "A", "A"], async () => {
      trace.push("first");
      await first.promise;
      trace.push("released");
    });
    const right = gate.withSwarms(["A", "B"], async () => { trace.push("second"); });
    await expect.poll(() => trace).toEqual(["first"]);
    first.resolve();
    await Promise.all([left, right]);
    expect(trace).toEqual(["first", "released", "second"]);
  });

  it("requires explicit 0.3 for the socket-bound API", async () => {
    const fixture = await kernel();
    await expect(fixture.peer.client().openV03()).rejects.toMatchObject({ code: "unsupported_version" } satisfies Partial<KernelClientError>);
    expect(fixture.peer.received).toHaveLength(0);
  });
});
