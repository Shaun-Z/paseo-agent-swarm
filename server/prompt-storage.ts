import { projectImportText } from "./project-files";
import { TEAM_STORAGE_ROOT, type TeamStorageRoot } from "../shared/team-storage";

export const PROMPT_STORE = ".agents/prompts";
export const PROMPT_STORE_IGNORE = `${PROMPT_STORE}/.gitignore`;
export const RECORD_STORE = ".agents/records";
export const RECORD_STORE_IGNORE = `${RECORD_STORE}/.gitignore`;
export const TEAM_STORE_IGNORE = `${TEAM_STORAGE_ROOT}/.gitignore`;

/** A self-ignored rule inside the store avoids changing the Project's root .gitignore. */
export async function promptIgnoreWrite(root: string) {
  return storeIgnoreWrite(root, PROMPT_STORE_IGNORE, "Local Paseo swarm prompts");
}
export async function recordIgnoreWrite(root: string) {
  return storeIgnoreWrite(root, RECORD_STORE_IGNORE, "Local Paseo swarm records");
}
export async function teamIgnoreWrite(root: string, store: TeamStorageRoot = TEAM_STORAGE_ROOT) {
  return storeIgnoreWrite(root, `${store}/.gitignore`, "Local Paseo swarm state and prompts");
}
async function storeIgnoreWrite(root: string, file: string, description: string) {
  const existing = await projectImportText(root, file) ?? "";
  if (existing.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#")).at(-1) === "*") return null;
  return { file, text: `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}# ${description}\n*\n` };
}
