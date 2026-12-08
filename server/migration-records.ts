import { createHash } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { MigrationConfirmSchema, MigrationPreviewSchema } from "../shared/member-migration";
import { ResearchIdSchema } from "../shared/research-team";
import { projectFileInfo, projectImportText, writeProjectFile } from "./project-files";

type Store = { home: string; dir: string };
const definition = z.object({
  file: z.string(), before: z.hash("sha256").nullable(), after: z.hash("sha256"), text: z.string(),
});
const MigrationRecordSchema = z.object({
  projectId: z.string(), sourceTeamId: ResearchIdSchema, request: MigrationConfirmSchema, preview: MigrationPreviewSchema,
  source: definition, target: definition,
  prompts: z.array(z.object({ from: z.string(), to: z.string(), hash: z.hash("sha256") })),
  generatedExits: z.array(z.object({ key: z.string().regex(/^[\da-f-]{36}\.[1-9]\d*$/), memberId: ResearchIdSchema })),
});
export type MigrationRecord = z.infer<typeof MigrationRecordSchema>;
export const migrationHash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const recordFile = (store: Store, id: string) => `${store.dir}/${z.uuid().parse(id)}.json`;

export async function readMigration(store: Store, id: string) {
  const text = await projectImportText(store.home, recordFile(store, id));
  if (text === null) return null;
  const record = MigrationRecordSchema.parse(JSON.parse(text));
  if (record.request.migrationId !== id || record.preview.migrationId !== id ||
      migrationHash(record.source.text) !== record.source.after || migrationHash(record.target.text) !== record.target.after) {
    throw new Error("The saved migration record does not match its plan.");
  }
  return record;
}

export async function pendingMigrations(store: Store) {
  await projectFileInfo(store.home, `${store.dir}/.directory-check`);
  const files: string[] = await readdir(join(store.home, store.dir)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const pending = [];
  for (const name of files) {
    if (!/^[\da-f-]{36}\.json$/.test(name)) continue;
    const id = name.slice(0, -5);
    if (files.includes(name + ".complete") || files.includes(name + ".cancelled")) continue;
    const record = await readMigration(store, id);
    if (record) pending.push(record);
  }
  return pending;
}

export async function writeMigration(store: Store, record: MigrationRecord) {
  const data = JSON.stringify(MigrationRecordSchema.parse(record)) + "\n";
  if (Buffer.byteLength(data) > 512 * 1024) throw new Error("The member move is too large. Select fewer members.");
  const file = recordFile(store, record.request.migrationId);
  await projectFileInfo(store.home, file);
  await mkdir(join(store.home, store.dir), { recursive: true, mode: 0o700 });
  return writeProjectFile(store.home, file, data, false);
}
type Step = "prompts" | "target" | "source" | "archived" | "workspace" | "complete" | "cancelled";
export const migrationStep = (store: Store, id: string, step: Step) =>
  projectFileInfo(store.home, recordFile(store, id) + "." + step);
export const markMigration = (store: Store, id: string, step: Step, workspaceId?: string | null) =>
  writeProjectFile(store.home, recordFile(store, id) + "." + step,
    JSON.stringify({ at: new Date().toISOString(), workspaceId }) + "\n", false);
export async function migrationWorkspace(store: Store, id: string) {
  const source = await projectImportText(store.home, recordFile(store, id) + ".workspace");
  if (!source) return null;
  return z.object({ workspaceId: z.string().nullable() }).parse(JSON.parse(source)).workspaceId;
}
