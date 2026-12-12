import { z } from "zod";
import { KernelClientError, type KernelV03Connection, type KernelV03Params, type KernelV03Result } from "../kernel-client";
import { EffectsBlocked, sessionBindingKey, type DriverAttachment } from "./attachment";
import type { DrainPermit } from "./drain-permit";
import type { EffectGate, NativeClaim } from "./effect-gate";
import type { FenceStore } from "./fence-store";

type Lease = KernelV03Result<"driver.lease">["leases"][number];
type Report = KernelV03Params<"driver.report">["outcome"];
export type NativeMessageCommand = Readonly<Pick<Lease, "delivery_id" | "message" | "recipient">>;

const ref = z.string().min(1).max(512);
const nativeOutcome = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("handed_off"), evidence: ref }),
  /** Only for a definite refusal. The message then ends as failed. */
  z.strictObject({ kind: z.literal("refused"), reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), evidence: ref }),
  z.strictObject({ kind: z.literal("unknown") }),
]);
export type NativeMessageOutcome = z.infer<typeof nativeOutcome>;

export interface NativeMessageAdapter {
  /** Read-only check that the exact recipient session still belongs to the member. */
  verify(command: NativeMessageCommand): Promise<boolean>;
  /** Use `delivery_id` as the native message ID. A throw counts as an unknown outcome. */
  send(command: NativeMessageCommand): Promise<NativeMessageOutcome>;
}

/** `paused` with no pending effect proves that nothing was sent. The delivery was then offered back to the kernel. */
export type MessageExecution =
  | { state: "idle" }
  | { state: "handed_off" | "refused" | "uncertain"; deliveryId: string; reason?: string }
  | { state: "paused"; deliveryId?: string; reason: string };

const expectedState = { handed_off: "handed_off", refused: "failed", uncertain: "uncertain" } as const;

/** Deliver one leased message at a time: lease, native send, report. */
export class MessageExecutor {
  constructor(private readonly fence: FenceStore, private readonly gate: EffectGate, private readonly adapter: NativeMessageAdapter) {}

