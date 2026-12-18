/**
 * Development tool for the pinned copy of the swarm kernel's protocol in `kernel-protocol/`. Nothing here runs when the plugin is
 * installed, and the plugin's runtimes never import it. See kernel-protocol/README.md.
 *
 *   node scripts/kernel.ts check                          the copy matches kernel-protocol/lock.json
 *   node scripts/kernel.ts sync [--allow-dirty]           copy protocol/ from the kernel checkout and update the lock
 *   node scripts/kernel.ts push-both [--dry-run] [--remote <name>] [--kernel-remote <name>]
 *                                                         push the kernel, then the plugin
 *   node scripts/kernel.ts test [<vitest arguments>]      the plugin's tests against the kernel checkout and its binary
 *
 * The kernel checkout is $SWARM_KERNEL_SRC, or ../swarm-kernel beside this repository.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Where the copy and its lock live in a plugin checkout. */
export const copyOf = (plugin = pluginRoot) => join(plugin, "kernel-protocol", "protocol");
export const lockOf = (plugin = pluginRoot) => join(plugin, "kernel-protocol", "lock.json");
export const REPOSITORY = "https://github.com/Shaun-Z/swarm-kernel";

/**
 * `tree` is the Git tree ID of the copy, so `git rev-parse <commit>:protocol` in the kernel repository proves that both are the same
 * bytes. `sha256` covers the same files without Git. `dirty`: copied from uncommitted files, so `commit` does not describe it.
 */
export type Lock = { repository: string; commit: string; path: "protocol"; tree: string; sha256: string; files: number; dirty?: true };

/** The kernel checkout to work with. */
export const kernelSource = (env: NodeJS.ProcessEnv = process.env, plugin = pluginRoot) => resolve(env.SWARM_KERNEL_SRC || join(plugin, "..", "swarm-kernel"));

/** The protocol that the tests read: the kernel checkout's when SWARM_KERNEL_SRC is set, the pinned copy otherwise. */
export function protocolDir(env: NodeJS.ProcessEnv = process.env, plugin = pluginRoot) {
  return env.SWARM_KERNEL_SRC ? join(resolve(env.SWARM_KERNEL_SRC), "protocol") : copyOf(plugin);
}

type Entry = { name: string; mode: "100644" | "100755" | "40000"; hash: string };
const sha1 = (data: Buffer) => createHash("sha1").update(data).digest("hex");
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** Git's tree ID of a directory, computed as Git does, or undefined for a directory without files (Git keeps none). Links are refused. */
function gitTree(dir: string, files: { path: string; bytes: Buffer }[], prefix = ""): string | undefined {
  const entries: Entry[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name), stat = lstatSync(path);
    if (stat.isDirectory()) {
      const hash = gitTree(path, files, `${prefix}${name}/`);
      if (hash) entries.push({ name, mode: "40000", hash });
    } else if (stat.isFile()) {
      const bytes = readFileSync(path);
      files.push({ path: prefix + name, bytes });
      entries.push({ name, mode: stat.mode & 0o111 ? "100755" : "100644", hash: sha1(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])) });
    } else throw new Error(`${path} is neither a file nor a directory; the protocol copy holds only files.`);
  }
  if (!entries.length) return undefined;
  // Git sorts a directory as if its name ended in "/".
  const key = (entry: Entry) => Buffer.from(entry.mode === "40000" ? `${entry.name}/` : entry.name);
  entries.sort((a, b) => Buffer.compare(key(a), key(b)));
  const body = Buffer.concat(entries.map(({ name, mode, hash }) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(hash, "hex")])));
  return sha1(Buffer.concat([Buffer.from(`tree ${body.length}\0`), body]));
}

/** The hashes of a protocol directory, as the lock records them. */
export function digest(dir: string): Pick<Lock, "tree" | "sha256" | "files"> {
  const files: { path: string; bytes: Buffer }[] = [];
  const tree = gitTree(dir, files);
  if (!tree) throw new Error(`${dir} holds no files.`);
  files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return { tree, sha256: sha256(files.map(({ path, bytes }) => `${path}\0${sha256(bytes)}\n`).join("")), files: files.length };
}

