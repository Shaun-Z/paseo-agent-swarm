import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { KernelV03Params, KernelV03Result } from "../../server/kernel-client";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { AttachmentManager, type DriverAttachment } from "../../server/primary/attachment";
import { contentDigest } from "../../server/primary/content-bundles";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore, type FencePlan, type FenceRevisions } from "../../server/primary/fence-store";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { hostClock, readPendingNativeTransition, settlementManifestDigest, type SettlementItem } from "../../server/primary/settlement";
import { continueNextSession } from "../../server/primary/session-continue";
import { PrimaryTransition, transitionCommitPlanDigest } from "../../server/primary/transition";
import { hold } from "../fixtures/async";
import { deliveryId, fakeKernel, nodeId, signedHello, suffix, swarmId, type RequestFrame } from "../kernel-client/fake-kernel";
import { defaultSpawnPolicy, enrolmentFixture, fixtureDefinition } from "./enrolment-fixture";

const installation = "88be64d9-e186-452b-a00f-983638e3c88e";
const transitionId = "trn_" + suffix;
const operationId = "reviewed-cutover";
const digest = "sha256:" + "a".repeat(64);
const swarm = { swarm_id: swarmId };
const revisions = { control: 1, mode: 0, driver: 0, worker: 0, placement: 0, policy: 1, lineage: 0 };
const commit = { operation_id: operationId, bindings: [] };
const nativeItem: SettlementItem = { item_ref: deliveryId, kind: "message", state: "accepted", originalId: "old-accepted",
  requestKey: "old-key", workspaceRef: "workspace", sourceRevision: 1, evidence: "native-handoff" };

const continues = vi.hoisted(() => ({ next: async (): Promise<boolean> => false }));
vi.mock("../../server/member-continue", async original => ({ ...await original<object>(), continueDue: async () => true, continueNext: () => continues.next() }));

const placement = { project_ref: "project", workspace_ref: "workspace" };

