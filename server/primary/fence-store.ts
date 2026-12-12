import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { KernelV03Connection, KernelV03Result } from "../kernel-client";
import { identifier } from "../kernel-client/handshake";
import { wireV03 } from "../kernel-client/wire-v03";
import type { ControlSnapshot, Enrolment } from "../shadow/control-store";
import { missing, privateDirectory, privateRead, privateWrite, syncDirectory } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import { enrolmentBinding, enrolmentDigest, planRowWrite, rowWrite } from "./enrolment";
import { initializeCompactedIndex } from "./journal-retention";

const limit = 2 * 1024 * 1024;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const number = z.int().min(0);
const ref = z.string().min(1).max(512);
const mode = z.enum(["off", "shadow", "kernel_primary"]);
const scope = z.strictObject({
  installation: z.uuid(), projectRef: ref,
  swarmId: z.string().refine(value => identifier(value, "swarm")),
  nodeId: z.string().refine(value => identifier(value, "node")),
  kernelHome: z.string().max(4096).refine(isAbsolute),
});
const revisions = z.strictObject({
  control: number, mode: number, driver: number, worker: number, placement: number, policy: number, lineage: number,
});
const plan = z.strictObject({
  operationId: ref, paramsDigest: digest, target: mode, approvalExpiresAt: number,
  expected: revisions, policyDigest: digest, lineageDigest: digest, differencesDigest: digest,
});
const barrier = z.strictObject({ closedAt: number, deadline: number }).refine(value => value.deadline > value.closedAt);
const disposition = z.strictObject({
  itemRef: ref, kind: ref, disposition: z.enum(["delivered", "abandoned", "left_native", "uncertain", "superseded", "cleaned"]),
});
const settlement = z.strictObject({
  manifestDigest: digest, quiescenceProof: digest, dispositions: z.array(disposition).max(16_384),
});
const modeResult = wireV03["swarm.mode.get"].result;
const commitResult = wireV03["swarm.mode.commit"].result;
const offlineReceipt = z.strictObject({
  handbackId: ref, handbackDigest: digest, consumerOperationId: ref,
  revisions: z.strictObject({ mode: number, driver: number, placement: number, policy: number, lineage: number }),
});
const receipt = z.union([
  z.strictObject({ result: commitResult, authority: modeResult }),
  z.strictObject({ offline: offlineReceipt, authority: modeResult }),
]);
const commitRequest = z.strictObject({
  transitionId: wireV03["swarm.mode.commit"].params.shape.transition_id,
  paramsDigest: digest,
});
/** A hand-back writes the selected native mode if it changed, then releases the row after the stable fence.
 *  A cutover leaves the row unchanged and has no publication. */
const publication = z.strictObject({ select: rowWrite.optional(), release: rowWrite });
// Older checkpoints have no binding. An in-flight one stays closed for explicit recovery.
const common = { revision: number.min(1), scope, mode, revisions, binding: enrolmentBinding.optional() };
const record = z.discriminatedUnion("phase", [
  z.strictObject({ ...common, phase: z.literal("stable"), release: rowWrite.optional() }),
  z.strictObject({ ...common, phase: z.literal("requested"), plan }),
  z.strictObject({ ...common, phase: z.literal("blocking"), plan, barrier }),
  z.strictObject({ ...common, phase: z.literal("settling"), plan, barrier, settlement }),
  z.strictObject({ ...common, phase: z.literal("awaiting_receipt"), plan, barrier, settlement, commitRequest: commitRequest.optional() }),
  z.strictObject({ ...common, phase: z.literal("reconciling"), plan, barrier, settlement, commitRequest: commitRequest.optional(),
    receipt, reconciled: z.array(ref).max(256), publication: publication.optional() }),
]);
const checkpoint = z.strictObject({ previous: z.string().regex(/^[a-f0-9]{64}$/).nullable(), record });

export type FenceScope = z.infer<typeof scope>;
export type FenceRecord = z.infer<typeof record>;
export type FenceRevisions = z.infer<typeof revisions>;
export type FencePlan = z.infer<typeof plan>;
export class FenceInstallationMismatch extends Error {}
type Checkpoint = z.infer<typeof checkpoint>;
type ModeResult = KernelV03Result<"swarm.mode.get">;
type CommitResult = KernelV03Result<"swarm.mode.commit">;
type PendingReceipt = Extract<FenceRecord, { phase: "awaiting_receipt" | "reconciling" }>;
type Reconciling = Extract<FenceRecord, { phase: "reconciling" }>;
type VerifyMirror = (record: Readonly<Reconciling>) => Promise<boolean>;
export type OfflineReceipt = z.infer<typeof offlineReceipt>;

