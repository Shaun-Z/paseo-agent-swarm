// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/reset-wire.e2e.test.ts
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError, type KernelV03Connection, type KernelV03Method, type KernelV03Params } from "../../server/kernel-client";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { AttachmentManager } from "../../server/primary/attachment";
import { ContentBundles, contentDigest } from "../../server/primary/content-bundles";
import { offlineConsumerOperationId, type DowngradeRequest } from "../../server/primary/downgrade";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { IntentExecutor, type NativeIntentAdapter } from "../../server/primary/intent-executor";
import { PrimaryTransition, transitionCommitPlanDigest } from "../../server/primary/transition";
import { requestReset } from "../../server/primary/reset";
import { hostClock, settlementManifestDigest } from "../../server/primary/settlement";
import type { ControlSnapshot } from "../../server/shadow/control-store";
import { KernelHarness, resolveExecutable } from "../kernel-client/e2e-harness";
import { operatorPtySkipReason, runKernelPty } from "../kernel-client/operator-pty";

const exec = promisify(execFile);
const binary = resolveExecutable(process.env.SWARM_KERNEL_BIN);
const policy: KernelV03Params<"policy.commit">["policy"] = {
  format: 1,
  orchestrator_member_id: "lead",
  roles: [{ role_id: "member" }],
  members: [{ member_id: "lead", role_id: "member", provider: "claude" }],
  concurrency: { per_provider: {}, expiry_minutes: 30 },
};
const digest = "sha256:" + createHash("sha256").update(JSON.stringify(policy)).digest("hex");
const placement = { project_ref: "reset-wire-project", workspace_ref: "reset-wire-workspace" };
const approvalRequired = { code: "forbidden", reason: "approval_required" };

async function registerFixture() {
  if (!binary) throw new Error("Set SWARM_KERNEL_BIN to an executable swarm-kernel binary.");
  const home = await mkdtemp(join(await realpath("/tmp"), "reset-wire-"));
  const kernel = new KernelHarness(binary, home);
  onTestFinished(() => kernel.dispose(), 15_000);
  await kernel.prepare();

  const operatorCredential = await kernel.createOperator();
  const driverCredential = await kernel.createDriver(operatorCredential);
  await kernel.start();
  const openOperator = () => kernel.client("operator", operatorCredential.token, { versions: ["0.3"] }).openV03();
  const operator = await openOperator();
  const registration = await operator.request("swarm.register", {
    locator: "reset-wire-project", team_id: "reset-wire", operation_id: "reset-fixture-register",
    registration: { ...placement, team_title: "Reset fixture" },
  });
  expect(registration.created).toBe(true);
  const openDriver = () => kernel.client("driver", driverCredential.token, {
    versions: ["0.3"], capabilities: ["lifecycle"],
  });
  const driverClient = openDriver();
  const driver = await driverClient.openV03();
  return { binary, home, kernel, registration, operator, driver, driverClient, openDriver, openOperator,
    operatorId: operatorCredential.principalId, driverId: driverCredential.principalId };
}

async function baselineFixture() {
  const fixture = await registerFixture();
  const { operator, driver, registration } = fixture;
  const swarm = { swarm_id: registration.swarm_id };
  const baseline = await operator.request("policy.commit", {
    ...swarm, expected_revision: 0, digest, policy, operation_id: "reset-fixture-baseline",
  });
  expect(baseline.revision).toBe(1);
  const mode = await operator.request("swarm.mode.get", swarm);
  expect(mode).toMatchObject({ record: { authority: "native", mode_revision: 0 }, policy_revision: baseline.revision });
  await expect(driver.request("swarm.mode.get", swarm)).resolves.toEqual(mode);
  const begin: KernelV03Params<"swarm.mode.begin"> = {
    ...swarm, operation_id: "reset-fixture-begin", to: "kernel",
    expected_mode_revision: mode.record.mode_revision, expected_policy_revision: mode.policy_revision,
    expected_lineage_revision: mode.lineage_revision, expected_placement_revision: mode.record.placement_revision,
    expected_driver_epoch: mode.record.driver_epoch, drain_timeout_ms: 60_000,
    host: { control_revision: 1, worker_ref: "reset-fixture", barrier: { closed_at_ms: Date.now(), workers_quiesced: true } },
    manifest_count: 0, manifest_digest: settlementManifestDigest([]), placement, import: [],
    parentless_generated: [], confirmed_differences: [], resulting_policy_digest: baseline.policy_digest, drivers: [fixture.driverId],
  };
  return { ...fixture, swarm, begin, mode };
}

type Fixture = Awaited<ReturnType<typeof baselineFixture>>;
type GatedMethod = "swarm.mode.begin" | "policy.commit";

