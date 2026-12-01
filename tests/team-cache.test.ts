import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { invalidateTeamQueries, PROJECT_TEAMS_KEY, subscribeTeamChanges, TEAM_QUERY_KEYS } from "../client/team-cache";

const clientSource = (name: string) => readFileSync(resolve(__dirname, `../client/${name}`), "utf8");

const fakeCache = () => {
  const calls: { queryKey: readonly unknown[]; refetchType?: string }[] = [];
  return {
    calls,
    invalidateQueries: async (options: { queryKey: readonly unknown[]; refetchType?: string }) => { calls.push(options); },
  };
};
/** React Query matches a query by prefix, so one invalidated prefix covers every key it starts with. */
const covered = (surface: readonly unknown[], keys: readonly (readonly unknown[])[]) =>
  keys.some(key => key.every((part, index) => surface[index] === part));

describe("#1 one shared query-key list invalidates every team surface", () => {
  it("includes the project list, research, workspace-agents and dashboard prefixes", () => {
    const keys = TEAM_QUERY_KEYS.map(key => [...key]);
    expect(keys).toContainEqual([...PROJECT_TEAMS_KEY]);
    for (const surface of [["research"], ["workspace-agents"], ["dashboard"]]) expect(keys).toContainEqual(surface);
  });

  it("covers the queries behind the list, editor, dashboard and header switcher", () => {
    const keys = TEAM_QUERY_KEYS.map(key => [...key]);
    for (const surface of [
      [...PROJECT_TEAMS_KEY],
      ["research", { workspaceId: "w" }],
      ["research", { projectId: "p" }],
      ["workspace-agents", "team"],
      ["workspace-agents", "members"],
      ["dashboard", "agents"],
      ["dashboard", "roster"],
    ]) expect(covered(surface, keys)).toBe(true);
  });

  it("invalidates each prefix once per call", async () => {
    const cache = fakeCache();
    await invalidateTeamQueries(cache as never);
    const keys = cache.calls.map(call => JSON.stringify(call.queryKey));
    expect(keys).toEqual(TEAM_QUERY_KEYS.map(key => JSON.stringify(key)));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("notifies header listeners and stops after unsubscribe", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeTeamChanges(listener);
    await invalidateTeamQueries(fakeCache() as never);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    await invalidateTeamQueries(fakeCache() as never);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("#1 static wiring of the shared helper", () => {
  it.each([
    ["TeamConfigTransfer.tsx", "Load"],
    ["GitTeamImport.tsx", "Git import"],
    ["ResearchTeam.tsx", "Apply/create/reset"],
    ["TeamScreen.tsx", "list actions"],
  ])("%s invalidates through the helper (%s)", (file) => {
    expect(clientSource(file)).toContain("invalidateTeamQueries");
  });

  it("keeps a single definition of the project team key", () => {
    expect(clientSource("team-cache.ts")).toContain("export const PROJECT_TEAMS_KEY");
    expect(clientSource("TeamScreen.tsx")).toMatch(/import \{[^}]*PROJECT_TEAMS_KEY[^}]*\} from "\.\/team-cache"/);
    for (const file of ["TeamPanel.tsx", "TeamScreen.tsx", "team-cache.ts"]) {
      expect(clientSource(file).match(/export const PROJECT_TEAMS_KEY/g) ?? []).toHaveLength(file === "team-cache.ts" ? 1 : 0);
    }
  });

  it("invalidates after a successful Load even when the local reload fails", () => {
    const source = clientSource("TeamConfigTransfer.tsx");
    expect(source).toMatch(/try \{[^}]*await onLoaded\(result\)[^}]*\}[\s\S]{0,80}finally \{ await invalidateTeamQueries\(cache\)/);
  });

  it("registers the header switcher as a team-change subscriber", () => {
    const source = readFileSync(resolve(__dirname, "../index.client.tsx"), "utf8");
    expect(source).toContain("subscribeTeamChanges");
    expect(source).toMatch(/subscribeTeamChanges\(\(\) => \{[^}]*syncHeaderButtons/);
  });
});
