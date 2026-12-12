// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/reset-wire.e2e.test.ts
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError, type KernelV03Connection, type KernelV03Method, type KernelV03Params } from "../../server/kernel-client";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { wireV03 } from "../../server/kernel-client/wire-v03";
import { AttachmentManager, sessionBindingKey } from "../../server/primary/attachment";
import { ContentBundles, contentDigest } from "../../server/primary/content-bundles";
import { offlineConsumerOperationId, type DowngradeRequest } from "../../server/primary/downgrade";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { IntentExecutor, type NativeIntentAdapter } from "../../server/primary/intent-executor";
import { PrimaryTransition, transitionCommitPlanDigest } from "../../server/primary/transition";
import { requestReset } from "../../server/primary/reset";
import { hostClock, settlementManifestDigest } from "../../server/primary/settlement";
import { KernelHarness, resolveExecutable } from "../kernel-client/e2e-harness";
import { operatorPtySkipReason, runKernelPty } from "../kernel-client/operator-pty";
import { enrolmentFixture } from "./enrolment-fixture";

const exec = promisify(execFile);
const binary = resolveExecutable(process.env.SWARM_KERNEL_BIN);
const policy: KernelV03Params<"policy.commit">["policy"] = {
  format: 1,
  orchestrator_member_id: "lead",
  roles: [{ role_id: "member" }],
  members: [
    { member_id: "lead", role_id: "member", provider: "claude" },
    { member_id: "worker", role_id: "member", provider: "claude" },
  ],
  concurrency: { per_provider: {}, expiry_minutes: 30 },
};
const digest = "sha256:" + createHash("sha256").update(JSON.stringify(policy)).digest("hex");
const placement = { project_ref: "reset-wire-project", workspace_ref: "reset-wire-workspace" };
const leaseTtlMs = 5_000;
const approvalRequired = { code: "forbidden", reason: "approval_required" };

