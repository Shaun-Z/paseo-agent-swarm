import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { digest } from "../../server/shadow/policy";
import { readKernelFeed, saveKernelFeed } from "../../server/kernel-feed";
import { digestHandback } from "../../server/primary/downgrade";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { approveHandback, handBack, settleAuthority } from "../../server/primary/handback-run";
import { endKernelPeriod, ownedByAnother, startKernelPeriod, unsavedMessages } from "../../server/primary/kernel-period";
import { OfflineKernel } from "../../server/primary/offline-kernel";
import { PrimaryTransition } from "../../server/primary/transition";
import type { StructuredFeedMessage } from "../../shared/team-feed";
import { offlineFixtures } from "../kernel-client/wire-v03-fixtures";
import { enrolmentFixture } from "./enrolment-fixture";
import { contentDigest } from "../../server/primary/content-bundles";

const feedMsg = (seq: number, deliveryId: string): StructuredFeedMessage => ({
  deliveryId,
  seq,
  timestamp: 1_700_000_000_000 + seq * 1000,
  fromMemberId: "lead",
  fromAgentId: "ag-lead",
  toMemberId: "dev",
  toAgentId: "ag-dev",
  threadId: "t1",
  summary: `msg ${seq}`,
  body: `body ${seq}`,
});

it("readKernelFeed sorts out-of-order entries, skips corrupt lines, and handles missing files", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vd26d-feed-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const teamId = "team-1";

  await expect(readKernelFeed(root, teamId, 10)).resolves.toEqual({ messages: [], older: 0 });

  await saveKernelFeed(root, teamId, [feedMsg(3, "d3"), feedMsg(1, "d1")]);
  const feedPath = join(root, ".agents", "paseo-agent-swarm", teamId, "feed-kernel.jsonl");
  await writeFile(feedPath, [
    JSON.stringify(feedMsg(3, "d3")),
    "{not-valid-json",
    JSON.stringify(feedMsg(1, "d1")),
    JSON.stringify(feedMsg(2, "d2")),
  ].join("\n") + "\n");

  const page = await readKernelFeed(root, teamId, 10);
  expect(page.messages.map(m => m.seq)).toEqual([1, 2, 3]);
  expect(page.older).toBe(0);
});

it("settleAuthority calls takeOver for an adopting Operator even without a downgrade outcome", async () => {
  const takeOver = vi.fn(async () => ({ phase: "stable", mode: "kernel_primary", revision: 3 }));
  const fence = {
    scope: { swarmId: "swarm_00000000000000000000000000" },
    read: async () => ({
      phase: "blocking", mode: "kernel_primary", revision: 2,
      binding: { operatorId: "op_old" },
      plan: { operationId: "op-1", target: "off", expected: { mode: 1 } },
    }),
  } as unknown as FenceStore;
  const planner = { takeOver } as unknown as PrimaryTransition;
  const connection = {
    session: { principal: { id: "op_adopting" } },
    request: async (method: string) => {
      if (method === "swarm.mode.get") return { record: { authority: "kernel", mode_revision: 1 } };
      throw new Error("unexpected " + method);
    },
  } as never;

  await settleAuthority({ fence, planner, connection }, { close: async () => [] });
  expect(takeOver).toHaveBeenCalledWith(connection, 2);
});

it("handBack ignores a saved run file whose operation_id does not match the open fence plan", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vd26d-hb-")));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);
  await writeFile(join(dir, "handback-run.json"), JSON.stringify({
    format: 1,
    approveBefore: Date.now() + 60_000,
    begin: {
      swarm_id: "swarm_00000000000000000000000000",
      operation_id: "handback:other-op",
      to: "native",
      native_mode: "off",
      expected_mode_revision: 1,
      expected_policy_revision: 1,
      expected_lineage_revision: 1,
      expected_placement_revision: 1,
      expected_driver_epoch: 1,
      drain_timeout_ms: 60_000,
      host: { control_revision: 1, worker_ref: "worker:1", barrier: { closed_at_ms: 1000, workers_quiesced: true } },
    },
  }), { mode: 0o600 });
  const fence = {
    directory: dir,
    scope: { swarmId: "swarm_00000000000000000000000000" },
    read: async () => ({
      phase: "blocking", mode: "kernel_primary", revision: 2,
      plan: { operationId: "handback:actual-op", target: "off", expected: { mode: 1 } },
    }),
    inspect: async () => ({
      phase: "blocking", mode: "kernel_primary", revision: 2,
      plan: { operationId: "handback:actual-op", target: "off", expected: { mode: 1 } },
    }),
  } as unknown as FenceStore;
  const begin = vi.fn(async () => { throw new Error("unexpected begin"); });
  const planner = {
    begin,
    beginReceipt: async () => undefined,
    abort: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
  } as unknown as PrimaryTransition;
  const cancel = new AbortController();
  const stop = new AbortController();

  await expect(handBack({
    fence, planner,
    connection: {
      session: { principal: { id: "op_1" } },
      request: async (method: string) => {
        if (method === "swarm.mode.get") return { record: { authority: "kernel", mode_revision: 1 } };
        throw new Error("unexpected " + method);
      },
    } as never,
    approvals: { directory: dir, kernelHome: dir, binary: "/bin/false" },
    workerRef: "worker:1",
    cancel: cancel.signal,
    stop: stop.signal,
    progress: () => {},
    drain: async () => { throw new Error("unexpected drain"); },
  })).resolves.toEqual({ state: "cancelled", reason: "switch_interrupted" });
  expect(begin).not.toHaveBeenCalled();
});

