import { z } from "zod";

export const ConcurrencyPolicySchema = z.strictObject({
  perProvider: z.record(z.string().regex(/^[a-z][a-z0-9_-]*$/), z.number().int().positive()),
  expiryMinutes: z.number().int().positive().optional(),
});
export type ConcurrencyPolicy = z.infer<typeof ConcurrencyPolicySchema>;
export const DEFAULT_EXPIRY_MINUTES = 30;
export const ConcurrencyStatusSchema = z.object({
  available: z.boolean(),
  providers: z.array(z.object({ provider: z.string(), running: z.number().int().nonnegative(), queued: z.number().int().nonnegative() })),
});
