import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { KernelClient, KernelClientError, type KernelV03Connection } from "../../server/kernel-client";
import { paseoEnrolmentPorts } from "../../server/primary/enrolment-ports";
import { FenceStore } from "../../server/primary/fence-store";
import { PrimaryRuntime } from "../../server/primary/runtime";
import { ControlStore, type Enrolment } from "../../server/shadow/control-store";
import { shadowPaths } from "../../server/shadow/paths";
import { nativeMessaging } from "./native-fixture";

vi.setConfig({ testTimeout: 20_000 });
const suffix = "0".repeat(26);
const [nodeId, swarmId, windowId] = ["node_" + suffix, "swarm_" + suffix, "win_" + suffix];

async function setupCheckFixture() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "vd26b-")));
  vi.stubEnv("PASEO_HOME", home);
  const x = await nativeMessaging();
  onTestFinished(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await x.f.cleanup();
    await rm(home, { recursive: true, force: true });
  });

  // Wrap paseo so any write operation throws immediately.
  const writeThrow = (name: string) => () => { throw new Error("unexpected write in kernel.check: " + name); };
  const origRef = x.f.ctx.paseo.agents.ref.bind(x.f.ctx.paseo.agents);
  const paseo = {
    ...x.f.ctx.paseo,
    agents: {
      ...x.f.ctx.paseo.agents,
      create: writeThrow("agents.create"),
      ref: (id: string) => ({ ...origRef(id), send: writeThrow("agents.send"), archive: writeThrow("agents.archive") }),
    },
  } as unknown as typeof x.f.ctx.paseo;

  const definition = ".agents/swarms/research.yaml";
  const paths = shadowPaths(home)!;
  const store = new ControlStore(paths);
  const index = await store.initialize(paseo);
  const row: Enrolment = {
    key: randomUUID(), projectId: "prj_1", workspaceId: "wks", teamId: x.team.id,
    definition, placementRevision: 1, mode: "shadow", modeRevision: 0,
    nodeId, kernelProjectId: "proj_" + suffix, swarmId, baselineRevision: 1, baselineTrusted: true,
    window: { id: windowId, openedAt: 1, controlRevision: 1 },
  };
  const updated = await store.update(paseo, index.revision, { id: randomUUID(), action: "fixture" }, next => { next.enrolments.push(row); });
  const kernelHome = join(home, "kernel");
  await mkdir(kernelHome, { mode: 0o700 });
  const binPath = join(home, "kernel-bin");
  await writeFile(binPath, "fixture executable", { mode: 0o700 });
  const values = {
    kernelHome,
    operatorTokenPath: join(home, "operator.token"),
    driverTokenPath: join(home, "driver.token"),
    binaryPath: binPath,
    binarySha256: createHash("sha256").update("fixture executable").digest("hex"),
  };
  for (const f of [values.operatorTokenPath, values.driverTokenPath]) await writeFile(f, Buffer.alloc(32, 7).toString("base64url") + "\n", { mode: 0o600 });

  const portsSpy = vi.fn(() => paseoEnrolmentPorts(paseo, store));
  const runtime = new PrimaryRuntime({ read: async () => ({ status: "ready", revision: "1", values }) }, paths, async () => true, undefined, portsSpy);
  const fence = new FenceStore(paths.control, { installation: index.installation, projectRef: row.projectId, swarmId, nodeId, kernelHome }, () => ({ state: "ready", index: updated }));
  return { x, home, paseo, paths, row, values, portsSpy, runtime, fence, indexRevision: updated.revision };
}

it("runs the real server check and still refuses a wrong binary digest and a missing Shadow report", async () => {
  const f = await setupCheckFixture();
  const open = vi.spyOn(KernelClient.prototype, "openV03").mockRejectedValue(new Error("A connection must not open for a wrong digest."));
  f.values.binarySha256 = "0".repeat(64);
  const result = await f.runtime.check("wks", f.paseo);
  expect(f.portsSpy).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  expect(result.reasons).toEqual(expect.arrayContaining([
    { reason: "kernel_configuration_invalid" }, { reason: "comparison_unconfirmed" },
  ]));
  expect(result.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
});

it("runs read-only, leaves damaged stop-click untouched, reports baseline_missing and dual credential_rejected", async () => {
  const f = await setupCheckFixture();
  await f.fence.initialize("shadow", { control: f.indexRevision, mode: 0, driver: 0, worker: 0, placement: 0, policy: 1, lineage: 1 });
  const stopClickPath = join(f.fence.directory, "stop-click.json");
  await mkdir(f.fence.directory, { recursive: true, mode: 0o700 });
  await writeFile(stopClickPath, "{damaged-json", { mode: 0o600 });

  // 1) Both tokens rejected at once -> two credential_rejected entries; damaged stop-click untouched; no paseo writes.
  let conns = 0;
  vi.spyOn(KernelClient.prototype, "close").mockImplementation(() => {});
  const openSpy = vi.spyOn(KernelClient.prototype, "openV03").mockImplementation(async () => {
    conns++;
    throw new KernelClientError("unauthenticated", "rejected");
  });
  const res1 = await f.runtime["runCheck"]("wks", f.paseo);
  expect(res1.reasons.filter(r => r.reason === "credential_rejected")).toEqual([
    { reason: "credential_rejected", role: "operator" },
    { reason: "credential_rejected", role: "driver" },
  ]);
  expect(conns).toBe(2);
  expect(await readFile(stopClickPath, "utf8")).toBe("{damaged-json");

  // 2) policy.get not_found -> baseline_missing (not kernel_unavailable).
  openSpy.mockImplementation(async () => ({
    request: async (method: string) => {
      if (method === "swarm.mode.get") return { record: { authority: "native", mode_revision: 0 } };
      if (method === "policy.get") throw new KernelClientError("not_found", "no policy");
      throw new Error("unexpected " + method);
    },
  }) as unknown as KernelV03Connection);
  const res2 = await f.runtime["runCheck"]("wks", f.paseo);
  expect(res2.reasons.some(r => r.reason === "baseline_missing")).toBe(true);
  expect(res2.reasons.some(r => r.reason === "kernel_unavailable")).toBe(false);
  expect(await readFile(stopClickPath, "utf8")).toBe("{damaged-json");
});
