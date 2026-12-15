// Static guards for UI-S1, derived from ui/spec.md sections 5.2 and 6 without Git history.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { en, ja, ko, zh } from "../shared/messages";

const root = resolve(__dirname, "..");
const files = [
  resolve(root, "client/TeamScreen.tsx"),
  ...readdirSync(resolve(root, "client/kit")).map(name => resolve(root, "client/kit", name)),
];
const lookup = (resource: unknown, key: string): unknown => key.split(".").reduce<unknown>((node, part) => (node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined), resource);
const placeholders = (text: string) => [...text.matchAll(/{{\s*(\w+)\s*}}/g)].map(match => match[1]!).sort();

describe("UI-S1 messages and wiring", () => {
  it("has every literal message key used by client/kit and TeamScreen in en, ko, ja and zh with equal placeholders", () => {
    const keys = new Set<string>();
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/\bt\("([^"]+)"/g)) keys.add(match[1]!);
    }
    expect(keys.size).toBeGreaterThan(0);
    for (const key of keys) {
      const english = lookup(en, key) ?? lookup(en, `${key}_one`);
      expect(typeof english, `en ${key}`).toBe("string");
      for (const [code, resource] of Object.entries({ ko, ja, zh })) {
        const value = lookup(resource, key) ?? lookup(resource, `${key}_one`);
        expect(typeof value, `${code} ${key}`).toBe("string");
        if (typeof english === "string" && typeof value === "string") expect(placeholders(value), `${code} ${key}`).toEqual(placeholders(english));
      }
    }
  });

  it("passes openPanel with a workspaceId from the client registration to TeamScreen", () => {
    const source = readFileSync(resolve(root, "index.client.tsx"), "utf8");
    expect(source).toContain('openPanel={(panel, workspaceId) => client.openPanel(panel, { workspaceId })}');
    expect(source).toMatch(/addScreen\(\{ id: SCREEN_ID[\s\S]*<TeamScreen \{\.\.\.props\} openTeamPanel=/);
  });

  it("has no raw colour literals in the shared kit or TeamScreen", () => {
    const bad: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/#[0-9a-fA-F]{3,8}\b|\brgba?\([^)]*\)/g)) bad.push(`${file}: ${match[0]}`);
    }
    expect(bad).toEqual([]);
  });
});
