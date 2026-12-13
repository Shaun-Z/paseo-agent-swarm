import { z } from "zod";
import { KernelClientError, type KernelV03Connection, type KernelV03Params, type KernelV03Result } from "../kernel-client";
import { callIsOver, EffectsBlocked, sessionBindingKey, type DriverAttachment } from "./attachment";
import type { DrainPermit } from "./drain-permit";
import type { EffectGate, EffectMarker, EffectResolution, NativeClaim } from "./effect-gate";
import type { FenceStore } from "./fence-store";

type Lease = KernelV03Result<"driver.lease">["leases"][number];
type Report = KernelV03Params<"driver.report">["outcome"];
export type NativeMessageCommand = Readonly<Pick<Lease, "delivery_id" | "message" | "recipient">>;

const ref = z.string().min(1).max(512);
const nativeOutcome = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("handed_off"), evidence: ref }),
  /** Nothing was sent. The message ends as failed, or goes back to the kernel if it is `retryable`. */
  z.strictObject({ kind: z.literal("refused"), reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), retryable: z.boolean().default(false),
    evidence: ref }),
  z.strictObject({ kind: z.literal("unknown") }),
]);
export type NativeMessageOutcome = z.input<typeof nativeOutcome>;
type Outcome = z.output<typeof nativeOutcome>;

export interface NativeMessageAdapter {
  /** Read-only check that the exact recipient session still belongs to the member. */
  verify(command: NativeMessageCommand): Promise<boolean>;
  /**
   * Use `delivery_id` as the native message ID. Call `confirm` directly before the native call: it throws if another worker
   * has taken over, and then nothing may be sent. Any other throw counts as an unknown outcome.
   */
  send(command: NativeMessageCommand, confirm: () => Promise<void>): Promise<NativeMessageOutcome>;
  /** Where the native side shows this delivery. Undefined proves nothing. */
  find(agentId: string, deliveryId: string): Promise<string | undefined>;
  /** Whether this session can take no message now, while other sessions can. Its messages go back to the kernel unsent. */
  closed?(agentId: string): boolean;
}

/** `paused` with no pending effect proves that nothing was sent. The delivery was then offered back to the kernel. */
export type MessageExecution =
  | { state: "idle" }
  | { state: "handed_off" | "refused" | "uncertain"; deliveryId: string; reason?: string }
  | { state: "paused"; deliveryId?: string; reason: string };

/** Every held message costs the kernel a lease and a return. A message behind this many waits until the session is open again. */
const maximumHeld = 64;

const expectedState = (outcome: Report) => outcome.kind === "refused" ? outcome.retryable ? "queued" : "failed" : outcome.kind;

/** Another Driver made the call, so the kernel takes no evidence for it here. An old record without a principal does not say so. */
const foreign = (marker: Readonly<EffectMarker>, attachment: DriverAttachment) =>
  marker.principalId !== undefined && marker.principalId !== attachment.principalId;

/** The kernel takes a report only under the attachment that leased the delivery. After a reconnect, only evidence is left. */
const reportable = (marker: Readonly<EffectMarker>, attachment: DriverAttachment) =>
  !foreign(marker, attachment) && marker.driverEpoch === attachment.driverEpoch;

/** The kernel's state of the delivery that a marker names. Only the Operator can read a message without one of its sessions. */
export async function readDelivery(operator: KernelV03Connection, marker: Readonly<EffectMarker>) {
  if (!marker.message || operator.session.principal.kind !== "operator") return;
  try {
    const { message: { delivery } } = await operator.request("message.get", { message_id: { swarm_id: marker.swarmId, ...marker.message } });
    return delivery.delivery_id === marker.claimId ? delivery.state : undefined;
  } catch (error) {
    if (!(error instanceof KernelClientError) || error.code !== "not_found") throw error;
    // The kernel removes only messages in a final state. It gives the same answer for a Swarm that this Operator cannot
    // read, and an older copy of its store would not know the message either.
    const { record } = await operator.request("swarm.mode.get", { swarm_id: marker.swarmId });
    return record.driver_epoch >= marker.driverEpoch ? "pruned" as const : undefined;
  }
}

/** Deliver one leased message at a time: lease, native send, report. */
export class MessageExecutor {
  constructor(private readonly fence: FenceStore, private readonly gate: EffectGate, private readonly adapter: NativeMessageAdapter) {}

