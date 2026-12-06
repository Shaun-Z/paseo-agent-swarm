import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dismissResearchHint, loadResearch, readResearch } from "../server/research-team";
import { hintPreferencesFile } from "../shared/swarm-paths";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

async function fixture() {
  const f = await createServerFixture();
  fixtures.push(f);
  const team = teamFixture();
  await writeFile(join(f.root, "swarm.json"), JSON.stringify(team));
  await loadResearch({ workspaceId: "wks", path: "swarm.json" }, f.ctx);
  return { f, team, path: join(f.root, hintPreferencesFile(team.id)) };
}

const read = (f: ServerFixture) => readResearch({ workspaceId: "wks" }, f.ctx);
const dismiss = (f: ServerFixture, hintId: string) =>
  dismissResearchHint({ workspaceId: "wks", teamId: teamFixture().id, hintId: hintId as never }, f.ctx);

describe("TASK-057 tolerant hint parsing", () => {
  it("keeps known IDs deduped, ignores unknown IDs, and does not delete them on read", async () => {
    const { f, path } = await fixture();
    const seeded = ["spawn-grant", "unknown-hint", "spawn-grant", "promote"];
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(seeded));

    const state = await read(f);
    expect(state.errors).toEqual([]);
    expect([...(state.dismissedHints ?? [])].sort()).toEqual(["promote", "spawn-grant"]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(seeded);
    expect(existsSync(path)).toBe(true);
  });

  it("normalizes the sidecar to recognized records when a later dismissal writes", async () => {
    const { f, path } = await fixture();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(["spawn-grant", "unknown-hint", "spawn-grant"]));

    await dismiss(f, "promote");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(["spawn-grant", "promote"]);
    expect([...(await read(f)).dismissedHints ?? []].sort()).toEqual(["promote", "spawn-grant"]);
  });

  it("still reads and extends a v0.5.7 plain-array sidecar", async () => {
    const { f, team, path } = await fixture();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(["spawn-grant", "proposals-empty"]));

    expect([...(await read(f)).dismissedHints ?? []].sort()).toEqual(["proposals-empty", "spawn-grant"]);
    await dismiss(f, "promote");
    expect([...(await read(f)).dismissedHints ?? []].sort()).toEqual(["promote", "proposals-empty", "spawn-grant"]);
    expect(team.id).toBe("research");
  });

  it.each([
    ["malformed JSON", "{not json"],
    ["an object", JSON.stringify({ dismissed: ["spawn-grant"] })],
    ["a string", JSON.stringify("spawn-grant")],
    ["null", "null"],
    ["a number", "42"],
  ])("treats %s as no dismissals without an error", async (_name, text) => {
    const { f, path } = await fixture();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
    const state = await read(f);
    expect(state.errors).toEqual([]);
    expect(state.dismissedHints).toBeUndefined();
  });

  it("still rejects an unknown hint through the dismiss RPC", async () => {
    const { f, path } = await fixture();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(["spawn-grant"]));
    await expect(dismiss(f, "unknown-hint")).rejects.toThrow();
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(["spawn-grant"]);
  });
});
