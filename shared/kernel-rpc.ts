import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { shadowOperations } from "./shadow-rpc";

/** The paths of this host's kernel. The files with the tokens are the user's, and no token is ever sent to the app. */
export const primarySettings = defineSettings({
  id: "kernel-primary", scope: "host", version: 1,
  schema: z.strictObject({
    kernelHome: z.string().optional(),
    binaryPath: z.string().optional(),
    binarySha256: z.string().optional(),
    operatorTokenPath: z.string().optional(),
    driverTokenPath: z.string().optional(),
  }),
});
export type PrimarySettings = z.output<typeof primarySettings.schema>;
export const primarySettingNames = ["kernelHome", "binaryPath", "binarySha256", "operatorTokenPath", "driverTokenPath"] as const;

/** What works differently under the kernel (SPEC §13.5). The user confirms all of them for every switch. */
export const behaviourDifferences = ["member_level_lease_authorization", "label_routing_recovery", "manual_approval_pending", "round_robin_order",
  "native_provider_block"] as const;

/** Every reason why a switch to the kernel cannot begin. The panel has one text for each. */
export const switchRefusals = [
  "kernel_home_not_configured", "kernel_configuration_invalid", "unsupported_platform", "credential_rejected", "foreign_operator",
  "kernel_unavailable", "unsupported_version", "node_mismatch",
  "enrolment_missing", "fence_untrusted", "kernel_home_changed", "transition_in_progress", "authority_changed", "pending_effect", "stop_unfinished",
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
  /** The kernel home that the Swarm's record names. */
  home: z.string().optional(),
  operations: z.array(z.enum(shadowOperations)).optional(),
});
export type SwitchReason = z.infer<typeof switchReason>;

export const switchCheck = z.discriminatedUnion("available", [
  z.strictObject({ available: z.literal(false) }),
  z.strictObject({
    available: z.literal(true),
    reasons: z.array(switchReason),
    /** No refusals. The user decides about these. */
    waiting: z.array(z.strictObject({ seq: z.number(), from: z.string(), to: z.string(), summary: z.string(),
      /** The recipient stopped after an error and has not shown yet that it can work again. The switch starts only if the user gives these messages up. */ out: z.literal(true).optional() })),
    /** Absent without a confirmation for this window and baseline. `accepted` lists the operations that nobody compared. */
    confirmation: z.strictObject({ confirmedAt: z.number(), accepted: z.array(z.enum(shadowOperations)) }).optional(),
    /** Of everything that the user agrees to. A switch names it, and starts only if a new check gives the same one. */
    digest: z.string(),
    /** `backgroundWork` is absent if Paseo reports nothing for the session. That is not the same as none. */
    sessions: z.array(z.strictObject({ memberId: z.string(), agentId: z.string(), provider: z.string(), backgroundWork: z.number().optional() })),
  }),
]);
export type SwitchCheck = z.infer<typeof switchCheck>;

export const settingProblems = ["required", "not_absolute", "not_found", "unusable", "sha_format", "sha_mismatch", "home_in_use",
  /** Without a setting: this host's own folders or its Projects could not be read, so nothing was checked. */ "host_unchecked"] as const;
const settingProblem = z.strictObject({ setting: z.enum(primarySettingNames).optional(), problem: z.enum(settingProblems) });
export type SettingProblem = z.infer<typeof settingProblem>;
const settingText = z.string().max(4096).optional();

/** For the form: what this host suggests, and every problem of `values`. The form saves them through the SDK afterwards. */
export const kernelSettingsRpc = defineRpc({ name: "kernel.check-settings",
  input: z.strictObject({ values: z.strictObject({ kernelHome: settingText, binaryPath: settingText, binarySha256: settingText, operatorTokenPath: settingText,
    driverTokenPath: settingText }).optional() }),
  output: z.discriminatedUnion("available", [
    z.strictObject({ available: z.literal(false) }),
    z.strictObject({ available: z.literal(true),
      /** From the Shadow setup. */
      suggested: z.strictObject({ kernelHome: z.string().optional(), binaryPath: z.string().optional(), binarySha256: z.string().optional() }),
      /** Protected Swarms, and those in a run, need exactly this home. */
      home: z.strictObject({ path: z.string(), teams: z.array(z.string()) }).optional(),
      /** Swarms that Paseo serves, if their records name another home than the new one in `values`. They cannot switch with it. */
      left: z.array(z.string()),
      problems: z.array(settingProblem) }),
  ]) });
export type SettingsCheck = z.infer<(typeof kernelSettingsRpc)["output"]>;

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

/** Why the kernel's side could not be read or changed. */
export const decisionRefusals = [
  "kernel_home_not_configured", "kernel_configuration_invalid", "unsupported_platform", "credential_rejected", "foreign_operator",
  "kernel_unavailable", "unsupported_version", "node_mismatch", "enrolment_missing", "fence_missing", "fence_untrusted", "kernel_home_changed",
  "installation_mismatch", "generation_mismatch", "revision_mismatch", "transition_in_progress",
  // Only for an earlier action without a kernel: what its ledger, read by the configured binary, says against it.
  "kernel_running", "downgrade_required", "process_running", "home_unusable", "ledger_missing", "ledger_unusable", "ledger_older", "ledger_newer", "corrupt_store",
  "not_found", "output_failed", "binary_outdated", "time_limit", "stopped", "command_failed",
  /** Something that this list does not know. The plugin log has its name. */
  "failed",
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
    owner: z.strictObject({ path: z.string().optional(), pid: z.number().optional(),
      /** The process of this plugin itself, so the daemon has to be restarted. */ self: z.literal(true).optional() }).optional() }),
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

