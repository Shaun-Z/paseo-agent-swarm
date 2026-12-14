import { constants } from "node:fs";
import { lstat, mkdir, open, link, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";

export const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

function privateOwner(info: { uid: number; mode: number }) {
  return typeof process.geteuid === "function" && info.uid === process.geteuid() && (info.mode & 0o077) === 0;
}

export async function privateDirectory(path: string, create = false) {
  if (create) await mkdir(path, { mode: 0o700 }).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(path);
  if (!info.isDirectory() || !privateOwner(info)) throw new Error("The kernel control directory is unsafe.");
}

export async function privateRead(path: string, limit: number): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || !privateOwner(info) || info.size > limit) throw new Error("A kernel control file is unsafe.");
    let buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length <= limit) {
      // The file grew since the check. Continue up to the limit.
      if (length === buffer.length) buffer = Buffer.concat([buffer], limit + 1);
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error("A kernel control file is too large.");
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
  } finally { await handle.close(); }
}

/** Remove files that may already be gone. False if one may still be there. */
export async function removed(...paths: string[]) {
  return (await Promise.all(paths.map(path => unlink(path).then(() => true, missing)))).every(Boolean);
}

export async function syncDirectory(path: string) {
  const handle = await open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Publish a complete owner-only record, optionally refusing an existing name. */
export async function privateWrite(path: string, data: string, overwrite: boolean) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    try { await handle.writeFile(data, "utf8"); await handle.sync(); }
    finally { await handle.close(); }
    if (overwrite) await rename(temp, path); else await link(temp, path);
    await syncDirectory(dirname(path));
  } finally { await unlink(temp).catch(() => {}); }
}
