import { z } from "zod";

export const SpawnProviderSchema = z.enum(["claude", "codex", "antigravity", "antigravity-cli", "pi", "opencode"]);
export const SpawnPolicySchema = z.strictObject({
  autoApprove: z.boolean().default(false),
  maxGeneratedMembers: z.number().int().nonnegative().default(6),
  maxDepth: z.number().int().nonnegative().default(2),
  allowedProviders: z.array(SpawnProviderSchema).default([]),
});
export type SpawnPolicy = z.infer<typeof SpawnPolicySchema>;

export const SpawnPolicyReasonSchema = z.enum(["disabled", "count", "depth", "provider"]);
export const spawnPolicyReasonText = {
  disabled: "Automatic spawning is disabled.",
  count: "The active generated member limit has been reached.",
  depth: "The generated member would exceed the spawn depth limit.",
  provider: "This provider is not enabled for automatic spawning.",
} satisfies Record<z.infer<typeof SpawnPolicyReasonSchema>, string>;

export function spawnPolicyReasons(policy: SpawnPolicy, provider: string, depth: number, activeCount: number): z.infer<typeof SpawnPolicyReasonSchema>[] {
  return [
    ...(!policy.autoApprove ? ["disabled" as const] : []),
    ...(activeCount >= policy.maxGeneratedMembers ? ["count" as const] : []),
    ...(depth > policy.maxDepth ? ["depth" as const] : []),
    ...(!policy.allowedProviders.some(entry => entry === provider) ? ["provider" as const] : []),
  ];
}
