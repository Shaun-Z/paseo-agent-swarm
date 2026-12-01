import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, exportResearch } from "../server/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

async function applied() {
  const f = await createServerFixture();
  fixtures.push(f);
  await applyResearch({ workspaceId: "wks", team: teamFixture(), bindings: {} }, f.ctx);
  return f;
}

describe("#6 exporting without overwrite reports a clear English error", () => {
  it("names the destination and mentions overwrite instead of the raw filesystem error", async () => {
    const f = await applied();
    await mkdir(join(f.root, "exports"), { recursive: true });
    const destination = join(f.root, "exports/team.yaml");
    await writeFile(destination, "existing export\n", "utf8");

    const failure = await exportResearch({ workspaceId: "wks", path: "exports/team.yaml", overwrite: false }, f.ctx)
      .then(value => ({ value, error: null }), (error: Error) => ({ value: null, error }));

    expect(failure.error).toBeInstanceOf(Error);
    const message = failure.error?.message ?? "";
    expect(message).toContain("team.yaml");
    expect(message).toMatch(/overwrite/i);
    expect(message).not.toMatch(/EEXIST|link/i);
    expect(await readFile(destination, "utf8")).toBe("existing export\n");
    expect((await readdir(join(f.root, "exports"))).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  it("still replaces an existing file when overwrite is enabled", async () => {
    const f = await applied();
    const destination = join(f.root, "export.json");
    await writeFile(destination, "old bytes", "utf8");

    const result = await exportResearch({ workspaceId: "wks", path: "export.json", overwrite: true }, f.ctx);

    expect(result.file).toBe(destination);
    expect(JSON.parse(await readFile(destination, "utf8"))).toMatchObject({ id: "research" });
  });

  it("writes a new destination when overwrite is disabled", async () => {
    const f = await applied();
    const result = await exportResearch({ workspaceId: "wks", path: "exports/new.yaml", overwrite: false }, f.ctx);

    expect(existsSync(result.file)).toBe(true);
    expect(await readFile(result.file, "utf8")).toContain("version: 2");
  });
});
