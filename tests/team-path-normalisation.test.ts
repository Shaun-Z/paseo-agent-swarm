import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, readResearch } from "../server/research-team";
import { parseTeamConfig } from "../server/team-config";
import { ResearchTeamSchema, type ResearchTeam } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

/** Build a team whose chosen path field carries the given values. */
function teamWith(paths: { common?: string[]; records?: string[]; role?: string[] }): ResearchTeam {
  const team = teamFixture();
  if (paths.common) team.commonPromptFiles = paths.common;
  if (paths.records) team.recordFiles = paths.records;
  if (paths.role) team.roles = team.roles.map((role, index) => index === 0 ? { ...role, promptFiles: paths.role! } : role);
  return team;
}
const accepts = (team: ResearchTeam) => ResearchTeamSchema.safeParse(team).success;

describe("#7 record and prompt paths are normalised", () => {
  it("rewrites ./ prefixes, nested .. segments and Windows separators", () => {
    const parsed = ResearchTeamSchema.parse(teamWith({
      common: ["./prompts/common.md", "././prompts//common.md"],
      records: ["./notes/state.md", "notes/../notes/other.md"],
      role: ["prompts\\anchor.md", ".\\prompts\\anchor.md"],
    }));

    expect(parsed.commonPromptFiles).toEqual(["prompts/common.md", "prompts/common.md"]);
    expect(parsed.recordFiles).toEqual(["notes/state.md", "notes/other.md"]);
    expect(parsed.roles[0]!.promptFiles).toEqual(["prompts/anchor.md", "prompts/anchor.md"]);
    expect(ResearchTeamSchema.parse(parsed)).toEqual(parsed);
  });

  it.each([
    ["an absolute POSIX path", "/etc/passwd"],
    ["an absolute Windows drive path", "C:\\config\\prompt.md"],
    ["a UNC path", "\\\\server\\share\\prompt.md"],
    ["an escaping ..", "../outside.md"],
    ["a nested escaping ..", "prompts/../../outside.md"],
    ["a path ending in a slash", "prompts/"],
    ["a path ending in a backslash", "prompts\\"],
    ["an empty string", ""],
    ["a blank string", "   "],
    ["the current directory", "."],
    ["the parent directory", ".."],
  ])("rejects %s in every path field", (_label, path) => {
    for (const team of [teamWith({ common: [path] }), teamWith({ records: [path] }), teamWith({ role: [path] })]) {
      expect(accepts(team)).toBe(false);
    }
  });

  it("rejects a prompt path that equals a record file only after normalisation", () => {
    expect(accepts(teamWith({ records: ["notes/state.md"], common: ["./notes/state.md"] }))).toBe(false);
    expect(accepts(teamWith({ records: ["./notes/state.md"], role: ["notes/../notes/state.md"] }))).toBe(false);
    // Distinct files stay valid.
    expect(accepts(teamWith({ records: ["notes/state.md"], common: ["./notes/summary.md"] }))).toBe(true);
  });

  it("keeps the protected record and state locations unreachable through normalisation", () => {
    expect(accepts(teamWith({ common: ["./.agents/records/team.md"] }))).toBe(false);
    expect(accepts(teamWith({ role: ["templates/../PROJECT_STATE.md"] }))).toBe(false);
    expect(accepts(teamWith({ common: ["./.agents/records-v2/team.md"] }))).toBe(true);
  });

  it("persists normalised paths and still reads the prompts when applied", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamWith({ common: ["./prompts/common.md"], records: ["./notes/state.md"], role: ["prompts\\anchor.md"] });

    const { file } = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);

    const saved = parseTeamConfig("saved.yaml", await readFile(file, "utf8")) as ResearchTeam;
    expect(saved.commonPromptFiles).toEqual(["prompts/common.md"]);
    expect(saved.recordFiles).toEqual(["notes/state.md"]);
    expect(saved.roles[0]!.promptFiles).toEqual(["prompts/anchor.md"]);
    expect((await readResearch({ workspaceId: "wks" }, f.ctx)).team?.commonPromptFiles).toEqual(["prompts/common.md"]);
    expect(f.creates[0]?.config.systemPrompt).toContain("common standing instructions");
    expect(f.creates[0]?.config.systemPrompt).toContain("anchor standing instructions");
  });
});