async function fixture(fromKernel = false) {
  const stableRevisions = fromKernel ? { control: 1, mode: 3, placement: 2, driver: 4, worker: 1, policy: 5, lineage: 6 } : revisions;
  let live = { ...stableRevisions };
  const root = await mkdtemp(join(tmpdir(), "primary-planner-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const sample = hostClock().sample();
  const barrier = { closedAt: sample.wallMs, deadline: sample.wallMs + 60_000 };
  const begin: KernelV03Params<"swarm.mode.begin"> = {
    ...swarm, operation_id: operationId, to: "kernel", expected_mode_revision: 0, expected_policy_revision: 1,
    expected_placement_revision: 0, expected_lineage_revision: 0, expected_driver_epoch: 0, drain_timeout_ms: 60_000,
    host: { control_revision: 1, worker_ref: "test-driver", barrier: { closed_at_ms: sample.wallMs, workers_quiesced: true } },
    manifest_count: 1, manifest_digest: settlementManifestDigest([nativeItem]), drivers: [], import: [],
    parentless_generated: [], placement,
    confirmed_differences: [], resulting_policy_digest: digest, last_native_seq: 7,
  };
  const owner = {
    transition_id: transitionId, operation_id: operationId, from: "native", to: "kernel",
    started_at_ms: sample.wallMs, drain_deadline_ms: barrier.deadline, auth_method: "token+passphrase",
  } as const;
  const result = { mode_revision: 1, policy_revision: 2, lineage_revision: 1, driver_epoch: 1, sessions: [], settled: [] };
  const rows: KernelV03Params<"swarm.mode.settle">["items"] = [];
  const requests: RequestFrame[] = [];
  let failure: "plan" | "begin" | "settle" | "commit" | "receipt" | undefined;
  let state: "stable" | "fencing_in" | "committed" = "stable";
  let receipt: KernelV03Result<"operation.lookup"> = { status: "absent" };
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(frame, connection) {
      connection.reply({ id: frame.id, result: signedHello(frame.params as Parameters<typeof signedHello>[0], { version: "0.3" }) });
    },
    request(frame, connection) {
      requests.push(frame);
      const reply = (value: object) => connection.reply({ id: frame.id, result: value });
      const error = (code: string, reason?: string) => connection.reply({ id: frame.id, error: {
        code, message: "Fixture refusal", ...(reason && { data: { reason } }),
      } });
      switch (frame.method) {
        case "swarm.mode.get": {
          if (failure === "plan") return connection.socket.destroy();
          const committed = state === "committed";
          return reply({
            record: { authority: committed || fromKernel ? "kernel" : "native", native_mode: "shadow", mode_revision: committed ? 1 : live.mode,
              driver_epoch: committed ? 1 : live.driver, worker_generation: live.worker, placement_revision: committed ? 1 : live.placement,
              ...((committed || fromKernel) && { placement }),
              ...(state === "fencing_in" && { transition: { ...owner, phase: "fencing_in" } }) },
            policy_revision: committed ? 2 : live.policy, lineage_revision: committed ? 1 : live.lineage,
            ...(committed && { last_transition: { ...owner, phase: "committed", committed_at_ms: sample.wallMs + 1 } }),
          });
        }
        case "swarm.mode.begin":
          if (failure === "begin") return error("forbidden", "approval_required");
          state = "fencing_in";
          return reply({ transition_id: transitionId, phase: state, drain_deadline_ms: barrier.deadline,
            driver_epoch: 0, manifest_count: begin.manifest_count, manifest_digest: begin.manifest_digest });
        case "swarm.mode.settle": {
          if (failure === "settle") return error("internal");
          rows.push(...(frame.params as KernelV03Params<"swarm.mode.settle">).items);
          return reply({ recorded: rows.length, duplicates: 0, total: rows.length });
        }
        case "swarm.mode.commit":
          state = "committed";
          receipt = { status: "committed", result, params_digest: contentDigest(serializeObject({
            method: frame.method, params: frame.params,
          }, FRAME_MAX, true)) };
          if (failure === "commit") return connection.socket.destroy();
          return reply(result);
        case "operation.lookup":
          return reply(failure === "receipt" ? { ...receipt, params_digest: digest } : receipt);
        case "policy.get":
          return reply({ revision: live.policy, digest: fromKernel ? digest : contentDigest(fixtureDefinition), policy_digest: digest, committed_at_ms: 1, policy: {
            format: 1, orchestrator_member_id: "lead", roles: [{ role_id: "lead" }],
            members: [{ member_id: "lead", role_id: "lead", provider: "codex" }], concurrency: { per_provider: {}, expiry_minutes: 60 }, spawn_policy: defaultSpawnPolicy,
          } });
        case "driver.attach":
          if (fromKernel) {
            live.driver++;
            live.worker = Number(frame.params.worker_generation);
          }
          return reply({ mode_revision: live.mode, driver_epoch: live.driver });
        default: throw new Error(`Unexpected request ${frame.method}`);
      }
    },
  });
  const scope = { installation, swarmId, nodeId, projectRef: "project", kernelHome: peer.home };
  const enrolment = enrolmentFixture(scope);
  const { control } = enrolment;
  await initializeWorkerGenerations(root, installation);
  const worker = (await WorkerGeneration.start(root, control()))!;
  const fence = new FenceStore(root, scope, control);
  const stable = await fence.initialize(fromKernel ? "kernel_primary" : "shadow", stableRevisions);
  const gate = new EffectGate(Date.now, worker);
  let quiet = true;
  const planner = new PrimaryTransition(fence, gate, () => quiet, enrolment.ports);
  const plan: FencePlan = {
    operationId, target: fromKernel ? "shadow" : "kernel_primary", expected: stableRevisions, approvalExpiresAt: barrier.deadline,
    paramsDigest: transitionCommitPlanDigest(fromKernel ? { operation_id: operationId } : commit), policyDigest: digest, lineageDigest: digest, differencesDigest: digest,
    ...(!fromKernel && { lastNativeSeq: 7 }),
  };
  return { enrolment, fence, gate, worker, peer, planner, plan, begin, barrier, sample, stable, requests, rows,
    operator: () => peer.client({ versions: ["0.3"], role: "operator" }).openV03(),
    setLive(patch: Partial<Omit<FenceRevisions, "control">>) { live = { ...live, ...patch }; },
    fail(next: typeof failure) { failure = next; },
    setQuiet(next: boolean) { quiet = next; } };
}

