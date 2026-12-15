import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { LaunchSchema, MemberSchema, ResearchRoleSchema, ResearchTeamSchema } from "./research-team";
import { SwarmDraftSchema } from "./swarm-draft";
import { DraftSwarmGrantsSchema } from "./swarm-grants";

export const CreateTargetSchema = z.union([z.object({ workspaceId: z.string().min(1) }), z.object({ projectId: z.string().min(1) })]);
export type CreateTarget = z.infer<typeof CreateTargetSchema>;
export const CreateStepSchema = z.enum(["team", "roles", "members", "review"]);
const strings = z.array(z.string());
const rowKey = z.number().int().nonnegative();
const DraftLaunchSchema = LaunchSchema.extend({ provider: z.string(), model: z.string(), modeId: z.string().optional(), thinkingOptionId: z.string().optional() });
const draftTime = z.string().optional();
/**
 * An unfinished backup: times and the percent stay exactly as typed until validation. The percent is a number only in a saved
 * definition and in a draft that was made from one.
 */
export const DraftMemberBackupSchema = z.object({ launch: DraftLaunchSchema, when: z.object({
  failure: z.object({ usageLimitOver: draftTime, signedOutAfter: draftTime, runtimeLostAfter: draftTime }).optional(),
  quota: z.object({ remainingAtMost: z.union([z.number(), z.string()]), resetsLaterThan: draftTime }).optional(),
}).optional() });
export type DraftMemberBackup = z.infer<typeof DraftMemberBackupSchema>;
// Incomplete and invalid editor fields must survive exactly; Apply owns definition validation.
export const CreateEditorDraftSchema = z.object({
  ...ResearchTeamSchema.shape, id: z.string(), workspace: z.string(), goal: z.string(), commonPromptFiles: strings,
  recordFiles: strings.optional(), orchestratorMemberId: z.string(),
  roles: z.array(ResearchRoleSchema.extend({ id: z.string(), name: z.string(), promptFiles: strings, grants: DraftSwarmGrantsSchema.optional(), rowKey, promptSources: strings,
    promptText: z.string().optional(), promptPath: z.string().optional(), promptPathDefault: z.boolean().optional() })),
  members: z.array(MemberSchema.extend({ id: z.string(), name: z.string().optional(), roleId: z.string(), rowKey,
    launchSnapshot: DraftLaunchSchema, backup: DraftMemberBackupSchema.optional(),
    roleRowKey: rowKey.nullable(), profileBinding: z.string().optional(), saved: z.boolean() })),
  nextRowKey: rowKey, orchestratorRowKey: rowKey.nullable(), storageOriginId: z.string(), hasSavedDefinition: z.boolean(), teamIdEditable: z.boolean(),
  commonPromptSources: strings, recordSources: strings.optional(), commonPromptText: z.string().optional(), commonPromptPath: z.string().optional(),
  commonPromptPathDefault: z.boolean().optional(), draftRationale: z.string().optional(),
});
export type TeamEditorDraft = z.infer<typeof CreateEditorDraftSchema>;
export const CreateDraftStateSchema = z.object({ draft: CreateEditorDraftSchema, step: CreateStepSchema, pendingDrafter: z.string().nullable(),
  /** The Steward draft revision already loaded into the editor; later revisions are offered, not forced. */
  drafterRevision: z.number().int().positive().optional() });
export type CreateDraftState = z.infer<typeof CreateDraftStateSchema>;
export const CreateDraftRecordSchema = z.object({ version: z.literal(1), target: CreateTargetSchema, projectId: z.string(), updatedAt: z.string(), state: CreateDraftStateSchema,
  // Preserve an in-flight poll's validated result if the panel unmounts before consuming it.
  drafterResult: z.object({ agentId: z.string(), predecessor: z.string().optional(), goal: z.string(), draft: SwarmDraftSchema,
    launchIssues: z.array(z.object({ memberId: z.string(), field: z.enum(["provider", "model", "modeId", "thinkingOptionId"]) })),
  }).optional(),
});
export const researchCreateDraftReadRpc = defineRpc({ name: "research.create-draft.read", input: CreateTargetSchema, output: z.object({ state: CreateDraftStateSchema.nullable() }) });
export const researchCreateDraftWriteRpc = defineRpc({ name: "research.create-draft.write", input: CreateTargetSchema.and(z.object({ state: CreateDraftStateSchema })), output: z.object({ saved: z.boolean() }) });
export const researchCreateDraftClearRpc = defineRpc({ name: "research.create-draft.clear", input: CreateTargetSchema, output: z.object({}) });
export const researchCreateDraftDiscardRpc = defineRpc({ name: "research.create-draft.discard", input: z.object({ projectId: z.string().min(1), workspaceId: z.string().min(1) }), output: z.object({}) });
export const researchCreateDraftListRpc = defineRpc({ name: "research.create-draft.list", input: z.object({}), output: z.object({ drafts: z.array(z.object({
  target: CreateTargetSchema, projectId: z.string(), projectName: z.string(), workspace: z.string(), teamId: z.string(), updatedAt: z.string(),
})), staleDrafts: z.array(z.object({ projectId: z.string(), projectName: z.string(), workspaceId: z.string(), updatedAt: z.string() })),
  warnings: z.array(z.object({ projectId: z.string(), path: z.string(), message: z.string() })) }) });
