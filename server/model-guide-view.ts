import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { z } from "zod";
import {
  guideEntryMatchesTags, guideEntryStale, modelGuideForCatalog, modelGuideKey,
  type ModelGuide, type ModelGuideFilterSchema,
} from "../shared/model-guide";
import type { ProviderCatalogSnapshot } from "../shared/provider-catalog";
import { canonical } from "../shared/research-team";

const maxPageBytes = 8_000;
const cursorKey = randomBytes(32);
const pageHint = "more entries: call again with cursor or filter";
const cursorError = "Invalid model guide cursor. Start again without a cursor.";
const entryLegend = "Entries (context and maxOutput are tokens; routes use provider/model; omitted route metrics inherit, and routes are selectable unless marked false)";

type Filter = z.infer<typeof ModelGuideFilterSchema>;
type Entry = ModelGuide["entries"][number];
type Catalog = ReturnType<typeof modelGuideForCatalog>;
type Item =
  | { section: "entry"; id: string; entry: Entry; available?: Catalog["available"][number] }
  | { section: "unmapped"; id: string; route: Catalog["unmappedRoutes"][number] }
  | { section: "conflict"; id: string; conflict: Catalog["migrationConflicts"][number] };
type PageItem = Item | { section: "oversized"; id: string; itemSection: Item["section"] };
type Cursor = { offset: number; filters: string; baseline: string };
type Page = { text: string } | { structuredContent: Record<string, unknown> };

const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const sign = (payload: string) => createHmac("sha256", cursorKey).update(payload).digest("base64url");
function encodeCursor(value: Cursor) {
  const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function decodeCursor(token: string): Cursor | undefined {
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token) || token.length > 1024) return;
  const [payload, signature] = token.split(".") as [string, string];
  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return;
  try {
    const value: Cursor = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (Number.isSafeInteger(value.offset) && value.offset >= 0) return value;
  } catch { /* Corrupt tokens are invalid. */ }
}

function compactEntry({ entry, available }: Extract<Item, { section: "entry" }>, guide: ModelGuide, now: Date) {
  const selectable = new Set(available?.catalogRoutes.map(modelGuideKey));
  return {
    modelId: entry.modelId,
    vendor: entry.vendor,
    costTier: entry.costTier.value,
    speedTier: entry.speedTier.value,
    context: entry.contextWindowTokens?.value,
    maxOutput: entry.maxOutputTokens?.value,
    routes: entry.routes.map(route => {
      const id = `${route.provider}/${route.model}`;
      const active = selectable.has(modelGuideKey(route));
      if (active && !route.costTier && !route.speedTier && !route.contextWindowTokens && !route.maxOutputTokens) return id;
      return {
        route: id,
        ...(!active && { selectable: false }),
        costTier: route.costTier?.value,
        speedTier: route.speedTier?.value,
        context: route.contextWindowTokens?.value,
        maxOutput: route.maxOutputTokens?.value,
      };
    }),
    stale: guideEntryStale(guide, entry, now),
  };
}

function oversized(item: Extract<PageItem, { section: "oversized" }>) {
  return { section: item.itemSection, id: item.id };
}

function compactPage(items: readonly PageItem[], guide: ModelGuide, now: Date, coverage?: Catalog["coverage"], nextCursor?: string): Page {
  const entries: string[] = [];
  const hints: string[] = [];
  const conflicts: string[] = [];
  for (const item of items) {
    if (item.section === "entry") entries.push(JSON.stringify(compactEntry(item, guide, now)));
    if (item.section === "unmapped") {
      const { provider, model, suggestedModelId, candidateModelIds } = item.route;
      hints.push(JSON.stringify({ route: `${provider}/${model}`, hint: suggestedModelId, ...(candidateModelIds.length && { candidateModelIds }) }));
    }
    if (item.section === "conflict") conflicts.push(item.id);
    if (item.section === "oversized") entries.push(JSON.stringify({ oversized: oversized(item) }));
  }
  return { text: [
    ...(coverage ? [`Coverage (whole host) ${JSON.stringify(coverage)}`] : []),
    ...(entries.length || coverage ? [entryLegend, ...entries] : []),
    ...(hints.length ? ["Unmapped route hints", ...hints] : []),
    ...(conflicts.length ? [`Migration conflicts ${JSON.stringify(conflicts)}`] : []),
    ...(nextCursor ? [`nextCursor: ${nextCursor}`, pageHint] : []),
  ].join("\n") };
}

