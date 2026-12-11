import { statfs } from "node:fs/promises";

// These Linux filesystems keep process and directory evidence on this host.
const localFilesystems = new Set([0xef53, 0x58465342, 0x9123683e, 0xf2f52010]);

export async function hostLocalStorage(paths: readonly string[]) {
  if (process.platform !== "linux") return false;
  for (const path of paths) {
    if (!localFilesystems.has((await statfs(path)).type >>> 0)) return false;
  }
  return true;
}
