import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { clearTimeout, setTimeout } from "node:timers";
import { randomUUID } from "node:crypto";
import { projectImportText } from "../project-files";
import { createProtectedPaths, type DescriptorPaths } from "../guarded-files";
import { ControlStore, isShadowed } from "./control-store";
import { KernelAccess } from "./kernel";
import { ObserverQueue } from "./observer";
import type { Enrolment, NativeScope } from "./control-store";
import type { ObservationData, Operation, Outcome } from "./observer";
import { digest } from "./policy";
import { shadowPaths } from "./paths";

type Api = PluginHandlerContext["paseo"];
let runtime: ShadowRuntime | undefined;

export class ShadowRuntime {
  readonly control: ControlStore;
  readonly kernel: KernelAccess;
  readonly observer: ObserverQueue;
  readonly protection: ReturnType<typeof createProtectedPaths>;
  readonly #stopping = new AbortController();
  readonly stopping = this.#stopping.signal;
  #timer?: NodeJS.Timeout;
  #closed = false;
  #paseo?: Api;
  #placementWrites = new Map<string, Promise<void>>();
  #placementMutations = new Map<string, symbol>();

  constructor(paths: NonNullable<ReturnType<typeof shadowPaths>>, private readonly maintain?: (runtime: ShadowRuntime, paseo: Api) => Promise<void>, adapter?: DescriptorPaths) {
    this.protection = createProtectedPaths(paths, adapter);
    this.control = new ControlStore(paths, () => this.protection.activate());
    this.kernel = new KernelAccess(paths);
    this.observer = new ObserverQueue(this.control, this.kernel, undefined, undefined, item => this.#verifyBaseline(item));
  }

  async #verifyBaseline(item: Enrolment): Promise<boolean | "pending"> {
    if (this.#placementMutations.has(item.key) || this.#placementWrites.has(item.key)) return "pending";
    // The worker rechecks the current index before submitting and retries with the updated placement.
    if (this.control.enrolment(item.key) !== item) return true;
    if (!item.appliedSourceDigest) return true;
    const paseo = this.#paseo;
    if (!paseo) return false;
    try {
      const workspace = await paseo.workspaces.ref(item.workspaceId).refresh();
      if (this.#placementMutations.has(item.key) || this.#placementWrites.has(item.key)) return "pending";
      if (this.control.enrolment(item.key) !== item) return true;
      if (!workspace || workspace.archivingAt || workspace.projectId !== item.projectId) return false;
      const source = await projectImportText(workspace.projectRootPath, item.definition);
      if (source !== null && digest(source) === item.appliedSourceDigest) return true;
      if (this.control.enrolment(item.key) !== item) return true;
      if (this.#placementMutations.has(item.key) || this.#placementWrites.has(item.key)) return "pending";
      observedDefinitionChange(paseo, item, "other");
      return false;
    } catch { return false; }
  }

  async duringPlacement<T>(key: string, work: () => Promise<T>): Promise<T> {
    const mutation = Symbol();
    this.#placementMutations.set(key, mutation);
    try { return await work(); }
    finally {
      if (this.#placementMutations.get(key) === mutation) this.#placementMutations.delete(key);
    }
  }

  queuePlacementWrite(key: string, work: () => Promise<void>) {
    const previous = this.#placementWrites.get(key) ?? Promise.resolve();
    const write = previous.then(work).finally(() => {
      if (this.#placementWrites.get(key) === write) this.#placementWrites.delete(key);
    });
    this.#placementWrites.set(key, write);
    return write;
  }

  /** Start refreshing local control metadata away from native handlers. */
  observeHost(paseo: Api) {
    this.#paseo ??= paseo;
    if (this.#closed || this.#timer || !this.protection.supported) return;
    const tick = () => {
      void this.control.refresh(paseo).then(async () => {
        await this.observer.restore();
        await this.maintain?.(this, paseo);
      }).catch(() => {}).finally(() => {
        if (!this.#closed) this.#timer = (setTimeout(tick, 15_000) as unknown as NodeJS.Timeout).unref();
      });
    };
    this.#timer = (setTimeout(tick, 0) as unknown as NodeJS.Timeout).unref();
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopping.abort();
    if (this.#timer) clearTimeout(this.#timer);
    this.kernel.close();
    this.protection.close();
    await this.observer.close();
  }
}

export function startShadowRuntime(maintain?: (runtime: ShadowRuntime, paseo: Api) => Promise<void>, adapter?: DescriptorPaths) {
  const paths = shadowPaths(process.env.PASEO_HOME);
  const started = paths && new ShadowRuntime(paths, maintain, adapter);
  runtime = started;
  return async () => {
    if (runtime === started) runtime = undefined;
    await started?.close();
  };
}

export function shadowRuntime(paseo: Api) {
  runtime?.observeHost(paseo);
  return runtime;
}

export function observeNative(paseo: Api, scope: NativeScope, operation: Operation) {
  return shadowRuntime(paseo)?.observer.attempt(scope, operation);
}

export function nativeOutcome(paseo: Api, scope: NativeScope, operation: Operation, outcome: Outcome, data: ObservationData) {
  observeNative(paseo, scope, operation)?.("outcome", outcome, data);
}

export function knownPlacement(paseo: Api, projectId: string, file: string) {
  const control = shadowRuntime(paseo)?.control;
  const snapshot = control?.snapshot();
  const record = snapshot?.state === "ready" ? snapshot.index.enrolments.find(item => !item.retired && item.projectId === projectId && item.definition === file) : undefined;
  return record && control?.nativePlacement(record);
}

export function observedPlacementMutation<T>(paseo: Api, enrolment: Enrolment | undefined, work: () => Promise<T>) {
  const shadow = enrolment?.mode === "shadow" ? shadowRuntime(paseo) : undefined;
  return shadow && enrolment ? shadow.duringPlacement(enrolment.key, work) : work();
}

export function updateObservedPlacement(paseo: Api, projectId: string, file: string, teamId: string, workspaceId?: string,
  source?: { before: string; after: string }) {
  const shadow = shadowRuntime(paseo);
  const known = knownPlacement(paseo, projectId, file);
  if (!shadow || !known || known.teamId !== teamId || workspaceId === known.workspaceId) return;
  const write = shadow.queuePlacementWrite(known.key, async () => {
    const snapshot = shadow.control.snapshot();
    if (snapshot.state !== "ready") return;
    await shadow.control.update(paseo, snapshot.index.revision, { id: randomUUID(), action: workspaceId ? "placement_observed" : "placement_retired" }, next => {
      const record = next.enrolments.find(item => item.key === known.key);
      if (!record || record.retired || record.primaryFence) throw new Error("The Swarm placement changed.");
      record.placementRevision++;
      if (workspaceId) {
        record.workspaceId = workspaceId;
        if (source && record.appliedSourceDigest === source.before) record.appliedSourceDigest = source.after;
      }
      else record.retired = true;
    }).catch(() => { shadow.observer.gap(known, "placement_update_failed"); });
  });
  if (workspaceId) shadow.control.moving(known.key, workspaceId, write);
}

export function observedDefinitionChange(paseo: Api, scope: NativeScope, source: "load" | "git_import" | "promotion" | "migration" | "destroy" | "other",
  policyDigest?: string) {
  const shadow = shadowRuntime(paseo), item = shadow?.control.enrolled(scope);
  if (!shadow || !item || !isShadowed(item) || !item.baselineTrusted || (policyDigest !== undefined && item.baselineDigest === policyDigest)) return;
  shadow.observer.fact(scope, "definition_drift", { source, provenance: "observed", policy_revision: item.baselineRevision });
  shadow.observer.distrust(item);
  (setTimeout(() => {
    const snapshot = shadow.control.snapshot();
    if (snapshot.state !== "ready") return;
    void shadow.control.update(paseo, snapshot.index.revision, { id: randomUUID(), action: "definition_drift" }, next => {
      const record = next.enrolments.find(row => row.key === item.key);
      if (record && record.baselineRevision === item.baselineRevision) record.baselineTrusted = false;
    }).catch(() => { shadow.observer.gap(scope, "definition_update_failed"); });
  }, 0) as unknown as NodeJS.Timeout).unref();
}

export type NativeObservation = NonNullable<ReturnType<typeof observeNative>>;
export async function observedEffect<T>(observe: NativeObservation | undefined, data: ObservationData, work: () => Promise<T>,
  result?: (value: T) => ObservationData): Promise<T> {
  if (!observe) return work();
  observe("submit", "allow", data);
  try {
    const value = await work();
    observe("outcome", "allow", result?.(value) ?? data);
    return value;
  } catch (error) {
    observe("outcome", "error", data);
    throw error;
  }
}
