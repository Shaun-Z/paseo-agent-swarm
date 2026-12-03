import { describe, expect, it } from "vitest";
import { providerCatalogEntries, type ProviderCatalogSnapshot } from "../shared/provider-catalog";
import { catalogFrom } from "../shared/validate";

const thinkingSets = [{ options: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }];
/** The compact wire payload: providers under compactSnapshot, thinking options shared by index. */
const compact = {
  entries: [],
  compactSnapshot: {
    entries: [
      { provider: "test", enabled: true, status: "ready", label: "Test", models: [
        { id: "m", label: "Model M", thinkingSet: 0 },
        { id: "plain", label: "Plain model" },
        { id: "hidden", label: "Hidden", isSelectable: false },
      ] },
      { provider: "disabled", enabled: false, status: "ready", models: [{ id: "m", label: "Disabled M" }] },
    ],
    thinkingSets,
  },
} as unknown as ProviderCatalogSnapshot;
/** The expanded payload: providers in entries, thinking options on each model. */
const expanded = {
  entries: [
    { provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "Model M", thinkingOptions: [{ id: "low", label: "Low" }] }] },
  ],
} as unknown as ProviderCatalogSnapshot;

const modelOf = (entries: ReturnType<typeof providerCatalogEntries>, id: string) =>
  entries.find(entry => entry.provider === "test")?.models?.find(model => model.id === id);
/** Find a model across providers, for snapshots whose provider id is not "test". */
const anyModel = (entries: ReturnType<typeof providerCatalogEntries>, id: string) =>
  entries.flatMap(entry => entry.models ?? []).find(model => model.id === id);

describe("#1 providerCatalogEntries normalises both wire shapes", () => {
  it("resolves a compact-only snapshot into providers and models", () => {
    const entries = providerCatalogEntries(compact);

    expect(entries.map(entry => entry.provider)).toEqual(["test", "disabled"]);
    expect(entries[0]?.label).toBe("Test");
    expect(entries[0]?.models?.map(model => model.id)).toEqual(["m", "plain", "hidden"]);
  });

  it("resolves thinkingSets into per-model thinkingOptions", () => {
    const entries = providerCatalogEntries(compact);

    expect(modelOf(entries, "m")?.thinkingOptions?.map(option => option.id)).toEqual(["low", "high"]);
    expect(modelOf(entries, "plain")?.thinkingOptions).toBeUndefined();
  });

  it("keeps a compact model that brings its own thinkingOptions", () => {
    const snapshot = {
      entries: [],
      compactSnapshot: { entries: [{ provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "M", thinkingOptions: [{ id: "only", label: "Only" }] }] }], thinkingSets },
    } as unknown as ProviderCatalogSnapshot;

    expect(modelOf(providerCatalogEntries(snapshot), "m")?.thinkingOptions?.map(option => option.id)).toEqual(["only"]);
  });

  it("uses an expanded snapshot as-is", () => {
    const entries = providerCatalogEntries(expanded);

    expect(entries).toEqual(expanded.entries);
    expect(modelOf(entries, "m")?.thinkingOptions?.map(option => option.id)).toEqual(["low"]);
  });

  it("prefers the expanded entries when both shapes are present", () => {
    const both = { entries: expanded.entries, compactSnapshot: compact.compactSnapshot } as unknown as ProviderCatalogSnapshot;

    expect(providerCatalogEntries(both).map(entry => entry.provider)).toEqual(["test"]);
    expect(modelOf(providerCatalogEntries(both), "m")?.thinkingOptions?.map(option => option.id)).toEqual(["low"]);
  });

  it.each([
    ["undefined", undefined],
    ["no entries", {}],
    ["empty entries without compact", { entries: [] }],
    ["empty compact entries", { entries: [], compactSnapshot: { entries: [], thinkingSets: [] } }],
  ])("returns no entries for a degenerate payload: %s", (_label, snapshot) => {
    expect(providerCatalogEntries(snapshot as ProviderCatalogSnapshot | undefined)).toEqual([]);
  });

  it("does not throw when a thinkingSet index has no matching set", () => {
    const snapshot = {
      entries: [],
      compactSnapshot: { entries: [{ provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "M", thinkingSet: 7 }] }], thinkingSets: [] },
    } as unknown as ProviderCatalogSnapshot;

    expect(modelOf(providerCatalogEntries(snapshot), "m")?.thinkingOptions).toBeUndefined();
  });

  it("keeps disabled and non-selectable entries for the consumers to filter as before", () => {
    const entries = providerCatalogEntries(compact);

    expect(catalogFrom(entries).map(entry => entry.id)).toEqual(["test"]);
    expect(catalogFrom(entries)[0]?.models.map(model => model.id)).toEqual(["m", "plain"]);
  });
});

