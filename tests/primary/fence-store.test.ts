import { mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { enrolmentDigest } from "../../server/primary/enrolment";
import { FenceStore, type FencePlan, type FenceRevisions } from "../../server/primary/fence-store";
import type { ControlSnapshot } from "../../server/shadow/control-store";
import { enrolmentFixture, operatorId } from "./enrolment-fixture";
import { fakeKernel, nodeId, signedHello, suffix, swarmId } from "../kernel-client/fake-kernel";

const paths: string[] = [];
afterEach(async () => {
  for (const path of paths.splice(0)) await rm(path, { recursive: true, force: true });
});
const digest = "sha256:" + "a".repeat(64);
const differentDigest = "sha256:" + "b".repeat(64);
const operationId = "original-switch";
const transitionId = "trn_" + suffix;
const revisions = { control: 1, mode: 0, driver: 0, worker: 0, placement: 0, policy: 1, lineage: 0 };
const plan: FencePlan = {
  operationId, paramsDigest: digest, target: "kernel_primary", approvalExpiresAt: 2000, expected: revisions,
  policyDigest: digest, lineageDigest: digest, differencesDigest: digest,
};
const barrier = { closedAt: 100, deadline: 500 };
const settlement = { manifestDigest: digest, quiescenceProof: digest, dispositions: [] };
const result = { mode_revision: 1, policy_revision: 2, lineage_revision: 1, driver_epoch: 1, sessions: [], settled: [] };

async function fixture(live: FenceRevisions = revisions) {
  const home = await mkdtemp(join(tmpdir(), "primary-fence-"));
  paths.push(home);
  let committed = false;
  let paramsDigest = digest;
  const nextResult = { ...result, mode_revision: live.mode + 1, driver_epoch: live.driver + 1,
    lineage_revision: live.lineage + 1, policy_revision: live.policy + 1 };
  let committedResult = nextResult;
  let time = 101;
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(request, connection) {
      connection.reply({ id: request.id, result: signedHello(request.params as Parameters<typeof signedHello>[0], { version: "0.3" }) });
    },
    request(request, connection) {
      if (request.method === "operation.lookup") {
        connection.reply({ id: request.id, result: committed ?
          { status: "committed", params_digest: paramsDigest, result: committedResult } : { status: "absent" } });
        return;
      }
      if (request.method === "swarm.mode.get") {
        connection.reply({ id: request.id, result: {
          record: {
            authority: committed ? "kernel" : "native", native_mode: "off", mode_revision: committed ? committedResult.mode_revision : live.mode,
            driver_epoch: committed ? committedResult.driver_epoch : live.driver,
            worker_generation: live.worker, placement_revision: committed ? live.placement + 1 : live.placement,
          },
          policy_revision: committed ? committedResult.policy_revision : live.policy,
          lineage_revision: committed ? committedResult.lineage_revision : live.lineage,
          ...(committed && { last_transition: {
            transition_id: transitionId, operation_id: operationId, from: "native", to: "kernel",
            phase: "committed", started_at_ms: 100, drain_deadline_ms: 500, committed_at_ms: 102,
          } }),
        } });
        return;
      }
      throw new Error(`Unexpected fixture request ${request.method}`);
    },
  });
  const scope = { installation: "88be64d9-e186-452b-a00f-983638e3c88e", projectRef: "project",
    swarmId, nodeId, kernelHome: peer.home };
  const enrolment = enrolmentFixture(scope);
  let lost = false;
  const control = (): ControlSnapshot => lost ? { state: "off" } : enrolment.control();
  const store = () => new FenceStore(home, scope, control, () => time);
  const fence = store();
  const client = peer.client({ role: "operator", versions: ["0.3"] });
  const connection = await client.openV03();

  async function awaitReceipt(fence: FenceStore, reviewed = plan) {
    await fence.initialize("shadow", revisions);
    await fence.advance(1, { phase: "requested", operatorId, plan: reviewed });
    await fence.advance(2, { phase: "blocking", barrier });
    await fence.advance(3, { phase: "settling", settlement });
    return fence.advance(4, { phase: "awaiting_receipt" });
  }

  return {
    peer, client, connection, scope, home, enrolment, fence, store, control, awaitReceipt,
    commit(value = digest, patch: Partial<typeof result> = {}) {
      committed = true;
      paramsDigest = value;
      committedResult = { ...nextResult, ...patch };
    },
    expire() { time = 2001; },
    loseControl() { lost = true; },
  };
}

