import { existsSync } from "node:fs";
import { link, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reconnectTeam } from "../server/team-directory";
import { parseTeamConfig, serializeTeamConfig } from "../server/team-config";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

vi.mock("node:fs/promises", { spy: true });

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

const FILE = ".agents/teams/research.yaml";

/** A reconnectable team whose Workspace was renamed after the definition was saved. */
async function setup() {
  const f = await createServerFixture();
  fixtures.push(f);
  const team = teamFixture();
  await mkdir(join(f.root, ".agents/teams"), { recursive: true });
  await writeFile(join(f.root, FILE), serializeTeamConfig(FILE, team), "utf8");
  f.workspaces.find(workspace => workspace.id === "wks")!.title = "Renamed";
  return { f, team };
}
const reconnect = (f: ServerFixture) => reconnectTeam({ projectId: "prj_1", file: FILE, workspaceId: "wks" }, f.ctx);

describe("#3 reconnectTeam writes the definition atomically", () => {
  it("leaves the original definition byte-identical when the write fails", async () => {
    const { f } = await setup();
    const target = join(f.root, FILE);
    const original = await readFile(target, "utf8");
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(writeFile).mockImplementation((async (file: unknown, data: unknown, options: unknown) => {
      const path = String(file);
      if (path === target || path.startsWith(`${target}.`)) {
        // A half-written file plus a hard failure: this is what a non-atomic writer exposes.
        await actual.writeFile(path, String(data).slice(0, 7), options as never);
        throw new Error("simulated write failure");
      }
      return actual.writeFile(path, data as never, options as never);
    }) as never);

    try {
      await expect(reconnect(f)).rejects.toThrow(/simulated write failure/);
      expect(await readFile(target, "utf8")).toBe(original);
      expect(parseTeamConfig(FILE, await readFile(target, "utf8"))).toMatchObject({ workspace: "research" });
      expect(await readdir(dirname(target))).toEqual(["research.yaml"]);
    } finally {
      vi.mocked(writeFile).mockRestore();
    }
  }, 15000);

  it("replaces the file through a new inode instead of truncating the original", async () => {
    const { f } = await setup();
    const original = await readFile(join(f.root, FILE), "utf8");
    await link(join(f.root, FILE), join(f.root, "definition-before.yaml"));

    await expect(reconnect(f)).resolves.toEqual({ ok: true, files: [FILE] });

    // A writer that truncated in place would change the already-open inode too.
    expect(await readFile(join(f.root, "definition-before.yaml"), "utf8")).toBe(original);
    expect(parseTeamConfig(FILE, await readFile(join(f.root, FILE), "utf8"))).toMatchObject({ workspace: "Renamed" });
    expect(existsSync(join(f.root, "definition-before.yaml"))).toBe(true);
  }, 15000);
});
