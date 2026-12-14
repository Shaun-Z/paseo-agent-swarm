import { randomUUID } from "node:crypto";
import { type KernelClient, KernelClientError, type KernelV03Connection, type KernelV03Method, type KernelV03Params, type KernelV03Result } from "../kernel-client";
import type { DrainPermit } from "./drain-permit";
import type { WorkerGeneration } from "./generation";

const revoked = new Set(["not_attached", "attachment_revoked", "stale_worker", "epoch_advanced"]);
const intentLeaseMs = 120_000; // SPEC §8 and §14.7.

export type DriverLease = KernelV03Result<"driver.lease">["leases"][number] |
  KernelV03Result<"driver.intents">["intents"][number];
type LeaseIdentity = {
  kind: "delivery" | "intent"; claimId: string; leaseEpoch: number; expiresAt: number;
  nativeHandle?: string; expectedBinding?: string;
};

export const sessionBindingKey = (session: { session_id: string; epoch: number }) =>
  `${session.session_id}:${session.epoch}`;

export class EffectsBlocked extends Error {
  constructor(readonly reason: string) {
    super("The worker cannot start a native effect.");
  }
}

/** The kernel runs, but it refused the token of one role. */
export class CredentialRejected extends EffectsBlocked {
  constructor(readonly role: "operator" | "driver") { super("credential_rejected"); }
}

export function openAs(role: CredentialRejected["role"], client: Pick<KernelClient, "openV03">) {
  return client.openV03().catch(error => {
    throw error instanceof KernelClientError && error.code === "unauthenticated" ? new CredentialRejected(role) : error;
  });
}

function refusal(error: unknown) {
  return error instanceof KernelClientError && error.reason && revoked.has(error.reason) ? error.reason : undefined;
}

export class DriverAttachment {
  #lifetime = new AbortController();
  #leases = new WeakMap<DriverLease, LeaseIdentity>();
  #used = new WeakSet<DriverLease>();
  readonly signal: AbortSignal;
  readonly nodeId: string;
  readonly kernelHome: string;
  readonly principalId: string;
  readonly idempotentLifecycle: boolean;
  /** The kernel holds messages for members that cannot work (SPEC §14.15). Without this, its methods must not be called. */
  readonly availability: boolean;

  constructor(private readonly connection: KernelV03Connection, readonly worker: WorkerGeneration,
    readonly swarmId: string, readonly driverEpoch: number, readonly modeRevision: number,
    private readonly now = Date.now) {
    this.nodeId = connection.session.nodeId;
    this.kernelHome = connection.kernelHome;
    this.principalId = connection.session.principal.id;
    this.idempotentLifecycle = connection.session.capabilities.includes("idempotent_lifecycle");
    this.availability = connection.session.capabilities.includes("availability");
    this.signal = AbortSignal.any([connection.signal, this.#lifetime.signal]);
  }

  revoke(reason: string) {
    this.#lifetime.abort(new EffectsBlocked(reason));
  }

  assertLive() {
    if (this.signal.aborted) throw this.signal.reason instanceof EffectsBlocked
      ? this.signal.reason : new EffectsBlocked("disconnected");
  }

  async request<Method extends Exclude<KernelV03Method, "driver.attach">>(
    method: Method, params: KernelV03Params<NoInfer<Method>>,
  ): Promise<KernelV03Result<Method>> {
    this.assertLive();
    if ("swarm_id" in params && params.swarm_id !== this.swarmId) throw new EffectsBlocked("foreign_claim");
    const startedAt = this.now();
    try {
      const result = await this.connection.request(method, params);
      this.assertLive();
      if (method === "driver.lease") {
        for (const lease of (result as KernelV03Result<"driver.lease">).leases) {
          if (lease.message.message_id.swarm_id !== this.swarmId) continue;
          this.#leases.set(lease, {
            kind: "delivery", claimId: lease.delivery_id, leaseEpoch: lease.lease_epoch,
            expiresAt: Math.min(startedAt + lease.lease_ttl_ms, lease.message.delivery.expires_at_ms),
            nativeHandle: lease.recipient.binding.agent_id,
            expectedBinding: sessionBindingKey(lease.recipient.session),
          });
        }
      }
      if (method === "driver.intents") {
        for (const lease of (result as KernelV03Result<"driver.intents">).intents) {
          if (lease.swarm_id !== this.swarmId || lease.state !== "dispatching") continue;
          this.#leases.set(lease, {
            kind: "intent", claimId: lease.intent_id, leaseEpoch: lease.lease_epoch,
            expiresAt: Math.min(startedAt + intentLeaseMs, lease.expires_at_ms),
            nativeHandle: lease.binding?.agent_id,
            expectedBinding: lease.expected_session && sessionBindingKey(lease.expected_session),
          });
        }
      }
      return result;
    } catch (error) {
      const reason = refusal(error);
      if (reason) this.revoke(reason);
      this.assertLive();
      throw error;
    }
  }

  assertClaim(lease: DriverLease, claim: LeaseIdentity, consume = false) {
    this.assertLive();
    const granted = this.#leases.get(lease);
    if (!granted || this.#used.has(lease) || granted.kind !== claim.kind ||
        granted.claimId !== claim.claimId || granted.leaseEpoch !== claim.leaseEpoch ||
        granted.expiresAt < claim.expiresAt || this.now() >= claim.expiresAt ||
        (granted.nativeHandle !== undefined && granted.nativeHandle !== claim.nativeHandle) ||
        (granted.expectedBinding !== undefined && granted.expectedBinding !== claim.expectedBinding)) {
      throw new EffectsBlocked("claim_changed");
    }
    if (consume) this.#used.add(lease);
  }

  claimDeadline(lease: DriverLease) {
    this.assertLive();
    const granted = this.#leases.get(lease);
    if (!granted) throw new EffectsBlocked("claim_changed");
    return granted.expiresAt;
  }

  async checkAuthority(placementRevision: number, drain?: DrainPermit) {
    const { record } = await this.request("swarm.mode.get", { swarm_id: this.swarmId });
    if (record.driver_epoch !== this.driverEpoch || record.worker_generation !== this.worker.number ||
        record.mode_revision !== this.modeRevision) {
      this.revoke("epoch_advanced");
      this.assertLive();
    }
    const { transition } = record;
    const expected = drain ? transition?.phase === "draining_out" && transition.transition_id === drain.transitionId &&
      transition.operation_id === drain.operationId : !transition;
    if (record.authority !== "kernel" || !expected || record.placement_revision !== placementRevision) {
      throw new EffectsBlocked("authority_changed");
    }
  }
}

