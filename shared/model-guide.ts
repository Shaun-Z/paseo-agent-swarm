import { z } from "zod";
import { providerCatalogEntries, type ProviderCatalogSnapshot } from "./provider-catalog";
import { canonical } from "./research-team";
import { proposalIssuePath, proposalSecretIssues, utf8Bytes } from "./swarm-proposal";

export const MODEL_GUIDE_FILE = ".agents/swarm-knowledge/models.yaml";
export const TaskTagSchema = z.enum([
  "coding", "code-review", "long-context", "research-synthesis", "fact-checking",
  "math-reasoning", "tool-use", "planning", "writing", "multimodal", "low-latency",
]);

const text = z.string().trim().min(1);
const keyFields = { provider: text, model: text };
const ModelKeySchema = z.strictObject(keyFields);
const sourceFields = {
  title: text,
  url: z.string(),
  publishedAt: z.iso.date().optional(),
};
const SourceSchema = z.strictObject({
  ...sourceFields,
  url: z.url({ protocol: /^https$/ }).refine(value => {
    try {
      const url = new URL(value);
      return !url.username && !url.password && ![...url.searchParams.keys()].some(key =>
        /^(?:access[_-]?token|api[_-]?key|auth|password|secret|signature|token|x-amz-signature)$/i.test(key));
    } catch { return false; }
  }, "Source URLs must omit credentials"),
});
const tier = z.number().int().min(1).max(5);
const entryFields = {
  ...keyFields, vendor: text, displayName: text.optional(),
  strengths: z.array(TaskTagSchema), weaknesses: z.array(TaskTagSchema),
  contextWindowTokens: z.number().int().positive().optional(),
  costTier: tier, speedTier: tier, thinkingNotes: text.optional(), notes: text.optional(),
  sources: z.array(SourceSchema), verifiedAt: z.iso.date(),
  confidence: z.enum(["verified", "inferred"]),
};
export const ModelGuideEntrySchema = z.strictObject(entryFields).refine(entry => entry.confidence !== "verified" || entry.sources.length > 0, {
  path: ["sources"], message: "A verified entry needs at least one source",
});

export const modelGuideKey = ({ provider, model }: z.infer<typeof ModelKeySchema>) => JSON.stringify([provider, model]);
export const ModelGuideSchema = z.strictObject({
  version: z.literal(1),
  staleAfterDays: z.number().int().positive().default(90),
  entries: z.array(ModelGuideEntrySchema),
}).superRefine(({ entries }, ctx) => {
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const key = modelGuideKey(entry);
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["entries", index, "model"], message: "Duplicate provider/model entry" });
    seen.add(key);
  });
});

export const ModelGuideFilterSchema = z.object({ tags: z.array(TaskTagSchema).optional() });
// The SDK must carry unknown keys through to the redacted scan, without a strict error echo.
export const ModelGuideToolSchema = z.looseObject({
  upserts: z.array(z.looseObject({ ...entryFields, sources: z.array(z.looseObject(sourceFields)) })).optional(),
  removals: z.array(z.looseObject(keyFields)).optional(),
});
export const ModelGuideUpdateSchema = z.strictObject({
  upserts: z.array(ModelGuideEntrySchema).max(100).default([]),
  removals: z.array(ModelKeySchema).max(100).default([]),
}).superRefine((proposal, ctx) => {
  if (!proposal.upserts.length && !proposal.removals.length) ctx.addIssue({ code: "custom", message: "Propose at least one upsert or removal" });
  const seen = new Set<string>();
  for (const field of ["upserts", "removals"] as const) {
    proposal[field].forEach((entry, index) => {
      const key = modelGuideKey(entry);
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: [field, index, "model"], message: "Duplicate provider/model operation" });
      seen.add(key);
    });
  }
});

