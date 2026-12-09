// DISPOSABLE P2-5 probe. All filesystem changes are inside one temporary directory.
import assert from "node:assert/strict";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const descriptorRoot = { linux: "/proc/self/fd", darwin: "/dev/fd" }[process.platform];
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const phases = ["before_swap", "after_swap"];
const sourceFiles = ["open", "stat", "rename-from", "link-from", "unlink"];
const identity = async path => {
  const { dev, ino } = await fs.lstat(path, { bigint: true });
  return [dev.toString(), ino.toString()];
};
const print = record => console.log(JSON.stringify(record));

async function seed(directory, payload) {
  await fs.mkdir(directory, { mode: 0o700 });
  for (const phase of phases) {
    for (const name of sourceFiles) {
      await fs.writeFile(join(directory, `${phase}-${name}`), payload, { flag: "wx", mode: 0o600 });
    }
  }
}

async function contents(directory) {
  return Promise.all((await fs.readdir(directory)).sort().map(async name => {
    const path = join(directory, name);
    const stat = await fs.lstat(path);
    return { name, identity: await identity(path), links: stat.nlink, data: stat.isFile() ? await fs.readFile(path, "utf8") : null };
  }));
}

async function checkOperations(phase, fd, physical, check) {
  const via = name => join(fd, `${phase}-${name}`);
  const held = name => join(physical, `${phase}-${name}`);
  const absent = path => assert.rejects(fs.lstat(path), { code: "ENOENT" });
  const operations = {
    async open() {
      const handle = await fs.open(via("open"), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat({ bigint: true });
        assert.deepEqual([stat.dev.toString(), stat.ino.toString()], await identity(held("open")));
        assert.equal(await handle.readFile("utf8"), "held");
      } finally { await handle.close(); }
    },
    async stat() {
      const stat = await fs.stat(via("stat"), { bigint: true });
      assert.deepEqual([stat.dev.toString(), stat.ino.toString()], await identity(held("stat")));
    },
    async exclusive_create() {
      await fs.writeFile(via("create"), "created", { flag: "wx", mode: 0o600 });
      await assert.rejects(fs.writeFile(via("create"), "replace", { flag: "wx" }), { code: "EEXIST" });
      assert.equal(await fs.readFile(held("create"), "utf8"), "created");
    },
    async rename() {
      const source = await identity(held("rename-from"));
      await fs.rename(via("rename-from"), via("rename-to"));
      await absent(held("rename-from"));
      assert.deepEqual(await identity(held("rename-to")), source);
    },
    async link() {
      await fs.link(via("link-from"), via("link-to"));
      assert.deepEqual(await identity(held("link-from")), await identity(held("link-to")));
      assert.equal((await fs.stat(held("link-from"))).nlink, 2);
    },
    async unlink() {
      await fs.unlink(via("unlink"));
      await absent(held("unlink"));
    },
    async mkdir() {
      await fs.mkdir(via("mkdir"), { mode: 0o700 });
      assert.equal((await fs.lstat(held("mkdir"))).isDirectory(), true);
    },
  };
  for (const [name, execute] of Object.entries(operations)) await check(phase, name, execute);
}

async function probe() {
  let passed = 0, failed = 0;
  const check = async (phase, operation, execute) => {
    try { await execute(); passed++; print({ phase, operation, status: "PASS" }); }
    catch (error) {
      failed++;
      print({ phase, operation, status: "FAIL", code: error.code ?? error.name, message: error.message });
    }
  };
  print({ platform: process.platform, arch: process.arch, node: process.version, descriptorRoot: descriptorRoot ?? null });
  try {
    if (!descriptorRoot) throw new Error("No descriptor path configured for this platform.");
    const root = await fs.mkdtemp(join(tmpdir(), "paseo-held-dir-"));
    try {
      const original = join(root, "original"), moved = join(root, "moved"), decoy = join(root, "decoy");
      await seed(original, "held");
      await seed(decoy, "decoy");
      const originalIdentity = await identity(original);
      const before = await contents(decoy);
      const directory = await fs.open(original, directoryFlags);
      try {
        const fd = join(descriptorRoot, String(directory.fd));
        await checkOperations("before_swap", fd, original, check);
        await fs.rename(original, moved);
        await fs.symlink(decoy, original, "dir");
        await check("after_swap", "fixture", async () => {
          const stat = await directory.stat({ bigint: true });
          assert.deepEqual([stat.dev.toString(), stat.ino.toString()], originalIdentity);
          assert.deepEqual(await identity(moved), originalIdentity);
          assert.equal(await fs.readlink(original), decoy);
        });
        await checkOperations("after_swap", fd, moved, check);
        await check("after_swap", "decoy_untouched", async () => assert.deepEqual(await contents(decoy), before));
      } finally { await directory.close(); }
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  } catch (error) {
    await check("probe", "setup_or_cleanup", () => { throw error; });
  }
  print({ status: failed === 0 ? "PASS" : "FAIL", passed, failed });
  if (failed > 0) process.exitCode = 1;
}

await probe();
