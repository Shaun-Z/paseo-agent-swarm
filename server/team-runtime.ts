import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { existingRuntimeFile } from "./swarm-paths";

export const RuntimeSchema = z.object({
  workspaceId: z.string(), bindings: z.record(z.string(), z.string()).default({}),
  members: z.array(z.object({ id: z.string(), agentId: z.string(), fingerprint: z.string() })).default([]),
});
export async function readResearchRuntime(root: string, teamId: string) {
  const file = await existingRuntimeFile(root, teamId);
  return file ? readResearchRuntimeFile(root, file) : null;
}
export async function readResearchRuntimeFile(root: string, file: string) {
  try { return RuntimeSchema.parse(JSON.parse(await readFile(join(root, file), "utf8"))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
