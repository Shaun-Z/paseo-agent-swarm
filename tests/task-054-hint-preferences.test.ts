import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, dismissResearchHint, loadResearch, readResearch, resetResearchMember } from "../server/research-team";
import { deleteTeam, previewTeamDelete } from "../server/team-directory";
import { existingRuntimeFile } from "../server/swarm-paths";
import { DismissedHintsSchema, HINT_IDS, HintIdSchema } from "../shared/research-rpc";
import { hintPreferencesFile, runtimeFile } from "../shared/swarm-paths";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";
import { createDestroyFixture, TEAM_FILE, TEAM_ID } from "./fixtures/team-destroy";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

async function fixture() {
  const f = await createServerFixture();
  fixtures.push(f);
  return f;
}

/** Load a saved, unapplied team through the same RPC the editor uses. */
async function load(f: ServerFixture, team = teamFixture(), workspaceId = "wks", file = "swarm.json") {
  await writeFile(join(f.root, file), JSON.stringify(team));
  return loadResearch({ workspaceId, path: file }, f.ctx);
}

const read = (f: ServerFixture, workspaceId = "wks") => readResearch({ workspaceId }, f.ctx);
const dismiss = (f: ServerFixture, teamId: string, hintId: string, options: { workspaceId?: string; roleIds?: string[] } = {}) =>
  dismissResearchHint({ workspaceId: options.workspaceId ?? "wks", teamId, hintId: hintId as never, ...(options.roleIds ? { roleIds: options.roleIds } : {}) }, f.ctx);