/**
 * Whether the native call behind a marker has ended. The gate holds the Swarm while this worker calls, so a call of this
 * worker has returned when anyone can ask. Another worker counts as finished only once the kernel has replaced it. A
 * superseded worker can still hang inside a call that then arrives late. Nothing can prevent that.
 */
export async function callIsOver(marker: { readonly workerGeneration: number }, attachment: DriverAttachment) {
  attachment.assertLive();
  if (marker.workerGeneration === attachment.worker.number) return true;
  const { record } = await attachment.request("swarm.mode.get", { swarm_id: attachment.swarmId });
  return marker.workerGeneration < attachment.worker.number && record.worker_generation === attachment.worker.number &&
    record.driver_epoch === attachment.driverEpoch;
}

export class AttachmentManager {
  #current = new Map<string, DriverAttachment>();
  #attaching = new Set<string>();
  #stale = false;

  constructor(readonly worker: WorkerGeneration, readonly nodeId: string,
    private readonly connect: () => Promise<KernelV03Connection>, private readonly operationId: () => string = randomUUID,
    private readonly now = Date.now) {}

  async attach(swarmId: string, modeRevision: number): Promise<DriverAttachment> {
    if (this.#stale) throw new EffectsBlocked("stale_worker");
    if (this.#attaching.has(swarmId)) throw new EffectsBlocked("attach_pending");
    this.#current.get(swarmId)?.revoke("attachment_revoked");
    this.#current.delete(swarmId);
    this.#attaching.add(swarmId);
    try {
      const connection = await this.connect();
      if (connection.session.version !== "0.3" || connection.session.nodeId !== this.nodeId ||
          connection.session.principal.kind !== "driver" || connection.signal.aborted) {
        throw new EffectsBlocked("invalid_driver_connection");
      }
      const result = await connection.request("driver.attach", {
        swarm_id: swarmId, worker_generation: this.worker.number,
        expected_mode_revision: modeRevision, operation_id: this.operationId(),
      });
      if (this.#stale) throw new EffectsBlocked("stale_worker");
      if (result.mode_revision !== modeRevision || connection.signal.aborted) throw new EffectsBlocked("invalid_attachment");
      const attachment = new DriverAttachment(connection, this.worker, swarmId, result.driver_epoch, modeRevision, this.now);
      this.#current.set(swarmId, attachment);
      return attachment;
    } catch (error) {
      const reason = refusal(error);
      if (!reason) throw error;
      if (reason === "stale_worker") {
        this.#stale = true;
        for (const attachment of this.#current.values()) attachment.revoke(reason);
        this.#current.clear();
      }
      throw new EffectsBlocked(reason);
    } finally {
      this.#attaching.delete(swarmId);
    }
  }
}
