import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { DecisionMaker, listDecisions, type DecisionPlace } from "../../server/primary/decisions";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { saveMirrorRecord } from "../../server/primary/mirror-record";
import { KernelClient } from "../../server/kernel-client";
import { PrimaryRuntime } from "../../server/primary/runtime";
import { ControlStore } from "../../server/shadow/control-store";
import { privateDirectory } from "../../server/shadow/private-files";
import { shadowPaths } from "../../server/shadow/paths";
import { createServerFixture } from "../fixtures/team-server";
import { nodeId, suffix, swarmId } from "../kernel-client/fake-kernel";
import { enrolmentFixture } from "./enrolment-fixture";

it("runs decide on a never-switched Swarm and still refuses a configured Swarm without kernel settings", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "vd26e-act-")));
  const f = await createServerFixture();
  onTestFinished(async () => { vi.restoreAllMocks(); await f.cleanup(); await rm(home, { recursive: true, force: true }); });
  const paths = shadowPaths(home)!;
  const open = vi.spyOn(KernelClient.prototype, "openV03").mockRejectedValue(new Error("A connection was opened."));
  const input = { workspaceId: "wks", id: "message:1:deliv-1", state: "sha256:" + "a".repeat(64), choice: "settled" as const, continuation: "k1" };
  const empty = new PrimaryRuntime({ read: async () => ({ status: "ready" as const, revision: "1", values: {} }) }, paths, async () => true);
  await expect(empty.decide(input, f.ctx.paseo)).resolves.toEqual({ state: "changed" });
  expect(open).not.toHaveBeenCalled();

  const store = new ControlStore(paths);
  await store.initialize(f.ctx.paseo);
  const snap = await store.refresh(f.ctx.paseo);
  if (snap.state !== "ready") throw new Error("unexpected");
  await store.update(f.ctx.paseo, snap.index.revision, { id: randomUUID(), action: "test" }, draft => {
    draft.enrolments.push({ key: randomUUID(), projectId: "prj_1", workspaceId: "wks", teamId: "team", definition: ".agents/swarms/research.yaml",
      placementRevision: 1, mode: "shadow", modeRevision: 1, nodeId, kernelProjectId: "proj_" + suffix, swarmId,
      baselineRevision: 1, baselineTrusted: true });
  });
  const configured = new PrimaryRuntime({ read: async () => ({ status: "ready" as const, revision: "1", values: {} }) }, paths, async () => true);
  await expect(configured.decide(input, f.ctx.paseo)).resolves.toEqual({ state: "refused", reason: "kernel_home_not_configured" });
  expect(open).not.toHaveBeenCalled();
});