async function registerFixture() {
  if (!binary) throw new Error("Set SWARM_KERNEL_BIN to an executable swarm-kernel binary.");
  const home = await mkdtemp(join(await realpath("/tmp"), "reset-wire-"));
  const kernel = new KernelHarness(binary, home);
  onTestFinished(() => kernel.dispose(), 15_000);
  await kernel.prepare();
  await writeFile(join(home, "config.json"), JSON.stringify({ format: 1, lease_ttl_ms: leaseTtlMs }),
    { mode: 0o600, flag: "wx" });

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
  const driver = await openDriver().openV03();
  return { binary, home, kernel, registration, operator, driver, openDriver, openOperator,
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

  it.skipIf(!!operatorPtySkipReason)(`recovers cutover and Reset across restarts and hands back lapsed delivery and intent leases${operatorPtySkipReason ? ` (skipped: ${operatorPtySkipReason})` : ""}`, async () => {
    const x = await baselineFixture();
    let operator = x.operator;
    const passphrase = randomBytes(24).toString("base64url");
    await runKernelPty(x.binary, x.home, ["operator", "passphrase", "set", "--id", x.operatorId],
      ["New passphrase: ", "Repeat the new passphrase: "], passphrase);
    const clock = hostClock();
    const sample = clock.sample();
    const begin = { ...x.begin, host: { ...x.begin.host, barrier: { ...x.begin.host.barrier, closed_at_ms: sample.wallMs } } };
    const root = join(x.home, "plugin-control");
    await mkdir(root, { mode: 0o700 });
    const installation = randomUUID();
    const scope = { installation, swarmId: x.swarm.swarm_id, projectRef: placement.project_ref,
      nodeId: x.driver.session.nodeId, kernelHome: x.home };
    const enrolment = enrolmentFixture(scope, { workspaceId: placement.workspace_ref, mode: "off" });
    const { control } = enrolment;
    await initializeWorkerGenerations(root, installation);
    const worker = (await WorkerGeneration.start(root, control()))!;
    const gate = new EffectGate(Date.now, worker);
    const fence = new FenceStore(root, scope, control);
    const baseline = await fence.initialize(x.mode.record.native_mode, {
      control: 1, mode: x.mode.record.mode_revision, driver: x.mode.record.driver_epoch,
      worker: x.mode.record.worker_generation, placement: x.mode.record.placement_revision,
      policy: x.mode.policy_revision, lineage: x.mode.lineage_revision,
    });
    const commit = { operation_id: begin.operation_id, bindings: [] };
    let driverSignal: AbortSignal | undefined;
    const planner = new PrimaryTransition(fence, gate, () => !driverSignal || driverSignal.aborted, enrolment.ports);
    const blocking = await planner.plan(operator, baseline.revision, {
      operationId: begin.operation_id, target: "kernel_primary", expected: baseline.revisions,
      approvalExpiresAt: sample.wallMs + 60_000, paramsDigest: transitionCommitPlanDigest(commit),
      policyDigest: begin.resulting_policy_digest!, lineageDigest: digest, differencesDigest: digest,
    }, { closedAt: sample.wallMs, deadline: sample.wallMs + 60_000 });
    await expect(planner.begin(operator, blocking.revision, begin)).rejects.toMatchObject(approvalRequired);
    await approve(x, "swarm.mode.begin", begin, passphrase);
    const transition = await planner.begin(operator, blocking.revision, begin);
    expect(transition).toMatchObject({ phase: "fencing_in", manifest_count: 0 });
    const native = vi.fn(async () => { throw new Error("The empty fixture cannot invoke settlement effects."); });
    const settled = await planner.settleNative(operator, blocking.revision, transition, sample, [],
      { lookup: native, execute: native }, () => true, digest);
    let commitCalls = 0;
    const interruptedCommit: KernelV03Connection = { ...operator, async request(method, params) {
      const result = await operator.request(method, params);
      if (method === "swarm.mode.commit") {
        commitCalls++;
        await x.kernel.stop("SIGKILL");
        throw new KernelClientError("kernel_unavailable", "The fixture lost the commit reply during restart.");
      }
      return result;
    } };
    const commitParams = { ...commit, transition_id: transition.transition_id };
    await expect(planner.commit(interruptedCommit, settled.revision, commitParams))
      .rejects.toMatchObject({ code: "kernel_unavailable" });
    const waitingForCommit = await fence.read();
    expect(waitingForCommit).toMatchObject({ phase: "awaiting_receipt", commitRequest: {
      transitionId: transition.transition_id,
      paramsDigest: contentDigest(serializeObject({ method: "swarm.mode.commit", params: commitParams }, FRAME_MAX, true)),
    } });
    const firstInstance = operator.session.instanceId;
    await x.kernel.start();
    operator = await x.openOperator();
    expect(operator.session.instanceId).not.toBe(firstInstance);
    const recoveryMethods: KernelV03Method[] = [];
    const resumed: KernelV03Connection = { ...operator, async request(method, params) {
      recoveryMethods.push(method);
      return operator.request(method, params);
    } };
    const committedSwitch = await planner.recover(resumed);
    expect(recoveryMethods).toEqual(["swarm.mode.get", "operation.lookup"]);
    expect(commitCalls).toBe(1);
    expect(committedSwitch.state).toBe("reconciling");
    if (committedSwitch.state !== "reconciling") throw new Error("The real cutover receipt could not be verified.");
    const activeFence = await planner.finish(operator, committedSwitch.record.revision, async () => true);
    expect(native).not.toHaveBeenCalled();
    const active = await operator.request("swarm.mode.get", x.swarm);
    expect(active.record.authority).toBe("kernel");

    const bundles = new ContentBundles(root);
    const launch = '{"model":"approved fixture"}';
    const prompt = "Approved fixture prompt";
    const launchDigest = await bundles.put("launch", launch);
    const promptDigest = await bundles.put("prompt", prompt);
    const plan: KernelV03Params<"policy.commit"> = {
      ...x.swarm, expected_revision: active.policy_revision, digest, policy, operation_id: "reset-fixture-create",
      plan: ["lead", "worker"].map(member_id => ({
        action: "create", member_id, launch_digest: launchDigest, prompt_digest: promptDigest, replay_key: `fixture-create-${member_id}`,
      })),
    };
    await expect(operator.request("policy.commit", plan)).rejects.toMatchObject(approvalRequired);
    await approve(x, "policy.commit", plan, passphrase);
    const approved = await operator.request("policy.commit", plan);
    let loseBindReply = false;
    const initialDriverClient = x.openDriver();
    const initialDriver = await initialDriverClient.openV03();
    const interrupted: KernelV03Connection = {
      ...initialDriver,
      async request<Method extends KernelV03Method>(method: Method, params: KernelV03Params<NoInfer<Method>>) {
        const result = await initialDriver.request(method, params);
        if (method === "session.bind" && loseBindReply) {
          await x.kernel.stop("SIGKILL");
          initialDriverClient.close();
          throw new KernelClientError("kernel_unavailable", "The fixture lost the bind reply after commit.");
        }
        return result;
      },
    };
    const attachment = await new AttachmentManager(worker, x.driver.session.nodeId, async () => interrupted)
      .attach(x.swarm.swarm_id, active.record.mode_revision);
    driverSignal = attachment.signal;
    const creations = (await attachment.request("driver.intents", { ...x.swarm, max: 2 })).intents;
    expect(creations).toHaveLength(2);
    const creation = creations.find(intent => intent.member_id === "lead");
    const workerCreation = creations.find(intent => intent.member_id === "worker");
    expect(creation).toMatchObject({ kind: "create", intent_id: approved.intents?.find(intent => intent.member_id === "lead")?.intent_id });
    const initialBinding = { kind: "paseo", agent_id: "fixture-native-before" } as const;
    const initial = await attachment.request("session.bind", {
      ...x.swarm, member_id: "lead", intent_id: creation!.intent_id, binding: initialBinding, operation_id: "fixture-create-bind",
    });

    await attachment.request("session.bind", {
      ...x.swarm, member_id: "worker", intent_id: workerCreation!.intent_id,
      binding: { kind: "paseo", agent_id: "fixture-native-worker" }, operation_id: "fixture-worker-bind",
    });

    const reset = await requestReset(operator, {
      ...x.swarm, member_id: "lead", expected_session: initial.session,
      replay_key: "fixture-reset", operation_id: "fixture-reset-request",
    });
    expect(reset.status).toBe("queued");
    if (reset.status !== "queued") throw new Error("The fixture Reset did not produce an intent.");

    const nextBinding = { kind: "paseo", agent_id: "fixture-native-after" } as const;
    const execute = vi.fn<NativeIntentAdapter["execute"]>(async () => ({
      kind: "bound", binding: nextBinding, ready: true, evidence: "fixture-native-reset-receipt",
    }));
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
    const resetInstance = operator.session.instanceId;
    await x.kernel.start();
    operator = await x.openOperator();
    expect(operator.session.instanceId).not.toBe(resetInstance);
    const recoveryClient = x.openDriver();
    const recoveryDriver = await recoveryClient.openV03();
    await expect(executor.recover(recoveryDriver)).resolves.toBe(true);
    await expect(gate.pending(fence)).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      requestKey: "fixture-reset", launch: { launch, prompt },
    }));
    const { intents } = await operator.request("intent.list", { ...x.swarm, member_id: "lead", state: "done" });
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

    if (committed.status !== "committed") throw new Error("The Reset bind receipt did not survive restart.");
    const { session } = wireV03["session.bind"].result.parse(committed.result);

    // A delivery and a second Reset are leased but their native calls never start.
    const beforeLapse = await new AttachmentManager(worker, recoveryDriver.session.nodeId, async () => recoveryDriver)
      .attach(x.swarm.swarm_id, attachment.modeRevision);
    driverSignal = beforeLapse.signal;
    const delivery = await beforeLapse.request("message.send", {
      ...x.swarm, from: session, to: "worker", idempotency_key: "restart-delivery",
      thread_id: "restart", summary: "Delivery lease across restart", body: "Disposable fixture message",
    });
    const waitingReset = await requestReset(operator, {
      ...x.swarm, member_id: "lead", expected_session: session,
      replay_key: "fixture-reset-lapsed", operation_id: "fixture-reset-lapsed-request",
    });
    if (waitingReset.status !== "queued") throw new Error("The fixture did not queue a second Reset.");
    const [intentLease] = (await beforeLapse.request("driver.intents", { ...x.swarm, max: 1 })).intents;
    expect(intentLease).toMatchObject({ intent_id: waitingReset.intentId, state: "dispatching", outcome_unknown: false });
    const [deliveryLease] = (await beforeLapse.request("driver.lease", { max: 1 })).leases;
    expect(deliveryLease).toMatchObject({ delivery_id: delivery.delivery_id, lease_ttl_ms: leaseTtlMs });
    const deliveryDeadline = beforeLapse.claimDeadline(deliveryLease!);
    await x.kernel.stop("SIGKILL");
    expect(Date.now()).toBeLessThan(deliveryDeadline);
    // Let the configured delivery TTL elapse while the kernel is down.
    await delay(Math.max(0, deliveryDeadline - Date.now() + 1));
    expect(Date.now()).toBeGreaterThanOrEqual(deliveryDeadline);
    const leaseInstance = operator.session.instanceId;
    await x.kernel.start();
    operator = await x.openOperator();
    expect(operator.session.instanceId).not.toBe(leaseInstance);
    const afterLapseClient = x.openDriver();
    const afterLapse = await new AttachmentManager(worker, operator.session.nodeId, () => afterLapseClient.openV03())
      .attach(x.swarm.swarm_id, beforeLapse.modeRevision);
    driverSignal = afterLapse.signal;
    expect(afterLapse.driverEpoch).toBeGreaterThan(beforeLapse.driverEpoch);
    const invokeDelivery = vi.fn(async () => ({ outcome: "unknown" as const, value: undefined }));
    await expect(gate.run({
      fence, attachment: afterLapse, lease: deliveryLease!,
      claim: { kind: "delivery", claimId: delivery.delivery_id, leaseEpoch: deliveryLease!.lease_epoch,
        operationId: "restart-delivery", requestKey: "restart-delivery", nativeHandle: deliveryLease!.recipient.binding.agent_id,
        expectedBinding: sessionBindingKey(deliveryLease!.recipient.session), expiresAt: deliveryDeadline,
        controlRevision: 1, fenceRevision: activeFence.revision, placementRevision: active.record.placement_revision },
      isCurrent: () => true, invoke: invokeDelivery, report: async () => {},
    })).rejects.toMatchObject({ reason: "claim_changed" });
    expect(invokeDelivery).not.toHaveBeenCalled();
    await expect(afterLapse.request("driver.lease", { max: 1 })).resolves.toEqual({ leases: [] });
    await expect(executor.runNext(afterLapse)).resolves.toEqual({ state: "idle" });
    expect(execute).toHaveBeenCalledTimes(1);
    await expect(operator.request("message.get", { message_id: delivery.message_id })).resolves.toMatchObject({
      message: { delivery: { delivery_id: delivery.delivery_id, state: "uncertain", outcome_unknown: true } },
    });
    const lapsedIntents = await operator.request("intent.list", { ...x.swarm, state: "uncertain" });
    expect(lapsedIntents.intents).toEqual([expect.objectContaining({ intent_id: waitingReset.intentId,
      lease_epoch: intentLease!.lease_epoch, outcome_unknown: true })]);

    const mode = await operator.request("swarm.mode.get", x.swarm);
    // Another Swarm updated the host-wide control index after this fence was published.
    enrolment.bump();
    const controlRevision = enrolment.revision();
    const stable = await fence.read();
    expect(stable).toEqual(activeFence);
    const reviewed = {
      control: controlRevision, mode: mode.record.mode_revision, driver: mode.record.driver_epoch, worker: mode.record.worker_generation,
      placement: mode.record.placement_revision, policy: mode.policy_revision, lineage: mode.lineage_revision,
    };
    expect(reviewed.driver).toBeGreaterThan(stable.revisions.driver);
    expect(reviewed.worker).toBeGreaterThan(stable.revisions.worker);
    expect(reviewed.policy).toBeGreaterThan(stable.revisions.policy);
    const close = Date.now();
    const rollback: KernelV03Params<"swarm.mode.begin"> = {
      ...x.swarm, operation_id: "reset-fixture-drain", to: "native", native_mode: "shadow",
      expected_mode_revision: mode.record.mode_revision, expected_policy_revision: mode.policy_revision,
      expected_lineage_revision: mode.lineage_revision, expected_placement_revision: mode.record.placement_revision,
      expected_driver_epoch: mode.record.driver_epoch, drain_timeout_ms: 60_000,
      host: { control_revision: controlRevision, worker_ref: "reset-fixture", barrier: { closed_at_ms: close, workers_quiesced: true } },
    };
    const offline: DowngradeRequest = {
      ...x.swarm, operation_id: rollback.operation_id, native_mode: "shadow",
      expected_mode_revision: rollback.expected_mode_revision, expected_policy_revision: rollback.expected_policy_revision,
      expected_lineage_revision: rollback.expected_lineage_revision, expected_placement_revision: rollback.expected_placement_revision,
      expected_driver_epoch: rollback.expected_driver_epoch,
    };
    await approve(x, "swarm.mode.begin", rollback, passphrase);
    afterLapseClient.close();
    expect(afterLapse.signal.aborted).toBe(true);
    const blocked = await planner.plan(operator, stable.revision, {
      operationId: rollback.operation_id, target: "shadow", expected: reviewed,
      approvalExpiresAt: close + 60_000,
      paramsDigest: contentDigest(serializeObject({ method: "swarm.downgrade", params: offline }, FRAME_MAX, true)),
      policyDigest: digest, lineageDigest: digest, differencesDigest: digest,
    }, { closedAt: close, deadline: close + 60_000 });
    const drain = await planner.begin(operator, blocked.revision, rollback);
    expect(drain.manifest_count).toBe(2);
    const drainInstance = operator.session.instanceId;
    await x.kernel.stop("SIGKILL");
    await expect(fence.read()).resolves.toEqual(blocked);
    await x.kernel.start();
    operator = await x.openOperator();
    expect(operator.session.instanceId).not.toBe(drainInstance);
    const settling = await planner.prepareHandback(operator, blocked.revision, digest);
    expect(settling).toMatchObject({ phase: "settling", settlement: { manifestDigest: drain.manifest_digest, dispositions: [] } });
    const verified = await planner.readManifest(operator, settling.revision);
    expect(verified.begin).toEqual(drain);
    expect(verified.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "message", item_ref: delivery.delivery_id, state_at_begin: "uncertain", state: "uncertain",
        outcome_unknown_at_begin: true, outcome_unknown: true }),
      expect.objectContaining({ kind: "intent", item_ref: waitingReset.intentId, state_at_begin: "uncertain", state: "uncertain",
        outcome_unknown_at_begin: true, outcome_unknown: true }),
    ]));
    expect(verified.items).toHaveLength(2);
    expect(settlementManifestDigest(verified.items)).toBe(drain.manifest_digest);

    const awaiting = await planner.awaitOfflineReceipt(operator, settling.revision);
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
    operator = await x.openOperator();
    await expect(planner.offline(operator, awaiting.revision, offline)).rejects.toMatchObject({ reason: "unsafe_handback_files" });
    await expect(fence.read()).resolves.toEqual(awaiting);
    await writeFile(join(directory, "consumed.json"), stdout, { mode: 0o600, flag: "wx" });
    const handback = await planner.offline(operator, awaiting.revision, offline);
    expect(handback.handback.header).toMatchObject({ offline: true, operation_id: offline.operation_id });
    expect(handback.handback.deliveries).toEqual([expect.objectContaining({ delivery_id: delivery.delivery_id,
      message_id: delivery.message_id, state: { before: "uncertain", after: "uncertain" }, outcome_unknown: true })]);
    expect(handback.handback.intents).toEqual([expect.objectContaining({ intent_id: waitingReset.intentId,
      kind: "reset", replay_key: "fixture-reset-lapsed", state: { before: "uncertain", after: "uncertain" }, outcome_unknown: true })]);
    expect(settlementManifestDigest([
      ...handback.handback.deliveries.map(row => ({ kind: "message" as const, item_ref: row.delivery_id })),
      ...handback.handback.intents.map(row => ({ kind: "intent" as const, item_ref: row.intent_id })),
    ])).toBe(drain.manifest_digest);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(handback.consumed?.consumer_operation_id).toBe(consumer);
    await expect(fence.read()).resolves.toEqual(awaiting);

    const reconciling = await planner.reconcileOffline(operator, awaiting.revision, offline);
    expect(reconciling).toMatchObject({ phase: "reconciling", receipt: { offline: { handbackId: metadata.receipt_id } } });
    const { modeRevision } = enrolment.row();
    await expect(planner.finish(operator, reconciling.revision, async () => true)).resolves.toMatchObject({
      phase: "stable", mode: "shadow", revisions: { mode: reviewed.mode + 1, driver: reviewed.driver + 1 },
    });
    expect(enrolment.row()).toMatchObject({ mode: "shadow", modeRevision: modeRevision + 2 });
    expect(enrolment.row()).not.toHaveProperty("primaryFence");
  }, 100_000);
});
