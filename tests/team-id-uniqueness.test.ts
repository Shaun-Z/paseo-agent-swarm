import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, loadResearch } from "../server/research-team";
import { serializeTeamConfig } from "../server/team-config";
import { projectTeams } from "../server/team-directory";
import { type ResearchTeam } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

const TEAMS_DIR = ".agents/teams";

/** One saved team called "Research" in Workspace "one"; Workspace "two" is free. */
async function setup() {
  const f = await createServerFixture();
  fixtures.push(f);
  const existing = { ...teamFixture(), id: "Research", workspace: "one" };
  await mkdir(join(f.root, TEAMS_DIR), { recursive: true });
  await writeFile(join(f.root, `${TEAMS_DIR}/one.yaml`), serializeTeamConfig("one.yaml", existing), "utf8");
  f.addWorkspace({ id: "wks_one", projectId: "prj_1", title: "one" });
  f.addWorkspace({ id: "wks_two", projectId: "prj_1", title: "two" });
  return { f };
}
const listingOf = (f: ServerFixture) => projectTeams({ id: "prj_1", name: "Demo", root: f.root });
const teamIn = (id: string): ResearchTeam => ({ ...teamFixture(), id, workspace: "two" });

describe("#6 Team ID uniqueness is case-insensitive", () => {
  it.each(["research", "RESEARCH", "reSearch"])("rejects Apply of Team ID %s before writing a file or session", async id => {
    const { f } = await setup();
    const before = await readFile(join(f.root, `${TEAMS_DIR}/one.yaml`), "utf8");

    await expect(applyResearch({ workspaceId: "wks_two", team: teamIn(id), bindings: {} }, f.ctx)).rejects.toThrow(/already belongs/i);

    expect(f.creates).toEqual([]);
    expect(await readdir(join(f.root, TEAMS_DIR))).toEqual(["one.yaml"]);
    expect(existsSync(join(f.root, ".agents/.runtime/paseo-agent-team"))).toBe(false);
    expect(await readFile(join(f.root, `${TEAMS_DIR}/one.yaml`), "utf8")).toBe(before);
  });

  it("does not leave a duplicate-Team-ID state in the project listing after the rejected Apply", async () => {
    const { f } = await setup();

    await expect(applyResearch({ workspaceId: "wks_two", team: teamIn("research"), bindings: {} }, f.ctx)).rejects.toThrow(/already belongs/i);

    const listing = await listingOf(f);
    expect(listing.errors).toEqual([]);
    expect(listing.teams.map(entry => entry.team.id)).toEqual(["Research"]);
  });

  it("rejects a Team ID that differs only by case from the same Workspace's saved ID, without writing", async () => {
    const { f } = await setup();
    const before = await readFile(join(f.root, `${TEAMS_DIR}/one.yaml`), "utf8");

    // Anchor: this batch has no Team-ID-rename semantics, so a case change is a rejection, not an update.
    await expect(applyResearch({ workspaceId: "wks_one", team: teamIn("research"), bindings: {} }, f.ctx)).rejects.toThrow();

    expect(f.creates).toEqual([]);
    expect(await readdir(join(f.root, TEAMS_DIR))).toEqual(["one.yaml"]);
    expect(existsSync(join(f.root, ".agents/.runtime/paseo-agent-team"))).toBe(false);
    expect(await readFile(join(f.root, `${TEAMS_DIR}/one.yaml`), "utf8")).toBe(before);
    expect((await listingOf(f)).errors).toEqual([]);
  });

  it("rejects loading a definition whose Team ID only differs in case", async () => {    const { f } = await setup();
    await writeFile(join(f.root, "portable.yaml"), serializeTeamConfig("portable.yaml", { ...teamFixture(), id: "rEsEaRcH", workspace: "two" }), "utf8");

    await expect(loadResearch({ workspaceId: "wks_two", path: "portable.yaml" }, f.ctx)).rejects.toThrow(/already belongs/i);

    const listing = await listingOf(f);
    expect(listing.errors).toEqual([]);
    expect(listing.teams.map(entry => entry.team.id)).toEqual(["Research"]);
  });
});
