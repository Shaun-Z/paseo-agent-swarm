import * as childProcess from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveKernelFeed } from "../../server/kernel-feed";
import { KernelClient, KernelClientError, type KernelSession, type KernelV03Connection, type KernelV03Result } from "../../server/kernel-client";
import { EffectsBlocked } from "../../server/primary/attachment";
import { DefinitionRefused } from "../../server/primary/definition-mirror";
import { DriverLoop } from "../../server/primary/driver-loop";
import { controlEnrolmentWriter, type EnrolmentPorts } from "../../server/primary/enrolment";
import { processIdentity } from "../../server/primary/effect-release";
import { FenceStore } from "../../server/primary/fence-store";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { approveHandback, finishOffline, handBack, settleAuthority } from "../../server/primary/handback-run";
import type { RunCommand } from "../../server/primary/offline-kernel";
import { ManagedPrimary } from "../../server/primary/managed";
import { checkDigest } from "../../server/primary/panel";
import { PrimaryRuntime } from "../../server/primary/runtime";
import { SessionReloads } from "../../server/primary/session-reload";
import { StopClicks, type StopClick } from "../../server/primary/stop-click";
import { SwitchedSwarm } from "../../server/primary/switched";
import { switchToKernel, type SwitchRunInput } from "../../server/primary/switch-run";
import { applyResearch, resetResearchMember, withProjectWriteLock } from "../../server/research-team";
import { ControlStore } from "../../server/shadow/control-store";
import { shadowPaths } from "../../server/shadow/paths";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";
import { fakeKernel, signedHello } from "../kernel-client/fake-kernel";
import type { Hello } from "../../server/kernel-client/handshake";
import { panelView } from "../../client/kernel-texts";
import { behaviourDifferences, kernelStateRpc, primarySettingNames } from "../../shared/kernel-rpc";
import { fixtureDefinition } from "./enrolment-fixture";

/** These cases save many files with `fsync`, and a busy disk can need seconds for it. */
const until = (check: () => unknown, options: { timeout: number; interval?: number } = { timeout: 15_000 }) => vi.waitFor(check, options);

const processMethods = vi.hoisted(() => ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const);
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spies = Object.fromEntries(processMethods.map(method => [method, vi.fn(() => {
    throw new Error(`The Reset route invoked child_process.${method}`);
  })]));
  return { ...actual, ...spies, default: { ...actual, ...spies } };
});

// Only the tests of a run replace it.
vi.mock("../../server/primary/switch-run", async importOriginal => {
  const actual = await importOriginal<typeof import("../../server/primary/switch-run")>();
  return { ...actual, switchToKernel: vi.fn(actual.switchToKernel) };
});

vi.mock("../../server/primary/handback-run", async importOriginal => {
  const actual = await importOriginal<typeof import("../../server/primary/handback-run")>();
  return { ...actual, approveHandback: vi.fn(actual.approveHandback), handBack: vi.fn(actual.handBack), settleAuthority: vi.fn(actual.settleAuthority),
    finishOffline: vi.fn(actual.finishOffline) };
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  try {
    for (const method of processMethods) expect(childProcess[method], method).not.toHaveBeenCalled();
  } finally {
    for (const method of processMethods) vi.mocked(childProcess[method]).mockClear();
    vi.restoreAllMocks();
    // The newest first: a plugin that still stops can write to the home that the first one removes.
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    // A run that ends only now would otherwise count for the next test.
    for (const mock of [switchToKernel, approveHandback, handBack, settleAuthority, finishOffline]) vi.mocked(mock as () => unknown).mockReset();
  }
});

const suffix = "0".repeat(26);
const nodeId = `node_${suffix}`;
const swarmId = `swarm_${suffix}`;
const input = { workspaceId: "wks", memberId: "lead" };
const token = Buffer.alloc(32, 7).toString("base64url");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

async function fixture(mode: "off" | "shadow" | "primary", options: { fence?: boolean; foreign?: boolean; storage?: boolean;
  configured?: boolean } = {}) {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  const home = await realpath(await mkdtemp(join(tmpdir(), "primary-reset-")));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const paths = shadowPaths(home)!;
  const values: { kernelHome?: string; operatorTokenPath?: string; binaryPath?: string; binarySha256?: string; driverTokenPath?: string } = {};
  const storage = vi.fn(async (_paths: readonly string[]) => options.storage !== false);
  const runtime = () => new PrimaryRuntime({ read: async () => ({ status: "ready", revision: "1", values }) }, paths, storage);
  const store = new ControlStore(paths);
  const paseo = f.ctx.paseo;
  const authority: KernelV03Result<"swarm.mode.get"> = {
    record: { authority: "kernel", native_mode: "shadow", mode_revision: 1, driver_epoch: 1, worker_generation: 0,
      placement_revision: 1, placement: { project_ref: "prj_1", workspace_ref: "wks" } },
    policy_revision: 1, lineage_revision: 1,
  };
  const request = vi.fn(async (_method: string, _params: unknown) => authority);
  const session = { nodeId, version: "0.3", instanceId: `inst_${suffix}`, maxFrame: 65536,
    capabilities: [], scopes: [], principal: { kind: "operator", id: `op_${suffix}` }, peer: { transport: "unix" },
  } satisfies KernelSession;
  const open = vi.spyOn(KernelClient.prototype, "openV03").mockImplementation(async () => ({
    kernelHome: values.kernelHome!,
    session,
    request,
    signal: new AbortController().signal,
  } as KernelV03Connection));

  const key = randomUUID();
  let fence: FenceStore | undefined;
  if (mode !== "off") {
    await store.initialize(paseo);
    const index = await store.update(paseo, 0, { id: randomUUID(), action: "test" }, draft => {
      draft.enrolments.push({ key, projectId: "prj_1", workspaceId: "wks", teamId: "team",
        definition: ".agents/swarms/research.yaml", mode: "shadow", modeRevision: 5, placementRevision: 3, nodeId,
        kernelProjectId: `proj_${suffix}`, swarmId, baselineRevision: 0, baselineTrusted: true,
        primaryFence: mode === "primary" ? true : undefined });
    });
    if (mode === "primary" || options.configured) {
      const kernelHome = join(home, "primary-kernel");
      const operatorTokenPath = join(home, "operator.token");
      const binaryPath = join(home, "kernel-bin");
      Object.assign(values, { kernelHome, operatorTokenPath, binaryPath, binarySha256: hash("fixture executable") });
      await mkdir(kernelHome, { mode: 0o700 });
      await writeFile(operatorTokenPath, `${token}\n`, { mode: 0o600 });
      await writeFile(binaryPath, "fixture executable", { mode: 0o700 });
      await initializeWorkerGenerations(paths.control, index.installation);
    }
    if (mode === "primary") {
      const kernelHome = values.kernelHome!;
      const installation = options.foreign ? randomUUID() : index.installation;
      fence = new FenceStore(paths.control, { installation, projectRef: "prj_1", swarmId, nodeId, kernelHome }, () => ({
        state: "ready", index: { ...index, installation },
      }));
      if (options.fence !== false) await fence.initialize("kernel_primary", {
        control: 1, mode: 1, driver: 1, worker: 0, placement: 1, policy: 1, lineage: 1,
      });
    }
  }
  return { f, paths, home, values, storage, runtime, open, request, session, authority, fence, store, key };
}

/** The timer that waits for a missing loop. Every other timer is real. */
function retryTimer() {
  const real = globalThis.setTimeout, waiting: { run(): void; cleared: boolean }[] = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== 30_000) return real(work, ms, ...rest as []);
    const timer = { run: work, cleared: false };
    waiting.push(timer);
    return timer;
  }) as never);
  const clear = globalThis.clearTimeout;
  vi.spyOn(globalThis, "clearTimeout").mockImplementation((timer => {
    const own = waiting.find(item => item === timer as unknown);
    if (own) own.cleared = true; else clear(timer);
  }) as typeof clearTimeout);
  return waiting;
}
/** Moves this process's clock forward. Every running wait keeps its real time. */
function clock() {
  const now = Date.now;
  let ahead = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now() + ahead);
  return (ms: number) => { ahead += ms; };
}
/** Everything that the plugin keeps on this host, to show that nothing was written. */
async function kept(directory: string) {
  const names = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  return Object.fromEntries(await Promise.all(names.sort().map(async name => [name, hash(await readFile(name, "utf8"))])));
}
const settled = () => new Promise(resolve => setImmediate(resolve)).then(() => new Promise(resolve => setTimeout(resolve, 50)));

describe("Reset authority preflight", { timeout: 15_000 }, () => {
  it("keeps a healthy protected route closed before it resolves a native target or reads Driver credentials", async () => {
    const x = await fixture("primary");
    const resolveResetHost = vi.fn(async () => { throw new Error("The disabled route resolved a native target."); });
    const loop = vi.spyOn(DriverLoop.prototype, "start");
    const read = vi.fn(async () => ({ status: "ready" as const, revision: "1", values: {
      ...x.values, driverTokenPath: join(x.home, "absent-driver.token"),
    } }));
    const runtime = new PrimaryRuntime({ read }, x.paths, x.storage, resolveResetHost);
    runtime.wake(x.f.ctx.paseo);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(read).not.toHaveBeenCalled();
    expect(x.storage).not.toHaveBeenCalled();
    expect(await readdir(join(x.paths.control, "worker-generations"))).toEqual(["identity"]);
    await expect(resetResearchMember(input, x.f.ctx, runtime)).rejects.toMatchObject({ reason: "reset_not_wired" });
    const plan = vi.fn();
    await expect(runtime.withCutover("wks", x.f.ctx.paseo, plan)).rejects.toMatchObject({ reason: "transition_not_wired" });
    await expect(runtime.withHandback(x.key, x.f.ctx.paseo, plan)).rejects.toMatchObject({ reason: "transition_not_wired" });
    expect(resolveResetHost).not.toHaveBeenCalled();
    expect(plan).not.toHaveBeenCalled();
    // No Driver connection and no loop, even though this Swarm is recorded as switched.
    expect(loop).not.toHaveBeenCalled();
    expect(x.request.mock.calls.map(([method]) => method).filter(method => method.startsWith("driver."))).toEqual([]);
    expect(x.open).toHaveBeenCalledOnce();
    expect(x.f.creates).toEqual([]);
    expect(x.f.sends).toEqual([]);
  });

  it("gives Off and Shadow the same native Reset result and error, with no primary discovery", async () => {
    const outcomes = [];
    for (const mode of ["off", "shadow"] as const) {
      const x = await fixture(mode);
      const route = x.runtime();
      await applyResearch({ workspaceId: "wks", team: teamFixture(), bindings: {} }, x.f.ctx);
      const result = await resetResearchMember(input, x.f.ctx, route);
      await expect(resetResearchMember({ ...input, memberId: "absent" }, x.f.ctx, route)).rejects.toThrow("Unknown swarm member");
      expect(result).toEqual({ agentId: expect.any(String) });
      expect(x.f.creates).toHaveLength(4);
      expect(x.open).not.toHaveBeenCalled();
      expect(x.storage).not.toHaveBeenCalled();
      expect(x.f.sends).toHaveLength(0);
      if (mode === "off") expect(await readdir(x.home)).toEqual([]);
      outcomes.push(result);
    }
    expect(outcomes[0]).toEqual(outcomes[1]);
  });

  it.each([
    ["unsupported_platform", { storage: false }],
    ["fence_missing", { fence: false }],
    ["installation_mismatch", { foreign: true }],
  ] as const)("refuses %s before the Project lock or session adapter", async (reason, options) => {
    const x = await fixture("primary", options);
    await withProjectWriteLock(x.f.root, async () => {
      await expect(resetResearchMember(input, x.f.ctx, x.runtime())).rejects.toMatchObject({ code: "primary_unavailable", reason });
    });
    expect(x.open).not.toHaveBeenCalled();
    expect(x.f.creates).toEqual([]);
  });

  it("blocks a corrupt fence and lost control records after a restart", async () => {
    const x = await fixture("primary");
    await writeFile(join(x.fence!.directory, "current.json"), "{}");
    await expect(resetResearchMember(input, x.f.ctx, x.runtime())).rejects.toMatchObject({ reason: "fence_untrusted" });
    await Promise.all([rm(x.paths.marker), rm(x.paths.control, { recursive: true })]);
    await expect(resetResearchMember(input, x.f.ctx, x.runtime())).rejects.toMatchObject({ reason: "fence_missing" });
    expect(x.open).not.toHaveBeenCalled();
    expect(x.f.creates).toEqual([]);
  });

  it("refuses a restart while the fence is in flight without consulting the kernel", async () => {
    const x = await fixture("primary");
    const record = await x.fence!.read();
    const digest = `sha256:${hash("plan")}`;
    await x.fence!.advance(record.revision, { phase: "requested", operatorId: `op_${suffix}`, plan: { operationId: randomUUID(), paramsDigest: digest,
      target: "shadow", expected: record.revisions, approvalExpiresAt: Date.now() + 60_000, policyDigest: digest,
      lineageDigest: digest, differencesDigest: digest } });
    await expect(resetResearchMember(input, x.f.ctx, x.runtime())).rejects.toMatchObject({ reason: "transition_in_progress" });
    expect(x.open).not.toHaveBeenCalled();
  });

  it("requires an explicit kernel home", async () => {
    const x = await fixture("primary");
    delete x.values.kernelHome;
    await expect(resetResearchMember(input, x.f.ctx, x.runtime())).rejects.toMatchObject({ reason: "kernel_home_not_configured" });
    expect(x.open).not.toHaveBeenCalled();
  });

  it("reports outage when a configured kernel home has no running service", async () => {
    const x = await fixture("primary");
    x.open.mockRestore();
    await expect(resetResearchMember(input, x.f.ctx, x.runtime())).rejects.toMatchObject({ reason: "kernel_unavailable" });
    expect(await readdir(x.values.kernelHome!)).toEqual([]);
    expect(x.f.creates).toEqual([]);
  });

  it("allocates one worker generation after outage recovery and reuses it across requests", async () => {
    const x = await fixture("primary");
    const route = x.runtime();
    const generations = join(x.paths.control, "worker-generations");
    const witness = join(x.paths.control, "worker-generation-witness");
    x.open.mockRejectedValueOnce(new KernelClientError("kernel_unavailable", "fixture outage"));
    await expect(resetResearchMember(input, x.f.ctx, route)).rejects.toMatchObject({ reason: "kernel_unavailable" });
    for (const directory of [generations, witness]) expect(await readdir(directory)).toEqual(["identity"]);

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(resetResearchMember(input, x.f.ctx, route)).rejects.toMatchObject({ reason: "reset_not_wired" });
      for (const directory of [generations, witness]) expect((await readdir(directory)).sort()).toEqual(["1.slot", "identity"]);
    }
  });

  it("requires a fresh worker to exceed the kernel generation and reuses only its own equal slot", async () => {
    const x = await fixture("primary");
    const route = x.runtime();
    const generations = join(x.paths.control, "worker-generations");
    const witness = join(x.paths.control, "worker-generation-witness");
    const reset = () => resetResearchMember(input, x.f.ctx, route);

    x.authority.record.worker_generation = 1;
    await expect(reset()).rejects.toMatchObject({ reason: "generation_mismatch" });
    for (const directory of [generations, witness]) expect(await readdir(directory)).toEqual(["identity"]);

    const control = await new ControlStore(x.paths).refresh(x.f.ctx.paseo, { readOnly: true });
    await expect(WorkerGeneration.start(x.paths.control, control)).resolves.toMatchObject({ number: 1 });
    await expect(reset()).rejects.toMatchObject({ reason: "reset_not_wired" });

    x.authority.record.worker_generation = 2;
    await expect(reset()).rejects.toMatchObject({ reason: "reset_not_wired" });
    x.authority.record.worker_generation = 3;
    await expect(reset()).rejects.toMatchObject({ reason: "generation_mismatch" });
    for (const directory of [generations, witness]) {
      expect((await readdir(directory)).sort()).toEqual(["1.slot", "2.slot", "identity"]);
    }
  });

  it.each([
    ["auth-refused", ["hello", "auth"]],
    ["malformed-authority", ["hello", "auth", "swarm.mode.get"]],
  ] as const)("leaves generation evidence unchanged on %s", async (failure, frames) => {
    const x = await fixture("primary");
    x.open.mockRestore();
    const peer = await fakeKernel({
      discovery: { versions: ["0.3"] },
      hello(frame, connection) {
        connection.reply({ id: frame.id, result: signedHello(frame.params as Hello, { version: "0.3", node_id: nodeId }) });
      },
      ...(failure === "auth-refused" && {
        auth(frame, connection) {
          connection.reply({ id: frame.id, error: { code: "unauthenticated", message: "Fixture refusal" } });
        },
      }),
      request(frame, connection) {
        connection.reply({ id: frame.id, result: { record: "malformed" } });
      },
    });
    await writeFile(join(x.values.kernelHome!, "discovery.json"), JSON.stringify(peer.discovery), { mode: 0o600 });
    const generationEvidence = () => Promise.all(["worker-generations", "worker-generation-witness"].map(async name => {
      const directory = join(x.paths.control, name);
      const files = (await readdir(directory)).sort();
      return Promise.all(files.map(async file => ({ file, bytes: await readFile(join(directory, file), "utf8") })));
    }));
    const before = await generationEvidence();
    await expect(resetResearchMember(input, x.f.ctx, x.runtime())).rejects.toMatchObject(failure === "auth-refused"
      ? { reason: "credential_rejected", message: expect.stringContaining("the operator token") } : { reason: "kernel_unavailable" });
    expect(await generationEvidence()).toEqual(before);
    expect(peer.received).toHaveLength(1);
    expect(peer.received[0]!.frames.map(frame => frame.method)).toEqual(frames);
    expect(x.f.creates).toEqual([]);
  });

  it.each(["killed", "blocked", "slow", "wrong version"] as const)(
    "keeps Reset closed with no native fallback when the peer is %s", async failure => {
      const x = await fixture("primary");
      x.open.mockRestore();
      const peer = await fakeKernel({
        discovery: { versions: ["0.3"] },
        hello(frame, connection) {
          connection.reply({ id: frame.id, result: signedHello(frame.params as Hello, {
            version: failure === "wrong version" ? "0.2" : "0.3", node_id: nodeId,
          }) });
        },
        request(frame, connection) {
          if (failure === "killed") connection.socket.destroy();
          if (failure === "slow") {
            const timer = setTimeout(() => connection.reply({ id: frame.id, result: x.authority }), 5500);
            void connection.closed.then(() => clearTimeout(timer));
          }
        },
      });
      await writeFile(join(x.values.kernelHome!, "discovery.json"), JSON.stringify(peer.discovery), { mode: 0o600 });
      await withProjectWriteLock(x.f.root, async () => {
        await expect(resetResearchMember(input, x.f.ctx, x.runtime())).rejects.toMatchObject({
          reason: failure === "wrong version" ? "unsupported_version" : "kernel_unavailable",
        });
      });
      expect(peer.received).toHaveLength(1);
      expect(peer.received[0]!.frames.map(frame => frame.method)).toEqual(
        failure === "wrong version" ? ["hello"] : ["hello", "auth", "swarm.mode.get"],
      );
      for (const namespace of ["worker-generations", "worker-generation-witness"]) {
        expect(await readdir(join(x.paths.control, namespace))).toEqual(["identity"]);
      }
      expect(x.f.creates).toEqual([]);
      expect(x.f.sends).toEqual([]);
    },
  );

  it("retries a failed worker allocation after the namespace is repaired", async () => {
    const x = await fixture("primary");
    const route = x.runtime();
    const generations = join(x.paths.control, "worker-generations");
    await chmod(generations, 0o755);
    await expect(resetResearchMember(input, x.f.ctx, route)).rejects.toMatchObject({ reason: "generation_mismatch" });
    expect(await readdir(generations)).toEqual(["identity"]);
    await chmod(generations, 0o700);
    await expect(resetResearchMember(input, x.f.ctx, route)).rejects.toMatchObject({ reason: "reset_not_wired" });
    expect((await readdir(generations)).sort()).toEqual(["1.slot", "identity"]);
  });

  it("refuses a nonlocal token directory before authentication or worker allocation", async () => {
    const x = await fixture("primary");
    const blocked: string[] = [];
    x.storage.mockImplementation(async paths => {
      for (const path of paths) {
        if (await realpath(path) === x.home) blocked.push(path);
      }
      return blocked.length === 0;
    });
    await expect(resetResearchMember(input, x.f.ctx, x.runtime())).rejects.toMatchObject({ reason: "kernel_configuration_invalid" });
    expect(blocked).toEqual([expect.stringMatching(/^\/proc\/self\/fd\/\d+$/)]);
    expect(x.open).not.toHaveBeenCalled();
    expect(await readdir(join(x.paths.control, "worker-generations"))).toEqual(["identity"]);
  });

  it("refuses a different kernel node before sending the Operator token", async () => {
    const x = await fixture("primary");
    x.open.mockRestore();
    const peer = await fakeKernel({ discovery: { versions: ["0.3"] },
      hello(frame, connection) {
        connection.reply({ id: frame.id, result: signedHello(frame.params as Hello, { version: "0.3" }) });
      },
    });
    await writeFile(join(x.values.kernelHome!, "discovery.json"), JSON.stringify(peer.discovery), { mode: 0o600 });
    await expect(resetResearchMember(input, x.f.ctx, x.runtime())).rejects.toMatchObject({ reason: "node_mismatch" });
    expect(peer.received).toHaveLength(1);
    expect(peer.received[0]!.frames.map(frame => frame.method)).toEqual(["hello"]);
    expect(x.f.creates).toEqual([]);
  });

  it.each(["symlink", "bad_mode", "writable_parent", "checkout", "bad_pin"] as const)("refuses unsafe credentials or binary (%s)", async kind => {
    const x = await fixture("primary");
    const original = x.values.operatorTokenPath!;
    if (kind === "symlink") {
      x.values.operatorTokenPath = join(x.home, "link");
      await symlink(original, x.values.operatorTokenPath);
    } else if (kind === "bad_mode") {
      await chmod(original, 0o400);
    } else if (kind === "writable_parent") {
      const dir = join(x.home, "writable");
      await mkdir(dir);
      await chmod(dir, 0o777);
      x.values.operatorTokenPath = join(dir, "operator.token");
      await writeFile(x.values.operatorTokenPath, token, { mode: 0o600 });
    } else if (kind === "checkout") {
      x.values.operatorTokenPath = join(x.f.root, "operator.token");
      await writeFile(x.values.operatorTokenPath, token, { mode: 0o600 });
    } else {
      x.values.binarySha256 = hash("different file");
    }
    await expect(resetResearchMember(input, x.f.ctx, x.runtime())).rejects.toMatchObject({ reason: "kernel_configuration_invalid" });
    expect(x.open).not.toHaveBeenCalled();
  });

  it.each(["kernel_unavailable", "unsupported_version", "node_mismatch", "generation_mismatch",
    "revision_mismatch", "reset_not_wired"] as const)("blocks %s without invoking a native operation", async reason => {
    const x = await fixture("primary");
    if (reason === "kernel_unavailable") x.open.mockRejectedValue(new KernelClientError(reason, "disconnected"));
    if (reason === "unsupported_version") x.session.version = "0.2";
    if (reason === "node_mismatch") x.session.nodeId = `node_${"1".repeat(26)}`;
    if (reason === "generation_mismatch") x.authority.record.worker_generation = 2;
    if (reason === "revision_mismatch") x.authority.record.mode_revision++;
    await withProjectWriteLock(x.f.root, async () => {
      await expect(resetResearchMember(input, x.f.ctx, x.runtime())).rejects.toMatchObject({ reason });
    });
    expect(x.open).toHaveBeenCalledOnce();
    if (["generation_mismatch", "revision_mismatch", "reset_not_wired"].includes(reason)) {
      expect(x.request.mock.calls).toEqual([["swarm.mode.get", { swarm_id: swarmId }]]);
    } else {
      expect(x.request).not.toHaveBeenCalled();
    }
    if (reason !== "reset_not_wired") {
      expect(await readdir(join(x.paths.control, "worker-generations"))).toEqual(["identity"]);
      expect(await readdir(join(x.paths.control, "worker-generation-witness"))).toEqual(["identity"]);
    }
    expect(x.f.creates).toEqual([]);
    expect(x.f.sends).toEqual([]);
  });
});

