import { z } from "zod";
import { ResearchIdSchema } from "./research-team";
import { SwarmGrantsSchema } from "./swarm-grants";
import { utf8Bytes } from "./swarm-proposal";

// Historical host approval receipts retain their exact selection shape and limits.
const id = ResearchIdSchema;
const text = z.string().trim().min(1);
const promptBody = z.string().min(1).refine(body => utf8Bytes(body) <= 64 * 1024, "Prompt exceeds 64 KiB");
export const SelectionOverrideSchema = z.strictObject({
  provider: text.optional(), model: text.optional(),
  modeId: text.nullable().optional(), thinkingOptionId: text.nullable().optional(),
  featureValues: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])).nullable().optional(),
});
export const SelectionRoleOverrideSchema = z.strictObject({
  name: text.optional(),
  promptBody: promptBody.refine(body => body.trim().length > 0, "Role prompt cannot be blank").optional(),
  grants: SwarmGrantsSchema.optional(),
});
export const MemberSelectionEditsSchema = z.strictObject({
  removedMemberIds: z.array(id).max(8).optional(),
  removedRoleIds: z.array(id).max(8).optional(),
  roleOverrides: z.record(id, SelectionRoleOverrideSchema).optional(),
});
export type MemberSelectionEdits = z.infer<typeof MemberSelectionEditsSchema>;
export const MemberSelectionSchema = z.object({
  proposalId: z.uuid(), sequence: z.number().int().positive(), compositionId: id,
  proposalHash: z.hash("sha256").optional(),
  modelGuideHash: z.hash("sha256").optional(),
  overrides: z.record(id, SelectionOverrideSchema), edits: MemberSelectionEditsSchema.optional(), createdAt: z.iso.datetime(),
});
