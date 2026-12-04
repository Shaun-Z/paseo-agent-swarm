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
const LegacyModelGuideRouteSchema = z.strictObject(keyFields);
const modelIdentity = { modelId: text.refine(id => id !== "__proto__", "Invalid canonical model ID") };
const ModelIdentitySchema = z.strictObject(modelIdentity);
const IgnoredRouteSchema = z.strictObject({ ...keyFields, reason: text });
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
  vendor: text, displayName: text.optional(),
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
const metricNames = ["costTier", "speedTier", "contextWindowTokens", "maxOutputTokens"] as const;
const routeMetricFields = {
  costTier: provenance(tier).optional(),
  speedTier: provenance(tier).optional(),
  contextWindowTokens: provenance(contextTokens).optional(),
  maxOutputTokens: provenance(contextTokens).optional(),
};
export const ModelGuideRouteSchema = z.strictObject({ ...keyFields, ...routeMetricFields });
const legacyEntry = z.strictObject({
  ...keyFields, ...entryFields, contextWindowTokens: contextTokens.optional(), costTier: tier, speedTier: tier,
  confidence: z.enum(["verified", "inferred"]),
}).refine(entry => entry.confidence !== "verified" || entry.sources.length > 0, {
  path: ["sources"], message: "A verified entry needs at least one source",
});
const attributedFields = {
  ...entryFields, contextWindowTokens: provenance(contextTokens).optional(), costTier: provenance(tier), speedTier: provenance(tier),
};

type EvidenceMetrics = Partial<Record<typeof metricNames[number], z.infer<typeof attributedFields.costTier>>>;
function checkEvidence(metrics: EvidenceMetrics, sourceCount: number, ctx: z.RefinementCtx, path: (string | number)[] = []) {
  for (const field of metricNames) {
    const metric = metrics[field];
    if (!metric) continue;
    if (metric.basis === "cited" && !metric.sourceIndexes?.length) {
      ctx.addIssue({ code: "custom", path: [...path, field, "sourceIndexes"], message: "Cited fields need at least one source index" });
    }
    metric.sourceIndexes?.forEach((index, position) => {
      if (index >= sourceCount) {
        ctx.addIssue({ code: "custom", path: [...path, field, "sourceIndexes", position], message: "Source index does not refer to an entry source" });
      }
    });
  }
}

const V2EntrySchema = z.strictObject({ ...keyFields, ...attributedFields }).superRefine((entry, ctx) => {
  checkEvidence(entry, entry.sources.length, ctx);
});
export const ModelGuideEntrySchema = z.strictObject({
  ...modelIdentity, ...attributedFields, maxOutputTokens: routeMetricFields.maxOutputTokens, routes: z.array(ModelGuideRouteSchema),
}).superRefine((entry, ctx) => {
  checkEvidence(entry, entry.sources.length, ctx);
  entry.routes.forEach((route, index) => checkEvidence(route, entry.sources.length, ctx, ["routes", index]));
});

type ModelGuideEntry = z.infer<typeof ModelGuideEntrySchema>;
type LegacyEntry = z.infer<typeof legacyEntry> | z.infer<typeof V2EntrySchema>;
type Route = z.infer<typeof ModelGuideRouteSchema>;

function migrateEntry({ provider, model, costTier, speedTier, contextWindowTokens, ...metadata }: LegacyEntry): ModelGuideEntry {
  const inferred = (value: number) => ({ value, basis: "inferred" as const });
  const { confidence: _confidence, ...entry } = { confidence: undefined, ...metadata };
  return {
    ...entry, modelId: model, routes: [{ provider, model }],
    costTier: typeof costTier === "number" ? inferred(costTier) : costTier,
    speedTier: typeof speedTier === "number" ? inferred(speedTier) : speedTier,
    ...(contextWindowTokens === undefined ? {} : {
      contextWindowTokens: typeof contextWindowTokens === "number" ? inferred(contextWindowTokens) : contextWindowTokens,
    }),
  };
}

export function modelGuideConfidence(entry: Pick<ModelGuideEntry, typeof metricNames[number]>) {
  return metricNames.every(field => entry[field]?.basis !== "inferred") ? "verified" : "inferred";
}

