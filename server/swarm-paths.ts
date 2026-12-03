import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { RUNTIME_ROOTS, runtimeFile } from "../shared/swarm-paths";
import { TEAM_STORAGE_ROOTS, teamStateDirectory, type TeamStorageRoot } from "../shared/team-storage";
import { projectFileInfo } from "./project-files";

export async function resolveTeamStorageRoot(root: string, id: string, plannedFiles: readonly string[] = []): Promise<TeamStorageRoot> {
  for (const store of TEAM_STORAGE_ROOTS) {
    const directory = teamStateDirectory(id, store);
    const entry = await lstat(join(root, directory)).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (entry) {
      await projectFileInfo(root, `${directory}/.directory-check`);
      return store;
    }
    if (plannedFiles.some(file => file.startsWith(`${directory}/`))) return store;
  }
  return TEAM_STORAGE_ROOTS[0];
}

export async function existingRuntimeFile(root: string, id: string) {
  for (const store of RUNTIME_ROOTS) {
    const file = runtimeFile(id, store);
    if (await projectFileInfo(root, file)) return file;
  }
  return null;
}
