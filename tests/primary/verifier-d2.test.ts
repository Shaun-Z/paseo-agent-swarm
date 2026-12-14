import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import contribute from "../../index.server";
import { readPrimaryToken } from "../../server/primary/settings-check";
import { KernelClient, KernelClientError, type KernelSession, type KernelV03Connection, type KernelV03Result } from "../../server/kernel-client";
import { DriverAttachment, EffectsBlocked } from "../../server/primary/attachment";
import { DriverLoop } from "../../server/primary/driver-loop";
import { EffectGate, type EffectMarker } from "../../server/primary/effect-gate";
import { FenceStore, switchOutcome, type FenceRecord } from "../../server/primary/fence-store";
import { consumeUnplannedDowngrade, digestHandback, type HandbackRecord } from "../../server/primary/downgrade";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { MessageExecutor, type NativeMessageAdapter } from "../../server/primary/message-executor";
import { PaseoAdapter, type SwarmView } from "../../server/primary/paseo-adapter";
import { PrimaryRuntime } from "../../server/primary/runtime";
import { applyResearch } from "../../server/research-team";
import { ControlStore } from "../../server/shadow/control-store";
import { HAND_BACK_FIRST } from "../../server/shadow/native-guard";
import { shadowPaths } from "../../server/shadow/paths";
import { MEMBER_LABEL, TEAM_LABEL } from "../../shared/research-team";
import { primarySettingNames } from "../../shared/kernel-rpc";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";
import { nodeId, suffix, swarmId } from "../kernel-client/fake-kernel";
import { offlineFixtures } from "../kernel-client/wire-v03-fixtures";
import { enrolmentFixture, operatorId } from "./enrolment-fixture";

vi.mock("../../server/primary/settings-check", async original => {
  const actual = await original<typeof import("../../server/primary/settings-check")>();
  return { ...actual, readPrimaryToken: vi.fn(async (...args: Parameters<typeof actual.readPrimaryToken>) => actual.readPrimaryToken(...args)) };
});

const installation = "88be64d9-e186-452b-a00f-983638e3c88e";
const driverA = "drv_" + suffix;
const driverB = "drv_" + suffix.slice(0, -1) + "1";
const digest = "sha256:" + "a".repeat(64);
const session = (index = 1) => ({ session_id: `sess_${suffix.slice(0, -1)}${index}`, epoch: 1 });
const effectFile = (operationId: string) => `effect-${createHash("sha256").update(operationId).digest("hex")}.json`;

function conn(role: "driver" | "operator", id: string, kernelHome: string,
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>): KernelV03Connection {
  return {
    kernelHome,
    session: {
      nodeId, version: "0.3", instanceId: "inst_" + suffix, maxFrame: 65536, capabilities: ["lifecycle"], scopes: [swarmId],
      principal: { kind: role, id }, peer: { transport: "unix" },
    } satisfies KernelSession,
    request: request as KernelV03Connection["request"],
    signal: new AbortController().signal,
  };
}

describe("D2-1 PaseoAdapter edge cases", () => {
  function adapterFixture() {
    const agents = new Map([
      ["agent-lead", { id: "agent-lead", workspaceId: "wks", provider: "claude", status: "idle", labels: { [TEAM_LABEL]: "team", [MEMBER_LABEL]: "lead" } }],
      ["agent-coder", { id: "agent-coder", workspaceId: "wks", provider: "codex", status: "initializing", labels: { [TEAM_LABEL]: "team", [MEMBER_LABEL]: "coder" } }],
    ]);
    const queues = new Map<string, { id: string; held: boolean }[]>();
    const timelines = new Map<string, object[]>();
    const send = vi.fn(async () => {});
    const paseo = {
      agents: {
        ref: (id: string) => ({
          id,
          refresh: async () => {
            const agent = agents.get(id);
            return agent ? { agent: { ...agent }, project: null } : null;
          },
          queue: { list: async () => ({ items: queues.get(id) ?? [] }) },
          timeline: { refetch: async () => ({ entries: (timelines.get(id) ?? []).map(item => ({ item })) }) },
          send,
          archive: async () => {},
        }),
      },
    };
    const view: SwarmView = {
      policyRevision: 4, placementRevision: 2, projectRef: "prj_1", workspaceRef: "wks",
      members: [
        { memberId: "lead", session: session(1), binding: { agentId: "agent-lead", provider: "claude" } },
        { memberId: "coder", session: session(2), binding: { agentId: "agent-coder", provider: "codex" } },
      ],
    };
    const adapter = new PaseoAdapter(paseo as never, "team", { view: async () => view, created: async () => new Map() });
    return { adapter, queues, timelines, send };
  }

  it("ignores matches in another session during findDelivery and maps initializing occupancy", async () => {
    const x = adapterFixture();
    const deliveryId = "dlv_" + suffix;
    x.queues.set("agent-lead", [{ id: deliveryId, held: false }]);
    x.timelines.set("agent-lead", [{ type: "user_message", text: "hi", clientMessageId: deliveryId }]);
    await expect(x.adapter.findDelivery("agent-coder", deliveryId)).resolves.toBeUndefined();
    await expect(x.adapter.occupancy()).resolves.toEqual([
      { session: session(1), state: "running" },
      { session: session(2), state: "initializing" },
    ]);
  });

  it("handles duplicate delivery_id sends without doubling queued items or inventing denials", async () => {
    const x = adapterFixture();
    const deliveryId = "dlv_" + suffix;
    const cmd = {
      delivery_id: deliveryId,
      recipient: { member_id: "coder", session: session(2), binding: { kind: "paseo" as const, agent_id: "agent-coder" } },
      message: {
        message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq: 1 }, from_member_id: "lead", to_member_id: "coder",
        thread_id: "t", summary: "s", body: "b",
      },
    };
    x.send.mockImplementationOnce(async () => {
      x.queues.set("agent-coder", [{ id: deliveryId, held: false }]);
    }).mockImplementationOnce(async () => {
      throw new Error("duplicate messageId");
    });
    expect(await x.adapter.messages.verify(cmd as never)).toBe(true);
    await expect(x.adapter.messages.send(cmd as never, async () => {})).resolves.toEqual({ kind: "handed_off", evidence: "paseo_accepted" });
    await expect(x.adapter.messages.send(cmd as never, async () => {})).resolves.toEqual({ kind: "handed_off", evidence: "paseo_queue" });
    expect(x.queues.get("agent-coder")).toHaveLength(1);
  });
});

