import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch } from "../server/research-team";
import { parseTeamConfig, serializeTeamConfig } from "../server/team-config";
import { researchApplyRpc } from "../shared/research-rpc";
import { runtimeFile, type ResearchTeam } from "../shared/research-team";
import { LEGACY_TEAM_STORAGE_ROOT, TEAM_STORAGE_ROOT, teamProjectState } from "../shared/team-storage";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

const ORIGIN = "sde-team", CURRENT = "raspi-team";
const STORAGE = ".agents/paseo-agent-team";
const originPath = (rest: string) => `${STORAGE}/${ORIGIN}/${rest}`;
const currentPath = (rest: string) => `${STORAGE}/${CURRENT}/${rest}`;
const PROMPTS = ["common", "anchor", "programmer"] as const;

/** A template team renamed before its first Apply: the editor already rewrote the definition to the new ID. */
function migratedTeam(): ResearchTeam {
  const team = teamFixture();
  team.id = CURRENT;
  team.commonPromptFiles = [currentPath("prompts/common.md")];
  team.roles = team.roles.map(role => ({ ...role, promptFiles: role.promptFiles.map(path => currentPath(path)) }));
  return team;
}
async function put(f: ServerFixture, path: string, text: string) {
  await mkdir(join(f.root, dirname(path)), { recursive: true });
  await writeFile(join(f.root, path), text, "utf8");
}
async function seedOrigin(f: ServerFixture, files: readonly string[] = PROMPTS) {
  for (const name of files) await put(f, originPath(`prompts/${name}.md`), `${ORIGIN} ${name} instructions`);
}
const apply = (f: ServerFixture, team: ResearchTeam, storageOriginId?: string) =>
  applyResearch({ workspaceId: "wks", team, bindings: {}, ...(storageOriginId === undefined ? {} : { storageOriginId }) }, f.ctx);
const written = async (f: ServerFixture, path: string) => existsSync(join(f.root, path));
/** Nothing may be written when Apply refuses: no definition, runtime directory, ignore or session. */
async function expectNothingWritten(f: ServerFixture) {
  expect(await readdir(join(f.root, ".agents/teams")).catch(() => [])).toEqual([]);
  expect(existsSync(join(f.root, runtimeFile(CURRENT)))).toBe(false);
  expect(existsSync(join(f.root, ".gitignore"))).toBe(false);
  expect(f.creates).toEqual([]);
}