// The entry points stay disabled. These tests reach the private implementation behind their activation check.
describe("authority transition entry points", { timeout: 20_000 }, () => {
  async function transitionFixture(mode: "shadow" | "primary", offline?: RunCommand) {
    const x = await fixture(mode, { configured: true });
    const { paseo } = x.f.ctx;
    const writer = controlEnrolmentWriter(x.store, paseo);
    const publish = vi.fn<EnrolmentPorts["writer"]["publish"]>((...args) => writer.publish(...args));
    const read = vi.fn<EnrolmentPorts["placement"]["read"]>(async ({ projectId, teamId, definition, workspaceId }) =>
      ({ projectId, teamId, definition, workspaceId, claimed: false }));
    const held = { now: false };
    const native = {
      now: () => 0,
      exclusive: async <T>(_row: unknown, work: () => Promise<T>) => {
        held.now = true;
        try { return await work(); } finally { held.now = false; }
      },
      read: vi.fn<EnrolmentPorts["native"]["read"]>(async () => [{ memberId: "lead", pending: false, matches: true }]),
      definition: async () => fixtureDefinition,
      lastSeq: async () => 0,
    };
    if (mode === "shadow") {
      const { placement: _placement, ...record } = x.authority.record;
      x.authority.record = { ...record, authority: "native", native_mode: "off", mode_revision: 0, placement_revision: 0, driver_epoch: 0 };
    }
    const lines: string[] = [];
    const nativeStop = vi.fn(async (..._args: unknown[]): Promise<{ terminated: string[]; failed: string[] }> => ({ terminated: ["helper"], failed: [] }));
    const route = () => {
      const runtime = new PrimaryRuntime({ read: async () => ({ status: "ready", revision: "1", values: x.values }) },
      x.paths, x.storage, undefined, { writer: { publish }, placement: { read }, native, review: async () => [], mirror: { check: async () => {}, apply: async () => {}, verify: async () => true } },
      undefined, line => { lines.push(line); }, nativeStop, undefined, offline && (() => offline));
      // An open run goes on until its process ends, so it would reach the next test.
      cleanups.push(() => runtime.stop());
      return runtime;
    };
    const row = async () => {
      const snapshot = await x.store.refresh(paseo);
      if (snapshot.state !== "ready") throw new Error("Fixture control unavailable.");
      return snapshot.index.enrolments.find(item => item.key === x.key)!;
    };
    return { ...x, paseo, publish, read, native, held, route, row, nativeStop, lines };
  }

  it("protects the row first, bootstraps from kernel counters and reopens native Reset after a verified cancel", async () => {
    const x = await transitionFixture("shadow");
    const route = x.route();
    const cutover = async () => {
      const recovered = await route["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo,
        (planner, connection) => planner.recover(connection));
      if (recovered?.state !== "stable") throw new Error("The fixture fence is not stable.");
      return recovered;
    };
    const first = await cutover();
    // The local counters are nonzero while the kernel has never switched this Swarm.
    expect(first.record).toMatchObject({ revision: 1, mode: "shadow", revisions: { mode: 0, placement: 0, control: 2 } });
    expect(await x.row()).toMatchObject({ primaryFence: true, modeRevision: 6, placementRevision: 3 });
    await expect(route.beforeReset("wks", x.paseo, "lead")).rejects.toMatchObject({ reason: "revision_mismatch" });

    // Reusing the protected row creates no second fence or row write.
    expect((await cutover()).record).toEqual(first.record);
    expect(x.publish).toHaveBeenCalledOnce();

    await route["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, (planner, connection) => planner.cancel(connection, 1));
    expect(await x.row()).toMatchObject({ modeRevision: 7, placementRevision: 3 });
    expect(await x.row()).not.toHaveProperty("primaryFence");
    await expect(route.beforeReset("wks", x.paseo, "lead")).resolves.toBeUndefined();
    await expect(x.route().beforeReset("wks", x.paseo, "lead")).resolves.toBeUndefined();

    expect((await cutover()).record).toMatchObject({ revision: 3, phase: "stable" });
    expect(await x.row()).toMatchObject({ primaryFence: true, modeRevision: 8 });
  });

  it("offers only an earlier action while a switch is open, and not while its run goes on", async () => {
    const x = await transitionFixture("shadow");
    const route = x.route();
    const list = () => route["listDecisions"]("wks", x.paseo);
    const decide = (item: { id: string; state: string }) =>
      route["runDecision"]({ workspaceId: "wks", id: item.id, state: item.state, choice: "record_unknown", continuation: hash("window") }, x.paseo);
    // A Swarm that was never switched has nothing to decide, and nobody asks the kernel.
    expect(await list()).toEqual({ items: [] });
    expect(await decide({ id: "earlier:x", state: hash("shown") })).toEqual({ state: "changed" });
    expect(x.request).not.toHaveBeenCalled();

    await route["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, async () => {});
    const directory = join(x.paths.control, (await readdir(x.paths.control)).find(entry => entry.startsWith("fence-"))!);
    const journalId = randomUUID();
    await writeFile(join(directory, "pending-effect.json"), JSON.stringify({ kind: "delivery", claimId: `dlv_${suffix}`, leaseEpoch: 1, operationId: "op-1",
      requestKey: `dlv_${suffix}`, nativeHandle: "agent-a", expectedBinding: "sess:1", expiresAt: 9, fenceRevision: 1, controlRevision: 1, placementRevision: 1,
      status: "may_have_run", journalId, swarmId, workerGeneration: 1, driverEpoch: 1, modeRevision: 1, startedAt: 1_000, process: { ...await processIdentity(), boot: randomUUID() } }), { mode: 0o600 });
    const { items } = await list();
    expect(items).toMatchObject([{ kind: "earlier", action: "message", agentId: "agent-a", choices: ["record_unknown"] }]);
    const input = { workspaceId: "wks", id: items[0]!.id, state: items[0]!.state, choice: "record_unknown", continuation: hash("window") } as const;
    const given = await decide(items[0]!);
    // Giving up needs no kernel, but the Swarm has to be this host's.
    expect(await route.withdraw(input, x.paseo)).toEqual({ state: "unavailable" });
    expect(await route["runWithdrawal"]({ ...input, workspaceId: "wks_other" }, x.paseo)).toEqual({ state: "kept" });
    expect(await decide(items[0]!)).toEqual(given);
    const asking = x.request.mock.calls.length;
    expect(await route["runWithdrawal"](input, x.paseo)).toEqual({ state: "withdrawn" });
    expect(x.request).toHaveBeenCalledTimes(asking);
    const asked = await decide(items[0]!);
    expect(asked).toMatchObject({ state: "approval", passphrase: false });
    expect(asked).not.toEqual(given);

    // A run of this process may still settle it.
    let end = () => {};
    vi.mocked(switchToKernel).mockImplementationOnce(() => new Promise(resolve => { end = () => resolve({ state: "cancelled", reason: "user" } as never); }));
    const run = route["runSwitch"]({ workspaceId: "wks" }, x.paseo, { resume: true }).catch(() => {});
    await until(async () => expect((await list()).items).toMatchObject([{ waits: "switch_running", choices: [] }]));
    // Its approval outlasts that run.
    expect(await decide(items[0]!)).toEqual(asked);
    end();
    await run;
    await route.stop();

    // Without the kernel, the item stays on the list, and what was shown before cannot be decided.
    x.open.mockRejectedValue(new KernelClientError("kernel_unavailable", "fixture outage"));
    const restarted = x.route();
    await expect(restarted["listDecisions"]("wks", x.paseo)).resolves.toMatchObject({ refusal: "kernel_unavailable",
      items: [{ id: `earlier:${journalId}`, offline: true }] });
    await expect(restarted["runDecision"]({ workspaceId: "wks", id: items[0]!.id, state: items[0]!.state, choice: "record_unknown", continuation: hash("window") }, x.paseo))
      .resolves.toEqual({ state: "refused", reason: "kernel_unavailable" });
    expect(await readdir(directory)).toContain("pending-effect.json");
  });

  it("shows the conversation that had an uncertain message, not the member's session of today", async () => {
    const x = await fixture("primary"), { paseo } = x.f.ctx;
    const route = x.runtime();
    cleanups.push(() => route.stop());
    const message = (seq: number) => ({ message_id: { origin_seq: seq }, from_member_id: "lead", to_member_id: "coder", thread_id: "t", summary: `m${seq}`, body: "Body",
      admitted_at_ms: 1, delivery: { delivery_id: `dlv_${seq}`, state: "uncertain" } });
    vi.spyOn(SwitchedSwarm.prototype, "uncertain").mockResolvedValue([1, 2].map(seq => ({ message: message(seq), agentId: "agent-now" })) as never);
    x.request.mockImplementation(async method => method === "intent.list" ? { intents: [] } as never : x.authority);
    await saveKernelFeed(x.f.root, "team", [{ seq: 1, deliveryId: "dlv_1", threadId: "t", fromMemberId: "lead", fromAgentId: "agent-lead", toMemberId: "coder",
      toAgentId: "agent-before", summary: "m1", body: "Body", timestamp: 1, deliveryStatus: "uncertain" }]);
    expect(await route["listDecisions"]("wks", paseo)).toMatchObject({ items: [{ seq: 1, agentId: "agent-before" }, { seq: 2, agentId: "agent-now" }] });
  });

  describe("Stop All while a switch is open", () => {
    const place = { projectId: "prj_1", workspaceId: "wks" };
    const all = { scope: "stop_all" } as const;
    async function openSwitch() {
      const x = await transitionFixture("shadow");
      const route = x.route();
      await route["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, async () => {});
      expect(await x.row()).toMatchObject({ primaryFence: true });
      const name = (await readdir(x.paths.control)).find(entry => entry.startsWith("fence-"))!;
      return { ...x, first: route, clicks: new StopClicks({ directory: join(x.paths.control, name) }, () => {}) };
    }

    it("stays behind the activation check", async () => {
      const x = await openSwitch();
      await expect(x.first.stopWhileSwitching(x.paseo, place, all)).resolves.toBeUndefined();
      await expect(x.first.stopPending(x.paseo, place)).resolves.toBe(false);
      expect(await x.row()).toMatchObject({ primaryFence: true });
    });

    it("cancels the switch and then runs once in Paseo", async () => {
      const x = await openSwitch();
      x.nativeStop.mockImplementation(async () => {
        expect(await x.row()).not.toHaveProperty("primaryFence");
        await expect(x.first["savedStop"](x.paseo, place)).resolves.toBe(true);
        return { terminated: ["helper"], failed: [] };
      });
      await expect(x.first["stopOpenSwitch"](x.paseo, place, all)).resolves.toEqual({ state: "switch_cancelled", terminated: ["helper"], failed: [] });
      expect(x.nativeStop).toHaveBeenCalledExactlyOnceWith(x.paseo, "wks", expect.anything(), expect.objectContaining({ waitsFor: { kind: "switch", modeRevision: 0 } }));
      await expect(x.first["savedStop"](x.paseo, place)).resolves.toBe(false);
      // Paseo serves the Swarm now, so a second click takes today's path.
      await expect(x.first["stopOpenSwitch"](x.paseo, place, all)).resolves.toBeUndefined();
    });

    it("continues after a restart, and starts no new switch before the stop has finished", async () => {
      const x = await openSwitch();
      x.nativeStop.mockRejectedValue(new Error("fixture"));
      await expect(x.first["stopOpenSwitch"](x.paseo, place, all)).resolves.toEqual({ state: "after_switch" });
      const restarted = x.route();
      const work = vi.fn(async () => {});
      await expect(restarted["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, work)).rejects.toMatchObject({ reason: "stop_unfinished" });
      expect(await x.row()).not.toHaveProperty("primaryFence");

      // Some sessions could not be archived. The click stays for the next wake.
      x.nativeStop.mockResolvedValue({ terminated: [], failed: ["helper"] });
      await x.route()["serveSwitched"](x.paseo);
      await until(() => expect(x.lines.at(-1)).toContain("sessions_not_archived"));
      x.nativeStop.mockResolvedValue({ terminated: ["helper"], failed: [] });
      await x.route()["serveSwitched"](x.paseo);
      await until(async () => expect(await restarted["savedStop"](x.paseo, place)).toBe(false));
      const calls = x.nativeStop.mock.calls.length;
      await restarted["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, work);
      expect(work).toHaveBeenCalledOnce();
      expect(x.nativeStop).toHaveBeenCalledTimes(calls);
    });

    it("speaks of a saved Stop All only if there is one, and says so if nobody can tell", async () => {
      const x = await openSwitch();
      await x.first["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, (planner, connection) => planner.cancel(connection, 1));
      const stopLines = () => x.lines.filter(line => line.includes("Stop All"));
      const route = x.route(), read = vi.spyOn(StopClicks.prototype, "read"), clock = vi.spyOn(Date, "now"), real = Date.now();
      let passed = 0;
      const wake = async () => {
        const before = read.mock.calls.length;
        clock.mockReturnValue(real + (passed += 60_000));
        await route["serveSwitched"](x.paseo);
        // The look after the failed one decides what is said.
        await until(() => expect(read.mock.calls.length).toBeGreaterThanOrEqual(before + 2));
        await new Promise(resolve => setTimeout(resolve, 50));
      };
      try {
        // As in the drill: one look failed while another part of the plugin wrote the records, and nothing was saved.
        read.mockRejectedValueOnce(new EffectsBlocked("fence_untrusted"));
        await wake();
        expect(stopLines()).toEqual([]);

        read.mockRejectedValue(new Error("EACCES: fixture"));
        await wake();
        await wake();
        expect(stopLines()).toEqual([expect.stringContaining("whether a Stop All is saved cannot be read (Error: EACCES: fixture)")]);
      } finally {
        read.mockRestore();
        clock.mockRestore();
      }
    });

    it("finds the click again when the kernel home comes back, and refuses no spawn without it", async () => {
      const x = await openSwitch();
      x.nativeStop.mockRejectedValue(new Error("fixture"));
      await x.first["stopOpenSwitch"](x.paseo, place, all);
      const { kernelHome } = x.values;
      Reflect.deleteProperty(x.values, "kernelHome");
      await expect(x.route()["savedStop"](x.paseo, place)).resolves.toBe(false);
      x.values.kernelHome = kernelHome;
      await expect(x.route()["savedStop"](x.paseo, place)).resolves.toBe(true);
    });

    it("allows spawning once a saved click has written its targets, and refuses while targets are missing", async () => {
      const x = await openSwitch();
      x.nativeStop.mockRejectedValueOnce(new Error("fixture"));
      await x.first["stopOpenSwitch"](x.paseo, place, all);
      const pending = await x.clicks.read();
      expect(pending).toBeDefined();
      await expect(x.first["savedStop"](x.paseo, place)).resolves.toBe(true);
      await x.clicks.saveTargets(pending!, [{ receiptKey: "r1", memberId: "helper", agentIds: ["a1"] }]);
      await expect(x.first["savedStop"](x.paseo, place)).resolves.toBe(false);
    });

    it("names the sessions that keep a new switch from starting", async () => {
      const x = await openSwitch();
      x.f.agents.push({ id: "agent-live", labels: {} } as never);
      x.nativeStop.mockImplementation(async (_paseo, _workspace, clicks, click) => {
        await (clicks as StopClicks).saveTargets(click as StopClick, [{ receiptKey: "key", memberId: "lead", agentIds: ["agent-live", "agent-gone"] }]);
        return { terminated: [], failed: ["lead"] };
      });
      await x.first["stopOpenSwitch"](x.paseo, place, all);
      await expect(x.route()["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, vi.fn())).rejects.toMatchObject({
        reason: "stop_unfinished", message: expect.stringContaining("Still running: lead (agent-live).") });
    });

    it("runs a saved click when the transition that it waits for ends", async () => {
      const x = await openSwitch();
      await x.clicks.save({ kind: "switch", modeRevision: 0 });
      await x.first["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, (planner, connection) => planner.cancel(connection, 1));
      expect(x.nativeStop).toHaveBeenCalledOnce();
    });

    it("changes nothing without the kernel, and says so when an earlier click still waits", async () => {
      const x = await openSwitch();
      x.open.mockRejectedValue(new KernelClientError("kernel_unavailable", "fixture outage"));
      await expect(x.first["stopOpenSwitch"](x.paseo, place, all)).rejects.toMatchObject({ reason: "kernel_unavailable" });
      await expect(x.first["savedStop"](x.paseo, place)).resolves.toBe(false);

      // With an earlier click on disk, the answer is that it still waits.
      await x.clicks.save({ kind: "handback", handbackId: "hnd_1", modeRevision: 7 });
      await expect(x.first["stopOpenSwitch"](x.paseo, place, all)).resolves.toEqual({ state: "after_handback" });
      expect(x.nativeStop).not.toHaveBeenCalled();
      expect(await x.row()).toMatchObject({ primaryFence: true });
    });
  });

  describe("what the panel reads and starts", () => {
    const run = vi.mocked(switchToKernel);
    const confirmed = [...behaviourDifferences];
    const passed = { available: true as const, reasons: [], waiting: [], sessions: [] };
    async function panel(offline?: RunCommand) {
      const x = await transitionFixture("shadow", offline), route = x.route();
      const check = vi.spyOn(route as unknown as { runCheck(): Promise<typeof passed> }, "runCheck").mockResolvedValue(passed);
      return { ...x, route, check, read: () => route["readState"]("wks", x.paseo),
        start: (digest = checkDigest(passed), agreed = confirmed) =>
          route["startRun"]({ to: "kernel", workspaceId: "wks", digest, confirmed: agreed, endBackgroundWork: true }, x.paseo) };
    }

    it("answers unavailable before activation, and reads no settings and no kernel", async () => {
      const x = await transitionFixture("shadow"), route = x.route();
      const settings = vi.spyOn(route["settings"], "read");
      expect(await route.state("wks", x.paseo)).toEqual({ available: false });
      expect(await route.start({ to: "native", workspaceId: "wks" }, x.paseo)).toEqual({ state: "unavailable" });
      expect(await route.run({ workspaceId: "wks", action: "cancel" }, x.paseo)).toEqual({ state: "unavailable" });
      expect(await route.checkSettings({ values: {} }, x.paseo)).toEqual({ available: false });
      expect(await route.reload({ workspaceId: "wks", agentId: "agent-a" }, x.paseo)).toEqual({ state: "unavailable" });
      expect(settings).not.toHaveBeenCalled();
      expect(x.open).not.toHaveBeenCalled();
    });

    it("names what the settings lack and who is in charge", async () => {
      const x = await panel();
      expect(kernelStateRpc.output.parse({ available: true, ...await x.read() })).toEqual({ available: true, charge: "paseo", enrolled: true, missing: ["driverTokenPath"], supported: true, reloads: [],
        decisions: { items: [] }, stranded: [] });
      x.values.driverTokenPath = join(x.home, "driver.token");
      expect(await x.read()).toMatchObject({ missing: [] });
      expect(await x.route["readState"]("other", x.paseo)).toMatchObject({ charge: "paseo", enrolled: false });
    });

    it("tells what the kernel's records take, whoever is in charge, and leaves it out if nobody can tell", async () => {
      const x = await panel(), home = join(x.home, "other-kernel");
      await mkdir(home, { mode: 0o700 });
      x.values.kernelHome = home;
      expect(await x.read()).not.toHaveProperty("ledgerBytes");
      await writeFile(join(home, "ledger.sqlite3"), Buffer.alloc(4_096));
      expect(await x.read()).toMatchObject({ charge: "paseo", ledgerBytes: 4_096 });
      expect(await x.route["readState"]("other", x.paseo)).toMatchObject({ enrolled: false, ledgerBytes: 4_096 });
      for (const value of [undefined, "relative/kernel"]) {
        x.values.kernelHome = value;
        expect(await x.read()).not.toHaveProperty("ledgerBytes");
      }
    });

    it("starts only what the user saw, and only with every difference confirmed", async () => {
      const x = await panel();
      expect(await x.start("sha256:older")).toEqual({ state: "changed" });
      expect(await x.start(undefined, confirmed.slice(1))).toEqual({ state: "changed" });
      const refused = { ...passed, reasons: [{ reason: "pending_effect" as const }] };
      x.check.mockResolvedValue(refused as never);
      expect(await x.start(checkDigest(refused))).toEqual({ state: "refused", reason: "pending_effect" });
      expect(run).not.toHaveBeenCalled();
      expect(await x.row()).not.toHaveProperty("primaryFence");
      // The number of background commands may change. Whether there are any may not.
      const working = (backgroundWork?: number) => checkDigest({ ...passed, sessions: [{ memberId: "lead", agentId: "a", provider: "claude", ...(backgroundWork !== undefined && { backgroundWork }) }] });
      expect(working(1)).toBe(working(2));
      expect(new Set([working(), working(0), working(1)]).size).toBe(3);
    });

    it("starts with messages for members that cannot work only if the user gives them up", async () => {
      const x = await panel();
      const message = (seq: number, out?: true) => ({ seq, from: "lead", to: "worker", summary: "S", ...(out && { out }) });
      const found = { ...passed, waiting: [message(1), message(2, true)] };
      x.check.mockResolvedValue(found as never);
      const start = (more: object) => x.route["startRun"]({ to: "kernel", workspaceId: "wks", digest: checkDigest(found), confirmed, endBackgroundWork: false, ...more }, x.paseo);
      expect(await start({})).toEqual({ state: "changed" });
      expect(await start({ giveUp: false })).toEqual({ state: "changed" });
      expect(run).not.toHaveBeenCalled();
      // The fence does not move here, so the plugin may try to go on with this run.
      run.mockResolvedValue({ state: "switched", messages: [] });
      expect(await start({ giveUp: true })).toEqual({ state: "started" });
      await until(async () => expect(await x.read()).toMatchObject({ last: { state: "switched" } }));
      expect(run.mock.calls[0]![0].givenUp).toEqual(new Set([2]));
    });

    it("asks again before a hand-back only about a message that the user has not seen, and never waits for the list", async () => {
      const x = await panel();
      await x.route["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, async () => {});
      const back = vi.spyOn(x.route as unknown as { runHandback(): Promise<unknown> }, "runHandback").mockResolvedValue({ state: "cancelled", reason: "cancelled" });
      const held = vi.spyOn(SwitchedSwarm.prototype, "held").mockResolvedValue([{ seq: 4, from: "lead", to: "worker", summary: "S" }]);
      cleanups.push(async () => { held.mockRestore(); });
      const start = async (seen?: number[]) => {
        back.mockClear();
        const answer = await x.route["startRun"]({ to: "native", workspaceId: "wks", ...(seen && { seen }) }, x.paseo);
        if (answer.state === "started") await until(async () => expect((await x.read()).run?.running).toBeFalsy());
        return [answer.state, back.mock.calls.length];
      };
      expect(await x.route["readHeld"]("wks", x.paseo)).toEqual({ state: "read", messages: [{ seq: 4, from: "lead", to: "worker", summary: "S" }] });
      expect(await start([3])).toEqual(["changed", 0]);
      expect(await start([])).toEqual(["changed", 0]);
      // Message 3 has left the list since.
      expect(await start([3, 4])).toEqual(["started", 1]);
      const asked = held.mock.calls.length;
      expect(await start()).toEqual(["started", 1]);
      expect(held).toHaveBeenCalledTimes(asked);
      held.mockRejectedValue(new KernelClientError("kernel_unavailable", "fixture outage"));
      expect(await start([3])).toEqual(["started", 1]);
      expect(await x.route["readHeld"]("wks", x.paseo)).toEqual({ state: "unknown" });
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        held.mockReturnValue(new Promise(() => {}));
        const answer = start([3]);
        await vi.waitFor(() => expect(held.mock.calls.length).toBeGreaterThan(asked + 2));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await answer).toEqual(["started", 1]);
      } finally { vi.useRealTimers(); }
    });

    it("shows a run from the click to its result, and keeps the result after a restart", async () => {
      const x = await panel();
      let end = () => {};
      run.mockImplementationOnce(async input => {
        expect(input).toMatchObject({ confirmedDifferences: confirmed, endBackgroundWork: true, resume: false });
        input.progress({ step: "approving", command: "approve", expiresAt: 5 });
        await new Promise<void>(resolve => { end = resolve; });
        return { state: "switched", messages: [{ seq: 1, from: "lead", to: "worker", summary: "Lost", outcome: "not_sent" }] };
      });
      expect(await x.start()).toEqual({ state: "started" });
      // Also before the run has reached its first step.
      expect(await x.start()).toEqual({ state: "refused", reason: "transition_in_progress" });
      expect((await x.read()).run).toMatchObject({ to: "kernel", running: true, committed: false });
      await until(async () => expect(await x.read()).toMatchObject({ charge: "closed", run: { step: "approving", command: "approve", until: 5 } }));
      end();
      const last = { to: "kernel", state: "switched", at: expect.any(Number), messages: [{ seq: 1, outcome: "not_sent" }] };
      await until(async () => expect(await x.read()).toMatchObject({ last }));
      expect(await x.route.stop()).toBeUndefined();
      const restarted = await x.route["readState"]("wks", x.paseo);
      expect(restarted).toMatchObject({ last });
    });

    it("keeps why a run did not finish until the next attempt, and cancels an open one", async () => {
      const x = await panel();
      // The plugin goes on by itself with a run of this process. Here only the user does.
      vi.spyOn(x.route as unknown as { serveSwitched(): Promise<void> }, "serveSwitched").mockResolvedValue();
      run.mockRejectedValueOnce(new EffectsBlocked("begin_unresolved"));
      expect(await x.start()).toEqual({ state: "started" });
      await until(async () => expect(await x.read()).toMatchObject({ failed: "begin_unresolved" }));
      expect(x.lines.filter(line => line.includes("begin_unresolved")).length).toBeGreaterThan(0);
      await until(async () => expect((await x.read()).run?.running).toBe(false));
      run.mockImplementationOnce(({ cancel }) => new Promise(resolve => {
        cancel.addEventListener("abort", () => resolve({ state: "cancelled", reason: "cancelled" }));
      }));
      expect(await x.route["runAction"]({ workspaceId: "wks", action: "continue" }, x.paseo)).toEqual({ state: "started" });
      expect(await x.read()).not.toHaveProperty("failed");
      await until(() => expect(run).toHaveBeenCalledTimes(2));
      expect(await x.route["runAction"]({ workspaceId: "wks", action: "cancel" }, x.paseo)).toEqual({ state: "started" });
      await until(async () => expect(await x.read()).toMatchObject({ last: { state: "cancelled", reason: "cancelled", to: "kernel" } }));
    });

    it("names the settings that a hand-back could not write, in the panel and in the log", async () => {
      const x = await panel();
      vi.spyOn(x.route as unknown as { serveSwitched(): Promise<void> }, "serveSwitched").mockResolvedValue();
      run.mockRejectedValueOnce(new DefinitionRefused("definition_copy_missing", "/swarm.yaml", ["roles.one", "roles.two"]));
      await x.start();
      await until(async () => expect(await x.read()).toMatchObject({ failed: "definition_copy_missing", failedFields: ["roles.one", "roles.two"] }));
      expect(kernelStateRpc.output.safeParse({ available: true, ...await x.read() }).success).toBe(true);
      expect(x.lines).toContainEqual(expect.stringContaining("the run did not finish (definition_copy_missing: roles.one, roles.two)"));
    });

    it("names every problem of the settings at once, by the rules that apply at use, and no token", async () => {
      const x = await panel();
      const check = (values: object) => x.route["readSettings"](values, x.paseo);
      const driverTokenPath = join(x.home, "driver.token");
      await writeFile(driverTokenPath, `${token}\n`, { mode: 0o600 });
      const good = { ...x.values, driverTokenPath };
      expect((await check(good)).problems).toEqual([]);
      expect((await check({})).problems).toEqual(primarySettingNames.map(setting => ({ setting, problem: "required" })));
      await chmod(driverTokenPath, 0o644);
      await symlink(good.binaryPath!, join(x.home, "link"));
      const found = await check({ kernelHome: join(x.home, "absent"), binaryPath: join(x.home, "link"), binarySha256: "AB", operatorTokenPath: "relative", driverTokenPath });
      expect(found.problems).toEqual([{ setting: "kernelHome", problem: "not_found" }, { setting: "binaryPath", problem: "unusable" },
        { setting: "binarySha256", problem: "sha_format" }, { setting: "operatorTokenPath", problem: "not_absolute" }, { setting: "driverTokenPath", problem: "unusable" }]);
      await chmod(driverTokenPath, 0o600);
      expect((await check({ ...good, binarySha256: hash("another") })).problems).toEqual([{ setting: "binarySha256", problem: "sha_mismatch" }]);
      await chmod(good.kernelHome!, 0o755);
      expect((await check({ ...good, operatorTokenPath: join(x.home, "absent") })).problems).toEqual([{ setting: "kernelHome", problem: "unusable" }, { setting: "operatorTokenPath", problem: "not_found" }]);
      // A folder inside a Project is refused, whoever owns it.
      const inside = join(x.f.root, "kernel");
      await mkdir(inside, { mode: 0o700 });
      expect((await check({ ...good, kernelHome: inside })).problems).toEqual([{ setting: "kernelHome", problem: "unusable" }]);
      await chmod(x.home, 0o755);
      expect((await check(good)).problems).toEqual([{ problem: "host_unchecked" }]);
      await chmod(x.home, 0o700);
      expect(JSON.stringify([found, x.lines])).not.toContain(token);
      expect(x.open).not.toHaveBeenCalled();
    });

    it("suggests the Shadow setup, and keeps the kernel home of a protected Swarm", async () => {
      const x = await panel();
      const driverTokenPath = join(x.home, "driver.token");
      await writeFile(driverTokenPath, token, { mode: 0o600 });
      const good = { ...x.values, driverTokenPath }, home = good.kernelHome!, other = join(x.home, "other-kernel");
      await mkdir(other, { mode: 0o700 });
      const check = (values?: object) => x.route["readSettings"](values, x.paseo);
      expect(await check()).toEqual({ suggested: { kernelHome: x.paths.kernel }, left: [], problems: [] });
      expect((await check({ ...good, kernelHome: other })).problems).toEqual([]);
      await x.route["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, async () => {});
      expect((await check()).home).toEqual({ path: home, teams: ["team"] });
      expect((await check({ ...good, kernelHome: other })).problems).toEqual([{ setting: "kernelHome", problem: "home_in_use" }]);
      // Another client can save anything, so the record names the home, and the form can repair the settings.
      x.values.kernelHome = other;
      expect((await check()).home).toEqual({ path: home, teams: ["team"] });
      expect((await check(good)).problems).toEqual([]);
    });

    it("tells another kernel home from damaged records, and warns before it leaves a Swarm behind", async () => {
      const x = await transitionFixture("shadow"), route = x.route(), home = x.values.kernelHome!, other = join(x.home, "other-kernel");
      await mkdir(other, { mode: 0o700 });
      const check = async () => (await route["runCheck"]("wks", x.paseo)).reasons;
      const left = async (kernelHome: string) => (await route["readSettings"]({ ...x.values, kernelHome }, x.paseo)).left;
      expect(await left(other)).toEqual([]);
      await route["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, async () => {});
      // The form keeps the home of a protected Swarm, so there is nothing to warn about.
      expect(await left(other)).toEqual([]);
      const protect = async (primaryFence: boolean | undefined) => {
        const snapshot = await x.store.refresh(x.paseo);
        if (snapshot.state !== "ready") throw new Error("Fixture control unavailable.");
        await x.store.update(x.paseo, snapshot.index.revision, { id: randomUUID(), action: "test" }, draft => { draft.enrolments[0]!.primaryFence = primaryFence as true; });
      };
      await protect(undefined);
      expect(await left(other)).toEqual(["team"]);
      expect(await left(home)).toEqual([]);

      const changed = { reason: "kernel_home_changed", home }, damaged = { reason: "fence_untrusted" };
      expect(await check()).not.toContainEqual(damaged);
      x.values.kernelHome = other;
      const opened = x.open.mock.calls.length;
      expect(await check()).toContainEqual(changed);
      expect(await check()).not.toContainEqual(damaged);
      // Nothing asks the other kernel, and nothing adopts the recorded home.
      expect(x.open).toHaveBeenCalledTimes(opened);
      expect(x.values.kernelHome).toBe(other);
      expect(await left(other)).toEqual([]);
      expect(await left(home)).toEqual([]);
      await protect(true);
      expect(await route["readState"]("wks", x.paseo)).toMatchObject({ charge: "closed", blocked: "kernel_home_changed" });
      await protect(undefined);

      const directory = join(x.paths.control, (await readdir(x.paths.control)).find(name => name.startsWith("fence-"))!);
      const keep = async (name: string, change: (text: string) => string, expected: object) => {
        const path = join(directory, name), text = await readFile(path, "utf8");
        await writeFile(path, change(text));
        const found = await check();
        await writeFile(path, text);
        expect(found).toContainEqual(expected);
      };
      const checkpoint = (await readdir(directory)).find(name => name.endsWith(".checkpoint"))!;
      await keep(checkpoint, () => "{}", damaged);
      await keep(checkpoint, text => text.replace('"mode":"shadow"', '"mode":"oops"'), damaged);
      // A home that the history does not confirm is no explanation.
      await keep("current.json", text => text.replaceAll(home, join(x.home, "invented")), damaged);
      x.values.kernelHome = home;
      await keep(checkpoint, () => "{}", damaged);
      expect(await check()).not.toContainEqual(damaged);
      expect(await check()).not.toContainEqual(changed);
    });

    it("lists a switched Swarm whose Workspace is gone, but not one that cannot be read", async () => {
      const x = await panel();
      await x.route["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, async () => {});
      const refresh = vi.fn(async (id: string): Promise<unknown> => id === "here" ? { projectId: "prj_1" } : undefined);
      const paseo = { ...x.paseo, workspaces: { ...x.paseo.workspaces, ref: (id: string) => ({ refresh: () => refresh(id) }) } } as never;
      const stranded = async () => (await x.route["readState"]("here", paseo)).stranded;
      expect(await stranded()).toEqual([{ workspaceId: "wks", teamId: "team", workspace: "wks" }]);
      refresh.mockImplementation(async id => id === "here" ? { projectId: "prj_1" } : { projectId: "prj_1", name: "Old work", title: null, archivingAt: "2026-12-13T00:00:00Z" });
      expect(await stranded()).toEqual([{ workspaceId: "wks", teamId: "team", workspace: "Old work" }]);
      refresh.mockImplementation(async id => { if (id === "here") return { projectId: "prj_1" }; throw new Error("fixture"); });
      expect(await stranded()).toEqual([]);
      refresh.mockImplementation(async id => id === "here" ? { projectId: "prj_2" } : undefined);
      expect(await stranded()).toEqual([]);
    });

    it("reads an unexpected answer as a failure, logs it once and never goes to the ledger with it", async () => {
      const command = vi.fn();
      const x = await panel(command as never);
      await x.route["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, async () => {});
      const decide = () => x.route["runDecision"]({ workspaceId: "wks", id: "earlier:x", state: hash("shown"), choice: "record_unknown", continuation: hash("window") }, x.paseo);
      // The route creates its place for decisions on the first call.
      await decide();
      const before = x.lines.length;
      x.open.mockRejectedValue(new KernelClientError("protocol_error", "fixture"));
      for (let call = 0; call < 3; call++) expect(await x.route["listDecisions"]("wks", x.paseo)).toMatchObject({ refusal: "failed" });
      expect(await decide()).toEqual({ state: "refused", reason: "failed" });
      expect(x.lines.slice(before)).toEqual([`Swarm ${swarmId}: decision refused (protocol_error)`]);
      expect(command).not.toHaveBeenCalled();
      x.open.mockRejectedValue(new KernelClientError("request_timeout", "fixture"));
      expect(await x.route["listDecisions"]("wks", x.paseo)).toMatchObject({ refusal: "kernel_unavailable" });
    });
  });

  describe("automatic checks for an interrupted commit", () => {
    const digest = `sha256:${hash("verifier-receipt")}`;
    const transitionId = `trn_${suffix}`;
    const localPhases = ["requested", "blocking", "settling", "awaiting_receipt"] as const;
    type Direction = "cutover" | "handback";
    type Phase = typeof localPhases[number];
    const outcomes = ["unchanged", "wrong-operation", "wrong-transition", "offline-downgrade", "unavailable"] as const;

    async function saved(direction: Direction, phase: Phase, beginSent = false) {
      const toKernel = direction === "cutover";
      const command = vi.fn<RunCommand>(async () => { throw new Error("The automatic probe ran an offline command."); });
      const x = await transitionFixture(toKernel ? "shadow" : "primary", command);
      Object.assign(x.authority, { digest });
      const operationId = `verifier:${direction}`;
      const fence = await x.route()["runTransition"](direction, toKernel ? { workspaceId: "wks" } : { key: x.key }, x.paseo,
        async (planner, connection, _drain, { fence: savedFence }) => {
          const { revisions, revision, mode } = await savedFence.read();
          const now = Date.now();
          const plan = { operationId, target: toKernel ? "kernel_primary" as const : "shadow" as const,
            expected: { ...revisions, control: savedFence.controlRevision() }, approvalExpiresAt: now + 60_000,
            paramsDigest: digest, policyDigest: digest, lineageDigest: digest, differencesDigest: digest,
            ...(toKernel && { lastNativeSeq: 0 }) };
          if (phase === "requested") {
            await savedFence.advance(revision, { phase: "requested", operatorId: connection.session.principal.id, plan });
            return savedFence;
          }
          await planner.plan(connection, revision, plan, { closedAt: now, deadline: now + 60_000 });
          expect((await savedFence.read()).mode).toBe(mode);
          if (beginSent || phase !== "blocking") await savedFence.recordBegin(operationId, "prior-process");
          if (phase !== "blocking") {
            const blocked = await savedFence.read();
            await savedFence.advance(blocked.revision, { phase: "settling", settlement: {
              manifestDigest: digest, quiescenceProof: digest, dispositions: [],
            } });
          }
          if (phase === "awaiting_receipt") {
            const settling = await savedFence.read();
            await savedFence.advance(settling.revision, { phase: "awaiting_receipt", commitRequest: { transitionId, paramsDigest: digest } });
          }
          return savedFence;
        });
      if (!fence) throw new Error("The fixture did not create a fence.");
      expect((await fence.read()).phase).toBe(phase);
      const setAnswer = (outcome: typeof outcomes[number] | "ours") => {
        if (outcome === "unavailable") {
          x.open.mockRejectedValue(new KernelClientError("kernel_unavailable", "Fixture outage"));
          return;
        }
        if (outcome === "unchanged") return;
        const offline = outcome === "offline-downgrade";
        const authority = !offline && toKernel ? "kernel" : "native";
        Object.assign(x.authority.record, { authority, mode_revision: x.authority.record.mode_revision + (offline && toKernel ? 2 : 1),
          placement: { project_ref: "prj_1", workspace_ref: "wks" } });
        if (offline) Object.assign(x.authority, { last_handback: { handback_id: `hbk_${suffix}`, handback_digest: digest } });
        if (!offline || toKernel) Object.assign(x.authority, { last_transition: {
          phase: "committed", operation_id: outcome === "wrong-operation" ? "verifier:other" : operationId,
          transition_id: outcome === "wrong-transition" ? `trn_${"1".repeat(26)}` : transitionId,
        } });
      };
      return { ...x, fence, setAnswer, command };
    }

    const snapshot = async (control: string) => {
      const entries = await readdir(control, { withFileTypes: true, recursive: true });
      return Promise.all(entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()
        .map(async path => [path, createHash("sha256").update(await readFile(path)).digest("hex")] as const));
    };

    // The first call creates a pass synchronously. Join that pass before examining durable effects.
    const firstPass = (route: PrimaryRuntime, paseo: Parameters<PrimaryRuntime["called"]>[0]) => {
      route["startMissing"](paseo);
      return route["serveSwitched"](paseo);
    };

    function resumeCalls(route: PrimaryRuntime) {
      const entry = route as unknown as { runSwitch(): Promise<unknown>; runHandback(): Promise<unknown> };
      const refused = new EffectsBlocked("verifier_unexpected_resume");
      return [
        vi.spyOn(entry, "runSwitch").mockRejectedValue(refused),
        vi.spyOn(entry, "runHandback").mockRejectedValue(refused),
      ];
    }

    describe.each(["cutover", "handback"] as const)("%s", direction => {
      it.each(["requested", "blocking"] as const)("resumes a never-begun %s run once across simultaneous first calls", async phase => {
        const x = await saved(direction, phase), route = x.route();
        const timers = retryTimer(), advance = clock();
        const [switchRun, handbackRun] = resumeCalls(route);
        for (let index = 0; index < 20; index++) route["startMissing"](x.paseo);
        await route["serveSwitched"](x.paseo);

        expect(switchRun).toHaveBeenCalledTimes(direction === "cutover" ? 1 : 0);
        expect(handbackRun).toHaveBeenCalledTimes(direction === "handback" ? 1 : 0);
        const chosen = direction === "cutover" ? switchRun : handbackRun;
        expect(chosen.mock.calls[0]!.at(-1)).toMatchObject({ resume: true });

        advance(30_000);
        for (let index = 0; index < 20; index++) route["startMissing"](x.paseo);
        expect(timers).toEqual([]);
        expect(chosen).toHaveBeenCalledOnce();
      });

      it.each(["blocking", "settling"] as const)("leaves a run waiting for the user once begin may have been sent (%s)", async phase => {
        const x = await saved(direction, phase, true), route = x.route();
        const timers = retryTimer(), advance = clock();
        const resumes = resumeCalls(route);
        const before = await snapshot(x.paths.control);
        x.request.mockClear();
        await firstPass(route, x.paseo);
        advance(30_000);
        route["startMissing"](x.paseo);

        for (const resume of resumes) expect(resume).not.toHaveBeenCalled();
        expect(vi.mocked(approveHandback)).not.toHaveBeenCalled();
        expect(vi.mocked(handBack)).not.toHaveBeenCalled();
        expect(x.command).not.toHaveBeenCalled();
        expect(x.request.mock.calls.filter(([method]) => method.startsWith("swarm.mode."))).toEqual([]);
        expect(await snapshot(x.paths.control)).toEqual(before);
        expect(timers).toEqual([]);
      });

      it("finishes an exact commit once when a user clicks during the timer's finish", async () => {
        const x = await saved(direction, "awaiting_receipt"), route = x.route();
        const timers: (() => void)[] = [], set = globalThis.setTimeout;
        vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number, ...args: unknown[]) => {
          if (delay !== 30_000) return set(callback, delay, ...args as []);
          timers.push(callback);
          return { unref() {} };
        }) as never);
        const now = Date.now;
        let advance = 0;
        vi.spyOn(Date, "now").mockImplementation(() => now() + advance);
        x.open.mockRejectedValueOnce(new KernelClientError("kernel_unavailable", "Fixture outage"));
        const finish = vi.fn();
        let letFinish!: () => void;
        const finishing = new Promise<void>(resolve => { letFinish = resolve; });
        const result = async () => { finish(); await finishing; };
        const cutover = vi.mocked(switchToKernel), handback = vi.mocked(handBack);
        cutover.mockImplementation(async () => { await result(); return { state: "switched", messages: [] }; });
        handback.mockImplementation(async () => { await result(); return { state: "returned" }; });
        try {
          route["startMissing"](x.paseo);
          await until(() => expect(timers).toHaveLength(1), { timeout: 2_000, interval: 10 });
          x.setAnswer("ours");
          advance += 30_000;
          timers[0]!();
          await until(() => expect(finish).toHaveBeenCalledOnce(), { timeout: 2_000, interval: 10 });
          await route["runAction"]({ workspaceId: "wks", action: "continue" }, x.paseo);
          expect(finish).toHaveBeenCalledOnce();
          expect(vi.mocked(approveHandback)).not.toHaveBeenCalled();
        } finally {
          letFinish();
        }
      });

      it.each(outcomes)("does not run or write with no exact commitment (%s)", async outcome => {
        const x = await saved(direction, "awaiting_receipt"), route = x.route();
        const resumes = resumeCalls(route);
        x.setAnswer(outcome);
        const before = await snapshot(x.paths.control);
        x.request.mockClear();
        await firstPass(route, x.paseo);

        for (const resume of resumes) expect(resume).not.toHaveBeenCalled();
        expect(vi.mocked(approveHandback)).not.toHaveBeenCalled();
        expect(vi.mocked(handBack)).not.toHaveBeenCalled();
        expect(vi.mocked(finishOffline)).not.toHaveBeenCalled();
        expect(x.command).not.toHaveBeenCalled();
        const methods = x.request.mock.calls.map(([method]) => method);
        expect(methods.filter(method => !["swarm.mode.get", "operation.lookup"].includes(method))).toEqual([]);
        if (outcome !== "unavailable") expect(methods).toContain("swarm.mode.get");
        expect(await snapshot(x.paths.control)).toEqual(before);
      });
    });
  });

  describe("a switch that runs in this process", () => {
    const all = { scope: "stop_all" } as const;
    const place = { projectId: "prj_1", workspaceId: "wks", teamId: "team", definition: ".agents/swarms/research.yaml" };
    const run = vi.mocked(switchToKernel);
    const waits = ({ cancel, stop }: SwitchRunInput) => new Promise<never>((_resolve, reject) => {
      for (const signal of [cancel, stop]) signal.addEventListener("abort", () => reject(new EffectsBlocked(signal === stop ? "stopped" : "cancelled")));
    });

    it("does not start or continue before activation", async () => {
      const x = await transitionFixture("shadow");
      await expect(x.route().startSwitch("wks", x.paseo, { confirmedDifferences: [] })).rejects.toMatchObject({ reason: "transition_not_wired" });
      expect(run).not.toHaveBeenCalled();
      expect(x.open).not.toHaveBeenCalled();
      expect(await x.row()).not.toHaveProperty("primaryFence");
    });

    it("runs once at a time, shows its step, and gives up when the user cancels", async () => {
      const x = await transitionFixture("shadow");
      const route = x.route();
      run.mockImplementation(async input => {
        expect(input).toMatchObject({ resume: false, confirmedDifferences: ["round_robin_order"], workerRef: "worker:1",
          approvals: { directory: x.paths.approvals, kernelHome: x.values.kernelHome, binary: x.values.binaryPath } });
        expect(input.stillFenced()).toBe(true);
        input.progress({ step: "approving", command: "approve", expiresAt: 5 });
        await waits(input).catch(() => {});
        return { state: "cancelled", reason: "cancelled" };
      });
      expect(route.cancelSwitch(x.key)).toBe(false);
      const first = route["runSwitch"]({ workspaceId: "wks" }, x.paseo, { confirmedDifferences: ["round_robin_order"] });
      await until(() => expect(route.switchStep(x.key)).toEqual({ step: "approving", command: "approve", expiresAt: 5, since: expect.any(Number) }));
      await expect(route["runSwitch"]({ workspaceId: "wks" }, x.paseo, {})).rejects.toMatchObject({ reason: "transition_in_progress" });
      expect(route.cancelSwitch(x.key)).toBe(true);
      await expect(first).resolves.toEqual({ state: "cancelled", reason: "cancelled" });
      expect(route.switchStep(x.key)).toBeUndefined();
      expect(run).toHaveBeenCalledOnce();
    });

    it("ends with the plugin, and the next process continues without a new choice of the user", async () => {
      const x = await transitionFixture("shadow");
      const route = x.route();
      run.mockImplementationOnce(waits);
      const first = route["runSwitch"]({ workspaceId: "wks" }, x.paseo, {});
      const ended = expect(first).rejects.toThrow();
      await until(() => expect(run).toHaveBeenCalledOnce());
      await route.stop();
      await ended;
      await expect(route["runSwitch"]({ workspaceId: "wks" }, x.paseo, {})).rejects.toMatchObject({ reason: "kernel_unavailable" });
      expect(run).toHaveBeenCalledOnce();

      run.mockResolvedValueOnce({ state: "switched", messages: [] });
      await x.route()["serveSwitched"](x.paseo);
      await until(() => expect(x.lines).toContain(`Swarm ${swarmId}: an interrupted switch to the kernel was finished`));
      expect(run.mock.calls[1]![0]).toMatchObject({ resume: true, confirmedDifferences: [] });
    });

    /** A switch that another process planned, and for which it may have sent begin. */
    async function planned(x: Awaited<ReturnType<typeof transitionFixture>>, begun: boolean) {
      const digest = `sha256:${hash("plan")}`;
      await x.route()["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, async (planner, connection, _drain, { fence }) => {
        const { revisions, revision } = await fence.read();
        // The fence refuses a barrier that outlives the approval, also by one millisecond.
        const now = Date.now();
        await planner.plan(connection, revision, { operationId: "switch:fixture", target: "kernel_primary",
          expected: { ...revisions, control: fence.controlRevision() }, approvalExpiresAt: now + 60_000,
          paramsDigest: digest, policyDigest: digest, lineageDigest: digest, differencesDigest: digest, lastNativeSeq: 0 },
          { closedAt: now, deadline: now + 60_000 });
        if (begun) await fence.recordBegin("switch:fixture", "an-earlier-kernel-process");
      });
    }

    it("goes on by itself after a restart only if begin was certainly never sent", async () => {
      const x = await transitionFixture("shadow");
      await planned(x, false);
      run.mockResolvedValue({ state: "cancelled", reason: "expired" });
      await x.route()["serveSwitched"](x.paseo);
      await until(() => expect(x.lines).toContain(`Swarm ${swarmId}: an interrupted switch to the kernel was cancelled (expired)`));
    });

    it.each(["continue", "cancel"] as const)("waits for the user after a restart once begin may have been sent (%s)", async action => {
      const x = await transitionFixture("shadow");
      await planned(x, true);
      const route = x.route();
      await route["serveSwitched"](x.paseo);
      const waiting = `Swarm ${swarmId}: a restart interrupted the switch to the kernel. It waits for the user.`;
      await until(() => expect(x.lines).toContain(waiting));
      expect(run).not.toHaveBeenCalled();
      await expect(route.continueSwitch(x.key, x.paseo, action)).rejects.toMatchObject({ reason: "transition_not_wired" });

      // The user's answer starts it once. From then on it goes on by itself in this process, for example after a lost connection.
      run.mockRejectedValueOnce(new KernelClientError("kernel_unavailable", "lost"));
      run.mockResolvedValueOnce({ state: "switched", messages: [] });
      await expect(route["resumeRun"](x.key, x.paseo, action)).rejects.toMatchObject({ reason: "kernel_unavailable" });
      expect(run.mock.calls[0]![0]).toMatchObject({ resume: true });
      expect(run.mock.calls[0]![0].cancel.aborted).toBe(action === "cancel");
      await until(() => expect(x.lines).toContain(`Swarm ${swarmId}: an interrupted switch to the kernel was finished`));
      expect(x.lines.filter(line => line === waiting)).toHaveLength(1);
    });

    /** The kernel's answer after a restart, for a switch whose commit this host had sent. */
    async function committing() {
      const x = await transitionFixture("shadow");
      await planned(x, true);
      const digest = `sha256:${hash("plan")}`, transitionId = `trn_${"0".repeat(26)}`;
      await x.route()["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, async (_planner, _connection, _drain, { fence }) => {
        const { revision } = await fence.read();
        await fence.advance(revision, { phase: "settling", settlement: { manifestDigest: digest, quiescenceProof: digest, dispositions: [] } });
        await fence.advance(revision + 1, { phase: "awaiting_receipt", commitRequest: { transitionId, paramsDigest: digest } });
      });
      const commit = (patch: object = {}) => {
        Object.assign(x.authority.record, { authority: "kernel", mode_revision: 1, placement: { project_ref: "prj_1", workspace_ref: "wks" } });
        Object.assign(x.authority, { last_transition: { transition_id: transitionId, operation_id: "switch:fixture", phase: "committed", ...patch } });
      };
      return { ...x, commit, waiting: `Swarm ${swarmId}: a restart interrupted the switch to the kernel. It waits for the user.` };
    }

    it("finishes by itself after a restart if the kernel says that exactly this switch has committed", async () => {
      const x = await committing();
      x.commit();
      run.mockResolvedValue({ state: "switched", messages: [] });
      await x.route()["serveSwitched"](x.paseo);
      await until(() => expect(x.lines).toContain(`Swarm ${swarmId}: an interrupted switch to the kernel was finished`));
      expect(run.mock.calls[0]![0]).toMatchObject({ resume: true });
      expect(run.mock.calls[0]![0].cancel.aborted).toBe(false);
      expect(x.lines).not.toContain(x.waiting);
    });

    it.each<[string, (x: Awaited<ReturnType<typeof committing>>) => void]>([
      ["nothing has committed", () => {}],
      ["another operation has committed", x => x.commit({ operation_id: "switch:other" })],
      ["another transition has committed", x => x.commit({ transition_id: `trn_${"1".repeat(26)}` })],
      ["the outcome cannot be read", x => { x.open.mockRejectedValue(new KernelClientError("kernel_unavailable", "fixture outage")); }],
    ])("waits for the user after a restart if %s", async (_label, change) => {
      const x = await committing();
      change(x);
      const before = x.request.mock.calls.length;
      await x.route()["serveSwitched"](x.paseo);
      await until(() => expect(x.lines).toContain(x.waiting));
      expect(run).not.toHaveBeenCalled();
      // It only read the mode.
      expect(x.request.mock.calls.slice(before).filter(([method]) => method !== "swarm.mode.get")).toEqual([]);
    });

    it("finishes a committed switch with the first call after a restart, also if the app only reads the panel", async () => {
      const x = await committing();
      x.commit();
      run.mockResolvedValue({ state: "switched", messages: [] });
      x.route()["startMissing"](x.paseo);
      await until(() => expect(x.lines).toContain(`Swarm ${swarmId}: an interrupted switch to the kernel was finished`));
    });

    it("offers to finish a committed switch while the kernel is away, and finishes it once when it answers", async () => {
      const x = await committing(), timers = retryTimer();
      x.commit();
      const away = new KernelClientError("kernel_unavailable", "fixture outage");
      const answer = x.open.getMockImplementation()!;
      x.open.mockRejectedValue(away);
      const route = x.route(), advance = clock();
      route["startMissing"](x.paseo);
      await until(() => expect(x.lines).toContain(x.waiting));
      await until(() => expect(timers).toHaveLength(1));
      const files = await kept(x.paths.control);
      advance(30_000);
      timers[0]!.run();
      await until(() => expect(timers).toHaveLength(2));
      expect(run).not.toHaveBeenCalled();
      expect(await kept(x.paths.control)).toEqual(files);
      const state = await route["readState"]("wks", x.paseo);
      expect(state).toMatchObject({ charge: "closed", run: { to: "kernel", running: false, committed: true } });
      expect(state).not.toHaveProperty("failed");
      expect(panelView(state)).toMatchObject({ state: "committed", primary: "finishSwitch" });

      x.open.mockImplementation(answer);
      let finish = () => {};
      run.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ state: "switched", messages: [] }); }));
      advance(30_000);
      timers[1]!.run();
      await until(() => expect(run).toHaveBeenCalledOnce());
      expect(run.mock.calls[0]![0]).toMatchObject({ resume: true });
      // Neither a click nor a call starts a second one.
      expect(await route["runAction"]({ workspaceId: "wks", action: "continue" }, x.paseo)).toEqual({ state: "refused", reason: "transition_in_progress" });
      advance(6_000);
      route["startMissing"](x.paseo);
      await settled();
      expect(run).toHaveBeenCalledOnce();
      finish();
      await until(() => expect(x.lines).toContain(`Swarm ${swarmId}: an interrupted switch to the kernel was finished`));
    });

    it.each<[string, (x: Awaited<ReturnType<typeof committing>>) => void]>([
      ["nothing has committed", () => {}],
      ["another operation has committed", x => x.commit({ operation_id: "switch:other" })],
      ["another transition has committed", x => x.commit({ transition_id: `trn_${"1".repeat(26)}` })],
      ["a transition is open", x => { x.commit(); Object.assign(x.authority.record, { transition: {} }); }],
      ["a downgrade came after it", x => {
        x.commit();
        Object.assign(x.authority.record, { authority: "native", mode_revision: 2 });
        Object.assign(x.authority, { last_handback: { handback_id: `hbk_${suffix}`, handback_digest: `sha256:${hash("h")}` } });
      }],
    ])("changes nothing by calls and its timer if %s", async (_label, change) => {
      const x = await committing(), timers = retryTimer();
      change(x);
      const route = x.route(), advance = clock();
      route["startMissing"](x.paseo);
      await until(() => expect(x.lines).toContain(x.waiting));
      const lines = x.lines.length, shown = await route["readState"]("wks", x.paseo), before = x.request.mock.calls.length, files = await kept(x.paths.control);
      for (let index = 0; index < 3; index++) {
        advance(30_000);
        if (index % 2) route["startMissing"](x.paseo); else timers.at(-1)!.run();
        await settled();
      }
      const asked = x.request.mock.calls.slice(before).map(([method]) => method);
      expect(asked.length).toBeGreaterThanOrEqual(3);
      expect(new Set(asked)).toEqual(new Set(["swarm.mode.get"]));
      expect(run).not.toHaveBeenCalled();
      expect(await kept(x.paths.control)).toEqual(files);
      expect(x.lines).toHaveLength(lines);
      expect(await route["readState"]("wks", x.paseo)).toEqual(shown);
    });

    it.each([true, false])("never goes on by a call or its timer with a switch that this host did not ask to commit (begin sent: %s)", async begun => {
      const x = await transitionFixture("shadow"), timers = retryTimer();
      const route = x.route();
      // The first call may go on with one that certainly never began, so it comes before that.
      route["startMissing"](x.paseo);
      await settled();
      await planned(x, begun);
      // The kernel's record alone must not be enough.
      Object.assign(x.authority.record, { authority: "kernel", mode_revision: 1, placement: { project_ref: "prj_1", workspace_ref: "wks" } });
      Object.assign(x.authority, { last_transition: { transition_id: `trn_${"0".repeat(26)}`, operation_id: "switch:fixture", phase: "committed" } });
      expect(await route["readState"]("wks", x.paseo)).toMatchObject({ charge: "closed", run: { committed: false } });
      const advance = clock(), files = await kept(x.paths.control);
      x.open.mockClear();
      // The one that planned it was another process.
      timers.length = 0;
      for (let index = 0; index < 3; index++) {
        advance(30_000);
        route["startMissing"](x.paseo);
        await settled();
      }
      expect(run).not.toHaveBeenCalled();
      expect(x.open).not.toHaveBeenCalled();
      expect(await kept(x.paths.control)).toEqual(files);
      expect(timers).toEqual([]);
    });

    it("does nothing for a click that arrives after the switch has finished by itself", async () => {
      const x = await transitionFixture("primary");
      vi.mocked(settleAuthority).mockImplementation(({ fence }) => fence.read());
      const route = x.route();
      const before = await route["readState"]("wks", x.paseo);
      expect(await route["runAction"]({ workspaceId: "wks", action: "continue" }, x.paseo)).toEqual({ state: "started" });
      await until(async () => {
        expect(settleAuthority).toHaveBeenCalledOnce();
        const state = await route["readState"]("wks", x.paseo);
        expect(state).not.toHaveProperty("run");
        expect(state).not.toHaveProperty("failed");
        expect(state.last).toEqual(before.last);
      });
      expect(run).not.toHaveBeenCalled();
    });

    it("says once why an interrupted switch is still open", async () => {
      const x = await transitionFixture("shadow");
      await x.route()["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, async () => {});
      const route = x.route();
      run.mockRejectedValue(new EffectsBlocked("plan_expired"));
      for (const count of [1, 2]) {
        await until(async () => {
          await route["serveSwitched"](x.paseo);
          expect(run.mock.calls.length).toBeGreaterThanOrEqual(count);
        }, { timeout: 12_000, interval: 250 });
      }
      await route.stop();
      expect(x.lines.filter(line => line.includes("still open"))).toEqual([`Swarm ${swarmId}: the switch to the kernel is still open (plan_expired)`]);
    });

    it("gives up when Stop All returned the Swarm to Paseo", async () => {
      const x = await transitionFixture("shadow");
      const route = x.route();
      run.mockImplementation(async input => {
        await waits(input).catch(() => {});
        return { state: "cancelled", reason: "stopped" };
      });
      const first = route["runSwitch"]({ workspaceId: "wks" }, x.paseo, {});
      await until(() => expect(run).toHaveBeenCalledOnce());
      await expect(route["stopOpenSwitch"](x.paseo, place, all)).resolves.toEqual({ state: "switch_cancelled", terminated: ["helper"], failed: [] });
      await expect(first).resolves.toEqual({ state: "cancelled", reason: "stopped" });
      expect(x.nativeStop).toHaveBeenCalledOnce();
      expect(await x.row()).not.toHaveProperty("primaryFence");
    });
  });

  it("provisions the worker generations for the first switch on this host, and never again", async () => {
    const x = await transitionFixture("shadow");
    const names = ["worker-generations", "worker-generation-witness"];
    const remove = () => Promise.all(names.map(name => rm(join(x.paths.control, name), { recursive: true })));
    await remove();
    const cutover = () => x.route()["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, async (_planner, _connection, _drain, { worker }) => worker.number);
    await expect(cutover()).resolves.toBe(1);
    await expect(cutover()).resolves.toBe(2);
    await remove();
    await expect(cutover()).rejects.toMatchObject({ reason: "generation_mismatch" });
    expect(await readdir(x.paths.control)).not.toEqual(expect.arrayContaining(names.slice(0, 1)));
  });

  describe("a hand-back that runs in this process", () => {
    const approve = vi.mocked(approveHandback), run = vi.mocked(handBack), settle = vi.mocked(settleAuthority);
    const approved = { format: 1, approveBefore: 1, begin: { operation_id: "handback:fixture" } } as never;
    const waiting = `Swarm ${swarmId}: a restart interrupted the hand-back to Paseo. It waits for the user.`;

    it("does not start before activation", async () => {
      const x = await transitionFixture("primary");
      await expect(x.route().startHandback(x.key, x.paseo)).rejects.toMatchObject({ reason: "transition_not_wired" });
      expect(approve).not.toHaveBeenCalled();
      expect(x.open).not.toHaveBeenCalled();
    });

    it("has the hand-back approved first, and then gives the Swarm back with that approval", async () => {
      const x = await transitionFixture("primary");
      const route = x.route();
      approve.mockImplementation(async input => {
        expect(input).toMatchObject({ nativeMode: "off", workerRef: "worker:1" });
        input.progress({ step: "approving", command: "approve", expiresAt: 5 });
        expect(route.switchStep(x.key)).toMatchObject({ step: "approving", command: "approve" });
        // Nobody else may start now, but the loop for deliveries may still run.
        await expect(route["runSwitch"]({ workspaceId: "wks" }, x.paseo, {})).rejects.toMatchObject({ reason: "transition_in_progress" });
        return approved;
      });
      run.mockResolvedValue({ state: "returned" });
      await expect(route["runHandback"](x.key, x.paseo, { nativeMode: "off" })).resolves.toEqual({ state: "returned" });
      expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ run: approved }));
      expect(route.switchStep(x.key)).toBeUndefined();
    });

    it("ends no delivery if the user cancels before the approval", async () => {
      const x = await transitionFixture("primary");
      const route = x.route();
      approve.mockImplementation(async ({ cancel }) => {
        route.cancelSwitch(x.key);
        expect(cancel.aborted).toBe(true);
        return { cancelled: "cancelled" };
      });
      await expect(route["runHandback"](x.key, x.paseo, {})).resolves.toEqual({ state: "cancelled", reason: "cancelled" });
      expect(run).not.toHaveBeenCalled();
    });

    /** A hand-back that another process planned, and for which it may have sent begin. */
    async function planned(begun: boolean) {
      const x = await transitionFixture("primary");
      const digest = `sha256:${hash("plan")}`;
      // This kernel gives the same answer to every request.
      Object.assign(x.authority, { digest });
      await x.route()["runTransition"]("handback", { key: x.key }, x.paseo, async (planner, connection, _drain, { fence }) => {
        const { revisions, revision } = await fence.read();
        // The fence refuses a barrier that outlives the approval, also by one millisecond.
        const now = Date.now();
        await planner.plan(connection, revision, { operationId: "handback:fixture", target: "shadow", expected: { ...revisions, control: fence.controlRevision() },
          approvalExpiresAt: now + 60_000, paramsDigest: digest, policyDigest: digest, lineageDigest: digest, differencesDigest: digest },
          { closedAt: now, deadline: now + 60_000 });
        if (begun) await fence.recordBegin("handback:fixture", "an-earlier-kernel-process");
      });
      return x;
    }

    it("ends by itself after a restart if begin was certainly never sent", async () => {
      const x = await planned(false);
      run.mockResolvedValue({ state: "cancelled", reason: "expired" });
      await x.route()["serveSwitched"](x.paseo);
      await until(() => expect(x.lines).toContain(`Swarm ${swarmId}: an interrupted hand-back to Paseo was cancelled (expired)`));
      expect(approve).not.toHaveBeenCalled();
      expect(run.mock.calls[0]![0].run).toBeUndefined();
    });

    it.each(["continue", "cancel"] as const)("waits for the user after a restart once begin may have been sent (%s)", async action => {
      const x = await planned(true);
      const route = x.route();
      await route["serveSwitched"](x.paseo);
      await until(() => expect(x.lines).toContain(waiting));
      expect(run).not.toHaveBeenCalled();

      settle.mockImplementation(({ fence }) => fence.read());
      run.mockResolvedValue({ state: "cancelled", reason: "cancelled" });
      await expect(route["resumeRun"](x.key, x.paseo, action)).resolves.toEqual({ state: "cancelled", reason: "cancelled" });
      expect(settle).toHaveBeenCalledOnce();
      expect(approve).not.toHaveBeenCalled();
      expect(run.mock.calls[0]![0].cancel.aborted).toBe(action === "cancel");
    });

    it.each([["finishes by itself", true], ["waits for the user", false]] as const)(
      "%s after a restart if the kernel says that this hand-back has committed (%s)", async (_label, ours) => {
      const x = await planned(true);
      const digest = `sha256:${hash("plan")}`, transitionId = `trn_${"0".repeat(26)}`;
      await x.route()["runTransition"]("handback", { key: x.key }, x.paseo, async (_planner, _connection, _drain, { fence }) => {
        const { revision } = await fence.read();
        await fence.advance(revision, { phase: "settling", settlement: { manifestDigest: digest, quiescenceProof: digest, dispositions: [] } });
        await fence.advance(revision + 1, { phase: "awaiting_receipt", commitRequest: { transitionId, paramsDigest: digest } });
      });
      Object.assign(x.authority.record, { authority: "native", mode_revision: 2 });
      Object.assign(x.authority, { last_transition: { transition_id: transitionId, operation_id: ours ? "handback:fixture" : "handback:other", phase: "committed" } });
      run.mockResolvedValue({ state: "returned" });
      await x.route()["serveSwitched"](x.paseo);
      await until(() => expect(x.lines).toContain(ours ? `Swarm ${swarmId}: an interrupted hand-back to Paseo was finished` : waiting));
      if (!ours) expect(run).not.toHaveBeenCalled();
    });

    it.each(["committed", "settled on this host"])("is finished by the timer if it has %s and the kernel was away at the first call", async state => {
      const x = await planned(true), timers = retryTimer();
      const digest = `sha256:${hash("plan")}`, transitionId = `trn_${"0".repeat(26)}`;
      await x.route()["runTransition"]("handback", { key: x.key }, x.paseo, async (_planner, _connection, _drain, { fence }) => {
        const { revision } = await fence.read();
        await fence.advance(revision, { phase: "settling", settlement: { manifestDigest: digest, quiescenceProof: digest, dispositions: [] } });
        await fence.advance(revision + 1, { phase: "awaiting_receipt", commitRequest: { transitionId, paramsDigest: digest } });
      });
      Object.assign(x.authority.record, { authority: "native", mode_revision: 2 });
      Object.assign(x.authority, { last_transition: { transition_id: transitionId, operation_id: "handback:fixture", phase: "committed" } });
      run.mockResolvedValue({ state: "returned" });
      const answer = x.open.getMockImplementation()!;
      x.open.mockRejectedValue(new KernelClientError("kernel_unavailable", "fixture outage"));
      const route = x.route(), advance = clock();
      if (state === "committed") {
        route["startMissing"](x.paseo);
        await until(() => expect(x.lines).toContain(waiting));
      } else {
        const { scope, revision, revisions } = await x.fence!.read();
        vi.spyOn(FenceStore.prototype, "inspect").mockResolvedValue({ scope, revision, phase: "stable", mode: "shadow",
          revisions: { ...revisions, mode: 2 }, release: { operationId: "release" } } as never);
        // A wake would go on with it at once, and so does the first call.
        route["startMissing"](x.paseo);
      }
      await until(() => expect(timers.length).toBeGreaterThan(0));
      await settled();
      expect(run).not.toHaveBeenCalled();
      x.open.mockImplementation(answer);
      advance(30_000);
      timers.at(-1)!.run();
      await until(() => expect(x.lines).toContain(`Swarm ${swarmId}: an interrupted hand-back to Paseo was finished`));
      expect(approve).not.toHaveBeenCalled();
    });

    it("does nothing for a click that arrives after the hand-back has finished by itself", async () => {
      const x = await transitionFixture("shadow");
      await expect(x.route()["resumeRun"](x.key, x.paseo, "continue")).resolves.toBeUndefined();
      expect(x.open).not.toHaveBeenCalled();
    });

    it("gives the commands for the terminal without asking the kernel", async () => {
      const x = await planned(true);
      // No kernel can be found here, so a question to it would fail.
      await expect(readFile(join(x.values.kernelHome!, "discovery.json"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(x.route().offlineHandback(x.key, x.paseo)).rejects.toMatchObject({ reason: "transition_not_wired" });
      const commands = await x.route()["offlineCommands"](x.key, x.paseo, { nativeMode: "shadow" });
      expect(commands).toMatchObject({ nativeMode: "shadow", attempt: 1, prepare: expect.stringContaining(`--swarm '${swarmId}'`) });
      expect(commands.status).toBe(`'${x.values.binaryPath}' --home '${x.values.kernelHome}' status`);
      await expect(x.route()["offlineCommands"]("missing", x.paseo, {})).rejects.toMatchObject({ reason: "fence_missing" });
    });

    describe("while no kernel answers", () => {
      const finish = vi.mocked(finishOffline);
      const down = new KernelClientError("kernel_unavailable", "The fixture kernel is stopped.");
      /** What the ledger of the stopped kernel shows. */
      async function stopped(answer?: RunCommand) {
        const command = vi.fn<RunCommand>(async (...args) => answer ? answer(...args) : { status: 0, stderr: "",
          stdout: Buffer.from(JSON.stringify({ format: 1, mode: { record: { authority: "native", native_mode: "shadow", mode_revision: 2, driver_epoch: 2,
            worker_generation: 1, placement_revision: 1 }, policy_revision: 1, lineage_revision: 1 }, policy: null })) });
        const x = await transitionFixture("primary", command);
        await x.route()["runTransition"]("handback", { key: x.key }, x.paseo, async (_planner, connection, _drain, { fence }) => {
          const { revisions, revision } = await fence.read();
          const digest = `sha256:${hash("plan")}`;
          await fence.advance(revision, { phase: "requested", operatorId: connection.session.principal.id, plan: { operationId: "handback:fixture", target: "shadow",
            expected: { ...revisions, control: fence.controlRevision() }, approvalExpiresAt: Date.now() + 60_000,
            paramsDigest: digest, policyDigest: digest, lineageDigest: digest, differencesDigest: digest } });
        });
        x.open.mockRejectedValue(down);
        return { ...x, command };
      }

      it("finishes from the ledger, and shows which command runs", async () => {
        const x = await stopped(async () => {
          expect(route.switchStep(x.key)).toMatchObject({ step: "reading", command: "swarm show", since: expect.any(Number) });
          return { status: 0, stderr: "", stdout: Buffer.from(JSON.stringify({ format: 1, mode: { record: { authority: "native", native_mode: "shadow",
            mode_revision: 2, driver_epoch: 2, worker_generation: 1, placement_revision: 1 }, policy_revision: 1, lineage_revision: 1 }, policy: null })) };
        });
        const route = x.route();
        finish.mockImplementation(async ({ progress, kernel, fence }) => {
          expect(kernel).toMatchObject({ kernelHome: x.values.kernelHome, operatorId: `op_${suffix}`, nodeId });
          expect(kernel).not.toHaveProperty("connection");
          expect((await fence.read()).phase).toBe("requested");
          progress({ step: "finishing" });
          expect(route.switchStep(x.key)).toMatchObject({ step: "finishing" });
          return { state: "returned" };
        });
        await expect(route["resumeRun"](x.key, x.paseo, "continue")).resolves.toEqual({ state: "returned" });
        expect(finish).toHaveBeenCalledOnce();
        expect(settle).not.toHaveBeenCalled();
        expect(route.switchStep(x.key)).toBeUndefined();
      });

      it("reads no ledger for a cancel, after a restart by itself, or after a kernel has answered", async () => {
        const x = await stopped();
        await expect(x.route()["resumeRun"](x.key, x.paseo, "cancel")).rejects.toMatchObject({ reason: "kernel_unavailable" });
        await x.route()["serveSwitched"](x.paseo);
        x.open.mockRejectedValue(new EffectsBlocked("credential_rejected"));
        await expect(x.route()["resumeRun"](x.key, x.paseo, "continue")).rejects.toMatchObject({ reason: "credential_rejected" });
        expect(x.command).not.toHaveBeenCalled();
        expect(finish).not.toHaveBeenCalled();
      });

      it("ends the command when the plugin stops", async () => {
        let ended = false;
        const x = await stopped((_args, { signal }) => new Promise(resolve => {
          signal.addEventListener("abort", () => { ended = true; resolve({ status: null, stdout: Buffer.alloc(0), stderr: "", ended: "stopped" }); });
        }));
        const route = x.route();
        const run = expect(route["resumeRun"](x.key, x.paseo, "continue")).rejects.toMatchObject({ reason: "stopped" });
        await until(() => expect(x.command).toHaveBeenCalledOnce());
        await route.stop();
        expect(ended).toBe(true);
        await run;
      });

      describe("an earlier action that no kernel can settle", () => {
        const printed = (mode: object, handback = true) => ({ status: 0, stderr: "", stdout: Buffer.from(JSON.stringify({ format: 1, policy: null,
          mode: { record: { authority: "native", native_mode: "shadow", mode_revision: 2, driver_epoch: 2, worker_generation: 0, placement_revision: 1, ...mode },
            policy_revision: 1, lineage_revision: 1, ...(handback && { last_handback: { handback_id: `hbk_${suffix}`, handback_digest: `sha256:${hash("h")}` } }) } })) });
        const refused = (line: string) => ({ status: 1, stderr: line, stdout: Buffer.alloc(0) });
        /** The kernel died during a send, and the plugin was started again. */
        async function blocked(answer: ReturnType<typeof printed>, outcome?: "accepted" | "unknown", process?: object) {
          const x = await stopped(async () => answer);
          const directory = x.fence!.directory, journalId = randomUUID();
          const marker = { kind: "delivery", claimId: `dlv_${suffix}`, leaseEpoch: 1, operationId: "op-1", requestKey: `dlv_${suffix}`, nativeHandle: "agent-a",
            expectedBinding: "sess:1", expiresAt: 9, fenceRevision: 1, controlRevision: 1, placementRevision: 1, status: "may_have_run", journalId, swarmId,
            workerGeneration: 1, driverEpoch: 1, modeRevision: 1, startedAt: 1_000, process: process ?? { ...await processIdentity(), boot: randomUUID() } };
          await writeFile(join(directory, "pending-effect.json"), JSON.stringify(marker), { mode: 0o600 });
          const effect = join(directory, `effect-${hash("op-1")}.json`);
          if (outcome) await writeFile(effect, JSON.stringify({ marker, result: { outcome } }), { mode: 0o600 });
          const route = x.route();
          const items = async () => (await route["listDecisions"]("wks", x.paseo)).items;
          const decide = (item: { id: string; state: string }) =>
            route["runDecision"]({ workspaceId: "wks", id: item.id, state: item.state, choice: "record_unknown", continuation: hash("window") }, x.paseo);
          const files = async () => (await readdir(directory)).filter(name => /^(pending|resolution)/.test(name));
          return { ...x, directory, journalId, route, items, decide, files, effect };
        }

        it.each(["accepted", "unknown", undefined] as const)("is recorded as unknown by one click after the downgrade, and a saved outcome stays (%s)", async outcome => {
          const x = await blocked(printed({}), outcome);
          const [item] = await x.items();
          expect(item).toMatchObject({ kind: "earlier", id: `earlier:${x.journalId}`, offline: true, outcome: outcome ?? "unknown", choices: ["record_unknown"] });
          expect(item).not.toHaveProperty("waits");
          // Looking at the list must not hold the ledger.
          expect(x.command).not.toHaveBeenCalled();
          expect(await x.decide(item!)).toEqual({ state: "decided" });
          expect(x.command.mock.calls.map(([args]) => args)).toEqual([["swarm", "show", "--swarm", swarmId]]);
          expect(await x.files()).toEqual([`resolution-${x.journalId}.json`]);
          const saved = JSON.parse(await readFile(join(x.directory, `resolution-${x.journalId}.json`), "utf8"));
          expect(saved.decision).toEqual({ source: "unverified", disposition: "uncertain", reason: "user_recorded_unknown_without_kernel" });
          expect(JSON.parse(await readFile(x.effect, "utf8")).result.outcome).toBe(outcome ?? "unknown");
          expect(await x.items()).toEqual([]);
          expect(await x.decide(item!)).toEqual({ state: "refused", reason: "kernel_unavailable" });
        });

        it.each<[string, Parameters<typeof blocked>[0], object]>([
          ["the kernel is still in charge", printed({ authority: "kernel", mode_revision: 1, placement: { project_ref: "prj_1", workspace_ref: "wks" } }), { reason: "downgrade_required" }],
          ["it was given back before this action", printed({ mode_revision: 1 }), { reason: "revision_mismatch" }],
          ["another switch and hand-back came in between", printed({ mode_revision: 4 }), { reason: "revision_mismatch" }],
          ["nothing records a hand-back", printed({}, false), { reason: "revision_mismatch" }],
          ["a kernel runs but does not answer", refused("swarm-kernel: kernel_running: x"), { reason: "kernel_running" }],
          ["the ledger is damaged", refused("swarm-kernel: corrupt_store: x"), { reason: "corrupt_store" }],
          ["the ledger has to be upgraded", refused("swarm-kernel: ledger_older: x"), { reason: "ledger_older", command: expect.stringContaining("principal list") }],
        ])("stays if %s", async (_label, answer, refusal) => {
          const x = await blocked(answer);
          const [item] = await x.items();
          expect(await x.decide(item!)).toEqual({ state: "refused", ...refusal });
          expect(await x.files()).toEqual(["pending-effect.json"]);
          // The click did not ask for anything else to go on.
          expect(finish).not.toHaveBeenCalled();
          expect(settle).not.toHaveBeenCalled();
        });

        it("stays while the process of the call still runs", async () => {
          const own = await processIdentity();
          const x = await blocked(printed({}), undefined, own);
          const [item] = await x.items();
          expect(item).toMatchObject({ waits: "process_running", owner: { pid: own.pid }, choices: [] });
          expect(item).not.toHaveProperty("offline");
          expect(await x.decide(item!)).toEqual({ state: "refused", reason: "process_running" });
          expect(x.command).not.toHaveBeenCalled();
          expect(await x.files()).toEqual(["pending-effect.json"]);
        });

        it("refuses another marker than the one that was shown", async () => {
          const x = await blocked(printed({}));
          const [item] = await x.items();
          const path = join(x.directory, "pending-effect.json"), saved = JSON.parse(await readFile(path, "utf8"));
          // Between the click and the answer of the ledger.
          x.command.mockImplementation(async () => {
            await writeFile(path, JSON.stringify({ ...saved, journalId: randomUUID() }));
            return printed({});
          });
          expect(await x.decide(item!)).toEqual({ state: "changed" });
          const [next] = await x.items();
          expect(next!.id).not.toBe(item!.id);
          expect(await x.decide(item!)).toEqual({ state: "refused", reason: "kernel_unavailable" });
          expect(x.command).toHaveBeenCalledOnce();
          expect(await x.files()).toEqual(["pending-effect.json"]);
        });

        it("needs a new click if the item was shown while the kernel answered, or has changed", async () => {
          const x = await blocked(printed({}));
          const [item] = await x.items();
          x.open.mockResolvedValue({ kernelHome: x.values.kernelHome!, session: x.session, request: x.request, signal: new AbortController().signal } as never);
          const [online] = await x.items();
          expect(online).not.toHaveProperty("offline");
          expect(online!.state).not.toBe(item!.state);
          expect(await x.decide(item!)).toEqual({ state: "changed" });
          x.open.mockRejectedValue(new KernelClientError("kernel_unavailable", "The fixture kernel is stopped."));
          expect(await x.decide(online!)).toEqual({ state: "refused", reason: "kernel_unavailable" });
          expect(x.command).not.toHaveBeenCalled();
          expect(await x.files()).toEqual(["pending-effect.json"]);
        });
      });

      it("does not start before activation", async () => {
        const x = await stopped();
        await expect(x.route().continueSwitch(x.key, x.paseo, "continue")).rejects.toMatchObject({ reason: "transition_not_wired" });
        expect(x.command).not.toHaveBeenCalled();
      });
    });

    it("runs neither direction when nothing is open any more", async () => {
      const x = await transitionFixture("primary");
      settle.mockImplementation(({ fence }) => fence.read());
      await expect(x.route()["resumeRun"](x.key, x.paseo, "continue")).resolves.toBeUndefined();
      expect(run).not.toHaveBeenCalled();
    });
  });

  it("leaves the row alone while an update is pending, and checks and protects it in one exclusive section", async () => {
    const x = await transitionFixture("shadow");
    const before = await x.row();
    const work = vi.fn(async () => {});
    const cutover = () => x.route()["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, work);
    x.native.read.mockImplementation(async () => {
      expect(x.held.now).toBe(true);
      return [{ memberId: "lead", pending: true, matches: true }];
    });
    await expect(cutover()).rejects.toMatchObject({ reason: "update_pending", members: ["lead"] });
    expect(x.publish).not.toHaveBeenCalled();
    expect(await x.row()).toEqual(before);

    // Drift does not matter before the flag. It is checked once nothing new can start.
    const states: [boolean, boolean][] = [];
    x.native.read.mockImplementation(async () => {
      states.push([x.held.now, (await x.row()).primaryFence === true]);
      return [{ memberId: "lead", pending: false, matches: true }];
    });
    await cutover();
    expect(states).toEqual([[true, false], [true, true]]);
    expect(work).toHaveBeenCalledOnce();
  });

  it.each([
    ["an update that became pending", { pending: true, matches: true }, "update_pending"],
    ["settings that were changed by hand", { pending: false, matches: false }, "settings_changed"],
  ] as const)("returns the Swarm to native after finding %s", async (_label, member, reason) => {
    const x = await transitionFixture("shadow");
    const work = vi.fn(async () => {});
    const route = x.route();
    x.native.read.mockResolvedValueOnce([]).mockResolvedValue([{ memberId: "lead", ...member }]);
    const cutover = () => route["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, work);
    await expect(cutover()).rejects.toMatchObject({ reason, members: ["lead"] });
    expect(work).not.toHaveBeenCalled();
    expect(await x.row()).not.toHaveProperty("primaryFence");
    await expect(route.beforeReset("wks", x.paseo, "lead")).resolves.toBeUndefined();

    x.native.read.mockResolvedValue([]);
    await cutover();
    expect(work).toHaveBeenCalledOnce();
    expect(await x.row()).toMatchObject({ primaryFence: true });
  });

  it.each(["before", "after"] as const)("recovers from a crash %s the protection write lands", async moment => {
    const x = await transitionFixture("shadow");
    const writer = controlEnrolmentWriter(x.store, x.paseo);
    x.publish.mockImplementationOnce(async (...args) => {
      if (moment === "after") await writer.publish(...args);
      throw new Error("fixture crash");
    });
    const work = vi.fn(async () => "open");
    const cutover = () => x.route()["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, work);
    await expect(cutover()).rejects.toMatchObject({ code: "primary_unavailable" });
    expect(work).not.toHaveBeenCalled();
    const names = () => readdir(x.paths.control).then(entries => entries.filter(name => name.startsWith("fence-")));
    expect(await names()).toEqual([]);
    expect((await x.row()).primaryFence).toBe(moment === "after" ? true : undefined);
    if (moment === "after") {
      await expect(x.route().beforeReset("wks", x.paseo, "lead")).rejects.toMatchObject({ reason: "fence_missing" });
    }
    await expect(cutover()).resolves.toBe("open");
    expect(await names()).toHaveLength(1);
    expect(await x.row()).toMatchObject({ primaryFence: true, modeRevision: 6 });
  });

  it.each(["before", "after"] as const)("completes a cancelled cutover's release after a crash %s it lands, then protects the row again", async moment => {
    const x = await transitionFixture("shadow");
    const writer = controlEnrolmentWriter(x.store, x.paseo);
    const route = x.route();
    await route["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, async () => "open");
    x.publish.mockImplementationOnce(async (...args) => {
      if (moment === "after") await writer.publish(...args);
      throw new Error("fixture crash");
    });
    await expect(route["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo,
      (planner, connection) => planner.cancel(connection, 1))).rejects.toMatchObject({ code: "primary_unavailable" });
    expect(await x.row()).toMatchObject({ modeRevision: moment === "after" ? 7 : 6 });
    const reset = x.route().beforeReset("wks", x.paseo, "lead");
    // Native Reset reopens only once the row itself shows the release.
    if (moment === "after") await expect(reset).resolves.toBeUndefined();
    else await expect(reset).rejects.toMatchObject({ reason: "revision_mismatch" });

    await expect(x.route()["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo,
      (planner, connection) => planner.recover(connection))).resolves.toMatchObject({ state: "stable", record: { revision: 3 } });
    expect(await x.row()).toMatchObject({ primaryFence: true, modeRevision: 8, placementRevision: 3 });
    // One protection, the interrupted release, its retry only if it never landed, and the new protection.
    expect(x.publish).toHaveBeenCalledTimes(moment === "after" ? 3 : 4);
  });

  it("refuses to bootstrap a managed Swarm whose fence is missing, and leaves its row unprotected", async () => {
    const x = await transitionFixture("shadow");
    x.authority.record.mode_revision = 2;
    const work = vi.fn();
    await expect(x.route()["runTransition"]("cutover", { workspaceId: "wks" }, x.paseo, work)).rejects.toMatchObject({ reason: "fence_missing" });
    expect(work).not.toHaveBeenCalled();
    expect(x.publish).not.toHaveBeenCalled();
    expect(await x.row()).not.toHaveProperty("primaryFence");
  });

  it("opens a hand-back by enrolment key without resolving a Workspace", async () => {
    const x = await transitionFixture("primary");
    x.read.mockRejectedValue(new Error("The Workspace is missing."));
    // The inventory for path checks still runs, but the archived Workspace is no longer in it.
    vi.spyOn(x.paseo.workspaces, "list").mockResolvedValue({ entries: [] } as never);
    const open = (key: string) => x.route()["runTransition"]("handback", { key }, x.paseo,
      (planner, connection) => planner.recover(connection));
    await expect(open(x.key)).resolves.toMatchObject({ state: "stable", record: { mode: "kernel_primary" } });
    await expect(open(randomUUID())).rejects.toMatchObject({ reason: "fence_missing" });
    expect(x.read).not.toHaveBeenCalled();
    expect(x.publish).not.toHaveBeenCalled();
  });

  it("keeps Reset open across another Swarm's edit during IPC and refuses a change to its own row", async () => {
    const x = await transitionFixture("primary");
    const bump = async (own: boolean) => {
      const snapshot = await x.store.refresh(x.paseo);
      if (snapshot.state !== "ready") throw new Error("Fixture control unavailable.");
      await x.store.update(x.paseo, snapshot.index.revision, { id: randomUUID(), action: "test" }, index => {
        if (own) index.enrolments[0]!.modeRevision++;
      });
    };
    for (const [own, reason] of [[false, "reset_not_wired"], [true, "revision_mismatch"]] as const) {
      x.request.mockImplementationOnce(async () => { await bump(own); return x.authority; });
      await expect(x.route().beforeReset("wks", x.paseo, "lead")).rejects.toMatchObject({ reason });
    }
  });

  it("checks kernel placement references against the enrolled Project and Workspace", async () => {
    const x = await transitionFixture("primary");
    x.authority.record.placement = { project_ref: "prj_1", workspace_ref: "elsewhere" };
    await expect(x.route().beforeReset("wks", x.paseo, "lead")).rejects.toMatchObject({ reason: "revision_mismatch" });
    await expect(x.route()["runTransition"]("handback", { key: x.key }, x.paseo, vi.fn())).rejects.toMatchObject({ reason: "revision_mismatch" });
  });
});

// `wake` stays disabled. These tests reach the private implementation behind its activation check.
describe("kernel delivery loops", { timeout: 20_000 }, () => {
  async function loopFixture() {
    const x = await fixture("primary");
    const driverTokenPath = join(x.home, "driver.token");
    await writeFile(driverTokenPath, token, { mode: 0o600 });
    const { paseo } = x.f.ctx;
    const lines: string[] = [];
    const route = new PrimaryRuntime({ read: async () => ({ status: "ready", revision: "1", values: { ...x.values, driverTokenPath } }) },
      x.paths, x.storage, undefined, undefined, undefined, line => { lines.push(line); });
    cleanups.push(() => route.stop());
    const start = vi.spyOn(DriverLoop.prototype, "start");
    const stop = vi.spyOn(DriverLoop.prototype, "stop");
    let ahead = 0;
    const now = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => now() + ahead);
    const pass = () => route["serveSwitched"](paseo);
    /** Past the limit that keeps frequent turns from reading the host records each time. */
    const later = () => { ahead += 6_000; return pass(); };
    const advance = (ms: number) => { ahead += ms; };
    return { ...x, paseo, route, lines, start, stop, pass, later, advance };
  }

  it("starts one loop for a switched Swarm, and none after the plugin stops", async () => {
    const x = await loopFixture();
    await Promise.all([x.pass(), x.pass()]);
    expect(x.start).toHaveBeenCalledOnce();
    await x.later();
    expect(x.start).toHaveBeenCalledOnce();
    // One worker generation serves every loop of this plugin process.
    expect((await readdir(join(x.paths.control, "worker-generations"))).sort()).toEqual(["1.slot", "identity"]);

    await x.route.stop();
    expect(x.stop).toHaveBeenCalledWith(5_000);
    await x.later();
    expect(x.start).toHaveBeenCalledOnce();
    expect(x.f.sends).toEqual([]);
  });

  it("starts missing loops with any call, once for many calls at the same time, and leaves a running loop alone", async () => {
    const x = await loopFixture(), timers = retryTimer(), refresh = vi.spyOn(ControlStore.prototype, "refresh"), wake = vi.spyOn(ManagedPrimary.prototype, "wake");
    for (let index = 0; index < 20; index++) x.route["startMissing"](x.paseo);
    await until(() => expect(x.start).toHaveBeenCalledOnce());
    await settled();
    const reads = refresh.mock.calls.length;
    for (let index = 0; index < 20; index++) {
      x.advance(6_000);
      x.route["startMissing"](x.paseo);
    }
    await settled();
    expect(x.start).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledTimes(reads);
    expect(wake).not.toHaveBeenCalled();
    expect(timers).toEqual([]);
  });

  it("tries again by its own timer until the kernel answers, without another call", async () => {
    const x = await loopFixture(), timers = retryTimer();
    const refuse = () => x.open.mockRejectedValueOnce(new KernelClientError("kernel_unavailable", "fixture outage"));
    refuse();
    x.route["startMissing"](x.paseo);
    await until(() => expect(timers).toHaveLength(1));
    // Further calls try too, and do not postpone it.
    refuse();
    x.advance(6_000);
    x.route["startMissing"](x.paseo);
    await settled();
    expect(x.open).toHaveBeenCalledTimes(2);
    expect(timers).toHaveLength(1);
    refuse();
    x.advance(30_000);
    timers[0]!.run();
    await until(() => expect(timers).toHaveLength(2));
    expect(x.start).not.toHaveBeenCalled();
    x.advance(30_000);
    timers[1]!.run();
    await until(() => expect(x.start).toHaveBeenCalledOnce());
    await settled();
    expect(timers).toHaveLength(2);
    expect(x.lines.filter(line => line.includes("not started"))).toEqual([`Swarm ${swarmId}: kernel delivery not started (kernel_unavailable)`]);
  });

  it("does not hold up a wake by an attempt of a call", async () => {
    const x = await loopFixture();
    retryTimer();
    for (let attempt = 1; attempt <= 2; attempt++) {
      x.open.mockRejectedValueOnce(new KernelClientError("kernel_unavailable", "fixture outage"));
      x.route["startMissing"](x.paseo);
      await settled();
      x.route["startMissing"](x.paseo);
      await settled();
      expect(x.open).toHaveBeenCalledTimes(attempt);
      if (attempt === 1) x.advance(6_000);
    }
    await x.pass();
    expect(x.start).toHaveBeenCalledOnce();
  });

  it("gives up its timer when another call starts the loop, and when the plugin stops", async () => {
    for (const end of ["call", "stop"] as const) {
      const x = await loopFixture(), timers = retryTimer();
      x.open.mockRejectedValueOnce(new KernelClientError("kernel_unavailable", "fixture outage"));
      x.route["startMissing"](x.paseo);
      await until(() => expect(timers).toHaveLength(1));
      if (end === "stop") await x.route.stop();
      else {
        x.advance(6_000);
        x.route["startMissing"](x.paseo);
        await until(() => expect(x.start).toHaveBeenCalledOnce());
      }
      await until(() => expect(timers[0]!.cleared).toBe(true));
      expect(timers).toHaveLength(1);
      x.start.mockClear();
      vi.restoreAllMocks();
    }
  });

  it.each(["shadow", "off"] as const)("reads the host's records once and does nothing else for a host without a switched Swarm (%s)", async mode => {
    const x = await fixture(mode, { configured: true }), timers = retryTimer();
    const settings = vi.fn(async () => ({ status: "ready" as const, revision: "1", values: x.values }));
    const route = new PrimaryRuntime({ read: settings }, x.paths, x.storage);
    cleanups.push(() => route.stop());
    let ahead = 0;
    const now = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => now() + ahead);
    let used = 0;
    const paseo = new Proxy(x.f.ctx.paseo, { get: (target, name) => { used++; return Reflect.get(target, name); } });
    const refresh = vi.spyOn(ControlStore.prototype, "refresh");
    const counts = () => [refresh.mock.calls.length, settings.mock.calls.length, used, timers.length];
    route["startMissing"](paseo);
    await settled();
    const first = counts();
    expect(first[0]).toBe(1);
    expect(first[3]).toBe(0);
    for (let index = 0; index < 50; index++) {
      ahead += 6_000;
      route["startMissing"](paseo);
    }
    await settled();
    expect(counts()).toEqual(first);
    expect(x.open).not.toHaveBeenCalled();
  });

  it.each(["before the first call", "while a timer runs"])("neither continues an open switch nor waits for it, if it opened %s", async when => {
    const x = await loopFixture(), timers = retryTimer(), early = when === "while a timer runs";
    if (early) {
      x.open.mockRejectedValueOnce(new KernelClientError("kernel_unavailable", "fixture outage"));
      x.route["startMissing"](x.paseo);
      await until(() => expect(timers).toHaveLength(1));
    }
    const record = await x.fence!.read(), digest = `sha256:${hash("plan")}`;
    await x.fence!.advance(record.revision, { phase: "requested", operatorId: `op_${suffix}`, plan: { operationId: randomUUID(), paramsDigest: digest,
      target: "shadow", expected: record.revisions, approvalExpiresAt: Date.now() + 60_000, policyDigest: digest, lineageDigest: digest, differencesDigest: digest } });
    const run = vi.spyOn(x.route as unknown as { runHandback(): Promise<unknown> }, "runHandback").mockResolvedValue({ state: "returned" });
    // The first pass after a plugin start may continue what certainly never began, as any wake does. Everything after it only starts loops.
    if (early) {
      x.advance(30_000);
      timers[0]!.run();
      await settled();
    } else await x.pass();
    const before = early ? 0 : run.mock.calls.length;
    for (let index = 0; index < 5; index++) {
      x.advance(30_000);
      x.route["startMissing"](x.paseo);
      await settled();
    }
    expect(run).toHaveBeenCalledTimes(before);
    expect(x.start).not.toHaveBeenCalled();
    expect(timers).toHaveLength(early ? 1 : 0);
  });

  it("keeps retrying a known missing loop after a transient unreadable control snapshot", async () => {
    const x = await loopFixture(), timers = retryTimer();
    x.open.mockRejectedValueOnce(new KernelClientError("kernel_unavailable", "fixture outage"));
    x.route["startMissing"](x.paseo);
    await x.pass();
    expect(timers).toHaveLength(1);

    const refresh = vi.spyOn(ControlStore.prototype, "refresh").mockResolvedValueOnce({ state: "unavailable" });
    x.advance(30_000);
    timers[0]!.run();
    await x.pass();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(x.start).not.toHaveBeenCalled();
    expect(timers).toHaveLength(2);

    x.advance(30_000);
    timers[1]!.run();
    await x.pass();
    expect(x.start).toHaveBeenCalledOnce();
  });

  it("reads the host records only once on the first ordinary call with no switched Swarm", async () => {
    const x = await fixture("shadow", { configured: true });
    const route = x.runtime();
    cleanups.push(() => route.stop());
    const { paseo } = x.f.ctx;
    const refresh = vi.spyOn(ControlStore.prototype, "refresh");

    route["startMissing"](paseo);
    // Joining the existing pass does not request another read.
    await route["serveSwitched"](paseo);
    expect(refresh).toHaveBeenCalledOnce();
    expect(x.open).not.toHaveBeenCalled();
  });

  it("does nothing before activation, and does not even read the host's records once", async () => {
    const x = await loopFixture(), timers = retryTimer(), refresh = vi.spyOn(ControlStore.prototype, "refresh");
    const paseo = new Proxy({}, { get() { throw new Error("Nothing may use Paseo before activation."); } }) as typeof x.paseo;
    for (let index = 0; index < 5; index++) {
      x.advance(30_000);
      x.route.called(paseo);
    }
    await settled();
    expect(refresh).not.toHaveBeenCalled();
    expect(x.open).not.toHaveBeenCalled();
    expect(timers).toEqual([]);
    expect(x.start).not.toHaveBeenCalled();
  });

  it("takes a session off the reload list when it opens, and reads nothing before activation", async () => {
    const x = await loopFixture();
    const row = await x.store.refresh(x.paseo);
    if (row.state !== "ready") throw new Error("Fixture control unavailable.");
    const { projectId, workspaceId, teamId, definition } = row.index.enrolments[0]!;
    const target = { projectId, workspaceId, teamId, definition };
    const { revisions } = await x.fence!.read();
    const reloads = new SessionReloads(x.fence!);
    await reloads.start(revisions.mode, [{ memberId: "lead", agentId: "agent-a" }, { memberId: "worker", agentId: "agent-b" }]);
    const left = async () => (await reloads.open(revisions.mode)).map(({ agentId }) => agentId);
    await x.route.opened(x.paseo, target, "agent-a");
    expect(await left()).toEqual(["agent-a", "agent-b"]);
    await x.route["recordOpened"](x.paseo, target, "agent-a");
    expect(await left()).toEqual(["agent-b"]);
    await x.route["recordOpened"](x.paseo, target, "agent-other");
    expect(await left()).toEqual(["agent-b"]);

    // The panel's list, and the user's click.
    const now = (agentId: string, choice = {}) => x.route["requestReload"](x.key, agentId, choice, x.paseo);
    const waiting = () => x.route.waitingReloads(x.key, x.paseo);
    expect(await waiting()).toEqual([{ memberId: "worker", agentId: "agent-b", cause: { cause: "not_checked" } }]);
    await expect(x.route.reloadNow(x.key, "agent-b", {}, x.paseo)).rejects.toMatchObject({ reason: "transition_not_wired" });
    expect(await now("agent-b")).toEqual({ state: "refused", cause: { cause: "not_checked" } });
    expect(await now("agent-a")).toEqual({ state: "not_waiting" });
    // What the Driver loop found.
    x.route["causes"].set(x.key, new Map([["agent-b", { cause: "message_unclear", own: [], others: [7] }]]));
    expect((await waiting())[0]!.cause).toEqual({ cause: "message_unclear", own: [], others: [7] });
    expect(await now("agent-b")).toMatchObject({ state: "refused" });
    expect(await now("agent-b", { acceptedUnclear: [7] })).toEqual({ state: "requested" });
    expect(await reloads.open(revisions.mode)).toEqual([{ memberId: "worker", agentId: "agent-b", acceptedUnclear: [7] }]);
  });

  it("does not start a loop when the plugin stops during the checks", async () => {
    const x = await loopFixture();
    x.request.mockImplementationOnce(async () => { await x.route.stop(); return x.authority; });
    await x.pass();
    expect(x.request).toHaveBeenCalledOnce();
    expect(x.start).not.toHaveBeenCalled();
  });

  it("leaves a Swarm in a transition alone, without a log line or a kernel request", async () => {
    const x = await loopFixture();
    const record = await x.fence!.read();
    const digest = `sha256:${hash("plan")}`;
    await x.fence!.advance(record.revision, { phase: "requested", operatorId: `op_${suffix}`, plan: { operationId: randomUUID(), paramsDigest: digest,
      target: "shadow", expected: record.revisions, approvalExpiresAt: Date.now() + 60_000, policyDigest: digest,
      lineageDigest: digest, differencesDigest: digest } });
    await x.pass();
    expect(x.start).not.toHaveBeenCalled();
    expect(x.open).not.toHaveBeenCalled();
    expect(x.lines).toEqual([]);
  });

  it("logs an outage once and starts after the kernel is back", async () => {
    const x = await loopFixture();
    const refuse = () => x.open.mockRejectedValueOnce(new KernelClientError("kernel_unavailable", "fixture outage"));
    refuse();
    await x.pass();
    refuse();
    await x.later();
    expect(x.lines).toEqual([`Swarm ${swarmId}: kernel delivery not started (kernel_unavailable)`]);
    expect(x.start).not.toHaveBeenCalled();
    await x.later();
    expect(x.start).toHaveBeenCalledOnce();
  });

  it.each([
    ["unauthenticated", "credential_rejected"], ["not_found", "foreign_operator"],
  ] as const)("names a kernel that refuses the Operator (%s)", async (code, reason) => {
    const x = await loopFixture();
    const refused = new KernelClientError(code, "fixture refusal");
    if (code === "unauthenticated") x.open.mockRejectedValueOnce(refused);
    else x.request.mockRejectedValueOnce(refused);
    await x.pass();
    expect(x.lines).toContain(`Swarm ${swarmId}: kernel delivery not started (${reason})`);
    expect(x.start).not.toHaveBeenCalled();
    await x.later();
    expect(x.start).toHaveBeenCalledOnce();
  });

  it("ends the loop before a transition, keeps it off meanwhile and starts it again afterwards", async () => {
    const x = await loopFixture();
    x.request.mockImplementation(async method => (method === "swarm.status" ? { ...x.authority, attached: false } : x.authority) as never);
    await x.pass();
    await x.route["runTransition"]("handback", { key: x.key }, x.paseo, async () => {
      expect(x.stop).toHaveBeenCalledOnce();
      expect(x.request).toHaveBeenCalledWith("swarm.status", { swarm_id: swarmId });
      await x.later();
      expect(x.start).toHaveBeenCalledOnce();
      const second = x.route["runTransition"]("handback", { key: x.key }, x.paseo, vi.fn());
      await expect(second).rejects.toMatchObject({ reason: "transition_in_progress" });
    });
    // The next wake does not have to wait for the limit.
    await x.pass();
    expect(x.start).toHaveBeenCalledTimes(2);
  });

  it("logs the cause of an unexpected error, which the caller only sees as an unavailable kernel", async () => {
    const x = await loopFixture();
    x.request.mockImplementation(async method => (method === "swarm.status" ? { ...x.authority, attached: false } : x.authority) as never);
    const run = x.route["runTransition"]("handback", { key: x.key }, x.paseo, async () => { throw new TypeError("fixture\ndefect"); });
    await expect(run).rejects.toMatchObject({ reason: "kernel_unavailable" });
    expect(x.lines).toEqual([`Swarm ${swarmId}: kernel access failed: TypeError: fixture defect`]);
  });

  it("ends a loop that still runs on an earlier kernel home before a transition", async () => {
    const x = await loopFixture();
    x.request.mockImplementation(async method => (method === "swarm.status" ? { ...x.authority, attached: false } : x.authority) as never);
    await x.pass();
    x.values.kernelHome = join(x.home, "other-kernel");
    await mkdir(x.values.kernelHome, { mode: 0o700 });
    const work = vi.fn(async () => {
      expect(x.start).toHaveBeenCalledOnce();
      expect(x.stop).toHaveBeenCalled();
    });
    await x.route["runTransition"]("handback", { key: x.key }, x.paseo, work);
    expect(work).toHaveBeenCalledOnce();
  });

  it("finds the kernel's side of a switched Swarm only, and reads through one connection", async () => {
    const x = await loopFixture();
    const row = { projectId: "prj_1", workspaceId: "wks" };
    // Behind the activation check, so nothing in production finds it yet.
    await expect(x.route.switched(x.paseo, row)).resolves.toBeUndefined();
    const find = (target: object = row) => x.route["findSwitched"](x.paseo, target as never);
    await expect(find({ projectId: "prj_1", workspaceId: "another" })).resolves.toBeUndefined();
    const swarm = await find();
    expect(swarm).toBeDefined();
    expect(await find()).toBe(swarm);
    expect(x.open).not.toHaveBeenCalled();

    const record = await x.fence!.read();
    const digest = `sha256:${hash("plan")}`;
    await x.fence!.advance(record.revision, { phase: "requested", operatorId: `op_${suffix}`, plan: { operationId: randomUUID(), paramsDigest: digest,
      target: "shadow", expected: record.revisions, approvalExpiresAt: Date.now() + 60_000, policyDigest: digest,
      lineageDigest: digest, differencesDigest: digest } });
    await expect(find()).resolves.toBeUndefined();
  });

  it("closes the connection for reads after a transition", async () => {
    const x = await loopFixture();
    x.request.mockImplementation(async method => (method === "swarm.status" ? { ...x.authority, attached: false } : x.authority) as never);
    const target = { projectId: "prj_1", workspaceId: "wks" };
    const swarm = await x.route["findSwitched"](x.paseo, target);
    await swarm!.status();
    const opened = x.open.mock.contexts.at(-1) as KernelClient;
    const close = vi.spyOn(opened, "close");
    await swarm!.status();
    expect(close).not.toHaveBeenCalled();
    await x.route["runTransition"]("handback", { key: x.key }, x.paseo, async () => {});
    await until(() => expect(close).toHaveBeenCalled());
    expect(await x.route["findSwitched"](x.paseo, target)).not.toBe(swarm);
  });

  it("does not guess when the kernel home is missing", async () => {
    const x = await loopFixture();
    Reflect.deleteProperty(x.values, "kernelHome");
    await expect(x.route["findSwitched"](x.paseo, { projectId: "prj_1", workspaceId: "wks" })).rejects.toMatchObject({ reason: "kernel_home_not_configured" });
  });
});
