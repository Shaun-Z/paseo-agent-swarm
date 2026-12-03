import { describe, expect, it } from "vitest";
import { ResearchTeamSchema, type ResearchTeam } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";

const STORAGE = ".agents/paseo-agent-team";
const SWARM_STORAGE = ".agents/paseo-agent-swarm";

function teamWith(paths: { id?: string; common?: string[]; role?: string[]; records?: string[] }): ResearchTeam {
  const team = teamFixture();
  if (paths.id) team.id = paths.id;
  if (paths.common) team.commonPromptFiles = paths.common;
  if (paths.role) team.roles = team.roles.map((role, index) => index === 0 ? { ...role, promptFiles: paths.role! } : role);
  if (paths.records) team.recordFiles = paths.records;
  return team;
}
const issuesOf = (team: ResearchTeam) => {
  const result = ResearchTeamSchema.safeParse(team);
  return result.success ? [] : result.error.issues;
};

describe("#3 storage-namespace guard", () => {
  it("rejects a common prompt under another team's storage namespace", () => {
    const issues = issuesOf(teamWith({ id: "raspi-team", common: [`${STORAGE}/sde-team/prompts/common.md`] }));

    expect(issues.map(issue => issue.path)).toEqual([["commonPromptFiles", 0]]);
    expect(issues[0]?.message).toMatch(/\.agents\/paseo-agent-swarm/);
    expect(issues[0]?.message).toMatch(/[a-z]/i);
    expect(issues[0]?.message.split(/\s+/).length).toBeGreaterThan(2);
  });

  it("rejects a Role prompt under another team's storage namespace at its exact path", () => {
    const issues = issuesOf(teamWith({ id: "raspi-team", role: [`${STORAGE}/sde-team/prompts/anchor.md`] }));

    expect(issues.map(issue => issue.path)).toEqual([["roles", 0, "promptFiles", 0]]);
    expect(issues[0]?.message).toMatch(/\.agents\/paseo-agent-swarm/);
  });

  it("rejects a record file under another team's storage namespace", () => {
    const issues = issuesOf(teamWith({ id: "raspi-team", records: [`${STORAGE}/sde-team/PROJECT_STATE.md`] }));

    expect(issues.map(issue => issue.path)).toEqual([["recordFiles", 0]]);
    expect(issues[0]?.message).toMatch(/\.agents\/paseo-agent-swarm/);
  });

  it("rejects another team's swarm storage namespace and accepts own paths in both roots", () => {
    const bad = issuesOf(teamWith({ id: "raspi-team", common: [`${SWARM_STORAGE}/sde-team/prompts/common.md`] }));
    expect(bad.map(issue => issue.path)).toEqual([["commonPromptFiles", 0]]);
    expect(bad[0]?.message).toMatch(/\.agents\/paseo-agent-swarm/);

    expect(issuesOf(teamWith({
      id: "Raspi-Team",
      common: [`${STORAGE}/raspi-team/prompts/common.md`, `${SWARM_STORAGE}/raspi-team/prompts/extra.md`],
      records: [`${STORAGE}/RASPI-TEAM/PROJECT_STATE.md`, `${SWARM_STORAGE}/RASPI-TEAM/notes.md`],
    }))).toEqual([]);
  });

  it("rejects a namespace that only starts with the Team ID", () => {
    const issues = issuesOf(teamWith({ id: "raspi-team", common: [`${STORAGE}/raspi-team-extra/prompts/common.md`] }));
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toEqual(["commonPromptFiles", 0]);
  });

  it("accepts the Team's own namespace regardless of case", () => {
    expect(issuesOf(teamWith({ id: "Raspi-Team", common: [`${STORAGE}/raspi-team/prompts/common.md`], records: [`${STORAGE}/RASPI-TEAM/PROJECT_STATE.md`] }))).toEqual([]);
  });

  it("accepts paths outside the per-team storage root", () => {
    expect(issuesOf(teamWith({
      id: "raspi-team",
      common: [".agents/prompts/common.md", "docs/prompts/common.md"],
      role: ["prompts/anchor.md"],
      records: ["notes/state.md"],
    }))).toEqual([]);
  });

  it("checks the normalised path, not the raw string", () => {
    expect(issuesOf(teamWith({ id: "raspi-team", common: [`${STORAGE}/sde-team/../sde-team/prompts/common.md`] }))).toHaveLength(1);
    expect(issuesOf(teamWith({ id: "raspi-team", common: [`${STORAGE}/other/../raspi-team/prompts/common.md`] }))).toEqual([]);
  });
});
