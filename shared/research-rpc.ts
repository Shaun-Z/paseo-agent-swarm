import { MemberMigrationRequestSchema, MigrationConfirmSchema, MigrationPreviewSchema, MigrationResultSchema, MigrationTargetSchema } from "./member-migration";
import { ConcurrencyPolicySchema, ConcurrencyStatusSchema } from "./concurrency-policy";
import { SpawnPolicySchema, SpawnRateStatusSchema } from "./spawn-policy";
import { GeneratedFeedEventSchema } from "./swarm-spawn";
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { QUOTA_GAPS } from "./member-backup";
import { OutageReasonSchema, OutageViewSchema } from "./member-outage";
import { AgentProfileSchema, LaunchSchema, MemberSchema, PackageResearchTeamSchema, ResearchIdSchema, ResearchRoleSchema, ResearchTeamSchema } from "./research-team";
import { SessionSettingsSchema } from "./member-settings";
import { GitChangeSchema } from "./git-team";
import { StructuredFeedMessageSchema } from "./team-feed";
import { utf8Bytes } from "./swarm-proposal";
import { ModelGuideMigrationConflictsSchema, ModelGuideViewSchema } from "./model-guide";
const target = z.union([z.object({ workspaceId: z.string() }), z.object({ projectId: z.string() })]);
export const researchGitFetchRpc = defineRpc({ name: "research.git.fetch", input: target.and(z.object({ repository: z.string().trim().min(1), ref: z.string().trim().default("HEAD") })), output: z.object({
  sourceId: z.string(), commit: z.string(), configFiles: z.array(z.string()),
}) });
export const researchGitCompareRpc = defineRpc({ name: "research.git.compare", input: target.and(z.object({ sourceId: z.string(), configFile: z.string(), workspaceName: z.string().trim().optional() })), output: z.object({
  planId: z.string(), commit: z.string(), configFile: z.string(), before: ResearchTeamSchema.nullable(), incoming: ResearchTeamSchema, changes: z.array(GitChangeSchema),
}) });
export const researchGitImportRpc = defineRpc({ name: "research.git.import", input: target.and(z.object({ planId: z.string(), selected: z.array(z.string()).min(1) })), output: z.object({ file: z.string(), team: ResearchTeamSchema, changedFiles: z.array(z.string()) }) });
export const researchPromptFilesRpc = defineRpc({ name: "research.prompt-files", input: target.and(z.object({ directory: z.string().default("") })), output: z.object({
  directory: z.string(), parent: z.string().nullable(), truncated: z.boolean(),
  entries: z.array(z.object({ name: z.string(), path: z.string(), kind: z.enum(["file", "directory"]) })),
}) });
export const researchBrowseHostRpc = defineRpc({ name: "research.browse-host", input: target.and(z.object({ directory: z.string().default("") })), output: z.object({
  directory: z.string(), parent: z.string().nullable(), projectRoot: z.string(), home: z.string(), truncated: z.boolean(),
  entries: z.array(z.object({ name: z.string(), path: z.string(), kind: z.enum(["file", "directory"]) })),
}) });
/** Model, mode and thinking the client pushes through a running member's composer. Options are applied by the server. */
export const LiveSettingsSchema = z.object({ model: z.string().optional(), modeId: z.string().optional(), thinkingOptionId: z.string().optional() });
export const LiveUpdateSchema = z.object({ memberId: z.string(), agentId: z.string(), fingerprint: z.string(), settings: LiveSettingsSchema });
export type LiveUpdate = z.infer<typeof LiveUpdateSchema>;
export const MemberStateSchema = z.object({
  id: z.string(), agentId: z.string().nullable(), status: z.string(), pending: z.boolean(), error: z.string().nullable(),
  sessionSettings: SessionSettingsSchema.nullable(), settingsChanged: z.boolean(),
  staleSessionIds: z.array(z.string()).optional(),
  spawnParentMemberId: ResearchIdSchema.optional(),
  /** A model, mode or thinking change that was not confirmed yet; the panel and dashboard retry it on mount. */
  liveUpdate: LiveUpdateSchema.optional(),
  /** Present while the member cannot work after a failed turn. */
  outage: OutageViewSchema.optional(),
  /** Present while the member works on its backup launch. `reason` and `retryAfterMs` are about the primary. Without `reason`, it had little quota left. */
  onBackup: z.object({ since: z.iso.datetime(), reason: OutageReasonSchema.optional(), retryAfterMs: z.number().optional() }).optional(),
  /** A move has started and "continue" has not been sent yet. */
  moving: z.enum(["backup", "primary"]).optional(),
  /** The definition has conditions for an automatic switch that the user has not applied. They do nothing. */
  conditionsNotApplied: z.literal(true).optional(),
  /** The applied condition for remaining quota cannot act, because Paseo has no reading of the account that counts. */
  quotaGap: z.enum(QUOTA_GAPS).optional(),
});
export const researchProposalsRpc = defineRpc({ name: "research.proposals", input: z.object({ workspaceId: z.string() }), output: z.object({
  proposals: z.array(ModelGuideViewSchema),
  migrationConflicts: ModelGuideMigrationConflictsSchema.optional(),
}) });
export const researchSpawnPolicyRpc = defineRpc({ name: "research.spawn-policy.set", input: z.object({
  workspaceId: z.string(), policy: SpawnPolicySchema,
}), output: SpawnPolicySchema });
export const researchConcurrencySetRpc = defineRpc({ name: "research.concurrency.set", input: z.object({
  workspaceId: z.string(), policy: ConcurrencyPolicySchema.nullable(),
}), output: ConcurrencyPolicySchema.nullable() });
/**
 * Present only if the swarm kernel is involved. `unknown`: the members may have ended, and the same click checks again.
 * `unavailable`: nothing was changed. The sessions may still be running.
 * `switching`: a member cannot be removed at this point of a switch or hand-back. Nothing was changed.
 * `switch_cancelled`: Stop All cancelled the open switch and ended the members in Paseo.
 * `after_switch`, `after_handback`: Stop All is saved and continues by itself, at the latest when the switch or hand-back ends.
 */
