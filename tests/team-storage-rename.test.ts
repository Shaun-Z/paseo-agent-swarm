import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, readResearch } from "../server/research-team";
import { parseTeamConfig, serializeTeamConfig } from "../server/team-config";
import { MEMBER_LABEL, TEAM_LABEL, runtimeFile, type ResearchTeam } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

const SAVED = "sde-team", NEXT = "raspi-team", FILE = ".agents/teams/research.yaml";
const STORAGE = ".agents/paseo-agent-team";
const own = (id: string, rest: string) => `${STORAGE}/${id}/${rest}`;

/** The imported definition as saved on disk: old ID, old namespace paths. */
function savedTeam(): ResearchTeam {
  const team = teamFixture();
  team.id = SAVED;
  team.commonPromptFiles = [own(SAVED, "prompts/common.md")];
  team.roles = team.roles.map(role => ({ ...role, promptFiles: role.promptFiles.map(path => own(SAVED, path)) }));
  return team;
}
/** The same definition after the editor rewrote origin→current, i.e. plain fixture paths under the new ID. */
function renamedTeam(): ResearchTeam {
  const team = teamFixture();
  team.id = NEXT;
  team.commonPromptFiles = [own(NEXT, "prompts/common.md")];
  team.roles = team.roles.map(role => ({ ...role, promptFiles: role.promptFiles.map(path => own(NEXT, path)) }));
  return team;
}
async function put(f: ServerFixture, path: string, text: string) {
  await mkdir(join(f.root, dirname(path)), { recursive: true });
  await writeFile(join(f.root, path), text, "utf8");
}
async function seed(f: ServerFixture) {
  await put(f, FILE, `# Imported template definition\n${serializeTeamConfig("research.yaml", savedTeam())}`);
  for (const name of ["common", "anchor", "programmer"]) await put(f, own(SAVED, `prompts/${name}.md`), `${SAVED} ${name} instructions`);
}
const apply = (f: ServerFixture, team: ResearchTeam, storageOriginId?: string) =>
  applyResearch({ workspaceId: "wks", team, bindings: {}, ...(storageOriginId === undefined ? {} : { storageOriginId }) }, f.ctx);
const fileText = (f: ServerFixture) => readFile(join(f.root, FILE), "utf8");

describe("#1 the read state says whether the Team ID is editable", () => {
  const hint = async (f: ServerFixture) => (await readResearch({ workspaceId: "wks" }, f.ctx)).teamIdEditable;

  it("is true for a saved definition that was never applied", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);

    expect(await hint(f)).toBe(true);
  });

  it("is false once a runtime file exists", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);
    await put(f, runtimeFile(SAVED), JSON.stringify({ workspaceId: "wks", bindings: {}, members: [] }));

    expect(await hint(f)).toBe(false);
  });

  it("is false while a live agent carries the Team label, even without a runtime file", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);
    f.addAgent({ id: "agent-planner", workspaceId: "wks", labels: { [TEAM_LABEL]: SAVED } });

    expect(await hint(f)).toBe(false);
  });

  it("is true again when the only labelled agent is archived", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);
    f.addAgent({ id: "agent-planner", workspaceId: "wks", archivedAt: "earlier", labels: { [TEAM_LABEL]: SAVED } });

    expect(await hint(f)).toBe(true);
  });
});

