import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteTeam } from "../server/team-directory";
import { serializeTeamConfig } from "../server/team-config";
import { TEAM_LABEL, runtimeFile } from "../shared/research-team";
import { LEGACY_RUNTIME_ROOT, SWARM_RUNTIME_ROOT } from "../shared/swarm-paths";
import { TEAM_STORAGE_ROOT } from "../shared/team-storage";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, teamLabels, type ServerFixture } from "./fixtures/team-server";
import {
  createDestroyFixture, EXTERNAL_PROMPT, EXTERNAL_RECORD, PROMPTS_DIR, RUNTIME_FILE, STORE, TEAM_FILE, TEAM_ID,
} from "./fixtures/team-destroy";

vi.mock("node:fs/promises", { spy: true });

const fixtures: ServerFixture[] = [];
let actualFs: typeof import("node:fs/promises");
/** Filesystem paths whose removal currently fails with EACCES, to pin deletion ordering. */
const blockedPaths = new Set<string>();
beforeEach(async () => {
  actualFs ??= await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const denied = () => Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));
  vi.mocked(rm).mockImplementation(((target: unknown, options: unknown) => blockedPaths.has(String(target)) ? denied() : actualFs.rm(target as never, options as never)) as never);
  vi.mocked(unlink).mockImplementation(((target: unknown) => blockedPaths.has(String(target)) ? denied() : actualFs.unlink(target as never)) as never);
});
afterEach(async () => {
  blockedPaths.clear();
  await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup()));
  vi.mocked(rm).mockReset();
  vi.mocked(unlink).mockReset();
});

const destroy = (f: ServerFixture, input: { keepRecords?: boolean; archiveWorkspace?: boolean } = {}) =>
  deleteTeam({ projectId: "prj_1", file: TEAM_FILE, ...input } as never, f.ctx);
const exists = (f: ServerFixture, path: string) => existsSync(join(f.root, path));
const bytes = (f: ServerFixture, path: string) => readFile(join(f.root, path), "utf8");
const liveTeamAgents = (f: ServerFixture) => f.agents.filter(agent => !agent.archivedAt && agent.labels[TEAM_LABEL] === TEAM_ID);
async function setup() {
  const { f, team } = await createDestroyFixture();
  fixtures.push(f);
  return { f, team };
}
async function put(f: ServerFixture, path: string, text: string) {
  await mkdir(join(f.root, path, ".."), { recursive: true });
  await writeFile(join(f.root, path), text, "utf8");
}
const FILE = TEAM_FILE;

describe("#2 deleteTeam removes configuration and prompts but keeps records by default", () => {
  it("archives sessions, deletes definition/runtime/prompts and keeps records byte-identical", async () => {
    const { f } = await setup();

    const result = await destroy(f);

    expect(result.archived).toBe(3);
    expect(result.failures).toEqual([]);
    expect(result.fileFailures).toEqual([]);
    expect(liveTeamAgents(f)).toEqual([]);
    expect(exists(f, TEAM_FILE)).toBe(false);
    expect(exists(f, RUNTIME_FILE)).toBe(false);
    expect(exists(f, PROMPTS_DIR)).toBe(false);
    expect(await bytes(f, `${STORE}/PROJECT_STATE.md`)).toBe("# Working record\n");
    expect(await bytes(f, `${STORE}/feed.jsonl`)).toBe('{"seq":1}\n');
    expect(await bytes(f, `${STORE}/notes/member-notes.md`)).toBe("member wrote this\n");
  });

  it("treats omitted flags as the old behaviour plus prompts removal", async () => {
    const { f } = await setup();

    const result = await deleteTeam({ projectId: "prj_1", file: TEAM_FILE }, f.ctx);

    expect(result.archived).toBe(3);
    expect(exists(f, TEAM_FILE)).toBe(false);
    expect(exists(f, PROMPTS_DIR)).toBe(false);
    expect(exists(f, `${STORE}/PROJECT_STATE.md`)).toBe(true);
  });

  it("removes the whole storage directory when records are not kept", async () => {
    const { f } = await setup();

    await destroy(f, { keepRecords: false });

    expect(exists(f, STORE)).toBe(false);
    expect(exists(f, TEAM_FILE)).toBe(false);
    expect(exists(f, RUNTIME_FILE)).toBe(false);
  });
});