export const ModelGuideChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("added"), after: ModelGuideEntrySchema }),
  z.object({ kind: z.literal("changed"), before: ModelGuideEntrySchema, after: ModelGuideEntrySchema }),
  z.object({ kind: z.literal("removed"), before: ModelGuideEntrySchema }),
]);
export const ModelGuideRecordSchema = z.object({
  kind: z.literal("model-guide"), id: z.uuid(), createdAt: z.iso.datetime(), fromMemberId: text, fromAgentId: text,
  baseline: z.hash("sha256"), proposal: ModelGuideUpdateSchema, changes: z.array(ModelGuideChangeSchema),
});
export const ModelGuideViewSchema = ModelGuideRecordSchema.extend({
  status: z.enum(["pending", "stale", "approved", "rejected", "unavailable"]),
  issues: z.array(z.object({ path: z.string(), message: z.string() })),
});

export type ModelGuide = z.infer<typeof ModelGuideSchema>;
export type ModelGuideUpdate = z.infer<typeof ModelGuideUpdateSchema>;
export type ModelGuideRecord = z.infer<typeof ModelGuideRecordSchema>;
export type ModelGuideChange = z.infer<typeof ModelGuideChangeSchema>;
type TaskTag = z.infer<typeof TaskTagSchema>;

export function validateModelGuideUpdate(input: unknown) {
  const issues = proposalSecretIssues(input);
  if (issues.length) return { issues };
  if (utf8Bytes(JSON.stringify(input) ?? "") > 256 * 1024) return { issues: [{ path: "$", message: "Proposal exceeds 256 KiB" }] };
  const parsed = ModelGuideUpdateSchema.safeParse(input);
  if (parsed.success) return { proposal: parsed.data, issues };
  return { issues: parsed.error.issues.map(issue => ({
    path: proposalIssuePath(issue.path), message: issue.code === "custom" ? issue.message : "Invalid model guide field",
  })) };
}

export function applyModelGuideUpdate(guide: ModelGuide, proposal: ModelGuideUpdate) {
  const entries = new Map(guide.entries.map(entry => [modelGuideKey(entry), entry]));
  const changes: ModelGuideChange[] = [];
  for (const after of proposal.upserts) {
    const key = modelGuideKey(after), before = entries.get(key);
    if (!before) changes.push({ kind: "added", after });
    else if (canonical(before) !== canonical(after)) changes.push({ kind: "changed", before, after });
    entries.set(key, after);
  }
  for (const removal of proposal.removals) {
    const key = modelGuideKey(removal), before = entries.get(key);
    if (before) changes.push({ kind: "removed", before });
    entries.delete(key);
  }
  return { guide: { ...guide, entries: [...entries.values()] }, changes };
}

export function modelGuideForCatalog(guide: ModelGuide, snapshot: ProviderCatalogSnapshot, tags: readonly TaskTag[], now: Date) {
  const entries = new Map(guide.entries.map(entry => [modelGuideKey(entry), entry]));
  const available = [], availableWithoutKnowledge = [];
  const host = new Set<string>();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (const provider of providerCatalogEntries(snapshot)) {
    if (!provider.enabled || provider.status !== "ready") continue;
    for (const model of provider.models ?? []) {
      if (model.isSelectable === false) continue;
      const key = modelGuideKey({ provider: provider.provider, model: model.id });
      if (host.has(key)) continue;
      const item = {
        provider: provider.provider, model: model.id, displayName: model.label,
        modes: (provider.modes ?? []).map(({ id, label }) => ({ id, ...(label === undefined ? {} : { label }) })),
        thinkingOptions: (model.thinkingOptions ?? []).map(({ id, label }) => ({ id, label })),
        ...(model.defaultThinkingOptionId === undefined ? {} : { defaultThinkingOptionId: model.defaultThinkingOptionId }),
      };
      if (proposalSecretIssues(item).length) continue;
      host.add(key);
      const knowledge = entries.get(key);
      if (!knowledge) availableWithoutKnowledge.push(item);
      else if (!tags.length || tags.some(tag => knowledge.strengths.includes(tag) || knowledge.weaknesses.includes(tag))) {
        available.push({ ...item, ...knowledge, stale: today - Date.parse(knowledge.verifiedAt) > guide.staleAfterDays * 86_400_000 });
      }
    }
  }
  return { available, availableWithoutKnowledge, knowledgeNotOnHost: guide.entries.filter(entry => !host.has(modelGuideKey(entry))).length };
}