describe("#2 renaming an imported definition that was never applied", () => {
  it("rewrites the same saved file, migrates the namespace and copies the missing files", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);
    expect(existsSync(join(f.root, runtimeFile(SAVED)))).toBe(false);

    const result = await apply(f, renamedTeam());

    // Same file and format, new ID, YAML comment preserved.
    expect(result.file).toBe(join(f.root, FILE));
    expect(await readdir(join(f.root, ".agents/teams"))).toEqual(["research.yaml"]);
    const text = await fileText(f);
    expect(text).toContain("# Imported template definition");
    const saved = parseTeamConfig(FILE, text) as ResearchTeam;
    expect(saved.id).toBe(NEXT);
    expect(saved.commonPromptFiles).toEqual([own(NEXT, "prompts/common.md")]);
    expect(saved.roles.map(role => role.promptFiles[0])).toEqual([own(NEXT, "prompts/anchor.md"), own(NEXT, "prompts/programmer.md")]);
    // Missing files were copied create-only and the origin remains.
    for (const name of ["common", "anchor", "programmer"]) {
      expect(await readFile(join(f.root, own(NEXT, `prompts/${name}.md`)), "utf8")).toBe(`${SAVED} ${name} instructions`);
      expect(await readFile(join(f.root, own(SAVED, `prompts/${name}.md`)), "utf8")).toBe(`${SAVED} ${name} instructions`);
    }
    expect(f.creates).toHaveLength(3);
    expect(JSON.parse(await readFile(join(f.root, runtimeFile(NEXT)), "utf8")).workspaceId).toBe("wks");
  });

  it("rejects the rename once a runtime file exists, writing nothing", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);
    await put(f, runtimeFile(SAVED), JSON.stringify({ workspaceId: "wks", bindings: {}, members: [] }));
    const before = await fileText(f);

    const rejection = await apply(f, renamedTeam()).then(() => null, (error: Error) => error);

    expect(rejection).toBeInstanceOf(Error);
    // Rejected as an applied team, not as an unrelated Workspace conflict.
    expect(rejection?.message).not.toMatch(/belongs to another swarm/i);
    expect(rejection?.message).toMatch(/applied|in use|active|runtime|session|rename/i);
    expect(await fileText(f)).toBe(before);
    expect(existsSync(join(f.root, own(NEXT, "prompts/common.md")))).toBe(false);
    expect(f.creates).toEqual([]);
  });

  it("rejects the rename while a labelled session exists even without a runtime file", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);
    f.addAgent({ id: "agent-lead", workspaceId: "wks", labels: { [TEAM_LABEL]: SAVED, [MEMBER_LABEL]: "lead" } });
    const before = await fileText(f);

    const rejection = await apply(f, renamedTeam()).then(() => null, (error: Error) => error);

    expect(rejection).toBeInstanceOf(Error);
    expect(rejection?.message).not.toMatch(/belongs to another swarm/i);
    expect(rejection?.message).toMatch(/applied|in use|active|runtime|session|rename/i);
    expect(await fileText(f)).toBe(before);
    expect(existsSync(join(f.root, own(NEXT, "prompts/common.md")))).toBe(false);
    expect(f.creates).toEqual([]);
  });

  it("rejects the rename for a live agent that only carries the Team label", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);
    // The member label is not required: the Team label alone marks the definition as applied.
    f.addAgent({ id: "agent-orphan", workspaceId: "wks", labels: { [TEAM_LABEL]: SAVED } });
    const before = await fileText(f);

    const rejection = await apply(f, renamedTeam()).then(() => null, (error: Error) => error);

    expect(rejection).toBeInstanceOf(Error);
    expect(rejection?.message).not.toMatch(/belongs to another swarm/i);
    expect(rejection?.message).toMatch(/rename|cannot|applied|session|runtime/i);
    expect(await fileText(f)).toBe(before);
    expect(existsSync(join(f.root, own(NEXT, "prompts/common.md")))).toBe(false);
  });

  it("derives the origin from the saved file and ignores a client storageOriginId override", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);

    // A bogus client override must not change where the missing files come from.
    await apply(f, renamedTeam(), "some-other-team");

    expect(await readFile(join(f.root, own(NEXT, "prompts/common.md")), "utf8")).toBe(`${SAVED} common instructions`);
    expect((parseTeamConfig(FILE, await fileText(f)) as ResearchTeam).id).toBe(NEXT);
  });

  it("keeps the case-only rename refusal for an applied team", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);
    await put(f, runtimeFile(SAVED), JSON.stringify({ workspaceId: "wks", bindings: {}, members: [] }));
    const before = await fileText(f);
    const caseOnly = { ...savedTeam(), id: SAVED.toUpperCase() };

    const rejection = await apply(f, caseOnly).then(() => null, (error: Error) => error);

    expect(rejection).toBeInstanceOf(Error);
    expect(rejection?.message).toMatch(/case/i);
    expect(await fileText(f)).toBe(before);
    expect(f.creates).toEqual([]);
  });

  it("ignores an archived labelled session when deciding whether the definition is applied", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);
    f.addAgent({ id: "agent-lead", workspaceId: "wks", archivedAt: "earlier", labels: { [TEAM_LABEL]: SAVED, [MEMBER_LABEL]: "lead" } });

    await expect(apply(f, renamedTeam())).resolves.toMatchObject({ file: join(f.root, FILE) });
    expect((parseTeamConfig(FILE, await fileText(f)) as ResearchTeam).id).toBe(NEXT);
  });

  it("rejects a new ID submitted without the rewritten paths and writes nothing", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);
    const before = await fileText(f);
    // The editor owns the rewrite: the same definition with only the ID changed is refused by the guard.
    const unrewritten = { ...savedTeam(), id: NEXT };

    const rejection = await apply(f, unrewritten).then(() => null, (error: Error) => error);

    expect(rejection).toBeInstanceOf(Error);
    expect(rejection?.message).toMatch(/another swarm's storage/i);
    expect(await fileText(f)).toBe(before);
    expect(existsSync(join(f.root, own(NEXT, "prompts/common.md")))).toBe(false);
    expect(f.creates).toEqual([]);
  });

  it("rejects the rename when the new ID collides case-insensitively with another team file", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seed(f);
    await put(f, ".agents/teams/other.yaml", serializeTeamConfig("other.yaml", { ...teamFixture(), id: "RASPI-TEAM", workspace: "other" }));
    const before = await fileText(f);

    await expect(apply(f, renamedTeam())).rejects.toThrow(/already belongs/i);

    expect(await fileText(f)).toBe(before);
    expect(existsSync(join(f.root, own(NEXT, "prompts/common.md")))).toBe(false);
    expect(f.creates).toEqual([]);
  });
});
