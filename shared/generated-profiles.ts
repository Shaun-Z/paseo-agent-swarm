import { z } from "zod";

export const GeneratedLimitSchema = z.enum(["claude", "opencode", "pi", "codex", "unsupported"]);

/** Stable UI categories. The server checks the selected launch and host separately at approval. */
export function generatedLimit(provider: string): z.infer<typeof GeneratedLimitSchema> {
  return GeneratedLimitSchema.safeParse(provider).data ?? "unsupported";
}
