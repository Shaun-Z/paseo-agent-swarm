import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { serializeTeamConfig } from "../../server/team-config";
import { runtimeFile, type ResearchTeam } from "../../shared/research-team";
import { TEAM_STORAGE_ROOT } from "../../shared/team-storage";
import { teamFixture } from "./research";
import { createServerFixture, teamLabels, type ServerFixture } from "./team-server";

export const TEAM_ID = "research";
export const TEAM_FILE = ".agents/teams/research.yaml";
export const STORE = join(TEAM_STORAGE_ROOT, TEAM_ID);
export const PROMPTS_DIR = `${STORE}/prompts`;
export const RUNTIME_FILE = runtimeFile(TEAM_ID);
export const EXTERNAL_PROMPT = ".agents/prompts/external.md";
export const EXTERNAL_RECORD = "docs/p.md";
export const KEPT_RECORDS = [`${STORE}/PROJECT_STATE.md`, `${STORE}/feed.jsonl`, `${STORE}/notes`];

async function put(f: ServerFixture, path: string, text: string) {
  await mkdir(join(f.root, dirname(path)), { recursive: true });
  await writeFile(join(f.root, path), text, "utf8");
}

/**
 * A fully applied team: definition, runtime, labelled sessions, a realistic storage
 * directory (prompts, records, member notes) and unrelated neighbours.
 */
export async function createDestroyFixture() {
  const f = await createServerFixture();
  const team: ResearchTeam = teamFixture();
  team.commonPromptFiles = [`${PROMPTS_DIR}/common.md`];
  team.roles = team.roles.map(role => ({ ...role, promptFiles: [`${PROMPTS_DIR}/${role.id}.md`] }));
  team.roles[0]!.promptFiles.push(EXTERNAL_PROMPT);
  team.recordFiles = [`${STORE}/PROJECT_STATE.md`, EXTERNAL_RECORD];
  await put(f, TEAM_FILE, serializeTeamConfig(TEAM_FILE, team));
  await put(f, RUNTIME_FILE, JSON.stringify({ workspaceId: "wks", bindings: {}, members: [] }));
  for (const name of ["common", "anchor", "programmer"]) await put(f, `${PROMPTS_DIR}/${name}.md`, `${name} prompt`);
  await put(f, `${STORE}/PROJECT_STATE.md`, "# Working record\n");
  await put(f, `${STORE}/feed.jsonl`, '{"seq":1}\n');
  await put(f, `${STORE}/notes/member-notes.md`, "member wrote this\n");
  await put(f, `${TEAM_STORAGE_ROOT}/.gitignore`, "# Store rule\n*\n");
  await put(f, ".gitignore", "# Root rule\nbuild/\n");
  await put(f, EXTERNAL_PROMPT, "external prompt\n");
  await put(f, EXTERNAL_RECORD, "external record\n");
  await put(f, `${TEAM_STORAGE_ROOT}/raspi-team-2/prompts/a.md`, "prefix neighbour\n");
  await put(f, `${TEAM_STORAGE_ROOT}/other/prompts/a.md`, "other team\n");
  await put(f, `${TEAM_STORAGE_ROOT}/RESEARCH/prompts/a.md`, "case neighbour\n");
  for (const memberId of ["lead", "coder-a", "coder-b"]) f.addAgent({ id: `agent-${memberId}`, workspaceId: "wks", labels: teamLabels(TEAM_ID, memberId) });
  // A live agent in the team's Workspace that belongs to no team: counted, never archived.
  f.addAgent({ id: "agent-outsider", workspaceId: "wks", labels: { role: "qa" } });
  return { f, team };
}
