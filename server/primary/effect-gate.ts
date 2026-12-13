import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { missing, privateDirectory, privateRead, privateWrite } from "../shadow/private-files";
import { EffectsBlocked, type DriverAttachment, type DriverLease } from "./attachment";
import type { DrainPermit } from "./drain-permit";
import type { FenceStore } from "./fence-store";
import { assertReleaseQuiesced, finishEffectRelease, hasReleaseReceipt, processEnded, processIdentity, processRecord, releaseRecoveryTarget, type ApprovedRelease } from "./effect-release";
import type { WorkerGeneration } from "./generation";
import { hasCompactedOperation } from "./journal-retention";

const ref = z.string().min(1).max(512);
const number = z.int().min(0);
const claimRecord = z.strictObject({
  kind: z.enum(["delivery", "intent"]), claimId: ref, leaseEpoch: number.min(1), operationId: ref, requestKey: ref,
  nativeHandle: ref, expectedBinding: ref, expiresAt: number, fenceRevision: number,
  controlRevision: number, placementRevision: number,
  kernelOperation: z.strictObject({
    method: z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/),
    paramsDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  }).optional(),
  /** The kernel's message behind a delivery. Its state cannot be read by delivery ID. */
  message: z.strictObject({ origin_node: ref, origin_seq: number.min(1) }).optional(),
});
const marker = claimRecord.extend({
  status: z.literal("may_have_run"), journalId: z.uuid(), swarmId: ref, workerGeneration: number.min(1),
  driverEpoch: number, modeRevision: number, startedAt: number, principalId: ref.optional(),
  /** Who made the call. While no kernel can replace a worker, only the end of its process proves that the call is over. */
  process: processRecord.optional(),
});
const resultRecord = z.strictObject({
  outcome: z.enum(["accepted", "refused", "not_attempted", "unknown"]), evidence: ref.optional(),
});

export type NativeClaim = Readonly<z.infer<typeof claimRecord>>;
export type EffectMarker = z.infer<typeof marker>;
type ResultRecord = z.infer<typeof resultRecord>;

export type NativeResult<T> =
  | { outcome: "accepted" | "refused"; value: T; evidence: string }
  /** Nothing was sent, and the kernel may offer the work again. */
  | { outcome: "not_attempted"; value: T }
  | { outcome: "unknown"; value: T };

const journalName = (operationId: string) => `effect-${createHash("sha256").update(operationId).digest("hex")}.json`;
const savedOutcome = z.strictObject({ marker, result: resultRecord });
const resolution = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("native"), disposition: z.enum(["accepted", "abandoned"]), evidence: ref,
  }),
  z.strictObject({
    source: z.literal("operator"), disposition: z.enum(["uncertain", "abandoned"]), actor: ref,
    approvalId: z.uuid(), reason: ref,
  }),
  /** A click while no kernel could check a passphrase. It names nobody, and it can only record the doubt. */
  z.strictObject({ source: z.literal("unverified"), disposition: z.literal("uncertain"), reason: ref }),
  /** Only for a delivery, an `archive` or a `cleanup`: the kernel holds the doubt, so the marker need not stop the Swarm. */
  z.strictObject({ source: z.literal("kernel"), disposition: z.literal("uncertain"), evidence: ref }),
]);
export type EffectResolution = z.input<typeof resolution>;
const resolutionRecord = z.strictObject({ marker, decision: resolution, at: number });

export class EffectGate {
  #tails = new Map<string, Promise<void>>();

  constructor(private readonly now = Date.now, private readonly recoveryWorker?: WorkerGeneration) {}

