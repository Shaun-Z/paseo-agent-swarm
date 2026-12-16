// Verifier tests for UI-F2/F3/F4 server-facing facts: definitions in every real server error shape (package folders, legacy teams, single files),
// Project/Workspace broken-file refusal and unchanged bytes.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, loadResearch, readResearch } from "../server/research-team";
import { serializeTeamConfig } from "../server/team-config";
import { namesDefinition } from "../shared/swarm-paths";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

async function write(f: ServerFixture, file: string, text: string) {
  await mkdir(join(f.root, dirname(file)), { recursive: true });
  await writeFile(join(f.root, file), text);
}

describe("UI-F3 detection against real server error texts and paths", () => {
  const bad: [string, string][] = [
    [".agents/swarms/a.yaml", "id: [\n"],
    [".agents/swarms/pack/swarm.yaml", "id: [\n"],
    [".agents/swarms/pack/swarm.yml", "id: [\n"],
    [".agents/swarms/pack/swarm.json", "{"],
    [".agents/teams/old.yml", "id: [\n"],
    [".agents/teams/old.json", "{"],
    [".agents/swarm.json", "{"],
    [".agents/swarm.yaml", "id: [\n"],
    [".agents/swarm.yml", "id: [\n"],
    [".agents/team.json", "{"],
    [".agents/team.yaml", "id: [\n"],
    [".agents/team.yml", "id: [\n"],
  ];
  it.each(bad)("namesDefinition detects the server error for %s", async (file, text) => {
    const f = await createServerFixture(); fixtures.push(f);
    await write(f, file, text);
    for (const target of [{ workspaceId: "wks" }, { projectId: "prj_1" }]) {
      const read = await readResearch(target, f.ctx);
      expect(read.team).toBeNull();
      expect(read.errors.some(error => error.includes(file)), `${JSON.stringify(target)}: ${read.errors.join(" | ")}`).toBe(true);
      expect(namesDefinition(read.errors), read.errors.join(" | ")).toBe(true);
    }
  });

  it("detects a schema error in a package definition and a duplicate workspace claim across swarms and legacy teams", async () => {
    const f = await createServerFixture(); fixtures.push(f);
    const packageFile = ".agents/swarms/pack/swarm.yaml";
    const invalid = { version: 2, id: "research", workspace: "research", roles: [{ id: "anchor", name: "Anchor" }], members: [{ id: "lead", roleId: "missing", launchSnapshot: { provider: "test", model: "m" } }], orchestratorMemberId: "lead" };
    await write(f, packageFile, serializeTeamConfig(packageFile, invalid as never));
    let read = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(read.errors.some(error => error.includes(packageFile))).toBe(true);
    expect(namesDefinition(read.errors)).toBe(true);
    // Duplicate claim across a new and a legacy definition file.
    const f2 = await createServerFixture(); fixtures.push(f2);
    const team = teamFixture();
    for (const file of [".agents/swarms/a.yaml", ".agents/teams/old.yaml"]) await write(f2, file, serializeTeamConfig(file, team));
    read = await readResearch({ projectId: "prj_1" }, f2.ctx);
    expect(read.errors.some(error => error.includes(".agents/swarms/a.yaml"))).toBe(true);
    expect(read.errors.some(error => error.includes(".agents/teams/old.yaml"))).toBe(true);
    expect(namesDefinition(read.errors)).toBe(true);
    // Errors of another kind do not match.
    expect(namesDefinition(["Could not read Agent Profiles: Error: offline"])).toBe(false);
  });
});

describe("UI-F4 own broken file refuses Apply and Load and leaves bytes unchanged", () => {
  const FILE = ".agents/swarms/research.yaml";
  const bad: [string, string][] = [
    ["bad YAML", "id: [\n"],
    ["unknown role", "version: 2\nid: research\nworkspace: research\nroles:\n  - id: anchor\n    name: Anchor\nmembers:\n  - id: lead\n    roleId: missing-role\n    launchSnapshot:\n      provider: test\n      model: m\norchestratorMemberId: lead\n"],
  ];
  it.each(bad)("%s: Workspace and Project Apply and Workspace Load are refused with the file path", async (_, content) => {
    const f = await createServerFixture(); fixtures.push(f);
    await write(f, FILE, content);
    const team = { ...teamFixture(), workspace: "research" };
    const read = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(read.team).toBeNull();
    expect(read.errors.some(error => error.includes(FILE))).toBe(true);
    expect(namesDefinition(read.errors)).toBe(true);
    for (const target of [{ workspaceId: "wks" }, { projectId: "prj_1" }]) {
      const failure = await applyResearch({ ...target, team, bindings: {} }, f.ctx).then(() => null, (error: Error) => error);
      expect(failure, `${JSON.stringify(target)} Apply`).toBeInstanceOf(Error);
      expect(failure!.message).toContain(FILE);
    }
    const source = join(f.root, "template.yaml");
    await writeFile(source, serializeTeamConfig("template.yaml", team), "utf8");
    const loadError = await loadResearch({ workspaceId: "wks", path: source }, f.ctx).then(() => null, (error: Error) => error);
    expect(loadError).toBeInstanceOf(Error);
    expect(loadError!.message).toContain(FILE);
    expect(await readFile(join(f.root, FILE), "utf8")).toBe(content);
    expect(await readFile(source, "utf8")).toBe(serializeTeamConfig("template.yaml", team));
    expect(await readdir(join(f.root, ".agents/swarms"))).toEqual(["research.yaml"]);
    expect(f.creates).toEqual([]);
  });
});
