import { createHash } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { CreateDraftRecordSchema, type CreateTarget } from "../shared/create-draft";
import { SWARM_RUNTIME_ROOT } from "../shared/swarm-paths";
import { projectFileInfo, writeProjectFile } from "./project-files";

export const CREATE_DRAFT_DIRECTORY = `${SWARM_RUNTIME_ROOT}/create-drafts`;
export const createTargetKey = (target: CreateTarget) => "workspaceId" in target ? `workspace:${target.workspaceId}` : `project:${target.projectId}`;
export const createDraftFile = (target: CreateTarget) => `${CREATE_DRAFT_DIRECTORY}/${createHash("sha256").update(createTargetKey(target)).digest("hex")}.json`;
export const MAX_CREATE_DRAFT_BYTES = 2 * 1024 * 1024;

export async function readStoredCreateDraft(root: string, target: CreateTarget) {
  const file = createDraftFile(target);
  const record = await readCreateDraftFile(root, file);
  if (record && createTargetKey(record.target) !== createTargetKey(target)) throw new Error(`The saved create draft belongs to a different target: ${file}`);
  return record;
}
export async function readCreateDraftFile(root: string, file: string) {
  try {
    const info = await projectFileInfo(root, file);
    if (!info) return null;
    if (info.size > MAX_CREATE_DRAFT_BYTES) throw new Error("oversized draft");
    // A concurrent clear can remove the record between stat and read.
    const source = await readFile(join(root, file), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    return source === null ? null : CreateDraftRecordSchema.parse(JSON.parse(source));
  } catch {
    throw new Error(`Cannot read saved create draft: ${file}. It is unreadable, invalid, or exceeds 2 MiB. Cancel the saved creation or repair this file before starting again.`);
  }
}
export async function clearStoredCreateDraft(root: string, target: CreateTarget) {
  const file = createDraftFile(target);
  if (await projectFileInfo(root, file)) await unlink(join(root, file));
}
export async function writeStoredCreateDraft(root: string, record: ReturnType<typeof CreateDraftRecordSchema.parse>) {
  const text = JSON.stringify(record) + "\n";
  if (Buffer.byteLength(text, "utf8") > MAX_CREATE_DRAFT_BYTES) throw new Error("The create draft exceeds 2 MiB. Reduce its prompt text before saving.");
  // Keep drafts host-local even before the first Apply, without changing the root ignore rules.
  await writeProjectFile(root, `${CREATE_DRAFT_DIRECTORY}/.gitignore`, "*\n", false);
  await writeProjectFile(root, createDraftFile(record.target), text);
}
