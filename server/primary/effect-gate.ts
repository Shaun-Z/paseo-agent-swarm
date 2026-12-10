import { createHash } from "node:crypto";
import { join } from "node:path";
import { unlink } from "node:fs/promises";
import { z } from "zod";
import { missing, privateDirectory, privateRead, privateWrite, syncDirectory } from "../shadow/private-files";
import { EffectsBlocked, type DriverAttachment, type DriverLease } from "./attachment";
import type { FenceStore } from "./fence-store";

const ref = z.string().min(1).max(512);
const number = z.int().min(0);
const claimRecord = z.strictObject({
  kind: z.enum(["delivery", "intent"]), claimId: ref, leaseEpoch: number.min(1), operationId: ref, requestKey: ref,
  nativeHandle: ref, expectedBinding: ref, expiresAt: number, fenceRevision: number,
  controlRevision: number, placementRevision: number,
});
const marker = claimRecord.extend({
  status: z.literal("may_have_run"), swarmId: ref, workerGeneration: number.min(1),
  driverEpoch: number, modeRevision: number, startedAt: number,
});
const resultRecord = z.strictObject({
  outcome: z.enum(["accepted", "refused", "not_attempted", "unknown"]), evidence: ref.optional(),
});

export type NativeClaim = Readonly<z.infer<typeof claimRecord>>;
type Marker = z.infer<typeof marker>;
type ResultRecord = z.infer<typeof resultRecord>;

type NativeResult<T> =
  | { outcome: "accepted" | "refused"; value: T; evidence: string }
  | { outcome: "unknown"; value: T };

const journalName = (operationId: string) => `effect-${createHash("sha256").update(operationId).digest("hex")}.json`;

export class EffectGate {
  #tails = new Map<string, Promise<void>>();

  constructor(private readonly now = Date.now) {}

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

  /** Reentrant hooks may inspect the published reservation without acquiring the gate. */
  async pending(fence: FenceStore): Promise<Marker | undefined> {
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

  async run<T>(options: {
    fence: FenceStore;
    attachment: DriverAttachment;
    lease: DriverLease;
    claim: NativeClaim;
    /** Attest the exact lease identity, native binding and control revision from the caller's current state. */
    isCurrent: (claim: NativeClaim) => boolean;
    invoke: () => Promise<NativeResult<T>>;
    report: (result: NativeResult<T>, attachment: DriverAttachment) => Promise<void>;
  }): Promise<T> {
    const { fence, attachment } = options;
    const claim = Object.freeze(claimRecord.parse(options.claim));
    if (attachment.worker.installation !== fence.scope.installation || attachment.nodeId !== fence.scope.nodeId ||
        attachment.swarmId !== fence.scope.swarmId || attachment.kernelHome !== fence.scope.kernelHome) {
      throw new EffectsBlocked("foreign_attachment");
    }
    return this.withSwarms([fence.scope.swarmId], async () => {
      const check = async () => {
        attachment.assertLive();
        const record = await fence.read();
        if (record.phase !== "stable" || record.mode !== "kernel_primary" || record.revision !== claim.fenceRevision ||
            record.revisions.placement !== claim.placementRevision || record.revisions.mode !== attachment.modeRevision ||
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
      const reserved = marker.parse({
        ...claim, status: "may_have_run", swarmId: attachment.swarmId, workerGeneration: attachment.worker.number,
        driverEpoch: attachment.driverEpoch, modeRevision: attachment.modeRevision, startedAt: this.now(),
      });
      const pendingPath = join(fence.directory, "pending-effect.json");
      await privateWrite(pendingPath, JSON.stringify(reserved), false);

      const save = (result: ResultRecord) => privateWrite(
        outcomePath, JSON.stringify({ marker: reserved, result: resultRecord.parse(result) }), false,
      );
      const release = async () => {
        await unlink(pendingPath);
        await syncDirectory(fence.directory);
      };
      // Check for a completed operation under the exclusive journal marker.
      // Another worker may have finished between the earlier read and this reservation.
      try {
        const recorded = await privateRead(outcomePath, 16 * 1024).then(() => true, error => {
          if (missing(error)) return false;
          throw error;
        });
        if (recorded) throw new EffectsBlocked("operation_already_recorded");
      } catch (error) {
        await release();
        throw error;
      }
      try {
        await attachment.checkAuthority(claim.placementRevision);
        await check();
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
      await save(result.outcome === "unknown" ? { outcome: "unknown" } : { outcome: result.outcome, evidence: result.evidence });
      attachment.assertLive();
      await options.report(result, attachment);
      if (result.outcome !== "unknown") await release();
      return result.value;
    });
  }
}
