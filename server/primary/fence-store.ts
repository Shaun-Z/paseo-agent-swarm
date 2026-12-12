import { createHash } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { KernelV03Connection, KernelV03Result } from "../kernel-client";
import { identifier } from "../kernel-client/handshake";
import { wireV03 } from "../kernel-client/wire-v03";
import type { ControlSnapshot } from "../shadow/control-store";
import { privateDirectory, privateRead, privateWrite, syncDirectory } from "../shadow/private-files";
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
const receipt = z.strictObject({ result: commitResult, authority: modeResult });
const commitRequest = z.strictObject({
  transitionId: wireV03["swarm.mode.commit"].params.shape.transition_id,
  paramsDigest: digest,
});
const common = { revision: number.min(1), scope, mode, revisions };
const record = z.discriminatedUnion("phase", [
  z.strictObject({ ...common, phase: z.literal("stable") }),
  z.strictObject({ ...common, phase: z.literal("requested"), plan }),
  z.strictObject({ ...common, phase: z.literal("blocking"), plan, barrier }),
  z.strictObject({ ...common, phase: z.literal("settling"), plan, barrier, settlement }),
  z.strictObject({ ...common, phase: z.literal("awaiting_receipt"), plan, barrier, settlement, commitRequest: commitRequest.optional() }),
  z.strictObject({ ...common, phase: z.literal("reconciling"), plan, barrier, settlement, commitRequest: commitRequest.optional(), receipt, reconciled: z.array(ref).max(256) }),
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

type LocalUpdate =
  | { phase: "requested"; plan: FencePlan }
  | { phase: "blocking"; barrier: z.input<typeof barrier> }
  | { phase: "settling"; settlement: z.input<typeof settlement> }
  | { phase: "awaiting_receipt"; commitRequest?: z.input<typeof commitRequest> }
  | { phase: "reconciling"; reconciled: string[] }
  | { phase: "cancel_preflight" };

export type FenceRecovery =
  | { state: "blocked"; reason: "unavailable" | "conflict" | "lost_local_records" | "settlement_required" }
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
  return !current.record.transition && transition?.phase === "committed" &&
    transition.operation_id === pending.plan.operationId &&
    (!pending.commitRequest || transition.transition_id === pending.commitRequest.transitionId) &&
    transition.from === (pending.mode === "kernel_primary" ? "kernel" : "native") &&
    transition.to === (pending.plan.target === "kernel_primary" ? "kernel" : "native") &&
    current.record.mode_revision === pending.plan.expected.mode + 1 &&
    current.record.mode_revision === result.mode_revision && current.record.driver_epoch === result.driver_epoch &&
    current.record.driver_epoch > pending.plan.expected.driver &&
    current.record.worker_generation === pending.plan.expected.worker &&
    current.policy_revision === result.policy_revision && current.policy_revision >= pending.plan.expected.policy &&
    current.lineage_revision === result.lineage_revision && current.lineage_revision >= pending.plan.expected.lineage &&
    current.record.placement_revision >= pending.plan.expected.placement && actualMode(current) === pending.plan.target;
}

/** One protected per-Swarm fence. The append-only checkpoints are the durable CAS and high-water evidence. */
export class FenceStore {
  readonly scope: FenceScope;
  readonly directory: string;
  #seen?: { revision: number; digest: string };

  constructor(readonly root: string, expected: FenceScope, private readonly control: () => ControlSnapshot,
    private readonly now = Date.now) {
    this.scope = Object.freeze(scope.parse(expected));
    this.directory = join(root, `fence-${hash(this.scope.swarmId)}`);
  }

  controlRevision() {
    const snapshot = this.control();
    if (snapshot.state !== "ready" || snapshot.index.installation !== this.scope.installation) {
      throw new Error("The local control installation cannot authorize this fence.");
    }
    return snapshot.index.revision;
  }

  async initialize(initialMode: z.input<typeof mode>, baseline: FenceRevisions) {
    if (this.controlRevision() !== baseline.control) throw new Error("The kernel control revision changed.");
    await privateDirectory(this.root);
    await mkdir(this.directory, { mode: 0o700 });
    await syncDirectory(this.root);
    await initializeCompactedIndex(this.directory);
    return this.#publish({ ...this.scopeRecord(1, initialMode, baseline), phase: "stable" }, null);
  }

  async read() {
    this.controlRevision();
    const { top } = await this.#history();
    if (await privateRead(join(this.directory, "current.json"), limit) !== top.bytes) {
      throw new Error("The local fence snapshot is corrupt or rolled back.");
    }
    this.controlRevision();
    return top.value.record;
  }

  async advance(expected: number, update: LocalUpdate) {
    const current = await this.read();
    this.#expectRevision(current, expected);
    const base = this.scopeRecord(expected + 1, current.mode, current.revisions);
    if (update.phase === "requested" && current.phase === "stable") {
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
      return this.#next({ ...base, ...update }, expected);
    }
    if (update.phase === "cancel_preflight" && current.phase === "requested") {
      return this.#next({ ...base, phase: "stable" }, expected);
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
    try { this.controlRevision(); }
    catch { return { state: "blocked", reason: "lost_local_records" }; }
    if (!this.#pinned(connection)) return { state: "blocked", reason: "unavailable" };
    let current: FenceRecord;
    let damaged = false;
    try { current = await this.read(); }
    catch {
      damaged = true;
      try { current = (await this.#history()).top.value.record; }
      catch { return { state: "blocked", reason: "lost_local_records" }; }
    }
    try {
      const authority = await connection.request("swarm.mode.get", { swarm_id: this.scope.swarmId });
      if (current.phase === "stable") {
        if (damaged || !matchesAuthority(authority, current.mode) || authority.record.transition ||
            authority.record.mode_revision !== current.revisions.mode) return { state: "blocked", reason: "conflict" };
        return { state: "stable", record: current };
      }
      if (current.phase !== "awaiting_receipt" && current.phase !== "reconciling") {
        return { state: "blocked", reason: "settlement_required" };
      }
      const found = await connection.request("operation.lookup", { method: "swarm.mode.commit", operation_id: current.plan.operationId });
      if (found.status === "absent") {
        if (damaged || current.phase === "reconciling" || authority.record.mode_revision !== current.plan.expected.mode ||
            this.controlRevision() !== current.plan.expected.control ||
            authority.record.driver_epoch !== current.plan.expected.driver || authority.record.worker_generation !== current.plan.expected.worker ||
            authority.record.placement_revision !== current.plan.expected.placement || authority.policy_revision !== current.plan.expected.policy ||
            authority.lineage_revision !== current.plan.expected.lineage || !matchesAuthority(authority, current.mode)) {
          return { state: "blocked", reason: "conflict" };
        }
        return { state: this.now() < current.plan.approvalExpiresAt ? "resume" : "approval_required", operationId: current.plan.operationId };
      }
      const result = commitResult.safeParse(found.result);
      if (found.params_digest !== (current.commitRequest?.paramsDigest ?? current.plan.paramsDigest) || !result.success || !matchesReceipt(authority, current, result.data)) {
        return { state: "blocked", reason: "conflict" };
      }
      if (current.phase === "reconciling" && !damaged) {
        if (!matchesReceipt(authority, current, current.receipt.result) ||
            JSON.stringify(current.receipt.result) !== JSON.stringify(result.data)) return { state: "blocked", reason: "conflict" };
        return { state: "reconciling", record: current };
      }
      const recovered: Extract<FenceRecord, { phase: "reconciling" }> = {
        ...current, revision: current.revision + 1, phase: "reconciling", receipt: { result: result.data, authority },
        reconciled: current.phase === "reconciling" ? current.reconciled : [],
      };
      await this.#next(recovered, current.revision, damaged);
      return { state: "reconciling", record: recovered };
    } catch {
      return { state: "blocked", reason: "unavailable" };
    }
  }

  async finish(expected: number, connection: KernelV03Connection,
    verify: (record: Readonly<Extract<FenceRecord, { phase: "reconciling" }>>) => Promise<boolean>) {
    const current = await this.read();
    this.#expectRevision(current, expected);
    if (!this.#pinned(connection) || current.phase !== "reconciling" || !await verify(structuredClone(current))) {
      throw new Error("The local fence has not been reconciled.");
    }
    const authority = await connection.request("swarm.mode.get", { swarm_id: this.scope.swarmId });
    if (!matchesReceipt(authority, current, current.receipt.result)) throw new Error("The kernel fence changed.");
    const next = this.scopeRecord(expected + 1, current.plan.target, {
      control: this.controlRevision(), mode: authority.record.mode_revision, driver: authority.record.driver_epoch,
      worker: authority.record.worker_generation, placement: authority.record.placement_revision,
      policy: authority.policy_revision, lineage: authority.lineage_revision,
    });
    return this.#next({ ...next, phase: "stable" }, expected);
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
    const { top } = await this.#history();
    this.#expectRevision(top.value.record, expected);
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

  async #history() {
    await privateDirectory(this.root);
    await privateDirectory(this.directory);
    const names = (await readdir(this.directory)).filter(name => name.endsWith(".checkpoint"))
      .sort((left, right) => Number.parseInt(left) - Number.parseInt(right));
    if (!names.length) throw new Error("The local fence checkpoint is missing.");
    let top: { value: Checkpoint; bytes: string } | undefined;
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
      top = { value, bytes };
    }
    if (!top || this.#seen && names.length < this.#seen.revision) throw new Error("The local fence history was rolled back.");
    this.#seen = { revision: names.length, digest: hash(top.bytes) };
    return { top, entries };
  }
}
