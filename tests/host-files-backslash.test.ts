import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { browseHost } from "../server/host-files";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "host-config-backslash-"))); roots.push(root);
  const ctx = { paseo: {
    projects: { list: async () => ({ projects: [{ projectId: "p", projectRootPath: root, projectDisplayName: "P" }] }) },
    workspaces: { ref: () => ({ refresh: async () => ({ projectId: "p", projectRootPath: root, projectDisplayName: "P" }) }) },
  } } as unknown as PluginHandlerContext;
  return { root, ctx };
}

describe.skipIf(process.platform === "win32")("#4 POSIX filenames are not rewritten", () => {
  it("preserves a backslash inside a configuration filename", async () => {
    const { root, ctx } = await fixture();
    const name = "team\\sheet.yaml";
    await writeFile(join(root, name), "");

    const result = await browseHost({ workspaceId: "w", directory: "" }, ctx);

    expect(result.entries.map(entry => entry.name)).toEqual([name]);
    expect(result.entries[0]?.path).toBe(join(root, name));
    expect(result.entries[0]?.path).toContain("\\");
    expect(result.entries[0]?.kind).toBe("file");
  });

  it("preserves a backslash inside a directory name", async () => {
    const { root, ctx } = await fixture();
    const name = "notes\\archive";
    await writeFile(join(root, "placeholder"), "");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(root, name));

    const result = await browseHost({ workspaceId: "w", directory: "" }, ctx);

    const directory = result.entries.find(entry => entry.name === name);
    expect(directory?.kind).toBe("directory");
    expect(directory?.path).toBe(join(root, name));
  });
});