type LocalUpdate =
  | { phase: "requested"; plan: FencePlan; operatorId: string }
  | { phase: "blocking"; barrier: z.input<typeof barrier> }
  | { phase: "settling"; settlement: z.input<typeof settlement> }
  | { phase: "awaiting_receipt"; commitRequest?: z.input<typeof commitRequest> }
  | { phase: "reconciling"; reconciled: string[] }
  /** Past "requested", the caller has proved that no begin can commit or that the transition was aborted. */
  | { phase: "cancel_preflight"; operatorId: string; closed?: true; workspaceId?: string }
  | { phase: "released" };

export type FenceRecovery =
  | { state: "blocked"; reason: "unavailable" | "conflict" | "lost_local_records" | "settlement_required" |
      "binding_missing" | "fence_changed" | "foreign_operator" | "offline_receipt_required" }
  | { state: "stable"; record: Extract<FenceRecord, { phase: "stable" }> }
  | { state: "resume" | "approval_required"; operationId: string }
  | { state: "reconciling"; record: Extract<FenceRecord, { phase: "reconciling" }> };

function actualMode(current: ModeResult) {
  return current.record.authority === "kernel" ? "kernel_primary" : current.record.native_mode;
}

function matchesAuthority(current: ModeResult, local: FenceRecord["mode"]) {
  return (current.record.authority === "kernel") === (local === "kernel_primary");
}

function matchesReceipt(current: ModeResult, pending: PendingReceipt, result: CommitResult) {
  const transition = current.last_transition;
  const { expected, target } = pending.plan;
  const native = target !== "kernel_primary";
  const { record } = current;
  return !record.transition && transition?.phase === "committed" &&
    transition.operation_id === pending.plan.operationId &&
    (!pending.commitRequest || transition.transition_id === pending.commitRequest.transitionId) &&
    transition.from === (pending.mode === "kernel_primary" ? "kernel" : "native") &&
    transition.to === (native ? "native" : "kernel") &&
    record.mode_revision === expected.mode + 1 && record.mode_revision === result.mode_revision &&
    record.driver_epoch === result.driver_epoch && record.driver_epoch > expected.driver &&
    // A drain may attach a newer worker. A cutover has no attachment.
    (native ? record.worker_generation >= expected.worker : record.worker_generation === expected.worker) &&
    record.placement_revision === expected.placement + (native ? 0 : 1) &&
    current.policy_revision === result.policy_revision && current.policy_revision >= expected.policy &&
    current.lineage_revision === result.lineage_revision && current.lineage_revision >= expected.lineage &&
    (!native || (result.handback_digest !== undefined && result.handback_id !== undefined)) && actualMode(current) === target;
}

/** The kernel records no transition for an offline downgrade, so match the consumed record's revisions exactly. */
function matchesOffline(current: ModeResult, pending: PendingReceipt, { revisions }: OfflineReceipt) {
  const { expected, target } = pending.plan;
  const { record } = current;
  return !record.transition && target !== "kernel_primary" && !pending.commitRequest && actualMode(current) === target &&
    record.mode_revision === expected.mode + 1 && record.mode_revision === revisions.mode &&
    record.driver_epoch === expected.driver + 1 && record.driver_epoch === revisions.driver &&
    record.placement_revision === expected.placement && record.placement_revision === revisions.placement &&
    record.worker_generation === expected.worker &&
    current.policy_revision === expected.policy && current.policy_revision === revisions.policy &&
    current.lineage_revision === revisions.lineage && current.lineage_revision >= expected.lineage;
}

const matchesSaved = (current: ModeResult, pending: Reconciling) => "offline" in pending.receipt
  ? matchesOffline(current, pending, pending.receipt.offline) : matchesReceipt(current, pending, pending.receipt.result);

