import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ResearchIdSchema } from "../shared/research-team";
import { projectFileInfo, projectImportText, writeProjectFile } from "./project-files";

export const PromotionRecordSchema = z.strictObject({
  promotionId: z.uuid(), workspaceId: z.string(), teamId: ResearchIdSchema, projectId: z.string(),
  previewHash: z.hash("sha256"), requestHash: z.hash("sha256"), before: z.hash("sha256"), after: z.hash("sha256"),
  items: z.array(z.strictObject({
    key: z.string().regex(/^[0-9a-f-]{36}\.[1-9]\d*$/),
    agentId: z.string().min(1), memberId: ResearchIdSchema, specMemberId: ResearchIdSchema,
    oldFingerprint: z.string(), specConfigHash: z.hash("sha256"), newFingerprint: z.hash("sha256").nullable(),
  })).min(1),
});
export type PromotionRecord = z.infer<typeof PromotionRecordSchema>;
type Store = { home: string; dir: string; teamId: string; projectId: string };

const path = (store: Store, id: string) => `${store.dir}/promotions/${z.uuid().parse(id)}.json`;
export async function readPromotion(store: Store, id: string) {
  const source = await projectImportText(store.home, path(store, id));
  if (source === null) return null;
  const record = PromotionRecordSchema.parse(JSON.parse(source));
  if (record.promotionId !== id || record.projectId !== store.projectId || record.teamId !== store.teamId) {
    throw new Error("The promotion does not match this Swarm.");
  }
  return record;
}

export const promotionCommitted = (store: Store, id: string) => projectFileInfo(store.home, path(store, id) + ".committed");

export async function preparedPromotions(store: Store, workspaceId: string, definitionHash: string) {
  const dir = `${store.dir}/promotions`;
  await projectFileInfo(store.home, `${dir}/.directory-check`);
  const files = await readdir(join(store.home, dir)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const records = [];
  for (const name of files) {
    if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue;
    const record = await readPromotion(store, name.slice(0, -5));
    if (record?.workspaceId === workspaceId && (record.after === definitionHash || await promotionCommitted(store, record.promotionId))) {
      records.push(record);
    }
  }
  return records;
}

export const writePromotion = (store: Store, record: PromotionRecord) =>
  writeProjectFile(store.home, path(store, record.promotionId), JSON.stringify(PromotionRecordSchema.parse(record)) + "\n", false);
export const commitPromotion = (store: Store, id: string) =>
  writeProjectFile(store.home, path(store, id) + ".committed", "{}\n", false);
