import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const workspaceId = z.string().min(1).max(256);
const continuation = z.string().regex(/^[a-f0-9]{64}$/);
const host = z.enum(["isolated", "sandboxed", "mixed", "unknown"]);
const mode = z.enum(["off", "shadow"]);
const number = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const identifier = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const comparatorVersion = z.string().regex(/^[A-Za-z0-9._:/+-]{1,64}$/);
export const shadowKey = z.string().regex(/^[\x20-\x7E]{1,128}$/);
export const shadowCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const cursor = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const windowId = z.string().regex(/^win_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const observerId = z.string().regex(/^obs_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
export const shadowScope = z.strictObject({ project_ref: identifier, workspace_ref: identifier });
export const shadowOperations = ["direct_send", "capped_send", "drain", "expiry", "agent_open", "agent_turn", "agent_archive",
  "spawn", "spawn_approval", "terminate", "model_guide", "apply", "reset", "reconnect", "restore", "feed", "status"] as const;
const stages = ["submit", "enqueue", "drain", "handoff", "expiry", "outcome"] as const;

export const shadowWindowReceipt = z.strictObject({ window_id: windowId, opened_at: number, closed_window_id: windowId.optional() });
const shadowWindow = z.strictObject({ window_id: windowId, state: z.enum(["open", "closed", "discarded"]), scope: shadowScope.optional(),
  opened_at: number, closed_at: number.optional(), discarded_at: number.optional(), observed_from: number.optional(),
  policy_revision: number, mode_revision: number, control_revision: number, observer: observerId,
  open_operation_id: shadowKey, close_operation_id: shadowKey.optional(), discard_operation_id: shadowKey.optional(),
  baseline_trusted: z.boolean(), control_rollback: z.boolean(), comparator_version: comparatorVersion,
  trust: z.strictObject({ host, members_sandboxed: z.boolean(), operator_approved_baseline: z.boolean() }),
  captures: z.array(z.strictObject({ run_id: shadowKey, count: number, min_ordinal: number, max_ordinal: number, ordinal_gaps: number,
    ordinal_duplicates: number })).max(16),
  captures_truncated: z.boolean(),
});
export const shadowWindowPage = z.strictObject({ windows: z.array(shadowWindow).max(200), next_cursor: cursor.optional() });
export const shadowReport = z.strictObject({ window: shadowWindow, rows: z.array(z.strictObject({ operation: z.enum(shadowOperations), stage: z.enum(stages), counts: z.strictObject({
  match: number, expected_difference: number, mismatch: number, incomplete: number, missing: number, late: number, expired: number,
  dropped: number, recorded_only: number, no_evidence: z.boolean(),
  by_code: z.record(shadowCode, number).refine(codes => Object.keys(codes).length <= 256), codes_truncated: z.boolean(),
}) })).max(102), gaps: z.array(z.strictObject({ source: z.enum(["observer", "kernel"]), reason: z.string().max(64),
  count: number, from: number, to: number })).max(256), gaps_truncated: z.boolean() });

export const shadowAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("configure"), path: z.string().min(1).max(4096), sha256: continuation.optional() }),
  z.strictObject({ action: z.literal("start") }),
  z.strictObject({ action: z.literal("credentials") }),
  z.strictObject({ action: z.literal("enrol"), workspaceId }),
  z.strictObject({ action: z.literal("mode"), workspaceId, mode, host, membersSandboxed: z.boolean() }),
  z.strictObject({ action: z.literal("apply"), workspaceId }),
  z.strictObject({ action: z.literal("diagnostics"), workspaceId }),
]);
export type ShadowAction = z.infer<typeof shadowAction>;

/** What the panel shows about a kernel request that needs the Operator's passphrase. */
const passphraseApproval = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("waiting"), id: z.uuid(), method: z.string(), command: z.string(), expiresAt: z.number() }),
  // One approval at a time waits on the host. This one belongs to another Workspace.
  z.strictObject({ state: z.literal("elsewhere") }),
  z.strictObject({ state: z.enum(["expired", "cancelled", "too_large", "failed"]) }),
]);