describe("#2 deleteTeam archive failures stop every removal", () => {
  it("keeps all files and skips the Workspace when a session archive fails", async () => {
    const { f } = await setup();
    f.failArchiveFor("agent-coder-a");

    const result = await destroy(f, { archiveWorkspace: true });

    expect(result.files).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(exists(f, TEAM_FILE)).toBe(true);
    expect(exists(f, RUNTIME_FILE)).toBe(true);
    expect(exists(f, PROMPTS_DIR)).toBe(true);
    expect(f.workspaceArchives).toEqual([]);
    expect(f.workspaces.find(workspace => workspace.id === "wks")?.archivingAt).toBeNull();
  });

  it("skips the Workspace when a configuration file cannot be removed", async () => {
    const { f } = await setup();
    // A directory at the runtime path makes unlink fail with EISDIR.
    await rm(join(f.root, RUNTIME_FILE));
    await mkdir(join(f.root, RUNTIME_FILE), { recursive: true });

    const result = await destroy(f, { archiveWorkspace: true });

    expect(result.fileFailures).toHaveLength(1);
    expect(f.workspaceArchives).toEqual([]);
    expect(exists(f, PROMPTS_DIR)).toBe(true);
  });
});

describe("#2 archiveWorkspace runs last and only for this Project", () => {
  it("archives the team's Workspace after the other removals", async () => {
    const { f } = await setup();

    const result = await destroy(f, { archiveWorkspace: true });

    expect(result.failures).toEqual([]);
    expect(f.workspaceArchives).toEqual(["wks"]);
    expect(f.workspaces.find(workspace => workspace.id === "wks")?.archivingAt).toBe("now");
    expect(exists(f, TEAM_FILE)).toBe(false);
  });

  it("reports an already archived Workspace as skipped", async () => {
    const { f } = await setup();
    f.workspaces.find(workspace => workspace.id === "wks")!.archivingAt = "earlier";

    const result = await destroy(f, { archiveWorkspace: true });

    expect(f.workspaceArchives).toEqual([]);
    expect(exists(f, TEAM_FILE)).toBe(false);
    expect(JSON.stringify(result)).toMatch(/skip/i);
  });

  it("reports a missing Workspace as skipped", async () => {
    const { f } = await setup();
    f.workspaces.splice(0, f.workspaces.length);

    const result = await destroy(f, { archiveWorkspace: true });

    expect(result.workspaceResults?.map(entry => entry.status)).toEqual(["skipped"]);
    expect(f.workspaceArchives).toEqual([]);
    expect(exists(f, TEAM_FILE)).toBe(false);
  });

  it("skips a managed worktree Workspace, leaving it unarchived and its files intact", async () => {
    const { f } = await setup();
    const checkout = join(f.root, "worktree-checkout");
    await mkdir(checkout, { recursive: true });
    await put(f, "worktree-checkout/app.ts", "worktree file\n");
    const workspace = f.workspaces.find(entry => entry.id === "wks")!;
    workspace.workspaceKind = "worktree";
    workspace.workspaceDirectory = checkout;

    const result = await destroy(f, { archiveWorkspace: true });

    expect(result.workspaceResults?.[0]).toMatchObject({ id: "wks", status: "skipped" });
    expect(result.workspaceResults?.[0]?.reason).toMatch(/worktree/i);
    expect(f.workspaceArchives).toEqual([]);
    expect(workspace.archivingAt).toBeNull();
    expect(await bytes(f, "worktree-checkout/app.ts")).toBe("worktree file\n");
  });

  it("skips a Workspace with a separate checkout and leaves its files intact", async () => {
    const { f } = await setup();
    await mkdir(join(f.root, "checkout"));
    await put(f, "checkout/app.ts", "checkout file\n");
    f.workspaces.find(workspace => workspace.id === "wks")!.workspaceDirectory = join(f.root, "checkout");

    const result = await destroy(f, { archiveWorkspace: true });

    expect(result.workspaceResults?.[0]).toMatchObject({ id: "wks", status: "skipped" });
    expect(result.workspaceResults?.[0]?.reason).toMatch(/checkout/i);
    expect(f.workspaceArchives).toEqual([]);
    expect(exists(f, TEAM_FILE)).toBe(false);
    expect(await bytes(f, "checkout/app.ts")).toBe("checkout file\n");
  });

  it("reports a thrown native archive error while deleted files stay deleted", async () => {
    const { f } = await setup();
    f.failWorkspaceArchive("wks");

    const result = await destroy(f, { archiveWorkspace: true });

    expect(result.workspaceResults?.[0]).toMatchObject({ id: "wks", status: "failed" });
    expect(result.workspaceResults?.[0]?.reason).toMatch(/not restored|failed/i);
    expect(exists(f, TEAM_FILE)).toBe(false);
    expect(exists(f, RUNTIME_FILE)).toBe(false);
    expect(exists(f, PROMPTS_DIR)).toBe(false);
    expect(f.agents.filter(agent => !agent.archivedAt && agent.labels[TEAM_LABEL] === TEAM_ID)).toEqual([]);
  });

  it("reports a returned archive result error while deleted files stay deleted", async () => {
    const { f } = await setup();
    f.failWorkspaceArchiveResult("wks", "native archive refused");

    const result = await destroy(f, { archiveWorkspace: true });

    expect(result.workspaceResults?.[0]).toMatchObject({ id: "wks", status: "failed" });
    expect(result.workspaceResults?.[0]?.reason).toContain("native archive refused");
    expect(exists(f, TEAM_FILE)).toBe(false);
    expect(exists(f, PROMPTS_DIR)).toBe(false);
  });

  it("does not archive a Workspace of another Project", async () => {
    const { f } = await setup();
    const other = await f.addProject("prj_2");
    f.addWorkspace({ id: "wks_other", projectId: "prj_2", title: "research" });

    await destroy(f, { archiveWorkspace: true });

    expect(f.workspaceArchives).toEqual(["wks"]);
    expect(f.workspaces.find(workspace => workspace.id === "wks_other")?.archivingAt).toBeNull();
  });
});