describe("#1 malformed items are dropped per item, never all-or-nothing", () => {
  const mixed = {
    entries: [
      { provider: "valid-a", enabled: true, status: "ready", label: "Valid A", iconSvg: "<svg/>", modes: [{ id: "auto" }], models: [
        { id: "m", label: "Model M" },
        { id: "no-label" },
        null,
      ] },
      { provider: 42, enabled: true, status: "ready" },
      { enabled: true, status: "ready" },
      { provider: "valid-b", enabled: true, status: "ready", models: [{ id: "b1", label: "B1" }] },
    ],
    compactSnapshot: { entries: [], thinkingSets: [] },
  } as unknown as ProviderCatalogSnapshot;

  it("keeps the valid providers and their valid models beside malformed siblings", () => {
    const entries = providerCatalogEntries(mixed);

    expect(entries.map(entry => entry.provider)).toEqual(["valid-a", "valid-b"]);
    expect(entries[0]?.models?.map(model => model.id)).toEqual(["m"]);
    expect(entries[0]?.iconSvg).toBe("<svg/>");
  });

  it("keeps valid compact entries beside malformed ones", () => {
    const snapshot = {
      entries: [],
      compactSnapshot: { entries: [
        { provider: "compact-ok", enabled: true, status: "ready", modes: [null, "bad", { id: "auto" }], models: [{ id: "m", label: "M" }, { id: 7 }] },
        { provider: null, enabled: true, status: "ready" },
      ], thinkingSets: [{ options: [{ id: "low", label: "Low" }, { id: 3 }] }] },
    } as unknown as ProviderCatalogSnapshot;

    const entries = providerCatalogEntries(snapshot);

    expect(entries.map(entry => entry.provider)).toEqual(["compact-ok"]);
    expect(entries[0]?.modes?.map(mode => mode.id)).toEqual(["auto"]);
    expect(entries[0]?.models?.map(model => model.id)).toEqual(["m"]);
  });

  it("keeps a provider that omits status, defaulting it to unknown", () => {
    const snapshot = {
      entries: [{ provider: "statusless", enabled: true, models: [{ id: "m", label: "M" }] }, { provider: "ready", enabled: true, status: "ready", models: [{ id: "m", label: "M" }] }],
    } as unknown as ProviderCatalogSnapshot;

    const entries = providerCatalogEntries(snapshot);

    expect(entries.map(entry => [entry.provider, entry.status])).toEqual([["statusless", "unknown"], ["ready", "ready"]]);
    expect(catalogFrom(entries).map(entry => [entry.id, entry.ready])).toEqual([["statusless", false], ["ready", true]]);
  });

  it.each([
    ["entries is not a list", { entries: "nope" }],
    ["compact entries is not a list", { entries: [], compactSnapshot: { entries: "nope", thinkingSets: [] } }],
  ])("returns [] for a structurally invalid entry list: %s", (_label, snapshot) => {
    expect(providerCatalogEntries(snapshot as unknown as ProviderCatalogSnapshot)).toEqual([]);
  });

  it("tolerates a malformed thinkingSets list but keeps the entries", () => {
    const snapshot = { entries: [], compactSnapshot: { entries: [{ provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "M", thinkingSet: 0 }] }], thinkingSets: "nope" } } as unknown as ProviderCatalogSnapshot;

    const entries = providerCatalogEntries(snapshot);

    expect(entries.map(entry => entry.provider)).toEqual(["test"]);
    expect(modelOf(entries, "m")?.thinkingOptions).toBeUndefined();
  });

  it("tolerates a thinkingSets array with malformed entries", () => {
    const snapshot = {
      entries: [],
      compactSnapshot: { entries: [{ provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "M", thinkingSet: 1 }] }], thinkingSets: [null, { options: [{ id: "high", label: "High" }] }] },
    } as unknown as ProviderCatalogSnapshot;

    expect(modelOf(providerCatalogEntries(snapshot), "m")?.thinkingOptions?.map(option => option.id)).toEqual(["high"]);
  });
});