/** Only this workflow clears the flag, so a later unprotected revision of the row proves the release landed. */
function hasReleased(record: FenceRecord, row: Readonly<Enrolment>) {
  return record.phase === "stable" && record.release !== undefined && row.key === record.binding?.key &&
    !row.primaryFence && row.modeRevision >= record.release.modeRevision;
}

/** One protected per-Swarm fence. The append-only checkpoints are the durable CAS and high-water evidence. */
export class FenceStore {
  readonly scope: FenceScope;
  readonly directory: string;
  #seen?: { revision: number; digest: string };
  #controlFloor = 0;

  /** `witness` refreshes the snapshot that `control` returns. Omit it only when `control` is always current. */
  constructor(readonly root: string, expected: FenceScope, private readonly control: () => ControlSnapshot,
    private readonly now = Date.now, private readonly witness: () => Promise<unknown> = async () => {}) {
    this.scope = Object.freeze(scope.parse(expected));
    this.directory = join(root, `fence-${hash(this.scope.swarmId)}`);
  }

  #index() {
    const snapshot = this.control();
    if (snapshot.state !== "ready" || snapshot.index.installation !== this.scope.installation) {
      throw new Error("The local control installation cannot authorize this fence.");
    }
    if (snapshot.index.revision < this.#controlFloor) throw new EffectsBlocked("fence_changed");
    this.#controlFloor = snapshot.index.revision;
    return snapshot.index;
  }

  controlRevision() { return this.#index().revision; }

  /** The protected row for this fence, from the latest witnessed index. */
  async enrolment() {
    await this.witness();
    return { index: this.#index(), row: this.#protectedRow() };
  }

  released(record: FenceRecord) {
    const row = this.#index().enrolments.find(item => item.key === record.binding?.key);
    return row !== undefined && hasReleased(record, row);
  }

  #protectedRow() {
    const row = this.#index().enrolments.find(item => item.swarmId === this.scope.swarmId);
    if (!row?.primaryFence || row.retired || row.projectId !== this.scope.projectRef || row.nodeId !== this.scope.nodeId) {
      throw new EffectsBlocked("fence_changed");
    }
    return row;
  }

  /** Unrelated rows may advance the index. This Swarm's own row must be the reviewed one or a predeclared successor. */
  #checkRow(record: FenceRecord) {
    const { installation, revision, enrolments } = this.#index();
    const { binding } = record;
    if (revision < Math.max(record.revisions.control, "plan" in record ? record.plan.expected.control : 0)) {
      throw new EffectsBlocked("fence_changed");
    }
    if (!binding) {
      if (record.phase !== "stable") throw new EffectsBlocked("binding_missing");
      return;
    }
    const row = enrolments.find(item => item.key === binding.key);
    if (!row) throw new EffectsBlocked("fence_changed");
    const current = enrolmentDigest(installation, row);
    if (current !== binding.digest && !hasReleased(record, row) &&
        !(record.phase === "reconciling" && record.publication?.select?.to === current)) throw new EffectsBlocked("fence_changed");
  }

  /** Publish the first stable checkpoint. A retry may finish one that was interrupted before any other record. */
  async initialize(initialMode: z.input<typeof mode>, baseline: FenceRevisions) {
    if (this.controlRevision() !== baseline.control) throw new Error("The kernel control revision changed.");
    await privateDirectory(this.root);
    const existing = await mkdir(this.directory, { mode: 0o700 }).then(() => false, error => {
      if (error.code !== "EEXIST") throw error;
      return true;
    });
    if (existing) {
      await privateDirectory(this.directory);
      if ((await readdir(this.directory)).some(name => name !== "settled-effects-v1" && !name.endsWith(".tmp"))) {
        throw new Error("The local fence already has records.");
      }
    }
    await syncDirectory(this.root);
    await initializeCompactedIndex(this.directory);
    return this.#publish({ ...this.scopeRecord(1, initialMode, baseline), phase: "stable" }, null);
  }

  /** Read the checkpoint without accepting the current row. Use `read` before any phase change or effect. */
  async inspect() {
    this.controlRevision();
    const { top } = await this.#history();
    if (await privateRead(join(this.directory, "current.json"), limit) !== top.bytes) {
      throw new Error("The local fence snapshot is corrupt or rolled back.");
    }
    this.controlRevision();
    return top.value.record;
  }

  async read() {
    await this.witness();
    const record = await this.inspect();
    this.#checkRow(record);
    return record;
  }

