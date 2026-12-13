import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { shadowOperations } from "./shadow-rpc";

/** Every reason why a switch to the kernel cannot begin. The panel has one text for each. */
export const switchRefusals = [
  "kernel_home_not_configured", "kernel_configuration_invalid", "unsupported_platform", "credential_rejected", "foreign_operator",
  "kernel_unavailable", "unsupported_version", "node_mismatch",
  "enrolment_missing", "fence_untrusted", "transition_in_progress", "authority_changed", "pending_effect", "stop_unfinished",
  "placement_unverified", "placement_changed", "placement_claimed", "native_unverified",
  "member_without_session", "member_without_parent", "spawn_unfinished", "too_many_members", "update_pending", "settings_changed",
  "spawn_policy_limit", "spawn_policy_outdated", "definition_changed",
  "message_numbers_unreadable", "message_numbers_exhausted",
  "baseline_missing", "comparison_missing", "comparison_unconfirmed", "comparison_differs", "comparison_incomplete",
] as const;
export type SwitchRefusal = (typeof switchRefusals)[number];

const switchReason = z.strictObject({
  reason: z.enum(switchRefusals),
  members: z.array(z.string()).optional(),
  limits: z.array(z.strictObject({ setting: z.string(), value: z.number(), limit: z.number() })).optional(),
  role: z.enum(["operator", "driver"]).optional(),
  operations: z.array(z.enum(shadowOperations)).optional(),
});
export type SwitchReason = z.infer<typeof switchReason>;

export const switchCheck = z.discriminatedUnion("available", [
  z.strictObject({ available: z.literal(false) }),
  z.strictObject({
    available: z.literal(true),
    reasons: z.array(switchReason),
    /** No refusals. The user decides about these. */
    waiting: z.array(z.strictObject({ seq: z.number(), from: z.string(), to: z.string(), summary: z.string() })),
    /** Absent without a confirmation for this window and baseline. `accepted` lists the operations that nobody compared. */
    confirmation: z.strictObject({ confirmedAt: z.number(), accepted: z.array(z.enum(shadowOperations)) }).optional(),
    /** `backgroundWork` is absent if Paseo reports nothing for the session. That is not the same as none. */
    sessions: z.array(z.strictObject({ memberId: z.string(), agentId: z.string(), provider: z.string(), backgroundWork: z.number().optional() })),
  }),
]);
export type SwitchCheck = z.infer<typeof switchCheck>;

export const kernelCheckRpc = defineRpc({ name: "kernel.check",
  input: z.strictObject({ workspaceId: z.string().min(1).max(256) }), output: switchCheck });

/** The user's confirmation of the Shadow report. The server reads the report itself, so the client sends no results. */
export const kernelConfirmRpc = defineRpc({ name: "kernel.confirm-comparison",
  input: z.strictObject({ workspaceId: z.string().min(1).max(256), continuation: z.string().regex(/^[a-f0-9]{64}$/),
    /** Operations without a compared pair that the user accepts, one by one. */
    accept: z.array(z.enum(shadowOperations)).max(shadowOperations.length) }),
  output: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("unavailable") }),
    /** The kernel shows its report only after this command. Then confirm again. */
    z.strictObject({ state: z.literal("approval"), command: z.string(), expiresAt: z.number() }),
    /** Nothing was saved: there is no open window, or its report is no evidence. */
    z.strictObject({ state: z.literal("unusable") }),
    /** The switch stays refused while one of the lists has an entry. */
    z.strictObject({ state: z.literal("saved"), differences: z.array(z.enum(shadowOperations)), missing: z.array(z.enum(shadowOperations)) }),
  ]) });
