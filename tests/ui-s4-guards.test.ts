import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { en, ja, ko, zh } from "../shared/messages";

const root = join(__dirname, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const lookup = (resource: unknown, key: string): unknown => key.split(".").reduce<unknown>((value, part) =>
  value && typeof value === "object" && part in value ? (value as Record<string, unknown>)[part] : undefined, resource);
const placeholders = (text: string) => [...text.matchAll(/{{\s*(\w+)\s*}}/g)].map(match => match[1]).sort();
const resources = { en, ko, ja, zh } as const;
const listDir = (dir: string) => existsSync(join(root, dir)) && statSync(join(root, dir)).isDirectory()
  ? readdirSync(join(root, dir)).filter(file => /\.(tsx|ts)$/.test(file)).map(file => join(dir, file)) : [];
const s4Files = () => {
  const known = ["client/KernelPanel.tsx", "client/ShadowPanel.tsx", "client/CommandBox.tsx", "client/KernelNotice.tsx"];
  const parts = [...listDir("client/kernel"), ...listDir("client/shadow")];
  return [...new Set([...known, ...parts])].filter(file => existsSync(join(root, file)));
};
const s4TextFiles = () => [...s4Files(), ...(existsSync(join(root, "client/kit/steps.tsx")) ? ["client/kit/steps.tsx"] : [])];

describe("UI-S4 source and language guards (10.14-10.15)", () => {
  it("uses translation keys that exist in en, ko, ja and zh with the same placeholders in the S4 files", () => {
    const files = s4TextFiles();
    expect(files.length).toBeGreaterThanOrEqual(4);
    const keys = new Set<string>();
    for (const file of files) {
      const source = read(file);
      for (const match of source.matchAll(/\bt\(\s*"([^"]+)"/g)) keys.add(match[1]!);
      // t("key") is the common form; also accept t('key').
      for (const match of source.matchAll(/\bt\(\s*'([^']+)'/g)) keys.add(match[1]!);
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
    expect(keys.size).toBeGreaterThan(30);
  });

  it("uses no client/ui.tsx styles and no literal sizes in KernelPanel, ShadowPanel, CommandBox, KernelNotice and their parts", () => {
    for (const file of s4Files()) {
      const source = read(file);
      expect(source, `${file} imports client/ui styles`).not.toMatch(/import\s*\{[^}]*\b(?:styles|Styles)\b[^}]*\}\s*from\s*["'](?:\.\.\/)+ui["']/);
      expect(source, `${file} imports from old ui module`).not.toMatch(/from\s+["'](?:\.\.?\/)+ui["']/);
      expect(source, `${file} uses old ScrollView screen styles`).not.toMatch(/\bstyles\s*\(\s*theme\.colors/);
      expect(source, `${file} font size literal`).not.toMatch(/\bfontSize:\s*\d/);
      expect(source, `${file} gap literal`).not.toMatch(/\bgap:\s*\d/);
      expect(source, `${file} radius literal`).not.toMatch(/\bborderRadius:\s*\d/);
      expect(source, `${file} spacing literal`).not.toMatch(/\b(?:padding|margin)(?:Horizontal|Vertical|Top|Bottom|Left|Right)?:\s*\d/);
      expect(source, `${file} raw colour literal`).not.toMatch(/\b(?:backgroundColor|color|borderColor):\s*["']#/);
      expect(source, `${file} server import`).not.toMatch(/from\s+["'](?:\.\.\/)+server\//);
      expect(source, `${file} node import`).not.toMatch(/from\s+["']node:/);
      expect(source, `${file} host client import`).not.toMatch(/from\s+["']@getpaseo\/client/);
    }
  });

  it("uses the kit Page/Dialog primitives and never puts an action menu inside a dialog in the S4 panels", () => {
    const kernel = read("client/KernelPanel.tsx"), shadow = read("client/ShadowPanel.tsx");
    expect(kernel).toMatch(/from\s+["']\.\/kit\/layout["']/);
    expect(shadow).toMatch(/from\s+["']\.\/kit\/layout["']/);
    expect(kernel).toContain("Page");
    expect(shadow).toContain("Page");
    // The questions/dialogs are kit Dialog, not inline cards.
    const dialogFiles = ["client/kernel/Questions.tsx", "client/kernel/Paths.tsx", "client/kernel/Decisions.tsx", "client/kernel/Reloads.tsx"];
    for (const file of dialogFiles) {
      const source = read(file);
      expect(source, file).toMatch(/from\s+["']\.\.\/kit\/Dialog["']/);
      expect(source, file).toContain("<Dialog");
      // No action menu inside a dialog.
      expect(source, file).not.toMatch(/\b(?:MenuIconButton|MenuButton|useMenu)\b/);
    }
    // Both panels use one shared StepCard part; the kernel Way and Shadow steps use it.
    writeSource: {
      expect(read("client/kernel/Way.tsx")).toMatch(/from\s+["']\.\.\/kit\/steps["']/);
      expect(read("client/ShadowPanel.tsx")).toMatch(/from\s+["']\.\/kit\/steps["']/);
      expect(read("client/kit/steps.tsx")).toContain("StepCard");
    }
    // Reason codes stay selectable text.
    expect(read("client/kernel/parts.tsx")).toContain("selectable");
    // CommandBox is a shared component used by both panels (kernel questions/decisions and shadow approvals/diagnostics).
    expect(read("client/shadow/parts.tsx")).toMatch(/CommandBox/);
    expect(read("client/shadow/Diagnostics.tsx")).toMatch(/CommandBox/);
    expect(read("client/kernel/Way.tsx")).toMatch(/CommandForm/);
    expect(read("client/kernel/Decisions.tsx")).toMatch(/CommandBox/);
  });
});