const workspace = z.string().min(1).max(256);
/** A reason that can be new or come from the kernel. The panel has a general text for one that it does not know. */
const code = z.string().max(300);
const lostMessage = z.strictObject({ seq: z.number(), from: z.string(), to: z.string(), summary: z.string().optional(), outcome: z.enum(["not_sent", "uncertain"]) });
const namedSession = z.strictObject({ memberId: z.string().optional(), agentId: z.string().optional(), usedBy: z.string().optional() });

/** How the last switch or hand-back on this host ended. */
export const lastRun = z.strictObject({
  to: z.enum(["kernel", "native"]), at: z.number(), state: z.enum(["switched", "returned", "cancelled"]), reason: code.optional(),
  messages: z.array(lostMessage),
});
export type LastRun = z.infer<typeof lastRun>;
export const sessionGroups = ["archived", "mayStillRun", "unexplained", "inUse", "mislabelled", "withoutReceipt"] as const;
const handbackDetails = z.strictObject({
  sessions: z.strictObject(Object.fromEntries(sessionGroups.map(group => [group, z.array(namedSession)])) as Record<(typeof sessionGroups)[number], z.ZodArray<typeof namedSession>>),
  spawningStopped: z.boolean(), unpublishedApply: z.boolean(), reformatted: z.boolean(),
  /** Local evidence that could not be read. */
  lost: z.array(z.string()),
});
export type HandbackDetails = z.infer<typeof handbackDetails>;

export const runSteps = ["checking", "closing", "moving", "finishing", "cancelling", "draining", "reading", "approving"] as const;
const openRun = z.strictObject({
  to: z.enum(["kernel", "native"]),
  /** In this process. Every other open run waits for the user. */
  running: z.boolean(),
  step: z.enum(runSteps).optional(), since: z.number().optional(),
  /** The end of the drain, or of the approval. */
  until: z.number().optional(), command: z.string().optional(),
  /** Whether the last step may have been sent. From then on, only the kernel's record says how this ends. */
  committed: z.boolean(),
});
export type OpenRun = z.infer<typeof openRun>;

export const reloadCauses = ["not_checked", "ready", "turn_running", "background_commands", "message_on_its_way", "message_unclear", "apply_pending",
  "binding_unverified", "unreadable", "failed"] as const;
const waitingReload = z.strictObject({ memberId: z.string(), agentId: z.string(), cause: z.enum(reloadCauses),
  count: z.number().optional(), own: z.array(z.number()).optional(), others: z.array(z.number()).optional() });
export type WaitingReload = z.infer<typeof waitingReload>;

const kernelState = z.strictObject({
  /** Who serves the Swarm, by this host's records. `closed`: nobody, until the open run has ended. */
  charge: z.enum(["paseo", "kernel", "closed"]),
  enrolled: z.boolean(),
  /** What the settings do not name yet. */
  missing: z.array(z.enum(primarySettingNames)),
  supported: z.boolean(),
  /** Why this host's own records cannot be read. Then `charge` is not certain. */
  blocked: code.optional(),
  /** What the kernel's records take on its disk. Absent if that cannot be told now. */
  ledgerBytes: z.int().min(1).optional(),
  run: openRun.optional(),
  /** Why the last attempt in this process did not finish. */
  failed: code.optional(),
  /** The settings of the definition that `failed` is about. */
  failedFields: z.array(z.string()).optional(),
  /** Only while the kernel is in charge. Without an answer, the last known values. */
  kernel: z.strictObject({
    answers: z.boolean(), confirmedAt: z.number().optional(), waiting: z.number().optional(), uncertain: z.number().optional(),
    /** The kernel says that the Swarm was handed back in the terminal. */
    returned: z.boolean(),
    /** The connection that delivers. Absent while none was started. */
    delivery: z.strictObject({ state: z.enum(["connecting", "running", "waiting", "blocked", "stopped"]), reason: code.optional(), since: z.number() }).optional(),
  }).optional(),
  reloads: z.array(waitingReload),
  last: lastRun.extend({ details: handbackDetails.optional() }).optional(),
  decisions,
  /** Protected Swarms of the same Project whose Workspace is gone. Every request takes the Workspace ID named here. */
  stranded: z.array(z.strictObject({ workspaceId: z.string(), teamId: z.string(), /** The old name, or the ID if Paseo no longer knows it. */ workspace: z.string() })),
});
export type KernelState = z.infer<typeof kernelState>;

export const kernelStateRpc = defineRpc({ name: "kernel.state",
  input: z.strictObject({ workspaceId: workspace }),
  output: z.discriminatedUnion("available", [z.strictObject({ available: z.literal(false) }), kernelState.extend({ available: z.literal(true) })]) });

