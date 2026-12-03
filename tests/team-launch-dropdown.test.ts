import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { launchCatalogChoices, launchDropdown } from "../client/launch-dropdown";
import { en, ja, ko, zh } from "../shared/messages";

type Snapshot = Parameters<typeof launchCatalogChoices>[0];

const thinkingSets = [{ options: [{ id: "low", label: "Low" }, { id: "high", label: "High" }], defaultOptionId: "high" }];
/** The compact wire payload: `entries` empty, providers under `compactSnapshot`, thinking sets shared by index. */
const compactPayload = {
  entries: [],
  compactSnapshot: {
    entries: [
      { provider: "test", enabled: true, status: "ready", label: "Test provider", models: [
        { id: "m", label: "Model M", thinkingSet: 0 },
        { id: "hidden", label: "Hidden", isSelectable: false },
      ] },
      { provider: "other", enabled: true, status: "ready", models: [{ id: "m", label: "Other M" }] },
      { provider: "disabled", enabled: false, status: "ready", models: [{ id: "m", label: "Disabled M" }] },
    ],
    thinkingSets,
  },
};
const compactOnly = compactPayload as unknown as Snapshot;
/** The expanded payload: providers in `entries`, thinking options on each model. */
const normalizedOnly = {
  entries: [
    { provider: "test", enabled: true, status: "ready", label: "Test provider", models: [
      { id: "m", label: "Model M", thinkingOptions: [{ id: "low", label: "Low" }] },
    ] },
    { provider: "disabled", enabled: false, status: "ready", models: [{ id: "m", label: "Disabled M" }] },
  ],
} as unknown as Snapshot;

describe("#1 launchCatalogChoices reads compact and expanded snapshots alike", () => {
  it("derives providers and models from a compact-only snapshot", () => {
    const result = launchCatalogChoices(compactOnly, "test", "m");

    expect(result.providers.map(entry => entry.provider)).toEqual(["test", "other"]);
    expect(result.provider?.provider).toBe("test");
    expect(result.models.map(model => model.id)).toEqual(["m"]);
    expect(result.model?.id).toBe("m");
  });

  it("resolves compact thinkingSets into the chosen model's thinking options", () => {
    const result = launchCatalogChoices(compactOnly, "test", "m");
    expect(result.thinkingOptions.map(option => option.id)).toEqual(["low", "high"]);
  });

  it("uses the expanded entries when they are present", () => {
    const result = launchCatalogChoices(normalizedOnly, "test", "m");

    expect(result.providers.map(entry => entry.provider)).toEqual(["test"]);
    expect(result.thinkingOptions.map(option => option.id)).toEqual(["low"]);
  });

  it("prefers expanded entries over a compact payload when both are present", () => {
    const both = {
      entries: [{ provider: "expanded", enabled: true, status: "ready", models: [{ id: "e", label: "Expanded" }] }],
      compactSnapshot: compactPayload.compactSnapshot,
    } as unknown as Snapshot;

    const result = launchCatalogChoices(both, "expanded", "e");

    expect(result.providers.map(entry => entry.provider)).toEqual(["expanded"]);
    expect(result.models.map(model => model.id)).toEqual(["e"]);
  });

  it("filters disabled providers and non-selectable models", () => {
    const result = launchCatalogChoices(compactOnly, "disabled", "m");

    expect(result.providers.map(entry => entry.provider)).not.toContain("disabled");
    expect(result.provider).toBeUndefined();
    expect(result.models).toEqual([]);
    expect(launchCatalogChoices(compactOnly, "test", "hidden").models.map(model => model.id)).toEqual(["m"]);
    expect(launchCatalogChoices(compactOnly, "test", "hidden").model).toBeUndefined();
  });

  it("returns empty choices for a missing or empty snapshot instead of throwing", () => {
    for (const snapshot of [undefined, { entries: [] } as unknown as Snapshot]) {
      const result = launchCatalogChoices(snapshot, "test", "m");
      expect(result.providers).toEqual([]);
      expect(result.provider).toBeUndefined();
      expect(result.models).toEqual([]);
      expect(result.model).toBeUndefined();
      expect(result.thinkingOptions).toEqual([]);
    }
  });

  it("ignores a thinkingSet index without a matching thinking set", () => {
    const noSets = { entries: [], compactSnapshot: { entries: [{ provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "M", thinkingSet: 4 }] }], thinkingSets: [] } } as unknown as Snapshot;
    expect(launchCatalogChoices(noSets, "test", "m").thinkingOptions).toEqual([]);
  });
});

