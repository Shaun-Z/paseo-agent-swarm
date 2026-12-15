import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { en, ja, ko, zh } from "../shared/messages";

const root = join(__dirname, "..");
const files = readdirSync(join(root, "client/dashboard")).filter(file => file.endsWith(".tsx")).map(file => join("client/dashboard", file));
const read = (file: string) => readFileSync(join(root, file), "utf8");
const lookup = (resource: unknown, key: string): unknown => key.split(".").reduce<unknown>((value, part) =>
  value && typeof value === "object" && part in value ? (value as Record<string, unknown>)[part] : undefined, resource);
const placeholders = (text: string) => [...text.matchAll(/{{\s*(\w+)\s*}}/g)].map(match => match[1]).sort();

describe("UI-S2 i18n guards", () => {
  it("has every new Overview and range key in en, ko, ja and zh with the same placeholders", () => {
    const resources = { en, ko, ja, zh } as const;
    const keys = [
      "overview.working_one", "overview.working_other", "overview.needYou_one", "overview.needYou_other", "overview.needsYou",
      "overview.hasError", "overview.errorHint", "overview.asks", "overview.asksHint", "overview.attention", "overview.attentionHint",
      "overview.missing", "overview.missingHint", "overview.onBackup", "overview.moveAsks", "overview.moveFailed",
      "overview.moveUnhandled", "overview.dismiss", "overview.badgeBackup", "overview.badgePending", "overview.badgeSpawned",
      "overview.messages", "overview.fromTo", "overview.allMessages", "overview.showAll", "overview.connections", "overview.between",
      "overview.openMap", "overview.noSwarm", "overview.noSwarmHint", "overview.close",
      "research.messageRange.label", "research.messageRange.empty", "research.graph", "research.noMessages",
      "research.constellation.close", "research.constellation.fit", "backup.primaryLater", "backup.primaryReady", "backup.moveHint",
    ];
    for (const key of keys) {
      const values = Object.fromEntries(Object.entries(resources).map(([lang, resource]) => [lang, lookup(resource, key)]));
      for (const [lang, value] of Object.entries(values)) expect(typeof value, `${lang}.${key}`).toBe("string");
      const expected = placeholders(values.en as string);
      for (const [lang, value] of Object.entries(values)) expect(placeholders(value as string), `${lang}.${key}`).toEqual(expected);
    }
  });

  it("uses only translation keys that exist in all four languages in the dashboard files", () => {
    const resources = { en, ko, ja, zh } as const;
    const used = new Set<string>();
    for (const file of files) for (const match of read(file).matchAll(/\bt\("([^"]+)"/g)) used.add(match[1]!);
    for (const key of used) {
      const variants = typeof lookup(en, key) === "string" ? [key] : [`${key}_one`, `${key}_other`];
      for (const variant of variants) {
        const values = Object.fromEntries(Object.entries(resources).map(([lang, resource]) => [lang, lookup(resource, variant)]));
        for (const [lang, value] of Object.entries(values)) expect(typeof value, `${lang}.${variant}`).toBe("string");
        const expected = placeholders(values.en as string);
        for (const [lang, value] of Object.entries(values)) expect(placeholders(value as string), `${lang}.${variant}`).toEqual(expected);
      }
    }
    expect(used.size).toBeGreaterThan(20);
  });

  it("keeps the removed embedded-map controls and texts out of the product", () => {
    for (const file of files) {
      const source = read(file);
      expect(source).not.toMatch(/constellation\.(expand|expandHint|touchHint)/);
      expect(source).not.toContain("onScrollLock");
    }
    expect("touchHint" in en.research.constellation).toBe(false);
    expect("expand" in en.research.constellation).toBe(false);
    expect("expandHint" in en.research.constellation).toBe(false);
  });
});

describe("UI-S2 source guards", () => {
  it("keeps the dashboard files on kit tokens: no raw font sizes, radii, gaps or colour literals", () => {
    for (const file of files) {
      const source = read(file);
      expect(source, file).not.toMatch(/\bfontSize:\s*\d/);
      expect(source, file).not.toMatch(/\bgap:\s*\d/);
      expect(source, file).not.toMatch(/\bborderRadius:\s*\d/);
      expect(source, file).not.toMatch(/\b(?:backgroundColor|color):\s*["']#/);
    }
  });

  it("keeps the needs-you mark a shape mark and the map label on the map ground", () => {
    const map = read("client/MemberConstellation.tsx");
    expect(map).toContain("constellation-needs-you-${node.id}");
    expect(map).toContain('Icon name="TriangleAlert"');
    expect(map).toContain("numberOfLines={2}");
    expect(map).toContain("backgroundColor: kit.card");
    expect(map).toContain("backgroundColor: kit.card");
  });

  it("does not import server code, node built-ins or the host client package in new dashboard files", () => {
    for (const file of files) {
      const source = read(file);
      expect(source, file).not.toMatch(/from\s+["'](?:\.\.\/)*server\//);
      expect(source, file).not.toMatch(/from\s+["']node:/);
      expect(source, file).not.toMatch(/from\s+["']@getpaseo\/client/);
    }
  });
});