const KernelStopSchema = z.object({ state: z.enum(["stopped", "unknown", "unavailable", "switching", "switch_cancelled", "after_switch", "after_handback"]),
  /** What has to finish before the sessions of the ended members are archived. */
  sessionsEnd: z.enum(["switch", "handback"]).optional(),
  /** The waiting Stop All could not be saved. A restart of the plugin loses it. */
  unsaved: z.literal(true).optional(),
  sessions: z.array(z.object({ memberId: ResearchIdSchema.optional(), agentId: z.string().optional() })),
  /** Paseo could not list its sessions, so an empty list proves nothing. */
  unlisted: z.literal(true).optional() });
export type KernelStop = z.infer<typeof KernelStopSchema>;
export const researchStopGeneratedRpc = defineRpc({ name: "research.generated.stop-all", input: z.object({
  workspaceId: z.string(),
}), output: z.object({ terminated: z.array(ResearchIdSchema), failed: z.array(ResearchIdSchema), kernel: KernelStopSchema.optional() }) });
const promotionSelection = z.array(z.strictObject({
  memberId: ResearchIdSchema, specMemberId: ResearchIdSchema.optional(), specRoleId: ResearchIdSchema.optional(),
})).min(1).max(32);
const promotionRequest = z.object({ workspaceId: z.string(), members: promotionSelection });
export const researchPromotionPreviewRpc = defineRpc({
  name: "research.generated-member.promotion-preview", input: promotionRequest, output: z.object({
    promotionId: z.uuid(), previewHash: z.hash("sha256"),
    items: z.array(z.object({
      memberId: ResearchIdSchema, role: ResearchRoleSchema, member: MemberSchema,
      promptPath: z.string(), keepsSession: z.boolean(),
    })),
  }),
});
export const researchPromotionConfirmRpc = defineRpc({
  name: "research.generated-member.promote",
  input: promotionRequest.extend({ promotionId: z.uuid(), previewHash: z.hash("sha256") }),
  output: z.object({ memberIds: z.array(ResearchIdSchema) }),
});
export const researchGeneratedRemoveRpc = defineRpc({ name: "research.generated-member.remove", input: z.object({
  workspaceId: z.string(), memberId: ResearchIdSchema,
}), output: z.object({ memberId: ResearchIdSchema, kernel: KernelStopSchema.optional() }) });
export const researchModelGuideReviewRpc = defineRpc({ name: "research.model-guide.review", input: z.object({
  workspaceId: z.string(), proposalId: z.uuid(), decision: z.enum(["approve", "reject"]),
}), output: z.object({ status: z.enum(["approved", "rejected"]) }) });
export const HINT_IDS = ["proposals-empty", "promote", "spawn-grant", "spawn-roles", "manual-spawn"] as const;
export const HintIdSchema = z.enum(HINT_IDS, { error: "Unknown hint ID." });
export type HintId = z.infer<typeof HintIdSchema>;
export const HintRoleIdsSchema = z.array(ResearchIdSchema).max(64).transform(ids => [...new Set(ids)].sort());
export const DismissedHintsSchema = z.array(HintIdSchema).max(HINT_IDS.length)
  .refine(hints => new Set(hints).size === hints.length);