describe("D2-3 switchOutcome partial-ours & unexplained table rows", () => {
  const revisions = { control: 1, mode: 4, driver: 1, worker: 1, placement: 1, policy: 1, lineage: 1 };
  const scope = { installation, projectRef: "prj_1", swarmId, nodeId, kernelHome: "/tmp/k" };
  const plan = {
    operationId: "op-planned", paramsDigest: digest, target: "kernel_primary" as const, approvalExpiresAt: 1000,
    expected: revisions, policyDigest: digest, lineageDigest: digest, differencesDigest: digest,
  };
  const barrier = { closedAt: 10, deadline: 1000 };
  const settlement = { manifestDigest: digest, quiescenceProof: digest, dispositions: [] };
  const localRecord = (mode: "shadow" | "kernel_primary", transitionId: string): FenceRecord => ({
    revision: 5, scope, mode, revisions, phase: "awaiting_receipt",
    plan: { ...plan, target: mode === "kernel_primary" ? "shadow" : "kernel_primary" },
    barrier, settlement, commitRequest: { transitionId, paramsDigest: digest },
  });
  const modeResult = (authority: "native" | "kernel", modeRev: number, opId: string, trnId: string, withHandback = false): KernelV03Result<"swarm.mode.get"> => ({
    record: { authority, native_mode: "shadow", mode_revision: modeRev, driver_epoch: 2, worker_generation: 1, placement_revision: 1 },
    policy_revision: 1, lineage_revision: 1,
    last_transition: { transition_id: trnId, operation_id: opId, from: "native", to: "kernel", phase: "committed", started_at_ms: 1, drain_deadline_ms: 2, committed_at_ms: 3 },
    ...(withHandback && { last_handback: { handback_id: "hbk_" + suffix, handback_digest: digest } }),
  });

  it("treats matching operation_id with different transition_id as not ours and rejects unexplained rows", () => {
    const trnA = "trn_" + suffix;
    const trnB = "trn_" + suffix.slice(0, -1) + "1";
    const cutover = localRecord("shadow", trnA);
    // Partial ours on mode_revision + 1 must NOT count as committed.
    expect(switchOutcome(modeResult("kernel", 5, "op-planned", trnB), cutover)).toBeUndefined();
    // Partial ours on mode_revision === start counts as unchanged (Row 1).
    expect(switchOutcome(modeResult("native", 4, "op-planned", trnB), cutover)).toEqual({ kind: "unchanged" });
    // Unexplained table combinations remain undefined.
    expect(switchOutcome(modeResult("native", 5, "other", trnB), cutover)).toBeUndefined();
    expect(switchOutcome(modeResult("kernel", 6, "op-planned", trnA), cutover)).toBeUndefined();
    expect(switchOutcome(modeResult("native", 6, "other", trnB, true), cutover)).toBeUndefined();
    const handback = localRecord("kernel_primary", trnA);
    expect(switchOutcome(modeResult("kernel", 5, "op-planned", trnB), handback)).toBeUndefined();
    expect(switchOutcome(modeResult("native", 6, "op-planned", trnA, true), handback)).toBeUndefined();
  });

  it("refuses an offline: false hand-back in consumeUnplannedDowngrade even without transition_id", async () => {
    const root = await mkdtemp(join(tmpdir(), "verifier-d2-offline-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const scope = { installation, swarmId, nodeId, projectRef: "prj_1", kernelHome: join(root, "k") };
    const enrolment = enrolmentFixture(scope);
    const fence = new FenceStore(root, scope, enrolment.control);
    await fence.initialize("kernel_primary", { control: 1, mode: 1, driver: 1, worker: 1, placement: 1, policy: 1, lineage: 1 });

    const { transition_id: _dropped, ...saved } = structuredClone(offlineFixtures.record.handback.header);
    const header: HandbackRecord["handback"]["header"] = {
      ...saved,
      handback_id: "hbk_" + suffix,
      node_id: nodeId,
      swarm_id: swarmId,
      operation_id: "terminal-downgrade",
      offline: false,
      revisions: {
        mode_revision: { before: 1, after: 2 },
        driver_epoch: { before: 1, after: 2 },
        placement_revision: { before: 1, after: 1 },
        policy_revision: { before: 1, after: 1 },
        lineage_revision: { before: 1, after: 1 },
      },
    };
    const policy = offlineFixtures.record.handback.policy;
    const handbackDigest = digestHandback({ header, policy, lineage: [], intents: [], deliveries: [] });
    header.handback_digest = handbackDigest;
    const operator = conn("operator", operatorId, scope.kernelHome, async (method, params) => {
      if (method !== "swarm.handback.get") throw new Error(`unexpected ${method}`);
      const part = String(params.part);
      return { handback_digest: handbackDigest, [part]: part === "header" ? header : part === "policy" ? policy : [] };
    });
    await expect(consumeUnplannedDowngrade(fence, operator, 1, { handback_id: header.handback_id, handback_digest: handbackDigest }, "shadow"))
      .rejects.toMatchObject({ reason: "handback_mismatch" });
  });
});

describe("D2-2 Rules A–E boundary guards in MessageExecutor", { timeout: 40_000 }, () => {
  async function execFixture(opts: {
    markerWorkerGen?: number;
    markerDriverEpoch?: number;
    markerPrincipal?: string;
    markerKind?: "delivery" | "intent";
    preSavedOutcome?: "accepted" | "unknown";
    now?: number;
    expiresAt?: number;
    withRecoveryWorker?: boolean;
  } = {}) {
    const root = await mkdtemp(join(tmpdir(), "verifier-d2-exec-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const scope = { installation, swarmId, nodeId, projectRef: "project", kernelHome: join(root, "k") };
    await mkdir(scope.kernelHome, { mode: 0o700 });
    const enrolment = enrolmentFixture(scope);
    await initializeWorkerGenerations(root, installation);
    // Advance worker generation up to max(1, markerWorkerGen) or 2 so older vs current vs newer are testable.
    let worker = (await WorkerGeneration.start(root, enrolment.control()))!;
    if ((opts.markerWorkerGen ?? 1) === 1 && !opts.preSavedOutcome && opts.markerPrincipal !== driverB) {
      // Optionally advance to gen 2 if caller sets markerWorkerGen: 1.
    }
    const fence = new FenceStore(root, scope, enrolment.control);
    await fence.initialize("kernel_primary", { control: 1, mode: 1, driver: 4, worker: 0, placement: 1, policy: 3, lineage: 2 });
    let clock = opts.now ?? 1_000;
    const gate = new EffectGate(() => clock, opts.withRecoveryWorker === false ? undefined : worker);
    const find = vi.fn<NativeMessageAdapter["find"]>(async () => undefined);
    const executor = new MessageExecutor(fence, gate, { verify: async () => true, send: async () => ({ kind: "unknown" }), find });

    const operationId = `dlv_${suffix}:1`;
    const marker: EffectMarker = {
      kind: opts.markerKind ?? "delivery",
      claimId: opts.markerKind === "intent" ? `int_${suffix}` : `dlv_${suffix}`,
      leaseEpoch: 1,
      operationId,
      requestKey: `dlv_${suffix}`,
      nativeHandle: "agent-coder",
      expectedBinding: `${session(2).session_id}:1`,
      expiresAt: opts.expiresAt ?? 10_000,
      fenceRevision: 1,
      controlRevision: 1,
      placementRevision: 1,
      ...(opts.markerKind !== "intent" && { message: { origin_node: nodeId, origin_seq: 1 } }),
      status: "may_have_run",
      journalId: randomUUID(),
      swarmId,
      workerGeneration: opts.markerWorkerGen ?? worker.number,
      driverEpoch: opts.markerDriverEpoch ?? 4,
      modeRevision: 1,
      startedAt: 500,
      principalId: opts.markerPrincipal ?? driverA,
    };
    await writeFile(join(fence.directory, "pending-effect.json"), JSON.stringify(marker), { mode: 0o600 });
    if (opts.preSavedOutcome) {
      await writeFile(join(fence.directory, effectFile(operationId)), JSON.stringify({
        marker, result: { outcome: opts.preSavedOutcome, evidence: "paseo_timeline" },
      }), { mode: 0o600 });
    }
    const pendingExists = async () => (await gate.pending(fence)) !== undefined;
    const effectExists = async () => (await gate.savedOutcome(fence, marker)) !== undefined;
    return { root, scope, enrolment, worker, fence, gate, executor, marker, find, setClock: (t: number) => { clock = t; },
      nextWorker: async () => (await WorkerGeneration.start(root, enrolment.control()))!, pendingExists, effectExists };
  }

  it("Rule A1: keeps block when driver.report returns stale_lease and fresh message.get sees dispatching", async () => {
    const x = await execFixture();
    const calls: string[] = [];
    const driver = conn("driver", driverA, x.scope.kernelHome, async method => {
      calls.push(method);
      if (method === "driver.report") throw new KernelClientError("stale_lease", "closed or requeued");
      throw new Error(`unexpected ${method}`);
    });
    const operator = conn("operator", operatorId, x.scope.kernelHome, async method => {
      calls.push(`op:${method}`);
      if (method === "message.get") return { message: { delivery: { delivery_id: x.marker.claimId, state: "dispatching", outcome_unknown: false } } };
      throw new Error(`unexpected ${method}`);
    });
    const attachment = new DriverAttachment(driver, x.worker, swarmId, 4, 1, () => 1_000);
    await expect(x.executor.settleUnknown(attachment, operator)).resolves.toBe(false);
    expect(await x.pendingExists()).toBe(true);
    expect(calls).toEqual(["op:message.get", "driver.report", "op:message.get", "driver.report", "op:message.get", "driver.report"]);
  });

  it("Rule A1: releases closed-lease uncertain on the same attachment after stale_lease without lookup", async () => {
    const x = await execFixture({ markerDriverEpoch: 4 });
    const driver = conn("driver", driverA, x.scope.kernelHome, async method => {
      if (method === "driver.report") throw new KernelClientError("stale_lease", "requeued and expired");
      throw new Error(`unexpected ${method}`);
    });
    const operator = conn("operator", operatorId, x.scope.kernelHome, async () => ({
      message: { delivery: { delivery_id: x.marker.claimId, state: "uncertain", outcome_unknown: true } },
    }));
    const attachment = new DriverAttachment(driver, x.worker, swarmId, 4, 1, () => 1_000);
    await expect(x.executor.settleUnknown(attachment, operator)).resolves.toBe(true);
    expect(await x.pendingExists()).toBe(false);
    expect(x.find).not.toHaveBeenCalled();
  });

  it("Rule A3: keeps block when swarm.mode.get returns a different driver_epoch after reconcile omits handed_off", async () => {
    const x = await execFixture({ markerDriverEpoch: 4 });
    x.find.mockResolvedValue("timeline");
    let modeEpoch = 6; // Connection lost the Swarm between reconcile and mode.get
    const driver = conn("driver", driverA, x.scope.kernelHome, async method => {
      if (method === "driver.reconcile") return { resolved: [], stale_sessions: [] };
      if (method === "swarm.mode.get") return { record: { driver_epoch: modeEpoch, worker_generation: x.worker.number } };
      throw new Error(`unexpected ${method}`);
    });
    const operator = conn("operator", operatorId, x.scope.kernelHome, async () => ({
      message: { delivery: { delivery_id: x.marker.claimId, state: "uncertain", outcome_unknown: true } },
    }));
    const attachment = new DriverAttachment(driver, x.worker, swarmId, 5, 1, () => 1_000);
    await expect(x.executor.settleUnknown(attachment, operator)).resolves.toBe(false);
    expect(await x.pendingExists()).toBe(true);
    // Now mode.get confirms current attachment epoch (5): release completes and keeps accepted in effect-<hash>.json.
    modeEpoch = 5;
    await expect(x.executor.settleUnknown(attachment, operator)).resolves.toBe(true);
    expect(await x.pendingExists()).toBe(false);
    expect(await x.gate.readOutcome(x.fence, effectFile(x.marker.operationId))).toMatchObject({ result: { outcome: "accepted" } });
  });

  it("Rule A foreign principal + B generation guards: waits on dispatching/newer gen, releases on older/same gen without report", async () => {
    const x = await execFixture({ markerPrincipal: driverA, markerWorkerGen: 1, preSavedOutcome: "accepted" });
    const w2 = await x.nextWorker();
    const driverCalls: string[] = [];
    let state: "dispatching" | "uncertain" = "dispatching";
    let kernelWorkerGen = 1; // Not superseded yet on the kernel!
    const driver = conn("driver", driverB, x.scope.kernelHome, async method => {
      driverCalls.push(method);
      if (method === "swarm.mode.get") return { record: { driver_epoch: 5, worker_generation: kernelWorkerGen } };
      throw new Error(`forbidden driver call ${method}`);
    });
    const operator = conn("operator", operatorId, x.scope.kernelHome, async () => ({
      message: { delivery: { delivery_id: x.marker.claimId, state, outcome_unknown: true } },
    }));
    // 1) Newer workerGeneration (marker=2 > current=1): refuses release even on uncertain!
    const att1 = new DriverAttachment(driver, x.worker, swarmId, 5, 1, () => 1_000);
    await writeFile(join(x.fence.directory, "pending-effect.json"), JSON.stringify({ ...x.marker, workerGeneration: 2 }), { mode: 0o600 });
    state = "uncertain";
    await expect(x.executor.settleUnknown(att1, operator)).resolves.toBe(false);
    expect(await x.pendingExists()).toBe(true);

    // 2) Not-yet-superseded generation on kernel (marker=1, current=2, kernel.worker_generation=1): refuses release!
    await writeFile(join(x.fence.directory, "pending-effect.json"), JSON.stringify(x.marker), { mode: 0o600 });
    const att2 = new DriverAttachment(driver, w2, swarmId, 5, 1, () => 1_000);
    await expect(x.executor.settleUnknown(att2, operator)).resolves.toBe(false);
    expect(await x.pendingExists()).toBe(true);
    kernelWorkerGen = 2;

    // 3) Dispatching waits for older generation (no driver.report called).
    state = "dispatching";
    await expect(x.executor.settleUnknown(att2, operator)).resolves.toBe(false);
    expect(driverCalls.filter(m => m === "driver.report" || m === "driver.reconcile")).toEqual([]);

    // 4) Same generation with swapped principal releases once settled here; older gen on uncertain releases even with saved accepted.
    state = "uncertain";
    await expect(x.executor.settleUnknown(att2, operator)).resolves.toBe(true);
    expect(await x.pendingExists()).toBe(false);
    expect(driverCalls.filter(m => m === "driver.report" || m === "driver.reconcile")).toEqual([]);
    expect(x.find).not.toHaveBeenCalled();

    // Same workerGeneration (marker=2, worker=w2) also releases via callIsOver fast-path.
    const sameGenMarker: EffectMarker = { ...x.marker, workerGeneration: w2.number, journalId: randomUUID(), operationId: `dlv_${suffix}:2` };
    await writeFile(join(x.fence.directory, "pending-effect.json"), JSON.stringify(sameGenMarker), { mode: 0o600 });
    await expect(x.executor.settleUnknown(att2, operator)).resolves.toBe(true);
    expect(await x.pendingExists()).toBe(false);
  });

  it("Rule A pruned message: releases when Swarm is in Operator scope, keeps block on out-of-scope not_found or internal", async () => {
    const x = await execFixture();
    const driver = conn("driver", driverA, x.scope.kernelHome, async () => { throw new Error("unexpected driver call"); });
    const att = new DriverAttachment(driver, x.worker, swarmId, 5, 1, () => 1_000);
    // Out-of-scope Operator: both message.get and swarm.mode.get return not_found -> keeps block!
    const outOfScopeOp = conn("operator", operatorId, x.scope.kernelHome, async () => {
      throw new KernelClientError("not_found", "unknown swarm");
    });
    await expect(x.executor.settleUnknown(att, outOfScopeOp)).rejects.toMatchObject({ code: "not_found" });
    expect(await x.pendingExists()).toBe(true);

    // Internal error on message.get -> keeps block!
    const internalOp = conn("operator", operatorId, x.scope.kernelHome, async () => {
      throw new KernelClientError("internal", "boom");
    });
    await expect(x.executor.settleUnknown(att, internalOp)).rejects.toMatchObject({ code: "internal" });
    expect(await x.pendingExists()).toBe(true);

    // In-scope pruned message -> releases cleanly!
    const inScopeOp = conn("operator", operatorId, x.scope.kernelHome, async method => {
      if (method === "message.get") throw new KernelClientError("not_found", "pruned");
      return { record: { driver_epoch: 4 } };
    });
    await expect(x.executor.settleUnknown(att, inScopeOp)).resolves.toBe(true);
    expect(await x.pendingExists()).toBe(false);
  });

  it("Rule B & Rule D & intents: ignores wall clock jumps, writes effect-<hash> before unlink, and never clears intent markers", async () => {
    // 1) Forward +300s clock jump while dispatching stays blocked.
    const fwd = await execFixture({ now: 1_000 });
    fwd.setClock(400_000); // well past expiresAt=10_000
    const driver1 = conn("driver", driverA, fwd.scope.kernelHome, async m => {
      if (m === "driver.report") return { state: "dispatching" };
      throw new Error(`unexpected ${m}`);
    });
    const opDispatching = conn("operator", operatorId, fwd.scope.kernelHome, async () => ({
      message: { delivery: { delivery_id: fwd.marker.claimId, state: "dispatching", outcome_unknown: false } },
    }));
    await expect(fwd.executor.settleUnknown(new DriverAttachment(driver1, fwd.worker, swarmId, 4, 1, () => 400_000), opDispatching)).resolves.toBe(false);
    expect(await fwd.pendingExists()).toBe(true);

    // 2) Backward clock jump (now and Date.now() both << future expiresAt) while uncertain still releases, AND Rule D writes effect-<hash>.json BEFORE #release.
    const futureExpiry = Date.now() + 3_600_000;
    const bwd = await execFixture({ now: 500, expiresAt: futureExpiry, withRecoveryWorker: false });
    const driver2 = conn("driver", driverA, bwd.scope.kernelHome, async () => ({ state: "uncertain" }));
    const opUncertain = conn("operator", operatorId, bwd.scope.kernelHome, async () => ({
      message: { delivery: { delivery_id: bwd.marker.claimId, state: "uncertain", outcome_unknown: true } },
    }));
    // Fail #release intentionally with missing recoveryWorker: effect-<hash> must already be on disk while pending remains!
    await expect(bwd.executor.settleUnknown(new DriverAttachment(driver2, bwd.worker, swarmId, 4, 1, () => 400), opUncertain))
      .rejects.toMatchObject({ reason: "release_worker_unknown" });
    expect(await bwd.effectExists()).toBe(true);
    expect(await bwd.pendingExists()).toBe(true);

    // With valid recoveryWorker and backward clock (400 and Date.now() << futureExpiry), release succeeds.
    const ok = await execFixture({ now: 400, expiresAt: futureExpiry });
    await expect(ok.executor.settleUnknown(new DriverAttachment(driver2, ok.worker, swarmId, 4, 1, () => 400), opUncertain)).resolves.toBe(true);
    expect(await ok.pendingExists()).toBe(false);
    expect(await ok.effectExists()).toBe(true);

    // 3) Intent marker with a saved resolution stays blocked by MessageExecutor.settleUnknown.
    const intentCase = await execFixture({ markerKind: "intent" });
    await writeFile(join(intentCase.fence.directory, `resolution-${intentCase.marker.journalId}.json`), JSON.stringify({
      marker: intentCase.marker,
      decision: { source: "kernel", disposition: "uncertain", evidence: "kernel_uncertain" },
      at: 1_000,
    }), { mode: 0o600 });
    await expect(intentCase.executor.settleUnknown(new DriverAttachment(driver2, intentCase.worker, swarmId, 4, 1), opUncertain)).resolves.toBe(false);
    expect(await intentCase.pendingExists()).toBe(true);
  });
});

describe("D2-2b / D2-4 activation off & HAND_BACK_FIRST hint", () => {
  async function hostFiles(home: string) {
    const kernelHome = join(home, "kernel");
    await mkdir(kernelHome, { mode: 0o700 });
    const binaryPath = join(home, "kernel-bin"), executable = "fixture executable";
    await writeFile(binaryPath, executable, { mode: 0o700 });
    const operatorTokenPath = join(home, "operator.token"), driverTokenPath = join(home, "driver.token");
    for (const path of [operatorTokenPath, driverTokenPath]) {
      await writeFile(path, `${Buffer.alloc(32, 7).toString("base64url")}\n`, { mode: 0o600 });
    }
    return { kernelHome, binaryPath, binarySha256: createHash("sha256").update(executable).digest("hex"), operatorTokenPath, driverTokenPath };
  }
  async function homeTree(home: string) {
    const entries = await readdir(home, { recursive: true, withFileTypes: true });
    return Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
      const path = join(entry.parentPath, entry.name);
      return `${relative(home, path)} ${createHash("sha256").update(await readFile(path)).digest("hex")}`;
    }).sort());
  }
  const shadowRow = () => ({ key: randomUUID(), projectId: "prj_1", workspaceId: "wks", teamId: "team", definition: ".agents/swarms/research.yaml",
    placementRevision: 1, mode: "shadow" as const, modeRevision: 1, nodeId, kernelProjectId: "proj_" + suffix, swarmId,
    baselineRevision: 1, baselineTrusted: true });

  it.each(["no kernel settings", "settings without an enrolled Swarm", "a Swarm in Shadow"] as const)(
    "leaves %s on Paseo: no loop, retry timer, connection or new file on start, wake and RPC", async host => {
      const f = await createServerFixture();
      const home = await realpath(await mkdtemp(join(tmpdir(), "vd29c-host-")));
      onTestFinished(async () => { vi.restoreAllMocks(); await f.cleanup(); await rm(home, { recursive: true, force: true }); });
      const paths = shadowPaths(home)!;
      let values: Record<string, string> = {};
      if (host !== "no kernel settings") values = await hostFiles(home);
      if (host !== "no kernel settings") {
        const store = new ControlStore(paths);
        await store.initialize(f.ctx.paseo);
        if (host === "a Swarm in Shadow") {
          const snap = await store.refresh(f.ctx.paseo);
          if (snap.state !== "ready") throw new Error("unexpected");
          await store.update(f.ctx.paseo, snap.index.revision, { id: randomUUID(), action: "test" }, draft => { draft.enrolments.push(shadowRow()); });
        }
      }
      const before = await homeTree(home), timers: number[] = [];
      const settingsRead = vi.fn(async () => ({ status: "ready" as const, revision: "1", values }));
      const runtime = new PrimaryRuntime({ read: settingsRead }, paths, async () => true);
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const realSetTimeout = globalThis.setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((work: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        if (delay === 30_000) timers.push(delay);
        return realSetTimeout(work, delay, ...args);
      }) as typeof setTimeout);
      const start = vi.spyOn(DriverLoop.prototype, "start").mockImplementation(() => {});
      const open = vi.spyOn(KernelClient.prototype, "openV03").mockRejectedValue(new Error("A connection was opened."));
      const connect = vi.spyOn(KernelClient.prototype, "connect").mockRejectedValue(new Error("A connection was opened."));
      const settle = async () => { await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setTimeout(resolve, 30)); };
      vi.mocked(readPrimaryToken).mockClear();

      runtime.called(f.ctx.paseo);
      await settle();
      now += 6_000; runtime.wake(f.ctx.paseo);
      await settle();
      now += 6_000;
      const state = await runtime.state("wks", f.ctx.paseo);
      if (host === "no kernel settings") {
        expect(state).toMatchObject({ charge: "paseo", enrolled: false, missing: [...primarySettingNames], supported: true });
      }
      now += 6_000; await runtime.checkSettings({ values: {} }, f.ctx.paseo);
      now += 6_000; await runtime.heldMessages("wks", f.ctx.paseo);
      await settle();

      expect(start).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      expect(timers).toEqual([]);
      expect(vi.mocked(readPrimaryToken)).not.toHaveBeenCalled();
      expect(await homeTree(home)).toEqual(before);
      await runtime.stop();
    });

  it.each(["no kernel settings", "settings without an enrolled Swarm", "a Swarm in Shadow"] as const)(
    "keeps %s on Paseo through the plugin entry for an RPC, Apply, a tool, turn end and session open", async host => {
      const f = await createServerFixture();
      const home = await realpath(await mkdtemp(join(tmpdir(), "vd29c-entry-")));
      onTestFinished(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await f.cleanup(); await rm(home, { recursive: true, force: true }); });
      vi.stubEnv("PASEO_HOME", home);
      const paths = shadowPaths(home)!;
      let values: Record<string, string> = {};
      if (host !== "no kernel settings") values = await hostFiles(home);
      if (host !== "no kernel settings") {
        const store = new ControlStore(paths);
        await store.initialize(f.ctx.paseo);
        if (host === "a Swarm in Shadow") {
          const snap = await store.refresh(f.ctx.paseo);
          if (snap.state !== "ready") throw new Error("unexpected");
          await store.update(f.ctx.paseo, snap.index.revision, { id: randomUUID(), action: "test" }, draft => { draft.enrolments.push(shadowRow()); });
        }
      }
      const before = await homeTree(home), timers: number[] = [];
      const realSetTimeout = globalThis.setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((work: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        if (delay === 30_000) timers.push(delay);
        return realSetTimeout(work, delay, ...args);
      }) as typeof setTimeout);
      const start = vi.spyOn(DriverLoop.prototype, "start").mockImplementation(() => {});
      const open = vi.spyOn(KernelClient.prototype, "openV03").mockRejectedValue(new Error("A connection was opened."));
      const connect = vi.spyOn(KernelClient.prototype, "connect").mockRejectedValue(new Error("A connection was opened."));
      const called = vi.spyOn(PrimaryRuntime.prototype, "called");
      const wake = vi.spyOn(PrimaryRuntime.prototype, "wake");
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      vi.mocked(readPrimaryToken).mockClear();
      const settingsRead = vi.fn(async () => ({ status: "ready" as const, revision: "1", values }));
      const rpcs = new Map<string, { rpc: { input: { parse(value: unknown): unknown } }; handler: (input: never, context: never) => unknown }>();
      const hooks = new Map<string, (input: never, context: never) => unknown>();
      const stop = contribute({
        handle: (rpc: { name: string; input: { parse(value: unknown): unknown } }, handler: (input: never, context: never) => unknown) => { rpcs.set(rpc.name, { rpc, handler }); },
        addHook: (name: string, handler: (input: never, context: never) => unknown) => { hooks.set(name, handler); },
        registerSettings: () => ({ read: settingsRead }),
        notifications: { send: async () => ({ status: "sent" }) },
      } as never);
      called.mockClear();
      wake.mockClear();
      const settle = async () => { await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setTimeout(resolve, 100)); };
      const callRpc = async <T,>(name: string, input: unknown): Promise<T> => {
        const entry = rpcs.get(name)!;
        const result = await entry.handler(entry.rpc.input.parse(input) as never, f.ctx as never) as T;
        await settle();
        return result;
      };
      const stateResult = await callRpc<Record<string, unknown>>("kernel.state", { workspaceId: "wks" });
      expect(called.mock.calls.length).toBeGreaterThanOrEqual(1);
      const calledAfterRpc = called.mock.calls.length;
      now += 6_000;
      const applied = await callRpc<Record<string, unknown>>("research.apply", { workspaceId: "wks", team: teamFixture(), bindings: {} });
      expect(applied).toMatchObject({ workspaceId: "wks", file: expect.any(String) });
      expect(called.mock.calls.length).toBeGreaterThan(calledAfterRpc);
      const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead");
      expect(lead).toBeDefined();
      const request = { agentId: lead!.id, workspaceId: "wks", cwd: f.root, provider: lead!.provider, purpose: "interactive", reason: "resume",
        title: lead!.id, background: false, labels: lead!.labels, metadata: {}, tools: [], mcpServers: {}, env: {} };
      now += 6_000;
      const wakeBeforeOpen = wake.mock.calls.length, calledBeforeOpen = called.mock.calls.length;
      const opened = await hooks.get("agent.open.before")!({ request } as never, f.ctx as never) as
        { tools?: { name: string; execute(input: unknown, context: unknown): unknown }[] } | undefined;
      expect(opened?.tools?.map(item => item.name)).toEqual(expect.arrayContaining(["swarm_model_guide", "team_send_message"]));
      expect(wake.mock.calls.length).toBeGreaterThan(wakeBeforeOpen);
      expect(called.mock.calls.length).toBeGreaterThan(calledBeforeOpen);
      const tool = opened!.tools!.find(item => item.name === "swarm_model_guide")!;
      const calledBeforeTool = called.mock.calls.length;
      const toolResult = await tool.execute({}, { agent: { id: lead!.id, workspaceId: "wks" }, cwd: f.root }) as Record<string, unknown>;
      expect(toolResult).not.toMatchObject({ isError: true });
      expect(toolResult).toHaveProperty("text");
      expect(called.mock.calls.length).toBeGreaterThan(calledBeforeTool);
      await settle();
      now += 6_000;
      const wakeBeforeTurn = wake.mock.calls.length, calledBeforeTurn = called.mock.calls.length;
      await hooks.get("agent.turn.after")!({ agent: { id: lead!.id, workspaceId: "wks" }, outcome: { kind: "completed" },
        turnId: randomUUID() } as never, f.ctx as never);
      await settle();
      await vi.waitFor(() => expect(wake.mock.calls.length).toBeGreaterThan(wakeBeforeTurn), { timeout: 2_000, interval: 20 });
      expect(called.mock.calls.length).toBeGreaterThan(calledBeforeTurn);
      now += 6_000;
      const wakeBeforeSecondOpen = wake.mock.calls.length;
      const reopened = await hooks.get("agent.open.before")!({ request } as never, f.ctx as never) as
        { tools?: { name: string }[] } | undefined;
      expect(reopened?.tools?.map(item => item.name)).toEqual(opened!.tools!.map(item => item.name));
      expect(wake.mock.calls.length).toBeGreaterThan(wakeBeforeSecondOpen);
      await settle();

      expect(stateResult).toMatchObject({ charge: "paseo" });
      expect(start).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      expect(timers).toEqual([]);
      expect(vi.mocked(readPrimaryToken)).not.toHaveBeenCalled();
      expect(await homeTree(home)).toEqual(before);
      await stop();
    });

  it("starts the Driver loop for a switched Swarm on wake", async () => {
    const f = await createServerFixture();
    const home = await realpath(await mkdtemp(join(tmpdir(), "vd29c-loop-")));
    onTestFinished(async () => { vi.restoreAllMocks(); await f.cleanup(); await rm(home, { recursive: true, force: true }); });
    const paths = shadowPaths(home)!, values = await hostFiles(home);
    const store = new ControlStore(paths);
    await store.initialize(f.ctx.paseo);
    const first = await store.refresh(f.ctx.paseo);
    if (first.state !== "ready") throw new Error("unexpected");
    await store.update(f.ctx.paseo, first.index.revision, { id: randomUUID(), action: "test" }, draft => {
      draft.enrolments.push({ ...shadowRow(), primaryFence: true });
    });
    const snap = await store.refresh(f.ctx.paseo);
    if (snap.state !== "ready") throw new Error("unexpected");
    const index = snap.index;
    const fence = new FenceStore(paths.control, { installation: index.installation, projectRef: "prj_1", swarmId, nodeId, kernelHome: values.kernelHome! },
      () => ({ state: "ready", index }), Date.now, async () => {});
    await fence.initialize("kernel_primary", { control: index.revision, mode: 1, driver: 0, worker: 0, placement: 1, policy: 1, lineage: 1 });
    await initializeWorkerGenerations(paths.control, index.installation);
    const connection = {
      kernelHome: values.kernelHome!, signal: new AbortController().signal,
      session: { nodeId, version: "0.3", instanceId: "inst_" + suffix, maxFrame: 65536, capabilities: ["availability"], scopes: [swarmId],
        principal: { kind: "operator", id: operatorId }, peer: { transport: "unix" } },
      request: async (method: string) => {
        if (method === "swarm.mode.get") return { record: { authority: "kernel", mode_revision: 1, placement_revision: 1, driver_epoch: 0,
          worker_generation: 0, placement: { project_ref: "prj_1", workspace_ref: "wks" } }, policy_revision: 1, lineage_revision: 1 };
        throw new Error(`unexpected ${method}`);
      },
    };
    vi.spyOn(KernelClient.prototype, "openV03").mockResolvedValue(connection as never);
    vi.spyOn(KernelClient.prototype, "close").mockImplementation(() => {});
    const start = vi.spyOn(DriverLoop.prototype, "start").mockImplementation(() => {});
    const runtime = new PrimaryRuntime({ read: async () => ({ status: "ready" as const, revision: "1", values }) }, paths, async () => true);
    runtime.wake(f.ctx.paseo);
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce(), { timeout: 10_000, interval: 20 });
    await runtime.stop();
  }, 20_000);

  it("includes HAND_BACK_FIRST on native RPC refusal when a Swarm is primary-fenced", async () => {
    const home = await mkdtemp(join(tmpdir(), "verifier-d2-hint-"));
    vi.stubEnv("PASEO_HOME", home);
    const f = await createServerFixture();
    onTestFinished(async () => { vi.unstubAllEnvs(); await f.cleanup(); await rm(home, { recursive: true, force: true }); });
    const team = teamFixture();
    const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    const store = new ControlStore(shadowPaths(home)!);
    await store.initialize(f.ctx.paseo);
    const snap = await store.refresh(f.ctx.paseo);
    if (snap.state !== "ready") throw new Error("unexpected");
    await store.update(f.ctx.paseo, snap.index.revision, { id: randomUUID(), action: "test" }, draft => {
      draft.enrolments.push({
        key: randomUUID(), projectId: "prj_1", workspaceId: "wks", teamId: team.id, definition: relative(f.root, applied.file),
        placementRevision: 1, mode: "shadow" as const, modeRevision: 1, nodeId, kernelProjectId: "proj_" + suffix, swarmId,
        baselineRevision: 1, baselineTrusted: true, primaryFence: true,
      });
    });
    await expect(applyResearch({ workspaceId: "wks", team: { ...team, goal: "Changed" }, bindings: {} }, f.ctx))
      .rejects.toThrow(HAND_BACK_FIRST);
  });
});
