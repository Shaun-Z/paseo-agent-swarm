import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { KernelV03Params, KernelV03Result } from "../../server/kernel-client";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { AttachmentManager } from "../../server/primary/attachment";
import { ContentBundles, contentDigest } from "../../server/primary/content-bundles";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { IntentExecutor, type Intent, type IntentTarget, type NativeIntentAdapter, type NativeIntentOutcome } from "../../server/primary/intent-executor";
import { JournalRetention } from "../../server/primary/journal-retention";
import { ManagedPrimary } from "../../server/primary/managed";
import { saveMirrorRecord, type MirrorRecord } from "../../server/primary/mirror-record";
import { requestReset } from "../../server/primary/reset";
import type { ControlSnapshot } from "../../server/shadow/control-store";
import { fakeKernel, nodeId, signedHello, suffix, swarmId, type RequestFrame } from "../kernel-client/fake-kernel";
import { wireFixtures } from "../kernel-client/wire-v03-fixtures";

const paths: string[] = [];
afterEach(async () => {
  for (const path of paths.splice(0)) await rm(path, { recursive: true, force: true });
});

const installation = "88be64d9-e186-452b-a00f-983638e3c88e";
const intentId = "int_" + suffix;
const dependentId = intentId.replace(/.$/, "T");
const approvedSession = { session_id: "sess_" + suffix, epoch: 1 };
const newSession = { ...approvedSession, epoch: 2 };
const oldBinding = { kind: "paseo", agent_id: "old-native" } as const;
const newBinding = { kind: "paseo", agent_id: "new-native" } as const;
const placement = { project_ref: "project", workspace_ref: "workspace" };
const verified: NativeIntentOutcome = { kind: "bound", binding: newBinding, ready: true, evidence: "verified-native-receipt" };
const control = (): ControlSnapshot => ({
  state: "ready", index: { format: 1, installation, revision: 1, changedAt: 0, operationId: installation, action: "fixture", enrolments: [] },
});
const baselines = { control: 1, mode: 1, driver: 0, worker: 0, placement: 1, policy: 1, lineage: 0 };
const launch = '{"model":"approved"}';
const prompt = "Approved prompt";
const resetParams: KernelV03Params<"member.reset"> = {
  swarm_id: swarmId, member_id: "lead", expected_session: approvedSession, replay_key: "original-reset-key", operation_id: "reset-operation",
};

type FixtureOptions = {
  kind?: Intent["kind"];
  currentClock?: boolean;
  idempotent?: boolean;
  outcomeUnknown?: boolean;
  placementFloor?: number;
  kernelPlacementRevision?: number;
  refuse?: { method: string; code: string; reason: string };
  lose?: "bind" | "report" | "before_report";
  noApprovedLaunch?: boolean;
  dependent?: boolean;
  planCommit?: "lost" | "absent";
};

