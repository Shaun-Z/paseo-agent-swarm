import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  ModelGuideFilterSchema,
  ModelGuideSchema,
  modelGuideForCatalog,
} from "../shared/model-guide";
import { modelGuideToolView } from "../server/model-guide-view";

const now = new Date("2026-12-04T00:00:00Z");

function smallGuide() {
  return ModelGuideSchema.parse({
    version: 3,
    entries: [
      {
        modelId: "m1", vendor: "V",
        routes: [{ provider: "a", model: "x" }, { provider: "b", model: "y" }],
        strengths: ["coding"], weaknesses: [],
        costTier: { value: 3, basis: "inferred" }, speedTier: { value: 3, basis: "inferred" },
        sources: [], verifiedAt: "2026-11-30",
      },
      {
        modelId: "m2", vendor: "V",
        routes: [{ provider: "a", model: "z" }],
        strengths: ["writing"], weaknesses: [],
        costTier: { value: 2, basis: "inferred" }, speedTier: { value: 4, basis: "inferred" },
        sources: [], verifiedAt: "2026-11-30",
      },
      {
        modelId: "m3", vendor: "V",
        routes: [{ provider: "c", model: "missing" }],
        strengths: ["coding"], weaknesses: [],
        costTier: { value: 5, basis: "inferred" }, speedTier: { value: 2, basis: "inferred" },
        sources: [], verifiedAt: "2026-11-30",
      },
    ],
  });
}

function loadTrimmedCatalog() {
  const raw = JSON.parse(readFileSync(join(__dirname, "fixtures/task-036-catalog.json"), "utf8")) as Array<{
    provider: string; enabled: boolean; status?: string; models?: Array<{ id: string }>;
  }>;
  return {
    entries: raw.map(provider => ({
      ...provider,
      // The fixture keeps only IDs; the catalog normalizer needs the Choice label.
      models: (provider.models ?? []).map(model => ({ id: model.id, label: model.id })),
    })),
  };
}

function smallCatalog() {
  return {
    entries: [
      { provider: "a", enabled: true, status: "ready", models: [{ id: "x", label: "X" }, { id: "z", label: "Z" }] },
      { provider: "b", enabled: true, status: "ready", models: [{ id: "y", label: "Y" }] },
      { provider: "c", enabled: true, status: "ready", models: [{ id: "unmapped", label: "U" }] },
    ],
  };
}

function textOf(input: Parameters<typeof modelGuideToolView>[2]) {
  const view = modelGuideToolView(smallGuide(), smallCatalog(), input, now) as { text?: string; isError?: boolean };
  expect(view.isError).toBeUndefined();
  return view.text ?? "";
}

function entryLines(text: string) {
  return text.split("\n").filter(line => line.startsWith("{"))
    .map(line => JSON.parse(line) as { modelId?: string })
    .filter((row): row is { modelId: string } => typeof row.modelId === "string");
}

function detail(input: Parameters<typeof modelGuideToolView>[2]) {
  return modelGuideToolView(smallGuide(), smallCatalog(), input, now) as {
    structuredContent?: {
      available: Array<{ modelId: string }>;
      offHost: Array<{ modelId: string }>;
      availableWithoutKnowledge: Array<{ provider: string; model: string }>;
      unmappedRoutes: Array<{ provider: string; model: string }>;
      coverage: { availableWithoutKnowledge: number };
    };
  };
}

