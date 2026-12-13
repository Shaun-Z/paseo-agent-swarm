import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KernelClient } from "../../server/kernel-client";
import { digestHandback, saveOfflineRecord, type HandbackRecord } from "../../server/primary/downgrade";
import { controlEnrolmentWriter, rowWrite } from "../../server/primary/enrolment";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { initializeWorkerGenerations } from "../../server/primary/generation";
import { PrimaryRuntime } from "../../server/primary/runtime";
import { PrimaryTransition } from "../../server/primary/transition";
import { ControlStore } from "../../server/shadow/control-store";
import { shadowPaths } from "../../server/shadow/paths";
import { createServerFixture } from "../fixtures/team-server";
import { nodeId, suffix, swarmId } from "../kernel-client/fake-kernel";
import { offlineFixtures } from "../kernel-client/wire-v03-fixtures";
import { enrolmentFixture, fixtureDefinition, operatorId } from "./enrolment-fixture";

const digest = `sha256:${"a".repeat(64)}`;
const shaHex = (text: string) => createHash("sha256").update(text).digest("hex");
const token = Buffer.alloc(32, 7).toString("base64url");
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

async function snapshotTree(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(`D:${entry.name}`, ...(await snapshotTree(full)).map(item => `${entry.name}/${item}`));
    } else {
      out.push(`F:${entry.name}:${(await readFile(full)).toString("hex")}`);
    }
  }
  return out;
}