export const researchDismissHintRpc = defineRpc({
  name: "research.hint.dismiss",
  input: z.object({ workspaceId: z.string(), teamId: ResearchIdSchema, hintId: HintIdSchema, roleIds: HintRoleIdsSchema.optional() })
    .refine(input => (input.hintId === "spawn-roles") === (input.roleIds !== undefined), {
      path: ["roleIds"], error: "Role IDs are required for spawn-roles and are only accepted for that hint.",
    }),
  output: z.object({ hintId: HintIdSchema }),
});
/** Present only while the swarm kernel is in charge of the Swarm. `confirmedAt` is when the kernel last answered. */
const KernelStateSchema = z.object({ state: z.enum(["connected", "unavailable"]), confirmedAt: z.number().optional() });
export const researchReadRpc = defineRpc({ name: "research.read", input: target, output: z.object({
  project: z.object({ id: z.string(), name: z.string(), root: z.string() }), workspace: z.string().nullable(),
  file: z.string().nullable(), team: PackageResearchTeamSchema.nullable(),
  titleConflicts: z.array(z.object({ first: z.string(), second: z.string() })).optional(),
  bindingWarnings: z.array(z.string()).optional(),
  generatedMembers: z.array(MemberSchema).optional(),
  concurrencyStatus: ConcurrencyStatusSchema.optional(),
  kernel: KernelStateSchema.optional(),
  spawnRateStatus: SpawnRateStatusSchema.optional(),
  /** The path of a damaged outage file. Its members are shown as able to work. */
  unreadableOutages: z.string().optional(),
  /** Whether the plugin sends "continue" by itself after an outage. Saved on this host only. */
  automaticContinue: z.boolean().optional(),
  dismissedHints: DismissedHintsSchema.optional(),
  teamIdEditable: z.boolean().optional(),
  profiles: z.array(AgentProfileSchema), bindings: z.record(z.string(), z.string()),
  identities: z.record(z.string(), z.string()), members: z.array(MemberStateSchema), errors: z.array(z.string()),
}) });
export const ApplyWarningSchema = z.enum(["model-guide-invalid", "model-guide-seed-failed", "create-draft-cleanup-failed", "steward-not-adopted", "steward-change-cleanup-failed"]);
export const researchApplyRpc = defineRpc({ name: "research.apply", input: target.and(z.object({
  team: PackageResearchTeamSchema, bindings: z.record(z.string(), z.string()).default({}), storageOriginId: ResearchIdSchema.optional(),
  promptWrites: z.array(z.object({ path: z.string().min(1), text: z.string().refine(text => utf8Bytes(text) <= 512 * 1024, "Prompt text exceeds 512 KiB; shorten it before Apply") })).optional(),
  /** While creating: the drafting session that becomes this swarm's Steward. */
  stewardAgentId: z.string().optional(),
})), output: z.object({
  workspaceId: z.string(), workspace: z.string().optional(), orchestratorAgentId: z.string(), file: z.string(),
  warnings: z.array(ApplyWarningSchema).optional(), emptyPromptRoles: z.array(z.string()).optional(), staleSessionsArchived: z.array(z.string()).optional(),
  /** Existing sessions whose model, mode or thinking the client must change through their composer. */
  liveUpdates: z.array(LiveUpdateSchema).optional(),
  /** Members whose provider rejected the changed options. They stay pending until a later Apply or a Reset. */
  optionFailures: z.array(z.object({ memberId: z.string(), error: z.string() })).optional(),
  /** Members moved to a new session because their provider or Orchestrator status changed. */
  handoffs: z.array(z.object({ memberId: z.string(), agentId: z.string(), path: z.string() })).optional(),
  /** Members whose updated prompt could not be reloaded now; it applies on their next reopen. */
  reloadFailures: z.array(z.string()).optional(),
}) });
/** Try a member again that could not work. False: it was not waiting. */
export const researchReleaseRpc = defineRpc({ name: "research.member.release", input: z.object({ workspaceId: z.string(), memberId: ResearchIdSchema }),
  output: z.object({ released: z.boolean() }) });
