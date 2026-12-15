import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { LaunchSchema, MemberBackupSchema } from "./research-team";
import { SWARM_RUNTIME_ROOT } from "./swarm-paths";
import { SwarmDraftSchema } from "./swarm-draft";
import { researchApplyRpc } from "./research-rpc";

/**
 * The Steward is one long-lived session per swarm, started from the swarm drafter. It turns the user's
 * requests into configuration: a first draft while creating, then reviewed changes to the saved swarm.
 * It is never a member, never receives member messages and writes nothing itself.
 */
export const STEWARD_CONTEXT_TOOL = "swarm_steward_context";
export const STEWARD_SUBMIT_DRAFT_TOOL = "swarm_submit_draft";
export const STEWARD_PROPOSE_CHANGE_TOOL = "swarm_propose_change";
export const STEWARD_TOOLS = [STEWARD_CONTEXT_TOOL, STEWARD_SUBMIT_DRAFT_TOOL, STEWARD_PROPOSE_CHANGE_TOOL] as const;

/** Agent metadata key naming the swarm a Steward serves; such sessions are no longer pending drafts. */
export const STEWARD_OF_KEY = "stewardOf";
export const STEWARD_DIRECTORY = `${SWARM_RUNTIME_ROOT}/steward`;
/** Latest draft one Steward submitted while its swarm was being created. */
export const stewardDraftFile = (agentId: string) => `${STEWARD_DIRECTORY}/drafts/${agentId}.json`;
/** The one pending change for a saved swarm. */
export const stewardChangeFile = (teamId: string) => `${STEWARD_DIRECTORY}/changes/${teamId}.json`;

export const MAX_STEWARD_FILE_BYTES = 512 * 1024;
export const MAX_STEWARD_FILES = 32;
const ChangeFileSchema = z.strictObject({ path: z.string().trim().min(1), text: z.string() });
export const ProposeChangeInputSchema = z.strictObject({
  summary: z.string().trim().min(1).max(2000).describe("One or two sentences the user reads first."),
  rationale: z.string().max(8000).optional().describe("Why, citing the user's request and swarm facts."),
  definition: z.record(z.string(), z.unknown()).describe("The complete version 2 swarm definition after the change, with the same id and workspace."),
  files: z.array(ChangeFileSchema).max(MAX_STEWARD_FILES).default([])
    .describe("Full new text for each prompt file you change or add. Every path must be listed in the definition's commonPromptFiles or a Role's promptFiles."),
});
export type ProposeChangeInput = z.infer<typeof ProposeChangeInputSchema>;

export const LaunchIssueSchema = z.object({ memberId: z.string(), field: z.enum(["provider", "model", "modeId", "thinkingOptionId"]) });
export const StewardDraftRecordSchema = z.object({ version: z.literal(1), agentId: z.string(), revision: z.number().int().positive(), submittedAt: z.string(),
  goal: z.string(), draft: SwarmDraftSchema, launchIssues: z.array(LaunchIssueSchema) });
export type StewardDraftRecord = z.infer<typeof StewardDraftRecordSchema>;

export const StewardChangeRecordSchema = z.object({
  version: z.literal(1), teamId: z.string(), workspaceId: z.string(), agentId: z.string(), revision: z.number().int().positive(),
  createdAt: z.string(), updatedAt: z.string(), editedBy: z.enum(["steward", "user"]),
  summary: z.string(), rationale: z.string().optional(),
  definition: z.record(z.string(), z.unknown()), files: z.array(ChangeFileSchema),
  /** What the change was made against: a later saved edit makes it stale instead of silently overwriting it. */
  base: z.object({ definition: z.string(), files: z.record(z.string(), z.string().nullable()) }),
});
export type StewardChangeRecord = z.infer<typeof StewardChangeRecordSchema>;

const workspace = z.object({ workspaceId: z.string().min(1) });
export const StewardStateSchema = z.object({ agentId: z.string(), status: z.string(), title: z.string().nullable() });
export const StewardChangeViewSchema = z.object({
  revision: z.number(), editedBy: z.enum(["steward", "user"]), updatedAt: z.string(), summary: z.string(), rationale: z.string().optional(),
  file: z.string(), definitionText: z.string(), currentDefinitionText: z.string(),
  files: z.array(z.object({ path: z.string(), text: z.string(), current: z.string().nullable() })),
  /** Readable diff of members, Roles and the Orchestrator. */
  outline: z.array(z.object({ kind: z.enum(["added", "removed", "changed"]), subject: z.enum(["member", "role", "orchestrator", "settings", "file", "backup"]), id: z.string(), detail: z.string().optional(),
    /** For `backup`: the new backup (absent when removed), and whether its mode allows more than the member's primary mode. */
    backup: MemberBackupSchema.optional(), allowsMore: z.boolean().optional() })),
  issues: z.array(z.string()), stale: z.boolean(),
});
export type StewardChangeView = z.infer<typeof StewardChangeViewSchema>;
export const researchStewardReadRpc = defineRpc({ name: "research.steward.read", input: workspace,
  output: z.object({ steward: StewardStateSchema.nullable(), change: StewardChangeViewSchema.nullable(), changeError: z.string().optional() }) });
export const researchStewardStartRpc = defineRpc({ name: "research.steward.start", input: workspace.and(z.object({ launch: LaunchSchema })),
  output: z.object({ agentId: z.string() }) });
export const researchStewardStopRpc = defineRpc({ name: "research.steward.stop", input: workspace, output: z.object({ warnings: z.array(z.string()) }) });
export const researchStewardEditRpc = defineRpc({ name: "research.steward.change.edit",
  input: workspace.and(z.object({ revision: z.number().int(), definitionText: z.string(), files: z.array(ChangeFileSchema).max(MAX_STEWARD_FILES) })),
  output: z.object({ revision: z.number() }) });
export const researchStewardDiscardRpc = defineRpc({ name: "research.steward.change.discard", input: workspace.and(z.object({ revision: z.number().int() })), output: z.object({}) });
export const researchStewardApproveRpc = defineRpc({ name: "research.steward.change.approve", input: workspace.and(z.object({ revision: z.number().int() })),
  output: researchApplyRpc.output });
