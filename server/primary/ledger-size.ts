import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { missing } from "../shadow/private-files";

/** A slow disk must not hold up the panel. */
const waitMs = 1_000;

/** The size of a regular file. A link is not followed. */
async function sizeOf(path: string) {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error("Not a regular file.");
  return info.size;
}

/**
 * How many bytes the kernel's records take: the ledger and its write-ahead file (SPEC §12.1). Undefined if that cannot be told now.
 * This reads file metadata on this host and no content. A kernel on another device would have to report the size itself.
 */
export async function ledgerSize(kernelHome: string): Promise<number | undefined> {
  const ledger = join(kernelHome, "ledger.sqlite3");
  const read = Promise.all([sizeOf(ledger), sizeOf(`${ledger}-wal`).catch(error => { if (missing(error)) return 0; throw error; })])
    // Not even a new ledger is empty.
    .then(([records, log]) => records ? records + log : undefined, () => undefined);
  return Promise.race([read, sleep(waitMs, undefined, { ref: false })]);
}