  /** Take these gates before any control-index update lock. No control store lock is used here. */
  async withSwarms<T>(swarmIds: readonly string[], work: () => Promise<T>): Promise<T> {
    const releases: (() => void)[] = [];
    try {
      for (const key of [...new Set(swarmIds)].sort()) {
        const previous = this.#tails.get(key);
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        this.#tails.set(key, held);
        releases.push(() => {
          if (this.#tails.get(key) === held) this.#tails.delete(key);
          release();
        });
        await previous;
      }
      return await work();
    } finally {
      for (const release of releases.reverse()) release();
    }
  }

  /**
   * Whether the call behind a marker certainly runs no more, whatever a kernel says. The caller holds the gate of this Swarm
   * or has seen it free, so no call of this worker runs.
   */
  async callEnded(pending: Readonly<EffectMarker>) {
    if (pending.workerGeneration === this.recoveryWorker?.number) return true;
    const { process } = pending;
    return !!process && processIdentity().then(current => processEnded(process, current)).catch(() => false);
  }

  /** Whether somebody in this process works on the Swarm now, for example in a native call. */
  busy(swarmId: string) { return this.#tails.has(swarmId); }

  /** Reentrant hooks may inspect the published reservation without acquiring the gate. */
  async pending(fence: FenceStore): Promise<EffectMarker | undefined> {
    await privateDirectory(fence.directory);
    try {
      const value = marker.parse(JSON.parse(await privateRead(join(fence.directory, "pending-effect.json"), 8192)));
      if (value.swarmId !== fence.scope.swarmId) throw new EffectsBlocked("foreign_effect");
      return value;
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }
  }

  async readOutcome(fence: FenceStore, name: string) {
    if (!/^effect-[0-9a-f]{64}\.json$/.test(name)) throw new Error("Invalid effect journal name.");
    const saved = savedOutcome.parse(JSON.parse(await privateRead(join(fence.directory, name), 16 * 1024)));
    if (journalName(saved.marker.operationId) !== name || saved.marker.swarmId !== fence.scope.swarmId) {
      throw new EffectsBlocked("foreign_effect");
    }
    return saved;
  }

  /** What was saved about the native call of a marker, if anything was. */
  async savedOutcome(fence: FenceStore, pending: Readonly<EffectMarker>) {
    const saved = await this.readOutcome(fence, journalName(pending.operationId)).catch(error => {
      if (missing(error)) return undefined;
      throw error;
    });
    return saved && JSON.stringify(saved.marker) === JSON.stringify(pending) ? saved.result.outcome : undefined;
  }

  async hasPendingResolution(fence: FenceStore, pending: Readonly<EffectMarker>) {
    return await hasReleaseReceipt(fence.directory, pending) ||
      (await this.#savedResolution(fence, pending)) !== undefined;
  }

  releaseTarget(fence: FenceStore, pending: Readonly<EffectMarker>) {
    return releaseRecoveryTarget(fence.directory, pending);
  }

  checkReleaseQuiescence(fence: FenceStore, pending: Readonly<EffectMarker>) {
    return assertReleaseQuiesced(fence.directory, pending);
  }

  async #savedResolution(fence: FenceStore, pending: Readonly<EffectMarker>) {
    const bytes = await privateRead(join(fence.directory, `resolution-${pending.journalId}.json`), 16 * 1024)
      .catch(error => { if (missing(error)) return undefined; throw error; });
    if (bytes === undefined) return;
    const saved = resolutionRecord.parse(JSON.parse(bytes));
    if (JSON.stringify(saved.marker) !== JSON.stringify(pending)) throw new EffectsBlocked("journal_changed");
    return saved;
  }

  /** Settlement can retire a pending effect without replaying its native call. */
  resolvePending(fence: FenceStore, expectedId: string, decide: (pending: Readonly<EffectMarker>) => Promise<EffectResolution | undefined>) {
    return this.#resolve(fence, expectedId, decide, true);
  }

  /** Save a decision and keep the marker. `resumeResolution` releases it. */
  decidePending(fence: FenceStore, expectedId: string, decide: (pending: Readonly<EffectMarker>) => Promise<EffectResolution | undefined>) {
    return this.#resolve(fence, expectedId, decide, false);
  }

  async #resolve(fence: FenceStore, expectedId: string,
    decide: (pending: Readonly<EffectMarker>) => Promise<EffectResolution | undefined>, finish: boolean) {
    return this.withSwarms([fence.scope.swarmId], async () => {
      fence.controlRevision();
      const pending = await this.pending(fence);
      if (!pending || pending.journalId !== expectedId) return false;
      if (await this.hasPendingResolution(fence, pending)) throw new EffectsBlocked("resume_required");
      await this.checkReleaseQuiescence(fence, pending);
      const proposed = await decide(structuredClone(pending));
      if (!proposed) return false;
      const decision = resolution.parse(proposed);
      fence.controlRevision();
      const name = `resolution-${pending.journalId}.json`;
      await privateWrite(join(fence.directory, name), JSON.stringify({ marker: pending, decision, at: this.now() }), false);
      return finish ? this.#finishResolution(fence, pending, decision) : true;
    });
  }

  /** Resume a spend whose decision reached disk before the journal was released. */
  async resumeResolution(fence: FenceStore, expectedId: string,
    quiesced: (pending: Readonly<EffectMarker>, decision: Readonly<z.output<typeof resolution>>) => Promise<boolean>, approval?: ApprovedRelease) {
    return this.withSwarms([fence.scope.swarmId], async () => {
      fence.controlRevision();
      const pending = await this.pending(fence);
      if (!pending || pending.journalId !== expectedId) return false;
      if (await hasReleaseReceipt(fence.directory, pending)) return this.#release(fence, pending, this.recoveryWorker, approval);
      const saved = await this.#savedResolution(fence, pending);
      if (!saved || !await quiesced(structuredClone(pending), saved.decision)) return false;
      return this.#finishResolution(fence, pending, saved.decision, approval);
    });
  }

  async #finishResolution(fence: FenceStore, pending: EffectMarker, decision: EffectResolution, approval?: ApprovedRelease) {
    fence.controlRevision();
    const outcome: ResultRecord = decision.source === "native"
      ? { outcome: decision.disposition === "accepted" ? "accepted" : "not_attempted", evidence: decision.evidence }
      : { outcome: "unknown" };
    try {
      await privateWrite(join(fence.directory, journalName(pending.operationId)), JSON.stringify({ marker: pending, result: outcome }), false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      const saved = await this.readOutcome(fence, journalName(pending.operationId));
      if (saved.marker.journalId !== pending.journalId) return false;
    }
    return this.#release(fence, pending, this.recoveryWorker, approval);
  }

  /** Clear a journal only when the exact saved effect has a verified kernel completion. */
  async recoverCompletion(fence: FenceStore, verify: (marker: Readonly<EffectMarker>, result: Readonly<ResultRecord>) => Promise<boolean>) {
    return this.withSwarms([fence.scope.swarmId], async () => {
      fence.controlRevision();
      const pending = await this.pending(fence);
      if (!pending) return true;
      const saved = await privateRead(join(fence.directory, journalName(pending.operationId)), 16 * 1024)
        .then(bytes => savedOutcome.parse(JSON.parse(bytes)), error => {
          if (missing(error)) return undefined;
          throw error;
        });
      if (!saved || JSON.stringify(saved.marker) !== JSON.stringify(pending) ||
          saved.result.outcome === "unknown" ||
          !await verify(pending, saved.result)) return false;
      fence.controlRevision();
      return this.#release(fence, pending, this.recoveryWorker);
    });
  }

  #release(fence: FenceStore, expected: EffectMarker, worker?: WorkerGeneration, approval?: ApprovedRelease) {
    if (!worker || worker.installation !== fence.scope.installation) throw new EffectsBlocked("release_worker_unknown");
    return finishEffectRelease(fence.directory, expected, worker.number, () => this.pending(fence), approval);
  }