it("approveHandback sets closed_at_ms to the request time, not after approval", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vd26d-app-")));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const approvalsDir = join(dir, "approvals");
  await mkdir(approvalsDir, { recursive: true, mode: 0o700 });
  const before = Date.now();
  let approvedAt = 0;
  const fence = {
    directory: dir,
    scope: { swarmId: "swarm_00000000000000000000000000" },
    controlRevision: () => 1,
    read: async () => ({ phase: "stable", mode: "kernel_primary", revision: 2 }),
  } as unknown as FenceStore;
  const planner = { checkHandback: async () => ({ mode: "off" }) } as unknown as PrimaryTransition;
  const connection = {
    session: { principal: { id: "op_1" } },
    request: async (method: string) => {
      if (method === "swarm.mode.get") {
        return { record: { mode_revision: 1, placement_revision: 1, driver_epoch: 1, worker_generation: 1 }, policy_revision: 1, lineage_revision: 1 };
      }
      if (method === "swarm.status") return { members: [], as_of: { policy_revision: 1, placement_revision: 1 }, record: { placement: { project_ref: "p1", workspace_ref: "w1" } } };
      throw new Error("unexpected " + method);
    },
  } as never;
  const cancel = new AbortController();
  const stop = new AbortController();

  const res = await approveHandback({
    fence, planner, connection,
    approvals: { directory: approvalsDir, kernelHome: dir, binary: "/bin/false" },
    workerRef: "worker:1",
    cancel: cancel.signal,
    stop: stop.signal,
    progress: (step) => {
      if (step.step === "approving" && step.command) {
        const reqPath = /--request '([^']+)'/.exec(step.command)?.[1];
        if (reqPath) {
          void (async () => {
            const req = JSON.parse(await readFile(reqPath, "utf8")) as { method: string; params: Record<string, unknown> & { operation_id: string }; receipt: string };
            const expected = digest(serializeObject({ method: req.method, params: req.params }, FRAME_MAX, true));
            await new Promise(r => setTimeout(r, 60));
            approvedAt = Date.now();
            await writeFile(req.receipt, JSON.stringify({ digest: expected, operationId: req.params.operation_id }), { mode: 0o600 });
          })();
        }
      }
    },
    driver: async () => "drv_1",
  });
  expect("begin" in res).toBe(true);
  if ("begin" in res) {
    expect(res.begin.host.barrier.closed_at_ms).toBeGreaterThanOrEqual(before);
    expect(res.begin.host.barrier.closed_at_ms).toBeLessThanOrEqual(approvedAt - 40);
  }
});

it("OfflineKernel.consume rejects with handback_mismatch when consumed is null", async () => {
  const { transition_id: _t, ...saved } = structuredClone(offlineFixtures.record.handback.header);
  const handback = { ...structuredClone(offlineFixtures.record.handback), header: saved };
  const handbackDigest = digestHandback(handback);
  const record = { format: 1, handback, handback_digest: handbackDigest, consumed: null };
  const kernel = new OfflineKernel(
    { swarmId: handback.header.swarm_id, nodeId: handback.header.node_id, kernelHome: "/tmp/k" } as never,
    "op_1",
    {
      binary: "/bin/false",
      signal: new AbortController().signal,
      run: async () => ({ status: 0, stdout: Buffer.from(`${JSON.stringify(record)}\n`), stderr: "" }),
    },
  );
  await expect(kernel.consume({
    handbackId: handback.header.handback_id,
    handbackDigest,
    operationId: "op-1",
    consumerOperationId: "cons-1",
  })).rejects.toMatchObject({ reason: "handback_mismatch" });
});

it("PrimaryTransition.takeOverOffline refuses with driver_not_quiesced while this process may still change a session", async () => {
  const fence = {
    scope: { swarmId: "swarm_00000000000000000000000000", kernelHome: "/tmp/k", nodeId: "node-1" },
    read: async () => ({
      phase: "blocking", mode: "kernel_primary", revision: 2,
      binding: { operatorId: "op_1" },
      plan: { operationId: "op-1", target: "off", expected: { mode: 1 } },
    }),
  } as unknown as FenceStore;
  const gate = { withSwarms: async (_swarms: string[], fn: () => Promise<unknown>) => fn(), pending: async () => false } as unknown as EffectGate;
  const planner = new PrimaryTransition(fence, gate, () => false);
  const authority = {
    usable: true,
    operatorId: "op_1",
    nodeId: "node-1",
    kernelHome: "/tmp/k",
  } as never;

  await expect(planner.takeOverOffline(authority, 2)).rejects.toMatchObject({ reason: "driver_not_quiesced" });
});

