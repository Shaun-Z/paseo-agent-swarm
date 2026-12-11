import { defineSettings } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginSettings } from "@getpaseo/plugin/server";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { KernelClient, KernelClientError, KernelNodeMismatch, type KernelV03Connection } from "../kernel-client";
import { canonicalBytes } from "../kernel-client/handshake";
import { ControlStore, type ControlSnapshot } from "../shadow/control-store";
import { checkKernelBinary } from "../shadow/kernel";
import { rejectCheckoutOverlap, shadowPaths, validateHomes, type ShadowPaths } from "../shadow/paths";
import { missing, privateDirectory } from "../shadow/private-files";
import { EffectGate } from "./effect-gate";
import { processIdentity } from "./effect-release";
import { FenceInstallationMismatch, FenceStore } from "./fence-store";
import { WorkerGeneration } from "./generation";
import { hostLocalStorage } from "./local-storage";
import { ManagedPrimary, type ResetHost } from "./managed";
import type { PrimaryTransition } from "./transition";

type Api = PluginHandlerContext["paseo"];
type ResolveResetHost = (paseo: Api, workspaceId: string, memberId: string) => Promise<ResetHost | undefined>;

// Activation requires a later change. There is no setting or environment override.
const primaryActivationEnabled: boolean = false;

export const primarySettings = defineSettings({
  id: "kernel-primary", scope: "host", version: 1,
  schema: z.strictObject({
    kernelHome: z.string().optional(),
    binaryPath: z.string().optional(),
    binarySha256: z.string().optional(),
    operatorTokenPath: z.string().optional(),
    driverTokenPath: z.string().optional(),
  }),
});
type Settings = PluginSettings<typeof primarySettings.schema>;
type PrimarySettingsValues = z.output<typeof primarySettings.schema>;

const unavailableMessages = {
  unsupported_platform: "Kernel-primary requires Linux process identity and host-local protected storage.",
  kernel_home_not_configured: "The kernel home is not configured.",
  kernel_configuration_invalid: "The kernel-primary host configuration is invalid.",
  fence_missing: "The kernel-primary fence is missing.",
  fence_untrusted: "The kernel-primary fence cannot be verified.",
  transition_in_progress: "The Swarm authority transition has not finished.",
  installation_mismatch: "The kernel-primary installation does not match.",
  node_mismatch: "The kernel node does not match the protected Swarm.",
  generation_mismatch: "The kernel-primary worker generation cannot be verified.",
  revision_mismatch: "The kernel-primary authority or placement has changed.",
  kernel_unavailable: "The kernel is unavailable.",
  unsupported_version: "Kernel-primary requires protocol 0.3.",
  reset_not_wired: "Kernel-primary Reset is unavailable.",
} as const;

export class PrimaryUnavailable extends Error {
  readonly code = "primary_unavailable";
  constructor(readonly reason: keyof typeof unavailableMessages) {
    super(unavailableMessages[reason]);
    this.name = "PrimaryUnavailable";
  }
}

async function supportedStorage(paths: readonly string[]) {
  if (process.platform !== "linux") return false;
  await processIdentity();
  return hostLocalStorage(paths);
}

function absolutePath(path: string | undefined): path is string {
  return !!path && path.length <= 4096 && isAbsolute(path) && resolve(path) === path && !/[\u0000-\u001f\u007f-\u009f]/.test(path);
}

async function readPrimaryToken(path: string, checkouts: readonly string[], checkStorage: typeof supportedStorage) {
  rejectCheckoutOverlap([path], checkouts);
  const parentPath = dirname(path);
  const parent = await open(parentPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const directory = await parent.stat();
    const descriptorPath = `/proc/self/fd/${parent.fd}`;
    if (directory.uid !== process.geteuid?.() || (directory.mode & 0o022) !== 0 ||
        await realpath(descriptorPath) !== parentPath ||
        !await checkStorage([descriptorPath]).catch(() => false)) throw new PrimaryUnavailable("kernel_configuration_invalid");
    const file = await open(join(descriptorPath, basename(path)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.geteuid?.() || (info.mode & 0o7777) !== 0o600 ||
          (info.size !== 43 && info.size !== 44) || await realpath(`/proc/self/fd/${file.fd}`) !== path) {
        throw new PrimaryUnavailable("kernel_configuration_invalid");
      }
      const buffer = Buffer.alloc(45);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const token = buffer.subarray(0, bytesRead).toString("utf8").replace(/\n$/, "");
      if (!canonicalBytes(token)) throw new PrimaryUnavailable("kernel_configuration_invalid");
      return token;
    } finally { await file.close(); }
  } finally { await parent.close(); }
}

/** Resolve Reset authority before the native handler can acquire the Project lock. */
export class PrimaryRuntime {
  readonly #control?: ControlStore;
  readonly #protectedWorkspaces = new Set<string>();
  readonly #fences = new Map<string, FenceStore>();
  #snapshot: ControlSnapshot = { state: "off" };
  #worker?: Promise<WorkerGeneration | undefined>;
  #gate?: EffectGate;
  readonly #managed = new Map<FenceStore, ManagedPrimary>();

