import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as guarded from "../../server/guarded-files";
import { ControlStore } from "../../server/shadow/control-store";
import { shadowPaths } from "../../server/shadow/paths";
import { ShadowRuntime } from "../../server/shadow/runtime";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, access: vi.fn(fs.access), appendFile: vi.fn(fs.appendFile), link: vi.fn(fs.link), lstat: vi.fn(fs.lstat),
    mkdir: vi.fn(fs.mkdir), open: vi.fn(fs.open), readdir: vi.fn(fs.readdir), readFile: vi.fn(fs.readFile), realpath: vi.fn(fs.realpath),
    rename: vi.fn(fs.rename), rm: vi.fn(fs.rm), stat: vi.fn(fs.stat), unlink: vi.fn(fs.unlink), writeFile: vi.fn(fs.writeFile) };
});

describe.skipIf(process.platform !== "linux")("shadow control and host file boundary", () => {
  let directory: string;
  const api = (roots: string[] = []) => ({
    projects: { list: vi.fn(async () => ({ projects: roots.map(projectRootPath => ({ projectRootPath })) })) },
    workspaces: { list: vi.fn(async () => ({ entries: [], pageInfo: { hasMore: false } })) },
  });
  const typed = (raw: ReturnType<typeof api>) => raw as unknown as PluginHandlerContext["paseo"];

  beforeEach(async () => { directory = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "swarm-control-")); });
  afterEach(async () => { vi.restoreAllMocks(); await fs.rm(directory, { recursive: true, force: true }); });

  it("uses off for unprovisioned and unregistered Swarms without querying the daemon", async () => {
    const paseo = api();
    const store = new ControlStore(shadowPaths(directory)!);
    expect(await store.refresh(typed(paseo))).toEqual({ state: "off" });
    expect(paseo.projects.list).not.toHaveBeenCalled();
    await store.initialize(typed(paseo));
    expect(store.enrolled({ projectId: "project", workspaceId: "workspace" })).toBeUndefined();
    expect(await fs.readdir(store.paths.credentials)).toEqual([]);
    expect((await fs.lstat(store.paths.kernel)).mode & 0o777).toBe(0o700);
    expect(await fs.readdir(store.paths.kernel)).toEqual([]);
  });

  it("calls plain fs through every wrapper before any host provisioning", async () => {
    const runtime = new ShadowRuntime(shadowPaths(directory)!);
    try {
      expect(await runtime.control.refresh(typed(api()))).toEqual({ state: "off" });
      const file = join(directory, "legacy.txt"), alias = join(directory, "alias");
      const linked = join(directory, "linked"), moved = join(directory, "moved");
      const child = join(directory, "child");
      const options = { encoding: "utf8" as const };
      await fs.writeFile(file, "legacy");
      await fs.symlink(file, alias);
      vi.clearAllMocks();

      await guarded.assertPublicPath(alias);
      await guarded.access(alias, 4);
      await guarded.appendFile(alias, "+append", options);
      await guarded.link(file, linked);
      await guarded.lstat(alias);
      await guarded.mkdir(child, { recursive: true });
      await guarded.readdir(directory);
      expect(await guarded.readFile(alias, "utf8")).toBe("legacy+append");
      expect(await guarded.realpath(alias)).toBe(file);
      await guarded.rename(linked, moved);
      await guarded.rm(child, { recursive: true });
      await guarded.stat(alias);
      await guarded.unlink(moved);
      await guarded.writeFile(alias, "same write semantics", options);

      expect(fs.access).toHaveBeenCalledExactlyOnceWith(alias, 4);
      expect(fs.appendFile).toHaveBeenCalledExactlyOnceWith(alias, "+append", options);
      expect(fs.link).toHaveBeenCalledExactlyOnceWith(file, linked);
      expect(fs.lstat).toHaveBeenCalledExactlyOnceWith(alias, undefined);
      expect(fs.mkdir).toHaveBeenCalledExactlyOnceWith(child, { recursive: true });
      expect(fs.readdir).toHaveBeenCalledExactlyOnceWith(directory, undefined);
      expect(fs.readFile).toHaveBeenCalledExactlyOnceWith(alias, "utf8");
      expect(fs.realpath).toHaveBeenCalledExactlyOnceWith(alias, undefined);
      expect(fs.rename).toHaveBeenCalledExactlyOnceWith(linked, moved);
      expect(fs.rm).toHaveBeenCalledExactlyOnceWith(child, { recursive: true });
      expect(fs.stat).toHaveBeenCalledExactlyOnceWith(alias, undefined);
      expect(fs.unlink).toHaveBeenCalledExactlyOnceWith(moved);
      expect(fs.writeFile).toHaveBeenCalledExactlyOnceWith(alias, "same write semantics", options);
      expect(fs.open).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });

  it.each(["control", "kernel", "marker"] as const)("refuses and preserves a preexisting %s provisioning path", async target => {
    const paths = shadowPaths(directory)!;
    await fs.mkdir(paths.plugin, { recursive: true, mode: 0o700 });
    const existing = paths[target];
    const sentinel = target === "marker" ? existing : join(existing, "sentinel");
    if (target !== "marker") await fs.mkdir(existing, { mode: 0o700 });
    await fs.writeFile(sentinel, "preexisting", { mode: 0o600 });
    const runtime = new ShadowRuntime(paths);
    try {
      await expect(runtime.control.initialize(typed(api()))).rejects.toThrow(target === "marker" ? "existing kernel control" : "refuses an existing path");
      expect(await fs.readFile(sentinel, "utf8")).toBe("preexisting");
      await expect(fs.lstat(paths.index)).rejects.toMatchObject({ code: "ENOENT" });
      if (target !== "marker") await expect(fs.lstat(paths.marker)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await runtime.close(); }
  });

  it("arms the guard during new initialization, on marker refresh and on restart before a refresh", async () => {
    const paths = shadowPaths(directory)!;
    const paseo = typed(api());
    const started = new ShadowRuntime(paths);
    try {
      await started.control.initialize(paseo);
      await expect(guarded.readFile(paths.index)).rejects.toThrow("reserved");
    } finally { await started.close(); }

    const restarted = new ShadowRuntime(paths);
    try {
      await expect(guarded.readFile(paths.index)).rejects.toThrow("reserved");
      await fs.rename(paths.marker, join(paths.control, "marker"));
      await expect(guarded.readFile(paths.index)).rejects.toThrow("reserved");
    } finally { await restarted.close(); }

    const refreshed = new ShadowRuntime(paths);
    try {
      await fs.rename(join(paths.control, "marker"), paths.marker);
      await fs.unlink(paths.index);
      expect((await refreshed.control.refresh(paseo)).state).toBe("unavailable");
      await expect(guarded.readFile(paths.index)).rejects.toThrow("reserved");
    } finally { await refreshed.close(); }
  });

  it("refuses a daemon inside a checkout, an aliased checkout and incomplete pagination", async () => {
    const path = join(directory, "daemon");
    await fs.mkdir(path, { mode: 0o700 });
    const store = new ControlStore(shadowPaths(path)!);
    await expect(store.initialize(typed(api([directory])))).rejects.toThrow("outside Project");
    const alias = join(directory, "alias");
    await fs.symlink(path, alias);
    await expect(store.initialize(typed(api([alias])))).rejects.toThrow("outside Project");
    const incomplete = api();
    incomplete.workspaces.list.mockRejectedValue(new Error("Unavailable"));
    await expect(store.initialize(typed(incomplete))).rejects.toThrow("inventory is unavailable");
    expect(await fs.lstat(store.paths.marker).catch(error => error.code)).toEqual("ENOENT");
  });

  it("refuses group or other access on the daemon home before provisioning", async () => {
    const store = new ControlStore(shadowPaths(directory)!);
    await fs.chmod(directory, 0o750);
    await expect(store.initialize(typed(api()))).rejects.toThrow("owner-only");
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it("persists revisions and pauses attribution for stale, deleted and foreign control state", async () => {
    const paseo = typed(api());
    const store = new ControlStore(shadowPaths(directory)!);
    const base = await store.initialize(paseo);
    const revisions = join(store.paths.control, "revisions"), copy = join(directory, "copy");
    await fs.cp(revisions, join(copy, "original"), { recursive: true });
    const node = "0".repeat(26);
    const newMode = await store.update(paseo, base.revision, { id: randomUUID(), action: "enrol" }, index => {
      index.enrolments.push({ key: randomUUID(), projectId: "p", workspaceId: "w", teamId: "t", definition: "definition.yaml",
        placementRevision: 0, mode: "shadow", modeRevision: 1, nodeId: `node_${node}`, kernelProjectId: `proj_${node}`,
        swarmId: `swarm_${node}`, baselineRevision: 0, baselineTrusted: false });
    });
    await fs.cp(revisions, join(copy, "latest"), { recursive: true });
    const restore = async (name: string) => {
      await fs.rm(revisions, { recursive: true });
      await fs.cp(join(copy, name), revisions, { recursive: true });
    };
    expect(newMode.revision).toBe(1);
    expect(store.enrolled({ projectId: "p", workspaceId: "w", teamId: "t" })?.mode).toBe("shadow");
    expect(store.enrolled({ projectId: "foreign", workspaceId: "w" })).toBeUndefined();
    await expect(store.update(paseo, 0, { id: randomUUID(), action: "stale" }, () => {})).rejects.toThrow("changed");
    await restore("original");
    expect(await store.refresh(paseo)).toEqual({ state: "unavailable" });
    expect(store.enrolled({ projectId: "p", workspaceId: "w" })).toBeUndefined();
    await restore("latest");
    expect((await store.refresh(paseo)).state).toBe("ready");
    await fs.unlink(store.paths.index);
    expect(await new ControlStore(store.paths).refresh(paseo)).toEqual({ state: "unavailable" });
    await expect(new ControlStore(store.paths).initialize(paseo)).rejects.toThrow();
  });

  it("guards generic opens and both sides of writes, including a prospective Export through an alias", async () => {
    const store = new ControlStore(shadowPaths(directory)!);
    await store.initialize(typed(api()));
    const protection = guarded.createProtectedPaths(store.paths);
    try {
      await protection.activate();
      const alias = join(directory, "alias");
      await fs.symlink(store.paths.control, alias);
      const external = join(directory, "external");
      await fs.writeFile(external, "public");
      for (const path of [store.paths.index, join(alias, "index.json"), `${directory}/../${directory.split("/").at(-1)}/alias/index.json`]) {
        await expect(guarded.readFile(path, "utf8")).rejects.toThrow("reserved");
      }
      await expect(guarded.writeFile(join(alias, "missing.yaml"), "blocked")).rejects.toThrow("reserved");
      await expect(guarded.rename(external, join(alias, "future.yaml"))).rejects.toThrow("reserved");
      expect(await guarded.readFile(external, "utf8")).toEqual("public");
    } finally { protection.close(); }
  });

  it("refuses to unlink control files directly or through an alias while the guard is active", async () => {
    const store = new ControlStore(shadowPaths(directory)!);
    await store.initialize(typed(api()));
    const protection = guarded.createProtectedPaths(store.paths);
    try {
      await protection.activate();
      const alias = join(directory, "alias"), external = join(directory, "external");
      await fs.symlink(store.paths.control, alias);
      await fs.writeFile(external, "public");
      for (const path of [store.paths.index, join(alias, "index.json")]) await expect(guarded.unlink(path)).rejects.toThrow("reserved");
      expect((await fs.lstat(store.paths.index)).isFile()).toBe(true);
      await guarded.unlink(external);
      await expect(fs.lstat(external)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { protection.close(); }
  });

  it("keeps a write bound to its opened parent during a post-validation path swap", async () => {
    const paths = shadowPaths(directory)!;
    await new ControlStore(paths).initialize(typed(api()));
    const original = join(directory, "original"), moved = join(directory, "moved");
    await fs.mkdir(original);
    const protection = guarded.createProtectedPaths(paths);
    try {
      await protection.activate();
      const { realpath } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      let swapped = false;
      vi.mocked(fs.realpath).mockImplementation((async (path: string) => {
        const actual = await realpath(path);
        if (!swapped && path.startsWith("/proc/self/fd/") && actual === original) {
          swapped = true;
          await fs.rename(original, moved);
          await fs.symlink(paths.control, original);
        }
        return actual;
      }) as typeof fs.realpath);
      await guarded.writeFile(join(original, "export.yaml"), "export");
      expect(swapped).toBe(true);
      await expect(fs.readFile(join(moved, "export.yaml"), "utf8")).resolves.toEqual("export");
      await expect(fs.readFile(join(paths.control, "export.yaml"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { protection.close(); }
  });
});
