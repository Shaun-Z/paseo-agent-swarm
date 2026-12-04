import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ModelGuideSchema } from "../shared/model-guide";
import { modelGuideToolView } from "../server/model-guide-view";

type FilterInput = Parameters<typeof modelGuideToolView>[2];
type Tag = NonNullable<FilterInput["tags"]>[number];

const now = new Date("2026-12-04T00:00:00Z");
const scope = "task-036-paging";
const HINT = "more entries: call again with cursor or filter";
const INVALID = "Invalid model guide cursor. Start again without a cursor.";
const FILTERS_CHANGED = "Model guide cursor filters changed. Repeat the same filters and mode.";
const SOURCE_CHANGED = "Model guide or host catalog changed. Start again without a cursor.";

type Input = {
  modelIds?: string[]; providers?: string[]; routes?: Array<{ provider: string; model: string }>;
  tags?: Tag[]; detail?: boolean; cursor?: string;
};
type CompactPage = { text: string; entries: Array<{ modelId: string }>; markers: Array<{ oversized: { section: string; id: string } }>; coverage: boolean; next?: string; bytes: number };
type DetailPage = { sc: Record<string, unknown>; entries: string[]; offHost: string[]; markers: Array<{ section: string; id: string }>; coverage: boolean; next?: string; bytes: number };

function guide38() {
  return ModelGuideSchema.parse(parse(readFileSync(resolve(__dirname, "fixtures/task-036-models.yaml"), "utf8")));
}
function catalog38() {
  const raw = JSON.parse(readFileSync(join(__dirname, "fixtures/task-036-catalog.json"), "utf8")) as Array<{
    provider: string; enabled: boolean; status?: string; models?: Array<{ id: string }>;
  }>;
  return { entries: raw.map(provider => ({ ...provider, models: (provider.models ?? []).map(model => ({ id: model.id, label: model.id })) })) };
}
function projected47() {
  const guide = guide38();
  const extra = Array.from({ length: 9 }, (_, index) => ({
    modelId: `projected-model-${index + 1}`, vendor: "ProjectedVendor",
    routes: [{ provider: "projected-prov", model: `projected-model-${index + 1}` }],
    strengths: [] as string[], weaknesses: [] as string[],
    costTier: { value: 3, basis: "inferred" as const }, speedTier: { value: 3, basis: "inferred" as const },
    contextWindowTokens: { value: 128_000, basis: "inferred" as const }, maxOutputTokens: { value: 16_384, basis: "inferred" as const },
    sources: [], verifiedAt: "2026-12-04",
  }));
  const projected = ModelGuideSchema.parse({
    version: 3, staleAfterDays: guide.staleAfterDays, entries: [...guide.entries, ...extra], ignoredRoutes: guide.ignoredRoutes,
  });
  const catalog = catalog38();
  const projectedCatalog = {
    entries: [...catalog.entries, {
      provider: "projected-prov", enabled: true, status: "ready",
      models: extra.map(entry => ({ id: entry.modelId, label: entry.modelId })),
    }],
  };
  return { guide: projected, catalog: projectedCatalog };
}

function compactPage(guide: ReturnType<typeof guide38>, catalog: unknown, input: Input): CompactPage {
  const view = modelGuideToolView(guide, catalog as never, input, now, scope) as { text?: string; isError?: boolean };
  expect(view.isError, view.text).toBeUndefined();
  const text = view.text ?? "";
  const rows = text.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as Record<string, unknown>);
  return {
    text,
    entries: rows.filter(row => typeof row.modelId === "string") as Array<{ modelId: string }>,
    markers: rows.filter(row => row.oversized) as Array<{ oversized: { section: string; id: string } }>,
    coverage: text.split("\n").some(line => line.startsWith("Coverage (whole host)")),
    next: /^nextCursor: (.+)$/m.exec(text)?.[1],
    bytes: Buffer.byteLength(text, "utf8"),
  };
}

function detailPage(guide: ReturnType<typeof guide38>, catalog: unknown, input: Input): DetailPage {
  const view = modelGuideToolView(guide, catalog as never, { ...input, detail: true }, now, scope) as { structuredContent?: Record<string, unknown>; isError?: boolean; text?: string };
  expect(view.isError, view.text).toBeUndefined();
  const sc = view.structuredContent as {
    available?: Array<{ modelId: string }>; offHost?: Array<{ modelId: string }>;
    coverage?: unknown; oversized?: Array<{ section: string; id: string }>; nextCursor?: string; hint?: string;
  };
  return {
    sc,
    entries: (sc.available ?? []).map(entry => entry.modelId),
    offHost: (sc.offHost ?? []).map(entry => entry.modelId),
    markers: sc.oversized ?? [],
    coverage: sc.coverage !== undefined,
    next: sc.nextCursor,
    bytes: Buffer.byteLength(JSON.stringify(sc, null, 2), "utf8"),
  };
}