describe("#1 modes follow the catalog and keep ID-only entries usable", () => {
  it("labels an ID-only provider mode with its id", () => {
    const snapshot = {
      entries: [{ provider: "test", enabled: true, status: "ready", modes: [{ id: "auto" }, { id: "plan", label: "Plan" }], models: [{ id: "m", label: "M" }] }],
    } as unknown as Snapshot;

    expect(launchCatalogChoices(snapshot, "test", "m").modes).toEqual([{ id: "auto", label: "auto" }, { id: "plan", label: "Plan" }]);
  });

  it("resolves compact model thinking from the shared sets", () => {
    const snapshot = {
      entries: [],
      compactSnapshot: { entries: [{ provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "M", thinkingSet: 0 }] }], thinkingSets: [{ options: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] },
    } as unknown as Snapshot;

    expect(launchCatalogChoices(snapshot, "test", "m").thinkingOptions.map(option => option.id)).toEqual(["low", "high"]);
  });
});

describe("#2 launchDropdown always yields an explicit state", () => {
  const options = Array.from({ length: 9 }, (_, index) => ({ id: `p${index}`, label: `Provider ${index}` }));

  it("returns the matching choices", () => {
    const result = launchDropdown(options, "", "success");
    expect(result.status).toBe("choices");
    expect(result.choices).toHaveLength(9);
    expect(result.searchable).toBe(true);
  });

  it("reports noMatches for a search that filters everything out", () => {
    const result = launchDropdown(options, "zzz", "success");
    expect(result.status).toBe("noMatches");
    expect(result.choices).toEqual([]);
  });

  it("is not searchable for a short list", () => {
    expect(launchDropdown(options.slice(0, 3), "", "success").searchable).toBe(false);
  });

  it.each([
    ["pending", "loading"],
    ["error", "error"],
    ["success", "empty"],
  ] as const)("maps an empty catalog in %s to the %s state", (catalogStatus, expected) => {
    expect(launchDropdown([], "", catalogStatus).status).toBe(expected);
  });

  it("treats an empty list with no catalog status as empty", () => {
    expect(launchDropdown([], "").status).toBe("empty");
  });
});

describe("#2 the editor renders the explicit states (static, layout assumed not executed)", () => {
  const editor = () => readFileSync(resolve(__dirname, "../client/MemberLaunchEditor.tsx"), "utf8");

  it("connects each panel state to a translated hint", () => {
    const source = editor();
    for (const key of ["research.launch.choicesError", "research.launch.noMatchingChoices", "research.launch.noChoices"]) expect(source).toContain(key);
    expect(source).toContain('status === "loading" ? t("loading")');
  });

  it("does not render a scroll strip when there are no choices and nothing optional to show", () => {
    const source = editor();
    expect(source).toMatch(/\(optional \|\| choices\.length > 0\) && <ScrollView/);
  });

  it("offers a retry for the error state", () => {
    const source = editor();
    expect(source).toMatch(/status === "error" && retryCatalog/);
    expect(source).toContain("catalog.refetch()");
  });

  it("reads the cached catalog and keeps the optional default row", () => {
    const source = editor();
    expect(source).toContain("launchCatalogChoices(catalog.data");
    expect(source).toContain("staleTime: 30_000");
    expect(source).toContain("optional && <Pressable");
  });

  it("keeps the provider and model fields as typed inputs by default so new drafts are unaffected", () => {
    const source = editor();
    expect(source).toContain("catalogOnly = false");
    for (const label of ["role.provider", "role.model"]) {
      const start = source.indexOf(`label={t("${label}")}`);
      expect(start).toBeGreaterThan(-1);
      const segment = source.slice(start, source.indexOf("colors={c}", start));
      expect(segment).toContain("selectionOnly={catalogOnly}");
      expect(segment).toContain("options=");
    }
    // Feature dropdowns stay selection-only.
    expect(source).toContain("selectionOnly");
  });

  it("defines every hint in all four languages", () => {
    for (const language of [en, ko, ja, zh]) {
      for (const key of ["choicesError", "noChoices", "noMatchingChoices"]) {
        expect(typeof (language.research.launch as Record<string, unknown>)[key]).toBe("string");
      }
    }
  });
});
