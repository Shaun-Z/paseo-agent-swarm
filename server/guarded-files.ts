import { constants, existsSync, lstatSync, type MakeDirectoryOptions, type RmOptions } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { containsPath, prospectivePath, type ShadowPaths } from "./shadow/paths";
import { missing } from "./shadow/private-files";

let policy: { roots: string[]; adapter: DescriptorPaths } | undefined;

export type DescriptorPaths = { platform: NodeJS.Platform; root: string; available(): boolean };
const linuxPaths: DescriptorPaths = { platform: process.platform, root: "/proc/self/fd", available: () => existsSync("/proc/self/fd") };
export class UnsupportedShadowPlatform extends Error {
  readonly code = "shadow_unsupported_platform";
  constructor() { super("Shadow mode is unavailable on this host platform."); }
}

export function createProtectedPaths(paths: ShadowPaths, adapter = linuxPaths) {
  const supported = adapter.platform === "linux" && adapter.available();
  const own = { roots: [paths.control, paths.kernel, paths.marker], adapter };
  let closed = false;
  if (supported) {
    // Protect an already provisioned host before the first RPC, even if its index is unavailable.
    try { lstatSync(paths.marker); policy = own; }
    catch (error) { if (!missing(error)) policy = own; }
  }
  return {
    supported,
    async activate() {
      if (!supported || closed) throw new UnsupportedShadowPlatform();
      policy = own;
      await fs.access(adapter.root);
      own.roots = [...new Set([...own.roots, ...await Promise.all(own.roots.map(prospectivePath))])];
    },
    close() {
      closed = true;
      if (policy === own) policy = undefined;
    },
  };
}

function reject(path: string, roots: readonly string[], tree = false) {
  if (roots.some(root => containsPath(root, path) || (tree && containsPath(path, root)))) {
    throw new Error("This path is reserved for kernel control.");
  }
}

export async function assertPublicPath(path: string) {
  if (!policy) return;
  const absolute = resolve(path);
  reject(absolute, policy.roots);
  reject(await prospectivePath(absolute), policy.roots);
}

// Verify the directory opened, then perform operations relative to the held descriptor.
// A later swap of the caller's parent path cannot redirect the syscall.
async function inDirectory<T>(directory: string, current: NonNullable<typeof policy>, work: (fd: string) => Promise<T>) {
  const { roots, adapter } = current;
  reject(directory, roots);
  const handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const fd = join(adapter.root, String(handle.fd));
    const actual = await fs.realpath(fd);
    reject(actual, roots);
    if (actual !== directory) throw new Error("The file's parent changed during access.");
    return await work(fd);
  } finally { await handle.close(); }
}

async function atPath<T>(path: string, native: () => Promise<T>, work: (path: string) => Promise<T>,
  options: { follow?: boolean; tree?: boolean } = {}): Promise<T> {
  const current = policy;
  if (!current) return native();
  const absolute = resolve(path);
  reject(absolute, current.roots, options.tree);
  const canonical = options.follow ? await prospectivePath(absolute) :
    join(await prospectivePath(dirname(absolute)), basename(absolute));
  reject(canonical, current.roots, options.tree);
  if (canonical === sep) return work(canonical);
  return inDirectory(dirname(canonical), current, parent => work(join(parent, basename(canonical))));
}

export const realpath: typeof fs.realpath = (async (path: string, options?: never) => {
  if (!policy) return fs.realpath(path, options);
  reject(resolve(path), policy.roots);
  const result = await fs.realpath(path, options);
  reject(result.toString(), policy.roots);
  return result;
}) as typeof fs.realpath;

export const lstat: typeof fs.lstat = ((path: string, options?: never) =>
  atPath(path, () => fs.lstat(path, options), pinned => fs.lstat(pinned, options))) as typeof fs.lstat;

