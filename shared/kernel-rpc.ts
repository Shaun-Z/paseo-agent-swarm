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

/** Why the kernel's side could not be read or changed. Nothing was decided then. */
export const decisionRefusals = [
  "kernel_home_not_configured", "kernel_configuration_invalid", "unsupported_platform", "credential_rejected", "foreign_operator",
  "kernel_unavailable", "unsupported_version", "node_mismatch", "enrolment_missing", "fence_missing", "fence_untrusted",
  "installation_mismatch", "generation_mismatch", "revision_mismatch", "transition_in_progress",
  // Only for an earlier action without a kernel: what its ledger, read by the configured binary, says against it.
  "kernel_running", "downgrade_required", "process_running", "home_unusable", "ledger_missing", "ledger_unusable", "ledger_older", "ledger_newer", "corrupt_store",
  "not_found", "output_failed", "binary_outdated", "time_limit", "stopped", "command_failed",
] as const;
export type DecisionRefusal = (typeof decisionRefusals)[number];

/** What an item offers. `send_again` can deliver the message twice. */
export const decisionChoices = ["settled", "send_again", "try_again", "leave", "record_unknown"] as const;
export type DecisionChoice = (typeof decisionChoices)[number];

/** What this plugin knows about an uncertain message. Only `unknown` says nothing about this plugin's own attempt. */
export const messageFacts = ["paseo_accepted", "not_sent", "unknown"] as const;
/** Why an earlier action cannot be recorded as unknown yet. */
export const markerWaits = ["call_running", "recovering", "switch_running", "worker_not_replaced", "newer_worker", "release_pending", "process_running",
  "kernel_unavailable"] as const;

const common = {
  id: z.string().min(1).max(512),
  /** The state that was shown. A decision names it, and any other state refuses the decision. */
  state: z.string().regex(/^[a-f0-9]{64}$/),
  memberId: z.string().optional(), agentId: z.string().optional(), at: z.number().optional(),
  /** Empty if nothing can be decided now. */
  choices: z.array(z.enum(decisionChoices)),
};
const decisionItem = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("message"), seq: z.number(), from: z.string(), summary: z.string(), known: z.enum(messageFacts) }),
  /** Without `agentId`, nobody knows which session "Leave it" would leave running. */
  z.strictObject({ ...common, kind: z.literal("action"), action: z.enum(["create", "reset", "rebind", "archive", "cleanup", "publish", "workspace"]) }),
  z.strictObject({ ...common, kind: z.literal("earlier"), at: z.number(),
    action: z.enum(["message", "create", "reset", "rebind", "archive", "cleanup", "publish", "workspace"]).optional(),
    outcome: z.enum(["accepted", "refused", "not_attempted", "unknown"]), waits: z.enum(markerWaits).optional(),
    /** No kernel answers, so the click itself decides. That needs the downgrade in the terminal first. */
    offline: z.literal(true).optional(),
    /** Who still holds the record, with `release_pending` or `process_running`. */
    owner: z.strictObject({ path: z.string().optional(), pid: z.number().optional() }).optional() }),
  /** After a hand-back, the kernel takes no decision about sessions any more. The user looks at them in Paseo. */
  z.strictObject({ ...common, kind: z.literal("session"), cause: z.enum(["may_still_run", "in_use", "other_labels"]), candidates: z.array(z.string()),
    usedBy: z.string().optional() }),
]);
export type DecisionItem = z.infer<typeof decisionItem>;

const decisions = z.strictObject({
  items: z.array(decisionItem),
  /** Why the list may be old or incomplete. Without the kernel, only an `offline` item can be decided. */
  refusal: z.enum(decisionRefusals).optional(),
  /** Messages that a hand-back left in the kernel alone, so uncertain ones are missing here. */
  unsaved: z.strictObject({ first: z.number(), last: z.number() }).optional(),
});
export type Decisions = z.infer<typeof decisions>;

export const kernelStateRpc = defineRpc({ name: "kernel.state",
  input: z.strictObject({ workspaceId: z.string().min(1).max(256) }),
  output: z.discriminatedUnion("available", [z.strictObject({ available: z.literal(false) }), z.strictObject({ available: z.literal(true), decisions })]) });

/** Decide about one item. Repeat the same call while the approval is open: the one after the approval carries it out. */
export const kernelDecideRpc = defineRpc({ name: "kernel.decide",
  input: z.strictObject({ workspaceId: z.string().min(1).max(256), id: common.id, state: common.state, choice: z.enum(decisionChoices),
    continuation: z.string().regex(/^[a-f0-9]{64}$/) }),
  output: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("unavailable") }),
    /** Nothing has happened yet. `passphrase` is false for an approval that only writes a file on this host. */
    z.strictObject({ state: z.literal("approval"), command: z.string(), expiresAt: z.number(), passphrase: z.boolean() }),
    z.strictObject({ state: z.literal("approval_ended"), reason: z.enum(["expired", "failed"]) }),
    /** The item is not as it was shown, or is gone. Nothing was decided, and an approval for it is not used again. */
    z.strictObject({ state: z.literal("changed") }),
    z.strictObject({ state: z.literal("decided") }),
    /** The kernel may have carried it out. The same call asks for the same operation again. */
    z.strictObject({ state: z.literal("unanswered") }),
    z.strictObject({ state: z.literal("refused"), reason: z.enum(decisionRefusals), /** For the user's terminal. */ command: z.string().optional() }),
  ]) });
export type DecisionInput = z.infer<(typeof kernelDecideRpc)["input"]>;
export type DecisionResult = z.infer<(typeof kernelDecideRpc)["output"]>;
