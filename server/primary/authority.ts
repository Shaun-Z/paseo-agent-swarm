import type { KernelV03Connection, KernelV03Result } from "../kernel-client";
import { EffectsBlocked } from "./attachment";
import type { HandbackRecord } from "./downgrade";
import { readHandback } from "./online-handback";

type ModeResult = KernelV03Result<"swarm.mode.get">;
export type HandbackReference = { handbackId: string; handbackDigest: string };
export type Consumption = HandbackReference & { operationId: string; consumerOperationId: string };

/**
 * What the last steps of a hand-back need to know about one Swarm, and the only thing that they write in the kernel: who
 * consumed the record. A kernel answers through its Operator connection. If it cannot run any more, the pinned binary reads
 * the ledger (`OfflineKernel`). The same checks apply to both.
 */
export interface Authority {
  readonly nodeId: string;
  readonly kernelHome: string;
  readonly operatorId: string;
  /** False if nothing that it says may be used any more. */
  readonly usable: boolean;
  /** For everything that only a running kernel can answer. */
  readonly connection?: KernelV03Connection;
  mode(): Promise<ModeResult>;
  policyDigest(): Promise<string>;
  handback(reference: HandbackReference): Promise<HandbackRecord["handback"]>;
  /** Repeating this with the same consumer is harmless. */
  consume(consumption: Consumption): Promise<KernelV03Result<"swarm.handback.consume">>;
}

export type AuthoritySource = KernelV03Connection | Authority;

export function authorityOf(source: AuthoritySource, swarmId: string): Authority {
  if (!("session" in source)) return source;
  const { session, kernelHome } = source;
  return {
    connection: source, nodeId: session.nodeId, kernelHome, operatorId: session.principal.id,
    get usable() { return !source.signal.aborted && session.version === "0.3" && session.principal.kind === "operator"; },
    mode: () => source.request("swarm.mode.get", { swarm_id: swarmId }),
    policyDigest: async () => (await source.request("policy.get", { swarm_id: swarmId })).digest,
    handback: reference => readHandback({ swarmId }, source, reference),
    consume: ({ handbackId, handbackDigest, consumerOperationId }) => source.request("swarm.handback.consume", { swarm_id: swarmId,
      handback_id: handbackId, handback_digest: handbackDigest, consumer_operation_id: consumerOperationId }),
  };
}

/** Some steps need a running kernel, whatever the ledger says. */
export function connectionOf({ connection }: Authority): KernelV03Connection {
  if (!connection) throw new EffectsBlocked("kernel_required");
  return connection;
}