function detailPage(items: readonly PageItem[], coverage?: Catalog["coverage"], nextCursor?: string): Page {
  const available: Catalog["available"] = [];
  const offHost: Entry[] = [];
  const unmappedRoutes: Catalog["unmappedRoutes"] = [];
  const migrationConflicts: Catalog["migrationConflicts"] = [];
  const largeItems: Array<ReturnType<typeof oversized>> = [];
  const unselectableRoutes: { provider: string; model: string }[] = [];
  for (const item of items) {
    if (item.section === "entry") {
      if (item.available) available.push(item.available);
      else offHost.push(item.entry);
      const selectable = new Set(item.available?.catalogRoutes.map(modelGuideKey));
      for (const { provider, model } of item.entry.routes) {
        if (!selectable.has(modelGuideKey({ provider, model }))) unselectableRoutes.push({ provider, model });
      }
    }
    if (item.section === "unmapped") unmappedRoutes.push(item.route);
    if (item.section === "conflict") migrationConflicts.push(item.conflict);
    if (item.section === "oversized") largeItems.push(oversized(item));
  }
  return { structuredContent: {
    available, offHost, availableWithoutKnowledge: unmappedRoutes, unmappedRoutes, migrationConflicts,
    ...(unselectableRoutes.length && { unselectableRoutes }),
    ...(coverage && { coverage, knowledgeNotOnHost: coverage.knowledgeNotOnHost }),
    ...(largeItems.length && { oversized: largeItems }),
    ...(nextCursor && { nextCursor, hint: pageHint }),
  } };
}

function bytes(page: Page) {
  return Buffer.byteLength("text" in page ? page.text : JSON.stringify(page.structuredContent, null, 2));
}

function pageOf(items: readonly Item[], start: number, first: boolean, render: (items: readonly PageItem[], next: number, first: boolean) => Page) {
  const page: PageItem[] = [];
  let next = start;
  for (; next < items.length; next++) {
    const item = items[next]!;
    if (bytes(render([...page, item], next + 1, first)) <= maxPageBytes) {
      page.push(item);
      continue;
    }
    if (page.length || (first && bytes(render([item], next + 1, false)) <= maxPageBytes)) break;
    // Return a single oversized item intact and advance so it is never skipped.
    const marker: PageItem = { section: "oversized", id: item.id.slice(0, 120), itemSection: item.section };
    return render([item, marker], next + 1, first);
  }
  return render(page, next, first);
}

const byId = <T extends { id: string }>(a: T, b: T) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function modelGuideToolView(
  guide: ModelGuide, snapshot: ProviderCatalogSnapshot, input: Filter, now: Date, scope = "",
) {
  const modelIds = new Set(input.modelIds);
  const providers = new Set(input.providers);
  const routes = new Set(input.routes?.map(modelGuideKey));

  const tags = [...new Set(input.tags)].sort();
  const filters = digest([scope, !!input.detail, [...modelIds].sort(), [...providers].sort(), [...routes].sort(), tags]);
  const cursor = input.cursor ? decodeCursor(input.cursor) : undefined;
  if (input.cursor && !cursor) return { isError: true as const, text: cursorError };
  if (cursor && cursor.filters !== filters) {
    return { isError: true as const, text: "Model guide cursor filters changed. Repeat the same filters and mode." };
  }
  if (input.detail && !modelIds.size && !providers.size && !routes.size) {
    return { isError: true as const, text: "Select at least one modelId, provider or route to read guide detail." };
  }

  // Compute coverage before applying presentation filters.
  const view = modelGuideForCatalog(guide, snapshot, [], now);
  const availableById = new Map(view.available.map(entry => [entry.modelId, entry]));
  const routeMatches = (route: Pick<Entry["routes"][number], "provider" | "model">) =>
    (!providers.size || providers.has(route.provider)) && (!routes.size || routes.has(modelGuideKey(route)));
  const entryMatches = (entry: Entry) =>
    (!modelIds.size || modelIds.has(entry.modelId)) &&
    ((!providers.size && !routes.size) || entry.routes.some(routeMatches)) &&
    guideEntryMatchesTags(entry, tags);
  const entries = guide.entries.filter(entryMatches).map(entry => ({
    section: "entry" as const, id: entry.modelId, entry, available: availableById.get(entry.modelId),
  })).sort(byId);
  const unmapped = view.unmappedRoutes.filter(route =>
    routeMatches(route) &&
    (!modelIds.size || modelIds.has(route.suggestedModelId) || route.candidateModelIds.some(id => modelIds.has(id))))
    .map(route => ({ section: "unmapped" as const, id: modelGuideKey(route), route })).sort(byId);
  const conflicts = view.migrationConflicts.filter(conflict => conflict.rows.some(entryMatches))
    .map(conflict => ({ section: "conflict" as const, id: conflict.modelId, conflict })).sort(byId);
  const items: Item[] = [...entries, ...unmapped, ...conflicts];
  const baseline = digest([guide, view.coverage, items, now.toISOString().slice(0, 10)]);
  if (cursor && cursor.baseline !== baseline) {
    return { isError: true as const, text: "Model guide or host catalog changed. Start again without a cursor." };
  }
  if (cursor && cursor.offset >= items.length) return { isError: true as const, text: cursorError };

  return pageOf(items, cursor?.offset ?? 0, !cursor, (itemsOnPage, next, first) => {
    const nextCursor = next < items.length ? encodeCursor({ offset: next, filters, baseline }) : undefined;
    const coverage = first ? view.coverage : undefined;
    return input.detail
      ? detailPage(itemsOnPage, coverage, nextCursor)
      : compactPage(itemsOnPage, guide, now, coverage, nextCursor);
  });
}