export const readLock = (plugin = pluginRoot): Lock => JSON.parse(readFileSync(lockOf(plugin), "utf8"));

/** What differs between the copy and its lock. Empty: they match. */
export function check(plugin = pluginRoot): string[] {
  const lock = readLock(plugin), now = digest(copyOf(plugin));
  return (["tree", "sha256", "files"] as const).filter(key => now[key] !== lock[key]).map(key => `${key}: lock ${lock[key]}, copy ${now[key]}`);
}

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Copies protocol/ from the kernel checkout and writes the lock. Refuses uncommitted protocol files unless `allowDirty`. */
export function sync({ src = kernelSource(), plugin = pluginRoot, allowDirty = false }: { src?: string; plugin?: string; allowDirty?: boolean } = {}): Lock {
  if (!existsSync(join(src, "protocol"))) throw new Error(`${src} has no protocol/ folder. Set SWARM_KERNEL_SRC to a swarm-kernel checkout.`);
  if (resolve(git(src, "rev-parse", "--show-toplevel")) !== resolve(src)) throw new Error(`${src} is not the top of a Git checkout.`);
  const dirty = git(src, "status", "--porcelain", "--untracked-files=all", "--", "protocol");
  if (dirty && !allowDirty) throw new Error(`The kernel checkout has uncommitted protocol files; commit them, or pass --allow-dirty for a local try:\n${dirty}`);
  const commit = git(src, "rev-parse", "HEAD");
  // Exactly the files Git knows of, plus new ones that it does not ignore: nothing that happens to lie in the folder.
  const listed = git(src, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "protocol").split("\0").filter(path => path && existsSync(join(src, path)));
  const copy = copyOf(plugin);
  rmSync(copy, { recursive: true, force: true });
  for (const path of listed) {
    const target = join(copy, ...path.split("/").slice(1));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(src, path), target);
  }
  const now = digest(copy);
  if (!dirty) {
    const expected = git(src, "rev-parse", `${commit}:protocol`);
    if (now.tree !== expected) throw new Error(`The copy has tree ${now.tree}, but ${commit}:protocol is ${expected}.`);
  }
  const lock: Lock = { repository: REPOSITORY, commit, path: "protocol", ...now, ...(dirty ? { dirty: true as const } : {}) };
  writeFileSync(lockOf(plugin), `${JSON.stringify(lock, null, 2)}\n`);
  return lock;
}

/** Whether `commit` is on a branch or tag of the kernel's remote. Only refs whose commits the checkout has can be judged. */
function onRemote(src: string, remote: string, commit: string) {
  const heads = git(src, "ls-remote", "--heads", "--tags", remote).split("\n").filter(Boolean).map(line => line.split("\t")[0]!);
  return heads.some(head => spawnSync("git", ["-C", src, "merge-base", "--is-ancestor", commit, head], { stdio: "ignore" }).status === 0);
}