/** Let the plugin send "continue" by itself after an outage, or stop it. */
export const researchContinueSetRpc = defineRpc({ name: "research.continue.set", input: z.object({ workspaceId: z.string(), on: z.boolean() }),
  output: z.object({ on: z.boolean() }) });
/**
 * Providers whose remaining quota this host can read now, for the backup editor. `available` is false when usage could not be read at all.
 * `byHand`: Paseo may read them only when the user asks, so a condition works only for a while after that.
 */
export const researchBackupQuotaRpc = defineRpc({ name: "research.backup.quota", input: z.object({}),
  output: z.object({ available: z.boolean(), providers: z.array(z.string()), byHand: z.array(z.string()).optional() }) });
/** Why a move between the primary and the backup launch did not start, or ended before it took effect. Nothing changed then. */
export const BACKUP_MOVE_REFUSALS = ["running", "background", "no_session", "changed", "moving", "kernel"] as const;
/**
 * Move a configured member to a new session on its backup launch, or back. `agentId` and `launch` are the session and the target that the
 * user saw: a definition that was loaded or edited since then starts nothing.
 * `confirm`: the target's account is out or low, and the user has to agree. `moved` without `continued`: "continue" waits for a provider slot.
 */
export const researchBackupMoveRpc = defineRpc({ name: "research.backup.move",
  input: z.object({ workspaceId: z.string(), memberId: ResearchIdSchema, to: z.enum(["backup", "primary"]), agentId: z.string(), launch: LaunchSchema, confirmed: z.boolean().optional() }),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("moved"), agentId: z.string(), continued: z.boolean(),
      /** Messages that Paseo still held for the old session. They are in the handoff file and are not sent again. */
      unhandled: z.number().int().positive().optional() }),
    z.object({ status: z.literal("confirm"), provider: z.string(), reason: OutageReasonSchema.optional(), percentLeft: z.number().optional(), retryAfterMs: z.number().optional() }),
    z.object({ status: z.literal("refused"), reason: z.enum(BACKUP_MOVE_REFUSALS) }),
  ]) });
export const researchLiveSyncRpc = defineRpc({ name: "research.live-sync", input: z.object({ workspaceId: z.string(), memberId: z.string(), agentId: z.string(), fingerprint: z.string() }),
  output: z.object({ synced: z.boolean() }) });
