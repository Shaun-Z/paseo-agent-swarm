import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { createTeamEditorDraft, renameEditorTeam } from "../client/team-editor-draft";
import { fetchGitSnapshot, gitConfigFiles, promptImportPath, readGitSnapshot } from "../server/git-source";
import { cleanupGitImports, compareResearchGit, fetchResearchGit, importResearchGit } from "../server/git-team";
import { applyResearch, exportResearch, loadResearch, readResearch, resetResearchMember } from "../server/research-team";
import { parseTeamConfig, serializeTeamConfig } from "../server/team-config";
import { deleteTeam, previewTeamDelete, projectTeams, projectTeamsList, reconnectTeam, restoreTeam, teamFileFor } from "../server/team-directory";
import { ensureTeamStorage, teamSessionEnvironment } from "../server/team-environment";
import { createTeamSendMessageTool, readFeedLedger, readTeamFeed } from "../server/team-messenger";
import { en, ja, ko, zh } from "../shared/messages";
import { CONFIG_LABEL, MEMBER_LABEL, ResearchTeamSchema, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
import { TEAM_PROMPTS_ENV, TEAM_STATE_ENV } from "../shared/team-storage";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, teamLabels, type ServerFixture } from "./fixtures/team-server";

vi.mock("../server/git-source", async original => ({
  ...await original<typeof import("../server/git-source")>(),
  fetchGitSnapshot: vi.fn(),
}));

const exec = promisify(execFile);
const fixtures: ServerFixture[] = [];
const extraDirs: string[] = [];

afterEach(async () => {
  await cleanupGitImports();
  await Promise.all([
    ...fixtures.splice(0).map(fixture => fixture.cleanup()),
    ...extraDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })),
  ]);
  vi.clearAllMocks();
});

const SWARMS_DIR = ".agents/swarms";
const TEAMS_DIR = ".agents/teams";
const SWARM_STORAGE = ".agents/paseo-agent-swarm";
const TEAM_STORAGE = ".agents/paseo-agent-team";
const SWARM_RUNTIME = ".agents/.runtime/paseo-agent-swarm";
const TEAM_RUNTIME = ".agents/.runtime/paseo-agent-team";

async function put(root: string, path: string, text: string) {
  await mkdir(join(root, dirname(path)), { recursive: true });
  await writeFile(join(root, path), text, "utf8");
}

async function tempDir(prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  extraDirs.push(dir);
  return dir;
}

