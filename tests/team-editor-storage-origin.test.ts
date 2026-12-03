import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createTeamEditorDraft, renameEditorTeam, serializeTeamEditorDraft, type TeamEditorDraft } from "../client/team-editor-draft";
import { ResearchTeamSchema, type ResearchTeam } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";

const STORAGE = ".agents/paseo-agent-team";
const SWARM_STORAGE = ".agents/paseo-agent-swarm";
const ORIGIN = "sde-team";
const own = (id: string, rest: string) => `${STORAGE}/${id}/${rest}`;
const swarmOwn = (id: string, rest: string) => `${SWARM_STORAGE}/${id}/${rest}`;

/** A Git-imported template: every storage path lives under the origin namespace. */
function templateTeam(): ResearchTeam {
  const team = teamFixture();
  team.id = ORIGIN;
  team.commonPromptFiles = [own(ORIGIN, "prompts/common.md"), ".agents/prompts/extra.md", "docs/notes.md"];
  team.roles = team.roles.map(role => ({ ...role, promptFiles: role.promptFiles.map(path => own(ORIGIN, path)) }));
  team.recordFiles = [own(ORIGIN, "PROJECT_STATE.md"), own(ORIGIN, `prompts/${ORIGIN}-log.md`)];
  return team;
}
const allPaths = (draft: TeamEditorDraft) => [
  ...draft.commonPromptFiles,
  ...draft.roles.flatMap(role => role.promptFiles),
  ...(draft.recordFiles ?? []),
];
const rename = (draft: TeamEditorDraft, ...ids: string[]) => ids.reduce((next, id) => renameEditorTeam(next, id), draft);
/** A saved definition that was never applied: the server read hint keeps the Team ID editable. */
const draftOf = (team: ResearchTeam, bindings: Record<string, string> = {}) => createTeamEditorDraft(team, bindings, true, true);

describe("#1 the draft remembers its storage origin", () => {
  it("records the id it was created with and never serialises it into the definition", () => {
    const draft = createTeamEditorDraft(templateTeam(), { lead: "profile-a" });
    expect(draft.storageOriginId).toBe(ORIGIN);

    const result = serializeTeamEditorDraft(draft);
    // The origin and the editability hint are client state, never part of the serialized definition.
    expect(draft.storageOriginId).toBe(ORIGIN);
    expect(JSON.stringify(result)).not.toContain("storageOriginId");
    expect(JSON.stringify(result)).not.toContain("teamIdEditable");
    expect(result.team).not.toHaveProperty("storageOriginId");
    expect(result.team.id).toBe(ORIGIN);
  });
});