describe("#2 the definition is removed last, so a failed removal can be retried", () => {
  it("keeps the definition after a prompts removal failure and succeeds on retry", async () => {
    const { f } = await setup();
    blockedPaths.add(join(f.root, PROMPTS_DIR));

    const first = await destroy(f, { archiveWorkspace: true });

    expect(first.fileFailures).toHaveLength(1);
    expect(first.fileFailures[0]).toContain(PROMPTS_DIR);
    // Runtime was removed before the prompts, the definition only afterwards.
    expect(first.deletedPaths).toContain(RUNTIME_FILE);
    expect(first.deletedPaths).not.toContain(TEAM_FILE);
    expect(exists(f, TEAM_FILE)).toBe(true);
    expect(exists(f, PROMPTS_DIR)).toBe(true);
    expect(first.workspaceResults ?? []).toEqual([]);
    expect(f.workspaceArchives).toEqual([]);

    blockedPaths.clear();
    const retried = await destroy(f, { archiveWorkspace: true });

    expect(retried.fileFailures).toEqual([]);
    expect(retried.failures).toEqual([]);
    expect(exists(f, TEAM_FILE)).toBe(false);
    expect(exists(f, PROMPTS_DIR)).toBe(false);
    expect(f.workspaceArchives).toEqual(["wks"]);
  });

  it("keeps the definition intact when the whole storage directory cannot be removed", async () => {
    const { f } = await setup();
    blockedPaths.add(join(f.root, STORE));

    const result = await destroy(f, { keepRecords: false, archiveWorkspace: true });

    expect(result.fileFailures).toHaveLength(1);
    expect(result.fileFailures[0]).toContain(STORE);
    // Ordering: runtime, prompts, storage, definition — the definition only goes once everything else did.
    expect(result.deletedPaths).not.toContain(TEAM_FILE);
    expect(exists(f, TEAM_FILE)).toBe(true);
    expect(f.workspaceArchives).toEqual([]);
  });

  it("keeps the definition after a runtime removal failure", async () => {
    const { f } = await setup();
    blockedPaths.add(join(f.root, RUNTIME_FILE));

    const result = await destroy(f, { archiveWorkspace: true });

    expect(result.fileFailures).toHaveLength(1);
    expect(result.deletedPaths).not.toContain(TEAM_FILE);
    expect(exists(f, TEAM_FILE)).toBe(true);
    expect(exists(f, PROMPTS_DIR)).toBe(true);
    expect(f.workspaceArchives).toEqual([]);
  });
});