export const modelGuideKey = ({ provider, model }: Route) => JSON.stringify([provider, model]);
const staleAfterDays = z.number().int().positive();
const guideFields = { staleAfterDays: staleAfterDays.default(90) };
const MigrationConflictSchema = z.strictObject({
  modelId: text, rows: z.array(ModelGuideEntrySchema).min(2), sourceRows: z.array(z.string()).optional(),
});

const V3GuideSchema = z.strictObject({
  version: z.literal(3), ...guideFields, entries: z.array(ModelGuideEntrySchema),
  ignoredRoutes: z.array(IgnoredRouteSchema).default([]),
  migrationConflicts: z.array(MigrationConflictSchema).default([]),
}).superRefine((guide, ctx) => {
  const models = new Set<string>(), routes = new Set<string>();
  const addRoute = (route: Route, path: (string | number)[]) => {
    const key = modelGuideKey(route);
    if (routes.has(key)) ctx.addIssue({ code: "custom", path, message: "Provider/model route is already assigned or ignored" });
    routes.add(key);
  };
  guide.entries.forEach((entry, index) => {
    if (models.has(entry.modelId)) ctx.addIssue({ code: "custom", path: ["entries", index, "modelId"], message: "Duplicate canonical model ID" });
    models.add(entry.modelId);
    entry.routes.forEach((route, i) => addRoute(route, ["entries", index, "routes", i]));
  });
  guide.migrationConflicts.forEach(({ modelId, rows }, index) => {
    if (models.has(modelId) || rows.some(row => row.modelId !== modelId)) {
      ctx.addIssue({ code: "custom", path: ["migrationConflicts", index], message: "Invalid legacy model conflict" });
    }
    models.add(modelId);
    const conflictRoutes = new Map(rows.flatMap(row => row.routes.map(route => [modelGuideKey(route), route] as const)));
    for (const route of conflictRoutes.values()) addRoute(route, ["migrationConflicts", index]);
  });
  guide.ignoredRoutes.forEach((route, index) => addRoute(route, ["ignoredRoutes", index]));
});

const onDiskGuide = z.discriminatedUnion("version", [
  z.strictObject({ version: z.literal(1), ...guideFields, entries: z.array(legacyEntry) }),
  z.strictObject({ version: z.literal(2), ...guideFields, entries: z.array(V2EntrySchema) }),
  V3GuideSchema,
]);

export const ModelGuideSchema = onDiskGuide.transform((guide) => {
  if (guide.version === 3) return guide;
  const grouped = new Map<string, ModelGuideEntry[]>();
  for (const row of guide.entries) {
    const entry = migrateEntry(row);
    const rows = grouped.get(entry.modelId) ?? [];
    rows.push(entry);
    grouped.set(entry.modelId, rows);
  }
  const entries: ModelGuideEntry[] = [], migrationConflicts: z.infer<typeof MigrationConflictSchema>[] = [];
  for (const [modelId, rows] of grouped) {
    const [first, ...others] = rows;
    if (!first) continue;
    const routes = rows.flatMap(row => row.routes);
    const hasConflicts = new Set(routes.map(modelGuideKey)).size !== routes.length ||
      others.some(row => canonical({ ...row, routes: [] }) !== canonical({ ...first, routes: [] }));
    if (hasConflicts) migrationConflicts.push({ modelId, rows });
    else entries.push({ ...first, routes });
  }
  return { version: 3 as const, staleAfterDays: guide.staleAfterDays, entries, ignoredRoutes: [], migrationConflicts };
});

export const ModelGuideFilterSchema = z.object({
  tags: z.array(TaskTagSchema).optional(),
  modelIds: z.array(text).optional().describe("Exact canonical model IDs"),
  providers: z.array(text).optional().describe("Exact provider IDs"),
  routes: z.array(LegacyModelGuideRouteSchema).optional().describe("Exact provider/model pairs"),
  detail: z.boolean().optional().describe("Return full saved entries. Requires a model, provider or route selector."),
});
const looseMetric = (value: typeof tier | typeof contextTokens) => z.looseObject({ value, ...evidenceFields });
// The SDK carries unknown keys through to the redacted scan without a strict error echo.
export const ModelGuideToolSchema = z.looseObject({
  upserts: z.array(z.looseObject({
    ...modelIdentity, ...entryFields, sources: z.array(z.looseObject(sourceFields)),
    costTier: looseMetric(tier), speedTier: looseMetric(tier),
    contextWindowTokens: looseMetric(contextTokens).optional(),
    maxOutputTokens: looseMetric(contextTokens).optional(),
    routes: z.array(z.looseObject({
      ...keyFields, costTier: looseMetric(tier).optional(), speedTier: looseMetric(tier).optional(),
      contextWindowTokens: looseMetric(contextTokens).optional(), maxOutputTokens: looseMetric(contextTokens).optional(),
    })),
  })).optional(),
  removals: z.array(z.looseObject(modelIdentity)).optional(),
  ignoredRoutes: z.array(z.looseObject({ ...keyFields, reason: text })).optional(),
  staleAfterDays: staleAfterDays.optional(),
});