  async advance(expected: number, update: LocalUpdate) {
    const current = await this.read();
    this.#expectRevision(current, expected);
    const base = { ...this.scopeRecord(expected + 1, current.mode, current.revisions), ...(current.binding && { binding: current.binding }) };
    if (update.phase === "requested" && current.phase === "stable" && !current.release) {
      const reviewed = update.plan.expected;
      const stable = current.revisions;
      // The control revision can advance for another Swarm. Attach and lifecycle work
      // can advance this Swarm's counters. A plan must match the live revisions and
      // preserve the stable fence's floors.
      if (reviewed.control !== this.controlRevision() || reviewed.control < stable.control ||
          reviewed.mode !== stable.mode || reviewed.placement !== stable.placement ||
          reviewed.driver < stable.driver || reviewed.worker < stable.worker ||
          reviewed.policy < stable.policy || reviewed.lineage < stable.lineage ||
          update.plan.target === current.mode || update.plan.approvalExpiresAt <= this.now()) {
        throw new Error("The fence plan does not match the stable record.");
      }
      const { entries } = await this.#history();
      if (entries.some(entry => "plan" in entry.record && entry.record.plan.operationId === update.plan.operationId)) {
        throw new Error("The fence operation was already used.");
      }
      const row = this.#protectedRow();
      const { plan, phase, operatorId } = update;
      const binding = { version: 1 as const, key: row.key, operatorId, digest: enrolmentDigest(this.scope.installation, row) };
      // The kernel does not track a local Off/Shadow selection made since the last hand-back.
      return this.#next({ ...base, mode: current.mode === "kernel_primary" ? current.mode : row.mode, phase, plan, binding }, expected);
    }
    if (update.phase === "cancel_preflight" && current.phase !== "reconciling" &&
        (current.phase === "requested" || update.closed) && !(current.phase === "stable" && current.release)) {
      if (current.mode === "kernel_primary") return this.#next({ ...base, phase: "stable" }, expected);
      const row = this.#protectedRow();
      const { write: release } = planRowWrite(this.scope.installation, row, {
        primaryFence: false, ...(update.workspaceId && { workspaceId: update.workspaceId }),
      });
      const binding = { version: 1 as const, key: row.key, operatorId: update.operatorId, digest: release.from };
      return this.#next({ ...base, phase: "stable", binding, release }, expected);
    }
    if (update.phase === "released" && current.phase === "stable") {
      if (!this.released(current)) throw new EffectsBlocked("release_pending");
      return this.#next({ ...this.scopeRecord(expected + 1, current.mode, current.revisions), phase: "stable" }, expected);
    }
    if (update.phase === "blocking" && current.phase === "requested" && this.now() < current.plan.approvalExpiresAt &&
        update.barrier.deadline <= current.plan.approvalExpiresAt) {
      return this.#next({ ...base, plan: current.plan, ...update }, expected);
    }
    if (update.phase === "settling" && current.phase === "blocking") {
      return this.#next({ ...current, ...base, ...update }, expected);
    }
    if (update.phase === "awaiting_receipt" && current.phase === "settling") {
      return this.#next({ ...current, ...base, ...update }, expected);
    }
    if (update.phase === "reconciling" && current.phase === "reconciling" &&
        current.reconciled.every(item => update.reconciled.includes(item))) {
      return this.#next({ ...current, ...base, ...update }, expected);
    }
    throw new Error("The fence cannot advance from its current phase.");
  }