describe("TASK-054 persistent hint preferences", () => {
  it("stores dismissals for an unapplied team without a runtime file or definition change", async () => {
    const f = await fixture();
    const team = teamFixture();
    const loaded = await load(f, team);
    const before = await readFile(loaded.file, "utf8");

    expect(await dismiss(f, team.id, "spawn-grant")).toEqual({ hintId: "spawn-grant" });
    expect(await existingRuntimeFile(f.root, team.id)).toBeNull();
    expect(await readFile(loaded.file, "utf8")).toBe(before);
    expect(existsSync(join(f.root, hintPreferencesFile(team.id)))).toBe(true);
    expect(JSON.parse(await readFile(join(f.root, hintPreferencesFile(team.id)), "utf8"))).toEqual(["spawn-grant"]);

    const state = await read(f);
    expect(state.errors).toEqual([]);
    expect(state.teamIdEditable).toBe(true);
    expect(state.file).toBe(relative(f.root, loaded.file));
    expect(state.dismissedHints).toEqual(["spawn-grant"]);

    // Reloading the definition from its source must not clear host-local preferences.
    await loadResearch({ workspaceId: "wks", path: "swarm.json" }, f.ctx);
    expect((await read(f)).dismissedHints).toEqual(["spawn-grant"]);
  });

  it("does not block a D14 Team ID rename before first Apply and keeps the sidecar with its original Team ID", async () => {
    const f = await fixture();
    const team = teamFixture();
    await load(f, team);
    await dismiss(f, team.id, "promote");

    // The hint sidecar must not make the team look applied.
    expect(await existingRuntimeFile(f.root, team.id)).toBeNull();
    expect((await read(f)).teamIdEditable).toBe(true);

    const renamed = { ...team, id: "research-renamed" };
    const applied = await applyResearch({ workspaceId: "wks", team: renamed, bindings: {} }, f.ctx);
    expect(applied.workspaceId).toBe("wks");
    expect(await existingRuntimeFile(f.root, renamed.id)).toBe(runtimeFile(renamed.id));
    expect(await existingRuntimeFile(f.root, team.id)).toBeNull();
    expect(existsSync(join(f.root, hintPreferencesFile(team.id)))).toBe(true);
    expect(existsSync(join(f.root, hintPreferencesFile(renamed.id)))).toBe(false);

    const state = await read(f);
    expect(state.team?.id).toBe(renamed.id);
    expect(state.dismissedHints).toBeUndefined();
  });

  it("isolates dismissals per Team ID and per hint", async () => {
    const f = await fixture();
    const first = teamFixture();
    const second = { ...teamFixture(), id: "research-two", workspace: "research-two" };
    f.addWorkspace({ id: "wks2", title: "research-two" });
    await load(f, first, "wks", "swarm-first.json");
    await load(f, second, "wks2", "swarm-second.json");

    await dismiss(f, first.id, "spawn-grant");
    await dismiss(f, first.id, "proposals-empty");
    await dismiss(f, second.id, "promote", { workspaceId: "wks2" });

    expect((await read(f, "wks")).dismissedHints).toEqual(["spawn-grant", "proposals-empty"]);
    expect((await read(f, "wks2")).dismissedHints).toEqual(["promote"]);
    expect(JSON.parse(await readFile(join(f.root, hintPreferencesFile(first.id)), "utf8"))).toEqual(["spawn-grant", "proposals-empty"]);
    expect(JSON.parse(await readFile(join(f.root, hintPreferencesFile(second.id)), "utf8"))).toEqual(["promote"]);
  });

  it("ignores malformed or invalid sidecars, enforces the shared allow-list, and recovers on the next dismissal", async () => {
    const f = await fixture();
    const team = teamFixture();
    await load(f, team);
    const path = join(f.root, hintPreferencesFile(team.id));
    await mkdir(dirname(path), { recursive: true });

    const invalid = [
      "{not json",
      JSON.stringify({ dismissed: ["spawn-grant"] }),
      JSON.stringify("spawn-grant"),
      JSON.stringify(["unknown-hint"]),
    ];
    for (const text of invalid) {
      await writeFile(path, text);
      const state = await read(f);
      expect(state.errors).toEqual([]);
      expect(state.dismissedHints).toBeUndefined();
    }

    expect(DismissedHintsSchema.safeParse(HINT_IDS).success).toBe(true);
    expect(DismissedHintsSchema.safeParse([...HINT_IDS, HINT_IDS[0]]).success).toBe(false);
    expect(HintIdSchema.safeParse("unknown-hint").success).toBe(false);
    await expect(dismiss(f, team.id, "unknown-hint")).rejects.toThrow();

    await dismiss(f, team.id, "promote");
    expect((await read(f)).dismissedHints).toEqual(["promote"]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(["promote"]);
  });

  it("serialises concurrent writes, keeps every distinct hint, and never duplicates one", async () => {
    const f = await fixture();
    const team = teamFixture();
    await load(f, team);

    await Promise.all(HINT_IDS.map(hintId => dismiss(f, team.id, hintId, { roleIds: hintId === "spawn-roles" ? [] : undefined })));
    const state = await read(f);
    expect(state.dismissedHints).toHaveLength(HINT_IDS.length);
    expect(new Set(state.dismissedHints)).toEqual(new Set(HINT_IDS));
    const path = join(f.root, hintPreferencesFile(team.id));
    const stored = (JSON.parse(await readFile(path, "utf8")) as (string | { hintId: string })[]).map(entry => typeof entry === "string" ? entry : entry.hintId);
    expect(new Set(stored)).toEqual(new Set(HINT_IDS));

    const bytes = await readFile(path, "utf8");
    await Promise.all(Array.from({ length: 8 }, () => dismiss(f, team.id, "promote")));
    expect(await readFile(path, "utf8")).toBe(bytes);
  });

  it("preserves dismissals across Apply, re-Apply and a per-member reset", async () => {
    const f = await fixture();
    const team = teamFixture();
    await load(f, team);
    await dismiss(f, team.id, "promote");
    await dismiss(f, team.id, "spawn-grant");

    const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect((await read(f)).dismissedHints).toEqual(["promote", "spawn-grant"]);

    const reapplied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(reapplied.orchestratorAgentId).toBe(applied.orchestratorAgentId);
    expect((await read(f)).dismissedHints).toEqual(["promote", "spawn-grant"]);

    const reset = await resetResearchMember({ workspaceId: "wks", memberId: team.orchestratorMemberId }, f.ctx);
    expect(reset.agentId).not.toBe(applied.orchestratorAgentId);
    expect((await read(f)).dismissedHints).toEqual(["promote", "spawn-grant"]);
  });

  it("removes the hint sidecar on Destroy, independently of keepRecords", async () => {
    const { f } = await createDestroyFixture();
    fixtures.push(f);
    await dismiss(f, TEAM_ID, "proposals-empty");
    const path = hintPreferencesFile(TEAM_ID);
    expect(existsSync(join(f.root, path))).toBe(true);

    const preview = await previewTeamDelete({ projectId: "prj_1", file: TEAM_FILE }, f.ctx);
    expect(preview.configPaths).toContain(path);

    const removed = await deleteTeam({ projectId: "prj_1", file: TEAM_FILE, keepRecords: true }, f.ctx);
    expect(removed.failures).toEqual([]);
    expect(removed.fileFailures).toEqual([]);
    expect(removed.deletedPaths).toContain(path);
    expect(existsSync(join(f.root, path))).toBe(false);
  });
});
