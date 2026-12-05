import { z } from "zod";
import { MemberSchema, ResearchIdSchema, ResearchRoleSchema } from "./research-team";

const id = ResearchIdSchema;
const title = z.string().trim().min(1).max(160);
export const MemberMigrationRequestSchema = z.strictObject({
  workspaceId: z.string().min(1),
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("existing"), teamId: id }),
    z.strictObject({ kind: z.literal("new"), name: title, workspace: title, orchestratorMemberId: id.optional() }),
  ]),
  members: z.array(z.strictObject({ memberId: id, targetMemberId: id.optional() })).min(1).max(64),
  roles: z.record(id, z.strictObject({ targetRoleId: id.optional(), messageRecipients: z.array(id).max(128).optional() })).optional(),
  sourceOrchestratorMemberId: id.optional(),
});
export type MemberMigrationRequest = z.infer<typeof MemberMigrationRequestSchema>;

export const MigrationTargetSchema = z.object({
  teamId: id, workspace: title, file: z.string(), workspaceId: z.string().nullable(),
});
export const MigrationArchiveSchema = z.object({ memberId: id, agentId: z.string().min(1) });
export const MigrationPreviewSchema = z.object({
  migrationId: z.uuid(), previewHash: z.hash("sha256").nullable(),
  target: MigrationTargetSchema.nullable(),
  orchestratorMemberId: id.nullable(), preselectedOrchestrator: z.boolean(),
  items: z.array(z.object({ sourceMemberId: id, member: MemberSchema })),
  roles: z.array(z.object({ sourceRoleId: id, role: ResearchRoleSchema, promptPaths: z.array(z.string()),
    missingRecipients: z.array(id), allowedRecipients: z.array(id) })),
  sourceMembersRemoved: z.array(id), sourceRolesRemoved: z.array(id),
  sourceScopeChanges: z.array(z.object({ roleId: id, recipientsRemoved: z.array(id) })),
  archives: z.array(MigrationArchiveSchema),
  conflicts: z.array(z.string()),
});
export type MigrationPreview = z.infer<typeof MigrationPreviewSchema>;
export const MigrationConfirmSchema = MemberMigrationRequestSchema.extend({
  migrationId: z.uuid(), previewHash: z.hash("sha256"),
});
export const MigrationResultSchema = z.object({
  migrationId: z.uuid(), target: MigrationTargetSchema, archives: z.array(MigrationArchiveSchema),
});
