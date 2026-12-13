import type { DriverAttachment } from "./attachment";
import type { DrainPermit } from "./drain-permit";
import type { EffectGate } from "./effect-gate";
import type { FenceStore } from "./fence-store";
import type { IntentExecution } from "./intent-executor";
import type { MessageExecution } from "./message-executor";

export type EffectStep =
  | { state: "idle" }
  | { state: "settled"; itemRef?: string; reason?: string }
  /** `paused`: nothing ran. `recovered`: the kernel has the outcome of what ran. `blocked`: no further effect may start. */
  | { state: "paused" | "recovered" | "blocked"; itemRef?: string; reason: string };

type Executor = { runNext(attachment: DriverAttachment, permit?: DrainPermit): Promise<IntentExecution | MessageExecution> };

/** Run at most one leased effect, and finish its record if the report was lost. The caller decides how often to try again. */
export async function runEffect(executor: Executor, { fence, gate, attachment, permit, recover }: {
  fence: FenceStore; gate: EffectGate; attachment: DriverAttachment; permit?: DrainPermit; recover: () => Promise<boolean>;
}): Promise<EffectStep> {
  const done = await executor.runNext(attachment, permit);
  if (done.state === "idle") return { state: "idle" };
  const itemRef = "deliveryId" in done ? done.deliveryId : "intentId" in done ? done.intentId : undefined;
  const item = itemRef ? { itemRef } : {};
  // The kernel offers such an intent again at once. Counting it as settled would repeat it without a break.
  if (done.state === "refused" && "kernelState" in done && done.kernelState === "pending") {
    return { state: "paused", ...item, reason: done.reason ?? "effect_refused" };
  }
  if (done.state !== "paused") return { state: "settled", ...item, ...(done.reason && { reason: done.reason }) };
  const reason = done.reason ?? "effect_paused";
  if (attachment.signal.aborted) return { state: "blocked", ...item, reason };
  if (!await gate.pending(fence)) return { state: "paused", ...item, reason };
  // The kernel may have closed the claim while its effect ran, for example after a termination. Nothing is repeated.
  if (!await recover().catch(() => false)) return { state: "blocked", ...item, reason };
  // The kernel keeps an unclear message as `uncertain` and does not offer it again, so this is not a reason to slow down.
  if ("deliveryId" in done && reason === "outcome_unknown") return { state: "settled", ...item, reason };
  return { state: "recovered", ...item, reason };
}
