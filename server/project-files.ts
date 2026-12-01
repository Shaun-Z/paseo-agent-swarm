import { link, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

/** Refuse symlink destinations, including ancestor directories. Missing paths are valid new files. */
export async function projectFileInfo(root: string, file: string) {
  if (!file || file.includes("\\") || file.startsWith("/") || /^[a-z]:/i.test(file) || file.split("/").some(part => !part || part === "." || part === "..") || /[\x00-\x1f]/.test(file)) throw new Error(`Invalid import destination: ${file}`);
  const parts = file.split("/");
  for (let i = 1; i <= parts.length; i++) {
    let info;
    try { info = await lstat(join(root, ...parts.slice(0, i))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    if (info.isSymbolicLink() || (i < parts.length ? !info.isDirectory() : !info.isFile())) throw new Error(`Import destination is not a regular Project path: ${file}`);
    if (i === parts.length) return info;
  }
  return null;
}
export async function projectImportText(root: string, file: string): Promise<string | null> {
  const info = await projectFileInfo(root, file);
  if (!info) return null;
  if (info.size > 512 * 1024) throw new Error(`Local file exceeds 512 KiB: ${file}`);
  return readFile(join(root, file), "utf8");
}

export async function writeProjectFile(root: string, file: string, contents: string | Uint8Array, overwrite = true) {
  if (await projectFileInfo(root, file) && !overwrite) return false;
  const target = join(root, file), temp = `${target}.${randomUUID()}.tmp`;
  await mkdir(dirname(target), { recursive: true });
  try {
    await writeFile(temp, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (overwrite) await rename(temp, target); else await link(temp, target);
    return true;
  } catch (error) { if (!overwrite && (error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
  finally { await unlink(temp).catch(() => {}); }
}