it("listDecisions is strictly read-only across all four item kinds and refuses non-reading kernel calls", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vd26e-ro-")));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);
  const d = "sha256:" + "a".repeat(64);
  const jId = "00000000-0000-4000-8000-000000000009";
  const marker = {
    kind: "delivery" as const, claimId: "deliv_ro", leaseEpoch: 1, operationId: "op-ro", requestKey: "deliv_ro",
    nativeHandle: "ag-1", expectedBinding: "sess:1", expiresAt: 9, fenceRevision: 1, controlRevision: 1,
    placementRevision: 1, status: "may_have_run" as const, journalId: jId,
    swarmId: "swarm_00000000000000000000000000", workerGeneration: 1, driverEpoch: 1, modeRevision: 1, startedAt: 1_000,
  };
  await writeFile(join(dir, "pending-effect.json"), JSON.stringify(marker), { mode: 0o600 });
  const opHash = createHash("sha256").update("op-msg").digest("hex");
  await writeFile(join(dir, `effect-${opHash}.json`), JSON.stringify({
    marker: { ...marker, operationId: "op-msg", journalId: "00000000-0000-4000-8000-000000000008" },
    result: { outcome: "not_attempted" },
  }), { mode: 0o600 });
  const mirrorPayload = {
    format: 1 as const, handbackDigest: d, done: true,
    definition: { file: ".agents/swarm.yaml", before: d, after: d, text: "", changes: [], spawningStopped: false, unpublishedApply: false, aliasesWrittenOut: false },
    sessions: {
      archive: [], runtimeRemovals: [], receipts: [],
      mayStillRun: [{ memberId: "m1", agentId: "ag-1", intentId: "int-1", replayKey: "rk-1", candidates: ["ag-1"] }],
      unexplained: [], inUse: [], mislabelled: [], withoutReceipt: [],
    },
    lost: [],
  };
  await saveMirrorRecord({ directory: dir } as never, mirrorPayload);

  const snapshotDir = async () => {
    const names = (await readdir(dir)).sort();
    return Object.fromEntries(await Promise.all(names.map(async n => [n, await readFile(join(dir, n), "utf8")])));
  };
  const before = await snapshotDir();

  const advance = vi.fn(), cancel = vi.fn(), release = vi.fn();
  const fence = {
    directory: dir,
    scope: { swarmId: "swarm_00000000000000000000000000" },
    advance, cancel, release,
  };
  const gate = new EffectGate(Date.now, { number: 1 } as never);
  const readingMethods = new Set(["swarm.mode.get", "message.get", "message.list", "intent.list", "swarm.status"]);
  const place = {
    fence, gate,
    approvals: { directory: dir, kernelHome: dir, binary: "/bin/false" },
    charge: "kernel" as const,
    offline: false,
    kernel: {
      workerNumber: 1,
      connection: {
        request: async (method: string) => {
          if (!readingMethods.has(method)) throw new Error(`non-reading method ${method}`);
          if (method === "swarm.mode.get") return { record: { authority: "kernel", mode_revision: 1, worker_generation: 1 } };
          if (method === "intent.list") {
            return {
              intents: [{
                intent_id: "int_arch", kind: "archive", issued_at_ms: 1_000, member_id: "m1",
                replay_key: "rk-2", binding: { agent_id: "ag-2" },
              }],
              page_info: { has_more: false },
            };
          }
          if (method === "swarm.status") return { members: [] };
          return {};
        },
      },
    },
    live: async () => true,
    messages: async () => [{
      message_id: { origin_seq: 1 },
      from_member_id: "lead",
      to_member_id: "dev",
      summary: "uncertain msg",
      admitted_at_ms: 1_000,
      delivery: { delivery_id: "deliv_ro" },
    }],
  } as unknown as DecisionPlace;

  const kernelItems = await listDecisions(place);
  expect(new Set(kernelItems.map(i => i.kind))).toEqual(new Set(["message", "action", "earlier"]));
  const paseoItems = await listDecisions({ ...place, charge: "paseo", kernel: undefined } as unknown as DecisionPlace);
  expect(new Set(paseoItems.map(i => i.kind))).toEqual(new Set(["message", "earlier", "session"]));
  expect(await snapshotDir()).toEqual(before);
  expect(advance).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();
});

it("offlineMarker refuses when not offline, when a new marker appeared, or when process is still running", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vd26e-off-")));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const marker = {
    journalId: "j-2",
    kind: "delivery" as const,
    claimId: "deliv-1",
    startedAt: Date.now() - 60_000,
  };
  const fence = { directory: dir, scope: { swarmId: "swarm_00000000000000000000000000" } };
  const maker = new DecisionMaker({} as never);

  // Case 1: place.offline === false -> refused (returns undefined).
  const notOffline = {
    fence,
    gate: {
      pending: async () => marker,
      busy: () => false,
      savedOutcome: async () => undefined,
      checkReleaseQuiescence: async () => {},
      releaseTarget: async () => undefined,
      callEnded: () => true,
    } as unknown as EffectGate,
    approvals: { directory: dir, kernelHome: dir, binary: "/bin/false" },
    charge: "paseo" as const,
    offline: false,
    live: async () => [],
    messages: async () => [],
  } as unknown as DecisionPlace;
  const listedNotOffline = await listDecisions(notOffline);
  expect(listedNotOffline[0]).toMatchObject({ kind: "earlier", id: "earlier:j-2", waits: "kernel_unavailable" });
  await expect(maker.offlineMarker(notOffline, {
    workspaceId: "ws-1", id: "earlier:j-2", state: listedNotOffline[0]!.state, choice: "record_unknown", continuation: "c1",
  })).resolves.toBeUndefined();

  // Case 2: offline === true, new marker appeared between show (j-1) and click -> returns undefined.
  // Also state digest without `offline` (using listedNotOffline[0].state) must be rejected.
  const offlinePlace = { ...notOffline, offline: true } as unknown as DecisionPlace;
  const listedOffline = await listDecisions(offlinePlace);
  expect(listedOffline[0]).toMatchObject({ kind: "earlier", id: "earlier:j-2", offline: true });
  expect(listedOffline[0]!.state).not.toBe(listedNotOffline[0]!.state);
  await expect(maker.offlineMarker(offlinePlace, {
    workspaceId: "ws-1", id: "earlier:j-2", state: listedNotOffline[0]!.state, choice: "record_unknown", continuation: "c1",
  })).resolves.toBeUndefined();
  await expect(maker.offlineMarker(offlinePlace, {
    workspaceId: "ws-1", id: "earlier:j-1", state: listedOffline[0]!.state, choice: "record_unknown", continuation: "c1",
  })).resolves.toBeUndefined();

  // Case 3: calling process still running -> throws EffectsBlocked("process_running").
  const runningPlace = {
    ...offlinePlace,
    gate: { ...(offlinePlace.gate as object), callEnded: () => false } as unknown as EffectGate,
  } as unknown as DecisionPlace;
  await expect(maker.offlineMarker(runningPlace, {
    workspaceId: "ws-1", id: "earlier:j-2", state: listedOffline[0]!.state, choice: "record_unknown", continuation: "c1",
  })).rejects.toMatchObject({ reason: "process_running" });
});