  async run<T>(options: {
    fence: FenceStore;
    attachment: DriverAttachment;
    lease: DriverLease;
    claim: NativeClaim;
    /** Required while a hand-back is open. Without it, only a stable kernel-primary fence admits an effect. */
    drain?: DrainPermit;
    /** Attest the exact lease identity, native binding and control revision from the caller's current state. */
    isCurrent: (claim: NativeClaim) => boolean;
    prepare?: () => Promise<void>;
    revalidate?: () => Promise<void>;
    invoke: () => Promise<NativeResult<T>>;
    report: (result: NativeResult<T>, attachment: DriverAttachment) => Promise<void>;
  }): Promise<T> {
    const { fence, attachment, drain } = options;
    const claim = Object.freeze(claimRecord.parse(options.claim));
    if (attachment.worker.installation !== fence.scope.installation || attachment.nodeId !== fence.scope.nodeId ||
        attachment.swarmId !== fence.scope.swarmId || attachment.kernelHome !== fence.scope.kernelHome) {
      throw new EffectsBlocked("foreign_attachment");
    }
    return this.withSwarms([fence.scope.swarmId], async () => {
      const check = async () => {
        attachment.assertLive();
        const record = await fence.read();
        // The durable fence is a floor. checkAuthority also checks the exact
        // current placement so a valid post-Restore claim can use a newer revision.
        const admitted = drain ? drain.allows(record, claim) : record.phase === "stable" && record.mode === "kernel_primary";
        if (!admitted || record.revision !== claim.fenceRevision ||
            record.revisions.placement > claim.placementRevision || record.revisions.mode !== attachment.modeRevision ||
            record.revisions.driver > attachment.driverEpoch || record.revisions.worker > attachment.worker.number ||
            record.revisions.control > claim.controlRevision) throw new EffectsBlocked("fence_changed");
      };
      const finalCheck = (consume = false) => {
        if (fence.controlRevision() !== claim.controlRevision ||
            this.now() >= claim.expiresAt || !options.isCurrent(claim)) throw new EffectsBlocked("claim_changed");
        attachment.assertClaim(options.lease, claim, consume);
      };

      await check();
      finalCheck();
      if (await this.pending(fence)) throw new EffectsBlocked("unresolved_effect");
      const outcomePath = join(fence.directory, journalName(claim.operationId));
      // Without it, a marker of a dead worker can only be settled once a kernel has replaced that worker.
      const process = await processIdentity().catch(() => undefined);
      const reserved = marker.parse({
        ...claim, status: "may_have_run", journalId: randomUUID(), swarmId: attachment.swarmId, workerGeneration: attachment.worker.number,
        driverEpoch: attachment.driverEpoch, modeRevision: attachment.modeRevision, startedAt: this.now(), principalId: attachment.principalId, ...(process && { process }),
      });
      const pendingPath = join(fence.directory, "pending-effect.json");
      await privateWrite(pendingPath, JSON.stringify(reserved), false);

      const save = (result: ResultRecord) => privateWrite(
        outcomePath, JSON.stringify({ marker: reserved, result: resultRecord.parse(result) }), false,
      );
      const release = () => this.#release(fence, reserved, attachment.worker);
      // Check for a completed operation under the exclusive journal marker.
      // Another worker may have finished between the earlier read and this reservation.
      try {
        const recorded = await privateRead(outcomePath, 16 * 1024).then(() => true, error => {
          if (missing(error)) return false;
          throw error;
        });
        if (recorded || await hasCompactedOperation(fence, claim.operationId)) throw new EffectsBlocked("operation_already_recorded");
      } catch (error) {
        await release();
        throw error;
      }
      try {
        await options.prepare?.();
        await attachment.checkAuthority(claim.placementRevision, drain);
        await options.revalidate?.();
        await check();
        if ((await this.pending(fence))?.journalId !== reserved.journalId) throw new EffectsBlocked("journal_changed");
        finalCheck(true);
      } catch (error) {
        await save({ outcome: "not_attempted" });
        await release();
        throw error;
      }

      let result: NativeResult<T>;
      try { result = await options.invoke(); }
      catch (error) {
        await save({ outcome: "unknown" });
        throw error;
      }
      // Preserve native evidence even when the socket dies or the report is refused.
      await save(result.outcome === "unknown" || result.outcome === "not_attempted" ? { outcome: result.outcome }
        : { outcome: result.outcome, evidence: result.evidence });
      attachment.assertLive();
      await options.report(result, attachment);
      if (result.outcome !== "unknown") await release();
      return result.value;
    });
  }
}
