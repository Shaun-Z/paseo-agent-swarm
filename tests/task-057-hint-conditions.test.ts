import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dismissResearchHint, loadResearch, readResearch } from "../server/research-team";
import { hintPreferencesFile } from "../shared/swarm-paths";
import type { ResearchTeam } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

async function setup(team = teamFixture()) {
  const f = await createServerFixture();
  fixtures.push(f);
  await save(f, team);
  return { f, team, path: join(f.root, hintPreferencesFile(team.id)) };
}

async function save(f: ServerFixture, team: ResearchTeam) {
  await writeFile(join(f.root, "swarm.json"), JSON.stringify(team));
  return loadResearch({ workspaceId: "wks", path: "swarm.json" }, f.ctx);
}

const read = (f: ServerFixture) => readResearch({ workspaceId: "wks" }, f.ctx);
const dismiss = (f: ServerFixture, teamId: string, hintId: string, roleIds?: string[]) =>
  dismissResearchHint({ workspaceId: "wks", teamId, hintId, ...(roleIds ? { roleIds } : {}) } as never, f.ctx);
const spawn = (team: ResearchTeam, ...ids: string[]): ResearchTeam => ({
  ...team,
  roles: team.roles.map(role => ids.includes(role.id) ? { ...role, grants: [...(role.grants ?? []), { capability: "swarm.spawn" }] } as never : role),
});

describe("TASK-057 condition-aware hint scopes", () => {
  it("stores spawn-roles with the current sorted Role IDs and hides it while that set is unchanged", async () => {
    const { f, team, path } = await setup(spawn(teamFixture(), "anchor"));
    await dismiss(f, team.id, "spawn-roles", ["anchor"]);

    expect((await read(f)).dismissedHints).toEqual(["spawn-roles"]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual([{ hintId: "spawn-roles", roleIds: ["anchor"] }]);

    // Reordering the same set does not change the condition.
    await save(f, { ...spawn(teamFixture(), "anchor"), roles: [...spawn(teamFixture(), "anchor").roles].reverse() });
    expect((await read(f)).dismissedHints).toEqual(["spawn-roles"]);
  });

  it("reappears when the set of Roles holding swarm.spawn changes", async () => {
    const { f, team } = await setup(spawn(teamFixture(), "anchor"));
    await dismiss(f, team.id, "spawn-roles", ["anchor"]);
    expect((await read(f)).dismissedHints).toContain("spawn-roles");

    await save(f, spawn(teamFixture(), "anchor", "programmer"));
    expect((await read(f)).dismissedHints ?? []).not.toContain("spawn-roles");
  });

  it("keeps spawn-roles hidden for an order-only change of the same spawning Role set", async () => {
    const initial = spawn(teamFixture(), "anchor", "programmer");
    const { f, team } = await setup(initial);
    await dismiss(f, team.id, "spawn-roles", ["programmer", "anchor"]);
    expect((await read(f)).dismissedHints).toEqual(["spawn-roles"]);

    await save(f, { ...initial, roles: [...initial.roles].reverse() });
    expect((await read(f)).dismissedHints).toEqual(["spawn-roles"]);
  });

  it("stores a stale condition as supplied and keeps the current hint visible instead of rejecting", async () => {
    const { f, team, path } = await setup(spawn(teamFixture(), "anchor"));
    await expect(dismiss(f, team.id, "spawn-roles", ["programmer"])).resolves.toEqual({ hintId: "spawn-roles" });

    expect(JSON.parse(await readFile(path, "utf8"))).toEqual([{ hintId: "spawn-roles", roleIds: ["programmer"] }]);
    expect((await read(f)).dismissedHints ?? []).not.toContain("spawn-roles");
  });

  it("accepts an empty Role set and hides the hint when no Role has swarm.spawn", async () => {
    const { f, team } = await setup(teamFixture());
    await expect(dismiss(f, team.id, "spawn-roles", [])).resolves.toEqual({ hintId: "spawn-roles" });
    expect((await read(f)).dismissedHints).toEqual(["spawn-roles"]);
  });

  it("rejects roleIds on ordinary hints, an omitted condition, unknown IDs and more than 64 Role IDs", async () => {
    const { f, team, path } = await setup(spawn(teamFixture(), "anchor"));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "[]\n");

    await expect(dismiss(f, team.id, "spawn-grant", ["anchor"])).rejects.toThrow(/only accepted for that hint/i);
    await expect(dismiss(f, team.id, "spawn-roles")).rejects.toThrow(/Role IDs are required for spawn-roles/i);
    await expect(dismiss(f, team.id, "unknown-hint")).rejects.toThrow();
    await expect(dismiss(f, team.id, "spawn-roles", Array.from({ length: 65 }, (_, index) => `role-${index}`))).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("[]\n");
  });

  it("does not rewrite the file when the same condition is dismissed again", async () => {
    const { f, team, path } = await setup(spawn(teamFixture(), "anchor"));
    await dismiss(f, team.id, "spawn-roles", ["anchor"]);
    const bytes = await readFile(path, "utf8");
    await dismiss(f, team.id, "spawn-roles", ["anchor"]);
    expect(await readFile(path, "utf8")).toBe(bytes);
  });

  it("reads v0.5.7 plain-array sidecars and ignores legacy warning and unconditional spawn-roles strings", async () => {
    const { f, team, path } = await setup(spawn(teamFixture(), "anchor"));
    await mkdir(dirname(path), { recursive: true });
    const old = ["spawn-grant", "spawn-roles", "auto-without-spawn", "proposals-empty"];
    await writeFile(path, JSON.stringify(old));

    const state = await read(f);
    expect(state.errors).toEqual([]);
    expect([...(state.dismissedHints ?? [])].sort()).toEqual(["proposals-empty", "spawn-grant"]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(old);
  });

  it("does not accept auto-without-spawn as a dismissable hint ID", async () => {
    const { f, team } = await setup(spawn(teamFixture(), "anchor"));
    await expect(dismiss(f, team.id, "auto-without-spawn")).rejects.toThrow();
  });
});
