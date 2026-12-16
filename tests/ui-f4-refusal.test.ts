import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, loadResearch, readResearch } from "../server/research-team";
import { serializeTeamConfig } from "../server/team-config";
import { namesDefinition } from "../shared/swarm-paths";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const DIRECTORY = ".agents/swarms", FILE = `${DIRECTORY}/research.yaml`;
let f: ServerFixture;
afterEach(() => f.cleanup());

/** The settings page turns its actions off because of these refusals. */
describe("a swarm file that cannot be used", () => {
  it.each([["bad YAML", "id: [\n"], ["unknown role", serializeTeamConfig(FILE, teamFixture()).replace(/roleId: .*/, "roleId: nobody")]])("is never replaced, and no new swarm starts in its Project: %s", async (_, text) => {
    f = await createServerFixture();
    await mkdir(join(f.root, DIRECTORY), { recursive: true });
    await writeFile(join(f.root, FILE), text);
    await writeFile(join(f.root, "good.yaml"), serializeTeamConfig(FILE, teamFixture()));
    const projectId = (await readResearch({ workspaceId: "wks" }, f.ctx)).project.id;
    for (const target of [{ workspaceId: "wks" }, { projectId }]) {
      const read = await readResearch(target, f.ctx);
      expect(read.team).toBeNull();
      expect(namesDefinition(read.errors)).toBe(true);
      await expect(applyResearch({ ...target, team: { ...teamFixture(), id: "fresh" }, bindings: {} }, f.ctx)).rejects.toThrow(FILE);
      await expect(applyResearch({ ...target, team: { ...teamFixture(), id: "fresh", workspace: "Another" }, bindings: {} }, f.ctx)).rejects.toThrow();
    }
    await expect(loadResearch({ workspaceId: "wks", path: "good.yaml" }, f.ctx)).rejects.toThrow(FILE);
    expect(await readdir(join(f.root, DIRECTORY))).toEqual(["research.yaml"]);
    expect(await readFile(join(f.root, FILE), "utf8")).toBe(text);
    expect(f.creates).toEqual([]);
  });
});