async function commitGit(root: string) {
  await exec("git", ["-C", root, "add", "."]);
  await exec("git", [
    "-C", root,
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(root, "no-hooks")}`,
    "commit", "-qm", "fixture",
  ]);
}

function openRequest(f: ServerFixture, team: ResearchTeam, memberId = "lead"): PluginSessionOpenRequest {
  return {
    agentId: `agent-${memberId}`,
    workspaceId: "wks",
    cwd: f.root,
    provider: "test",
    purpose: "interactive",
    reason: "resume",
    title: memberId,
    background: false,
    labels: teamLabels(team.id, memberId),
    metadata: {},
    tools: [],
    mcpServers: {},
    env: { PATH: "/existing/path", USER_MARKER: "unchanged", [TEAM_STATE_ENV]: "stale-dir" },
  };
}

function messenger(f: ServerFixture, team: ResearchTeam) {
  return createTeamSendMessageTool({
    projectRoot: f.root,
    projectId: "prj_1",
    projectName: "Demo",
    workspaceId: "wks",
    teamId: team.id,
    senderMemberId: "lead",
    senderAgentId: "agent-lead",
    paseo: f.ctx.paseo,
    ensureStorage: ensureTeamStorage,
  });
}

const toolContext = (f: ServerFixture) => ({
  agent: { id: "agent-lead", workspaceId: "wks", parentAgentId: null, provider: "test", cwd: f.root, title: "Lead", background: false, metadata: {} },
  paseo: f.ctx.paseo,
  signal: new AbortController().signal,
});

describe("TASK-010 1. Definitions: swarm creation, dual discovery, legacy preservation, uniqueness, export/git", () => {
  it("writes a new UI-created team to .agents/swarms/<workspace>.yaml with collision numbering", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();

    expect(teamFileFor(team, [], [])).toBe(`${SWARMS_DIR}/research.yaml`);
    expect(teamFileFor(team, [], [`${SWARMS_DIR}/research.yaml`])).toBe(`${SWARMS_DIR}/research-2.yaml`);

    await put(f.root, "external-import.yaml", serializeTeamConfig("external-import.yaml", team));

    const loadedFresh = await loadResearch({ workspaceId: "wks", path: "external-import.yaml" }, f.ctx);
    expect(loadedFresh.file).toBe(join(f.root, `${SWARMS_DIR}/research.yaml`));
    await rm(join(f.root, SWARMS_DIR), { recursive: true });
    await rm(join(f.root, "external-import.yaml"));

    const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(applied.file).toBe(join(f.root, `${SWARMS_DIR}/research.yaml`));
    expect(existsSync(applied.file)).toBe(true);
    expect(existsSync(join(f.root, TEAMS_DIR))).toBe(false);
    expect(parseTeamConfig(applied.file, await readFile(applied.file, "utf8"))).toEqual(team);
  });

  it("discovers .agents/swarms/*, .agents/swarm.{json,yaml,yml}, .agents/teams/* and .agents/team.* and ignores v1/non-config files", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const defs = [
      `${SWARMS_DIR}/one.yaml`,
      `${SWARMS_DIR}/two.json`,
      ".agents/swarm.json",
      ".agents/swarm.yaml",
      ".agents/swarm.yml",
      `${TEAMS_DIR}/three.yaml`,
      `${TEAMS_DIR}/four.yml`,
      ".agents/team.json",
      ".agents/team.yaml",
      ".agents/team.yml",
    ];
    for (const [index, file] of defs.entries()) {
      const team: ResearchTeam = { ...teamFixture(), id: `team-${index}`, workspace: `wks-${index}` };
      await put(f.root, file, serializeTeamConfig(file, team));
    }
    await put(f.root, `${SWARMS_DIR}/v1.json`, JSON.stringify({
      version: 1, goal: "Legacy", orchestrator: { workspace: "v1", provider: "test", model: "m" }, roles: [],
    }));
    await put(f.root, `${SWARMS_DIR}/README.md`, "not a config");

    const listing = await projectTeams({ id: "prj_1", name: "Demo", root: f.root });
    expect(listing.errors).toEqual([]);
    expect(listing.teams.map(entry => entry.file).sort()).toEqual([...defs].sort());

    const projects = await projectTeamsList({}, f.ctx);
    expect(projects[0]?.teams.map(entry => entry.file).sort()).toEqual([...defs].sort());
  });

  it("isolates config errors between .agents/swarms/* and .agents/teams/*", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await put(f.root, `${TEAMS_DIR}/healthy.yaml`, serializeTeamConfig("healthy.yaml", team));
    await put(f.root, `${SWARMS_DIR}/broken.yaml`, "id: [\n");

    const read = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(read.team).toEqual(team);
    expect(read.file).toBe(`${TEAMS_DIR}/healthy.yaml`);
    expect(read.errors.some(error => error.includes(`${SWARMS_DIR}/broken.yaml`))).toBe(true);
  });

  it.each([
    ".agents/team.json",
    ".agents/team.yaml",
    ".agents/team.yml",
    ".agents/teams/custom.json",
    ".agents/teams/custom.yaml",
    ".agents/teams/custom.yml",
  ])("keeps legacy file path, format, and YAML comments for %s on Apply, reconnect, load, and restore", async file => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    const isJson = file.endsWith(".json");
    const initial = isJson
      ? serializeTeamConfig(file, team)
      : `# Legacy team comment\n${serializeTeamConfig(file, team)}`;
    await put(f.root, file, initial);

    const updated: ResearchTeam = { ...team, goal: "Updated goal" };
    const applied = await applyResearch({ workspaceId: "wks", team: updated, bindings: {} }, f.ctx);
    expect(applied.file).toBe(join(f.root, file));
    expect(existsSync(join(f.root, SWARMS_DIR))).toBe(false);
    const afterApply = await readFile(join(f.root, file), "utf8");
    if (!isJson) expect(afterApply).toContain("# Legacy team comment");
    expect((parseTeamConfig(file, afterApply) as ResearchTeam).goal).toBe("Updated goal");

    f.addWorkspace({ id: "wks_2", projectId: "prj_1", title: "reconnected" });
    const reconnected = await reconnectTeam({ projectId: "prj_1", file, workspaceId: "wks_2" }, f.ctx);
    expect(reconnected).toEqual({ ok: true, files: [file] });
    expect((parseTeamConfig(file, await readFile(join(f.root, file), "utf8")) as ResearchTeam).workspace).toBe("reconnected");

    await put(f.root, "external-import.yaml", serializeTeamConfig("external-import.yaml", { ...team, goal: "Loaded goal" }));
    const loaded = await loadResearch({ workspaceId: "wks_2", path: "external-import.yaml" }, f.ctx);
    expect(loaded.file).toBe(join(f.root, file));
    expect(existsSync(join(f.root, SWARMS_DIR))).toBe(false);

    const restored = await restoreTeam({ projectId: "prj_1", file }, f.ctx);
    expect(restored.file).toBe(join(f.root, file));
  });

  it("enforces Team ID and Workspace uniqueness across both legacy and swarm layouts", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await put(f.root, `${TEAMS_DIR}/a.yaml`, serializeTeamConfig("a.yaml", { ...teamFixture(), id: "SharedId", workspace: "wks-a" }));
    await put(f.root, `${SWARMS_DIR}/b.yaml`, serializeTeamConfig("b.yaml", { ...teamFixture(), id: "sharedid", workspace: "wks-b" }));

    const idClash = await projectTeams({ id: "prj_1", name: "Demo", root: f.root });
    expect(idClash.errors.some(error => error.includes(`${TEAMS_DIR}/a.yaml`) && error.includes(`${SWARMS_DIR}/b.yaml`) && /duplicate swarm ID/i.test(error))).toBe(true);

    await put(f.root, `${SWARMS_DIR}/b.yaml`, serializeTeamConfig("b.yaml", { ...teamFixture(), id: "other-id", workspace: "WKS-A" }));
    const workspaceClash = await projectTeams({ id: "prj_1", name: "Demo", root: f.root });
    expect(workspaceClash.errors.some(error => error.includes(`${TEAMS_DIR}/a.yaml`) && error.includes(`${SWARMS_DIR}/b.yaml`) && /workspace/i.test(error))).toBe(true);

    await rm(join(f.root, SWARMS_DIR), { recursive: true });
    f.addWorkspace({ id: "wks_b", projectId: "prj_1", title: "wks-b" });
    await expect(applyResearch({ workspaceId: "wks_b", team: { ...teamFixture(), id: "SHAREDID", workspace: "wks-b" }, bindings: {} }, f.ctx)).rejects.toThrow(/already belongs/i);
    expect(existsSync(join(f.root, SWARMS_DIR))).toBe(false);
    expect(f.creates).toEqual([]);

    await put(f.root, `${SWARMS_DIR}/b.yaml`, serializeTeamConfig("b.yaml", { ...teamFixture(), id: "other-id", workspace: "wks-b" }));
    f.addWorkspace({ id: "wks_a", projectId: "prj_1", title: "wks-a" });
    const reconnect = await reconnectTeam({ projectId: "prj_1", file: `${SWARMS_DIR}/b.yaml`, workspaceId: "wks_a" }, f.ctx);
    expect(reconnect.ok).toBe(false);
    if (!reconnect.ok) expect(reconnect.errors[0]).toMatch(/belongs to another swarm/i);
  });

  it("protects both swarm and legacy active config/runtime paths on Export", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);

    const forbidden = [
      ".agents/swarm.json",
      ".agents/swarm.yaml",
      ".agents/swarm.yml",
      `${SWARMS_DIR}/research.yaml`,
      `${SWARMS_DIR}/other.json`,
      `${SWARM_RUNTIME}/research.json`,
      ".agents/team.json",
      ".agents/team.yaml",
      ".agents/team.yml",
      `${TEAMS_DIR}/research.yaml`,
      `${TEAMS_DIR}/other.json`,
      `${TEAM_RUNTIME}/research.json`,
    ];
    for (const path of forbidden) {
      await expect(exportResearch({ workspaceId: "wks", path, overwrite: true }, f.ctx)).rejects.toThrow(/outside this Project/i);
    }

    await symlink(join(f.root, SWARMS_DIR), join(f.root, "swarm-alias"));
    await expect(exportResearch({ workspaceId: "wks", path: "swarm-alias/research.yaml", overwrite: true }, f.ctx)).rejects.toThrow(/outside this Project/i);

    await symlink(join(f.root, ".agents/.runtime"), join(f.root, "runtime-alias"));
    await expect(exportResearch({ workspaceId: "wks", path: "runtime-alias/paseo-agent-team/uncreated.json", overwrite: true }, f.ctx)).rejects.toThrow(/outside this Project/i);
    await expect(exportResearch({ workspaceId: "wks", path: "runtime-alias/paseo-agent-swarm/uncreated.json", overwrite: true }, f.ctx)).rejects.toThrow(/outside this Project/i);
  });

  it("discovers both swarm and team config paths in Git repositories and protects both in promptImportPath", async () => {
    const repo = await tempDir("swarm-git-discovery-");
    await exec("git", ["init", "-q", "--template=", repo]);
    const files = [
      "swarm.yaml",
      "swarm.yml",
      "swarm.json",
      "nested/swarm.yaml",
      ".agents/swarm.yaml",
      ".agents/swarms/alpha.yaml",
      ".agents/swarms/beta.json",
      "team.yaml",
      "nested/team.yml",
      ".agents/team.json",
      ".agents/teams/legacy.yaml",
      "README.md",
      ".agents/swarms/notes.txt",
    ];
    for (const file of files) await put(repo, file, "placeholder\n");
    await commitGit(repo);
    const snapshot = await readGitSnapshot(join(repo, ".git"), "HEAD");

    const discovered = gitConfigFiles(snapshot);
    expect(discovered).toEqual([
      ".agents/swarm.yaml",
      ".agents/swarms/alpha.yaml",
      ".agents/swarms/beta.json",
      ".agents/team.json",
      ".agents/teams/legacy.yaml",
      "nested/swarm.yaml",
      "nested/team.yml",
      "swarm.json",
      "swarm.yaml",
      "swarm.yml",
      "team.yaml",
    ]);

    for (const reserved of [
      ".agents/swarm.yaml",
      ".agents/swarm.json",
      ".agents/swarms/x.md",
      ".agents/team.yaml",
      ".agents/teams/x.md",
      ".agents/.runtime/secret",
    ]) {
      expect(() => promptImportPath(reserved)).toThrow(/Reserved prompt destination/);
    }
  });
});