async function fixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "primary-apply-"));
  paths.push(root);
  await initializeWorkerGenerations(root, installation);
  const worker = (await WorkerGeneration.start(root, control()))!;
  const kind = options.kind ?? "create";
  const bindingKind = kind === "create" || kind === "reset" || kind === "rebind";
  const memberKind = kind !== "publish" && kind !== "workspace";
  const needsSession = kind === "reset" || kind === "archive" || kind === "rebind";
  const bundles = new ContentBundles(root);
  const digests = kind === "create" || kind === "reset" ? {
    launch_digest: await bundles.put("launch", launch), prompt_digest: await bundles.put("prompt", prompt),
  } : {};
  const publication = kind === "publish" ? { publication_digest: await bundles.putPublication([
    { path: "plan.yaml", content: "approved plan" }, { path: "prompts/lead.md", content: prompt },
  ]) } : {};
  const issuedAt = options.currentClock ? Date.now() : 1;
  const row: Intent = {
    intent_id: intentId, swarm_id: swarmId, kind, origin: "apply", replay_key: "reserved-key", state: "pending",
    lease_epoch: 0, outcome_unknown: !!options.outcomeUnknown, issued_at_ms: issuedAt, expires_at_ms: issuedAt + 999 + (options.currentClock ? 60_000 : 0),
    ...digests, ...publication, ...(memberKind && { member_id: "lead", generation: 3 }),
    ...(needsSession && { expected_session: approvedSession }), ...(kind === "archive" && { binding: oldBinding }),
    ...(kind === "workspace" && { project_ref: placement.project_ref }), ...(kind === "rebind" && { placement }),
  };
  const dependent: Intent = { ...row, intent_id: dependentId, replay_key: "dependent-key", depends_on: [intentId], outcome_unknown: false };
  const rows = new Map<string, Intent>(options.noApprovedLaunch || kind === "reset" || options.planCommit ? [] :
    [[intentId, row], ...(options.dependent ? [[dependentId, dependent] as const] : [])]);
  let generation = 0;
  let epoch = 0;
  let modeRevision = 1;
  let policyRevision = 1;
  let placementRevision = options.kernelPlacementRevision ?? 1;
  let time = 100;
  let transition = false;
  let aborted = false;
  let switched = false;
  const requests: RequestFrame[] = [];
  const commits = new Map<string, { params_digest: string; result: Record<string, unknown> }>();
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(request, connection) {
      const hello = request.params as Parameters<typeof signedHello>[0];
      connection.reply({ id: request.id, result: signedHello(hello, { version: "0.3", capabilities: [...hello.capabilities] }) });
    },
    request(request, connection) {
      requests.push(request);
      const reply = (result: object) => connection.reply({ id: request.id, result });
      const error = (code: string, reason: string) =>
        connection.reply({ id: request.id, error: { code, message: "Refused", data: { reason } } });
      if (request.method === options.refuse?.method) return error(options.refuse.code, options.refuse.reason);
      if (request.method === "swarm.mode.get") return reply({ record: {
        authority: "kernel", native_mode: "shadow", mode_revision: modeRevision, driver_epoch: epoch,
        placement_revision: placementRevision, worker_generation: generation, placement,
        ...(transition && { transition: { transition_id: "trn_" + suffix, operation_id: "switch-op",
          phase: "draining_out", from: "kernel", to: "native", started_at_ms: 1, drain_deadline_ms: 100 } }),
      }, policy_revision: policyRevision, lineage_revision: 0 });
      if (request.method === "driver.attach") {
        generation = Number(request.params.worker_generation);
        return reply({ driver_epoch: ++epoch, mode_revision: modeRevision });
      }
      if (request.method === "member.reset") {
        if (options.noApprovedLaunch) return error("conflict", "launch_unknown");
        if (!rows.has(intentId)) rows.set(intentId, { ...row, replay_key: String(request.params.replay_key) });
        return reply({ intent_id: intentId });
      }
      if (request.method === "policy.commit" && options.planCommit) {
        if (options.planCommit === "lost") {
          policyRevision++;
          rows.set(intentId, row);
          const params_digest = contentDigest(serializeObject({ method: request.method, params: request.params }, FRAME_MAX, true));
          commits.set(String(request.params.operation_id), { params_digest, result: {
            revision: policyRevision, policy_digest: String(request.params.digest), intents: [{ member_id: "lead", intent_id: intentId }],
          } });
        }
        connection.socket.destroy();
        return;
      }
      if (request.method === "driver.intents") {
        const next = [...rows.values()].find(item => item.state === "pending" &&
          item.depends_on?.every(id => rows.get(id)?.state === "done") !== false);
        if (!next) return reply({ intents: [] });
        next.state = "dispatching";
        next.lease_epoch++;
        return reply({ intents: [next] });
      }
      if (request.method === "intent.list") return reply({ intents: [...rows.values()], as_of: {
        mode_revision: modeRevision, policy_revision: policyRevision, lineage_revision: 0,
        placement_revision: placementRevision, driver_epoch: epoch, read_at_ms: time,
      } });
      if (request.method === "session.bind") {
        if (switched) return error("conflict", "epoch_advanced");
        const item = rows.get(String(request.params.intent_id));
        if (!item) return error("conflict", "intent_required");
        if (item.state !== "dispatching") return error("conflict", "intent_stale");
        item.state = "done";
        const result = { session: newSession };
        const params_digest = contentDigest(serializeObject({ method: request.method, params: request.params }, FRAME_MAX, true));
        commits.set(String(request.params.operation_id), { params_digest, result });
        if (options.lose === "bind" && !aborted) { aborted = true; connection.socket.destroy(); return; }
        return reply(result);
      }
      if (request.method === "driver.intent_report") {
        const item = rows.get(String(request.params.intent_id))!;
        const outcome = (request.params as KernelV03Params<"driver.intent_report">).outcome;
        if (options.lose === "before_report" && !aborted) { aborted = true; connection.socket.destroy(); return; }
        // As in the kernel, a claim that is already closed gets a plain conflict without a reason.
        if (item.state === "failed") return connection.reply({ id: request.id, error: { code: "conflict", message: "Already closed" } });
        if (outcome.kind === "done") {
          if (["create", "reset", "rebind"].includes(item.kind)) return error("conflict", "bind_required");
          item.state = "done";
          if (outcome.placement) placementRevision++;
        } else if (outcome.kind === "refused") {
          item.state = outcome.retryable ? "pending" : "failed";
          if (options.idempotent && outcome.retryable) item.outcome_unknown = false;
        } else {
          item.state = options.idempotent ? "pending" : "uncertain";
          item.outcome_unknown = true;
        }
        if (options.lose === "report" && !aborted) { aborted = true; connection.socket.destroy(); return; }
        return reply({ state: item.state });
      }
      if (request.method === "operation.lookup") {
        const found = commits.get(String(request.params.operation_id));
        return reply(found ? { status: "committed", ...found } : { status: "absent" });
      }
      throw new Error(`Unexpected method ${request.method}`);
    },
  });

  const client = peer.client({ versions: ["0.3"], capabilities: options.idempotent ? ["idempotent_lifecycle", "lifecycle"] : ["lifecycle"] });
  const operator = peer.client({ role: "operator", versions: ["0.3"] });
  const holder = new AttachmentManager(worker, nodeId, () => client.openV03(), undefined, () => time);
  const attachment = await holder.attach(swarmId, 1);
  const fence = new FenceStore(root, { installation, swarmId, nodeId, projectRef: placement.project_ref, kernelHome: peer.home }, control);
  await fence.initialize("kernel_primary", { ...baselines, placement: options.placementFloor ?? baselines.placement });
  const adapter = {
    execute: vi.fn<NativeIntentAdapter["execute"]>(async () => bindingKind ? verified : {
      kind: "done", evidence: "native-operation-result", ...(kind === "workspace" && { placement }),
    }),
    verify: vi.fn<NativeIntentAdapter["verify"]>(async () => true),
    lookup: vi.fn<NativeIntentAdapter["lookup"]>(async () => ({ state: "not_attempted" })),
  };
  let target: IntentTarget = {
    policyRevision: 1, placementRevision: 1, projectRef: placement.project_ref, workspaceRef: placement.workspace_ref,
    ...(memberKind && { member: { id: "lead", generation: 3, ...(needsSession && { session: approvedSession, binding: oldBinding }) } }),
  };
  const gate = new EffectGate(() => time, worker);
  const executor = (freshGate = gate) => new IntentExecutor(fence, freshGate, bundles, adapter, () => target);
  return {
    attachment, operator, client, requests, adapter, rows, fence, gate, bundles, holder, executor, row, worker, target,
    shiftRevision() { policyRevision++; },
    changeTarget(change: Partial<IntentTarget>) { target = { ...target, ...change }; },
    expire() { time = 1000; },
    switchWhileWorking() { transition = true; },
    commitSwitch() { switched = true; modeRevision++; epoch++; },
    stopMember(reason: "superseded" | "expired" = "superseded") { const item = rows.get(intentId)!; item.state = "failed"; item.reason = reason; },
    /** A termination or an expiry closes the lease and issues a cleanup under the same replay key. */
    supersede(reason?: "superseded" | "expired") {
      this.stopMember(reason);
      const { member_id, generation, replay_key, issued_at_ms, expires_at_ms } = rows.get(intentId)!;
      rows.set(dependentId, { intent_id: dependentId, swarm_id: swarmId, kind: "cleanup", origin: "terminate", member_id, generation,
        replay_key, state: "pending", lease_epoch: 0, outcome_unknown: false, issued_at_ms, expires_at_ms });
    },
  };
}