export const ModelGuideUpdateSchema = z.strictObject({
  upserts: z.array(ModelGuideEntrySchema).max(100).default([]),
  removals: z.array(ModelIdentitySchema).max(100).default([]),
  ignoredRoutes: z.array(IgnoredRouteSchema).optional(),
  staleAfterDays: staleAfterDays.optional(),
}).superRefine((proposal, ctx) => {
  if (!proposal.upserts.length && !proposal.removals.length && proposal.ignoredRoutes === undefined && proposal.staleAfterDays === undefined) {
    ctx.addIssue({ code: "custom", message: "Propose at least one model or guide setting change" });
  }
  const seen = new Set<string>();
  for (const field of ["upserts", "removals"] as const) {
    proposal[field].forEach(({ modelId }, index) => {
      if (seen.has(modelId)) ctx.addIssue({ code: "custom", path: [field, index, "modelId"], message: "Duplicate canonical model operation" });
      seen.add(modelId);
    });
  }
});

function changeSchema<T extends z.ZodType>(entry: T) {
  return z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("added"), after: entry }),
    z.object({ kind: z.literal("changed"), before: entry, after: entry }),
    z.object({ kind: z.literal("removed"), before: entry }),
  ]);
}

const ModelGuideChangeSchema = changeSchema(ModelGuideEntrySchema);
const PublicMigrationConflictSchema = MigrationConflictSchema.omit({ sourceRows: true });
const GuideSettingsSchema = z.object({ staleAfterDays, ignoredRoutes: z.array(IgnoredRouteSchema) });
const GuideSettingsChangeSchema = z.object({ before: GuideSettingsSchema, after: GuideSettingsSchema });
const guideRecordFields = {
  kind: z.literal("model-guide"), id: z.uuid(), createdAt: z.iso.datetime(), fromMemberId: text, fromAgentId: text,
  baseline: z.hash("sha256"),
};

export const ModelGuideEntryHashesSchema = z.record(text, z.hash("sha256").nullable());
const currentRecord = z.object({
  ...guideRecordFields, schemaVersion: z.literal(3), proposal: ModelGuideUpdateSchema, changes: z.array(ModelGuideChangeSchema),
  entryBaselines: ModelGuideEntryHashesSchema, resolvedConflicts: z.array(PublicMigrationConflictSchema),
  settingsChange: GuideSettingsChangeSchema.optional(),
});
const legacyRecords = z.union([
  z.object({
    ...guideRecordFields, schemaVersion: z.literal(2),
    proposal: z.strictObject({ upserts: z.array(V2EntrySchema).default([]), removals: z.array(LegacyModelGuideRouteSchema).default([]) }),
    changes: z.array(changeSchema(V2EntrySchema)),
  }),
  z.object({
    ...guideRecordFields, schemaVersion: z.literal(1).optional(),
    proposal: z.strictObject({ upserts: z.array(legacyEntry).default([]), removals: z.array(LegacyModelGuideRouteSchema).default([]) }),
    changes: z.array(changeSchema(legacyEntry)),
  }),
]).transform(record => ({
  ...record, schemaVersion: record.schemaVersion ?? (1 as const),
  proposal: { upserts: record.proposal.upserts.map(migrateEntry), removals: record.proposal.removals.map(({ model }) => ({ modelId: model })) },
  changes: record.changes.map(change => {
    if (change.kind === "added") return { kind: change.kind, after: migrateEntry(change.after) };
    if (change.kind === "removed") return { kind: change.kind, before: migrateEntry(change.before) };
    return { kind: change.kind, before: migrateEntry(change.before), after: migrateEntry(change.after) };
  }),
}));