const branchOf = (dir: string) => {
  const branch = spawnSync("git", ["-C", dir, "symbolic-ref", "--quiet", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim();
  if (!branch) throw new Error(`${dir} is not on a branch.`);
  return branch;
};

/**
 * Pushes the kernel's current branch, then the plugin's current branch. The plugin is not pushed unless the locked kernel commit is on
 * the kernel's remote, so the plugin never points to a kernel commit that nobody can fetch. The two pushes are not atomic.
 * `dryRun`: both pushes with --dry-run; the locked commit then has to be on the remote or in the kernel branch that would be pushed.
 */
export function pushBoth({ src = kernelSource(), plugin = pluginRoot, remote = "origin", kernelRemote = "origin", dryRun = false,
  log = (line: string) => console.log(line) }: { src?: string; plugin?: string; remote?: string; kernelRemote?: string; dryRun?: boolean; log?: (line: string) => void } = {}) {
  const lock = readLock(plugin);
  if (lock.dirty) throw new Error("The lock was written from uncommitted kernel files (--allow-dirty). Commit them in the kernel and sync again.");
  const differences = check(plugin);
  if (differences.length) throw new Error(`The protocol copy does not match its lock:\n${differences.join("\n")}`);
  const changes = git(plugin, "status", "--porcelain", "--", "kernel-protocol");
  if (changes) throw new Error(`Commit the protocol copy and its lock first:\n${changes}`);
  if (spawnSync("git", ["-C", src, "cat-file", "-e", `${lock.commit}^{commit}`], { stdio: "ignore" }).status !== 0)
    throw new Error(`The kernel checkout ${src} does not have the locked commit ${lock.commit}. Fetch it or sync again.`);
  const resolved = spawnSync("git", ["-C", src, "rev-parse", "--verify", "--quiet", `${lock.commit}:${lock.path}`], { encoding: "utf8" });
  const locked = resolved.status === 0 ? resolved.stdout.trim() : "";
  if (locked !== lock.tree)
    throw new Error(`The locked kernel commit ${lock.commit} has ${lock.path}/ ${locked || "(missing)"}, but the lock records ${lock.tree}. Sync again.`);
  const kernelBranch = branchOf(src), pluginBranch = branchOf(plugin), flag = dryRun ? ["--dry-run"] : [];
  log(`kernel: git push ${[...flag, kernelRemote, kernelBranch].join(" ")}`);
  git(src, "push", ...flag, kernelRemote, kernelBranch);
  const reachable = onRemote(src, kernelRemote, lock.commit) ||
    (dryRun && spawnSync("git", ["-C", src, "merge-base", "--is-ancestor", lock.commit, kernelBranch], { stdio: "ignore" }).status === 0);
  if (!reachable) throw new Error(`The locked kernel commit ${lock.commit} is not on the kernel's remote ${kernelRemote}. The plugin was not pushed.`);
  log(`plugin: git push ${[...flag, remote, pluginBranch].join(" ")}`);
  git(plugin, "push", ...flag, remote, pluginBranch);
}

function main(args: string[]) {
  const [command, ...rest] = args, option = (name: string) => { const at = rest.indexOf(name); return at < 0 ? undefined : rest[at + 1]; };
  if (command === "check") {
    const differences = check();
    if (differences.length) { console.error(`The protocol copy does not match kernel-protocol/lock.json:\n${differences.join("\n")}`); return 1; }
    console.log(`The protocol copy matches its lock (kernel ${readLock().commit}).`);
  } else if (command === "sync") {
    const lock = sync({ allowDirty: rest.includes("--allow-dirty") });
    console.log(`Copied ${lock.files} files of kernel ${lock.commit}${lock.dirty ? " with uncommitted changes" : ""}; tree ${lock.tree}.`);
  } else if (command === "push-both") {
    pushBoth({ dryRun: rest.includes("--dry-run"), remote: option("--remote"), kernelRemote: option("--kernel-remote") });
  } else if (command === "test") {
    const src = kernelSource(), binary = process.env.SWARM_KERNEL_BIN || join(src, "target", "release", process.platform === "win32" ? "swarm-kernel.exe" : "swarm-kernel");
    if (!existsSync(binary)) { console.error(`No kernel binary at ${binary}. Build it with \`cargo build --release\` in ${src}, or set SWARM_KERNEL_BIN.`); return 1; }
    console.log(`Protocol from ${join(src, "protocol")}, binary ${binary}.`);
    return spawnSync("npx", ["vitest", "run", ...rest], { cwd: pluginRoot, stdio: "inherit", shell: process.platform === "win32",
      env: { ...process.env, SWARM_KERNEL_SRC: src, SWARM_KERNEL_BIN: binary } }).status ?? 1;
  } else {
    console.error("Usage: node scripts/kernel.ts check | sync [--allow-dirty] | push-both [--dry-run] [--remote <name>] [--kernel-remote <name>] | test [<vitest arguments>]");
    return 2;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }
}