export const shadowStateRpc = defineRpc({ name: "shadow.state", input: z.strictObject({ workspaceId }), output: z.object({
  supported: z.boolean(), mode: z.enum(["off", "shadow", "unavailable"]), enrolled: z.boolean(), baseline: z.boolean(), window: z.boolean(),
  configured: z.boolean(), credentials: z.boolean(), connection: z.string(), lastReceipt: z.number().optional(), baselineExpired: z.boolean(),
  /** The last Apply did not certainly reach the kernel, and nothing repeats it. */
  baselineUnconfirmed: z.boolean().optional(),
  approval: passphraseApproval.optional(),
}) });

export const shadowPrepareRpc = defineRpc({ name: "shadow.operator.prepare", input: z.strictObject({ action: shadowAction, commitment: continuation }),
  output: z.object({ operationId: z.uuid(), expiresAt: z.number(), command: z.string(), detail: z.string().optional() }),
});

export const shadowConsumeRpc = defineRpc({ name: "shadow.operator.consume", input: z.strictObject({ operationId: z.uuid(), continuation }),
  output: z.object({ viewExpiresAt: z.number().optional(), outcome: z.enum(["complete", "starting", "pending", "approval"]) }),
});

export const shadowCancelRpc = defineRpc({ name: "shadow.operator.cancel", input: z.strictObject({ workspaceId, id: z.uuid() }),
  output: z.object({ cancelled: z.boolean() }),
});

export const shadowDiagnosticsRpc = defineRpc({ name: "shadow.operator.diagnostics", input: z.strictObject({ workspaceId, continuation,
  windowId: windowId.optional(), cursor: cursor.optional(),
}), output: z.object({ windows: shadowWindowPage.optional(), report: shadowReport.optional(), localDrops: z.record(identifier, number),
  instrumented: number.optional(),
  /** The kernel shows its records only after this command. Then ask again. */
  approval: z.strictObject({ command: z.string(), expiresAt: z.number() }).optional(),
}) });

export const shadowClassifications = ["match", "expected_difference", "mismatch", "incomplete", "recorded_only"] as const;
const nativeOutcomes = ["allow", "deny", "queued", "expired", "uncertain", "handed_off", "error"] as const;
const stageClassification = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("match") }),
  z.strictObject({ kind: z.literal("expected_difference"), code: shadowCode }),
  z.strictObject({ kind: z.literal("mismatch"), code: shadowCode }),
  z.strictObject({ kind: z.literal("incomplete"), missing: z.array(shadowCode).min(1).max(16)
    .refine(codes => new Set(codes).size === codes.length) }),
  z.strictObject({ kind: z.literal("recorded_only") }),
]);
const stageRecord = z.strictObject({
  window_id: windowId, observation_id: shadowKey, attempt_id: shadowKey,
  operation: z.enum(shadowOperations), stage: z.enum(stages), observed_at: number, recorded_at: number, policy_revision: number,
  native: z.strictObject({ outcome: z.enum(nativeOutcomes), cause: shadowCode.optional() }),
  kernel: z.strictObject({ outcome: z.enum([...nativeOutcomes, "unavailable"]), cause: shadowCode.optional() }),
  classification: stageClassification, comparator_version: comparatorVersion, fact_high_water: number,
  simulated_seq: number.optional(), native_alias: number.optional(),
  capture: z.strictObject({ run_id: shadowKey, ordinal: number }), observer: observerId,
});
export const shadowStagesRpc = defineRpc({ name: "shadow.operator.stages", input: z.strictObject({
  workspaceId, continuation, windowId, operation: z.enum(shadowOperations).optional(), stage: z.enum(stages).optional(),
  classification: z.enum(shadowClassifications).optional(), attempt_id: shadowKey.optional(), code: shadowCode.optional(), cursor: cursor.optional(),
}), output: z.strictObject({ stages: z.array(stageRecord).max(200), next_cursor: cursor.optional() }) });