describe("TASK-010 2. Storage: swarm default, legacy preservation, swarm-wins precedence, symlink guard", () => {
  it("uses .agents/paseo-agent-swarm/<id>/ for a new team across env, PROJECT_STATE, feed, and reopen", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await put(f.root, "templates/PROJECT_STATE.md", "# Swarm template\n");

    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);

    const expectedStateDir = join(f.root, SWARM_STORAGE, team.id);
    const expectedPromptsDir = join(expectedStateDir, "prompts");
    for (const created of f.creates) {
      expect(created.config).toBeDefined();
    }
    expect(existsSync(join(f.root, `${SWARM_STORAGE}/.gitignore`))).toBe(true);
    expect(await readFile(join(f.root, `${SWARM_STORAGE}/${team.id}/PROJECT_STATE.md`), "utf8")).toBe("# Swarm template\n");
    expect(existsSync(join(f.root, TEAM_STORAGE))).toBe(false);

    const env = await ensureTeamStorage(f.root, team.id);
    expect(env).toEqual({ [TEAM_STATE_ENV]: expectedStateDir, [TEAM_PROMPTS_ENV]: expectedPromptsDir });

    const leadAgent = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
    const coderAgent = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!;
    const opened = await teamSessionEnvironment({
      request: { ...openRequest(f, team), agentId: leadAgent.id },
    }, f.ctx);
    expect(opened?.env).toMatchObject({ [TEAM_STATE_ENV]: expectedStateDir, [TEAM_PROMPTS_ENV]: expectedPromptsDir });

    const sent = await createTeamSendMessageTool({
      projectRoot: f.root,
      projectId: "prj_1",
      projectName: "Demo",
      workspaceId: "wks",
      teamId: team.id,
      senderMemberId: "lead",
      senderAgentId: leadAgent.id,
      paseo: f.ctx.paseo,
      ensureStorage: ensureTeamStorage,
    }).execute(
      { toMemberId: "coder-a", threadId: "swarm-feed", summary: "Ping", body: "Hello" },
      { ...toolContext(f), agent: { ...toolContext(f).agent, id: leadAgent.id } },
    );
    expect(sent.isError).toBeUndefined();
    expect(f.sends[0]?.agentId).toBe(coderAgent.id);
    expect(existsSync(join(f.root, `${SWARM_STORAGE}/${team.id}/feed.jsonl`))).toBe(true);
    expect(existsSync(join(f.root, `${TEAM_STORAGE}/${team.id}/feed.jsonl`))).toBe(false);
    expect((await readFeedLedger(f.root, team.id)).map(m => m.summary)).toEqual(["Ping"]);
    expect((await readTeamFeed({ workspaceId: "wks" }, f.ctx)).messages.map(m => m.summary)).toEqual(["Ping"]);
  });

  it("keeps using existing legacy .agents/paseo-agent-team/<id>/ when swarm storage does not exist", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await put(f.root, `${TEAMS_DIR}/research.yaml`, serializeTeamConfig("research.yaml", team));
    await put(f.root, `${TEAM_STORAGE}/${team.id}/PROJECT_STATE.md`, "# Existing legacy state\n");
    await put(f.root, `${TEAM_STORAGE}/${team.id}/prompts/extra.md`, "legacy prompt\n");
    for (const memberId of ["lead", "coder-a", "coder-b"]) {
      f.addAgent({ id: `agent-${memberId}`, workspaceId: "wks", labels: teamLabels(team.id, memberId) });
    }

    const legacyStateDir = join(f.root, TEAM_STORAGE, team.id);
    const legacyPromptsDir = join(legacyStateDir, "prompts");

    const env = await ensureTeamStorage(f.root, team.id);
    expect(env).toEqual({ [TEAM_STATE_ENV]: legacyStateDir, [TEAM_PROMPTS_ENV]: legacyPromptsDir });
    expect(existsSync(join(f.root, SWARM_STORAGE))).toBe(false);
    expect(await readFile(join(legacyStateDir, "PROJECT_STATE.md"), "utf8")).toBe("# Existing legacy state\n");

    const opened = await teamSessionEnvironment({ request: openRequest(f, team) }, f.ctx);
    expect(opened?.env).toMatchObject({ [TEAM_STATE_ENV]: legacyStateDir, [TEAM_PROMPTS_ENV]: legacyPromptsDir });
    expect(existsSync(join(f.root, SWARM_STORAGE))).toBe(false);

    const sent = await messenger(f, team).execute({ toMemberId: "coder-a", threadId: "legacy-feed", summary: "Legacy ping", body: "Hello" }, toolContext(f));
    expect(sent.isError).toBeUndefined();
    expect(existsSync(join(f.root, `${TEAM_STORAGE}/${team.id}/feed.jsonl`))).toBe(true);
    expect(existsSync(join(f.root, SWARM_STORAGE))).toBe(false);
    expect((await readFeedLedger(f.root, team.id)).map(m => m.summary)).toEqual(["Legacy ping"]);
    expect((await readTeamFeed({ workspaceId: "wks" }, f.ctx)).messages.map(m => m.summary)).toEqual(["Legacy ping"]);

    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(existsSync(join(f.root, SWARM_STORAGE))).toBe(false);
    expect(await readFile(join(legacyStateDir, "prompts/extra.md"), "utf8")).toBe("legacy prompt\n");
    await resetResearchMember({ workspaceId: "wks", memberId: "lead" }, f.ctx);
    const read = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(read.members.find(member => member.id === "lead")?.pending).toBe(false);
  });

  it("prefers swarm storage when both .agents/paseo-agent-swarm/<id>/ and .agents/paseo-agent-team/<id>/ exist, without moving legacy files", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await put(f.root, `${SWARMS_DIR}/research.yaml`, serializeTeamConfig("research.yaml", team));
    await put(f.root, `${TEAM_STORAGE}/${team.id}/PROJECT_STATE.md`, "# Legacy state\n");
    await put(f.root, `${TEAM_STORAGE}/${team.id}/feed.jsonl`, `${JSON.stringify({
      seq: 1, deliveryId: "d1", threadId: "old", fromMemberId: "lead", fromAgentId: "agent-lead",
      toMemberId: "coder-a", toAgentId: "agent-coder-a", summary: "Old", body: "Old body", timestamp: 1,
    })}\n`);
    await put(f.root, `${SWARM_STORAGE}/${team.id}/PROJECT_STATE.md`, "# Swarm state\n");
    for (const memberId of ["lead", "coder-a", "coder-b"]) {
      f.addAgent({ id: `agent-${memberId}`, workspaceId: "wks", labels: teamLabels(team.id, memberId) });
    }

    const swarmStateDir = join(f.root, SWARM_STORAGE, team.id);
    const swarmPromptsDir = join(swarmStateDir, "prompts");

    const env = await ensureTeamStorage(f.root, team.id);
    expect(env).toEqual({ [TEAM_STATE_ENV]: swarmStateDir, [TEAM_PROMPTS_ENV]: swarmPromptsDir });

    const opened = await teamSessionEnvironment({ request: openRequest(f, team) }, f.ctx);
    expect(opened?.env).toMatchObject({ [TEAM_STATE_ENV]: swarmStateDir, [TEAM_PROMPTS_ENV]: swarmPromptsDir });

    const sent = await messenger(f, team).execute({ toMemberId: "coder-a", threadId: "swarm-wins", summary: "Swarm msg", body: "Body" }, toolContext(f));
    expect(sent.isError).toBeUndefined();
    expect((await readFeedLedger(f.root, team.id)).map(m => m.summary)).toEqual(["Swarm msg"]);
    expect(await readFile(join(f.root, `${TEAM_STORAGE}/${team.id}/PROJECT_STATE.md`), "utf8")).toBe("# Legacy state\n");
    expect(await readFile(join(f.root, `${TEAM_STORAGE}/${team.id}/feed.jsonl`), "utf8")).toContain("Old");
  });

  it("rejects a symlinked .agents/paseo-agent-swarm root", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const outside = await tempDir("swarm-outside-");
    await mkdir(join(f.root, ".agents"), { recursive: true });
    await symlink(outside, join(f.root, SWARM_STORAGE));
    await expect(ensureTeamStorage(f.root, "research")).rejects.toThrow("regular Project path");
    expect(await readdir(outside)).toEqual([]);
  });
});

