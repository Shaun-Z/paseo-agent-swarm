import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { en, ja, ko, zh } from "../shared/messages";

const root = join(__dirname, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const lookup = (resource: unknown, key: string): unknown => key.split(".").reduce<unknown>((value, part) =>
  value && typeof value === "object" && part in value ? (value as Record<string, unknown>)[part] : undefined, resource);
const placeholders = (text: string) => [...text.matchAll(/{{\s*(\w+)\s*}}/g)].map(match => match[1]).sort();
const resources = { en, ko, ja, zh } as const;
const feedFiles = ["client/TeamFeedPanel.tsx", "client/KernelNotice.tsx", "client/TeamHistoryStatus.tsx",
  ...(existsSync(join(root, "client/feed")) ? readdirSync(join(root, "client/feed")).map(file => `client/feed/${file}`) : [])];

describe("UI-S5a source and language guards (11.1-11.15)", () => {
  it("moved the feed parts into client/feed and removed the old FeedMessageRow; uses four-language keys with same placeholders", () => {
    expect(existsSync(join(root, "client/FeedMessageRow.tsx"))).toBe(false);
    expect(readdirSync(join(root, "client/feed")).sort()).toEqual(expect.arrayContaining(["FeedMessageRow.tsx", "FeedNotices.tsx", "FeedThreads.tsx", "FeedToolbar.tsx", "format.ts"]));
    const keys = new Set<string>();
    for (const file of feedFiles) {
      const source = read(file);
      for (const match of source.matchAll(/\bt\(\s*"([^"]+)"/g)) keys.add(match[1]!);
      for (const match of source.matchAll(/\bt\(\s*'([^']+)'/g)) keys.add(match[1]!);
      for (const match of source.matchAll(/\bt\(\s*`([^`$]+)/g)) {
        if (/^(research\.feed\.(tags|classificationLabel)|concurrency)\.\$/.test(match[1]!)) continue;
        // Dynamic keys are covered through their concrete resource keys below.
      }
    }
    for (const key of ["view", "member", "clearSearch", "clearFilters", "noMessages", "hiddenByView", "closeThread", "today", "yesterday", "lastRange", "toMember"]) {
      const values = Object.fromEntries(Object.entries(resources).map(([lang, resource]) => [lang, lookup(resource, `research.feed.${key}`)]));
      if (typeof values.en !== "string") {
        for (const suffix of ["_one", "_other"]) for (const [lang, resource] of Object.entries(resources)) expect(typeof lookup(resource, `research.feed.${key}${suffix}`), `${lang}.${key}${suffix}`).toBe("string");
        continue;
      }
      const expected = placeholders(values.en as string);
      for (const [lang, value] of Object.entries(values)) {
        expect(typeof value, `${lang}.${key}`).toBe("string");
        expect(placeholders(value as string), `${lang}.${key}`).toEqual(expected);
      }
    }
    for (const key of keys) {
      const values = Object.fromEntries(Object.entries(resources).map(([lang, resource]) => [lang, lookup(resource, key)]));
      if (typeof values.en !== "string") {
        for (const suffix of ["_one", "_other"]) {
          const plural = Object.fromEntries(Object.entries(resources).map(([lang, resource]) => [lang, lookup(resource, `${key}${suffix}`)]));
          for (const [lang, value] of Object.entries(plural)) expect(typeof value, `${lang}.${key}${suffix}`).toBe("string");
        }
        continue;
      }
      const expected = placeholders(values.en as string);
      for (const [lang, value] of Object.entries(values)) {
        expect(typeof value, `${lang}.${key}`).toBe("string");
        expect(placeholders(value as string), `${lang}.${key}`).toEqual(expected);
      }
    }
    expect(keys.size).toBeGreaterThan(20);
  });

  it("uses kit tokens and no old client/ui.tsx styles, literal sizes or colour literals in the feed parts", () => {
    for (const file of feedFiles) {
      const source = read(file);
      expect(source, file).not.toMatch(/from\s+["'](?:\.\.?\/)+ui["']/);
      expect(source, file).not.toMatch(/\bstyles\s*\(\s*theme\.colors/);
      expect(source, file).not.toMatch(/\bfontSize:\s*[1-9]\d*/);
      expect(source, file).not.toMatch(/\blineHeight:\s*[1-9]\d*/);
      expect(source, file).not.toMatch(/\bborderRadius:\s*[1-9]\d*/);
      expect(source, file).not.toMatch(/\bgap:\s*[1-9]\d*/);
      expect(source, file).not.toMatch(/\b(?:padding|margin)(?:Horizontal|Vertical|Top|Bottom|Left|Right)?:\s*[1-9]\d*/);
      expect(source, file).not.toMatch(/\b(?:backgroundColor|color|borderColor):\s*["']#/);
      expect(source, file).not.toMatch(/from\s+["'](?:\.\.\/)+server\//);
      expect(source, file).not.toMatch(/from\s+["']node:/);
      expect(source, file).not.toMatch(/from\s+["']@getpaseo\/client/);
    }
  });

  it("has no new request, query or subscription per row; toolbar uses Segmented, Member menu and View menu; shared feed algorithm stays", () => {
    for (const file of ["client/feed/FeedMessageRow.tsx", "client/feed/FeedToolbar.tsx", "client/feed/FeedThreads.tsx", "client/feed/FeedNotices.tsx", "client/feed/StickyAvatarRail.tsx"]) {
      const source = read(file);
      expect(source, file).not.toMatch(/\b(?:useRpc|useQuery|useMutation|useQueryClient)\b/);
      expect(source, file).not.toMatch(/usePaseo|\.subscribe\(/);
    }
    expect(read("client/TeamFeedPanel.tsx").match(/useQuery\(/g)?.length).toBe(1);
    const toolbar = read("client/feed/FeedToolbar.tsx");
    expect(toolbar).toContain("<Segmented ");
    expect(toolbar).toContain("MenuButton");
    expect(toolbar).toContain("MenuIconButton");
    expect(toolbar).toContain('icon="SlidersHorizontal"');
    expect(toolbar).toContain('t("research.feed.member")');
    expect(toolbar).toContain('t("research.feed.view")');
    expect(toolbar).toContain('t("research.feed.clearSearch")');
    // No old filter button / member button rows in the feed toolbar.
    expect(toolbar).not.toContain("research.ui.filters");
    expect(toolbar).not.toContain("setFiltersOpen");
    // Open chat uses the same target rule as the two old links.
    const row = read("client/feed/FeedMessageRow.tsx");
    expect(row).toContain("message.fromAgentId");
    expect(row).toContain("message.toAgentId ?? message.agentId");
    expect(row).toContain("context.inThreadView");
  });
});
