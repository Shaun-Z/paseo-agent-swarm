import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const workspaceId = z.string().min(1).max(256);
const continuation = z.string().regex(/^[a-f0-9]{64}$/);
const host = z.enum(["isolated", "sandboxed", "mixed", "unknown"]);
const mode = z.enum(["off", "shadow"]);
const number = z.number().int().nonnegative();
const identifier = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const comparatorVersion = z.string().regex(/^[A-Za-z0-9._:/+-]{1,64}$/);
export const shadowOperations = ["direct_send", "capped_send", "drain", "expiry", "agent_open", "agent_turn", "agent_archive",
  "spawn", "spawn_approval", "terminate", "model_guide", "apply", "reset", "reconnect", "restore", "feed", "status"] as const;
const stages = ["submit", "enqueue", "drain", "handoff", "expiry", "outcome"] as const;

const shadowWindow = z.object({ window_id: z.string().regex(/^win_[0-7][0-9A-HJKMNP-TV-Z]{25}$/), state: z.enum(["open", "closed", "discarded"]),
  opened_at: number, closed_at: number.optional(), policy_revision: number, mode_revision: number, control_revision: number,
  baseline_trusted: z.boolean(), control_rollback: z.boolean(), comparator_version: comparatorVersion,
  trust: z.object({ host, members_sandboxed: z.boolean(), operator_approved_baseline: z.boolean() }),
  captures: z.array(z.object({ run_id: identifier, count: number, min_ordinal: number, max_ordinal: number, ordinal_gaps: number,
    ordinal_duplicates: number.optional() })).max(16).optional(),
  captures_truncated: z.boolean().optional(),
});
export const shadowWindowPage = z.object({ windows: z.array(shadowWindow).max(25), next_cursor: z.string().max(1024).optional() });
export const shadowReport = z.object({ window: shadowWindow, rows: z.array(z.object({ operation: z.enum(shadowOperations), stage: z.enum(stages), counts: z.object({
  match: number, expected_difference: number, mismatch: number, incomplete: number, missing: number, late: number, expired: number,
  dropped: number, recorded_only: number.optional(), no_evidence: z.boolean(), by_code: z.record(identifier, number).optional(), codes_truncated: z.boolean().optional(),
}) })).max(102) });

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

export const shadowStateRpc = defineRpc({ name: "shadow.state", input: z.strictObject({ workspaceId }), output: z.object({
  supported: z.boolean(), mode: z.enum(["off", "shadow", "unavailable"]), enrolled: z.boolean(), baseline: z.boolean(), window: z.boolean(),
  configured: z.boolean(), credentials: z.boolean(), connection: z.string(), lastReceipt: z.number().optional(), baselineExpired: z.boolean(),
}) });

export const shadowPrepareRpc = defineRpc({ name: "shadow.operator.prepare", input: z.strictObject({ action: shadowAction, commitment: continuation }),
  output: z.object({ operationId: z.uuid(), expiresAt: z.number(), command: z.string(), detail: z.string().optional() }),
});

export const shadowConsumeRpc = defineRpc({ name: "shadow.operator.consume", input: z.strictObject({ operationId: z.uuid(), continuation }),
  output: z.object({ viewExpiresAt: z.number().optional(), outcome: z.enum(["complete", "starting", "pending"]) }),
});

export const shadowDiagnosticsRpc = defineRpc({ name: "shadow.operator.diagnostics", input: z.strictObject({ workspaceId, continuation,
  windowId: z.string().regex(/^win_[0-7][0-9A-HJKMNP-TV-Z]{25}$/).optional(), cursor: z.string().max(1024).optional(),
}), output: z.object({ windows: shadowWindowPage, report: shadowReport.optional(), localDrops: z.record(identifier, number),
  instrumented: number.optional(),
}) });