export const stat: typeof fs.stat = ((path: string, options?: never) =>
  atPath(path, () => fs.stat(path, options), async pinned => {
    const handle = await fs.open(pinned, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { return await handle.stat(options); } finally { await handle.close(); }
  }, { follow: true })) as typeof fs.stat;

export const access: typeof fs.access = (path, mode) =>
  atPath(String(path), () => fs.access(path, mode), pinned => fs.access(pinned, mode));

export const readdir: typeof fs.readdir = ((path: string, options?: never) => {
  const current = policy;
  if (!current) return fs.readdir(path, options);
  return realpath(path).then(canonical => inDirectory(canonical, current, fd => fs.readdir(fd, options)));
}) as typeof fs.readdir;

export const readFile: typeof fs.readFile = ((path: string, options?: never) =>
  atPath(path, () => fs.readFile(path, options), async pinned => {
    const handle = await fs.open(pinned, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { return await handle.readFile(options); } finally { await handle.close(); }
  }, { follow: true })) as typeof fs.readFile;

type WriteOptions = { encoding?: BufferEncoding; flag?: string; mode?: number };
async function write(path: string, data: string | Uint8Array, options: WriteOptions | BufferEncoding | undefined, append: boolean) {
  const native = append ? fs.appendFile : fs.writeFile;
  const opts = typeof options === "string" ? { encoding: options } : options;
  return atPath(path, () => native(path, data, options), async pinned => {
    const exclusive = opts?.flag === "wx" || opts?.flag === "ax";
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK |
      (append ? constants.O_APPEND : constants.O_TRUNC) | (exclusive ? constants.O_EXCL : 0);
    const handle = await fs.open(pinned, flags, opts?.mode);
    try { await handle.writeFile(data, opts?.encoding); } finally { await handle.close(); }
  }, { follow: opts?.flag !== "wx" && opts?.flag !== "ax" });
}

export const writeFile = (path: string, data: string | Uint8Array, options?: WriteOptions | BufferEncoding) => write(path, data, options, false);
export const appendFile = (path: string, data: string | Uint8Array, options?: WriteOptions | BufferEncoding) => write(path, data, options, true);

export const mkdir: typeof fs.mkdir = ((path: string, options?: MakeDirectoryOptions) => {
  const current = policy;
  if (!current || !options?.recursive) return atPath(path, () => fs.mkdir(path, options), pinned => fs.mkdir(pinned, options));
  return (async () => {
    reject(resolve(path), current.roots);
    const target = await prospectivePath(resolve(path));
    reject(target, current.roots);
    let existing = target;
    while (!(await fs.lstat(existing).then(() => true, error => { if (missing(error)) return false; throw error; }))) existing = dirname(existing);
    if (existing === target) return inDirectory(target, current, async () => undefined);
    let parent = existing;
    let first: string | undefined;
    for (const name of relative(existing, target).split(sep)) {
      await inDirectory(parent, current, fd => fs.mkdir(join(fd, name), { mode: options.mode }).catch(error => {
        if (error.code !== "EEXIST") throw error;
      }));
      parent = join(parent, name);
      first ??= parent;
    }
    await inDirectory(target, current, async () => {});
    return first;
  })();
}) as typeof fs.mkdir;

async function move(source: string, dest: string, op: typeof fs.link | typeof fs.rename, tree: boolean) {
  return atPath(source, () => atPath(dest, () => op(source, dest), target => op(source, target), { tree }),
    origin => atPath(dest, () => op(origin, dest), target => op(origin, target), { tree }), { tree });
}
export const link = (source: string, dest: string) => move(source, dest, fs.link, false);
export const rename = (source: string, dest: string) => move(source, dest, fs.rename, true);
export const unlink = (path: string) => atPath(path, () => fs.unlink(path), pinned => fs.unlink(pinned), { tree: true });

export async function rm(path: string, options?: RmOptions): Promise<void> {
  const current = policy;
  if (!current || !options?.recursive) {
    return atPath(path, () => fs.rm(path, options), pinned => fs.rm(pinned, options), { tree: true });
  }
  try {
    const absolute = resolve(path);
    reject(absolute, current.roots, true);
    if (!(await lstat(path)).isDirectory()) return await unlink(path);
    reject(await realpath(path), current.roots, true);
    for (const child of await readdir(path)) await rm(join(path, child), options);
    await atPath(path, () => fs.rmdir(path), pinned => fs.rmdir(pinned), { tree: true });
  } catch (error) { if (!options.force || !missing(error)) throw error; }
}
