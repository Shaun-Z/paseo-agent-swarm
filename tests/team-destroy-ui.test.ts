import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { en, ja, ko, zh } from "../shared/messages";

const screenSource = () => readFileSync(resolve(__dirname, "../client/TeamScreen.tsx"), "utf8");
const resources = { en, ko, ja, zh } as const;

function lookup(resource: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>((node, part) => (node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined), resource);
}
/** Every `screen.delete*` key the destroy UI actually renders. */
const destroyKeys = () => [...new Set([...screenSource().matchAll(/t\("(screen\.delete[A-Za-z]+)"/g)].map(match => match[1]!))].sort();

describe("#4 destroy UI text exists in all four languages", () => {
  it("renders at least the confirmation, the two toggles and the Workspace messages", () => {
    const keys = destroyKeys();
    expect(keys).toContain("screen.deleteConfirm");
    expect(keys).toContain("screen.deleteKeepRecords");
    expect(keys).toContain("screen.deleteArchiveWorkspace");
    expect(keys).toContain("screen.deleteWorkspaceSkipped");
    expect(keys).toContain("screen.deleteWorkspaceWarning");
  });

  it.each(Object.keys(resources) as (keyof typeof resources)[])("defines every rendered destroy key in %s", language => {
    for (const key of destroyKeys()) {
      const value = lookup(resources[language], key);
      if (value !== undefined) {
        expect(typeof value, `${language}:${key}`).toBe("string");
        expect(String(value).trim()).not.toBe("");
        continue;
      }
      for (const suffix of ["_one", "_other"] as const) {
        const plural = lookup(resources[language], `${key}${suffix}`);
        expect(typeof plural, `${language}:${key}${suffix}`).toBe("string");
        expect(String(plural).trim()).not.toBe("");
        expect(String(plural), `${language}:${key}${suffix}`).toContain("{{count}}");
      }
    }
  });
});

describe("#4 destroy UI defaults and wiring (static, assumed for rendering)", () => {
  it("defaults Keep development records ON and Archive Workspace OFF", () => {
    const source = screenSource();
    expect(source).toMatch(/useState\(true\)\s*;?[^\n]*setKeepRecords|const \[keepRecords, setKeepRecords\] = useState\(true\)/);
    expect(source).toContain("const [keepRecords, setKeepRecords] = useState(true);");
    expect(source).toContain("const [archiveWorkspace, setArchiveWorkspace] = useState(false);");
  });

  it("binds each toggle to its state and passes both flags to team.delete", () => {
    const source = screenSource();
    expect(source).toContain('value={keepRecords} onValueChange={setKeepRecords}');
    expect(source).toContain('value={archiveWorkspace} onValueChange={setArchiveWorkspace}');
    expect(source).toMatch(/remove\(\{ ?\.\.\.team, keepRecords, archiveWorkspace ?\}\)|mutationFn: \(team: \{[^}]*keepRecords[^}]*archiveWorkspace[^}]*\}/);
  });

  it("loads the read-only preview before offering the destructive action", () => {
    const source = screenSource();
    expect(source).toContain("useRpc(teamDeletePreviewRpc)");
    expect(source).toMatch(/enabled: confirming !== null/);
    expect(source).toContain("deletePreview.data.sessions.count");
    expect(source).toContain("deletePreview.data.configPaths.map");
    expect(source).toContain("deletePreview.data.recordPaths.map");
    expect(source).toContain("deletePreview.data.externalPaths.map");
  });
});