describe("#1 editing the Team ID rewrites only the origin namespace", () => {
  it("rewrites common, Role and record paths under the origin into swarm storage and leaves every other location alone", () => {
    const renamed = rename(draftOf(templateTeam()), "raspi-team");

    expect(renamed.commonPromptFiles).toEqual([swarmOwn("raspi-team", "prompts/common.md"), ".agents/prompts/extra.md", "docs/notes.md"]);
    expect(renamed.roles.map(role => role.promptFiles)).toEqual([
      [swarmOwn("raspi-team", "prompts/anchor.md")],
      [swarmOwn("raspi-team", "prompts/programmer.md")],
    ]);
    expect(renamed.recordFiles).toEqual([swarmOwn("raspi-team", "PROJECT_STATE.md"), swarmOwn("raspi-team", "prompts/sde-team-log.md")]);
    expect(renamed.id).toBe("raspi-team");
    expect(serializeTeamEditorDraft(renamed).bindings).toEqual({});
    expect(ResearchTeamSchema.safeParse(serializeTeamEditorDraft(renamed).team).success).toBe(true);
  });

  it("matches the origin id case-insensitively and keeps the remainder byte-identical", () => {
    const team = templateTeam();
    team.commonPromptFiles = [`.agents/paseo-agent-team/SDE-Team/prompts/common.md`];
    team.recordFiles = [own(ORIGIN, "prompts/sde-team-notes.md")];

    const renamed = rename(draftOf(team), "Raspi-Team");

    expect(renamed.commonPromptFiles).toEqual([`.agents/paseo-agent-swarm/Raspi-Team/prompts/common.md`]);
    expect(renamed.recordFiles).toEqual([swarmOwn("Raspi-Team", "prompts/sde-team-notes.md")]);
  });

  it("does not touch paths under another team's namespace", () => {
    const team = templateTeam();
    team.commonPromptFiles = [own("other-team", "prompts/common.md"), own(ORIGIN, "prompts/common.md")];

    expect(rename(draftOf(team), "raspi-team").commonPromptFiles).toEqual([own("other-team", "prompts/common.md"), swarmOwn("raspi-team", "prompts/common.md")]);
  });

  it("restores the original legacy paths when the ID is changed back", () => {
    const original = templateTeam();
    const back = rename(draftOf(original), "raspi-team", ORIGIN);

    expect(back.commonPromptFiles).toEqual(original.commonPromptFiles);
    expect(back.roles.map(role => role.promptFiles)).toEqual(original.roles.map(role => role.promptFiles));
    expect(back.recordFiles).toEqual(original.recordFiles);
  });

  it("yields origin to current for per-keystroke typing, never a chained rewrite", () => {
    const draft = rename(draftOf(templateTeam()), "s", "sd", "sde-team-2", "raspi-team");

    expect(draft.commonPromptFiles[0]).toBe(swarmOwn("raspi-team", "prompts/common.md"));
    expect(draft.roles[0]?.promptFiles[0]).toBe(swarmOwn("raspi-team", "prompts/anchor.md"));
    expect(draft.recordFiles?.[0]).toBe(swarmOwn("raspi-team", "PROJECT_STATE.md"));
  });

  it("yields origin to current when typing through another team's ID", () => {
    const draft = rename(draftOf(templateTeam()), "other-team", "raspi-team");

    expect(draft.commonPromptFiles[0]).toBe(swarmOwn("raspi-team", "prompts/common.md"));
    expect(draft.roles[0]?.promptFiles[0]).toBe(swarmOwn("raspi-team", "prompts/anchor.md"));
    expect(draft.recordFiles?.[0]).toBe(swarmOwn("raspi-team", "PROJECT_STATE.md"));
    expect(allPaths(draft).some(path => path.startsWith(own("other-team", "")) || path.startsWith(swarmOwn("other-team", "")))).toBe(false);
  });

  it("keeps a namespace whose id extends the origin from being rewritten as a prefix", () => {
    // "sde-team" is a prefix of "sde-team-2": a naïve prefix rewrite would corrupt the second id.
    const draft = rename(draftOf(templateTeam()), "sde-team-2", "raspi-team");

    expect(draft.commonPromptFiles[0]).toBe(swarmOwn("raspi-team", "prompts/common.md"));
    expect(draft.recordFiles?.[0]).toBe(swarmOwn("raspi-team", "PROJECT_STATE.md"));
  });

  it("rewrites the same way for a new (unsaved) draft", () => {
    const draft = renameEditorTeam(createTeamEditorDraft(templateTeam(), {}, false), "raspi-team");

    expect(draft.id).toBe("raspi-team");
    expect(draft.commonPromptFiles[0]).toBe(swarmOwn("raspi-team", "prompts/common.md"));
    expect(draft.roles[0]?.promptFiles[0]).toBe(swarmOwn("raspi-team", "prompts/anchor.md"));
    expect(draft.storageOriginId).toBe(ORIGIN);
  });

  it("leaves an unchanged Team ID as a no-op", () => {
    const draft = draftOf(templateTeam());
    const same = renameEditorTeam(draft, ORIGIN);
    expect(same.commonPromptFiles).toEqual(draft.commonPromptFiles);
    expect(same.roles.map(role => role.promptFiles)).toEqual(draft.roles.map(role => role.promptFiles));
    expect(same.storageOriginId).toBe(ORIGIN);
  });

  it("keeps member bindings and Role links across the rename", () => {
    const draft = draftOf(templateTeam(), { lead: "profile-a", "coder-a": "profile-b" });
    const renamed = rename(draft, "raspi-team");

    expect(renamed.members.map(member => member.id)).toEqual(draft.members.map(member => member.id));
    expect(serializeTeamEditorDraft(renamed).bindings).toEqual({ lead: "profile-a", "coder-a": "profile-b" });
    expect(renamed.storageOriginId).toBe(ORIGIN);
  });
});

describe("#1 an applied team keeps its ID and paths", () => {
  it("is a no-op by default for a saved definition without an editable hint", () => {
    const original = templateTeam();
    const applied = createTeamEditorDraft(original);
    expect(applied.teamIdEditable).toBe(false);

    const renamed = renameEditorTeam(applied, "raspi-team");

    expect(renamed.id).toBe(ORIGIN);
    expect(renamed.commonPromptFiles).toEqual(original.commonPromptFiles);
    expect(renamed.roles.map(role => role.promptFiles)).toEqual(original.roles.map(role => role.promptFiles));
    expect(renamed.recordFiles).toEqual(original.recordFiles);
  });

  it("is a no-op when an unsaved draft is explicitly marked applied", () => {
    const draft = createTeamEditorDraft(templateTeam(), {}, false, false);
    const renamed = renameEditorTeam(draft, "raspi-team");
    expect(renamed.id).toBe(ORIGIN);
    expect(renamed.commonPromptFiles).toEqual(draft.commonPromptFiles);
  });

  it("rewrites a saved definition only when the read hint says it is editable", () => {
    const editable = renameEditorTeam(createTeamEditorDraft(templateTeam(), {}, true, true), "raspi-team");
    expect(editable.id).toBe("raspi-team");
    expect(editable.commonPromptFiles[0]).toBe(swarmOwn("raspi-team", "prompts/common.md"));
  });
});

describe("#1 the editor gates renaming with the server hint", () => {
  const editor = () => readFileSync(resolve(__dirname, "../client/ResearchTeam.tsx"), "utf8");

  it("keeps the Team ID field editable only for a new draft or an unapplied saved definition", () => {
    const source = editor();
    // The component combines the server read hint with the live draft flag and disables on Apply.
    expect(source).toContain("renameEditorTeam({ ...current, teamIdEditable }, id)");
    expect(source).toContain("data.team ? data.teamIdEditable === true : draft.teamIdEditable");
    expect(source).toMatch(/createTeamEditorDraft\(data\.team, data\.bindings, true, data\.teamIdEditable === true\)/);
    expect(source).toMatch(/hasSavedDefinition: true, teamIdEditable: false/);
  });
});