describe("#2 Apply copies missing template files from the storage origin", () => {
  it("copies referenced files into the new namespace, keeps the originals and records the new paths", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedOrigin(f);

    const result = await apply(f, migratedTeam(), ORIGIN);

    for (const name of PROMPTS) {
      expect(await readFile(join(f.root, currentPath(`prompts/${name}.md`)), "utf8")).toBe(`${ORIGIN} ${name} instructions`);
      // The origin stays behind as the template it is.
      expect(await readFile(join(f.root, originPath(`prompts/${name}.md`)), "utf8")).toBe(`${ORIGIN} ${name} instructions`);
    }
    expect(f.creates).toHaveLength(3);
    expect(f.creates[0]?.config.systemPrompt).toContain(`${ORIGIN} common instructions`);
    const saved = parseTeamConfig("team.yaml", await readFile(result.file, "utf8")) as ResearchTeam;
    expect(saved.commonPromptFiles).toEqual([currentPath("prompts/common.md")]);
  });

  it("never overwrites a file that already exists in the new namespace", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedOrigin(f);
    await put(f, currentPath("prompts/common.md"), "local override");

    await apply(f, migratedTeam(), ORIGIN);

    expect(await readFile(join(f.root, currentPath("prompts/common.md")), "utf8")).toBe("local override");
    expect(await readFile(join(f.root, currentPath("prompts/anchor.md")), "utf8")).toBe(`${ORIGIN} anchor instructions`);
    expect(f.creates[0]?.config.systemPrompt).toContain("local override");
  });

  it("copies before state seeding so an imported PROJECT_STATE template wins", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedOrigin(f);
    await put(f, originPath("PROJECT_STATE.md"), "# Imported template\n");
    await put(f, "templates/PROJECT_STATE.md", "# Generic project template\n");
    const team = migratedTeam();
    team.recordFiles = [currentPath("PROJECT_STATE.md")];

    await apply(f, team, ORIGIN);

    expect(await readFile(join(f.root, teamProjectState(CURRENT, LEGACY_TEAM_STORAGE_ROOT)), "utf8")).toBe("# Imported template\n");
    expect(await readFile(join(f.root, originPath("PROJECT_STATE.md")), "utf8")).toBe("# Imported template\n");
  });

  it("skips a missing record and seeds PROJECT_STATE during a rename migration", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedOrigin(f);
    await put(f, "templates/PROJECT_STATE.md", "# Generic project template\n");
    const team = migratedTeam();
    // Apply never required record files to exist; a rename must not turn a missing record into a failure.
    team.recordFiles = [currentPath("PROJECT_STATE.md")];

    const result = await apply(f, team, ORIGIN);

    expect(result.workspaceId).toBe("wks");
    expect(await readFile(join(f.root, teamProjectState(CURRENT, LEGACY_TEAM_STORAGE_ROOT)), "utf8")).toBe("# Generic project template\n");
    expect(f.creates).toHaveLength(3);
  });

  it("migrates from a legacy origin into swarm storage and seeds PROJECT_STATE in swarm", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedOrigin(f);
    await put(f, "templates/PROJECT_STATE.md", "# Generic project template\n");
    const swarmCurrent = (rest: string) => `${TEAM_STORAGE_ROOT}/${CURRENT}/${rest}`;
    const team: ResearchTeam = {
      ...teamFixture(),
      id: CURRENT,
      commonPromptFiles: [swarmCurrent("prompts/common.md")],
      roles: teamFixture().roles.map(role => ({ ...role, promptFiles: role.promptFiles.map(path => swarmCurrent(path)) })),
      recordFiles: [swarmCurrent("PROJECT_STATE.md")],
    };

    const result = await apply(f, team, ORIGIN);

    expect(result.workspaceId).toBe("wks");
    expect(await readFile(join(f.root, teamProjectState(CURRENT)), "utf8")).toBe("# Generic project template\n");
    expect(await readFile(join(f.root, swarmCurrent("prompts/common.md")), "utf8")).toBe(`${ORIGIN} common instructions`);
    expect(f.creates).toHaveLength(3);
  });

  it("skips a missing record outside team storage during a rename migration", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedOrigin(f);
    const team = migratedTeam();
    team.recordFiles = ["notes/state.md"];

    const result = await apply(f, team, ORIGIN);

    expect(result.workspaceId).toBe("wks");
    expect(await written(f, "notes/state.md")).toBe(false);
    expect(f.creates).toHaveLength(3);
  });

  it("keeps prompt migration strict while records may be absent", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedOrigin(f);
    await rm(join(f.root, originPath("prompts/programmer.md")));
    const team = migratedTeam();
    team.recordFiles = [currentPath("PROJECT_STATE.md")];

    const error = await apply(f, team, ORIGIN).then(() => null, (reason: Error) => reason);

    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain("prompts/programmer.md");
    await expectNothingWritten(f);
  });

  it("fails naming the file when it is missing in both namespaces, writing nothing", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedOrigin(f);
    await rm(join(f.root, originPath("prompts/programmer.md")));

    const error = await apply(f, migratedTeam(), ORIGIN).then(() => null, (reason: Error) => reason);

    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain("prompts/programmer.md");
    await expectNothingWritten(f);
  });

  it("refuses a symlinked origin file and a symlinked origin directory", async () => {
    const outside = await createServerFixture();
    fixtures.push(outside);
    await put(outside, "common.md", "outside bytes");
    const fileCase = await createServerFixture();
    fixtures.push(fileCase);
    await seedOrigin(fileCase, ["anchor", "programmer"]);
    await mkdir(join(fileCase.root, originPath("prompts")), { recursive: true });
    await symlink(join(outside.root, "common.md"), join(fileCase.root, originPath("prompts/common.md")));

    await expect(apply(fileCase, migratedTeam(), ORIGIN)).rejects.toThrow();
    await expectNothingWritten(fileCase);
    expect(await readFile(join(outside.root, "common.md"), "utf8")).toBe("outside bytes");

    const directoryCase = await createServerFixture();
    fixtures.push(directoryCase);
    await put(outside, "external/common.md", `${ORIGIN} common instructions`);
    await mkdir(join(directoryCase.root, STORAGE, ORIGIN), { recursive: true });
    await symlink(join(outside.root, "external"), join(directoryCase.root, originPath("prompts")));

    await expect(apply(directoryCase, migratedTeam(), ORIGIN)).rejects.toThrow();
    await expectNothingWritten(directoryCase);
  });
});

describe("#2 no copying without a usable origin", () => {
  it.each([
    ["an absent storageOriginId", undefined],
    ["a storageOriginId equal to the Team ID", CURRENT],
  ])("does not copy with %s", async (_label, storageOriginId) => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedOrigin(f);

    const error = await apply(f, migratedTeam(), storageOriginId).then(() => null, (reason: Error) => reason);

    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain("prompts/common.md");
    expect(await written(f, currentPath("prompts/common.md"))).toBe(false);
    await expectNothingWritten(f);
  });

  it("does not copy for a team that already has a saved definition", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedOrigin(f);
    const team = migratedTeam();
    await mkdir(join(f.root, ".agents/teams"), { recursive: true });
    await writeFile(join(f.root, ".agents/teams/research.yaml"), serializeTeamConfig("research.yaml", team), "utf8");

    const error = await apply(f, team, ORIGIN).then(() => null, (reason: Error) => reason);

    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain("prompts/common.md");
    expect(await written(f, currentPath("prompts/common.md"))).toBe(false);
    expect(f.creates).toEqual([]);
  });
});

describe("#2 the Apply RPC carries the optional storage origin", () => {
  it("accepts storageOriginId and keeps it optional", () => {
    const base = { workspaceId: "wks", team: teamFixture(), bindings: {} };
    expect(researchApplyRpc.input.safeParse({ ...base, storageOriginId: ORIGIN }).success).toBe(true);
    expect(researchApplyRpc.input.safeParse(base).success).toBe(true);
    expect(researchApplyRpc.input.safeParse({ ...base, storageOriginId: 42 }).success).toBe(false);
  });
});