describe("TASK-036 1. guide filters and selector semantics", () => {
  it("accepts the object route shape and rejects provider/model strings", () => {
    expect(ModelGuideFilterSchema.safeParse({ routes: [{ provider: "a", model: "x" }] }).success).toBe(true);
    const strings = ModelGuideFilterSchema.safeParse({ routes: ["a/x"] });
    expect(strings.success).toBe(false);
    expect(JSON.stringify(strings.error?.issues)).toMatch(/expected object|invalid input/i);
  });

  it("ORs within a list, ANDs between lists, and requires provider+route on the same authored route", () => {
    expect(entryLines(textOf({}))).toHaveLength(3);
    expect(entryLines(textOf({ providers: ["a", "b"] })).map(row => row.modelId)).toEqual(["m1", "m2"]);
    expect(entryLines(textOf({ providers: ["a"] })).map(row => row.modelId)).toEqual(["m1", "m2"]);
    expect(entryLines(textOf({ routes: [{ provider: "a", model: "x" }] })).map(row => row.modelId)).toEqual(["m1"]);
    // m1 has a/x and b/y, but no single route matches provider a + model y.
    expect(entryLines(textOf({ providers: ["a"], routes: [{ provider: "b", model: "y" }] }))).toEqual([]);
    expect(entryLines(textOf({ providers: ["b"], routes: [{ provider: "b", model: "y" }] })).map(row => row.modelId)).toEqual(["m1"]);
    // modelIds and tags also AND.
    expect(entryLines(textOf({ modelIds: ["m2"] })).map(row => row.modelId)).toEqual(["m2"]);
    expect(entryLines(textOf({ providers: ["a"], tags: ["coding"] })).map(row => row.modelId)).toEqual(["m1"]);
  });

  it("keeps whole-host coverage while filtering the compact rows", () => {
    const full = modelGuideForCatalog(smallGuide(), smallCatalog(), [], now);
    const text = textOf({ providers: ["a"] });
    expect(text.split("\n")[0]).toContain("Coverage (whole host)");
    // The filtered hint list can be empty, but coverage stays whole-host.
    expect(entryLines(text).map(row => row.modelId)).toEqual(["m1", "m2"]);
    const detailView = detail({ detail: true, providers: ["a"] });
    expect(detailView.structuredContent?.coverage.availableWithoutKnowledge).toBe(full.coverage.availableWithoutKnowledge);
    expect(detailView.structuredContent?.unmappedRoutes).toEqual([]);
  });

  it("requires a selector for detail and returns full on-host entries plus offHost", () => {
    const noSelector = modelGuideToolView(smallGuide(), smallCatalog(), { detail: true }, now) as { isError?: boolean; text?: string };
    expect(noSelector.isError).toBe(true);
    expect(noSelector.text).toMatch(/Select at least one modelId, provider or route/i);

    const onHost = detail({ detail: true, modelIds: ["m2"] }).structuredContent!;
    expect(onHost.available.map(entry => entry.modelId)).toEqual(["m2"]);
    expect(onHost.offHost).toEqual([]);

    const offHost = detail({ detail: true, modelIds: ["m3"] }).structuredContent!;
    expect(offHost.available).toEqual([]);
    expect(offHost.offHost.map(entry => entry.modelId)).toEqual(["m3"]);
  });

  it("defaults to text-only compact output with one JSON line per matching entry", () => {
    const view = modelGuideToolView(smallGuide(), smallCatalog(), {}, now) as { text?: string; structuredContent?: unknown };
    expect(view.structuredContent).toBeUndefined();
    expect(view.text).toBeTruthy();
    expect(entryLines(view.text!)).toHaveLength(3);
    // Authored route metrics are numeric; unavailable routes are marked selectable:false.
    expect(view.text).toContain('"modelId":"m3"');
    expect(view.text).toContain('"selectable":false');
  });
});

describe("TASK-036 2. 38-entry compact output budget", () => {
  it("keeps the retained 38-entry compact output within the 8,000-byte spec cap", () => {
    const guide = ModelGuideSchema.parse(parse(readFileSync(resolve(__dirname, "fixtures/task-036-models.yaml"), "utf8")));
    const catalog = loadTrimmedCatalog();
    expect(guide.entries).toHaveLength(38);
    const view = modelGuideToolView(guide, catalog as never, {}, now) as { text?: string };
    const bytes = Buffer.byteLength(view.text ?? "", "utf8");
    // Anchor #343 Q10: compact output for the 38-entry guide must be <= 8,000 bytes.
    expect(bytes, `compact 38-entry guide is ${bytes} UTF-8 bytes`).toBeLessThanOrEqual(8_000);
  });

  it("records the projected 47-entry compact size without imposing the 38-entry cap", () => {
    const guide = ModelGuideSchema.parse(parse(readFileSync(resolve(__dirname, "fixtures/task-036-models.yaml"), "utf8")));
    const catalog = loadTrimmedCatalog();
    const extra = Array.from({ length: 9 }, (_, index) => ({
      modelId: `projected-model-${index + 1}`,
      vendor: "ProjectedVendor",
      routes: [{ provider: "projected-prov", model: `projected-model-${index + 1}` }],
      strengths: ["coding"],
      weaknesses: ["low-latency"],
      costTier: { value: 3, basis: "inferred" as const },
      speedTier: { value: 3, basis: "inferred" as const },
      contextWindowTokens: { value: 128_000, basis: "inferred" as const },
      maxOutputTokens: { value: 16_384, basis: "inferred" as const },
      sources: [],
      verifiedAt: "2026-12-04",
    }));
    const projected = ModelGuideSchema.parse({
      version: 3,
      staleAfterDays: guide.staleAfterDays,
      entries: [...guide.entries, ...extra],
      ignoredRoutes: guide.ignoredRoutes,
    });
    const catalog47 = {
      entries: [...catalog.entries, {
        provider: "projected-prov",
        enabled: true,
        status: "ready",
        models: extra.map(entry => ({ id: entry.modelId, label: entry.modelId })),
      }],
    };
    // Part-C projection: paging measures the pages; no 38-entry cap is imposed here.
    let cursor: string | undefined;
    const pages: Array<{ bytes: number; entries: number }> = [];
    let total = 0;
    for (let guard = 0; guard < 100; guard++) {
      const view = modelGuideToolView(projected, catalog47 as never, cursor ? { cursor } : {}, now) as { text?: string };
      const text = view.text ?? "";
      const count = entryLines(text).length;
      pages.push({ bytes: Buffer.byteLength(text, "utf8"), entries: count });
      total += count;
      cursor = /^nextCursor: (.+)$/m.exec(text)?.[1];
      if (!cursor) break;
    }
    expect(projected.entries).toHaveLength(47);
    expect(total).toBe(47);
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.every(page => page.bytes > 0)).toBe(true);
  });
});
