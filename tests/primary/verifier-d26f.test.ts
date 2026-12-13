import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkSettings } from "../../server/primary/settings-check";
import { checkDigest } from "../../server/primary/panel";
import { PrimaryRuntime } from "../../server/primary/runtime";
import { mayReloadNow } from "../../server/primary/session-reload";
import { RunFile, switchToKernel, type CutoverHost } from "../../server/primary/switch-run";
import { ControlStore } from "../../server/shadow/control-store";
import { shadowPaths } from "../../server/shadow/paths";
import { behaviourDifferences, type PrimarySettings } from "../../shared/kernel-rpc";
import { createServerFixture } from "../fixtures/team-server";

const hash = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0)) await fn();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(prefix: string) {
  const raw = await mkdtemp(join(tmpdir(), prefix));
  const dir = await realpath(raw);
  tempDirs.push(dir);
  return dir;
}

describe("D2-6f verifier gap coverage", () => {
  it("finishes a committed switch instead of cancelling when run.ending is set after commit (6f_cancel_carried_out_after_commit)", async () => {
    const dir = await makeTempDir("v26f-cancel-");
    const swarmId = "swarm_00000000000000000000000001";
    const installation = randomUUID();
    const opId = randomUUID();
    const tid = randomUUID();
    const digest = hash("def");
    const localReconciling = {
      revision: 3,
      phase: "reconciling" as const,
      mode: "native" as const,
      plan: {
        operationId: opId,
        target: "kernel_primary" as const,
        policyDigest: digest,
        lastNativeSeq: 0,
      },
      commitRequest: { transitionId: tid },
      receipt: {
        result: {
          mode_revision: 2,
          lineage_revision: 1,
          policy_revision: 1,
          driver_epoch: 1,
          worker_generation: 1,
          issued_at: Date.now(),
          sessions: [],
        },
      },
    };
    const row = {
      key: "k1",
      swarmId,
      projectId: "prj_1",
      workspaceId: "wks",
      teamId: "team",
      definition: ".agents/swarms/team.yaml",
      primaryFence: true,
      retired: false,
    };
    const fence = {
      directory: dir,
      scope: { installation, projectRef: "prj_1", swarmId, nodeId: "node_00000000000000000000000001", kernelHome: dir },
      read: vi.fn(async () => localReconciling),
      inspect: vi.fn(async () => localReconciling),
      enrolment: vi.fn(async () => ({ row })),
    };
    const runRecord = {
      format: 1,
      startedAt: 1,
      approveBefore: Date.now() + 60_000,
      begin: {
        operation_id: opId,
        target: "kernel_primary",
        expected_mode_revision: 1,
        expected_lineage_revision: 1,
        expected_policy_revision: 1,
        policy_digest: digest,
        driver_id: "drv_1",
        driver_epoch: 1,
        expected_definition_digest: digest,
        expected_members: [{ member_id: "lead", agent_id: "agent-lead", role: "orchestrator" }],
        expected_messages: [],
        drivers: ["drv_1"],
      },
      commit: { operation_id: opId, transition_id: tid, receipts: [] },
      items: [],
      ending: "cancelled",
      endBackgroundWork: true,
    };
    vi.spyOn(RunFile.prototype, "read").mockResolvedValueOnce(runRecord as never);
    vi.spyOn(RunFile.prototype, "remove").mockResolvedValue(undefined);

    const planner = {
      begin: vi.fn(),
      commit: vi.fn(),
      settledItems: vi.fn(async () => []),
      finish: vi.fn(async (_conn: unknown, _rev: number, verify: () => Promise<boolean>) => {
        await verify();
      }),
      abort: vi.fn(),
      recover: vi.fn(),
    };
    const host: CutoverHost = {
      freeze: vi.fn(async () => []),
      sessions: vi.fn(async () => [{ memberId: "lead", agentId: "agent-lead" }]),
      adapter: vi.fn(async () => ({ lookup: vi.fn(), execute: vi.fn() } as never)),
      close: vi.fn(async () => []),
    };
    const result = await switchToKernel({
      fence: fence as never,
      planner: planner as never,
      connection: { request: vi.fn() } as never,
      host,
      driver: vi.fn(async () => "drv_1"),
      approvals: { directory: dir, kernelHome: dir, binary: "/bin/true" },
      workerRef: "worker:1",
      stillFenced: () => true,
      confirmedDifferences: ["round_robin_order"],
      cancel: new AbortController().signal,
      stop: new AbortController().signal,
      progress: () => {},
      resume: true,
    });
    expect(result).toEqual({ state: "switched", messages: [] });
    expect(planner.abort).not.toHaveBeenCalled();
    expect(planner.finish).toHaveBeenCalledOnce();
  });

  it("never leaks token contents in checkSettings or readSettings results or console logs (6f_settings_leak_token)", async () => {
    const dir = await makeTempDir("v26f-token-");
    const f = await createServerFixture();
    cleanups.push(() => f.cleanup());
    const paths = shadowPaths(dir)!;
    await mkdir(paths.kernel, { recursive: true, mode: 0o700 });
    await mkdir(paths.control, { recursive: true, mode: 0o700 });
    const binDir = join(dir, "bin");
    await mkdir(binDir, { mode: 0o700 });
    const bin = join(binDir, "swarm-kernel");
    const binContent = "#!/bin/sh\nexit 0\n";
    await writeFile(bin, binContent, { mode: 0o700 });
    const validSha = createHash("sha256").update(binContent).digest("hex");

    const opCanary = Buffer.alloc(32, 7).toString("base64url");
    const drvCanary = Buffer.alloc(32, 9).toString("base64url");
    const badCanary = "SECRET_CANARY_TOKEN_D26F_DO_NOT_LEAK";
    const opToken = join(dir, "op.token");
    const drvToken = join(dir, "drv.token");
    await writeFile(opToken, `${opCanary}\n`, { mode: 0o600 });
    await writeFile(drvToken, `${drvCanary}\n`, { mode: 0o600 });

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
    vi.spyOn(console, "warn").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });

    const values: PrimarySettings = { kernelHome: paths.kernel, binaryPath: bin, binarySha256: validSha, operatorTokenPath: opToken, driverTokenPath: drvToken };
    const runtime = new PrimaryRuntime(
      { read: async () => ({ status: "ready", revision: "1", values }) },
      paths,
      async () => true,
      undefined,
      undefined,
      undefined,
      line => { logs.push(line); },
    );
    cleanups.push(() => runtime.stop());

    // Accepted path: valid 43-character tokens.
    const directAccepted = await checkSettings(values, paths, f.ctx.paseo, async () => true);
    expect(directAccepted).toEqual([]);
    const rpcAccepted = await runtime["readSettings"](values, f.ctx.paseo);
    expect(rpcAccepted.problems).toEqual([]);
    for (const secret of [opCanary, drvCanary]) {
      expect(JSON.stringify(directAccepted)).not.toContain(secret);
      expect(JSON.stringify(rpcAccepted)).not.toContain(secret);
      expect(logs.join("\n")).not.toContain(secret);
    }

    // Refused path: unreadable/invalid token content.
    await writeFile(opToken, badCanary, { mode: 0o600 });
    const directRefused = await checkSettings(values, paths, f.ctx.paseo, async () => true);
    const rpcRefused = await runtime["readSettings"](values, f.ctx.paseo);
    expect(JSON.stringify(directRefused)).not.toContain(badCanary);
    expect(JSON.stringify(rpcRefused)).not.toContain(badCanary);
    expect(logs.join("\n")).not.toContain(badCanary);

    await chmod(opToken, 0o644);
    const badPerm = await runtime["readSettings"](values, f.ctx.paseo);
    expect(JSON.stringify(badPerm)).not.toContain(badCanary);
    expect(logs.join("\n")).not.toContain(badCanary);
  });

  it("refuses another kernelHome with home_in_use during an open run before primaryFence is set (6f_settings_home_during_open_run)", async () => {
    const dir = await makeTempDir("v26f-openrun-");
    const f = await createServerFixture();
    cleanups.push(() => f.cleanup());
    const paths = shadowPaths(dir)!;
    const otherHome = join(dir, "other-kernel");
    await mkdir(otherHome, { recursive: true, mode: 0o700 });
    const binDir = join(dir, "bin");
    await mkdir(binDir, { mode: 0o700 });
    const bin = join(binDir, "swarm-kernel");
    await writeFile(bin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const opToken = join(dir, "op.token");
    const drvToken = join(dir, "drv.token");
    await writeFile(opToken, "op-tok", { mode: 0o600 });
    await writeFile(drvToken, "drv-tok", { mode: 0o600 });

    const store = new ControlStore(paths);
    await store.initialize(f.ctx.paseo);
    const key = randomUUID();
    await store.update(f.ctx.paseo, 0, { id: randomUUID(), action: "test" }, draft => {
      draft.enrolments.push({
        key,
        projectId: "prj_1",
        workspaceId: "wks",
        teamId: "team",
        definition: ".agents/swarms/team.yaml",
        mode: "shadow",
        modeRevision: 1,
        placementRevision: 1,
        nodeId: "node_00000000000000000000000001",
        kernelProjectId: "proj_00000000000000000000000001",
        swarmId: "swarm_00000000000000000000000002",
        baselineRevision: 0,
        baselineTrusted: true,
      });
    });
    const values: PrimarySettings = {
      kernelHome: paths.kernel,
      binaryPath: bin,
      binarySha256: createHash("sha256").update("#!/bin/sh\nexit 0\n").digest("hex"),
      operatorTokenPath: opToken,
      driverTokenPath: drvToken,
    };
    const runtime = new PrimaryRuntime(
      { read: async () => ({ status: "ready", revision: "1", values }) },
      paths,
      async () => true,
    );
    cleanups.push(() => runtime.stop());
    const checkSpy = vi.spyOn(runtime as unknown as { runCheck(): Promise<unknown> }, "runCheck").mockResolvedValue({
      available: true,
      reasons: [],
      waiting: [],
      sessions: [],
    });
    const switchStarted = new Promise<void>(resolve => {
      vi.spyOn(runtime as unknown as { runSwitch(): Promise<unknown> }, "runSwitch").mockImplementation(async () => {
        resolve();
        await new Promise(() => {});
        return { state: "switched", messages: [] };
      });
    });
    const found = await checkSpy();
    const started = await runtime["startRun"](
      { to: "kernel", workspaceId: "wks", digest: checkDigest(found as never), confirmed: [...behaviourDifferences], endBackgroundWork: true },
      f.ctx.paseo,
    );
    expect(started).toEqual({ state: "started" });
    await switchStarted;

    const settingsResult = await runtime["readSettings"]({ ...values, kernelHome: otherHome }, f.ctx.paseo);
    expect(settingsResult.home).toEqual({ path: paths.kernel, teams: ["team"] });
    expect(settingsResult.problems).toContainEqual({ setting: "kernelHome", problem: "home_in_use" });
  });

  it("refuses session reload when the session has its own unclear message (6f_reload_accepts_own_unclear)", async () => {
    expect(mayReloadNow({ cause: "message_unclear", own: [5], others: [7] }, { acceptedUnclear: [7] })).toBe(false);
    expect(mayReloadNow({ cause: "message_unclear", own: [5], others: [7] }, { acceptedUnclear: [5, 7] })).toBe(false);
    expect(mayReloadNow({ cause: "message_unclear", own: [], others: [7] }, { acceptedUnclear: [7] })).toBe(true);
  });
});