describe("D2-6g verifier gap coverage", () => {
  it("declarePublication takes policy_revision from verified authority, not row.baselineRevision (6g_revision_from_row_not_authority)", async () => {
    const dir = await makeTempDir("v26g-pub-");
    const installation = randomUUID();
    const control = join(dir, "control");
    const kernelHome = join(dir, "kernel");
    await mkdir(control, { mode: 0o700 });
    await mkdir(kernelHome, { mode: 0o700 });
    const x = enrolmentFixture({ installation, projectRef: "prj_1", swarmId, nodeId });
    x.edit(row => {
      row.primaryFence = true;
      row.baselineRevision = 1;
      row.baselineTrusted = true;
    });
    const fence = new FenceStore(
      control,
      { installation, projectRef: "prj_1", swarmId, nodeId, kernelHome },
      x.control,
    );
    await fence.initialize("kernel_primary", { control: x.revision(), mode: 1, driver: 1, worker: 1, placement: 1, policy: 1, lineage: 1 });
    const now = Date.now();
    const plan = {
      operationId: "handback-op-1",
      paramsDigest: digest,
      target: "shadow" as const,
      approvalExpiresAt: now + 60_000,
      expected: { control: x.revision(), mode: 1, driver: 1, worker: 1, placement: 1, policy: 9, lineage: 1 },
      policyDigest: digest,
      lineageDigest: digest,
      differencesDigest: digest,
    };
    const authority = {
      nodeId,
      kernelHome,
      operatorId,
      usable: true,
      policyDigest: async () => digest,
      handback: (async () => {}) as never,
      consume: (async () => {}) as never,
      mode: async () => ({
        record: {
          authority: "native" as const,
          native_mode: "shadow" as const,
          mode_revision: 2,
          driver_epoch: 2,
          worker_generation: 1,
          placement_revision: 1,
        },
        policy_revision: 9,
        lineage_revision: 1,
        last_handback: { handback_id: `hbk_${suffix}`, handback_digest: digest },
      }),
    };
    await fence.acceptUnplanned(1, authority, plan, {
      handbackId: `hbk_${suffix}`,
      handbackDigest: digest,
      consumerOperationId: "handback-op-1",
      revisions: { mode: 2, driver: 2, placement: 1, policy: 9, lineage: 1 },
    });
    const next = await fence.declarePublication(2, authority, async () => true);
    expect(next.phase).toBe("reconciling");
    if (next.phase !== "reconciling" || !next.publication) throw new Error("Expected publication");
    expect(next.publication.release.change.baseline).toEqual({ revision: 9, trusted: false });
  });

  it("recovers from crashes (a) after declarePublication before row write and (b) after row write before release completion without writing twice or raising modeRevision", async () => {
    const dir = await makeTempDir("v26g-crash-");
    const installation = randomUUID();
    const control = join(dir, "control");
    const kernelHome = join(dir, "kernel");
    await mkdir(control, { mode: 0o700 });
    await mkdir(kernelHome, { mode: 0o700 });

    const setup = async (sub: string) => {
      const subControl = join(control, sub);
      await mkdir(subControl, { mode: 0o700 });
      const record = structuredClone(offlineFixtures.record) as unknown as HandbackRecord;
      record.handback.header.revisions.mode_revision = { before: 1, after: 2 };
      record.handback.header.revisions.driver_epoch = { before: 1, after: 2 };
      record.handback.header.revisions.placement_revision = { before: 1, after: 1 };
      record.handback.header.revisions.policy_revision = { before: 1, after: 9 };
      record.handback.header.revisions.lineage_revision = { before: 1, after: 1 };
      record.handback_digest = digestHandback(record.handback);
      const hdr = record.handback.header;
      const rev = hdr.revisions;
      const x = enrolmentFixture({ installation, projectRef: "prj_1", swarmId: hdr.swarm_id, nodeId: hdr.node_id });
      x.edit(row => {
        row.primaryFence = true;
        row.mode = "shadow";
        row.modeRevision = 1;
        row.baselineRevision = 1;
        row.baselineTrusted = true;
      });
      const publish = vi.fn(x.ports.writer.publish);
      const fence = new FenceStore(subControl, { installation, projectRef: "prj_1", swarmId: hdr.swarm_id, nodeId: hdr.node_id, kernelHome }, x.control);
      await fence.initialize("kernel_primary", {
        control: x.revision(),
        mode: rev.mode_revision.before,
        driver: rev.driver_epoch.before,
        worker: 1,
        placement: rev.placement_revision.before,
        policy: rev.policy_revision.before,
        lineage: rev.lineage_revision.before,
      });
      await saveOfflineRecord(fence, record);
      const now = Date.now();
      const plan = {
        operationId: `op-${sub}`,
        paramsDigest: digest,
        target: "shadow" as const,
        approvalExpiresAt: now + 60_000,
        expected: {
          control: x.revision(),
          mode: rev.mode_revision.before,
          driver: rev.driver_epoch.before,
          worker: 1,
          placement: rev.placement_revision.before,
          policy: rev.policy_revision.after,
          lineage: rev.lineage_revision.before,
        },
        policyDigest: digest,
        lineageDigest: digest,
        differencesDigest: digest,
      };
      const authority = {
        nodeId: hdr.node_id,
        kernelHome,
        operatorId,
        usable: true,
        policyDigest: async () => digest,
        handback: (async () => {}) as never,
        consume: (async () => {}) as never,
        mode: async () => ({
          record: {
            authority: "native" as const,
            native_mode: "shadow" as const,
            mode_revision: rev.mode_revision.after,
            driver_epoch: rev.driver_epoch.after,
            worker_generation: 1,
            placement_revision: rev.placement_revision.after,
          },
          policy_revision: rev.policy_revision.after,
          lineage_revision: rev.lineage_revision.after,
          last_handback: { handback_id: hdr.handback_id, handback_digest: record.handback_digest },
        }),
      };
      await fence.acceptUnplanned(1, authority, plan, {
        handbackId: hdr.handback_id,
        handbackDigest: record.handback_digest,
        consumerOperationId: `op-${sub}`,
        revisions: {
          mode: rev.mode_revision.after,
          driver: rev.driver_epoch.after,
          placement: rev.placement_revision.after,
          policy: rev.policy_revision.after,
          lineage: rev.lineage_revision.after,
        },
      });
      return { x, publish, fence, authority };
    };

    // (a) Crash after declarePublication is saved and before the row write.
    const a = await setup("a");
    await a.fence.declarePublication(2, a.authority, async () => true);
    expect(a.publish).not.toHaveBeenCalled();
    const plannerA = new PrimaryTransition(a.fence, new EffectGate(), () => true, { ...a.x.ports, writer: { publish: a.publish } });
    const doneA = await plannerA.finish(a.authority, 3, async () => true);
    expect(doneA).toMatchObject({ phase: "stable", mode: "shadow" });
    expect(a.x.row()).toMatchObject({ modeRevision: 2, baselineRevision: 9, baselineTrusted: false });
    expect(a.x.row().primaryFence).toBeFalsy();
    expect(a.publish).toHaveBeenCalledTimes(1);

    // (b) Crash after row write has landed and before the stable release checkpoint completes.
    const b = await setup("b");
    const pub = await b.fence.declarePublication(2, b.authority, async () => true);
    await b.fence.finish(3, b.authority, async () => true);
    await b.publish(b.x.row().key, pub.publication!.release);
    expect(b.publish).toHaveBeenCalledTimes(1);
    const plannerB = new PrimaryTransition(b.fence, new EffectGate(), () => true, { ...b.x.ports, writer: { publish: b.publish } });
    const doneB = await plannerB.finish(b.authority, 4, async () => true);
    expect(doneB).toMatchObject({ phase: "stable", mode: "shadow" });
    expect(b.x.row()).toMatchObject({ modeRevision: 2, baselineRevision: 9, baselineTrusted: false });
    expect(b.x.row().primaryFence).toBeFalsy();
    expect(b.publish).toHaveBeenCalledTimes(1);
  });

  it("never opens a connection or writes below recorded or new kernel home when kernel_home_changed", async () => {
    const f = await createServerFixture();
    cleanups.push(() => f.cleanup());
    const home = await makeTempDir("v26g-home-");
    const paths = shadowPaths(home)!;
    const oldKernel = join(home, "primary-kernel");
    const newKernel = join(home, "other-kernel");
    const opToken = join(home, "operator.token");
    const bin = join(home, "kernel-bin");
    await mkdir(oldKernel, { mode: 0o700 });
    await mkdir(newKernel, { mode: 0o700 });
    await writeFile(opToken, `${token}\n`, { mode: 0o600 });
    await writeFile(bin, "fixture executable", { mode: 0o700 });

    const store = new ControlStore(paths);
    await store.initialize(f.ctx.paseo);
    const key = randomUUID();
    const index = await store.update(f.ctx.paseo, 0, { id: randomUUID(), action: "test" }, draft => {
      draft.enrolments.push({
        key,
        projectId: "prj_1",
        workspaceId: "wks",
        teamId: "team",
        definition: ".agents/swarms/research.yaml",
        mode: "shadow",
        modeRevision: 5,
        placementRevision: 3,
        nodeId,
        kernelProjectId: `proj_${suffix}`,
        swarmId,
        baselineRevision: 0,
        baselineTrusted: true,
      });
    });
    await initializeWorkerGenerations(paths.control, index.installation);
    const values = { kernelHome: oldKernel, operatorTokenPath: opToken, binaryPath: bin, binarySha256: shaHex("fixture executable") };
    const openSpy = vi.spyOn(KernelClient.prototype, "openV03").mockImplementation(async () => ({
      kernelHome: values.kernelHome,
      session: {
        nodeId,
        version: "0.3",
        instanceId: `inst_${suffix}`,
        maxFrame: 65536,
        capabilities: [],
        scopes: [],
        principal: { kind: "operator", id: operatorId },
        peer: { transport: "unix" },
      },
      request: async () => ({
        record: {
          authority: "native",
          native_mode: "off",
          mode_revision: 0,
          driver_epoch: 0,
          worker_generation: 0,
          placement_revision: 0,
        },
        policy_revision: 1,
        lineage_revision: 1,
      }),
      signal: new AbortController().signal,
    } as never));
    const writer = controlEnrolmentWriter(store, f.ctx.paseo);
    const runtime = new PrimaryRuntime(
      { read: async () => ({ status: "ready", revision: "1", values }) },
      paths,
      async () => true,
      undefined,
      {
        writer,
        placement: { read: async () => ({ projectId: "prj_1", teamId: "team", definition: ".agents/swarms/research.yaml", workspaceId: "wks", claimed: false }) },
        native: { now: () => 0, exclusive: async (_r, w) => w(), read: async () => [{ memberId: "lead", pending: false, matches: true }], definition: async () => fixtureDefinition, lastSeq: async () => 0 },
        review: async () => [],
        mirror: { check: async () => {}, apply: async () => {}, verify: async () => true },
      },
    );
    cleanups.push(() => runtime.stop());

    // Create intact checkpoint under oldKernel.
    await runtime["runTransition"]("cutover", { workspaceId: "wks" }, f.ctx.paseo, async () => {});
    // Now point settings to newKernel and snapshot both directories.
    values.kernelHome = newKernel;
    const oldBefore = await snapshotTree(oldKernel);
    const newBefore = await snapshotTree(newKernel);
    const openedBefore = openSpy.mock.calls.length;

    const check = await runtime["runCheck"]("wks", f.ctx.paseo);
    expect(check.available).toBe(true);
    if (check.available) expect(check.reasons).toContainEqual({ reason: "kernel_home_changed", home: oldKernel });
    expect(openSpy).toHaveBeenCalledTimes(openedBefore);
    expect(await snapshotTree(oldKernel)).toEqual(oldBefore);
    expect(await snapshotTree(newKernel)).toEqual(newBefore);
  });

  it("rowWrite.parse accepts a saved release write without a baseline group", () => {
    const parsed = rowWrite.parse({
      operationId: randomUUID(),
      change: { primaryFence: false, closeWindow: true },
      from: digest,
      to: `sha256:${"b".repeat(64)}`,
      modeRevision: 2,
    });
    expect(parsed.change.baseline).toBeUndefined();
  });
});