async function approve<Method extends GatedMethod>(fixture: Fixture, method: Method,
  params: KernelV03Params<NoInfer<Method>>, passphrase: string,
) {
  const id = randomUUID();
  const request = join(fixture.home, `request-${id}.json`);
  const receipt = join(fixture.home, `receipt-${id}.json`);
  await writeFile(request, JSON.stringify({ format: 1, operator: fixture.operatorId, kind: "operation", method, params, receipt }),
    { mode: 0o600, flag: "wx" });
  await runKernelPty(fixture.binary, fixture.home, ["operator", "approve", "--request", request], ["Passphrase: "], passphrase);
}

const skip = !binary ? "set SWARM_KERNEL_BIN to a kernel executable" : process.platform !== "linux" ? "requires Linux" : undefined;
describe.skipIf(!!skip)(`Reset fixture over the kernel 0.3 socket${skip ? ` (skipped: ${skip})` : ""}`, () => {
  it("commits a fresh native baseline and refuses an unapproved switch", async () => {
    const x = await baselineFixture();
    await expect(x.operator.request("swarm.mode.begin", x.begin)).rejects.toMatchObject(approvalRequired);
  }, 30_000);

  it.skipIf(!!operatorPtySkipReason)(`recovers a token-only Reset and verifies the frozen manifest and offline CLI hand-back${operatorPtySkipReason ? ` (skipped: ${operatorPtySkipReason})` : ""}`, async () => {
    const x = await baselineFixture();
    const passphrase = randomBytes(24).toString("base64url");
    await runKernelPty(x.binary, x.home, ["operator", "passphrase", "set", "--id", x.operatorId],
      ["New passphrase: ", "Repeat the new passphrase: "], passphrase);
    const clock = hostClock();
    const sample = clock.sample();
    const begin = { ...x.begin, host: { ...x.begin.host, barrier: { ...x.begin.host.barrier, closed_at_ms: sample.wallMs } } };
    const root = join(x.home, "plugin-control");
    await mkdir(root, { mode: 0o700 });
    const installation = randomUUID();
    const control = (): ControlSnapshot => ({ state: "ready", index: {
      format: 1, installation, revision: 1, changedAt: 0, operationId: installation, action: "fixture", enrolments: [],
    } });
    const makeFence = (directory: string) => new FenceStore(directory, {
      installation, swarmId: x.swarm.swarm_id, projectRef: placement.project_ref,
      nodeId: x.driver.session.nodeId, kernelHome: x.home,
    }, control);
    const importRoot = join(x.home, "import-control");
    await mkdir(importRoot, { mode: 0o700 });
    const importFence = makeFence(importRoot);
    const baseline = await importFence.initialize(x.mode.record.native_mode, {
      control: 1, mode: x.mode.record.mode_revision, driver: x.mode.record.driver_epoch,
      worker: x.mode.record.worker_generation, placement: x.mode.record.placement_revision,
      policy: x.mode.policy_revision, lineage: x.mode.lineage_revision,
    });
    const commit = { operation_id: begin.operation_id, bindings: [] };
    const planner = new PrimaryTransition(importFence, new EffectGate(), () => true);
    const blocking = await planner.plan(x.operator, baseline.revision, {
      operationId: begin.operation_id, target: "kernel_primary", expected: baseline.revisions,
      approvalExpiresAt: sample.wallMs + 60_000, paramsDigest: transitionCommitPlanDigest(commit),
      policyDigest: begin.resulting_policy_digest!, lineageDigest: digest, differencesDigest: digest,
    }, { closedAt: sample.wallMs, deadline: sample.wallMs + 60_000 });
    await expect(planner.begin(x.operator, blocking.revision, begin)).rejects.toMatchObject(approvalRequired);
    await approve(x, "swarm.mode.begin", begin, passphrase);
    const transition = await planner.begin(x.operator, blocking.revision, begin);
    expect(transition).toMatchObject({ phase: "fencing_in", manifest_count: 0 });
    const native = vi.fn(async () => { throw new Error("The empty fixture cannot invoke settlement effects."); });
    const settled = await planner.settleNative(x.operator, blocking.revision, transition, sample, [],
      { lookup: native, execute: native }, () => true, digest);
    const committedSwitch = await planner.commit(x.operator, settled.revision, { ...commit, transition_id: transition.transition_id });
    expect(committedSwitch.state).toBe("reconciling");
    if (committedSwitch.state !== "reconciling") throw new Error("The real cutover receipt could not be verified.");
    await planner.finish(x.operator, committedSwitch.record.revision, async () => true);
    expect(native).not.toHaveBeenCalled();
    const active = await x.operator.request("swarm.mode.get", x.swarm);
    expect(active.record.authority).toBe("kernel");

    await initializeWorkerGenerations(root, installation);
    const worker = (await WorkerGeneration.start(root, control()))!;
    const bundles = new ContentBundles(root);
    const launch = '{"model":"approved fixture"}';
    const prompt = "Approved fixture prompt";
    const launchDigest = await bundles.put("launch", launch);
    const promptDigest = await bundles.put("prompt", prompt);
    const plan: KernelV03Params<"policy.commit"> = {
      ...x.swarm, expected_revision: active.policy_revision, digest, policy, operation_id: "reset-fixture-create",
      plan: [{ action: "create", member_id: "lead", launch_digest: launchDigest, prompt_digest: promptDigest, replay_key: "fixture-create" }],
    };
    await expect(x.operator.request("policy.commit", plan)).rejects.toMatchObject(approvalRequired);
    await approve(x, "policy.commit", plan, passphrase);
    const approved = await x.operator.request("policy.commit", plan);
    let loseBindReply = false;
    const interrupted: KernelV03Connection = {
      ...x.driver,
      async request<Method extends KernelV03Method>(method: Method, params: KernelV03Params<NoInfer<Method>>) {
        const result = await x.driver.request(method, params);
        if (method === "session.bind" && loseBindReply) {
          x.driverClient.close();
          throw new KernelClientError("kernel_unavailable", "The fixture lost the bind reply after commit.");
        }
        return result;
      },
    };
    const attachment = await new AttachmentManager(worker, x.driver.session.nodeId, async () => interrupted)
      .attach(x.swarm.swarm_id, active.record.mode_revision);
    const [creation] = (await attachment.request("driver.intents", { ...x.swarm, max: 1 })).intents;
    expect(creation).toMatchObject({ kind: "create", intent_id: approved.intents?.[0]?.intent_id, member_id: "lead" });
    const initialBinding = { kind: "paseo", agent_id: "fixture-native-before" } as const;
    const initial = await attachment.request("session.bind", {
      ...x.swarm, member_id: "lead", intent_id: creation!.intent_id, binding: initialBinding, operation_id: "fixture-create-bind",
    });

    // The Reset fixture starts from the post-Apply fence baseline.
    const fence = makeFence(root);
    await fence.initialize("kernel_primary", {
      control: 1, mode: attachment.modeRevision, driver: attachment.driverEpoch, worker: worker.number,
      placement: active.record.placement_revision, policy: approved.revision, lineage: active.lineage_revision,
    });
    const reset = await requestReset(x.operator, {
      ...x.swarm, member_id: "lead", expected_session: initial.session,
      replay_key: "fixture-reset", operation_id: "fixture-reset-request",
    });
    expect(reset.status).toBe("queued");
    if (reset.status !== "queued") throw new Error("The fixture Reset did not produce an intent.");

    const nextBinding = { kind: "paseo", agent_id: "fixture-native-after" } as const;
    const execute = vi.fn<NativeIntentAdapter["execute"]>(async () => ({
      kind: "bound", binding: nextBinding, ready: true, evidence: "fixture-native-reset-receipt",
    }));
    const gate = new EffectGate(Date.now, worker);
    const executor = new IntentExecutor(fence, gate, bundles, {
      verify: async () => true, execute, lookup: async () => ({ state: "unknown" }),
    }, () => ({
      policyRevision: approved.revision, placementRevision: active.record.placement_revision,
      projectRef: placement.project_ref, workspaceRef: placement.workspace_ref,
      member: { id: "lead", generation: creation!.generation, session: initial.session, binding: initialBinding },
    }));
    loseBindReply = true;
    await expect(executor.runNext(attachment)).resolves.toMatchObject({
      state: "paused", reason: "disconnected", intentId: reset.intentId,
    });
    await expect(gate.pending(fence)).resolves.toMatchObject({ claimId: reset.intentId });
    const recoveryClient = x.openDriver();
    const recoveryDriver = await recoveryClient.openV03();
    await expect(executor.recover(recoveryDriver)).resolves.toBe(true);
    await expect(gate.pending(fence)).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      requestKey: "fixture-reset", launch: { launch, prompt },
    }));
    const { intents } = await x.operator.request("intent.list", { ...x.swarm, member_id: "lead", state: "done" });
    const completed = intents.find(intent => intent.intent_id === reset.intentId);
    expect(completed).toMatchObject({ kind: "reset", launch_digest: launchDigest, prompt_digest: promptDigest });
    const operationId = `${reset.intentId}:${completed!.lease_epoch}`;
    const method = "session.bind";
    const committed = await recoveryDriver.request("operation.lookup", { method, operation_id: operationId });
    const params = { ...x.swarm, member_id: "lead", intent_id: reset.intentId, binding: nextBinding, operation_id: operationId };
    expect(committed).toMatchObject({
      status: "committed", params_digest: contentDigest(serializeObject({ method, params }, FRAME_MAX, true)),
      result: { revoked: initial.session, session: { epoch: initial.session.epoch + 1 } },
    });

    const mode = await x.operator.request("swarm.mode.get", x.swarm);
    const stable = await fence.read();
    const close = Date.now();
    const rollback: KernelV03Params<"swarm.mode.begin"> = {
      ...x.swarm, operation_id: "reset-fixture-drain", to: "native", native_mode: "shadow",
      expected_mode_revision: mode.record.mode_revision, expected_policy_revision: mode.policy_revision,
      expected_lineage_revision: mode.lineage_revision, expected_placement_revision: mode.record.placement_revision,
      expected_driver_epoch: mode.record.driver_epoch, drain_timeout_ms: 60_000,
      host: { control_revision: 1, worker_ref: "reset-fixture", barrier: { closed_at_ms: close, workers_quiesced: true } },
    };
    const offline: DowngradeRequest = {
      ...x.swarm, operation_id: rollback.operation_id, native_mode: "shadow",
      expected_mode_revision: rollback.expected_mode_revision, expected_policy_revision: rollback.expected_policy_revision,
      expected_lineage_revision: rollback.expected_lineage_revision, expected_placement_revision: rollback.expected_placement_revision,
      expected_driver_epoch: rollback.expected_driver_epoch,
    };
    await approve(x, "swarm.mode.begin", rollback, passphrase);
    recoveryClient.close();
    expect(attachment.signal.aborted).toBe(true);
    const rollbackPlanner = new PrimaryTransition(fence, gate, () => attachment.signal.aborted);
    const blocked = await rollbackPlanner.plan(x.operator, stable.revision, {
      operationId: rollback.operation_id, target: "shadow", expected: stable.revisions,
      approvalExpiresAt: close + 60_000,
      paramsDigest: contentDigest(serializeObject({ method: "swarm.downgrade", params: offline }, FRAME_MAX, true)),
      policyDigest: approved.policy_digest, lineageDigest: digest, differencesDigest: digest,
    }, { closedAt: close, deadline: close + 60_000 });
    const drain = await rollbackPlanner.begin(x.operator, blocked.revision, rollback);
    const settling = await rollbackPlanner.prepareHandback(x.operator, blocked.revision, digest);
    const verified = await rollbackPlanner.readManifest(x.operator, settling.revision);
    expect(verified.begin).toEqual(drain);
    expect(verified.items).toHaveLength(drain.manifest_count);
    expect(settlementManifestDigest(verified.items)).toBe(drain.manifest_digest);

    const awaiting = await rollbackPlanner.awaitOfflineReceipt(x.operator, settling.revision);
    const directory = join(fence.directory, `offline-handback-${contentDigest(offline.operation_id).slice(7)}`);
    await mkdir(directory, { mode: 0o700 });
    const request = join(directory, "request.json");
    const receipt = join(directory, "receipt.json");
    const output = join(directory, "handback.json");
    await writeFile(request, JSON.stringify({
      format: 1, operator: x.operatorId, kind: "operation", method: "swarm.downgrade", params: offline, receipt,
    }), { mode: 0o600, flag: "wx" });
    await x.kernel.stop();
    await runKernelPty(x.binary, x.home, ["swarm", "downgrade", "--request", request, "--receipt", receipt],
      ["Passphrase: "], passphrase, output);
    const metadata = JSON.parse(await readFile(receipt, "utf8"));
    const consumer = offlineConsumerOperationId(fence.scope, offline.operation_id);
    const { stdout } = await exec(x.binary, [
      "--home", x.home, "swarm", "receipt", "consume", "--receipt-id", metadata.receipt_id,
      "--swarm", metadata.swarm_id, "--operation-id", metadata.operation_id, "--digest", metadata.handback_digest,
      "--consumer-operation-id", consumer,
    ], { cwd: x.home, timeout: 10_000, maxBuffer: FRAME_MAX });
    // Start the disposable service for an authenticated Operator connection. The production
    // planner only reads these artifacts. The fixture is the sole caller of the CLI.
    await x.kernel.start();
    const operator = await x.openOperator();
    await expect(rollbackPlanner.offline(operator, awaiting.revision, offline)).rejects.toMatchObject({ reason: "unsafe_handback_files" });
    await expect(fence.read()).resolves.toEqual(awaiting);
    await writeFile(join(directory, "consumed.json"), stdout, { mode: 0o600, flag: "wx" });
    const handback = await rollbackPlanner.offline(operator, awaiting.revision, offline);
    expect(handback.handback.header).toMatchObject({ offline: true, operation_id: offline.operation_id });
    expect(handback.consumed?.consumer_operation_id).toBe(consumer);
    await expect(fence.read()).resolves.toEqual(awaiting);
  }, 100_000);
});
