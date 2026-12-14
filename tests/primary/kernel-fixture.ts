import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import type { KernelClientOptions, KernelV03Params } from "../../server/kernel-client";
import { contentDigest } from "../../server/primary/content-bundles";
import { settlementManifestDigest } from "../../server/primary/settlement";
import { createKernelHome, KernelHarness, resolveExecutable } from "../kernel-client/e2e-harness";
import { runKernelPty } from "../kernel-client/operator-pty";
import { defaultSpawnPolicy, fixtureDefinition } from "./enrolment-fixture";

export const binary = resolveExecutable(process.env.SWARM_KERNEL_BIN);
export const policy: KernelV03Params<"policy.commit">["policy"] = {
  format: 1,
  orchestrator_member_id: "lead",
  roles: [{ role_id: "member" }],
  members: [
    { member_id: "lead", role_id: "member", provider: "claude" },
    { member_id: "worker", role_id: "member", provider: "claude" },
  ],
  concurrency: { per_provider: {}, expiry_minutes: 30 },
  spawn_policy: defaultSpawnPolicy,
};
export const digest = contentDigest(fixtureDefinition);
export const placement = { project_ref: "reset-wire-project", workspace_ref: "reset-wire-workspace" };
/** The kernel's default. A slow disk can stall a write for 15 s, and a delivery whose time is up stays with the human unsent.
 *  A test that waits until that time is up asks for a short value by itself. */
export const leaseTtlMs = 120_000;
export const approvalRequired = { code: "forbidden", reason: "approval_required" };

/** The plugin's own directory stays on disk, because the plugin refuses files on tmpfs. */
export async function controlDirectory() {
  const directory = await mkdtemp(join(await realpath("/tmp"), "plugin-control-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function registerFixture(leaseMs: number) {
  if (!binary) throw new Error("Set SWARM_KERNEL_BIN to an executable swarm-kernel binary.");
  const home = await createKernelHome("reset-wire-");
  const kernel = new KernelHarness(binary, home);
  onTestFinished(() => kernel.dispose(), 15_000);
  await kernel.prepare();
  await writeFile(join(home, "config.json"), JSON.stringify({ format: 1, lease_ttl_ms: leaseMs }),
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
  const openDriver = (onEvent?: KernelClientOptions["onEvent"]) => kernel.client("driver", driverCredential.token, {
    versions: ["0.3"], capabilities: ["lifecycle"], onEvent,
  });
  const driver = await openDriver().openV03();
  return { binary, home, kernel, registration, operator, driver, openDriver, openOperator,
    operatorToken: operatorCredential.token, driverToken: driverCredential.token,
    operatorId: operatorCredential.principalId, driverId: driverCredential.principalId };
}

export async function baselineFixture(approved = policy, approvedDigest = digest, leaseMs = leaseTtlMs) {
  const fixture = await registerFixture(leaseMs);
  const { operator, driver, registration } = fixture;
  const swarm = { swarm_id: registration.swarm_id };
  const baseline = await operator.request("policy.commit", {
    ...swarm, expected_revision: 0, digest: approvedDigest, policy: approved, operation_id: "reset-fixture-baseline",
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
    last_native_seq: 0,
  };
  return { ...fixture, swarm, begin, mode, policy: approved, digest: approvedDigest };
}

export type Fixture = Awaited<ReturnType<typeof baselineFixture>>;
type GatedMethod = "swarm.mode.begin" | "policy.commit" | "swarm.register" | "placement.change" | "delivery.resolve";

export async function approve<Method extends GatedMethod>(fixture: Fixture, method: Method,
  params: KernelV03Params<NoInfer<Method>>, passphrase: string,
) {
  const id = randomUUID();
  const request = join(fixture.home, `request-${id}.json`);
  const receipt = join(fixture.home, `receipt-${id}.json`);
  await writeFile(request, JSON.stringify({ format: 1, operator: fixture.operatorId, kind: "operation", method, params, receipt }),
    { mode: 0o600, flag: "wx" });
  await runKernelPty(fixture.binary, fixture.home, ["operator", "approve", "--request", request], ["Passphrase: "], passphrase);
}