it("keeps admission closed across failed planning, begin, settlement and a lost commit reply", { timeout: 15_000 }, async () => {
  const x = await fixture();
  const methods = (method: string) => x.requests.filter(frame => frame.method === method);
  const native = { execute: vi.fn(async () => { throw new Error("Unexpected new native effect."); }),
    lookup: vi.fn(async () => { throw new Error("Unexpected lookup of an accepted item."); }) };
  const first = await x.operator();
  x.fail("plan");
  await expect(x.planner.plan(first, x.stable.revision, x.plan, x.barrier)).rejects.toMatchObject({ code: "protocol_error" });
  await expect(x.fence.read()).resolves.toEqual(x.stable);

  x.fail(undefined);
  const connection = await x.operator();
  const blocked = await x.planner.plan(connection, x.stable.revision, x.plan, x.barrier);
  expect(blocked).toMatchObject({ phase: "blocking", revision: 3, barrier: x.barrier, plan: x.plan });
  expect(await readdir(x.fence.directory)).toContain("2.checkpoint");
  await expect(x.planner.plan(connection, x.stable.revision, x.plan, x.barrier)).rejects.toMatchObject({ reason: "fence_changed" });

  // A Driver still holding its old route cannot admit new work after the barrier.
  const attachment = await new AttachmentManager(x.worker, nodeId, () => x.peer.client({ versions: ["0.3"] }).openV03())
    .attach(swarmId, 0);
  const invoke = vi.fn(async () => ({ outcome: "unknown" as const, value: null }));
  await expect(x.gate.run({
    fence: x.fence, attachment, lease: {} as Parameters<EffectGate["run"]>[0]["lease"],
    claim: { kind: "delivery", operationId: "late", requestKey: "late", claimId: deliveryId, leaseEpoch: 1,
      nativeHandle: "late-target", expectedBinding: "late-session", expiresAt: x.barrier.deadline, controlRevision: 1,
      placementRevision: 0, fenceRevision: blocked.revision },
    isCurrent: () => true, invoke, report: async () => {},
  })).rejects.toMatchObject({ reason: "fence_changed" });
  expect(invoke).not.toHaveBeenCalled();

  x.setQuiet(false);
  await expect(x.planner.begin(connection, blocked.revision, x.begin)).rejects.toMatchObject({ reason: "fence_changed" });
  expect(methods("swarm.mode.begin")).toHaveLength(0);
  x.setQuiet(true);
  x.fail("begin");
  await expect(x.planner.begin(connection, blocked.revision, x.begin)).rejects.toMatchObject({ code: "forbidden", reason: "approval_required" });
  await expect(x.fence.read()).resolves.toEqual(blocked);

  x.fail(undefined);
  const began = await x.planner.begin(connection, blocked.revision, x.begin);
  const settle = () => x.planner.settleNative(connection, blocked.revision, began, x.sample, [nativeItem], native, () => true, digest);
  x.fail("settle");
  await expect(settle()).rejects.toMatchObject({ code: "internal" });
  await expect(x.fence.read()).resolves.toEqual(blocked);
  expect(x.rows).toEqual([]);

  x.fail(undefined);
  const settling = await settle();
  expect(settling).toMatchObject({ phase: "settling", settlement: { manifestDigest: began.manifest_digest, quiescenceProof: digest,
    dispositions: [{ itemRef: deliveryId, kind: "message", disposition: "left_native" }] } });
  expect(x.rows).toEqual([{ item_ref: deliveryId, kind: "message", disposition: "left_native" }]);
  expect(native.execute).not.toHaveBeenCalled();
  expect(native.lookup).not.toHaveBeenCalled();

  const params = { ...commit, transition_id: transitionId };
  await expect(x.planner.commit(connection, settling.revision, { ...params, operation_id: "foreign" }))
    .rejects.toMatchObject({ reason: "fence_changed" });
  await expect(x.planner.commit(connection, settling.revision, { ...params, bindings: [{
    member_id: "lead", driver_id: "drv_" + suffix, binding: { kind: "paseo", agent_id: "unreviewed-target" },
  }] })).rejects.toMatchObject({ reason: "fence_changed" });
  await expect(x.fence.read()).resolves.toEqual(settling);
  expect(methods("swarm.mode.commit")).toHaveLength(0);
  x.fail("commit");
  await expect(x.planner.commit(connection, settling.revision, params)).rejects.toMatchObject({ code: "protocol_error" });
  const awaiting = await x.fence.read();
  expect(awaiting).toMatchObject({ phase: "awaiting_receipt", commitRequest: {
    transitionId, paramsDigest: contentDigest(serializeObject({ method: "swarm.mode.commit", params }, FRAME_MAX, true)),
  } });
  const resumed = await x.operator();
  x.fail("receipt");
  await expect(x.planner.recover(resumed)).resolves.toEqual({ state: "blocked", reason: "conflict" });
  await expect(x.fence.read()).resolves.toEqual(awaiting);
  x.fail(undefined);
  const recovered = await x.planner.recover(resumed);
  expect(recovered.state).toBe("reconciling");
  if (recovered.state !== "reconciling") throw new Error("The commit receipt was lost.");
  expect(recovered.record.receipt.authority.last_transition).toMatchObject({ transition_id: transitionId,
    auth_method: "token+passphrase", operation_id: operationId });
  await expect(readPendingNativeTransition(x.fence, resumed, recovered.record.revision))
    .rejects.toMatchObject({ reason: "fence_changed" });
  await expect(x.planner.finish(resumed, recovered.record.revision, async () => false)).rejects.toThrow("has not been reconciled");
  await expect(x.fence.read()).resolves.toEqual(recovered.record);
  await expect(x.planner.finish(resumed, recovered.record.revision, async () => true)).resolves.toMatchObject({
    phase: "stable", mode: "kernel_primary",
  });
  expect(methods("swarm.mode.commit")).toHaveLength(1);
  // Each begin first looks for its own receipt. The commit is looked up once per recovery.
  expect(methods("operation.lookup").map(frame => frame.params)).toEqual(
    ["swarm.mode.begin", "swarm.mode.begin", "swarm.mode.commit", "swarm.mode.commit"].map(method => ({ method, operation_id: operationId })),
  );
  expect(x.rows).toHaveLength(1);
});