  constructor(private readonly settings: Pick<Settings, "read">, private readonly paths = shadowPaths(process.env.PASEO_HOME),
    private readonly checkStorage = supportedStorage, private readonly resolveResetHost?: ResolveResetHost) {
    if (paths) this.#control = new ControlStore(paths);
  }

  async beforeReset(workspaceId: string, paseo: Api, memberId?: string): Promise<{ agentId: string } | undefined> {
    return this.#withFence(workspaceId, paseo, true, async ({ connection, fence, worker, values, paths }) => {
      if (!primaryActivationEnabled || !memberId || !this.resolveResetHost) throw new PrimaryUnavailable("reset_not_wired");
      const host = await this.resolveResetHost(paseo, workspaceId, memberId);
      if (!host || host.target.workspaceRef !== workspaceId) throw new PrimaryUnavailable("reset_not_wired");
      const { kernelHome, nodeId } = fence.scope;
      const token = await this.#credentials({ ...paths, kernel: kernelHome }, paseo,
        values.binaryPath, values.binarySha256, values.driverTokenPath);
      const driver = new KernelClient({ kernelHome, role: "driver", token, versions: ["0.3"],
        expectedNodeId: nodeId, capabilities: ["lifecycle"] });
      try {
        return await this.#operations(fence, worker).reset(connection, await driver.openV03(), worker, memberId, host);
      } finally { driver.close(); }
    });
  }

  async withTransition<T>(workspaceId: string, paseo: Api,
    work: (planner: PrimaryTransition, connection: KernelV03Connection) => Promise<T>) {
    if (!primaryActivationEnabled) throw new PrimaryUnavailable("reset_not_wired");
    return this.#withFence(workspaceId, paseo, false,
      ({ connection, fence, worker }) => work(this.#operations(fence, worker).transition, connection));
  }

  #operations(fence: FenceStore, worker: WorkerGeneration) {
    let operations = this.#managed.get(fence);
    if (!operations) {
      operations = new ManagedPrimary(fence, this.#gate ??= new EffectGate(Date.now, worker));
      this.#managed.set(fence, operations);
    }
    return operations;
  }

  async #withFence<T>(workspaceId: string, paseo: Api, stableReset: boolean,
    work: (trusted: { connection: KernelV03Connection; fence: FenceStore; worker: WorkerGeneration;
      values: PrimarySettingsValues; paths: ShadowPaths }) => Promise<T>) {
    const settings = await this.settings.read().catch(() => undefined);
    const values = settings?.status === "ready" ? settings.values : undefined;
    const provisioned = settings?.status === "invalid" || (values && Object.keys(values).length > 0);
    const snapshot = this.#snapshot = await this.#control?.refresh(paseo, { readOnly: true }) ?? { state: "off" };
    if (snapshot.state !== "ready" || !this.paths) {
      const fencePresent = this.paths && await readdir(this.paths.control).then(
        names => names.some(name => name.startsWith("fence-")), error => !missing(error),
      );
      if (!provisioned && !fencePresent && this.#protectedWorkspaces.size === 0) return;
      throw new PrimaryUnavailable(snapshot.state === "off" ? "fence_missing" : "fence_untrusted");
    }
    const rows = snapshot.index.enrolments.filter(row => row.workspaceId === workspaceId && (!row.retired || row.primaryFence));
    const row = rows.find(item => item.primaryFence);
    if (!row) {
      if (this.#protectedWorkspaces.has(workspaceId)) throw new PrimaryUnavailable("fence_missing");
      return;
    }
    this.#protectedWorkspaces.add(workspaceId);
    if (rows.length !== 1 || row.retired) throw new PrimaryUnavailable("fence_untrusted");
    if (!values) throw new PrimaryUnavailable("kernel_configuration_invalid");
    const { kernelHome, binaryPath, binarySha256, operatorTokenPath } = values;
    if (!kernelHome) throw new PrimaryUnavailable("kernel_home_not_configured");
    if (!absolutePath(kernelHome)) throw new PrimaryUnavailable("kernel_configuration_invalid");
    try {
      if (await realpath(this.paths.control) !== this.paths.control) throw new Error();
      for (const path of [this.paths.plugin, dirname(this.paths.plugin)]) {
        const parent = await lstat(path);
        if (!parent.isDirectory() || parent.uid !== process.geteuid?.() || (parent.mode & 0o022) !== 0) throw new Error();
      }
    } catch { throw new PrimaryUnavailable("fence_untrusted"); }
    await this.#checkPlatform([this.paths.control]);

    const scope = { installation: snapshot.index.installation, projectRef: row.projectId, swarmId: row.swarmId,
      nodeId: row.nodeId, kernelHome };
    const scopeKey = JSON.stringify(scope);
    let fence = this.#fences.get(scopeKey);
    if (!fence) {
      fence = new FenceStore(this.paths.control, scope, () => this.#snapshot);
      this.#fences.set(scopeKey, fence);
    }
    const record = await lstat(fence.directory).then(() => fence.read().catch(error => {
      throw new PrimaryUnavailable(error instanceof FenceInstallationMismatch ? "installation_mismatch" : "fence_untrusted");
    }), error => {
      throw new PrimaryUnavailable(missing(error) ? "fence_missing" : "fence_untrusted");
    });
    if (stableReset && record.phase !== "stable") throw new PrimaryUnavailable("transition_in_progress");
    if ((stableReset && record.mode !== "kernel_primary") || record.revisions.control > snapshot.index.revision ||
        record.revisions.mode < row.modeRevision || record.revisions.placement < row.placementRevision) {
      throw new PrimaryUnavailable("revision_mismatch");
    }
    const token = await this.#credentials({ ...this.paths, kernel: kernelHome }, paseo, binaryPath, binarySha256, operatorTokenPath);
    const client = new KernelClient({ kernelHome, role: "operator", token, versions: ["0.3"], expectedNodeId: scope.nodeId });
    try {
      const connection = await client.openV03();
      if (connection.session.version !== "0.3") throw new PrimaryUnavailable("unsupported_version");
      if (connection.session.nodeId !== scope.nodeId) throw new PrimaryUnavailable("node_mismatch");
      const authority = await connection.request("swarm.mode.get", { swarm_id: scope.swarmId });
      const current = authority.record;
      if (stableReset && current.transition) throw new PrimaryUnavailable("transition_in_progress");
      if (current.worker_generation < record.revisions.worker) {
        throw new PrimaryUnavailable("generation_mismatch");
      }
      if (stableReset && (current.authority !== "kernel" || current.mode_revision !== record.revisions.mode ||
          current.placement_revision !== record.revisions.placement || current.driver_epoch < record.revisions.driver ||
          authority.policy_revision < record.revisions.policy || authority.lineage_revision < record.revisions.lineage ||
          current.placement?.project_ref !== row.projectId || current.placement.workspace_ref !== row.workspaceId)) {
        throw new PrimaryUnavailable("revision_mismatch");
      }
      if (connection.signal.aborted) throw new PrimaryUnavailable("kernel_unavailable");
      if (this.#snapshot.state !== "ready" || this.#snapshot.index.installation !== snapshot.index.installation ||
          this.#snapshot.index.revision !== snapshot.index.revision) throw new PrimaryUnavailable("revision_mismatch");
      const worker = await this.#workerFor(this.paths.control, snapshot, current.worker_generation);
      return await work({ connection, fence, worker, values, paths: this.paths });
    } catch (error) {
      if (error instanceof PrimaryUnavailable) throw error;
      if (error instanceof KernelNodeMismatch) throw new PrimaryUnavailable("node_mismatch");
      throw new PrimaryUnavailable(error instanceof KernelClientError && error.code === "unsupported_version"
        ? "unsupported_version" : "kernel_unavailable");
    } finally { client.close(); }
  }

  async #workerFor(root: string, snapshot: Extract<ControlSnapshot, { state: "ready" }>, minimum: number) {
    // This worker may reuse its own identity. A fresh worker must advance the
    // kernel's generation so attach cannot be mistaken for someone else's reconnect.
    const allocation = this.#worker ??= WorkerGeneration.start(root, snapshot, minimum + 1);
    const worker = await allocation.catch(() => {
      if (this.#worker === allocation) this.#worker = undefined;
      throw new PrimaryUnavailable("generation_mismatch");
    });
    if (!worker || worker.number < minimum) throw new PrimaryUnavailable("generation_mismatch");
    if (worker.installation !== snapshot.index.installation) throw new PrimaryUnavailable("installation_mismatch");
    return worker;
  }

  async #checkPlatform(paths: readonly string[]) {
    if (!await this.checkStorage(paths).catch(() => false)) throw new PrimaryUnavailable("unsupported_platform");
  }

  async #credentials(paths: ShadowPaths, paseo: Api, path?: string, sha256?: string, tokenPath?: string) {
    if (!absolutePath(path) || !sha256 || !/^[a-f0-9]{64}$/.test(sha256) || !absolutePath(tokenPath)) {
      throw new PrimaryUnavailable("kernel_configuration_invalid");
    }
    try {
      const checkouts = await validateHomes(paths, paseo);
      await privateDirectory(paths.kernel).catch(error => {
        if (missing(error)) throw new PrimaryUnavailable("kernel_unavailable");
        throw error;
      });
      if (await realpath(paths.kernel) !== paths.kernel) throw new PrimaryUnavailable("kernel_configuration_invalid");
      await this.#checkPlatform([paths.kernel]);
      await checkKernelBinary(paths, paseo, { path, sha256 });
      return await readPrimaryToken(tokenPath, checkouts, this.checkStorage);
    } catch (error) {
      if (error instanceof PrimaryUnavailable) throw error;
      throw new PrimaryUnavailable("kernel_configuration_invalid");
    }
  }
}