describe("TASK-010 3. Runtime: swarm default, legacy update-in-place, runtime-local .gitignore", () => {
  it("writes new team runtime to .agents/.runtime/paseo-agent-swarm/<id>.json, leaves root .gitignore untouched, and self-ignores .agents/.runtime", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await put(f.root, ".gitignore", "dist/\n");

    await applyResearch({ workspaceId: "wks", team, bindings: { lead: "profile-1" } }, f.ctx);

    const swarmRuntimeFile = join(f.root, `${SWARM_RUNTIME}/${team.id}.json`);
    expect(existsSync(swarmRuntimeFile)).toBe(true);
    expect(existsSync(join(f.root, TEAM_RUNTIME))).toBe(false);
    expect(JSON.parse(await readFile(swarmRuntimeFile, "utf8")).bindings).toEqual({ lead: "profile-1" });

    expect(await readFile(join(f.root, ".gitignore"), "utf8")).toBe("dist/\n");
    expect(await readFile(join(f.root, ".agents/.runtime/.gitignore"), "utf8")).toBe("*\n");
  });

  it("reads and updates an existing legacy runtime file in place, preserves any legacy root .gitignore rule untouched, and self-ignores .agents/.runtime", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    const legacyRuntime = `${TEAM_RUNTIME}/${team.id}.json`;
    const rootGitignore = "/.agents/.runtime/paseo-agent-team/\n";
    await put(f.root, `${TEAMS_DIR}/research.yaml`, serializeTeamConfig("research.yaml", team));
    await put(f.root, legacyRuntime, JSON.stringify({ workspaceId: "wks", bindings: { lead: "legacy-profile" }, members: [] }, null, 2) + "\n");
    await put(f.root, ".gitignore", rootGitignore);

    const read = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(read.bindings).toEqual({ lead: "legacy-profile" });
    expect(read.teamIdEditable).toBe(false);

    await applyResearch({ workspaceId: "wks", team, bindings: { "coder-a": "profile-2" } }, f.ctx);
    expect(existsSync(join(f.root, `${SWARM_RUNTIME}/${team.id}.json`))).toBe(false);
    const updatedRuntime = JSON.parse(await readFile(join(f.root, legacyRuntime), "utf8"));
    expect(updatedRuntime.bindings).toEqual({ lead: "legacy-profile", "coder-a": "profile-2" });
    expect(updatedRuntime.members).toHaveLength(3);

    await resetResearchMember({ workspaceId: "wks", memberId: "coder-a" }, f.ctx);
    expect(existsSync(join(f.root, `${SWARM_RUNTIME}/${team.id}.json`))).toBe(false);

    await put(f.root, "incoming.yaml", serializeTeamConfig("incoming.yaml", {
      ...team,
      members: team.members.map(member => member.id === "coder-a" ? { ...member, launchSnapshot: { provider: "other", model: "alternative" } } : member),
    }));
    await loadResearch({ workspaceId: "wks", path: "incoming.yaml" }, f.ctx);
    expect(existsSync(join(f.root, `${SWARM_RUNTIME}/${team.id}.json`))).toBe(false);
    expect(JSON.parse(await readFile(join(f.root, legacyRuntime), "utf8")).bindings).toEqual({ lead: "legacy-profile" });

    expect(await readFile(join(f.root, ".gitignore"), "utf8")).toBe(rootGitignore);
    expect(await readFile(join(f.root, ".agents/.runtime/.gitignore"), "utf8")).toBe("*\n");
  });
});

