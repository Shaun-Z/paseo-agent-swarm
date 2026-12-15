import { OutageReasonSchema } from "./member-outage";
import { SpawnPolicyReasonSchema } from "./spawn-policy";
import { TEAM_SEND_MESSAGE_TOOL } from "./team-feed";
import { z } from "zod";
import { LaunchSchema, ResearchIdSchema } from "./research-team";
import { MODEL_GUIDE_TOOL, PROPOSE_MODEL_GUIDE_TOOL, SwarmGrantsSchema, type SwarmGrant } from "./swarm-grants";

const text = z.string().trim().min(1);
export const SWARM_SPAWN_TOOL = "swarm_spawn_member";
export const SWARM_TERMINATE_TOOL = "swarm_terminate_member";
export const SpawnMemberInputSchema = z.strictObject({
  memberId: ResearchIdSchema,
  name: text.optional(),
  role: z.strictObject({ id: ResearchIdSchema, name: text, promptBody: text.max(64_000), grants: SwarmGrantsSchema }),
  launchSnapshot: LaunchSchema,
  /** Backup launches are for configured members only in this version (REQ-1e). */
  backup: z.undefined({ error: "Generated members cannot have a backup launch in this version." }).optional(),
});
export type SpawnMemberInput = z.infer<typeof SpawnMemberInputSchema>;
export const SpawnParentSchema = z.strictObject({
  memberId: ResearchIdSchema, agentId: z.string().min(1), depth: z.number().int().positive(),
});
export const SpawnProposalSchema = z.strictObject({
  kind: z.literal("spawn"), proposalId: z.uuid(), workspaceId: z.string(), createdAt: z.iso.datetime(),
  parent: SpawnParentSchema, request: SpawnMemberInputSchema, reasons: z.array(SpawnPolicyReasonSchema).min(1),
});

export const GeneratedFeedEventSchema = z.object({
  eventId: z.string(), at: z.iso.datetime(), memberId: ResearchIdSchema, agentId: z.string(),
  byMemberId: ResearchIdSchema.optional(),
}).and(z.discriminatedUnion("kind", [
  z.object({ kind: z.literal(["generated-member-spawned", "generated-member-restored"]), parentMemberId: ResearchIdSchema, parentAgentId: z.string(), depth: z.number().int().positive() }),
  z.object({ kind: z.literal("generated-member-terminated"), cause: z.enum(["tool", "stop-all"]) }),
  // Written once at a hand-back, for a member that ended under the kernel. `at` is the hand-back. It names no cause.
  z.object({ kind: z.literal("generated-member-ended") }),
  // A spawn outside the policy limits: no member exists; agentId is the requesting session.
  z.object({ kind: z.literal("generated-member-refused"), reasons: z.array(SpawnPolicyReasonSchema).min(1) }),
  // Any member: one entry when it stops being able to work, one after its next good turn. No text of the provider.
  z.object({ kind: z.literal("member-unavailable"), reason: OutageReasonSchema }),
  z.object({ kind: z.literal("member-available") }),
  // The plugin sent "continue" to a member that had stopped. `unconfirmed`: Paseo's answer was lost, so it may not have arrived.
  z.object({ kind: z.literal("member-continued"), reason: OutageReasonSchema, attempt: z.number().int().positive(), unconfirmed: z.literal(true).optional() }),
  // The member works in a new session on its backup or its primary launch. `reason`: why the one that it left could not work.
  // `unhandled`: how many messages Paseo still held for the old session. The ledger shows them as delivered. `automatic`: the user did not click.
  z.object({ kind: z.literal("member-moved"), to: z.enum(["backup", "primary"]), reason: OutageReasonSchema.optional(), unhandled: z.number().int().positive().optional(), automatic: z.literal(true).optional(),
    // It left its primary because this much was left of this quota window.
    percentLeft: z.number().int().min(0).max(100).optional(), window: z.string().max(80).optional() }),
  // A switch was due, but the account of the backup cannot work either: its recorded outage, or what is left of its quota.
  // `changed`: the member has changes that were not applied, and a switch would put them into force.
  z.object({ kind: z.literal("backup-not-used"), changed: z.literal(true).optional(), reason: OutageReasonSchema.optional(), percentLeft: z.number().int().min(0).max(100).optional() }),
]));
export type GeneratedFeedEvent = z.infer<typeof GeneratedFeedEventSchema>;


export const GENERATED_CODEX_PASEO_TOOLS = [MODEL_GUIDE_TOOL, PROPOSE_MODEL_GUIDE_TOOL, SWARM_SPAWN_TOOL, SWARM_TERMINATE_TOOL, TEAM_SEND_MESSAGE_TOOL] as const;
export type GeneratedCodexTool = typeof GENERATED_CODEX_PASEO_TOOLS[number];
export function generatedCodexPaseoTools(grants: readonly SwarmGrant[]): GeneratedCodexTool[] {
  return [
    ...(grants.some(grant => grant.capability === "swarm.propose") ? [MODEL_GUIDE_TOOL, PROPOSE_MODEL_GUIDE_TOOL] as const : []),
    ...(grants.some(grant => grant.capability === "swarm.spawn") ? [SWARM_SPAWN_TOOL, SWARM_TERMINATE_TOOL] as const : []),
    ...(grants.some(grant => grant.capability === "team.message") ? [TEAM_SEND_MESSAGE_TOOL] as const : []),
  ];
}