it("recordOffline refuses to resolve a newer marker whose journalId changed after offlineMarker", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vd26e-rec-")));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);
  const j1 = "00000000-0000-4000-8000-000000000001";
  const j2 = "00000000-0000-4000-8000-000000000002";
  const fullMarker = {
    kind: "delivery" as const, claimId: "dlv_1", leaseEpoch: 1, operationId: "op-1", requestKey: "dlv_1",
    nativeHandle: "agent-a", expectedBinding: "sess:1", expiresAt: 9, fenceRevision: 1, controlRevision: 1,
    placementRevision: 1, status: "may_have_run" as const, journalId: j2,
    swarmId: "swarm_00000000000000000000000000", workerGeneration: 1, driverEpoch: 1, modeRevision: 1, startedAt: 1_000,
    process: { pid: 99999999, namespace: "pid:[1]", started: "1", boot: "00000000-0000-4000-8000-000000000001" },
  };
  await writeFile(join(dir, "pending-effect.json"), JSON.stringify(fullMarker), { mode: 0o600 });
  const fence = {
    directory: dir,
    scope: { swarmId: "swarm_00000000000000000000000000" },
    controlRevision: () => 1,
  };
  const gate = new EffectGate(Date.now, { number: 1 } as never);
  await expect(gate.pending(fence as never)).resolves.toBeDefined();
  const maker = new DecisionMaker({ discard: async () => {} } as never);
  const place = {
    fence, gate,
    approvals: { directory: dir, kernelHome: dir, binary: "/bin/false" },
    charge: "paseo" as const,
    offline: true,
    live: async () => [],
    messages: async () => [],
  } as unknown as DecisionPlace;

  await expect(maker.recordOffline(place, { ...fullMarker, journalId: j1 } as never)).resolves.toEqual({ state: "changed" });
});