it("plans a hand-back on the original fence after reattach advances the Driver epoch", { timeout: 15_000 }, async () => {
  const x = await fixture(true);
  const driver = new AttachmentManager(x.worker, nodeId, () => x.peer.client({ versions: ["0.3"] }).openV03());
  const attached = await driver.attach(swarmId, x.stable.revisions.mode);
  const reattached = await driver.attach(swarmId, x.stable.revisions.mode);
  expect(reattached.driverEpoch).toBeGreaterThan(attached.driverEpoch);
  const expected = { ...x.stable.revisions, driver: reattached.driverEpoch };
  await expect(x.planner.plan(await x.operator(), x.stable.revision, { ...x.plan, expected }, x.barrier))
    .resolves.toMatchObject({ phase: "blocking", revisions: x.stable.revisions, plan: { expected } });
});

it("does not begin a hand-back while a continue call holds the gate, and sends none after it has begun", { timeout: 15_000 }, async () => {
  const x = await fixture(true);
  const operator = await x.operator();
  const call = hold(), order: string[] = [];
  continues.next = async () => { call.markReached(); await call.wait; order.push("Paseo answered"); return true; };
  const attachment = { swarmId, availability: true } as DriverAttachment;
  const pass = () => continueNextSession({ fence: x.fence, gate: x.gate, scope: async () => ({}) } as never, attachment);
  const sending = pass();
  await call.reached;
  const planned = x.planner.plan(operator, x.stable.revision, x.plan, x.barrier).then(record => { order.push("hand-back"); return record; });
  // The last step of a switch takes the same gate.
  const committed = x.planner.commit(operator, x.stable.revision, { ...swarm, operation_id: operationId } as never).catch(error => { order.push("commit refused"); return error; });
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(order).toEqual([]);
  await expect(x.fence.read()).resolves.toEqual(x.stable);
  call.release();
  await expect(sending).resolves.toBe(true);
  await expect(planned).resolves.toMatchObject({ phase: "blocking" });
  await committed;
  expect(order).toEqual(["Paseo answered", "hand-back", "commit refused"]);
  expect(x.requests.map(frame => frame.method)).not.toContain("swarm.mode.commit");
  continues.next = async () => { throw new Error("Nothing may be sent now."); };
  await expect(pass()).resolves.toBe(false);
});

