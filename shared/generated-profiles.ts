import { z } from "zod";

export const GeneratedLimitSchema = z.enum(["claude", "opencode", "pi", "codex", "agy", "unsupported"]);

/** Stable UI categories. The server checks the selected launch and host separately at approval. */
export function generatedLimit(provider: string): z.infer<typeof GeneratedLimitSchema> {
  if (provider === "antigravity" || provider === "antigravity-cli") return "agy";
  return provider === "agy" ? "unsupported" : GeneratedLimitSchema.safeParse(provider).data ?? "unsupported";
}

export function requiresGeneratedAcknowledgement(provider: string) {
  const limit = generatedLimit(provider);
  return limit === "pi" || limit === "codex" || limit === "agy";
}

export function generatedRequestMode(provider: string) {
  const limit = generatedLimit(provider);
  if (limit === "codex") return "auto";
  if (limit === "agy" || limit === "pi") return "default";
}
