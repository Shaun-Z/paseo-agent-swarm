import { chmod, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ledgerSize } from "../../server/primary/ledger-size";

const held = vi.hoisted(() => ({ forever: false }));
vi.mock("node:fs/promises", async original => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, lstat: (...args: Parameters<typeof real.lstat>) => held.forever ? new Promise(() => {}) : real.lstat(...args) };
});

async function home() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ledger-size-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "kernel");
  await mkdir(directory, { mode: 0o700 });
  return { root, directory, ledger: join(directory, "ledger.sqlite3"), log: join(directory, "ledger.sqlite3-wal") };
}

it("counts the ledger and its write-ahead file, and nothing else", async () => {
  const { directory, ledger, log } = await home();
  await writeFile(ledger, Buffer.alloc(8_192));
  await writeFile(`${ledger}-shm`, Buffer.alloc(32_768));
  expect(await ledgerSize(directory)).toBe(8_192);
  await writeFile(log, Buffer.alloc(4_120));
  expect(await ledgerSize(directory)).toBe(12_312);
  // Never an old value.
  await truncate(log, 0);
  expect(await ledgerSize(directory)).toBe(8_192);
});

it("says nothing without a ledger, and never 0", async () => {
  const { root, directory, ledger, log } = await home();
  expect(await ledgerSize(join(root, "missing"))).toBeUndefined();
  expect(await ledgerSize(directory)).toBeUndefined();
  await writeFile(log, "x");
  expect(await ledgerSize(directory)).toBeUndefined();
  await writeFile(ledger, "");
  expect(await ledgerSize(directory)).toBeUndefined();
});

it.each(["ledger", "log"] as const)("follows no link (%s)", async name => {
  const x = await home(), outside = join(x.root, "outside");
  await writeFile(outside, Buffer.alloc(9_999));
  if (name === "log") await writeFile(x.ledger, Buffer.alloc(8_192));
  await symlink(outside, x[name]);
  expect(await ledgerSize(x.directory)).toBeUndefined();
});

it.skipIf(process.getuid?.() === 0)("says nothing if the folder cannot be read", async () => {
  const { directory, ledger } = await home();
  await writeFile(ledger, Buffer.alloc(8_192));
  await chmod(directory, 0);
  onTestFinished(() => chmod(directory, 0o700));
  expect(await ledgerSize(directory)).toBeUndefined();
});

it("gives up on a disk that does not answer", async () => {
  const { directory, ledger } = await home();
  await writeFile(ledger, Buffer.alloc(8_192));
  held.forever = true;
  onTestFinished(() => { held.forever = false; });
  expect(await ledgerSize(directory)).toBeUndefined();
});