// Recovery advances real checkpoints with file and directory fsyncs.
describe("durable local primary fence", { timeout: 15_000 }, () => {
  it("preserves stable mode after cancelled preflight and refuses reusing the operation", async () => {
    const x = await fixture();
    await x.fence.initialize("shadow", revisions);
    expect(await x.fence.recover(x.connection)).toMatchObject({ state: "stable", record: { mode: "shadow" } });
    await expect(x.fence.advance(1, { phase: "blocking", barrier })).rejects.toThrow("cannot advance");
    await x.fence.advance(1, { phase: "requested", operatorId, plan });
    const cancelled = await x.fence.advance(2, { phase: "cancel_preflight", operatorId });
    await expect(x.fence.advance(3, { phase: "requested", operatorId, plan })).rejects.toThrow("cannot advance");
    await expect(x.fence.advance(3, { phase: "released" })).rejects.toMatchObject({ reason: "release_pending" });
    if (cancelled.phase !== "stable" || !cancelled.release) throw new Error("The cancelled fence declared no release.");
    await x.enrolment.ports.writer.publish(cancelled.binding!.key, cancelled.release);
    await x.fence.advance(3, { phase: "released" });
    // The next attempt protects the row again, but it cannot reuse the operation.
    x.enrolment.edit(row => { row.primaryFence = true; row.modeRevision++; });
    const next = { ...plan, expected: { ...revisions, control: x.enrolment.revision() } };
    await expect(x.fence.advance(4, { phase: "requested", operatorId, plan: next })).rejects.toThrow("already used");
    expect(await x.fence.read()).toMatchObject({ revision: 4, phase: "stable", mode: "shadow" });
    expect((await stat(x.fence.directory)).mode & 0o777).toBe(0o700);
    for (const name of await readdir(x.fence.directory)) {
      expect((await stat(join(x.fence.directory, name))).mode & 0o777).toBe(0o600);
    }
  });

  const advanced = { ...revisions, driver: 3, worker: 2, policy: 4, lineage: 5 };

  it("cancels an advanced plan without publishing its reviewed revisions", async () => {
    const x = await fixture(advanced);
    const stable = await x.fence.initialize("shadow", revisions);
    const requested = await x.fence.advance(stable.revision, { phase: "requested", operatorId, plan: { ...plan, expected: advanced } });
    expect(requested).toMatchObject({ revisions, plan: { expected: advanced } });
    await expect(x.store().recover(x.connection)).resolves.toEqual({ state: "blocked", reason: "settlement_required" });
    const cancelled = await x.fence.advance(requested.revision, { phase: "cancel_preflight", operatorId });
    const row = x.enrolment.row();
    const { primaryFence: _flag, ...released } = row;
    const reviewed = enrolmentDigest(x.scope.installation, row);
    expect(cancelled).toEqual({ ...stable, revision: requested.revision + 1,
      binding: { version: 1, key: row.key, operatorId, digest: reviewed },
      release: { operationId: expect.any(String), change: { primaryFence: false }, modeRevision: row.modeRevision + 1,
        from: reviewed, to: enrolmentDigest(x.scope.installation, { ...released, modeRevision: row.modeRevision + 1 }) },
    });
    await expect(x.store().recover(x.connection)).resolves.toEqual({ state: "stable", record: cancelled });
  });

  it("recovers against the advanced review and publishes only the reconciled receipt revisions", async () => {
    const x = await fixture(advanced);
    const awaiting = await x.awaitReceipt(x.fence, { ...plan, expected: advanced });
    expect(awaiting).toMatchObject({ revisions, plan: { expected: advanced } });
    await expect(x.store().recover(x.connection)).resolves.toEqual({ state: "resume", operationId });
    await expect(x.store().read()).resolves.toEqual(awaiting);
    x.commit();
    const verified = await x.store().recover(x.connection);
    expect(verified.state).toBe("reconciling");
    if (verified.state !== "reconciling") throw new Error("The stored receipt was not verified.");
    await expect(x.store().finish(verified.record.revision, x.connection, async () => false))
      .rejects.toThrow("has not been reconciled");
    await expect(x.store().read()).resolves.toEqual(verified.record);
    await expect(x.store().finish(verified.record.revision, x.connection, async () => true)).resolves.toMatchObject({
      mode: "kernel_primary", phase: "stable",
      revisions: { ...advanced, mode: 1, placement: 1, driver: 4, policy: 5, lineage: 6 },
    });
  });

  it.each([
    ["driver epoch", { driver_epoch: advanced.driver }],
    ["policy revision", { policy_revision: advanced.policy - 1 }],
    ["lineage revision", { lineage_revision: advanced.lineage - 1 }],
  ] satisfies [string, Partial<typeof result>][])(
    "refuses a commit receipt that does not advance or preserve the reviewed %s", async (_label, patch) => {
      const x = await fixture(advanced);
      const awaiting = await x.awaitReceipt(x.fence, { ...plan, expected: advanced });
      x.commit(digest, patch);
      await expect(x.store().recover(x.connection)).resolves.toEqual({ state: "blocked", reason: "conflict" });
      await expect(x.store().read()).resolves.toEqual(awaiting);
    },
  );

  it("uses CAS across independent store instances", async () => {
    const x = await fixture();
    await x.fence.initialize("shadow", revisions);
    const changes = await Promise.allSettled([
      x.fence.advance(1, { phase: "requested", operatorId, plan }),
      x.store().advance(1, { phase: "requested", operatorId, plan: { ...plan, operationId: "another-operation" } }),
    ]);
    expect(changes.map(item => item.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await x.store().read()).toMatchObject({ revision: 2, phase: "requested" });
  });

  it("preserves a closed fence after a crash before kernel commit and never retries automatically", async () => {
    const x = await fixture();
    await x.awaitReceipt(x.fence);
    expect(await x.store().recover(x.connection)).toEqual({ state: "resume", operationId });
    x.expire();
    expect(await x.store().recover(x.connection)).toEqual({ state: "approval_required", operationId });
    expect(await x.store().read()).toMatchObject({ phase: "awaiting_receipt", mode: "shadow" });
    const frames = x.peer.received[0].frames.slice(2);
    expect(frames.map(frame => frame.method)).toEqual(["swarm.mode.get", "operation.lookup", "swarm.mode.get", "operation.lookup"]);
    for (const query of frames.filter(frame => frame.method === "operation.lookup")) {
      expect(query.params).toEqual({ method: "swarm.mode.commit", operation_id: operationId });
    }
  });

  it("keeps the barrier closed when a worker restarts before settlement", async () => {
    const x = await fixture();
    await x.fence.initialize("shadow", revisions);
    await x.fence.advance(1, { phase: "requested", operatorId, plan });
    await x.fence.advance(2, { phase: "blocking", barrier });
    expect(await x.store().recover(x.connection)).toEqual({ state: "blocked", reason: "settlement_required" });
    expect(await x.store().read()).toMatchObject({ phase: "blocking", barrier });
    expect(x.peer.received[0].frames.slice(2).map(frame => frame.method)).toEqual(["swarm.mode.get"]);
  });

  it("requires the exact saved plan digest to recover a legacy awaiting checkpoint without commitRequest", async () => {
    const x = await fixture();
    const awaiting = await x.awaitReceipt(x.fence);
    expect(awaiting).not.toHaveProperty("commitRequest");
    const current = join(x.fence.directory, "current.json");
    const original = await readFile(current);

    x.commit(differentDigest);
    await expect(x.store().recover(x.connection)).resolves.toEqual({ state: "blocked", reason: "conflict" });
    expect(await readFile(current)).toEqual(original);

    x.commit(plan.paramsDigest);
    await expect(x.store().recover(x.connection)).resolves.toMatchObject({
      state: "reconciling", record: { revision: awaiting.revision + 1, receipt: { result } },
    });
    expect(x.peer.received[0].frames.slice(2).map(frame => frame.method)).toEqual([
      "swarm.mode.get", "operation.lookup", "swarm.mode.get", "operation.lookup",
    ]);
  });

  it("recovers the original receipt, preserves reconciliation progress and publishes only after verification", async () => {
    const x = await fixture();
    await x.awaitReceipt(x.fence);
    x.commit();
    const recovered = await x.store().recover(x.connection);
    expect(recovered).toMatchObject({ state: "reconciling", record: { revision: 6, receipt: { result }, reconciled: [] } });
    await x.store().advance(6, { phase: "reconciling", reconciled: ["native-mirror"] });
    expect(await x.store().recover(x.connection)).toMatchObject({
      state: "reconciling", record: { revision: 7, mode: "shadow", reconciled: ["native-mirror"] },
    });
    await expect(x.store().finish(7, x.connection, async () => false)).rejects.toThrow("not been reconciled");
    await expect(x.store().finish(7, x.connection, async current => current.reconciled.includes("native-mirror"))).resolves.toMatchObject({
      revision: 8, phase: "stable", mode: "kernel_primary", revisions: { mode: 1, placement: 1, policy: 2 },
    });
    expect(x.peer.received[0].frames.find(frame => frame.method === "swarm.mode.commit" || frame.method === "swarm.register")).toBeUndefined();
  });

  it("blocks a mismatched committed fingerprint and an unavailable kernel", async () => {
    const x = await fixture();
    await x.awaitReceipt(x.fence);
    x.commit(differentDigest);
    expect(await x.store().recover(x.connection)).toEqual({ state: "blocked", reason: "conflict" });
    x.client.close();
    expect(await x.store().recover(x.connection)).toEqual({ state: "blocked", reason: "unavailable" });
    expect(await x.fence.read()).toMatchObject({ phase: "awaiting_receipt", mode: "shadow" });
  });

  it("repairs a corrupt or rolled-back snapshot only to a verified, still-blocked checkpoint", async () => {
    const x = await fixture();
    await x.awaitReceipt(x.fence);
    const current = join(x.fence.directory, "current.json");
    await writeFile(current, "{bad");
    await expect(x.store().read()).rejects.toThrow("corrupt");
    expect(await x.store().recover(x.connection)).toEqual({ state: "blocked", reason: "conflict" });
    await writeFile(current, await readFile(join(x.fence.directory, "1.checkpoint")));
    await expect(x.store().read()).rejects.toThrow("rolled back");
    await unlink(current);
    x.commit();
    expect(await x.store().recover(x.connection)).toMatchObject({ state: "reconciling", record: { phase: "reconciling", mode: "shadow" } });
    expect(await x.store().read()).toMatchObject({ revision: 6, phase: "reconciling" });
  });

  it("leaves a lost or foreign control record blocked and never registers a replacement", async () => {
    const x = await fixture();
    await x.awaitReceipt(x.fence);
    await expect(new FenceStore(x.home, { ...x.scope, projectRef: "foreign" }, x.control).read()).rejects.toThrow("replaced");
    const other = new FenceStore(x.home, { ...x.scope, nodeId: "node_1123456789ABCDEFGHJKMNPQRS" }, x.control);
    expect(await other.recover(x.connection)).toEqual({ state: "blocked", reason: "unavailable" });
    await rm(x.fence.directory, { recursive: true });
    expect(await x.store().recover(x.connection)).toEqual({ state: "blocked", reason: "lost_local_records" });
    x.client.close();
    expect(await x.store().recover(x.connection)).toEqual({ state: "blocked", reason: "unavailable" });
    expect(x.peer.received[0].frames.map(frame => frame.method)).toEqual(["hello", "auth"]);
  });

  it("blocks a previously provisioned scope if its control marker and index disappear", async () => {
    const x = await fixture();
    await x.awaitReceipt(x.fence);
    x.commit();
    x.loseControl();
    await expect(x.store().read()).rejects.toThrow("control installation");
    expect(await x.store().recover(x.connection)).toEqual({ state: "blocked", reason: "lost_local_records" });
    expect(x.peer.received[0].frames.map(frame => frame.method)).toEqual(["hello", "auth"]);
  });
});