/** `started` only says that the run goes on. `kernel.state` shows what becomes of it. */
const runAnswer = [z.strictObject({ state: z.literal("unavailable") }), z.strictObject({ state: z.literal("started") }),
  z.strictObject({ state: z.literal("refused"), reason: code })] as const;

/** The messages that wait in the kernel for members that cannot work. A hand-back ends them. */
export const kernelHeldRpc = defineRpc({ name: "kernel.held",
  input: z.strictObject({ workspaceId: workspace }),
  output: z.discriminatedUnion("state", [z.strictObject({ state: z.literal("unavailable") }),
    /** The kernel did not answer. This never holds up a hand-back. */ z.strictObject({ state: z.literal("unknown") }),
    z.strictObject({ state: z.literal("read"), messages: z.array(z.strictObject({ seq: z.number(), from: z.string(), to: z.string(), summary: z.string() })) })]) });

/** Start a switch to the kernel, or a hand-back to Paseo. */
export const kernelStartRpc = defineRpc({ name: "kernel.start",
  input: z.discriminatedUnion("to", [
    z.strictObject({ to: z.literal("kernel"), workspaceId: workspace, digest: z.string().max(100), confirmed: z.array(z.enum(behaviourDifferences)).max(behaviourDifferences.length),
      /** Reloads after the switch may end background commands. Otherwise each one waits for them. */
      endBackgroundWork: z.boolean(),
      /** Give up the messages that the check marks as `out`. */
      giveUp: z.boolean().optional() }),
    z.strictObject({ to: z.literal("native"), workspaceId: workspace,
      /** The numbers of `kernel.held` that the user has seen. Absent if that list could not be read, and then nothing is compared. */
      seen: z.array(z.int().min(1)).optional() }),
  ]),
  output: z.discriminatedUnion("state", [...runAnswer, /** The check finds something else than the user saw. */ z.strictObject({ state: z.literal("changed") })]) });

/** Continue or cancel the open run, or show the terminal commands for a hand-back without a kernel. */
export const kernelRunRpc = defineRpc({ name: "kernel.run",
  input: z.strictObject({ workspaceId: workspace, action: z.enum(["continue", "cancel", "commands", "prepare_again"]) }),
  output: z.discriminatedUnion("state", [...runAnswer,
    z.strictObject({ state: z.literal("commands"), status: z.string(), prepare: z.string(), downgrade: z.string() })]) });

/** Reload one session that may still use Paseo messages. The Driver loop applies the same rule again before it does so. */
export const kernelReloadRpc = defineRpc({ name: "kernel.reload",
  input: z.strictObject({ workspaceId: workspace, agentId: workspace, endBackgroundWork: z.boolean().optional(), acceptedUnclear: z.array(z.int().min(1)).max(1024).optional() }),
  output: z.discriminatedUnion("state", [z.strictObject({ state: z.literal("unavailable") }), z.strictObject({ state: z.literal("requested") }),
    z.strictObject({ state: z.literal("not_waiting") }), z.strictObject({ state: z.literal("refused"), reason: z.string().max(300) })]) });

/** Decide about one item. Repeat the same call while the approval is open: the one after the approval carries it out. */
export const kernelDecideRpc = defineRpc({ name: "kernel.decide",
  input: z.strictObject({ workspaceId: z.string().min(1).max(256), id: common.id, state: common.state, choice: z.enum(decisionChoices),
    continuation: z.string().regex(/^[a-f0-9]{64}$/) }),
  output: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("unavailable") }),
    /** Nothing has happened yet. `passphrase` is false for an approval that only writes a file on this host. */
    z.strictObject({ state: z.literal("approval"), command: z.string(), expiresAt: z.number(), passphrase: z.boolean() }),
    z.strictObject({ state: z.literal("approval_ended"), reason: z.enum(["expired", "failed"]) }),
    /**
     * The item is not as it was shown, or is gone. This call decided nothing, and an approval for it is not used again. An earlier
     * call whose answer was lost can have carried it out.
     */
    z.strictObject({ state: z.literal("changed") }),
    z.strictObject({ state: z.literal("decided") }),
    /** The kernel may have carried it out. The same call asks for the same operation again. */
    z.strictObject({ state: z.literal("unanswered") }),
    z.strictObject({ state: z.literal("refused"), reason: z.enum(decisionRefusals), /** For the user's terminal. */ command: z.string().optional() }),
  ]) });
/**
 * Give up an approval that was asked for with the same values. It decides nothing. `kept` means that nothing is remembered for
 * these values, for example after a restart, or that a file may still be there. The command may still run then.
 */
export const kernelWithdrawRpc = defineRpc({ name: "kernel.withdraw",
  input: kernelDecideRpc.input,
  output: z.strictObject({ state: z.enum(["unavailable", "withdrawn", "kept"]) }) });
export type WithdrawResult = z.infer<(typeof kernelWithdrawRpc)["output"]>;

export type DecisionInput = z.infer<(typeof kernelDecideRpc)["input"]>;
export type DecisionResult = z.infer<(typeof kernelDecideRpc)["output"]>;