export const ModelGuideRecordSchema = z.union([currentRecord, legacyRecords]);
export const ModelGuideMigrationConflictsSchema = z.array(PublicMigrationConflictSchema);
export const ModelGuideViewSchema = currentRecord.extend({
  schemaVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  proposal: z.object(ModelGuideUpdateSchema.shape),
  entryBaselines: ModelGuideEntryHashesSchema.optional(),
  resolvedConflicts: z.array(PublicMigrationConflictSchema).optional(),
  status: z.enum(["pending", "stale", "approved", "rejected", "unavailable", "needs-resubmission"]),
  issues: z.array(z.object({ path: z.string(), message: z.string() })),
});

export type ModelGuide = z.infer<typeof ModelGuideSchema>;
export type ModelGuideUpdate = z.infer<typeof ModelGuideUpdateSchema>;
export type ModelGuideRecord = z.infer<typeof ModelGuideRecordSchema>;
export type ModelGuideChange = z.infer<typeof ModelGuideChangeSchema>;
type TaskTag = z.infer<typeof TaskTagSchema>;

export const MODEL_GUIDE_PROPOSAL_LIMIT = 256 * 1024;
export function validateModelGuideUpdate(input: unknown) {
  if (utf8Bytes(JSON.stringify(input) ?? "") > MODEL_GUIDE_PROPOSAL_LIMIT) {
    return { issues: [{ path: "$", message: "Proposal exceeds 256 KiB. Split it into smaller updates." }] };
  }
  const issues = proposalSecretIssues(input);
  if (issues.length) return { issues };
  const parsed = ModelGuideUpdateSchema.safeParse(input);
  if (parsed.success) return { proposal: parsed.data, issues };
  return { issues: parsed.error.issues.map(issue => ({
    path: proposalIssuePath(issue.path), message: issue.code === "custom" ? issue.message : "Invalid model guide field",
  })) };
}

export function applyModelGuideUpdate(guide: ModelGuide, proposal: ModelGuideUpdate) {
  const entries = new Map(guide.entries.map(entry => [entry.modelId, entry]));
  const changes: ModelGuideChange[] = [];
  for (const after of proposal.upserts) {
    const before = entries.get(after.modelId);
    if (!before) changes.push({ kind: "added", after });
    else if (canonical(before) !== canonical(after)) changes.push({ kind: "changed", before, after });
    entries.set(after.modelId, after);
  }
  for (const { modelId } of proposal.removals) {
    const before = entries.get(modelId);
    if (before) changes.push({ kind: "removed", before });
    entries.delete(modelId);
  }
  const touched = new Set([...proposal.upserts, ...proposal.removals].map(({ modelId }) => modelId));
  const after = V3GuideSchema.safeParse({
    ...guide, entries: [...entries.values()], ignoredRoutes: proposal.ignoredRoutes ?? guide.ignoredRoutes,
    migrationConflicts: guide.migrationConflicts.filter(({ modelId }) => !touched.has(modelId)),
    staleAfterDays: proposal.staleAfterDays ?? guide.staleAfterDays,
  });
  const resolvedConflicts = modelGuideMigrationConflicts(guide).filter(({ modelId }) => touched.has(modelId));
  const settings = (value: ModelGuide) => ({ ignoredRoutes: value.ignoredRoutes, staleAfterDays: value.staleAfterDays });
  const settingsChange = after.success && canonical(settings(guide)) !== canonical(settings(after.data)) ?
    { before: settings(guide), after: settings(after.data) } : undefined;
  return { guide: after.success ? after.data : undefined, changes, resolvedConflicts, settingsChange };
}

export function modelGuideMigrationConflicts(guide: ModelGuide) {
  return guide.migrationConflicts.map(({ modelId, rows }) => ({ modelId, rows }));
}

type GuideMetric = ModelGuideEntry["costTier"];
function effectiveMetric(inherited: GuideMetric | undefined, override?: GuideMetric) {
  return override ? { ...override, source: "route" as const } : inherited ? { ...inherited, source: "entry" as const } : undefined;
}

