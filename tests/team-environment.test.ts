import type { PluginHookContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureTeamStorage, teamSessionEnvironment } from "../server/team-environment";
import { ResearchTeamSchema, MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { PROJECT_STATE_TEMPLATE, TEAM_STORAGE_ROOT, teamProjectState, teamPromptsDirectory } from "../shared/team-storage";
import { serializeTeamConfig } from "../server/team-config";
import { teamFixture } from "./fixtures/research";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo team env "))); roots.push(root);
  const team = teamFixture();
  await mkdir(join(root, ".agents"));
  await writeFile(join(root, ".agents/team.yaml"), serializeTeamConfig("team.yaml", team));
  const workspace = { id: "w", projectId: "p", projectRootPath: root, workspaceDirectory: root, projectDisplayName: "P", name: team.workspace };
  const agent = { id: "a", workspaceId: "w", archivedAt: null, labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "coder-a" } };
  const refresh = vi.fn(async () => ({ agent }));
  const context = { paseo: { agents: { ref: () => ({ refresh }) }, workspaces: { ref: () => ({ refresh: async () => workspace }) } }, signal: new AbortController().signal } as unknown as PluginHookContext;
  const request: PluginSessionOpenRequest = {
    agentId: "a",
    workspaceId: "w",
    cwd: root,
    provider: "codex",
    purpose: "interactive",
    reason: "resume",
    title: "Coder A",
    background: false,
    labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "coder-a" },
    metadata: {},
    tools: [],
    mcpServers: {},
    env: { PATH: "/existing/path", USER_MARKER: "unchanged", PASEO_TEAM_STATE_DIR: "old-location" },
  };
  return { root, team, agent, workspace, refresh, context, request };
}

describe("team environment storage contract", () => {
  it("initializes from the Project template without modifying it and preserves an arbitrarily growing working record", async () => {
    const { root, team } = await fixture();
    await mkdir(join(root, "templates"));
    await writeFile(join(root, PROJECT_STATE_TEMPLATE), "# Provided state template\n");
    const env = await ensureTeamStorage(root, team.id);
    expect(env).toEqual({ PASEO_TEAM_STATE_DIR: join(root, TEAM_STORAGE_ROOT, team.id), PASEO_TEAM_PROMPTS_DIR: join(root, teamPromptsDirectory(team.id)) });
    expect(await readFile(join(env.PASEO_TEAM_STATE_DIR, "PROJECT_STATE.md"), "utf8")).toBe("# Provided state template\n");
    expect(await readFile(join(root, PROJECT_STATE_TEMPLATE), "utf8")).toBe("# Provided state template\n");
    const progress = "Private progress\n".repeat(60_000);
    await writeFile(join(root, teamProjectState(team.id)), progress);
    await writeFile(join(root, PROJECT_STATE_TEMPLATE), "# A newer template\n");
    await ensureTeamStorage(root, team.id);
    expect(await readFile(join(root, teamProjectState(team.id)), "utf8")).toBe(progress);
  });

  it("exports absolute paths, messenger tool and launch instructions on reopen while preserving the rest", async () => {
    const f = await fixture();
    const result = await teamSessionEnvironment({ request: f.request }, f.context);
    expect(result?.env).toMatchObject({ PATH: "/existing/path", USER_MARKER: "unchanged", PASEO_TEAM_STATE_DIR: join(f.root, TEAM_STORAGE_ROOT, f.team.id), PASEO_TEAM_PROMPTS_DIR: join(f.root, teamPromptsDirectory(f.team.id)) });
    expect(result?.env.PASEO_TEAM_STATE_DIR).not.toBe(f.request.env.PASEO_TEAM_STATE_DIR);
    expect(result?.cwd).toBe(f.request.cwd);
    expect(result?.tools.map(tool => tool.name)).toContain("team_send_message");
    expect(result?.appendSystemPrompt?.join("\n")).toContain("team_send_message");
    expect(await readFile(join(f.root, teamProjectState(f.team.id)), "utf8")).toContain("# Project State");
    const other = await ensureTeamStorage(f.root, "another-team");
    expect(other.PASEO_TEAM_STATE_DIR).not.toBe(result?.env.PASEO_TEAM_STATE_DIR);
  });

  it("does not touch storage when reading history or opening a non-team session", async () => {
    const f = await fixture();
    expect(await teamSessionEnvironment({ request: { ...f.request, purpose: "history" } }, f.context)).toBeUndefined();
    expect(f.refresh).not.toHaveBeenCalled();
    delete (f.agent.labels as Record<string, string>)[TEAM_LABEL];
    expect(await teamSessionEnvironment({ request: f.request }, f.context)).toBeUndefined();
    expect(await readdir(f.root)).toEqual([".agents"]);
    expect(await readdir(join(f.root, ".agents"))).toEqual(["team.yaml"]);
  });

  it("does not inject into removed members or a different Workspace", async () => {
    const f = await fixture();
    f.agent.labels[MEMBER_LABEL] = "removed-member";
    expect(await teamSessionEnvironment({ request: f.request }, f.context)).toBeUndefined();
    f.agent.labels[MEMBER_LABEL] = "coder-a"; f.workspace.name = "Another Workspace";
    expect(await teamSessionEnvironment({ request: f.request }, f.context)).toBeUndefined();
    f.workspace.name = f.team.workspace;
    (f.workspace as { workspaceDirectory?: string }).workspaceDirectory = undefined;
    expect(await teamSessionEnvironment({ request: f.request }, f.context)).toBeUndefined();
  });

  it("rejects symlinked storage rather than creating state outside the Project", async () => {
    const f = await fixture(), outside = await realpath(await mkdtemp(join(tmpdir(), "paseo-outside-"))); roots.push(outside);
    await symlink(outside, join(f.root, TEAM_STORAGE_ROOT));
    await expect(ensureTeamStorage(f.root, f.team.id)).rejects.toThrow("regular Project path");
    expect(await readdir(outside)).toEqual([]);
  });

  it("does not accept PROJECT_STATE as a supplemental system prompt", () => {
    const team = teamFixture(); team.commonPromptFiles = ["templates/PROJECT_STATE.md"];
    expect(ResearchTeamSchema.safeParse(team).success).toBe(false);
  });
});