  async recover(connection: KernelV03Connection): Promise<FenceRecovery> {
    const blocked = (reason: Extract<FenceRecovery, { state: "blocked" }>["reason"]) => ({ state: "blocked", reason } as const);
    try {
      await this.witness();
      this.controlRevision();
    } catch { return blocked("lost_local_records"); }
    if (!this.#pinned(connection)) return blocked("unavailable");
    let current: FenceRecord;
    let damaged = false;
    try { current = await this.inspect(); }
    catch {
      try {
        current = (await this.#history()).top.value.record;
        damaged = !await this.#finishSnapshot();
      } catch { return blocked("lost_local_records"); }
    }
    try { this.#checkRow(current); }
    catch (error) { return blocked(error instanceof EffectsBlocked && error.reason === "binding_missing" ? "binding_missing" : "fence_changed"); }
    // The kernel answers an operation lookup only for the principal that sent it.
    if (current.phase !== "stable" && current.binding?.operatorId !== connection.session.principal.id) return blocked("foreign_operator");
    try {
      const authority = await connection.request("swarm.mode.get", { swarm_id: this.scope.swarmId });
      if (current.phase === "stable") {
        if (damaged || !matchesAuthority(authority, current.mode) || authority.record.transition ||
            authority.record.mode_revision !== current.revisions.mode) return blocked("conflict");
        return { state: "stable", record: current };
      }
      if (current.phase !== "awaiting_receipt" && current.phase !== "reconciling") return blocked("settlement_required");
      if (current.phase === "reconciling" && "offline" in current.receipt) {
        return !damaged && matchesSaved(authority, current) ? { state: "reconciling", record: current } : blocked("conflict");
      }
      if (current.plan.target !== "kernel_primary" && !current.commitRequest) return blocked("offline_receipt_required");
      const found = await connection.request("operation.lookup", { method: "swarm.mode.commit", operation_id: current.plan.operationId });
      if (found.status === "absent") {
        if (damaged || current.phase === "reconciling" || !await this.#canResume(connection, authority, current)) return blocked("conflict");
        return { state: this.now() < current.plan.approvalExpiresAt ? "resume" : "approval_required", operationId: current.plan.operationId };
      }
      const result = commitResult.safeParse(found.result);
      if (found.params_digest !== (current.commitRequest?.paramsDigest ?? current.plan.paramsDigest) || !result.success ||
          !matchesReceipt(authority, current, result.data)) {
        return blocked("conflict");
      }
      if (current.phase === "reconciling" && !damaged) {
        return matchesSaved(authority, current) && "result" in current.receipt &&
          JSON.stringify(current.receipt.result) === JSON.stringify(result.data) ? { state: "reconciling", record: current } : blocked("conflict");
      }
      const recovered: Reconciling = {
        ...current, revision: current.revision + 1, phase: "reconciling", receipt: { result: result.data, authority },
        reconciled: current.phase === "reconciling" ? current.reconciled : [],
      };
      await this.#next(recovered, current.revision, damaged);
      return { state: "reconciling", record: recovered };
    } catch (error) {
      return blocked(error instanceof EffectsBlocked ? "fence_changed" : "unavailable");
    }
  }

  /** A drain may raise the driver, worker, policy and lineage. Everything that identifies the switch stays exact. */
  async #canResume(connection: KernelV03Connection, authority: ModeResult, current: PendingReceipt) {
    const { expected, operationId, policyDigest, target } = current.plan;
    const { record } = authority;
    if (record.mode_revision !== expected.mode || record.placement_revision !== expected.placement ||
        !matchesAuthority(authority, current.mode)) return false;
    if (target === "kernel_primary") {
      return record.driver_epoch === expected.driver && record.worker_generation === expected.worker &&
        authority.policy_revision === expected.policy && authority.lineage_revision === expected.lineage;
    }
    if (record.driver_epoch < expected.driver || record.worker_generation < expected.worker ||
        authority.policy_revision < expected.policy || authority.lineage_revision < expected.lineage ||
        record.transition?.phase !== "draining_out" || record.transition.operation_id !== operationId ||
        record.transition.transition_id !== current.commitRequest?.transitionId) return false;
    const begun = await connection.request("operation.lookup", { method: "swarm.mode.begin", operation_id: operationId });
    const begin = begun.status === "committed" ? wireV03["swarm.mode.begin"].result.safeParse(begun.result) : undefined;
    if (!begin?.success || begin.data.transition_id !== record.transition.transition_id ||
        begin.data.manifest_digest !== current.settlement.manifestDigest) return false;
    return (await connection.request("policy.get", { swarm_id: this.scope.swarmId })).digest === policyDigest;
  }

  /** Save evidence from the pinned CLI only after the restarted kernel reports the same result. */
  async acceptOffline(expected: number, connection: KernelV03Connection, offline: OfflineReceipt) {
    const current = await this.read();
    this.#expectRevision(current, expected);
    if (!this.#pinned(connection) || current.phase !== "awaiting_receipt") throw new EffectsBlocked("fence_changed");
    const authority = await connection.request("swarm.mode.get", { swarm_id: this.scope.swarmId });
    if (!matchesOffline(authority, current, offline)) throw new EffectsBlocked("authority_changed");
    const next: Reconciling = { ...current, revision: expected + 1, phase: "reconciling", receipt: { offline, authority }, reconciled: [] };
    await this.#next(next, expected);
    return next;
  }

  async #verified(expected: number, connection: KernelV03Connection, verify: VerifyMirror) {
    const current = await this.read();
    this.#expectRevision(current, expected);
    if (!this.#pinned(connection) || current.phase !== "reconciling" || !await verify(structuredClone(current))) {
      throw new Error("The local fence has not been reconciled.");
    }
    const authority = await connection.request("swarm.mode.get", { swarm_id: this.scope.swarmId });
    if (!matchesSaved(authority, current)) throw new Error("The kernel fence changed.");
    if (current.plan.target !== "kernel_primary" && "result" in current.receipt &&
        !await this.#matchesHandback(connection, current, current.receipt.result)) throw new EffectsBlocked("handback_mismatch");
    return { current, authority };
  }

  async #matchesHandback(connection: KernelV03Connection, { plan, commitRequest }: Reconciling, result: CommitResult) {
    if (!result.handback_id) return false;
    const page = await connection.request("swarm.handback.get", {
      swarm_id: this.scope.swarmId, handback_id: result.handback_id, part: "header",
    });
    if (!("header" in page)) return false;
    const { header } = page;
    const { revisions } = header;
    return page.handback_digest === result.handback_digest && header.handback_digest === result.handback_digest &&
      header.handback_id === result.handback_id && header.swarm_id === this.scope.swarmId && header.node_id === this.scope.nodeId &&
      !header.offline && header.transition_id === commitRequest?.transitionId &&
      revisions.mode_revision.before === plan.expected.mode && revisions.mode_revision.after === result.mode_revision &&
      revisions.placement_revision.before === plan.expected.placement && revisions.placement_revision.after === plan.expected.placement &&
      revisions.policy_revision.after === result.policy_revision && revisions.lineage_revision.after === result.lineage_revision &&
      revisions.driver_epoch.after === result.driver_epoch;
  }

  /** Declare every row write a hand-back will make before the first one. */
  async declarePublication(expected: number, connection: KernelV03Connection, verify: VerifyMirror) {
    const { current } = await this.#verified(expected, connection, verify);
    const { target } = current.plan;
    if (current.publication || target === "kernel_primary") throw new EffectsBlocked("publication_changed");
    const row = this.#protectedRow();
    const selected = row.mode === target ? undefined : planRowWrite(this.scope.installation, row, { mode: target });
    const { write: release } = planRowWrite(this.scope.installation, selected?.next ?? row, { primaryFence: false, closeWindow: true });
    const next: Reconciling = { ...current, revision: expected + 1,
      publication: { ...(selected && { select: selected.write }), release } };
    await this.#next(next, expected);
    return next;
  }

  async finish(expected: number, connection: KernelV03Connection, verify: VerifyMirror) {
    const { current, authority } = await this.#verified(expected, connection, verify);
    const { binding, plan, publication } = current;
    if (!binding || (plan.target !== "kernel_primary" && !publication)) throw new EffectsBlocked("publication_missing");
    await this.witness();
    if (publication && enrolmentDigest(this.scope.installation, this.#protectedRow()) !== publication.release.from) {
      throw new EffectsBlocked("publication_pending");
    }
    const next = this.scopeRecord(expected + 1, plan.target, {
      control: this.controlRevision(), mode: authority.record.mode_revision, driver: authority.record.driver_epoch,
      worker: authority.record.worker_generation, placement: authority.record.placement_revision,
      policy: authority.policy_revision, lineage: authority.lineage_revision,
    });
    return this.#next({ ...next, phase: "stable",
      ...(publication ? { binding: { ...binding, digest: publication.release.from }, release: publication.release } : { binding }),
    }, expected);
  }

  /** Record the kernel process that may receive a begin. Returns false if an earlier attempt already did. */
  async recordBegin(operationId: string, instanceId: string) {
    await privateDirectory(this.directory);
    return privateWrite(this.#beginPath(operationId, instanceId), JSON.stringify({ operationId, instanceId }), false).then(() => true, error => {
      if (error.code !== "EEXIST") throw error;
      return false;
    });
  }

  /** Forget an attempt only after the kernel definitely refused it. */
  async forgetBegin(operationId: string, instanceId: string) {
    await unlink(this.#beginPath(operationId, instanceId));
    await syncDirectory(this.directory);
  }

  async mayHaveBegun(operationId: string, instanceId: string) {
    return lstat(this.#beginPath(operationId, instanceId)).then(() => true, error => {
      if (missing(error)) return false;
      throw error;
    });
  }

  #beginPath(operationId: string, instanceId: string) {
    return join(this.directory, `begin-${hash(JSON.stringify([operationId, instanceId]))}.json`);
  }