describe("TASK-010 4. Guards and features across both roots", () => {
  const issuesOf = (team: ResearchTeam) => {
    const parsed = ResearchTeamSchema.safeParse(team);
    return parsed.success ? [] : parsed.error.issues;
  };

  it("cross-team storage guard accepts own id under either root and rejects another id under either root", () => {
    const ownBoth = teamFixture();
    ownBoth.id = "Raspi-Team";
    ownBoth.commonPromptFiles = [
      `${SWARM_STORAGE}/raspi-team/prompts/common.md`,
      `${TEAM_STORAGE}/RASPI-TEAM/prompts/legacy.md`,
      `${SWARM_STORAGE}/other/../raspi-team/prompts/norm.md`,
    ];
    ownBoth.recordFiles = [
      `${SWARM_STORAGE}/raspi-team/PROJECT_STATE.md`,
      `${TEAM_STORAGE}/raspi-team/notes.md`,
    ];
    expect(issuesOf(ownBoth)).toEqual([]);

    for (const foreignRoot of [SWARM_STORAGE, TEAM_STORAGE]) {
      for (const badId of ["sde-team", "raspi-team-extra", "raspi-team/../sde-team"]) {
        const badCommon = teamFixture();
        badCommon.id = "raspi-team";
        badCommon.commonPromptFiles = [`${foreignRoot}/${badId}/prompts/common.md`];
        expect(issuesOf(badCommon).map(issue => issue.path)).toEqual([["commonPromptFiles", 0]]);

        const badRole = teamFixture();
        badRole.id = "raspi-team";
        badRole.roles = badRole.roles.map((role, i) => i === 0 ? { ...role, promptFiles: [`${foreignRoot}/${badId}/prompts/role.md`] } : role);
        expect(issuesOf(badRole).map(issue => issue.path)).toEqual([["roles", 0, "promptFiles", 0]]);

        const badRecord = teamFixture();
        badRecord.id = "raspi-team";
        badRecord.recordFiles = [`${foreignRoot}/${badId}/PROJECT_STATE.md`];
        expect(issuesOf(badRecord).map(issue => issue.path)).toEqual([["recordFiles", 0]]);
      }
    }
  });

  it("rejects Workspace Load when retaining the saved ID turns incoming Swarm or legacy storage paths foreign", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const saved = { ...teamFixture(), id: "saved-team" };
    const savedFile = `${SWARMS_DIR}/research.yaml`;
    const initialDef = serializeTeamConfig(savedFile, saved);
    const initialRt = JSON.stringify({ workspaceId: "wks", bindings: { lead: "p1" }, members: [] });
    await put(f.root, savedFile, initialDef);
    await put(f.root, `${SWARM_RUNTIME}/saved-team.json`, initialRt);

    for (const root of [SWARM_STORAGE, TEAM_STORAGE]) {
      const incoming: ResearchTeam = {
        ...teamFixture(),
        id: "incoming-team",
        commonPromptFiles: [`${root}/incoming-team/prompts/common.md`],
      };
      await put(f.root, "incoming.yaml", serializeTeamConfig("incoming.yaml", incoming));
      await expect(loadResearch({ workspaceId: "wks", path: "incoming.yaml" }, f.ctx)).rejects.toThrow(/another swarm's storage/i);
      expect(await readFile(join(f.root, savedFile), "utf8")).toBe(initialDef);
      expect(await readFile(join(f.root, `${SWARM_RUNTIME}/saved-team.json`), "utf8")).toBe(initialRt);
    }
  });

  it("supports rename migration across both swarm and legacy storage roots", async () => {
    const swarmTemplate: ResearchTeam = {
      ...teamFixture(),
      id: "sde-team",
      commonPromptFiles: [`${SWARM_STORAGE}/sde-team/prompts/common.md`, `${SWARM_STORAGE}/other-team/prompts/keep.md`],
      roles: teamFixture().roles.map(role => ({ ...role, promptFiles: role.promptFiles.map(path => `${SWARM_STORAGE}/sde-team/${path}`) })),
      recordFiles: [`${SWARM_STORAGE}/sde-team/PROJECT_STATE.md`],
    };
    const draft = createTeamEditorDraft(swarmTemplate, {}, true, true);
    const renamed = renameEditorTeam(draft, "raspi-team");
    expect(renamed.commonPromptFiles).toEqual([
      `${SWARM_STORAGE}/raspi-team/prompts/common.md`,
      `${SWARM_STORAGE}/other-team/prompts/keep.md`,
    ]);
    expect(renamed.roles.map(role => role.promptFiles)).toEqual([
      [`${SWARM_STORAGE}/raspi-team/prompts/anchor.md`],
      [`${SWARM_STORAGE}/raspi-team/prompts/programmer.md`],
    ]);
    expect(renamed.recordFiles).toEqual([`${SWARM_STORAGE}/raspi-team/PROJECT_STATE.md`]);

    const f = await createServerFixture();
    fixtures.push(f);
    await put(f.root, `${SWARMS_DIR}/research.yaml`, serializeTeamConfig("research.yaml", { ...swarmTemplate, commonPromptFiles: [`${SWARM_STORAGE}/sde-team/prompts/common.md`] }));
    for (const name of ["common", "anchor", "programmer"]) {
      await put(f.root, `${SWARM_STORAGE}/sde-team/prompts/${name}.md`, `swarm ${name}`);
    }

    const applied = await applyResearch({
      workspaceId: "wks",
      team: {
        ...renamed,
        commonPromptFiles: [`${SWARM_STORAGE}/raspi-team/prompts/common.md`],
        roles: renamed.roles.map(({ rowKey: _r, promptSources: _p, ...role }) => role),
        members: renamed.members.map(({ rowKey: _r, roleRowKey: _rk, profileBinding: _b, saved: _s, ...member }) => member),
      },
      bindings: {},
    }, f.ctx);
    expect(applied.file).toBe(join(f.root, `${SWARMS_DIR}/research.yaml`));
    for (const name of ["common", "anchor", "programmer"]) {
      expect(await readFile(join(f.root, `${SWARM_STORAGE}/raspi-team/prompts/${name}.md`), "utf8")).toBe(`swarm ${name}`);
      expect(await readFile(join(f.root, `${SWARM_STORAGE}/sde-team/prompts/${name}.md`), "utf8")).toBe(`swarm ${name}`);
    }
    expect(existsSync(join(f.root, `${SWARM_RUNTIME}/raspi-team.json`))).toBe(true);
  });

  it("uses swarm destinations for new Git imports and preserves legacy storage/runtime when updating a legacy team", async () => {
    const repo = await tempDir("swarm-git-src-");
    await exec("git", ["init", "-q", "--template=", repo]);
    const remote = teamFixture();
    await put(repo, "swarm.yaml", "# Imported swarm\n" + serializeTeamConfig("swarm.yaml", remote));
    for (const path of ["prompts/common.md", "prompts/anchor.md", "prompts/programmer.md"]) {
      await put(repo, path, `Repo ${path}\n`);
    }
    await put(repo, "templates/PROJECT_STATE.md", "# Template state\n");
    await commitGit(repo);
    vi.mocked(fetchGitSnapshot).mockResolvedValue(await readGitSnapshot(join(repo, ".git"), "HEAD"));

    // Case A: brand-new Git import writes to .agents/swarms/ and .agents/paseo-agent-swarm/
    const fresh = await createServerFixture();
    fixtures.push(fresh);
    const fetchedFresh = await fetchResearchGit({ workspaceId: "wks", repository: "https://example.com/swarm.git", ref: "HEAD" }, fresh.ctx);
    expect(fetchedFresh.configFiles).toContain("swarm.yaml");
    const planFresh = await compareResearchGit({ workspaceId: "wks", sourceId: fetchedFresh.sourceId, configFile: "swarm.yaml" }, fresh.ctx);
    const importedFresh = await importResearchGit({
      workspaceId: "wks",
      planId: planFresh.planId,
      selected: planFresh.changes.map(change => change.id),
    }, fresh.ctx);
    expect(importedFresh.file).toBe(join(fresh.root, `${SWARMS_DIR}/research.yaml`));
    expect(existsSync(join(fresh.root, `${SWARM_STORAGE}/research/prompts/common.md`))).toBe(true);
    expect(existsSync(join(fresh.root, `${SWARM_STORAGE}/research/PROJECT_STATE.md`))).toBe(true);
    expect(existsSync(join(fresh.root, `${SWARM_STORAGE}/.gitignore`))).toBe(true);
    expect(existsSync(join(fresh.root, TEAMS_DIR))).toBe(false);
    expect(existsSync(join(fresh.root, TEAM_STORAGE))).toBe(false);

    // Case B: existing legacy team keeps .agents/team.yml, .agents/paseo-agent-team/<id>/, and .agents/.runtime/paseo-agent-team/<id>.json
    const legacy = await createServerFixture();
    fixtures.push(legacy);
    const local: ResearchTeam = {
      ...teamFixture(),
      commonPromptFiles: [`${TEAM_STORAGE}/research/prompts/common.md`],
      roles: teamFixture().roles.map(role => ({ ...role, promptFiles: role.promptFiles.map(path => `${TEAM_STORAGE}/research/${path}`) })),
      recordFiles: [`${TEAM_STORAGE}/research/PROJECT_STATE.md`],
    };
    await put(legacy.root, ".agents/team.yml", serializeTeamConfig("team.yml", local));
    for (const path of local.commonPromptFiles.concat(local.roles.flatMap(r => r.promptFiles))) {
      await put(legacy.root, path, "Old prompt\n");
    }
    await put(legacy.root, `${TEAM_STORAGE}/research/PROJECT_STATE.md`, "# Existing work\n");
    await put(legacy.root, `${TEAM_RUNTIME}/research.json`, JSON.stringify({
      workspaceId: "wks", bindings: { lead: "p1", "coder-a": "p2" }, members: [],
    }));
    const remoteUpdated: ResearchTeam = {
      ...remote,
      members: remote.members.map(m => m.id === "coder-a" ? { ...m, launchSnapshot: { provider: "other", model: "alternative" } } : m),
    };
    await put(repo, "swarm.yaml", serializeTeamConfig("swarm.yaml", remoteUpdated));
    await commitGit(repo);
    vi.mocked(fetchGitSnapshot).mockResolvedValue(await readGitSnapshot(join(repo, ".git"), "HEAD"));

    const fetchedLegacy = await fetchResearchGit({ workspaceId: "wks", repository: "https://example.com/swarm.git", ref: "HEAD" }, legacy.ctx);
    const planLegacy = await compareResearchGit({ workspaceId: "wks", sourceId: fetchedLegacy.sourceId, configFile: "swarm.yaml" }, legacy.ctx);
    const importedLegacy = await importResearchGit({
      workspaceId: "wks",
      planId: planLegacy.planId,
      selected: planLegacy.changes.map(change => change.id),
    }, legacy.ctx);
    expect(importedLegacy.file).toBe(join(legacy.root, ".agents/team.yml"));
    expect(await readFile(join(legacy.root, `${TEAM_STORAGE}/research/prompts/common.md`), "utf8")).toBe("Repo prompts/common.md\n");
    expect(await readFile(join(legacy.root, `${TEAM_STORAGE}/research/PROJECT_STATE.md`), "utf8")).toBe("# Existing work\n");
    expect(JSON.parse(await readFile(join(legacy.root, `${TEAM_RUNTIME}/research.json`), "utf8")).bindings).toEqual({ lead: "p1" });
    expect(existsSync(join(legacy.root, SWARMS_DIR))).toBe(false);
    expect(existsSync(join(legacy.root, SWARM_STORAGE))).toBe(false);
    expect(existsSync(join(legacy.root, SWARM_RUNTIME))).toBe(false);
  });

  it("delete and preview list and remove artifacts at every existing location for that id while leaving neighbours untouched", async () => {
    const setupBothRoots = async (defFile: string) => {
      const f = await createServerFixture();
      fixtures.push(f);
      const id = "raspi-team";
      const team: ResearchTeam = {
        ...teamFixture(),
        id,
        commonPromptFiles: [`${SWARM_STORAGE}/${id}/prompts/common.md`, `${TEAM_STORAGE}/${id}/prompts/legacy.md`],
        roles: teamFixture().roles.map(role => ({ ...role, promptFiles: [`${SWARM_STORAGE}/${id}/${role.promptFiles[0]}`] })),
        recordFiles: [`${SWARM_STORAGE}/${id}/PROJECT_STATE.md`, `${TEAM_STORAGE}/${id}/PROJECT_STATE.md`],
      };
      await put(f.root, defFile, serializeTeamConfig(defFile, team));
      await put(f.root, `${SWARM_RUNTIME}/${id}.json`, JSON.stringify({ workspaceId: "wks", bindings: {}, members: [] }));
      await put(f.root, `${TEAM_RUNTIME}/${id}.json`, JSON.stringify({ workspaceId: "wks", bindings: {}, members: [] }));
      await put(f.root, `${SWARM_STORAGE}/${id}/prompts/common.md`, "swarm prompt");
      await put(f.root, `${SWARM_STORAGE}/${id}/prompts/anchor.md`, "swarm anchor");
      await put(f.root, `${SWARM_STORAGE}/${id}/prompts/programmer.md`, "swarm programmer");
      await put(f.root, `${SWARM_STORAGE}/${id}/PROJECT_STATE.md`, "swarm state");
      await put(f.root, `${SWARM_STORAGE}/${id}/feed.jsonl`, '{"seq":1}\n');
      await put(f.root, `${TEAM_STORAGE}/${id}/prompts/legacy.md`, "legacy prompt");
      await put(f.root, `${TEAM_STORAGE}/${id}/PROJECT_STATE.md`, "legacy state");
      await put(f.root, `${TEAM_STORAGE}/${id}/notes.md`, "legacy notes");
      // Neighbours that must remain untouched
      await put(f.root, `${SWARM_STORAGE}/raspi-team-2/prompts/a.md`, "swarm prefix neighbour");
      await put(f.root, `${TEAM_STORAGE}/raspi-team-2/prompts/a.md`, "legacy prefix neighbour");
      await put(f.root, `${SWARM_STORAGE}/other/prompts/a.md`, "swarm other");
      await put(f.root, `${TEAM_STORAGE}/other/prompts/a.md`, "legacy other");
      await put(f.root, `${SWARM_RUNTIME}/other.json`, '{"workspaceId":"w2"}');
      await put(f.root, `${TEAM_RUNTIME}/other.json`, '{"workspaceId":"w2"}');
      await put(f.root, `${SWARM_STORAGE}/.gitignore`, "*\n");
      await put(f.root, `${TEAM_STORAGE}/.gitignore`, "*\n");
      return f;
    };

    const defFile = `${SWARMS_DIR}/research.yaml`;
    const keepF = await setupBothRoots(defFile);
    const preview = await previewTeamDelete({ projectId: "prj_1", file: defFile }, keepF.ctx);
    expect([...preview.configPaths].sort()).toEqual([
      `${TEAM_RUNTIME}/raspi-team.json`,
      `${SWARM_RUNTIME}/raspi-team.json`,
      `${TEAM_STORAGE}/raspi-team/prompts`,
      `${SWARM_STORAGE}/raspi-team/prompts`,
      defFile,
    ].sort());
    expect([...preview.recordPaths].sort()).toEqual([
      `${TEAM_STORAGE}/raspi-team/PROJECT_STATE.md`,
      `${TEAM_STORAGE}/raspi-team/notes.md`,
      `${SWARM_STORAGE}/raspi-team/PROJECT_STATE.md`,
      `${SWARM_STORAGE}/raspi-team/feed.jsonl`,
    ].sort());

    const keptResult = await deleteTeam({ projectId: "prj_1", file: defFile, keepRecords: true }, keepF.ctx);
    expect([...(keptResult.deletedPaths ?? [])].sort()).toEqual([...preview.configPaths].sort());
    expect([...(keptResult.keptRecordPaths ?? [])].sort()).toEqual([...preview.recordPaths].sort());
    for (const p of preview.configPaths) expect(existsSync(join(keepF.root, p))).toBe(false);
    for (const p of preview.recordPaths) expect(existsSync(join(keepF.root, p))).toBe(true);

    const dropF = await setupBothRoots(".agents/swarm.json");
    const dropResult = await deleteTeam({ projectId: "prj_1", file: ".agents/swarm.json", keepRecords: false }, dropF.ctx);
    expect(dropResult.keptRecordPaths).toEqual([]);
    expect(existsSync(join(dropF.root, ".agents/swarm.json"))).toBe(false);
    expect(existsSync(join(dropF.root, `${SWARM_RUNTIME}/raspi-team.json`))).toBe(false);
    expect(existsSync(join(dropF.root, `${TEAM_RUNTIME}/raspi-team.json`))).toBe(false);
    expect(existsSync(join(dropF.root, `${SWARM_STORAGE}/raspi-team`))).toBe(false);
    expect(existsSync(join(dropF.root, `${TEAM_STORAGE}/raspi-team`))).toBe(false);
    // Neighbours untouched
    expect(await readFile(join(dropF.root, `${SWARM_STORAGE}/raspi-team-2/prompts/a.md`), "utf8")).toBe("swarm prefix neighbour");
    expect(await readFile(join(dropF.root, `${TEAM_STORAGE}/raspi-team-2/prompts/a.md`), "utf8")).toBe("legacy prefix neighbour");
    expect(await readFile(join(dropF.root, `${SWARM_STORAGE}/other/prompts/a.md`), "utf8")).toBe("swarm other");
    expect(await readFile(join(dropF.root, `${TEAM_STORAGE}/other/prompts/a.md`), "utf8")).toBe("legacy other");
    expect(existsSync(join(dropF.root, `${SWARM_RUNTIME}/other.json`))).toBe(true);
    expect(existsSync(join(dropF.root, `${TEAM_RUNTIME}/other.json`))).toBe(true);
    expect(await readFile(join(dropF.root, `${SWARM_STORAGE}/.gitignore`), "utf8")).toBe("*\n");
    expect(await readFile(join(dropF.root, `${TEAM_STORAGE}/.gitignore`), "utf8")).toBe("*\n");
  });

  it("evaluates hasAppliedTeam and teamIdEditable across both swarm and legacy runtime files", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const saved: ResearchTeam = { ...teamFixture(), id: "sde-team" };
    await put(f.root, `${SWARMS_DIR}/research.yaml`, serializeTeamConfig("research.yaml", saved));

    expect((await readResearch({ workspaceId: "wks" }, f.ctx)).teamIdEditable).toBe(true);

    await put(f.root, `${SWARM_RUNTIME}/sde-team.json`, JSON.stringify({ workspaceId: "wks", bindings: {}, members: [] }));
    expect((await readResearch({ workspaceId: "wks" }, f.ctx)).teamIdEditable).toBe(false);
    await expect(applyResearch({ workspaceId: "wks", team: { ...saved, id: "raspi-team" }, bindings: {} }, f.ctx)).rejects.toThrow(/rename/i);

    await rm(join(f.root, `${SWARM_RUNTIME}/sde-team.json`));
    expect((await readResearch({ workspaceId: "wks" }, f.ctx)).teamIdEditable).toBe(true);

    await put(f.root, `${TEAM_RUNTIME}/sde-team.json`, JSON.stringify({ workspaceId: "wks", bindings: {}, members: [] }));
    expect((await readResearch({ workspaceId: "wks" }, f.ctx)).teamIdEditable).toBe(false);
    await expect(applyResearch({ workspaceId: "wks", team: { ...saved, id: "raspi-team" }, bindings: {} }, f.ctx)).rejects.toThrow(/rename/i);
  });
});

