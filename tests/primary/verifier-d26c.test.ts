import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { initializeWorkerGenerations } from "../../server/primary/generation";
import { readConfirmation, saveConfirmation } from "../../server/shadow/confirmation";
import type { Enrolment } from "../../server/shadow/control-store";
import { shadowPaths } from "../../server/shadow/paths";
import { gatedKernel, shadowFixture, workspaceId } from "../shadow/passphrase-fixture";

it("refuses to confirm a missing or non-current Shadow view, and saves nothing", async () => {
  const x = await shadowFixture();
  const kernel = await gatedKernel(x, false);
  await x.act({ action: "enrol", workspaceId });
  await x.act({ action: "mode", workspaceId, mode: "shadow", host: "mixed", membersSandboxed: false });
  await x.act({ action: "apply", workspaceId });
  await x.settled({ baseline: true, window: true });
  const { continuation } = await x.act({ action: "diagnostics", workspaceId });
  // The server reads the current Shadow view itself: an old continuation saves nothing.
  await expect(x.confirm("0".repeat(64))).rejects.toThrow("A current host approval is required for this view.");
  // A report that is no evidence answers unusable and saves nothing either.
  kernel.control.report = { window: { ...kernel.window(), captures: [] } };
  await expect(x.confirm(continuation)).resolves.toEqual({ state: "unusable" });
  expect(await readConfirmation(x.paths, x.row()!)).toBeUndefined();
});

it("invalidates saved comparison confirmation when window or baselineDigest changes", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "vd26c-conf-")));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const paths = shadowPaths(home)!;
  await mkdir(paths.control, { recursive: true, mode: 0o700 });
  const row = {
    key: "k1",
    window: { id: "win_1", openedAt: 1, controlRevision: 1 },
    baselineDigest: "sha256:" + "a".repeat(64),
  } as unknown as Enrolment;

  await saveConfirmation(paths, "k1", {
    format: 1, windowId: "win_1", baselineDigest: "sha256:" + "a".repeat(64),
    confirmedAt: 1000, operator: "op_1", differences: [], unpaired: ["apply"], accepted: ["apply"],
  });
  await expect(readConfirmation(paths, row)).resolves.toMatchObject({ windowId: "win_1", accepted: ["apply"] });
  await expect(readConfirmation(paths, { ...row, window: { id: "win_2", openedAt: 2, controlRevision: 1 } })).resolves.toBeUndefined();
  await expect(readConfirmation(paths, { ...row, baselineDigest: "sha256:" + "b".repeat(64) })).resolves.toBeUndefined();
  await expect(readConfirmation(paths, { ...row, window: undefined })).resolves.toBeUndefined();
});

it("refuses re-initializing an existing worker-generations namespace", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vd26c-gen-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await initializeWorkerGenerations(root, "inst-1");
  await expect(initializeWorkerGenerations(root, "inst-1")).rejects.toThrow("refuses an existing namespace");
});
import { mkdir as mkdirFs, readdir } from "node:fs/promises";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { WorkerGeneration } from "../../server/primary/generation";
import { StopClicks } from "../../server/primary/stop-click";
import { stopDuringSwitch } from "../../server/primary/switch-stop";
import { PrimaryTransition } from "../../server/primary/transition";