export function modelGuideRouteMetrics(entry: ModelGuideEntry, route: Route) {
  const costTier = route.costTier ? { ...route.costTier, source: "route" as const } : { ...entry.costTier, source: "entry" as const };
  const speedTier = route.speedTier ? { ...route.speedTier, source: "route" as const } : { ...entry.speedTier, source: "entry" as const };
  const contextWindowTokens = effectiveMetric(entry.contextWindowTokens, route.contextWindowTokens);
  const maxOutputTokens = effectiveMetric(entry.maxOutputTokens, route.maxOutputTokens);
  // Inherited speed retains its entry evidence and does not change existing route confidence.
  const confidence = [costTier, route.speedTier, contextWindowTokens, maxOutputTokens].every(metric => metric?.basis !== "inferred")
    ? "verified" as const : "inferred" as const;
  return { costTier, speedTier, ...(contextWindowTokens && { contextWindowTokens }), ...(maxOutputTokens && { maxOutputTokens }), confidence };
}

export function modelGuideRouteEntries(guide: ModelGuide | undefined) {
  return new Map(guide?.entries.flatMap(entry => entry.routes.map(route => [modelGuideKey(route), { entry, route }] as const)));
}

function routeHint(model: string) {
  return model.split("/").at(-1)?.replace(/(?:\[[a-z0-9]+\]|-free|-ultraspeed)$/i, "") ?? model;
}

function guideEntryStale(guide: ModelGuide, entry: ModelGuideEntry, now: Date) {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return today - Date.parse(entry.verifiedAt) > guide.staleAfterDays * 86_400_000;
}

function guideEntryMatchesTags(entry: ModelGuideEntry, tags: readonly TaskTag[]) {
  return !tags.length || tags.some(tag => entry.strengths.includes(tag) || entry.weaknesses.includes(tag));
}

export function modelGuideForCatalog(guide: ModelGuide, snapshot: ProviderCatalogSnapshot, tags: readonly TaskTag[], now: Date) {
  const byRoute = modelGuideRouteEntries(guide);
  const ignored = new Set(guide.ignoredRoutes.map(modelGuideKey));
  const availableWithoutKnowledge = [];
  const byModel = new Map<string, (ReturnType<typeof catalogRoute> & ReturnType<typeof modelGuideRouteMetrics>)[]>();
  const seen = new Set<string>();
  for (const provider of providerCatalogEntries(snapshot)) {
    if (!provider.enabled || provider.status !== "ready") continue;
    for (const model of provider.models ?? []) {
      if (model.isSelectable === false) continue;
      const item = catalogRoute(provider, model);
      const key = modelGuideKey(item);
      if (seen.has(key) || ignored.has(key) || proposalSecretIssues(item).length) continue;
      seen.add(key);
      const knowledge = byRoute.get(key);
      if (!knowledge) {
        const hint = routeHint(item.model);
        const candidateModelIds = guide.entries.filter(entry => routeHint(entry.modelId) === hint).map(entry => entry.modelId);
        availableWithoutKnowledge.push({ ...item, candidateModelIds, suggestedModelId: hint });
        continue;
      }
      const { entry, route } = knowledge;
      const routes = byModel.get(entry.modelId) ?? [];
      routes.push({ ...item, ...modelGuideRouteMetrics(entry, route) });
      byModel.set(entry.modelId, routes);
    }
  }
  let staleCount = 0;
  const available = guide.entries.flatMap(knowledge => {
    const catalogRoutes = byModel.get(knowledge.modelId);
    if (!catalogRoutes) return [];
    const stale = guideEntryStale(guide, knowledge, now);
    if (stale) staleCount++;
    if (!guideEntryMatchesTags(knowledge, tags)) return [];
    return [{ ...knowledge, catalogRoutes, confidence: modelGuideConfidence(knowledge), stale }];
  });
  const knowledgeNotOnHost = guide.entries.length - byModel.size;
  return { available, availableWithoutKnowledge, unmappedRoutes: availableWithoutKnowledge, knowledgeNotOnHost,
    migrationConflicts: modelGuideMigrationConflicts(guide),
    coverage: { availableWithoutKnowledge: availableWithoutKnowledge.length, unmappedRoutes: availableWithoutKnowledge.length,
      availableModels: byModel.size, knowledgeNotOnHost, stale: staleCount } };
}

