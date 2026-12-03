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
  thinkingNotes: text.optional(), notes: text.optional(),
  sources: z.array(SourceSchema), verifiedAt: z.iso.date(),
};
const contextTokens = z.number().int().positive();
const evidenceFields = {
  basis: z.enum(["cited", "inferred"]),
  sourceIndexes: z.array(z.number().int().nonnegative()).optional().describe("Zero-based indexes into this entry's sources"),
};
const provenance = <S extends z.ZodType>(value: S) => z.strictObject({ value, ...evidenceFields });
const metricNames = ["costTier", "speedTier", "contextWindowTokens"] as const;
const legacyEntry = z.strictObject({
  ...entryFields, contextWindowTokens: contextTokens.optional(), costTier: tier, speedTier: tier,
  confidence: z.enum(["verified", "inferred"]),
}).refine(entry => entry.confidence !== "verified" || entry.sources.length > 0, {
  path: ["sources"], message: "A verified entry needs at least one source",
});
export const ModelGuideEntrySchema = z.strictObject({
  ...entryFields, contextWindowTokens: provenance(contextTokens).optional(), costTier: provenance(tier), speedTier: provenance(tier),
}).superRefine((entry, ctx) => {
  for (const field of metricNames) {
    const metric = entry[field];
    if (!metric) continue;
    if (metric.basis === "cited" && !metric.sourceIndexes?.length) {
      ctx.addIssue({ code: "custom", path: [field, "sourceIndexes"], message: "Cited fields need at least one source index" });
    }
    metric.sourceIndexes?.forEach((index, position) => {
      if (index >= entry.sources.length) {
        ctx.addIssue({ code: "custom", path: [field, "sourceIndexes", position], message: "Source index does not refer to an entry source" });
      }
    });
  }
});

type ModelGuideEntry = z.infer<typeof ModelGuideEntrySchema>;
function migrateEntry({ confidence, costTier, speedTier, contextWindowTokens, ...entry }: z.infer<typeof legacyEntry>): ModelGuideEntry {
  const inferred = (value: number) => ({ value, basis: "inferred" as const });
  return { ...entry, costTier: inferred(costTier), speedTier: inferred(speedTier),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens: inferred(contextWindowTokens) }) };
}

export function modelGuideConfidence(entry: ModelGuideEntry) {
  return metricNames.every(field => entry[field]?.basis !== "inferred") ? "verified" : "inferred";
}

export const modelGuideKey = ({ provider, model }: z.infer<typeof ModelKeySchema>) => JSON.stringify([provider, model]);
const staleAfterDays = z.number().int().positive().default(90);
export const ModelGuideSchema = z.discriminatedUnion("version", [
  z.strictObject({ version: z.literal(1), staleAfterDays, entries: z.array(legacyEntry) }),
  z.strictObject({ version: z.literal(2), staleAfterDays, entries: z.array(ModelGuideEntrySchema) }),
]).superRefine(({ entries }, ctx) => {
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const key = modelGuideKey(entry);
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["entries", index, "model"], message: "Duplicate provider/model entry" });
    seen.add(key);
  });
}).transform(guide => guide.version === 2 ? guide : { ...guide, version: 2 as const, entries: guide.entries.map(migrateEntry) });

export const ModelGuideFilterSchema = z.object({ tags: z.array(TaskTagSchema).optional() });
// The SDK must carry unknown keys through to the redacted scan, without a strict error echo.
export const ModelGuideToolSchema = z.looseObject({
  upserts: z.array(z.looseObject({
    ...entryFields, sources: z.array(z.looseObject(sourceFields)),
    costTier: z.looseObject({ value: tier, ...evidenceFields }),
    speedTier: z.looseObject({ value: tier, ...evidenceFields }),
    contextWindowTokens: z.looseObject({ value: contextTokens, ...evidenceFields }).optional(),
  })).optional(),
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

const ModelGuideChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("added"), after: ModelGuideEntrySchema }),
  z.object({ kind: z.literal("changed"), before: ModelGuideEntrySchema, after: ModelGuideEntrySchema }),
  z.object({ kind: z.literal("removed"), before: ModelGuideEntrySchema }),
]);
const guideRecordFields = {
  kind: z.literal("model-guide"), id: z.uuid(), createdAt: z.iso.datetime(), fromMemberId: text, fromAgentId: text,
  baseline: z.hash("sha256"),
};
const currentRecord = z.object({
  ...guideRecordFields, schemaVersion: z.literal(2), proposal: ModelGuideUpdateSchema, changes: z.array(ModelGuideChangeSchema),
});
const legacyRecord = z.object({
  ...guideRecordFields, schemaVersion: z.literal(1).optional(),
  proposal: z.strictObject({ upserts: z.array(legacyEntry).default([]), removals: z.array(ModelKeySchema).default([]) }),
  changes: z.array(z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("added"), after: legacyEntry }),
    z.object({ kind: z.literal("changed"), before: legacyEntry, after: legacyEntry }),
    z.object({ kind: z.literal("removed"), before: legacyEntry }),
  ])),
});
export const ModelGuideRecordSchema = z.union([
  currentRecord,
  legacyRecord.transform(record => ({
    ...record, schemaVersion: 1 as const,
    proposal: { ...record.proposal, upserts: record.proposal.upserts.map(migrateEntry) },
    changes: record.changes.map(change => {
      if (change.kind === "added") return { kind: change.kind, after: migrateEntry(change.after) };
      if (change.kind === "removed") return { kind: change.kind, before: migrateEntry(change.before) };
      return { kind: change.kind, before: migrateEntry(change.before), after: migrateEntry(change.after) };
    }),
  })),
]);
export const ModelGuideViewSchema = currentRecord.extend({
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  status: z.enum(["pending", "stale", "approved", "rejected", "unavailable", "needs-resubmission"]),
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
  let staleCount = 0;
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
      if (!knowledge) {
        availableWithoutKnowledge.push(item);
        continue;
      }
      const stale = today - Date.parse(knowledge.verifiedAt) > guide.staleAfterDays * 86_400_000;
      if (stale) staleCount++;
      if (!tags.length || tags.some(tag => knowledge.strengths.includes(tag) || knowledge.weaknesses.includes(tag))) {
        available.push({ ...item, ...knowledge, confidence: modelGuideConfidence(knowledge), stale });
      }
    }
  }
  return { available, availableWithoutKnowledge, knowledgeNotOnHost: guide.entries.filter(entry => !host.has(modelGuideKey(entry))).length,
    coverage: { availableWithoutKnowledge: availableWithoutKnowledge.length, stale: staleCount } };
}
