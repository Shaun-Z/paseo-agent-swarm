import type { KernelV03Params, KernelV03Result } from "../../server/kernel-client";

type Outcome = KernelV03Params<"driver.report">["outcome"];
type Row = { state: string; unknown: boolean; epoch: number; /** The `driver_epoch` of the attachment that leased it. */ leasedUnder?: number; /** The human requeued it, so the old lease takes no report any more. */ closed?: boolean };

/**
 * `driver.report` in the order of the kernel: the attachment that leased it (SPEC 14.2, old epochs), then SPEC 7.1 with a
 * closed or older lease, the terminal rule and the new state.
 */
export function reportDelivery(row: Row, epoch: number, outcome: Outcome, driverEpoch: number):
  { state: string } | { code: "stale_lease" | "conflict"; reason?: "epoch_advanced" } {
  if (row.leasedUnder !== driverEpoch) return { code: "conflict", reason: "epoch_advanced" };
  if (row.epoch !== epoch || row.closed || row.state === "queued" || row.state === "admitted") return { code: "stale_lease" };
  const final = outcome.kind === "handed_off" ? "handed_off" : outcome.kind === "refused" && !outcome.retryable ? "failed" : undefined;
  if (row.state !== "dispatching" && row.state !== "uncertain") return row.state === final ? { state: row.state } : { code: "conflict" };
  if (final) row.state = final;
  else if (row.state === "dispatching") row.state = outcome.kind === "uncertain" ? "uncertain" : "queued";
  if (row.state === "uncertain") row.unknown = true;
  // A lease closes when the delivery goes back to the queue.
  if (row.state === "queued") row.closed = true;
  return { state: row.state };
}

type DeliveryEvidence = NonNullable<KernelV03Params<"driver.reconcile">["deliveries"]>[number]["evidence"];
/** Late evidence for one delivery (SPEC 7.1). Undefined: the kernel ignores the entry, and its reply does not name it. */
export function reconcileDelivery(row: Row, epoch: number, evidence: DeliveryEvidence): string | undefined {
  if (row.epoch !== epoch || row.closed || (row.state !== "dispatching" && row.state !== "uncertain") || evidence === "unknown") return;
  if (evidence === "not_attempted") {
    if (row.state === "uncertain") return;
    row.closed = true;
    return row.state = "queued";
  }
  return row.state = evidence === "handed_off" ? "handed_off" : "failed";
}

type IntentRow = Pick<KernelV03Result<"driver.intents">["intents"][number], "state" | "lease_epoch" | "outcome_unknown" | "reason" | "kind">;
type IntentOutcome = KernelV03Params<"driver.intent_report">["outcome"];
/**
 * `driver.intent_report` in the order of the kernel. A lost connection has already ended the lease, so a late report gets
 * `stale_lease` before anybody looks at the attachment.
 */
export function reportIntent(row: IntentRow, epoch: number, outcome: IntentOutcome): { state: string } | { code: "stale_lease" | "conflict" } {
  if (row.lease_epoch === epoch && ["done", "failed", "cancelled"].includes(row.state)) {
    const repeat = outcome.kind === "done" ? row.state === "done"
      : outcome.kind === "refused" && !outcome.retryable && row.state === "failed" && !row.reason;
    return repeat ? { state: row.state } : { code: "conflict" };
  }
  if (row.lease_epoch !== epoch || row.state !== "dispatching") return { code: "stale_lease" };
  row.state = outcome.kind === "done" ? "done" : outcome.kind === "refused" ? outcome.retryable ? "pending" : "failed" : "uncertain";
  if (row.state === "uncertain") row.outcome_unknown = true;
  return { state: row.state };
}

type IntentEvidence = NonNullable<KernelV03Params<"driver.reconcile">["intents"]>[number]["evidence"];
/** Late evidence for one intent, for an `uncertain` one from P3-34 on. */
export function reconcileIntent(row: IntentRow, epoch: number, evidence: IntentEvidence, late: boolean) {
  if (row.lease_epoch !== epoch || (row.state !== "dispatching" && !(late && row.state === "uncertain"))) return;
  if (evidence === "refused") row.state = "failed";
  else if (evidence === "done") {
    if (["archive", "cleanup", "publish"].includes(row.kind)) row.state = "done";
  } else if (row.state === "dispatching") {
    if (evidence === "not_attempted") row.state = "pending";
    else Object.assign(row, { state: "uncertain", outcome_unknown: true });
  }
}