export function modelGuideToolView(
  guide: ModelGuide, snapshot: ProviderCatalogSnapshot, input: z.infer<typeof ModelGuideFilterSchema>, now: Date,
) {
  const modelIds = new Set(input.modelIds);
  const providers = new Set(input.providers);
  const routes = new Set(input.routes?.map(modelGuideKey));
  if (input.detail && !modelIds.size && !providers.size && !routes.size) {
    return { isError: true as const, text: "Select at least one modelId, provider or route to read guide detail." };
  }

  // Compute coverage before applying presentation filters.
  const view = modelGuideForCatalog(guide, snapshot, [], now);
  const availableById = new Map(view.available.map(entry => [entry.modelId, entry]));
  const routeMatches = (route: Pick<Route, "provider" | "model">) =>
    (!providers.size || providers.has(route.provider)) && (!routes.size || routes.has(modelGuideKey(route)));
  const entryMatches = (entry: ModelGuideEntry) =>
    (!modelIds.size || modelIds.has(entry.modelId)) &&
    ((!providers.size && !routes.size) || entry.routes.some(routeMatches)) &&
    guideEntryMatchesTags(entry, input.tags ?? []);
  const entries = guide.entries.filter(entryMatches);
  const unmappedRoutes = view.unmappedRoutes.filter(route =>
    routeMatches(route) &&
    (!modelIds.size || modelIds.has(route.suggestedModelId) || route.candidateModelIds.some(id => modelIds.has(id))));
  const migrationConflicts = view.migrationConflicts.filter(conflict => conflict.rows.some(entryMatches));
  if (input.detail) {
    return { structuredContent: {
      ...view,
      available: entries.flatMap(entry => availableById.get(entry.modelId) ?? []),
      offHost: entries.filter(entry => !availableById.has(entry.modelId)),
      availableWithoutKnowledge: unmappedRoutes,
      unmappedRoutes,
      migrationConflicts,
    } };
  }

  const lines = entries.map(entry => {
    const selectable = new Set(availableById.get(entry.modelId)?.catalogRoutes.map(modelGuideKey));
    const row = {
      modelId: entry.modelId,
      vendor: entry.vendor,
      costTier: entry.costTier.value,
      speedTier: entry.speedTier.value,
      context: entry.contextWindowTokens?.value,
      maxOutput: entry.maxOutputTokens?.value,
      routes: entry.routes.map(route => {
        const id = `${route.provider}/${route.model}`;
        const available = selectable.has(modelGuideKey(route));
        if (available && !route.costTier && !route.speedTier && !route.contextWindowTokens && !route.maxOutputTokens) return id;
        return {
          route: id,
          ...(!available && { selectable: false }),
          costTier: route.costTier?.value,
          speedTier: route.speedTier?.value,
          context: route.contextWindowTokens?.value,
          maxOutput: route.maxOutputTokens?.value,
        };
      }),
      stale: guideEntryStale(guide, entry, now),
    };
    return JSON.stringify(row);
  });
  const hints = unmappedRoutes.map(({ provider, model, suggestedModelId, candidateModelIds }) =>
    JSON.stringify({ route: `${provider}/${model}`, hint: suggestedModelId, ...(candidateModelIds.length && { candidateModelIds }) }));
  return { text: [
    `Coverage (whole host) ${JSON.stringify(view.coverage)}`,
    "Entries (context and maxOutput are tokens; routes use provider/model; omitted route metrics inherit, and routes are selectable unless marked false)",
    ...lines,
    ...(hints.length ? ["Unmapped route hints", ...hints] : []),
    ...(migrationConflicts.length ? [`Migration conflicts ${JSON.stringify(migrationConflicts.map(conflict => conflict.modelId))}`] : []),
  ].join("\n") };
}

type CatalogProvider = ReturnType<typeof providerCatalogEntries>[number];
function catalogRoute(provider: CatalogProvider, model: NonNullable<CatalogProvider["models"]>[number]) {
  return {
    provider: provider.provider, model: model.id, displayName: model.label,
    modes: (provider.modes ?? []).map(({ id, label }) => ({ id, ...(label === undefined ? {} : { label }) })),
    thinkingOptions: (model.thinkingOptions ?? []).map(({ id, label }) => ({ id, label })),
    ...(model.defaultThinkingOptionId === undefined ? {} : { defaultThinkingOptionId: model.defaultThinkingOptionId }),
  };
}