it("PrimaryRuntime.decide does not fall back to offline on non-unavailable errors and refuses mode_revision <= marker.modeRevision", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "vd26e-rt-")));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const paths = shadowPaths(home)!;
  await privateDirectory(join(home, "plugin-data"), true);
  await privateDirectory(paths.plugin, true);
  const checkout = join(home, "checkout");
  await mkdir(checkout, { recursive: true });
  const store = new ControlStore(paths);
  const paseo = {
    projects: { list: async () => ({ projects: [{ id: "proj-1", projectRootPath: checkout }] }) },
    workspaces: {
      list: async () => ({ entries: [{ id: "wks", projectId: "proj-1", projectRootPath: checkout, workspaceDirectory: checkout }], pageInfo: { hasMore: false, nextCursor: null } }),
      get: async () => ({ id: "wks", projectId: "proj-1", projectRootPath: checkout, workspaceDirectory: checkout }),
    },
    agents: { list: async () => ({ items: [] }) },
  } as never;
  const init = await store.initialize(paseo);
  const inst = init.installation;
  const nodeId = "node_00000000000000000000000001";
  const swarmId = "swarm_00000000000000000000000000";
  const scope = { installation: inst, projectRef: "proj-1", swarmId, nodeId, kernelHome: paths.kernel };
  const enrolment = enrolmentFixture(scope, { workspaceId: "wks", primaryFence: true, mode: "shadow", modeRevision: 1 });
  const rowSnap = enrolment.control();
  if (rowSnap.state !== "ready") throw new Error("expected ready");
  await store.update(paseo, init.revision, { id: "00000000-0000-4000-8000-000000000010", action: "enrol" }, next => {
    next.enrolments.push(rowSnap.index.enrolments[0]!);
  });

  const readySnap = await store.refresh(paseo, { readOnly: true });
  const fence = new FenceStore(paths.control, scope, () => readySnap);
  await fence.initialize("kernel_primary", { control: 1, mode: 1, driver: 1, worker: 1, placement: 1, policy: 1, lineage: 1 });
  const d = "sha256:" + "a".repeat(64);
  await fence.advance(1, {
    phase: "requested", operatorId: "op_00000000000000000000000001",
    plan: { operationId: "handback:1", target: "shadow", expected: { control: 1, mode: 1, driver: 1, worker: 1, placement: 1, policy: 1, lineage: 1 },
      approvalExpiresAt: Date.now() + 60_000, paramsDigest: d, policyDigest: d, lineageDigest: d, differencesDigest: d },
  });
  const jId = "00000000-0000-4000-8000-000000000003";
  const marker = {
    kind: "delivery" as const, claimId: "dlv_1", leaseEpoch: 1, operationId: "op-1", requestKey: "dlv_1",
    nativeHandle: "agent-a", expectedBinding: "sess:1", expiresAt: 9, fenceRevision: 1, controlRevision: 1,
    placementRevision: 1, status: "may_have_run" as const, journalId: jId,
    swarmId, workerGeneration: 1, driverEpoch: 1, modeRevision: 2, startedAt: 1_000,
    process: { pid: 99999999, namespace: "pid:[1]", started: "1", boot: inst },
  };
  await writeFile(join(fence.directory, "pending-effect.json"), JSON.stringify(marker), { mode: 0o600 });

  // Fake binary that prints a downgraded swarm_show_record with mode_revision = 2 (not > marker.modeRevision = 2).
  const bin = join(home, "mock-kernel.sh");
  const show = {
    format: 1, policy: null,
    mode: {
      record: { authority: "native", native_mode: "shadow", mode_revision: 2, driver_epoch: 2, worker_generation: 1, placement_revision: 1 },
      policy_revision: 1, lineage_revision: 1,
      last_handback: { handback_id: "hbk_00000000000000000000000001", handback_digest: "sha256:" + "a".repeat(64) },
    },
  };
  await writeFile(bin, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(show)}'\n`, { mode: 0o700 });
  const sha = createHash("sha256").update(await (await import("node:fs/promises")).readFile(bin)).digest("hex");
  const opTok = join(home, "op.tok"), drvTok = join(home, "drv.tok");
  await writeFile(opTok, "A".repeat(43), { mode: 0o600 });
  await writeFile(drvTok, "A".repeat(43), { mode: 0o600 });

  // List from rtOffline (valid settings with kernelHome), then test both rtInvalid and rtOffline.
  const rtOffline = new PrimaryRuntime({
    read: async () => ({ status: "ready", revision: "1", values: { kernelHome: paths.kernel, binaryPath: bin, binarySha256: sha, operatorTokenPath: opTok, driverTokenPath: drvTok } }),
  } as never, paths, async () => true);
  await rtOffline["runCheck"]("wks", paseo).catch(() => {});
  const listedOff = await rtOffline["listDecisions"]("wks", paseo);
  expect(listedOff.items[0]).toMatchObject({ kind: "earlier", id: `earlier:${jId}`, offline: true, choices: ["record_unknown"] });

  // Case 1: invalid settings -> kernel_home_not_configured (must NOT fall back to offline).
  const rtInvalid = new PrimaryRuntime({ read: async () => ({ status: "invalid", revision: "1", issues: ["bad"] }) } as never, paths, async () => true);
  await rtInvalid["runCheck"]("wks", paseo).catch(() => {});
  await expect(rtInvalid.decide({
    workspaceId: "wks", id: `earlier:${jId}`, state: listedOff.items[0]!.state, choice: "record_unknown", continuation: "c1",
  }, paseo)).resolves.toEqual({ state: "refused", reason: "kernel_home_not_configured" });

  // Case 2: kernel_unavailable -> offline path refuses when record.mode_revision (2) <= marker.modeRevision (2).
  await expect(rtOffline.decide({
    workspaceId: "wks", id: `earlier:${jId}`, state: listedOff.items[0]!.state, choice: "record_unknown", continuation: "c1",
  }, paseo)).resolves.toEqual({ state: "refused", reason: "revision_mismatch" });
});