it.each(["worker", "policy", "lineage"] as const)(
  "plans with a higher reviewed %s revision only when the live authority matches", { timeout: 15_000 }, async field => {
    const x = await fixture(true);
    const operator = await x.operator();
    const expected = { ...x.stable.revisions, [field]: x.stable.revisions[field] + 1 };
    await expect(x.planner.plan(operator, x.stable.revision, { ...x.plan, expected }, x.barrier))
      .rejects.toMatchObject({ reason: "authority_changed" });
    x.setLive({ [field]: expected[field] });
    await expect(x.planner.plan(operator, x.stable.revision, { ...x.plan, expected }, x.barrier))
      .resolves.toMatchObject({ phase: "blocking", revisions: x.stable.revisions, plan: { expected } });
  },
);

it("plans against a newer live host control revision and refuses stale or future reviews", { timeout: 15_000 }, async () => {
  const x = await fixture(true);
  const operator = await x.operator();
  const current = x.stable.revisions.control + 1;
  x.enrolment.bump();
  await expect(x.planner.plan(operator, x.stable.revision, x.plan, x.barrier))
    .rejects.toThrow("The fence plan does not match the stable record.");
  await expect(x.planner.plan(operator, x.stable.revision, {
    ...x.plan, expected: { ...x.stable.revisions, control: current + 1 },
  }, x.barrier)).rejects.toThrow("The fence plan does not match the stable record.");
  await expect(x.fence.read()).resolves.toEqual(x.stable);
  const expected = { ...x.stable.revisions, control: current };
  await expect(x.planner.plan(operator, x.stable.revision, { ...x.plan, expected }, x.barrier))
    .resolves.toMatchObject({ phase: "blocking", revisions: x.stable.revisions, plan: { expected } });
});

it.each([
  ["driver", -1], ["worker", -1], ["policy", -1], ["lineage", -1],
  ["mode", -1], ["mode", 1], ["placement", -1], ["placement", 1],
] satisfies [Exclude<keyof FenceRevisions, "control">, number][])(
  "refuses a plan with %s revision delta %d against the stable fence", { timeout: 15_000 }, async (field, delta) => {
    const x = await fixture(true);
    const expected = { ...x.stable.revisions, [field]: x.stable.revisions[field] + delta };
    // Keep live authority aligned with the review so only the durable fence can refuse it.
    x.setLive({ [field]: expected[field] });
    const operator = await x.operator();
    await expect(x.planner.plan(operator, x.stable.revision, { ...x.plan, expected }, x.barrier))
      .rejects.toThrow("The fence plan does not match the stable record.");
    await expect(x.fence.read()).resolves.toEqual(x.stable);
    expect(x.requests.map(frame => frame.method)).toEqual(["swarm.mode.get", "policy.get"]);
  },
);

it("refuses a review one host revision below the stable fence because of the floor", { timeout: 15_000 }, async () => {
  const x = await fixture(true);
  const operator = await x.operator();
  const expected = { ...x.stable.revisions, control: x.stable.revisions.control - 1 };
  const plan = () => x.planner.plan(operator, x.stable.revision, { ...x.plan, expected }, x.barrier);
  // At the current revision the same plan fails the review comparison.
  await expect(plan()).rejects.toThrow("The fence plan does not match the stable record.");
  const sent = x.requests.length;
  const index = x.enrolment.index();
  x.enrolment.replace({ ...index, revision: expected.control });
  // The row is identical, so only the rolled-back host revision can refuse, also without in-memory evidence.
  await expect(plan()).rejects.toMatchObject({ reason: "fence_changed" });
  await expect(new FenceStore(x.fence.root, x.fence.scope, x.enrolment.control).read()).rejects.toMatchObject({ reason: "fence_changed" });
  expect(x.requests).toHaveLength(sent);
  x.enrolment.replace(index);
  await expect(x.fence.read()).resolves.toEqual(x.stable);
});