describe("TASK-010 5. Labels stay paseo-agent-team.* and legacy files are never moved", () => {
  it("keeps paseo-agent-team.* labels and leaves existing legacy artifacts in place", async () => {
    expect(TEAM_LABEL).toBe("paseo-agent-team.team");
    expect(MEMBER_LABEL).toBe("paseo-agent-team.member");
    expect(CONFIG_LABEL).toBe("paseo-agent-team.config");

    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    const def = `${TEAMS_DIR}/research.yaml`;
    const rt = `${TEAM_RUNTIME}/${team.id}.json`;
    const state = `${TEAM_STORAGE}/${team.id}/PROJECT_STATE.md`;
    await put(f.root, def, serializeTeamConfig(def, team));
    await put(f.root, rt, JSON.stringify({ workspaceId: "wks", bindings: {}, members: [] }));
    await put(f.root, state, "# Legacy state\n");

    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(existsSync(join(f.root, def))).toBe(true);
    expect(existsSync(join(f.root, rt))).toBe(true);
    expect(existsSync(join(f.root, state))).toBe(true);
    expect(existsSync(join(f.root, SWARMS_DIR))).toBe(false);
    expect(existsSync(join(f.root, SWARM_STORAGE))).toBe(false);
    expect(existsSync(join(f.root, SWARM_RUNTIME))).toBe(false);
  });
});

describe("TASK-010 6. UI hint text shows the swarm path in all 4 languages", () => {
  it.each([
    ["en", en],
    ["ko", ko],
    ["ja", ja],
    ["zh", zh],
  ])("uses .agents/paseo-agent-swarm/<teamId>/prompts/ in %s hints with no legacy path left", (_lang, messages) => {
    expect(messages.research.promptHint).toContain(".agents/paseo-agent-swarm/<teamId>/prompts/");
    expect(messages.research.git.sourceHint).toContain(".agents/paseo-agent-swarm/<teamId>/prompts/");
    expect(JSON.stringify(messages)).not.toContain(".agents/paseo-agent-team");
  });
});