  private scopeRecord(revision: number, mode: FenceRecord["mode"], revisions: FenceRevisions) {
    return { revision, scope: this.scope, mode, revisions };
  }

  #pinned(connection: KernelV03Connection) {
    return !connection.signal.aborted && connection.session.version === "0.3" &&
      connection.session.nodeId === this.scope.nodeId && connection.kernelHome === this.scope.kernelHome &&
      connection.session.principal.kind === "operator";
  }

  #expectRevision(value: FenceRecord, expected: number) {
    if (value.revision !== expected) throw new Error("The local fence revision changed.");
  }

  async #next(value: FenceRecord, expected: number, repair = false) {
    await this.witness();
    const { top } = await this.#history();
    this.#expectRevision(top.value.record, expected);
    this.#checkRow(top.value.record);
    if (!repair && await privateRead(join(this.directory, "current.json"), limit) !== top.bytes) {
      throw new Error("The local fence snapshot changed.");
    }
    return this.#publish(value, hash(top.bytes));
  }

  async #publish(value: FenceRecord, previous: string | null) {
    this.controlRevision();
    const bytes = JSON.stringify(checkpoint.parse({ previous, record: value }));
    if (Buffer.byteLength(bytes) > limit) throw new Error("The local fence checkpoint is too large.");
    await privateWrite(join(this.directory, `${value.revision}.checkpoint`), bytes, false);
    if (!this.#seen || this.#seen.revision < value.revision) this.#seen = { revision: value.revision, digest: hash(bytes) };
    // A successor is allowed only after the current snapshot matches the latest checkpoint.
    await privateWrite(join(this.directory, "current.json"), bytes, value.revision !== 1);
    return value;
  }

  /** A crash between the two writes of one publication leaves the previous snapshot, or none for the first. */
  async #finishSnapshot() {
    const { top, previous } = await this.#history();
    const path = join(this.directory, "current.json");
    const saved = await privateRead(path, limit).catch(error => { if (missing(error)) return undefined; throw error; });
    if (saved !== previous) return false;
    await privateWrite(path, top.bytes, true);
    return true;
  }

  async #history() {
    await privateDirectory(this.root);
    await privateDirectory(this.directory);
    const names = (await readdir(this.directory)).filter(name => name.endsWith(".checkpoint"))
      .sort((left, right) => Number.parseInt(left) - Number.parseInt(right));
    if (!names.length) throw new Error("The local fence checkpoint is missing.");
    let top: { value: Checkpoint; bytes: string } | undefined;
    let previous: string | undefined;
    const entries: Checkpoint[] = [];
    for (const [index, name] of names.entries()) {
      const expected = index + 1;
      if (name !== `${expected}.checkpoint`) throw new Error("The local fence checkpoint sequence is broken.");
      const bytes = await privateRead(join(this.directory, name), limit);
      const value = checkpoint.parse(JSON.parse(bytes));
      if (value.record.scope.installation !== this.scope.installation) {
        throw new FenceInstallationMismatch("The local fence belongs to a different installation.");
      }
      if (value.record.revision !== expected || JSON.stringify(value.record.scope) !== JSON.stringify(this.scope) ||
          value.previous !== (top ? hash(top.bytes) : null) ||
          this.#seen?.revision === expected && this.#seen.digest !== hash(bytes)) {
        throw new Error("The local fence history was replaced.");
      }
      entries.push(value);
      previous = top?.bytes;
      top = { value, bytes };
    }
    if (!top || this.#seen && names.length < this.#seen.revision) throw new Error("The local fence history was rolled back.");
    this.#seen = { revision: names.length, digest: hash(top.bytes) };
    return { top, previous, entries };
  }
}