describe("#1 compact extras are preserved for the dashboards", () => {
  it("carries iconSvg and expands defaultOptionId to defaultThinkingOptionId", () => {
    const snapshot = {
      entries: [],
      compactSnapshot: {
        entries: [{ provider: "claude", enabled: true, status: "ready", iconSvg: "<svg id='claude'/>", models: [
          { id: "opus", label: "Opus", thinkingSet: 0 },
          { id: "own", label: "Own", defaultThinkingOptionId: "medium" },
        ] }],
        thinkingSets: [{ options: [{ id: "low", label: "Low" }, { id: "high", label: "High" }], defaultOptionId: "high" }],
      },
    } as unknown as ProviderCatalogSnapshot;

    const entries = providerCatalogEntries(snapshot);
    expect(entries[0]?.iconSvg).toBe("<svg id='claude'/>");
    expect(anyModel(entries, "opus")?.defaultThinkingOptionId).toBe("high");
    expect(anyModel(entries, "opus")?.thinkingOptions?.map(option => option.id)).toEqual(["low", "high"]);
    expect(anyModel(entries, "own")?.defaultThinkingOptionId).toBe("medium");
  });

  it("keeps a model whose thinkingSet index dangles", () => {
    const snapshot = {
      entries: [],
      compactSnapshot: { entries: [{ provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "M", thinkingSet: 9 }] }], thinkingSets: [] },
    } as unknown as ProviderCatalogSnapshot;

    expect(providerCatalogEntries(snapshot)[0]?.models?.map(model => model.id)).toEqual(["m"]);
  });
});

describe("#1 existing normalized hosts behave exactly as before", () => {
  const legacyFixture = [
    { provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "M" }, { id: "alternative", label: "Alternative" }], modes: [{ id: "auto" }] },
    { provider: "other", enabled: true, status: "ready", models: [{ id: "m", label: "M" }], modes: [{ id: "auto" }] },
  ] as unknown as readonly never[];

  it("returns the same providers, models, statuses and ID-only modes", () => {
    const entries = providerCatalogEntries({ entries: legacyFixture } as unknown as ProviderCatalogSnapshot);

    expect(entries.map(entry => [entry.provider, entry.status])).toEqual([["test", "ready"], ["other", "ready"]]);
    expect(entries[0]?.models?.map(model => model.id)).toEqual(["m", "alternative"]);
    expect(entries[0]?.modes).toEqual([{ id: "auto" }]);
    expect(catalogFrom(entries).map(entry => entry.id)).toEqual(["test", "other"]);
  });
});

describe("#1 server Apply uses the same normaliser", () => {
  it("validates a compact-only catalog the same way as an expanded one", () => {
    const fromCompact = catalogFrom(providerCatalogEntries(compact));
    const fromExpanded = catalogFrom(providerCatalogEntries(expanded));

    expect(fromCompact.map(entry => entry.id)).toEqual(["test"]);
    expect(fromExpanded.map(entry => entry.id)).toEqual(["test"]);
    expect(fromCompact[0]?.ready).toBe(true);
    // Both shapes expose the same model to validation; extra compact models stay filtered by selectability.
    expect(fromCompact[0]?.models.map(model => model.id)).toContain("m");
    expect(fromExpanded[0]?.models.map(model => model.id)).toContain("m");
  });
});
