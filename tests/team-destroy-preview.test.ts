import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deleteTeam, previewTeamDelete } from "../server/team-directory";
import { teamDeletePreviewRpc, teamDeleteRpc } from "../shared/research-rpc";
import {
  createDestroyFixture, EXTERNAL_PROMPT, EXTERNAL_RECORD, PROMPTS_DIR, RUNTIME_FILE, STORE, TEAM_FILE,
} from "./fixtures/team-destroy";
import type { ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

async function setup() {
  const { f } = await createDestroyFixture();
  fixtures.push(f);
  return f;
}
const preview = (f: ServerFixture) => previewTeamDelete({ projectId: "prj_1", file: TEAM_FILE }, f.ctx);
const destroy = (f: ServerFixture, input: { keepRecords?: boolean; archiveWorkspace?: boolean } = {}) =>
  deleteTeam({ projectId: "prj_1", file: TEAM_FILE, ...input } as never, f.ctx);
const sorted = (values: readonly string[]) => [...values].sort();
const exists = (f: ServerFixture, path: string) => existsSync(join(f.root, path));
const expectUnchanged = async (f: ServerFixture, paths: readonly string[]) => {
  for (const path of paths) expect(exists(f, path)).toBe(true);
};
/** Every entry plus its bytes, so a write of any kind shows up as a difference. */
async function snapshot(root: string) {
  const entries = (await readdir(root, { recursive: true })).sort();
  const files = new Map<string, string>();
  for (const entry of entries) {
    try { files.set(entry, await readFile(join(root, entry), "utf8")); }
    catch { files.set(entry, "<directory>"); }
  }
  return files;
}

describe("#1 previewTeamDelete is a read-only plan of what delete will do", () => {
  it("lists sessions, configuration paths, records, external references and Workspace candidates", async () => {
    const f = await setup();

    const result = await preview(f);

    expect(result.sessions.count).toBe(3);
    expect(sorted(result.sessions.memberIds)).toEqual(["coder-a", "coder-b", "lead"]);
    expect(sorted(result.configPaths)).toEqual(sorted([TEAM_FILE, RUNTIME_FILE, PROMPTS_DIR]));
    expect(sorted(result.recordPaths)).toEqual(sorted([`${STORE}/PROJECT_STATE.md`, `${STORE}/feed.jsonl`, `${STORE}/notes`]));
    expect(sorted(result.externalPaths)).toEqual(sorted([EXTERNAL_PROMPT, EXTERNAL_RECORD]));
    expect(result.workspaces).toEqual([{ id: "wks", title: "research", otherAgentCount: 1, available: true }]);
  });

  it("writes nothing", async () => {
    const f = await setup();
    const before = await snapshot(f.root);

    await preview(f);

    expect(await snapshot(f.root)).toEqual(before);
    expect(f.agents.some(agent => agent.archivedAt)).toBe(false);
    expect(f.workspaceArchives).toEqual([]);
  });

  it("lists the configuration paths that exist and still agrees with delete when the storage directory is missing", async () => {
    const f = await setup();
    await rm(join(f.root, STORE), { recursive: true, force: true });

    const planned = await preview(f);

    // Only the configuration that actually exists is planned; a missing prompts directory is not an error.
    expect(sorted(planned.configPaths)).toEqual(sorted([TEAM_FILE, RUNTIME_FILE]));
    expect(planned.recordPaths).toEqual([]);
    expect(planned.sessions.count).toBe(3);

    const result = await destroy(f, { keepRecords: true });
    expect(sorted(result.deletedPaths ?? [])).toEqual(sorted(planned.configPaths));
  });

  it("counts only live agents that are not part of this team", async () => {
    const f = await setup();
    f.addAgent({ id: "agent-archived", workspaceId: "wks", archivedAt: "earlier", labels: { role: "qa" } });
    f.addAgent({ id: "agent-other-team", workspaceId: "wks", labels: { "paseo-agent-team.team": "other-team", "paseo-agent-team.member": "lead" } });

    const [workspace] = (await preview(f)).workspaces;

    // One outsider in the fixture, plus another team's agent; the archived agent and this team's three do not count.
    expect(workspace?.otherAgentCount).toBe(2);
  });

  it("marks a managed worktree Workspace unavailable with a reason", async () => {
    const f = await setup();
    f.workspaces.find(workspace => workspace.id === "wks")!.workspaceKind = "worktree";

    const [workspace] = (await preview(f)).workspaces;

    expect(workspace).toMatchObject({ id: "wks", available: false });
    expect(workspace?.reason).toMatch(/worktree/i);
  });

  it("marks a Workspace with a separate checkout unavailable", async () => {
    const f = await setup();
    await mkdir(join(f.root, "checkout"));
    f.workspaces.find(workspace => workspace.id === "wks")!.workspaceDirectory = join(f.root, "checkout");

    const [workspace] = (await preview(f)).workspaces;

    expect(workspace).toMatchObject({ id: "wks", available: false });
    expect(workspace?.reason).toMatch(/checkout/i);
  });

  it("marks a Workspace whose projectRootPath does not match the Project unavailable", async () => {
    const f = await setup();
    await mkdir(join(f.root, "checkout"));
    f.workspaces.find(workspace => workspace.id === "wks")!.projectRootPath = join(f.root, "checkout");

    const [workspace] = (await preview(f)).workspaces;

    expect(workspace).toMatchObject({ id: "wks", available: false });
    expect(workspace?.reason).toMatch(/checkout/i);
  });

  it("reports an unavailable Workspace with a reason", async () => {
    const f = await setup();
    f.workspaces.find(workspace => workspace.id === "wks")!.archivingAt = "earlier";

    const [workspace] = (await preview(f)).workspaces;

    expect(workspace).toMatchObject({ id: "wks", available: false });
    expect(workspace?.reason).toMatch(/\S/);
  });

  it("rejects a file that is not a team definition of the Project", async () => {
    const f = await setup();
    await expect(previewTeamDelete({ projectId: "prj_1", file: ".agents/teams/missing.yaml" }, f.ctx)).rejects.toThrow();
    await expect(deleteTeam({ projectId: "prj_1", file: ".agents/teams/missing.yaml" } as never, f.ctx)).rejects.toThrow();
  });
});

describe("#1 the preview agrees with what delete actually does", () => {
  it("deletes exactly the planned configuration and keeps exactly the planned records", async () => {
    const f = await setup();
    const planned = await preview(f);

    const result = await destroy(f, { keepRecords: true, archiveWorkspace: true });

    expect(sorted(result.deletedPaths ?? [])).toEqual(sorted(planned.configPaths));
    expect(sorted(result.keptRecordPaths ?? [])).toEqual(sorted(planned.recordPaths));
    expect(result.archived).toBe(planned.sessions.count);
    expect(sorted(f.agents.filter(agent => agent.archivedAt).map(agent => agent.labels["paseo-agent-team.member"]!))).toEqual(sorted(planned.sessions.memberIds));
    expect(result.workspaceResults).toEqual([{ id: "wks", title: "research", status: "archived" }]);
    for (const path of planned.configPaths) expect(exists(f, path)).toBe(false);
    await expectUnchanged(f, planned.recordPaths);
    await expectUnchanged(f, planned.externalPaths);
  });

  it("reports a fully removed storage directory when records are not kept", async () => {
    const f = await setup();
    const planned = await preview(f);

    const result = await destroy(f, { keepRecords: false });

    expect(result.keptRecordPaths ?? []).toEqual([]);
    // The whole storage directory goes, so both it and its prompts subdirectory are reported.
    expect(sorted(result.deletedPaths ?? [])).toEqual(sorted([...planned.configPaths, STORE]));
    expect(planned.recordPaths.length).toBeGreaterThan(0);
    expect(exists(f, STORE)).toBe(false);
  });

  it("reports a skipped Workspace exactly as the preview marked it unavailable", async () => {
    const f = await setup();
    f.workspaces.find(workspace => workspace.id === "wks")!.archivingAt = "earlier";
    const planned = await preview(f);

    const result = await destroy(f, { archiveWorkspace: true });

    expect(planned.workspaces[0]?.available).toBe(false);
    expect(result.workspaceResults?.[0]).toMatchObject({ id: "wks", status: "skipped" });
    expect(f.workspaceArchives).toEqual([]);
    expect(exists(f, TEAM_FILE)).toBe(false);
  });
});

describe("#2 the delete RPC keeps old callers working", () => {
  it("defaults keepRecords to true and archiveWorkspace to false", () => {
    const parsed = teamDeleteRpc.input.parse({ projectId: "prj_1", file: TEAM_FILE });
    expect(parsed.keepRecords).toBe(true);
    expect(parsed.archiveWorkspace).toBe(false);
  });

  it("keeps the preview and delete input contracts aligned", () => {
    // Anchor's final decision: the exact registered name, and one the plugin SDK accepts.
    expect(teamDeletePreviewRpc.name).toBe("team.delete-preview");
    expect(teamDeletePreviewRpc.name).toMatch(/^[a-z][a-z0-9._-]*$/);
    expect(teamDeletePreviewRpc.input.safeParse({ projectId: "prj_1", file: TEAM_FILE }).success).toBe(true);
    expect(teamDeletePreviewRpc.input.safeParse({ projectId: "prj_1" }).success).toBe(false);
    expect(teamDeleteRpc.output.safeParse({ files: [], archived: 0, failures: [], fileFailures: [] }).success).toBe(true);
  });
});