// Exercise real private files and fsyncs against the fake kernel IPC.
describe("primary Apply intent executor", { timeout: 15_000 }, () => {
  it("binds the managed Reset and returns the new native ID only after kernel completion", async () => {
    const x = await fixture({ kind: "reset", currentClock: true });
    const managed = new ManagedPrimary(x.fence, new EffectGate(Date.now, x.worker));
    const operator = await x.operator.openV03();
    await expect(managed.reset(operator, await x.client.openV03(), x.worker, "lead", { target: x.target, native: x.adapter }))
      .resolves.toEqual({ agentId: newBinding.agent_id });
    const reset = x.requests.find(request => request.method === "member.reset");
    expect(reset?.params).toMatchObject({ expected_session: approvedSession, member_id: "lead" });
    expect(x.adapter.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      requestKey: reset?.params.replay_key, launch: { launch, prompt },
    }));
    expect(x.rows.get(intentId)?.state).toBe("done");
    await expect(x.gate.pending(x.fence)).resolves.toBeUndefined();
  });

  it("pauses the managed Reset with no native invocation when lookup cannot prove a lapsed lease", async () => {
    const x = await fixture({ kind: "reset", outcomeUnknown: true, currentClock: true });
    const managed = new ManagedPrimary(x.fence, new EffectGate(Date.now, x.worker));
    const operator = await x.operator.openV03();
    const driver = await x.client.openV03();
    x.adapter.lookup.mockResolvedValue({ state: "unknown" });
    const reset = () => managed.reset(operator, driver, x.worker, "lead", { target: x.target, native: x.adapter });
    await expect(reset()).rejects.toMatchObject({ reason: "reset_incomplete" });
    await expect(reset()).rejects.toMatchObject({ reason: "pending_effect" });
    expect(x.adapter.execute).not.toHaveBeenCalled();
    expect(x.adapter.lookup).toHaveBeenCalledOnce();
    expect(x.rows.get(intentId)?.state).toBe("uncertain");
  });

  it("executes the approved launch and binds the exact intent", async () => {
    const x = await fixture();
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "completed", intentId, kernelState: "done" });
    expect(x.adapter.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      requestKey: "reserved-key", launch: { launch, prompt }, intent: expect.objectContaining({ intent_id: intentId, generation: 3 }),
    }));
    expect(x.requests.find(frame => frame.method === "session.bind")?.params).toEqual({
      swarm_id: swarmId, member_id: "lead", binding: newBinding, operation_id: `${intentId}:1`, intent_id: intentId,
    });
    expect(x.requests.some(frame => frame.method === "driver.intent_report")).toBe(false);
    expect(await x.gate.pending(x.fence)).toBeUndefined();
  });

  it.each(["archive", "cleanup", "publish", "workspace", "rebind"] as const)("executes and completes %s", async kind => {
    const x = await fixture({ kind });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "completed", intentId });
    const [command] = x.adapter.execute.mock.calls[0];
    expect(command.requestKey).toBe("reserved-key");
    if (kind === "archive") {
      expect(command.intent).toMatchObject({ member_id: "lead", generation: 3, binding: oldBinding, expected_session: approvedSession });
    } else if (kind === "publish") {
      expect(command.files).toEqual([{ path: "plan.yaml", content: "approved plan" }, { path: "prompts/lead.md", content: prompt }]);
    }
    const method = kind === "rebind" ? "session.bind" : "driver.intent_report";
    expect(x.requests.at(-1)).toMatchObject({ method });
    if (kind === "workspace") expect(x.requests.at(-1)?.params.outcome).toEqual({ kind: "done", placement });
  });

  it("rejects a placement revision older than the durable floor before the adapter", async () => {
    const x = await fixture({ placementFloor: 2 });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "fence_changed" });
    expect(x.adapter.verify).not.toHaveBeenCalled();
    expect(x.adapter.execute).not.toHaveBeenCalled();
  });

  it("accepts a placement newer than the floor only when the kernel confirms it", async () => {
    const current = await fixture({ placementFloor: 0 });
    await expect(current.executor().runNext(current.attachment)).resolves.toMatchObject({ state: "completed" });
    expect(current.adapter.execute).toHaveBeenCalledOnce();

    const stale = await fixture({ placementFloor: 0, kernelPlacementRevision: 2 });
    await expect(stale.executor().runNext(stale.attachment)).resolves.toMatchObject({
      state: "paused", reason: "authority_changed",
    });
    expect(stale.adapter.execute).not.toHaveBeenCalled();
  });

  it("uses token-only Reset and preserves the old launch and native key across retry", async () => {
    const x = await fixture({ kind: "reset", idempotent: true, outcomeUnknown: true });
    const connection = await x.operator.openV03();
    await x.bundles.put("launch", '{"model":"edited draft"}');
    const withDigests = { ...resetParams, launch_digest: contentDigest("wrong launch"), prompt_digest: contentDigest("wrong prompt") };
    await expect(requestReset(connection, withDigests)).resolves.toEqual({ status: "queued", intentId });
    await expect(requestReset(connection, resetParams)).resolves.toEqual({ status: "queued", intentId });
    const resetFrames = x.requests.filter(frame => frame.method === "member.reset");
    expect(resetFrames.map(frame => frame.params)).toEqual([resetParams, resetParams]);
    x.adapter.execute.mockResolvedValueOnce({ kind: "refused", retryable: true, reason: "native_retry", evidence: "verified_refusal" });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "refused", kernelState: "pending" });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "completed", kernelState: "done" });
    expect(x.adapter.lookup).toHaveBeenCalledExactlyOnceWith(resetParams.replay_key);
    expect(x.adapter.execute.mock.calls.map(([command]) => [command.requestKey, command.launch?.launch, command.target.member?.binding]))
      .toEqual([[resetParams.replay_key, launch, oldBinding], [resetParams.replay_key, launch, oldBinding]]);
  });

  it("maps launch_unknown to Reset unavailable without issuing another request", async () => {
    const x = await fixture({ kind: "reset", noApprovedLaunch: true });
    await expect(requestReset(await x.operator.openV03(), resetParams)).resolves.toEqual({ status: "unavailable", reason: "launch_unknown" });
    expect(x.requests.map(frame => frame.method)).toEqual(["driver.attach", "member.reset"]);
    expect(x.adapter.execute).not.toHaveBeenCalled();
  });

  it.each(["plan_incomplete", "plan_invalid"])("surfaces %s without starting native work", async reason => {
    const x = await fixture({ refuse: { method: "policy.commit", code: "invalid_params", reason } });
    const operator = await x.operator.openV03();
    await expect(operator.request("policy.commit", wireFixtures["policy.commit"][0])).rejects.toMatchObject({ code: "invalid_params", reason });
    expect(x.adapter.execute).not.toHaveBeenCalled();
  });

  it.each(["lost", "absent"] as const)("only drives an Apply plan that committed even when its reply is lost (%s)", async planCommit => {
    const x = await fixture({ planCommit });
    const params = wireFixtures["policy.commit"][0];
    await expect(x.executor().runNext(x.attachment)).resolves.toEqual({ state: "idle" });
    await expect((await x.operator.openV03()).request("policy.commit", params)).rejects.toBeDefined();
    const read = await x.operator.openV03();
    const found = await read.request("operation.lookup", { method: "policy.commit", operation_id: params.operation_id });
    expect(found.status).toBe(planCommit === "lost" ? "committed" : "absent");
    if (found.status === "committed") {
      expect(found.params_digest).toBe(contentDigest(serializeObject({ method: "policy.commit", params }, FRAME_MAX, true)));
      x.changeTarget({ policyRevision: 2 });
    }
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: planCommit === "lost" ? "completed" : "idle" });
    expect(x.adapter.execute).toHaveBeenCalledTimes(planCommit === "lost" ? 1 : 0);
  });

  it("refuses altered bundle bytes and drifted publication preimages", async () => {
    const x = await fixture();
    const file = (await readdir(x.bundles.directory)).find(name => name.startsWith("prompt-"))!;
    await writeFile(join(x.bundles.directory, file), JSON.stringify("Changed prompt"));
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "refused", reason: "bundle_unavailable" });
    expect(x.adapter.execute).not.toHaveBeenCalled();
    expect(x.requests.at(-1)?.params.outcome).toMatchObject({ kind: "refused", retryable: false });

    const publisher = await fixture({ kind: "publish" });
    publisher.adapter.verify.mockResolvedValueOnce(false);
    await expect(publisher.executor().runNext(publisher.attachment)).resolves.toMatchObject({ state: "refused", reason: "native_precondition_changed" });
    expect(publisher.adapter.execute).not.toHaveBeenCalled();
  });

  it("adopts verified native evidence by replay key without duplicating creation", async () => {
    const x = await fixture({ outcomeUnknown: true });
    x.adapter.lookup.mockImplementation(async () => ({
      state: "completed", fingerprint: x.adapter.verify.mock.calls[0][0].fingerprint, outcome: verified,
    }));
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "completed", kernelState: "done" });
    expect(x.adapter.lookup).toHaveBeenCalledExactlyOnceWith("reserved-key");
    expect(x.adapter.execute).not.toHaveBeenCalled();
  });

  it("does not act on ambiguous replay evidence or on an intent superseded while looking it up", async () => {
    const unknown = await fixture({ outcomeUnknown: true });
    unknown.adapter.lookup.mockResolvedValueOnce({ state: "completed", fingerprint: contentDigest("foreign"), outcome: verified });
    await expect(unknown.executor().runNext(unknown.attachment)).resolves.toMatchObject({ state: "paused", reason: "outcome_unknown" });
    expect(unknown.adapter.execute).not.toHaveBeenCalled();

    const obsolete = await fixture({ outcomeUnknown: true });
    obsolete.adapter.lookup.mockImplementationOnce(async () => { obsolete.stopMember(); return { state: "not_attempted" }; });
    await expect(obsolete.executor().runNext(obsolete.attachment)).resolves.toMatchObject({ state: "paused", reason: "intent_stale" });
    expect(obsolete.adapter.execute).not.toHaveBeenCalled();
  });

  it("does not treat a lapsed Reset lease as proof it is safe to replay", async () => {
    const x = await fixture({ kind: "reset", idempotent: true });
    await expect(requestReset(await x.operator.openV03(), resetParams)).resolves.toEqual({ status: "queued", intentId });
    // Model the kernel returning the abandoned dispatch to pending after lapse.
    // The new lease has a fresh epoch, but the first native attempt is unresolved.
    const lapsed = x.rows.get(intentId)!;
    lapsed.lease_epoch = 1;
    lapsed.outcome_unknown = true;
    x.adapter.lookup.mockResolvedValueOnce({ state: "unknown" });

    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({
      state: "paused", reason: "outcome_unknown", kernelState: "pending",
    });
    expect(x.adapter.lookup).toHaveBeenCalledExactlyOnceWith(resetParams.replay_key);
    expect(x.adapter.execute).not.toHaveBeenCalled();
    expect(x.requests.find(frame => frame.method === "driver.intent_report")?.params).toMatchObject({
      intent_id: intentId, lease_epoch: 2, outcome: { kind: "uncertain" },
    });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "pending_effect" });
    expect(x.adapter.execute).not.toHaveBeenCalled();
  });

  it("keeps an earlier uncertain attempt unresolved when today's preflight fails", async () => {
    const x = await fixture({ outcomeUnknown: true });
    x.adapter.verify.mockResolvedValueOnce(false);
    x.adapter.lookup.mockResolvedValueOnce({ state: "unknown" });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "outcome_unknown" });
    expect(x.adapter.lookup).toHaveBeenCalledExactlyOnceWith("reserved-key");
    expect(x.adapter.execute).not.toHaveBeenCalled();
    expect(x.requests.at(-1)?.params.outcome).toEqual({ kind: "uncertain" });
  });

  it.each([false, true])("reports uncertainty and pauses dependents with idempotent_lifecycle=%s", async idempotent => {
    const x = await fixture({ dependent: true, idempotent });
    x.adapter.execute.mockResolvedValueOnce({ ...verified, ready: false });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({
      state: "paused", reason: "outcome_unknown", kernelState: idempotent ? "pending" : "uncertain",
    });
    expect(x.requests.at(-1)?.params.outcome).toEqual({ kind: "uncertain" });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "pending_effect" });
    expect(x.requests.filter(frame => frame.method === "driver.intents")).toHaveLength(1);
    expect(x.rows.get(dependentId)?.state).toBe("pending");
  });

  it.each(["bind", "report"] as const)("recovers a committed %s with a lost reply across a new connection", async lose => {
    const x = await fixture({ kind: lose === "bind" ? "create" : "workspace", lose });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused" });
    expect(await x.gate.pending(x.fence)).toMatchObject({ claimId: intentId });
    const executor = x.executor(new EffectGate(() => 100, x.attachment.worker));
    const reconnected = await x.client.openV03();
    await expect(executor.recover(reconnected)).resolves.toBe(true);
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    expect(x.requests.slice(-2)).toContainEqual(expect.objectContaining(lose === "bind" ? {
      method: "operation.lookup", params: { method: "session.bind", operation_id: `${intentId}:1` },
    } : { method: "intent.list", params: expect.objectContaining({ swarm_id: swarmId }) }));
    expect(x.adapter.execute).toHaveBeenCalledTimes(1);
    expect(x.requests.filter(frame => frame.method === (lose === "bind" ? "session.bind" : "driver.intent_report"))).toHaveLength(1);
  });

  it("preserves the marker when a report never committed", async () => {
    const x = await fixture({ kind: "archive", lose: "before_report" });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused" });
    await expect(x.executor(new EffectGate(undefined, x.attachment.worker)).recover(await x.client.openV03())).resolves.toBe(false);
    expect(await x.gate.pending(x.fence)).toMatchObject({ claimId: intentId });
    expect(x.adapter.execute).toHaveBeenCalledTimes(1);
  });

  it("checks generation, policy, expiry and transition before crossing the native boundary", async () => {
    const staleTarget = await fixture({ kind: "archive" });
    staleTarget.changeTarget({ member: { id: "lead", generation: 4, binding: newBinding, session: newSession } });
    await expect(staleTarget.executor().runNext(staleTarget.attachment)).resolves.toMatchObject({ reason: "target_changed" });
    expect(staleTarget.adapter.execute).not.toHaveBeenCalled();

    const stalePolicy = await fixture();
    stalePolicy.shiftRevision();
    await expect(stalePolicy.executor().runNext(stalePolicy.attachment)).resolves.toMatchObject({ reason: "intent_stale" });
    expect(stalePolicy.adapter.execute).not.toHaveBeenCalled();

    const expired = await fixture({ outcomeUnknown: true });
    expired.adapter.lookup.mockImplementationOnce(async () => { expired.expire(); return { state: "not_attempted" }; });
    await expect(expired.executor().runNext(expired.attachment)).resolves.toMatchObject({ reason: "claim_changed" });
    expect(expired.adapter.execute).not.toHaveBeenCalled();

    const switching = await fixture();
    switching.adapter.verify.mockImplementationOnce(async () => { switching.switchWhileWorking(); return true; });
    await expect(switching.executor().runNext(switching.attachment)).resolves.toMatchObject({ reason: "authority_changed" });
    expect(switching.adapter.execute).not.toHaveBeenCalled();
  });

  it.each(["bind_required", "intent_required", "intent_stale"])("keeps native evidence after kernel refusal %s", async reason => {
    const bind = reason !== "bind_required";
    const x = await fixture({ kind: bind ? "create" : "archive", refuse: {
      method: bind ? "session.bind" : "driver.intent_report", code: "conflict", reason,
    } });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason });
    expect(await x.gate.pending(x.fence)).toMatchObject({ claimId: intentId });
    expect(x.adapter.execute).toHaveBeenCalledTimes(1);
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ reason: "pending_effect" });
  });

  it.each([["create", false], ["reset", false], ["create", true]] as const)(
    "recovers a %s that a termination superseded, then runs the cleanup of its session (an earlier attempt is unknown: %s)", async (kind, outcomeUnknown) => {
    const x = await fixture({ kind, outcomeUnknown });
    if (kind === "reset") await requestReset(await x.operator.openV03(), resetParams);
    const key = x.rows.get(intentId)!.replay_key;
    x.adapter.execute.mockImplementationOnce(async () => { x.supersede(); return verified; })
      .mockResolvedValueOnce({ kind: "done", evidence: "native-session-archived" });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "intent_stale" });
    // The marker would block the very cleanup that archives the session.
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "pending_effect" });

    const driver = await x.client.openV03();
    await expect(x.executor().recover(driver)).resolves.toBe(true);
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    expect(x.adapter.execute).toHaveBeenCalledTimes(1);

    const receipt = `intent-completion-${contentDigest(`${intentId}:1`).slice(7)}.json`;
    const retention = new JournalRetention(x.gate, 0);
    await expect(retention.compact(x.fence, driver)).resolves.toMatchObject({ removedOutcomes: 0 });
    expect(JSON.parse(await readFile(join(x.fence.directory, receipt), "utf8")))
      .toMatchObject({ completion: { method: "session.bind", params: { binding: newBinding } } });

    const attachment = await x.holder.attach(swarmId, 1);
    await expect(x.executor().runNext(attachment)).resolves.toMatchObject({ state: "completed", intentId: dependentId });
    expect(x.adapter.execute).toHaveBeenCalledTimes(2);
    expect(x.adapter.execute.mock.calls[1][0]).toMatchObject({ requestKey: key, intent: { kind: "cleanup" } });
    await expect(retention.compact(x.fence, driver)).resolves.toMatchObject({ removedOutcomes: 2 });
    expect(await readdir(x.fence.directory)).not.toContain(receipt);
  });

  it("keeps the receipt of an unbound session until a finished hand-back has ended that session", async () => {
    const x = await fixture();
    x.adapter.execute.mockImplementationOnce(async () => { x.supersede(); return verified; });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ reason: "intent_stale" });
    const driver = await x.client.openV03();
    await expect(x.executor().recover(driver)).resolves.toBe(true);
    const digest = contentDigest("hand-back");
    const mirrored = (done: boolean, agentId: string): MirrorRecord => ({ format: 1, handbackDigest: digest, done, lost: [],
      definition: { file: "team.yaml", before: digest, after: digest, text: "", changes: [], spawningStopped: false, unpublishedApply: false, aliasesWrittenOut: false },
      sessions: { archive: [{ agentId, replayKeys: [x.rows.get(intentId)!.replay_key] }], runtimeRemovals: [], receipts: [], mayStillRun: [],
        unexplained: [], inUse: [], mislabelled: [], withoutReceipt: [] } });
    const compact = () => new JournalRetention(x.gate, 0).compact(x.fence, driver);
    for (const [done, agentId] of [[false, newBinding.agent_id], [true, "other-agent"]] as const) {
      await saveMirrorRecord(x.fence, mirrored(done, agentId));
      await expect(compact()).resolves.toMatchObject({ removedOutcomes: 0 });
    }
    await saveMirrorRecord(x.fence, mirrored(true, newBinding.agent_id));
    await expect(compact()).resolves.toMatchObject({ removedOutcomes: 1 });
  });

  it("recovers a create whose lease lapsed only after a termination closed it", async () => {
    const options: FixtureOptions = { refuse: { method: "session.bind", code: "conflict", reason: "epoch_advanced" } };
    const x = await fixture(options);
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "epoch_advanced" });
    options.refuse = undefined;
    Object.assign(x.rows.get(intentId)!, { state: "uncertain", outcome_unknown: true });
    const driver = await x.client.openV03();
    await expect(x.executor().recover(driver)).resolves.toBe(false);
    // The kernel closes an uncertain create too, keeps its doubt and issues the cleanup.
    x.supersede();
    expect(x.rows.get(intentId)).toMatchObject({ state: "failed", outcome_unknown: true });
    await expect(x.executor().recover(driver)).resolves.toBe(true);
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    expect(x.adapter.execute).toHaveBeenCalledTimes(1);
  });

  it.each([["create", "superseded"], ["create", "expired"], ["reset", "superseded"], ["reset", "expired"]] as const)(
    "recovers a %s whose lapsed lease ended as %s, and keeps its receipt until the cleanup is done", async (kind, reason) => {
    const options: FixtureOptions = { kind, refuse: { method: "session.bind", code: "conflict", reason: "epoch_advanced" } };
    const x = await fixture(options);
    if (kind === "reset") await requestReset(await x.operator.openV03(), resetParams);
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "epoch_advanced" });
    options.refuse = undefined;
    // An idempotent lease lapses to `pending` and keeps its doubt. Only such an intent can expire.
    Object.assign(x.rows.get(intentId)!, { state: "pending", outcome_unknown: true });
    const driver = await x.client.openV03();
    await expect(x.executor().recover(driver)).resolves.toBe(false);
    x.supersede(reason);
    expect(x.rows.get(intentId)).toMatchObject({ state: "failed", reason, outcome_unknown: true });
    await expect(x.executor().recover(driver)).resolves.toBe(true);
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    expect(x.adapter.execute).toHaveBeenCalledTimes(1);

    const compact = () => new JournalRetention(x.gate, 0).compact(x.fence, driver);
    await expect(compact()).resolves.toMatchObject({ removedOutcomes: 0 });
    x.rows.get(dependentId)!.state = "done";
    // Any other reason leaves the doubt open, even with a finished cleanup.
    Object.assign(x.rows.get(intentId)!, { reason: "switch_abandoned" });
    await expect(compact()).resolves.toMatchObject({ removedOutcomes: 0 });
    Object.assign(x.rows.get(intentId)!, { reason });
    await expect(compact()).resolves.toMatchObject({ removedOutcomes: 1 });
  });

  it.each([true, false])("recovers a superseded create that the native side refused (retryable=%s)", async retryable => {
    const x = await fixture();
    x.adapter.execute.mockImplementationOnce(async () => {
      x.supersede();
      return { kind: "refused", retryable, reason: "native_refused", evidence: "verified-refusal" };
    });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "conflict" });
    const driver = await x.client.openV03();
    await expect(x.executor().recover(driver)).resolves.toBe(true);
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    // No session was started, so nothing has to be kept for the cleanup.
    await expect(new JournalRetention(x.gate, 0).compact(x.fence, driver)).resolves.toMatchObject({ removedOutcomes: 1 });
  });

  it.each([
    ["a newer lease", { lease_epoch: 2 }], ["a newer expired lease", { lease_epoch: 2, reason: "expired" }],
    ["the reason never_bound", { reason: "never_bound" }], ["the reason switch_abandoned", { reason: "switch_abandoned" }],
    ["the reason member_terminated", { reason: "member_terminated" }], ["the reason dependency_failed", { reason: "dependency_failed" }],
    ["no reason", { reason: undefined }], ["another state", { state: "cancelled" }], ["another replay key", { replay_key: "foreign-key" }],
    ["no listed intent", undefined],
  ] as const)("keeps the marker when the kernel shows %s instead of the superseded lease", async (_case, change) => {
    for (const outcome of [verified, { kind: "refused", retryable: true, reason: "native_refused", evidence: "verified-refusal" }] as const) {
      const x = await fixture();
      x.adapter.execute.mockImplementationOnce(async () => { x.supersede(); return outcome; });
      await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused" });
      const driver = await x.client.openV03();
      const row = { ...x.rows.get(intentId)! };
      // JSON has no `undefined`: a field without a value is left out.
      if (change) x.rows.set(intentId, JSON.parse(JSON.stringify({ ...row, ...change })));
      else x.rows.delete(intentId);
      await expect(x.executor().recover(driver)).resolves.toBe(false);
      expect(await x.gate.pending(x.fence)).toMatchObject({ claimId: intentId });
      // The exact proof still releases it.
      x.rows.set(intentId, row);
      await expect(x.executor().recover(driver)).resolves.toBe(true);
    }
  });

  it.each(["operation.lookup", "intent.list"])("keeps the marker when %s cannot be read", async method => {
    const options: FixtureOptions = {};
    const x = await fixture(options);
    x.adapter.execute.mockImplementationOnce(async () => { x.supersede(); return verified; });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "intent_stale" });
    options.refuse = { method, code: "conflict", reason: "not_attached" };
    const driver = await x.client.openV03();
    await expect(x.executor().recover(driver)).resolves.toBe(false);
    expect(await x.gate.pending(x.fence)).toMatchObject({ claimId: intentId });
    options.refuse = undefined;
    await expect(x.executor().recover(driver)).resolves.toBe(true);
  });

  it("keeps native evidence when a switch revokes the attachment in flight", async () => {
    const x = await fixture();
    x.adapter.execute.mockImplementationOnce(async () => { x.commitSwitch(); return verified; });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "epoch_advanced" });
    expect(x.attachment.signal.aborted).toBe(true);
    expect(await x.gate.pending(x.fence)).toMatchObject({ claimId: intentId });
  });

  it("pauses a dependent when publication is interrupted after a native write", async () => {
    const x = await fixture({ kind: "publish", dependent: true });
    const written: string[] = [];
    x.adapter.execute.mockImplementationOnce(async command => {
      written.push(command.files![0].path);
      throw new Error("Lost native result after one publication write.");
    });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "outcome_unknown" });
    await expect(x.executor().runNext(x.attachment)).resolves.toMatchObject({ state: "paused", reason: "pending_effect" });
    expect(written).toEqual(["plan.yaml"]);
    expect(x.rows.get(dependentId)?.state).toBe("pending");
    expect(x.adapter.execute).toHaveBeenCalledTimes(1);
  });
});
