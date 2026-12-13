import type { z } from "zod";
import { shadowOperations, type shadowReport } from "./shadow-rpc";

export type ShadowOperation = (typeof shadowOperations)[number];

/** What a comparison report proves. The panel and the server use this one rule. */
export function judgeReport({ window, rows, gaps, gaps_truncated }: z.infer<typeof shadowReport>) {
  const paired = new Set<ShadowOperation>(rows.filter(row => !row.counts.no_evidence).map(row => row.operation));
  // The window opened too late to compare the approved Apply. A cut list of gaps can hide that.
  if (gaps_truncated || gaps.some(gap => gap.reason === "apply_before_window")) paired.delete("apply");
  return {
    /** Without this, the report is no evidence at all, and nobody can accept it. */
    usable: window.baseline_trusted && window.trust.operator_approved_baseline && !window.control_rollback &&
      window.state !== "discarded" && window.captures.length > 0,
    /** Operations with differences that nothing explains. Nobody can accept these. */
    differences: shadowOperations.filter(operation => rows.some(row => row.operation === operation && row.counts.mismatch > 0)),
    /** Operations without one compared pair. The user can accept each one. */
    unpaired: shadowOperations.filter(operation => !paired.has(operation)),
  };
}