function collectCompact(guide: ReturnType<typeof guide38>, catalog: unknown, input: Input) {
  const pages: CompactPage[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 100; guard++) {
    const page = compactPage(guide, catalog, { ...input, ...(cursor ? { cursor } : {}) });
    pages.push(page);
    if (!page.next) return pages;
    cursor = page.next;
  }
  throw new Error("compact paging did not terminate");
}

function collectDetail(guide: ReturnType<typeof guide38>, catalog: unknown, input: Input) {
  const pages: DetailPage[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 100; guard++) {
    const page = detailPage(guide, catalog, { ...input, ...(cursor ? { cursor } : {}) });
    pages.push(page);
    if (!page.next) return pages;
    cursor = page.next;
  }
  throw new Error("detail paging did not terminate");
}

function sortedIds(ids: string[]) {
  return [...ids].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

describe("TASK-036 follow-up 1. compact/detail paging", () => {
  it("keeps the 38-entry compact result on one page under the cap", () => {
    const pages = collectCompact(guide38(), catalog38(), {});
    expect(pages).toHaveLength(1);
    expect(pages[0]!.bytes).toBeLessThanOrEqual(8_000);
    expect(pages[0]!.entries).toHaveLength(38);
    expect(pages[0]!.coverage).toBe(true);
    expect(pages[0]!.next).toBeUndefined();
  });

  it("pages the 47-entry compact guide, keeps every normal page within 8,000 bytes, and reassembles in order", () => {
    const { guide, catalog } = projected47();
    const pages = collectCompact(guide, catalog, {});
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) expect(page.bytes).toBeLessThanOrEqual(8_000);
    expect(pages.filter(page => page.coverage)).toHaveLength(1);
    expect(pages[0]!.coverage).toBe(true);
    for (const page of pages.slice(1)) {
      expect(page.coverage).toBe(false);
      expect(page.text).not.toContain("Coverage (whole host)");
    }
    const ids = pages.flatMap(page => page.entries.map(entry => entry.modelId));
    expect(ids).toEqual(sortedIds(ids));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(sortedIds(guide.entries.map(entry => entry.modelId)));
    for (const page of pages.slice(0, -1)) expect(page.text).toContain(HINT);
    expect(pages.at(-1)!.text).not.toContain("nextCursor:");
  });

  it("pages detail with pretty-JSON size caps, first-page-only coverage, and exact reassembly", () => {
    const { guide, catalog } = projected47();
    const pages = collectDetail(guide, catalog, { providers: [...new Set(guide.entries.flatMap(entry => entry.routes.map(route => route.provider)))] });
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) expect(page.bytes).toBeLessThanOrEqual(8_000);
    expect(pages.filter(page => page.coverage)).toHaveLength(1);
    expect(pages[0]!.coverage).toBe(true);
    for (const page of pages.slice(0, -1)) expect(page.next).toBeTruthy();
    const ids = [...pages.flatMap(page => page.entries), ...pages.flatMap(page => page.offHost)];
    expect(ids).toEqual(sortedIds(ids));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(sortedIds(guide.entries.map(entry => entry.modelId)));
    expect(pages.at(-1)!.sc.hint).toBeUndefined();
  });

  it("preserves authored sibling routes in a scoped full detail entry", () => {
    const guide = ModelGuideSchema.parse({
      version: 3,
      entries: [{
        modelId: "sib", vendor: "V",
        routes: [{ provider: "a", model: "x" }, { provider: "b", model: "y" }],
        strengths: [], weaknesses: [],
        costTier: { value: 3, basis: "inferred" }, speedTier: { value: 3, basis: "inferred" },
        sources: [], verifiedAt: "2026-12-04",
      }],
    });
    const catalog = { entries: [
      { provider: "a", enabled: true, status: "ready", models: [{ id: "x", label: "X" }] },
      { provider: "b", enabled: true, status: "ready", models: [{ id: "y", label: "Y" }] },
    ] };
    const page = detailPage(guide, catalog, { providers: ["a"] });
    const entry = (page.sc.available as Array<{ modelId: string; routes: unknown[] }>)[0]!;
    expect(entry.modelId).toBe("sib");
    expect(entry.routes).toEqual([{ provider: "a", model: "x" }, { provider: "b", model: "y" }]);
  });
});

