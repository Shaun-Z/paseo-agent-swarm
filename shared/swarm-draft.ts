import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { LaunchSchema, ResearchIdSchema } from "./research-team";
import { providerCatalogEntries, type ProviderCatalogSnapshot } from "./provider-catalog";

export const DRAFTER_LABEL = "paseo-agent-team.drafter";
export const DRAFTER_TEMP_LABEL = "paseo-agent-team.drafter-workspace";
const target = z.union([z.object({ workspaceId: z.string() }), z.object({ projectId: z.string() })]);
// Keep unavailable or empty launch choices editable; structural validation is separate.
const draftLaunch = z.strictObject({ provider: z.string(), model: z.string(), modeId: z.string().optional(), thinkingOptionId: z.string().optional() });
export const SwarmDraftSchema = z.strictObject({
  roles: z.array(z.strictObject({ id: ResearchIdSchema, name: z.string().trim().min(1), promptText: z.string() })).min(1),
  members: z.array(z.strictObject({ id: ResearchIdSchema, name: z.string().optional(), roleId: ResearchIdSchema, launch: draftLaunch })).min(1),
  orchestratorMemberId: ResearchIdSchema, commonPromptText: z.string().optional(), rationale: z.string(),
});
export type SwarmDraft = z.infer<typeof SwarmDraftSchema>;
export const drafterPreferences = defineSettings({ id: "drafter", scope: "host", version: 1,
  schema: z.object({ launch: LaunchSchema.optional() }),
});
export const researchDraftContextRpc = defineRpc({ name: "research.draft.context", input: target,
  output: z.object({ briefRequired: z.boolean() }),
});
export const researchDraftStartRpc = defineRpc({ name: "research.draft.start", input: target.and(z.object({ goal: z.string().trim().default(""), launch: LaunchSchema })),
  output: z.object({ agentId: z.string(), warnings: z.array(z.string()).optional() }),
});
export const researchDraftStatusRpc = defineRpc({ name: "research.draft.status", input: target.and(z.object({ agentId: z.string().optional() })),
  // "waiting": the Steward is idle without a submitted draft and needs a reply in its conversation.
  output: z.object({ status: z.enum(["idle", "running", "waiting", "failed", "done"]), agentId: z.string().optional(), goal: z.string().optional(), pending: z.boolean().optional(),
    running: z.boolean().optional(), revision: z.number().optional(),
    draft: SwarmDraftSchema.optional(), errors: z.array(z.string()).optional(), warnings: z.array(z.string()).optional(),
    launchIssues: z.array(z.object({ memberId: z.string(), field: z.enum(["provider", "model", "modeId", "thinkingOptionId"]) })).optional(),
  }),
});
export const researchDraftCancelRpc = defineRpc({ name: "research.draft.cancel", input: target.and(z.object({ agentId: z.string().optional() })),
  output: z.object({ warnings: z.array(z.string()) }),
});
export type DraftLaunchField = "provider" | "model" | "modeId" | "thinkingOptionId";
export function draftLaunchIssues(launch: z.infer<typeof draftLaunch>, snapshot: ProviderCatalogSnapshot): DraftLaunchField[] {
  const provider = providerCatalogEntries(snapshot).find(entry => entry.provider === launch.provider && entry.enabled && entry.status === "ready");
  if (!provider) return ["provider"];
  const model = provider.models?.find(entry => entry.id === launch.model && entry.isSelectable !== false);
  return [
    ...(!model ? ["model" as const] : []),
    ...(launch.modeId && !provider.modes?.some(mode => mode.id === launch.modeId) ? ["modeId" as const] : []),
    ...(launch.thinkingOptionId && model && !model.thinkingOptions?.some(option => option.id === launch.thinkingOptionId) ? ["thinkingOptionId" as const] : []),
  ];
}
