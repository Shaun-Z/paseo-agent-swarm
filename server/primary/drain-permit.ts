import type { KernelV03Connection } from "../kernel-client";
import { EffectsBlocked } from "./attachment";
import type { FenceRecord, FenceStore } from "./fence-store";
import { readNativeTransitionManifest, readPendingNativeTransition } from "./settlement";

type Verified = Awaited<ReturnType<typeof readPendingNativeTransition>>;

/** The only way to run a native effect while a hand-back is open: the saved transition and its verified manifest. */
export class DrainPermit {
  readonly deadline: number;
  readonly #items: ReadonlyMap<string, "delivery" | "intent">;

  private constructor(readonly revision: number, readonly modeRevision: number, readonly placementRevision: number,
    readonly operationId: string, private readonly begin: Verified["begin"], items: Verified["items"]) {
    this.deadline = begin.drain_deadline_ms;
    this.#items = new Map(items.map(item => [item.item_ref, item.kind === "message" ? "delivery" : "intent"]));
  }

  static async open(fence: FenceStore, operator: KernelV03Connection, revision: number) {
    const { begin, items } = await readPendingNativeTransition(fence, operator, revision, "blocking");
    const record = await fence.read();
    if (record.revision !== revision || record.phase !== "blocking") throw new EffectsBlocked("fence_changed");
    const { mode, placement } = record.plan.expected;
    return new DrainPermit(revision, mode, placement, record.plan.operationId, begin, items);
  }

  get transitionId() { return this.begin.transition_id; }

  covers(kind: "delivery" | "intent", id: string) { return this.#items.get(id) === kind; }

  /** `prepareHandback` moves the fence past `blocking`, which ends every permit. */
  allows(record: FenceRecord, claim: { kind: "delivery" | "intent"; claimId: string; expiresAt: number; placementRevision: number }) {
    return record.phase === "blocking" && record.mode === "kernel_primary" && record.plan.target !== "kernel_primary" &&
      record.revision === this.revision && record.plan.operationId === this.operationId &&
      claim.placementRevision === this.placementRevision && claim.expiresAt <= this.deadline &&
      this.covers(claim.kind, claim.claimId);
  }

  /** The same frozen items with their current states. */
  items(fence: FenceStore, operator: KernelV03Connection) { return readNativeTransitionManifest(fence, operator, this.begin); }
}