describe("TASK-036 follow-up 2. cursor binding", () => {
  it("accepts reordered/duplicated filters and rejects changed filters or mode", () => {
    const { guide, catalog } = projected47();
    const providers = [...new Set(guide.entries.flatMap(entry => entry.routes.map(route => route.provider)))];
    const first = compactPage(guide, catalog, { providers });
    expect(first.next).toBeTruthy();
    // Reordered and duplicated selectors are the same filter set.
    const reordered = compactPage(guide, catalog, { providers: [...providers].reverse().concat(providers[0]!), cursor: first.next! });
    expect(reordered.entries.length).toBeGreaterThan(0);

    const changed = modelGuideToolView(guide, catalog as never, { providers: providers.slice(1), cursor: first.next! }, now, scope) as { isError?: boolean; text?: string };
    expect(changed.isError).toBe(true);
    expect(changed.text).toBe(FILTERS_CHANGED);

    const modeChanged = modelGuideToolView(guide, catalog as never, { providers, cursor: first.next!, detail: true }, now, scope) as { isError?: boolean; text?: string };
    expect(modeChanged.isError).toBe(true);
    expect(modeChanged.text).toBe(FILTERS_CHANGED);
  });

  it("rejects invalid, guide-changed and catalog-changed cursors with the exact errors", () => {
    const { guide, catalog } = projected47();
    const providers = [...new Set(guide.entries.flatMap(entry => entry.routes.map(route => route.provider)))];
    const first = compactPage(guide, catalog, { providers });
    const cursor = first.next!;

    const invalid = modelGuideToolView(guide, catalog as never, { providers, cursor: `${cursor}x` }, now, scope) as { isError?: boolean; text?: string };
    expect(invalid.isError).toBe(true);
    expect(invalid.text).toBe(INVALID);

    const changedGuide = ModelGuideSchema.parse({ ...guide, entries: guide.entries.map((entry, index) => index === 0 ? { ...entry, vendor: `${entry.vendor}-changed` } : entry) });
    const guideChanged = modelGuideToolView(changedGuide, catalog as never, { providers, cursor }, now, scope) as { isError?: boolean; text?: string };
    expect(guideChanged.isError).toBe(true);
    expect(guideChanged.text).toBe(SOURCE_CHANGED);

    const changedCatalog = { entries: catalog.entries.map(provider => provider.provider === "claude" ? { ...provider, models: [] } : provider) };
    const catalogChanged = modelGuideToolView(guide, changedCatalog as never, { providers, cursor }, now, scope) as { isError?: boolean; text?: string };
    expect(catalogChanged.isError).toBe(true);
    expect(catalogChanged.text).toBe(SOURCE_CHANGED);
  });
});

describe("TASK-036 follow-up 3. oversized entries", () => {
  const huge = "a".repeat(9_000);
  function oversizedGuide(modelId = huge) {
    return ModelGuideSchema.parse({
      version: 3,
      entries: [
        {
          modelId, vendor: "HugeVendor",
          routes: [{ provider: "p", model: "huge" }],
          strengths: [], weaknesses: [],
          costTier: { value: 3, basis: "inferred" }, speedTier: { value: 3, basis: "inferred" },
          sources: [], verifiedAt: "2026-12-04",
        },
        {
          modelId: "zz-normal", vendor: "NormalVendor",
          routes: [{ provider: "p", model: "normal" }],
          strengths: [], weaknesses: [],
          costTier: { value: 3, basis: "inferred" }, speedTier: { value: 3, basis: "inferred" },
          sources: [], verifiedAt: "2026-12-04",
        },
      ],
    });
  }
  function oversizedCatalog() {
    return { entries: [{ provider: "p", enabled: true, status: "ready", models: [{ id: "huge", label: "Huge" }, { id: "normal", label: "Normal" }] }] };
  }

  it("returns an oversized compact entry in full, alone, marked and exempt from the cap, then advances", () => {
    const guide = oversizedGuide();
    const pages = collectCompact(guide, oversizedCatalog(), {});
    const page = pages.find(candidate => candidate.markers.some(marker => marker.oversized.id === huge.slice(0, 120)));
    expect(page).toBeDefined();
    // Anchor #375: the full entry is returned, alone, with the marker; never skipped.
    expect(page!.entries.map(entry => entry.modelId)).toEqual([huge]);
    expect(page!.markers).toHaveLength(1);
    expect(page!.bytes).toBeGreaterThan(8_000); // the sole cap exception
    const ids = pages.flatMap(candidate => candidate.entries.map(entry => entry.modelId));
    expect(ids).toContain("zz-normal");
    expect(ids).toContain(huge);
  });

  it("returns an oversized detail entry in full in its own page with the marker", () => {
    const guide = oversizedGuide();
    const page = detailPage(guide, oversizedCatalog(), { modelIds: [huge] });
    expect([...page.entries, ...page.offHost]).toContain(huge);
    expect(page.markers).toEqual([{ section: "entry", id: huge.slice(0, 120) }]);
    expect(page.bytes).toBeGreaterThan(8_000);
  });

  it("handles an oversized Unicode entry without hanging or skipping it", () => {
    const unicode = "汉".repeat(4_000);
    const guide = oversizedGuide(unicode);
    const pages = collectCompact(guide, oversizedCatalog(), {});
    const page = pages.find(candidate => candidate.markers.length);
    expect(page).toBeDefined();
    expect(page!.entries.map(entry => entry.modelId)).toEqual([unicode]);
    expect(pages.flatMap(candidate => candidate.entries.map(entry => entry.modelId))).toContain("zz-normal");
  });
});
