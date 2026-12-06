import { z } from "zod";

export const SpawnProviderSchema = z.enum(["claude", "codex", "antigravity", "antigravity-cli", "pi", "opencode"]);
export const SpawnRateSchema = z.strictObject({
  windowMinutes: z.number().int().min(1).max(1440),
  maxSpawns: z.number().int().min(0).max(1000),
});
export const SpawnRateStatusSchema = SpawnRateSchema.extend({
  used: z.number().int().nonnegative(),
  nextAvailableAt: z.iso.datetime().nullable(),
});
export type SpawnRateStatus = z.infer<typeof SpawnRateStatusSchema>;
export const SpawnPolicySchema = z.strictObject({
  autoApprove: z.boolean().default(false),
  maxGeneratedMembers: z.number().int().nonnegative().default(6),
  maxDepth: z.number().int().nonnegative().default(2),
  allowedProviders: z.array(SpawnProviderSchema).default([]),
  rate: SpawnRateSchema.optional(),
});
export type SpawnPolicy = z.infer<typeof SpawnPolicySchema>;

export const SpawnPolicyReasonSchema = z.enum(["disabled", "count", "depth", "provider", "rate"]);
export const spawnPolicyReasonText = {
  disabled: "Automatic spawning is disabled.",
  count: "The active generated member limit has been reached.",
  depth: "The generated member would exceed the spawn depth limit.",
  provider: "This provider is not enabled for automatic spawning.",
  rate: "The automatic spawn rate limit has been reached.",
} satisfies Record<z.infer<typeof SpawnPolicyReasonSchema>, string>;

export function spawnPolicyReasons(policy: SpawnPolicy, provider: string, depth: number, activeCount: number, rateUsed = 0): z.infer<typeof SpawnPolicyReasonSchema>[] {
  return [
    ...(!policy.autoApprove ? ["disabled" as const] : []),
    ...(activeCount >= policy.maxGeneratedMembers ? ["count" as const] : []),
    ...(depth > policy.maxDepth ? ["depth" as const] : []),
    ...(!policy.allowedProviders.some(entry => entry === provider) ? ["provider" as const] : []),
    ...(policy.rate && rateUsed >= policy.rate.maxSpawns ? ["rate" as const] : []),
  ];
}