  async runNext(attachment: DriverAttachment, drain: DrainPermit): Promise<MessageExecution> {
    let lease: Lease | undefined;
    let invoked = false;
    try {
      const { revision } = await this.fence.read();
      if (await this.gate.pending(this.fence)) throw new EffectsBlocked("pending_effect");
      const { leases } = await attachment.request("driver.lease", { max: 1 });
      [lease] = leases;
      if (!lease) return { state: "idle" };
      const { delivery_id: deliveryId, lease_epoch: leaseEpoch, message, recipient } = lease;
      // Each Swarm has its own Driver credential, so a lease for another Swarm is a configuration error. The kernel grants
      // one here only for a Swarm that never switched. A kernel-primary Swarm leases only to its own attached connection.
      if (message.message_id.swarm_id !== attachment.swarmId) throw new EffectsBlocked("foreign_delivery");
      if (leases.length !== 1 || message.delivery.delivery_id !== deliveryId ||
          message.to_member_id !== recipient.member_id || !drain.covers("delivery", deliveryId)) {
        throw new EffectsBlocked("manifest_mismatch");
      }
      if (message.delivery.outcome_unknown) {
        // An earlier attempt may have arrived. A drain never sends it again; the hand-back lists it as uncertain.
        invoked = true;
        await this.#report(attachment, lease, { kind: "uncertain", reason: "earlier_outcome_unknown" });
        return { state: "uncertain", deliveryId, reason: "earlier_outcome_unknown" };
      }

      const command: NativeMessageCommand = Object.freeze(structuredClone({ delivery_id: deliveryId, message, recipient }));
      const claim: NativeClaim = {
        kind: "delivery", claimId: deliveryId, operationId: `${deliveryId}:${leaseEpoch}`, leaseEpoch, requestKey: deliveryId,
        nativeHandle: recipient.binding.agent_id, expectedBinding: sessionBindingKey(recipient.session),
        expiresAt: Math.min(attachment.claimDeadline(lease), drain.deadline), fenceRevision: revision,
        controlRevision: this.fence.controlRevision(), placementRevision: drain.placementRevision,
      };
      let current = true;
      let refused: NativeMessageOutcome | undefined;
      const outcome = await this.gate.run<NativeMessageOutcome>({
        fence: this.fence, attachment, lease, claim, drain,
        isCurrent: () => current,
        prepare: async () => {
          if (!await this.adapter.verify(structuredClone(command))) {
            refused = { kind: "refused", reason: "native_precondition_changed", evidence: "local_preflight" };
          }
        },
        revalidate: async () => {
          // A terminated recipient no longer has a current session, and a settled delivery is no longer dispatching.
          const { message: live, as_of } = await attachment.request("message.get", {
            message_id: message.message_id, viewer: recipient.session });
          current = live.delivery.delivery_id === deliveryId && live.delivery.state === "dispatching" &&
            !live.delivery.outcome_unknown && as_of.driver_epoch === attachment.driverEpoch;
        },
        invoke: async () => {
          invoked = true;
          const value = refused ?? await this.#send(command);
          return value.kind === "unknown" ? { outcome: "unknown", value }
            : { outcome: value.kind === "refused" ? "refused" : "accepted", value, evidence: value.evidence };
        },
        report: async ({ value }, original) => this.#report(original, lease!, value.kind === "unknown"
          ? { kind: "uncertain", reason: "native_outcome_unknown" }
          : value.kind === "refused" ? { kind: "refused", retryable: false, reason: value.reason } : { kind: "handed_off" }),
      });
      if (outcome.kind === "unknown") return { state: "paused", deliveryId, reason: "outcome_unknown" };
      return { state: outcome.kind, deliveryId, ...(outcome.kind === "refused" && { reason: outcome.reason }) };
    } catch (error) {
      if (lease && !invoked) {
        // Nothing was sent. Without this report the lease would lapse and the message would wrongly end as uncertain.
        await attachment.request("driver.report", { delivery_id: lease.delivery_id, lease_epoch: lease.lease_epoch,
          outcome: { kind: "refused", retryable: true, reason: "not_attempted" } }).catch(() => {});
      }
      return { state: "paused", ...(lease && { deliveryId: lease.delivery_id }), reason: error instanceof EffectsBlocked ? error.reason
        : error instanceof KernelClientError ? error.reason ?? error.code : "delivery_unavailable" };
    }
  }

  /** Finish a saved send whose report was lost. Nothing is sent again, and an unknown outcome stays pending. */
  recover(attachment: DriverAttachment, operator: KernelV03Connection, drain: DrainPermit) {
    return this.gate.recoverCompletion(this.fence, async (marker, recorded) => {
      if (marker.kind !== "delivery" || marker.principalId !== attachment.principalId || !drain.covers("delivery", marker.claimId)) return false;
      const evidence = recorded.outcome === "accepted" ? "handed_off" : "refused";
      const state = expectedState[evidence];
      const { resolved } = await attachment.request("driver.reconcile", { sessions: [],
        deliveries: [{ delivery_id: marker.claimId, lease_epoch: marker.leaseEpoch, evidence }] });
      if (resolved.some(row => row.delivery_id === marker.claimId && row.state === state)) return true;
      // The original report may have landed before its reply was lost. The kernel ignores evidence for a closed lease.
      const items = await drain.items(this.fence, operator);
      return items.some(item => item.item_ref === marker.claimId && item.state === state);
    });
  }

  async #send(command: NativeMessageCommand): Promise<NativeMessageOutcome> {
    try { return nativeOutcome.parse(await this.adapter.send(structuredClone(command))); }
    catch { return { kind: "unknown" }; }
  }

  async #report(attachment: DriverAttachment, lease: Lease, outcome: Report) {
    const { state } = await attachment.request("driver.report", { delivery_id: lease.delivery_id, lease_epoch: lease.lease_epoch, outcome });
    if (state !== expectedState[outcome.kind]) throw new EffectsBlocked("completion_unconfirmed");
  }
}