  /** Without a permit, only a stable kernel-primary fence lets a message out. */
  async runNext(attachment: DriverAttachment, drain?: DrainPermit): Promise<MessageExecution> {
    let lease: Lease | undefined;
    let invoked = false;
    try {
      const fence = await this.fence.read();
      const { revision } = fence;
      if (!drain && (fence.phase !== "stable" || fence.mode !== "kernel_primary" || fence.revisions.mode !== attachment.modeRevision)) {
        throw new EffectsBlocked("fence_changed");
      }
      if (await this.gate.pending(this.fence)) throw new EffectsBlocked("pending_effect");
      // The kernel offers the oldest message first, so a closed session would hold up all others. Keep its messages until
      // another one is found, and return them before anything is sent, so that their leases cannot lapse.
      const held: Lease[] = [];
      let leases: Lease[] = [];
      try {
        while (held.length < maximumHeld) {
          ({ leases } = await attachment.request("driver.lease", { max: 1 }));
          [lease] = leases;
          if (!lease || !this.adapter.closed?.(lease.recipient.binding.agent_id)) break;
          held.push(lease);
          lease = undefined;
        }
      } finally {
        for (const item of held) await this.#giveBack(attachment, item, "session_reloading");
      }
      if (!lease) return held[0] ? { state: "paused", deliveryId: held[0].delivery_id, reason: "session_reloading" } : { state: "idle" };
      const { delivery_id: deliveryId, lease_epoch: leaseEpoch, message, recipient } = lease;
      // Each Swarm has its own Driver credential, so a lease for another Swarm is a configuration error. The kernel grants
      // one here only for a Swarm that never switched. A kernel-primary Swarm leases only to its own attached connection.
      if (message.message_id.swarm_id !== attachment.swarmId) throw new EffectsBlocked("foreign_delivery");
      if (leases.length !== 1 || message.delivery.delivery_id !== deliveryId ||
          message.to_member_id !== recipient.member_id || (drain && !drain.covers("delivery", deliveryId))) {
        throw new EffectsBlocked("manifest_mismatch");
      }
      const { outcome_unknown: requeued } = message.delivery;
      if (requeued && drain) {
        // An earlier attempt may have arrived. A drain never sends it again; the hand-back lists it as uncertain.
        invoked = true;
        await this.#report(attachment, lease, { kind: "uncertain", reason: "earlier_outcome_unknown" });
        return { state: "uncertain", deliveryId, reason: "earlier_outcome_unknown" };
      }

      const command: NativeMessageCommand = Object.freeze(structuredClone({ delivery_id: deliveryId, message, recipient }));
      const claim: NativeClaim = {
        kind: "delivery", claimId: deliveryId, operationId: `${deliveryId}:${leaseEpoch}`, leaseEpoch, requestKey: deliveryId,
        nativeHandle: recipient.binding.agent_id, expectedBinding: sessionBindingKey(recipient.session),
        expiresAt: Math.min(attachment.claimDeadline(lease), drain?.deadline ?? Infinity), fenceRevision: revision,
        controlRevision: this.fence.controlRevision(),
        message: { origin_node: message.message_id.origin_node, origin_seq: message.message_id.origin_seq },
        placementRevision: drain?.placementRevision ?? fence.revisions.placement,
      };
      let current = true;
      let refused: Outcome | undefined;
      let found: Outcome | undefined;
      const outcome = await this.gate.run<Outcome>({
        fence: this.fence, attachment, lease, claim, drain,
        isCurrent: () => current,
        prepare: async () => {
          if (requeued) {
            // The human accepted a duplicate, but an earlier attempt may have arrived after all. If this cannot be read, the
            // message goes back unsent.
            const place = await this.adapter.find(recipient.binding.agent_id, deliveryId);
            if (place) {
              found = { kind: "handed_off", evidence: `native_${place}` };
              return;
            }
          }
          if (!await this.adapter.verify(structuredClone(command))) {
            refused = { kind: "refused", reason: "native_precondition_changed", retryable: false, evidence: "local_preflight" };
          }
        },
        revalidate: async () => {
          // A terminated recipient no longer has a current session, and a settled delivery is no longer dispatching.
          const { message: live, as_of } = await attachment.request("message.get", {
            message_id: message.message_id, viewer: recipient.session });
          current = live.delivery.delivery_id === deliveryId && live.delivery.state === "dispatching" &&
            // This Driver never declares `idempotent_deliver`, so outside a drain only the human's requeue sets the flag here.
            live.delivery.outcome_unknown === requeued && as_of.driver_epoch === attachment.driverEpoch;
        },
        invoke: async () => {
          invoked = true;
          const value = found ?? refused ?? await this.#send(command, () => attachment.checkAuthority(claim.placementRevision, drain));
          return value.kind === "unknown" ? { outcome: "unknown", value }
            : value.kind === "refused" && value.retryable ? { outcome: "not_attempted", value }
            : { outcome: value.kind === "refused" ? "refused" : "accepted", value, evidence: value.evidence };
        },
        report: async ({ value }, original) => this.#report(original, lease!, value.kind === "unknown"
          ? { kind: "uncertain", reason: "native_outcome_unknown" }
          : value.kind === "refused" ? { kind: "refused", retryable: value.retryable, reason: value.reason } : { kind: "handed_off" }),
      });
      if (outcome.kind === "unknown") return { state: "paused", deliveryId, reason: "outcome_unknown" };
      if (outcome.kind === "refused" && outcome.retryable) return { state: "paused", deliveryId, reason: outcome.reason };
      return { state: outcome.kind, deliveryId, ...(outcome.kind === "refused" && { reason: outcome.reason }) };
    } catch (error) {
      if (lease && !invoked) {
        // Nothing was sent. Without this report the lease would lapse and the message would wrongly end as uncertain.
        await this.#giveBack(attachment, lease, "not_attempted");
      }
      return { state: "paused", ...(lease && { deliveryId: lease.delivery_id }), reason: error instanceof EffectsBlocked ? error.reason
        : error instanceof KernelClientError ? error.reason ?? error.code : "delivery_unavailable" };
    }
  }

  /** Finish a saved send whose report was lost. Nothing is sent again, and an unknown outcome stays pending. */
  recover(attachment: DriverAttachment, operator: KernelV03Connection) {
    return this.gate.recoverCompletion(this.fence, async (marker, recorded) => {
      // The kernel takes no evidence from a Driver that never held the lease. `settleUnknown` handles such a marker.
      if (marker.kind !== "delivery" || foreign(marker, attachment)) return false;
      const evidence = recorded.outcome === "accepted" ? "handed_off" : recorded.outcome === "refused" ? "refused" : "not_attempted";
      const state = { handed_off: "handed_off", refused: "failed", not_attempted: "queued" }[evidence];
      if ((await this.#reconcile(attachment, marker, evidence)) === state) return true;
      // The original report may have landed before its reply was lost. The kernel ignores evidence for a closed lease.
      const current = await readDelivery(operator, marker);
      if (current === "pruned") return true;
      // For a message that was never sent, nothing can be pending natively, whatever the kernel decided since.
      return !!current && (evidence === "not_attempted" ? current !== "dispatching" : current === state);
    });
  }

  /**
   * Let go of a send that nobody can finish any more, so that one unclear message does not stop the Swarm: its outcome is
   * unknown, or it belongs to a Driver that was replaced. The kernel's state comes first, then the proof that the native
   * call is over, then a look at the native side. Nothing is sent here. The journal keeps the attempt, with a saved outcome
   * if there is one, until the kernel shows a final state.
   */
  async settleUnknown(attachment: DriverAttachment, operator: KernelV03Connection): Promise<boolean> {
    const pending = await this.gate.pending(this.fence);
    if (!pending) return true;
    if (pending.kind !== "delivery") return false;
    if (!await this.gate.hasPendingResolution(this.fence, pending)) {
      const decided = await this.gate.decidePending(this.fence, pending.journalId, marker => this.#decide(marker, attachment, operator));
      if (!decided) return false;
    }
    return this.gate.resumeResolution(this.fence, pending.journalId, async (marker, decision) => {
      if (!await callIsOver(marker, attachment)) return false;
      if (decision.source !== "native" || decision.disposition !== "accepted") return true;
      // Found natively: the marker stays until the kernel agrees, and every retry offers the same evidence again.
      const own = !foreign(marker, attachment);
      if (own && await this.#reconcile(attachment, marker, "handed_off") === "handed_off") return true;
      const state = await readDelivery(operator, marker);
      if (!state || state === "dispatching") return false;
      // Only a closed lease, or a Driver that never had it, ends this without the kernel's agreement.
      if (state !== "uncertain" || !own) return true;
      if (!reportable(marker, attachment)) {
        // The kernel ignores evidence for a closed lease, but also from a connection that has lost the Swarm meanwhile.
        const { record } = await attachment.request("swarm.mode.get", { swarm_id: attachment.swarmId });
        return record.driver_epoch === attachment.driverEpoch;
      }
      if (await this.#confirmDoubt(attachment, marker) !== "closed") return false;
      const fresh = await readDelivery(operator, marker);
      return !!fresh && fresh !== "dispatching";
    });
  }

  async #decide(marker: Readonly<EffectMarker>, attachment: DriverAttachment, operator: KernelV03Connection): Promise<EffectResolution | undefined> {
    const held = (state: string): EffectResolution => ({ source: "kernel", disposition: "uncertain", evidence: `kernel_${state}` });
    const own = !foreign(marker, attachment);
    let closed = false;
    // A report can find that the delivery has moved on. Then its state has to be read again.
    for (let round = 0; round < 3; round++) {
      const state = await readDelivery(operator, marker);
      if (!state || (state === "dispatching" && !reportable(marker, attachment))) return;
      if (!await callIsOver(marker, attachment)) return;
      if (state === "handed_off") return { source: "native", disposition: "accepted", evidence: "kernel_handed_off" };
      // Ended, or queued again by the human or by the kernel itself.
      if (state !== "dispatching" && state !== "uncertain") return held(state);
      // The kernel answers a Driver that never held the lease with `not_found`, so there is nothing to confirm or to prove.
      if (!own) return held("uncertain_other_driver");
      // After a requeue, a message can run out of time and be uncertain again. The kernel then takes no report for the old
      // lease, and it already holds the doubt.
      if (state === "uncertain" && closed) return held("uncertain_lease_closed");
      if (reportable(marker, attachment)) {
        const confirmed = await this.#confirmDoubt(attachment, marker);
        closed = confirmed === "closed";
        if (confirmed !== "uncertain") continue;
      }
      // After a reconnect the doubt may be about a later lease. The look is harmless then, and the kernel ignores the evidence.
      const place = await this.adapter.find(marker.nativeHandle, marker.claimId);
      return place ? { source: "native", disposition: "accepted", evidence: `native_${place}` } : held("uncertain");
    }
  }

  /** `uncertain` proves that the doubt is about exactly this lease. From `uncertain`, the report changes nothing. */
  async #confirmDoubt(attachment: DriverAttachment, marker: Readonly<EffectMarker>): Promise<"uncertain" | "closed" | "changed"> {
    try {
      const { state } = await attachment.request("driver.report", { delivery_id: marker.claimId, lease_epoch: marker.leaseEpoch,
        outcome: { kind: "uncertain", reason: "native_outcome_unknown" } });
      return state === "uncertain" ? state : "changed";
    } catch (error) {
      if (error instanceof KernelClientError && !error.reason) {
        if (error.code === "stale_lease") return "closed";
        if (error.code === "conflict") return "changed";
      }
      throw error;
    }
  }

  async #reconcile(attachment: DriverAttachment, marker: Readonly<EffectMarker>, evidence: "handed_off" | "refused" | "not_attempted") {
    const { resolved } = await attachment.request("driver.reconcile", { sessions: [],
      deliveries: [{ delivery_id: marker.claimId, lease_epoch: marker.leaseEpoch, evidence }] });
    return resolved.find(row => row.delivery_id === marker.claimId)?.state;
  }

  async #send(command: NativeMessageCommand, confirm: () => Promise<void>): Promise<Outcome> {
    let superseded = false;
    const check = () => confirm().catch(error => { superseded = true; throw error; });
    try { return nativeOutcome.parse(await this.adapter.send(structuredClone(command), check)); }
    catch { return superseded ? { kind: "refused", reason: "worker_unconfirmed", retryable: true, evidence: "nothing_sent" } : { kind: "unknown" }; }
  }

  /** Return a message that was certainly not sent. If this fails too, the lease lapses, and the message ends as uncertain. */
  async #giveBack(attachment: DriverAttachment, lease: Lease, reason: string) {
    await attachment.request("driver.report", { delivery_id: lease.delivery_id, lease_epoch: lease.lease_epoch,
      outcome: { kind: "refused", retryable: true, reason } }).catch(() => {});
  }

  async #report(attachment: DriverAttachment, lease: Lease, outcome: Report) {
    const { state } = await attachment.request("driver.report", { delivery_id: lease.delivery_id, lease_epoch: lease.lease_epoch, outcome });
    if (state !== expectedState(outcome)) throw new EffectsBlocked("completion_unconfirmed");
  }
}
