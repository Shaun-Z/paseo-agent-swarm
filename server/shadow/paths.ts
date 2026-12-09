import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { allPages } from "../pagination";
import { missing, privateDirectory } from "./private-files";

type Api = PluginHandlerContext["paseo"];

export function containsPath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

/** Canonicalize an existing prefix without silently accepting a broken symlink. */
export async function prospectivePath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if (!missing(error)) throw error;
    const parent = dirname(path);
    if (parent === path || await lstat(path).then(() => true, error => { if (missing(error)) return false; throw error; })) throw error;
    return join(await prospectivePath(parent), relative(parent, path));
  }
}

export function shadowPaths(daemonHome?: string) {
  if (!daemonHome || !isAbsolute(daemonHome)) return undefined;
  const home = resolve(daemonHome);
  const plugin = join(home, "plugin-data", "paseo-agent-swarm");
  const control = join(plugin, "kernel-control");
  return {
    home, control, plugin, kernel: join(home, "swarm-kernel"), marker: join(plugin, "kernel-control.initialized"),
    index: join(control, "index.json"), highWater: join(control, "high-water.json"), credentials: join(control, "credentials"), approvals: join(control, "approvals"),
    spent: join(control, "spent"),
  };
}
export type ShadowPaths = NonNullable<ReturnType<typeof shadowPaths>>;

export async function checkoutInventory(paseo: Api): Promise<string[]> {
  try {
    const [projects, workspaces] = await Promise.all([
      paseo.projects.list(),
      allPages(cursor => paseo.workspaces.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } })),
    ]);
    const paths = [...new Set([
      ...projects.projects.map(p => p.projectRootPath),
      ...workspaces.flatMap(w => [w.projectRootPath, w.workspaceDirectory]),
    ])];
    if (paths.some(path => !path || !isAbsolute(path))) throw new Error();
    return [...new Set([...paths.map(path => resolve(path)), ...await Promise.all(paths.map(path => prospectivePath(resolve(path))))])];
  } catch { throw new Error("The Project and Workspace inventory is unavailable."); }
}

export function rejectCheckoutOverlap(paths: readonly string[], checkouts: readonly string[]) {
  if (paths.some(path => checkouts.some(root => containsPath(root, path) || containsPath(path, root)))) {
    throw new Error("Kernel control paths must be outside Project and Workspace checkouts.");
  }
}

export async function validateHomes(paths: ShadowPaths, paseo: Api) {
  const checkouts = await checkoutInventory(paseo);
  const home = await lstat(paths.home);
  if (!home.isDirectory() || await realpath(paths.home) !== paths.home || home.uid !== process.geteuid?.() || (home.mode & 0o077) !== 0) {
    throw new Error("The daemon home must be a real owner-only directory.");
  }
  const reserved = [paths.control, paths.kernel, paths.marker];
  rejectCheckoutOverlap([...reserved, ...await Promise.all(reserved.map(prospectivePath))], checkouts);
  return checkouts;
}

export async function createControlDirectories(paths: ShadowPaths, protect?: () => Promise<void>) {
  for (const path of [paths.control, paths.kernel, paths.marker]) {
    if (await lstat(path).then(() => true, error => { if (missing(error)) return false; throw error; })) {
      throw new Error(`Kernel provisioning refuses an existing path: ${path}`);
    }
  }
  // Coexist with the existing generated-member store. That store owns the modes of these parents.
  for (const parent of [dirname(paths.plugin), paths.plugin]) {
    await mkdir(parent, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    const info = await lstat(parent);
    if (!info.isDirectory() || info.uid !== process.geteuid?.() || (info.mode & 0o022) !== 0) {
      throw new Error("The daemon plugin-data directory is unsafe.");
    }
  }
  await protect?.();
  for (const path of [paths.kernel, paths.control, paths.credentials, paths.approvals, paths.spent]) {
    await mkdir(path, { mode: 0o700 }).catch(error => {
      if (error.code === "EEXIST") throw new Error(`Kernel provisioning refuses an existing path: ${path}`);
      throw error;
    });
    await privateDirectory(path);
  }
}