it("ownedByAnother returns false (60 s drain) when period file is missing, modeRevision differs, or an extra session exists", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vd26d-per-")));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);
  const fence = { directory: dir };
  const sessions = [{ session_id: "ag-1", epoch: 1 }];

  // Doubt 1: no period file.
  await expect(ownedByAnother(fence, "drv_2", 1, sessions)).resolves.toBe(false);

  await startKernelPeriod(fence, "drv_1", 0, {
    mode_revision: 1,
    sessions: [{ session: { session_id: "ag-1", epoch: 1 } }] as never,
  });

  // Proven other owner -> true (5 s drain).
  await expect(ownedByAnother(fence, "drv_2", 1, sessions)).resolves.toBe(true);
  // Doubt 2: another modeRevision -> false (60 s drain).
  await expect(ownedByAnother(fence, "drv_2", 2, sessions)).resolves.toBe(false);
  // Doubt 3: one session more -> false (60 s drain).
  await expect(ownedByAnother(fence, "drv_2", 1, [...sessions, { session_id: "ag-2", epoch: 1 }])).resolves.toBe(false);
});

it("saveKernelFeed and endKernelPeriod keep unique increasing numbers across a second switch and hand-back", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vd26d-num2-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "fence");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const fence = { directory: dir };
  const teamId = "team-2";

  // Period 1: native ended at 2, kernel delivered 3..4.
  await startKernelPeriod(fence, "drv_1", 2, { mode_revision: 1, sessions: [] });
  await endKernelPeriod(fence, 4);
  await expect(unsavedMessages(fence)).resolves.toEqual({ first: 3, last: 4 });
  await saveKernelFeed(root, teamId, [feedMsg(3, "d3"), feedMsg(4, "d4")]);

  // Period 2 (after native 5): native ended at 5, kernel delivered 6..7.
  await startKernelPeriod(fence, "drv_1", 5, { mode_revision: 3, sessions: [] });
  await endKernelPeriod(fence, 7);
  await saveKernelFeed(root, teamId, [feedMsg(6, "d6"), feedMsg(7, "d7")]);

  const page = await readKernelFeed(root, teamId, 10);
  const seqs = page.messages.map(m => m.seq);
  expect(seqs).toEqual([3, 4, 6, 7]);
  expect(new Set(seqs).size).toBe(seqs.length);
});

it("takeOverOffline refuses with kernel_required for an online hand-back that the kernel committed", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vd26d-hb-kr-")));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);
  const d = contentDigest("fixture");
  const expected = { control: 1, mode: 1, driver: 1, worker: 1, placement: 1, policy: 1, lineage: 1 };
  const inst = "00000000-0000-4000-8000-000000000001";
  const nodeId = "node_00000000000000000000000001";
  const scope = {
    installation: inst,
    projectRef: "proj-1",
    swarmId: "swarm_00000000000000000000000000",
    nodeId,
    kernelHome: "/tmp/k",
  };
  const opId = "op_00000000000000000000000001";
  const enrolment = enrolmentFixture(scope, { primaryFence: true });
  const fence = new FenceStore(dir, scope, enrolment.control);
  await fence.initialize("kernel_primary", expected);
  await fence.advance(1, {
    phase: "requested",
    operatorId: opId,
    plan: {
      operationId: "handback:online", target: "off", expected,
      approvalExpiresAt: Date.now() + 60_000, paramsDigest: d, policyDigest: d, lineageDigest: d, differencesDigest: d,
    },
  });
  await fence.advance(2, { phase: "blocking", barrier: { closedAt: 100, deadline: 200 } });
  await fence.advance(3, { phase: "settling", settlement: { manifestDigest: d, quiescenceProof: d, dispositions: [] } });
  const before = await fence.advance(4, { phase: "awaiting_receipt", commitRequest: { transitionId: "trn_00000000000000000000000002", paramsDigest: d } });

  const planner = new PrimaryTransition(fence, new EffectGate(), () => true);
  const authority = {
    usable: true,
    operatorId: opId,
    nodeId,
    kernelHome: "/tmp/k",
    mode: async () => ({
      record: {
        authority: "native", native_mode: "off", mode_revision: 2, driver_epoch: 1, worker_generation: 1, placement_revision: 1,
      },
      last_transition: {
        transition_id: "trn_00000000000000000000000002", operation_id: "handback:online",
        from: "kernel", to: "native", phase: "committed", started_at_ms: 1, drain_deadline_ms: 2, committed_at_ms: 3,
      },
      policy_revision: 1, lineage_revision: 1,
    }),
  } as never;

  await expect(planner.takeOverOffline(authority, before.revision)).rejects.toMatchObject({ reason: "kernel_required" });
  await expect(fence.read()).resolves.toEqual(before);
});
