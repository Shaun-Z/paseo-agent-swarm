import { mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FenceStore, type FencePlan } from "../../server/primary/fence-store";
import type { ControlSnapshot } from "../../server/shadow/control-store";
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

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "primary-fence-"));
  paths.push(home);
  let committed = false;
  let paramsDigest = digest;
  let time = 101;
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(request, connection) {
      connection.reply({ id: request.id, result: signedHello(request.params as Parameters<typeof signedHello>[0], { version: "0.3" }) });
    },
    request(request, connection) {
      if (request.method === "operation.lookup") {
        connection.reply({ id: request.id, result: committed ?
          { status: "committed", params_digest: paramsDigest, result } : { status: "absent" } });
        return;
      }
      if (request.method === "swarm.mode.get") {
        connection.reply({ id: request.id, result: {
          record: {
            authority: committed ? "kernel" : "native", native_mode: "off", mode_revision: committed ? 1 : 0,
            driver_epoch: committed ? 1 : 0, worker_generation: 0, placement_revision: committed ? 1 : 0,
          },
          policy_revision: committed ? 2 : 1, lineage_revision: committed ? 1 : 0,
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
  let currentControl: ControlSnapshot = { state: "ready", index: {
    format: 1, installation: scope.installation, operationId: scope.installation, revision: 1,
    changedAt: 0, action: "fixture", enrolments: [],
  } };
  const control = () => currentControl;
  const store = () => new FenceStore(home, scope, control, () => time);
  const fence = store();
  const client = peer.client({ role: "operator", versions: ["0.3"] });
  const connection = await client.openV03();

  async function awaitReceipt(fence: FenceStore) {
    await fence.initialize("shadow", revisions);
    await fence.advance(1, { phase: "requested", plan });
    await fence.advance(2, { phase: "blocking", barrier });
    await fence.advance(3, { phase: "settling", settlement });
    return fence.advance(4, { phase: "awaiting_receipt" });
  }

  return {
    peer, client, connection, scope, home, fence, store, control, awaitReceipt,
    commit(value = digest) { committed = true; paramsDigest = value; },
    expire() { time = 2001; },
    loseControl() { currentControl = { state: "off" }; },
  };
}

// Recovery advances real checkpoints with file and directory fsyncs.
describe("durable local primary fence", { timeout: 15_000 }, () => {
  it("preserves stable mode after cancelled preflight and refuses reusing the operation", async () => {
    const x = await fixture();
    await x.fence.initialize("shadow", revisions);
    expect(await x.fence.recover(x.connection)).toMatchObject({ state: "stable", record: { mode: "shadow" } });
    await expect(x.fence.advance(1, { phase: "blocking", barrier })).rejects.toThrow("cannot advance");
    await x.fence.advance(1, { phase: "requested", plan });
    await x.fence.advance(2, { phase: "cancel_preflight" });
    await expect(x.fence.advance(3, { phase: "requested", plan })).rejects.toThrow("already used");
    expect(await x.fence.read()).toMatchObject({ revision: 3, phase: "stable", mode: "shadow" });
    expect((await stat(x.fence.directory)).mode & 0o777).toBe(0o700);
    for (const name of await readdir(x.fence.directory)) {
      expect((await stat(join(x.fence.directory, name))).mode & 0o777).toBe(0o600);
    }
  });

  it("uses CAS across independent store instances", async () => {
    const x = await fixture();
    await x.fence.initialize("shadow", revisions);
    const changes = await Promise.allSettled([
      x.fence.advance(1, { phase: "requested", plan }),
      x.store().advance(1, { phase: "requested", plan: { ...plan, operationId: "another-operation" } }),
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
    await x.fence.advance(1, { phase: "requested", plan });
    await x.fence.advance(2, { phase: "blocking", barrier });
    expect(await x.store().recover(x.connection)).toEqual({ state: "blocked", reason: "settlement_required" });
    expect(await x.store().read()).toMatchObject({ phase: "blocking", barrier });
    expect(x.peer.received[0].frames.slice(2).map(frame => frame.method)).toEqual(["swarm.mode.get"]);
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