describe("#3 deleteTeam safety boundaries", () => {
  it("keeps external references, other teams and both ignore files", async () => {
    const { f } = await setup();

    await destroy(f, { keepRecords: false });

    expect(await bytes(f, EXTERNAL_PROMPT)).toBe("external prompt\n");
    expect(await bytes(f, EXTERNAL_RECORD)).toBe("external record\n");
    expect(await bytes(f, `${TEAM_STORAGE_ROOT}/raspi-team-2/prompts/a.md`)).toBe("prefix neighbour\n");
    expect(await bytes(f, `${TEAM_STORAGE_ROOT}/other/prompts/a.md`)).toBe("other team\n");
    expect(await bytes(f, `${TEAM_STORAGE_ROOT}/RESEARCH/prompts/a.md`)).toBe("case neighbour\n");
    expect(await bytes(f, `${TEAM_STORAGE_ROOT}/.gitignore`)).toBe("# Store rule\n*\n");
    expect(await bytes(f, ".gitignore")).toBe("# Root rule\nbuild/\n");
  });

  it("removes a symlinked storage directory as a link and keeps its target", async () => {
    const { f } = await setup();
    const outside = await createServerFixture();
    fixtures.push(outside);
    await put(outside, "prompts/common.md", "outside prompt\n");
    await rm(join(f.root, STORE), { recursive: true, force: true });
    await mkdir(join(f.root, TEAM_STORAGE_ROOT), { recursive: true });
    await symlink(outside.root, join(f.root, STORE));

    const result = await destroy(f, { keepRecords: false });

    expect(result.failures).toEqual([]);
    expect(exists(f, STORE)).toBe(false);
    expect(await bytes(outside, "prompts/common.md")).toBe("outside prompt\n");
  });

  it("removes a symlinked prompts directory as a link and keeps its target", async () => {
    const { f } = await setup();
    const outside = await createServerFixture();
    fixtures.push(outside);
    await put(outside, "common.md", "outside prompt\n");
    await rm(join(f.root, PROMPTS_DIR), { recursive: true, force: true });
    await symlink(join(outside.root, "prompts-elsewhere"), join(f.root, PROMPTS_DIR));
    await put(outside, "prompts-elsewhere/common.md", "linked prompt\n");

    await destroy(f);

    expect(exists(f, PROMPTS_DIR)).toBe(false);
    expect(await bytes(outside, "prompts-elsewhere/common.md")).toBe("linked prompt\n");
    expect(exists(f, `${STORE}/PROJECT_STATE.md`)).toBe(true);
  });

  it("rejects an invalid Team ID without deleting anything", async () => {
    const { f } = await setup();
    await put(f, TEAM_FILE, serializeTeamConfig(TEAM_FILE, { ...teamFixture(), id: "bad/id" }));

    await expect(destroy(f)).rejects.toThrow();

    expect(exists(f, TEAM_FILE)).toBe(true);
    expect(liveTeamAgents(f)).toHaveLength(3);
  });

  it("is not an error when the storage directory is already missing", async () => {
    const { f } = await setup();
    await rm(join(f.root, STORE), { recursive: true, force: true });

    const result = await destroy(f);

    expect(result.archived).toBe(3);
    expect(result.fileFailures).toEqual([]);
    expect(exists(f, TEAM_FILE)).toBe(false);
  });

  it("leaves the runtime file of another team in place", async () => {
    const { f } = await setup();
    await put(f, runtimeFile("other-team"), JSON.stringify({ workspaceId: "wks", bindings: {}, members: [] }));
    await put(f, runtimeFile("legacy-other", LEGACY_RUNTIME_ROOT), JSON.stringify({ workspaceId: "wks", bindings: {}, members: [] }));

    await destroy(f, { keepRecords: false });

    expect(exists(f, runtimeFile("other-team"))).toBe(true);
    expect(exists(f, runtimeFile("legacy-other", LEGACY_RUNTIME_ROOT))).toBe(true);
    expect(await readdir(join(f.root, SWARM_RUNTIME_ROOT))).toEqual(["other-team.json"]);
    expect(await readdir(join(f.root, LEGACY_RUNTIME_ROOT))).toEqual(["legacy-other.json"]);
  });
});
