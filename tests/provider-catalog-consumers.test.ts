import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const source = (path: string) => readFileSync(resolve(__dirname, "..", path), "utf8");
/** Every v2 consumer of a provider snapshot. */
const CONSUMERS = ["client/launch-dropdown.ts", "client/AgentDashboard.tsx", "client/MemberAvatar.tsx", "server/research-team.ts"];

describe("#1 every v2 provider-snapshot consumer goes through the normaliser", () => {
  it.each(CONSUMERS)("%s calls providerCatalogEntries", file => {
    const text = source(file);
    expect(text).toContain("providerCatalogEntries(");
    expect(text).toMatch(/from "\.\.?\/shared\/provider-catalog"/);
  });

  it("no v2 consumer reads snapshot entries directly", () => {
    const offenders: string[] = [];
    for (const file of CONSUMERS) {
      const text = source(file);
      // A snapshot result must not be indexed through `.entries` outside the normaliser.
      if (/snapshot\(\s*\)\s*\)?\.entries|snapshot[^\n]*\.entries\.(length|filter|map)/.test(text)) offenders.push(file);
      if (/providers\.data\?\.entries/.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the legacy v1 modules out of the v2 normaliser", () => {
    expect(source("server/team.ts")).not.toContain("provider-catalog");
    expect(source("shared/team.ts")).not.toContain("provider-catalog");
  });

  it("keeps the editor query keys and cache as they were", () => {
    const editor = source("client/MemberLaunchEditor.tsx");
    expect(editor).toContain('queryKey: ["research-launch-providers", cwd]');
    expect(editor).toContain("staleTime: 30_000");
    expect(editor).toContain("paseo.providers.subscribe(");
  });

  it("feeds the dashboards' icon and default thinking from the normalised catalog", () => {
    const dashboard = source("client/AgentDashboard.tsx");
    expect(dashboard).toContain("providerCatalogEntries(providers.data)");
    expect(dashboard).toContain(".iconSvg");
    expect(dashboard).toContain("defaultThinkingOptionId");
    expect(source("client/MemberAvatar.tsx")).toContain("providerCatalogEntries(providers.data).map(entry => [entry.provider, entry.iconSvg]");
  });
});