export const researchResetRpc = defineRpc({ name: "research.reset", input: z.object({ workspaceId: z.string(), memberId: z.string() }), output: z.object({ agentId: z.string() }) });
export const researchLoadRpc = defineRpc({ name: "research.load", input: target.and(z.object({ path: z.string().trim().min(1) })), output: z.object({ file: z.string(), team: PackageResearchTeamSchema }) });
export const researchExportRpc = defineRpc({ name: "research.export", input: z.object({ workspaceId: z.string(), path: z.string().trim().min(1), overwrite: z.boolean().default(false) }), output: z.object({ file: z.string() }) });
export const researchFeedRpc = defineRpc({
  name: "research.feed",
  /** `before` asks for older messages of the time under the kernel. */
  input: target.and(z.object({ before: z.number().int().positive().optional() })),
  output: z.object({ teamId: z.string().nullable(), messages: z.array(StructuredFeedMessageSchema), events: z.array(GeneratedFeedEventSchema).optional(),
    kernel: KernelStateSchema.optional(),
    /** How many older messages of the time under the kernel exist, and which numbers are still only in the kernel. */
    kernelHistory: z.object({ older: z.number().int().min(0).optional(),
      unsaved: z.object({ first: z.number().int(), last: z.number().int() }).optional() }).optional() }),
});

export const teamProjectsRpc = defineRpc({ name: "team.projects", input: z.object({}), output: z.array(z.object({
  id: z.string(), name: z.string(), root: z.string(),
  titleConflicts: z.array(z.object({ first: z.string(), second: z.string() })).optional(),
  bindingWarnings: z.array(z.string()).optional(),
  workspaces: z.array(z.object({ id: z.string(), title: z.string() })),
  teams: z.array(z.object({ file: z.string(), goal: z.string(), orchestratorWorkspace: z.string(), workspaceId: z.string().nullable(), roles: z.number(), members: z.number() })),
  errors: z.array(z.string()),
})) });
const teamDeleteTarget = z.object({ projectId: z.string(), file: z.string() });
const deleteWorkspace = z.object({ id: z.string(), title: z.string() });
export const teamDeletePreviewRpc = defineRpc({ name: "team.delete-preview", input: teamDeleteTarget, output: z.object({
  sessions: z.object({ count: z.number(), memberIds: z.array(z.string()) }),
  configPaths: z.array(z.string()), recordPaths: z.array(z.string()), externalPaths: z.array(z.string()),
  remainingPackagePaths: z.array(z.string()).optional(),
  workspaces: z.array(deleteWorkspace.extend({ otherAgentCount: z.number(), available: z.boolean(), reason: z.string().optional() })),
}) });
export const teamDeleteRpc = defineRpc({ name: "team.delete", input: teamDeleteTarget.extend({
  keepRecords: z.boolean().default(true), archiveWorkspace: z.boolean().default(false),
}), output: z.object({
  files: z.array(z.string()), archived: z.number(), failures: z.array(z.string()), fileFailures: z.array(z.string()),
  deletedPaths: z.array(z.string()).default([]), keptRecordPaths: z.array(z.string()).default([]),
  workspaceResults: z.array(deleteWorkspace.extend({ status: z.enum(["archived", "skipped", "failed"]), reason: z.string().optional() })).default([]),
}) });
export const teamReconnectRpc = defineRpc({ name: "team.reconnect", input: z.object({ projectId: z.string(), file: z.string(), workspaceId: z.string() }), output: z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(false), errors: z.array(z.string()) }), z.object({ ok: z.literal(true), files: z.array(z.string()) }),
]) });
export const teamRestoreRpc = defineRpc({ name: "team.restore", input: z.object({ projectId: z.string(), file: z.string() }), output: researchApplyRpc.output });

export const researchMigrationTargetsRpc = defineRpc({
  name: "research.member-migration.targets",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({
    targets: z.array(MigrationTargetSchema),
    pending: z.array(z.object({ request: MigrationConfirmSchema, preview: MigrationPreviewSchema,
      legacyPromptConflicts: z.array(z.string()).optional(), canCancel: z.boolean().optional() })),
  }),
});
export const researchMigrationPreviewRpc = defineRpc({
  name: "research.member-migration.preview", input: MemberMigrationRequestSchema, output: MigrationPreviewSchema,
});
export const researchMigrationConfirmRpc = defineRpc({
  name: "research.member-migration.confirm", input: MigrationConfirmSchema, output: MigrationResultSchema,
});
export const researchMigrationCancelRpc = defineRpc({
  name: "research.member-migration.cancel",
  input: MigrationConfirmSchema.pick({ workspaceId: true, migrationId: true, previewHash: true }),
  output: z.object({}),
});