it("repairs/allocates worker-generations only when clean, and refuses lost/half-finished/lower-floor states", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vd26c-wg-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const index = { format: 1 as const, revision: 1, installation: "inst-1", operationId: "op-1", changedAt: 1, action: "fixture", enrolments: [] };
  const snapshot = { state: "ready" as const, index };

  // Clean init -> concurrent calls allocate 1 and 2 in one consistent state.
  await initializeWorkerGenerations(root, "inst-1");
  const [g1, g2] = await Promise.all([
    WorkerGeneration.start(root, snapshot, 1),
    WorkerGeneration.start(root, snapshot, 1),
  ]);
  expect([g1?.number, g2?.number].sort()).toEqual([1, 2]);

  // Higher kernel authority floor (minimum = 5 > 3) -> refused.
  await expect(WorkerGeneration.start(root, snapshot, 5)).rejects.toThrow("blocked");

  // Half-finished / lost witness directory -> refused (never silently repaired).
  await rm(join(root, "worker-generation-witness"), { recursive: true, force: true });
  await expect(WorkerGeneration.start(root, snapshot, 1)).rejects.toThrow("blocked");

  // Lost reservations directory when a fence-* exists -> refused.
  await rm(join(root, "worker-generations"), { recursive: true, force: true });
  await mkdirFs(join(root, "fence-1"), { mode: 0o700 });
  await expect(WorkerGeneration.start(root, snapshot, 1)).rejects.toThrow("blocked");
  expect((await readdir(root)).filter(n => n.startsWith("worker-generation"))).toEqual([]);
});

it("Stop All aborts a post-restart waiting switch immediately without waiting for Continue", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "vd26c-stop-")));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const calls: string[] = [];
  const fence = {
    scope: { swarmId: "swarm_00000000000000000000000000" },
    inspect: async () => ({
      phase: "begun", mode: "shadow", revision: 2, revisions: { mode: 1 },
      plan: { operationId: "op-wait", target: "kernel_primary", expected: { mode: 1 } },
      binding: { operatorId: "op_1" },
    }),
  } as unknown as FenceStore;
  const planner = {
    abort: vi.fn(async () => { calls.push("abort"); }),
    cancel: vi.fn(async () => { calls.push("cancel"); }),
    takeOver: vi.fn(),
  } as unknown as PrimaryTransition;
  const clicks = new StopClicks({ directory }, () => {});
  const connect = async () => ({
    session: { principal: { id: "op_1" } },
    request: async (method: string) => {
      if (method === "swarm.mode.get") {
        return { record: { authority: "native", mode_revision: 1, transition: { operation_id: "op-wait", phase: "fencing_in" } } };
      }
      throw new Error("unexpected " + method);
    },
  }) as never;

  const res = await stopDuringSwitch({ fence, planner, clicks, connect, log: () => {}, limitMs: 1000 }, { scope: "stop_all" });
  expect(res).toEqual({ state: "native" });
  expect(calls).toEqual(["abort", "cancel"]);
});

it("refuses cancel after commit already succeeded in the kernel", async () => {
  const cancel = vi.fn();
  const fence = {
    scope: { swarmId: "swarm_00000000000000000000000000", kernelHome: "/tmp/k", nodeId: "node-1" },
    directory: "/tmp",
    read: async () => ({
      phase: "settling", mode: "native", revision: 2, revisions: { mode: 1, placement: 1 },
      plan: { operationId: "op-1", target: "kernel_primary", expected: { mode: 1, placement: 1 } },
      binding: { operatorId: "op_1" },
    }),
    mayHaveBegun: async () => false,
    cancel,
  } as unknown as FenceStore;
  const gate = { withSwarms: async (_swarms: string[], fn: () => Promise<unknown>) => fn(), pending: async () => false } as unknown as EffectGate;
  const planner = new PrimaryTransition(fence, gate, () => true, {} as never);
  const connection = {
    signal: { aborted: false },
    kernelHome: "/tmp/k",
    session: { version: "0.3", principal: { id: "op_1", kind: "operator" }, nodeId: "node-1", instanceId: "inst-1" },
    request: async (method: string) => {
      if (method === "operation.lookup") return { status: "absent" };
      if (method === "swarm.mode.get") return { record: { authority: "kernel", mode_revision: 2, placement_revision: 1 } };
      throw new Error("unexpected " + method);
    },
  } as never;

  await expect(planner.cancel(connection, 2)).rejects.toMatchObject({ reason: "transition_changed" });
  expect(cancel).not.toHaveBeenCalled();
});
