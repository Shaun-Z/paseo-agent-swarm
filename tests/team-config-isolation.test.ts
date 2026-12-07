import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch } from "../server/research-team";
import { deleteTeam, projectTeams, reconnectTeam, restoreTeam } from "../server/team-directory";
import { teamSessionEnvironment, ensureTeamStorage } from "../server/team-environment";
import { serializeTeamConfig } from "../server/team-config";
import { createTeamSendMessageTool } from "../server/team-messenger";
import { type ResearchTeam } from "../shared/research-team";
import { TEAM_PROMPTS_ENV, TEAM_STATE_ENV, TEAM_STORAGE_ROOT, teamFeedFile, teamProjectState, teamPromptsDirectory } from "../shared/team-storage";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, teamLabels, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

const HEALTHY = ".agents/teams/research.yaml";
const BROKEN = ".agents/teams/broken.yaml";
const INCOMPLETE = ".agents/teams/incomplete.yaml";

async function writeTeam(fixture: ServerFixture, file: string, team: ResearchTeam) {
  await mkdir(join(fixture.root, dirname(file)), { recursive: true });
  await writeFile(join(fixture.root, file), serializeTeamConfig(file, team), "utf8");
}
/** Two kinds of unrelated config error: unparseable YAML and a parseable but invalid definition. */
async function writeUnrelatedErrors(fixture: ServerFixture) {
  await writeFile(join(fixture.root, BROKEN), "id: [\n", "utf8");
  await writeFile(join(fixture.root, INCOMPLETE), "version: 2\nid: incomplete\nworkspace: incomplete\nroles: []\nmembers: []\n", "utf8");
}
function setup({ agents = true } = {}) {
  return createServerFixture().then(fixture => {
    fixtures.push(fixture);
    const team = teamFixture();
    return writeTeam(fixture, HEALTHY, team).then(() => {
      if (agents) for (const memberId of ["lead", "coder-a", "coder-b"]) fixture.addAgent({ id: `agent-${memberId}`, workspaceId: "wks", labels: teamLabels(team.id, memberId) });
      return { f: fixture, team };
    });
  });
}
function openRequest(fixture: ServerFixture, team: ResearchTeam, memberId = "lead"): PluginSessionOpenRequest {
  return {
    agentId: `agent-${memberId}`, workspaceId: "wks", cwd: fixture.root, provider: "test",
    purpose: "interactive", reason: "resume", title: memberId, background: false,
    labels: teamLabels(team.id, memberId), metadata: {}, tools: [], mcpServers: {},
    env: { PATH: "/existing/path", USER_MARKER: "unchanged", [TEAM_STATE_ENV]: "stale-location" },
  };
}
function messenger(fixture: ServerFixture, team: ResearchTeam) {
  return createTeamSendMessageTool({
    projectRoot: fixture.root, projectId: "prj_1", projectName: "Demo", workspaceId: "wks",
    teamId: team.id, senderMemberId: "lead", senderAgentId: "agent-lead",
    paseo: fixture.ctx.paseo, ensureStorage: ensureTeamStorage,
  });
}
const toolContext = (fixture: ServerFixture) => ({
  agent: { id: "agent-lead", workspaceId: "wks", parentAgentId: null, provider: "test", cwd: fixture.root, title: "Lead", background: false, metadata: {} },
  paseo: fixture.ctx.paseo, signal: new AbortController().signal,
});
const message = { toMemberId: "coder-a", threadId: "isolated-config", summary: "Deliver", body: "Body text" };

describe("#1 an unrelated broken team file does not affect a healthy team", () => {
  it("still injects env, messenger tool and prompt through the session-open hook", async () => {
    const { f, team } = await setup();
    await writeUnrelatedErrors(f);
    // The files really are broken, and each error is attributed to its own file.
    const errors = (await projectTeams({ id: "prj_1", name: "Demo", root: f.root })).errors;
    expect(errors.some(error => error.includes(BROKEN))).toBe(true);
    expect(errors.some(error => error.includes(INCOMPLETE))).toBe(true);
    expect(errors.some(error => error.includes(HEALTHY))).toBe(false);

    const result = await teamSessionEnvironment({ request: openRequest(f, team) }, f.ctx);

    expect(result).toBeDefined();
    expect(result?.env).toMatchObject({ PATH: "/existing/path", USER_MARKER: "unchanged", [TEAM_STATE_ENV]: join(f.root, TEAM_STORAGE_ROOT, team.id), [TEAM_PROMPTS_ENV]: join(f.root, teamPromptsDirectory(team.id)) });
    expect(result?.env?.[TEAM_STATE_ENV]).not.toBe("stale-location");
    expect(result?.tools?.map(tool => tool.name)).toContain("team_send_message");
    expect(result?.appendSystemPrompt?.join("\n")).toContain("Structured swarm messaging");
    expect(existsSync(join(f.root, teamProjectState(team.id)))).toBe(true);
    expect(await readFile(join(f.root, BROKEN), "utf8")).toBe("id: [\n");
  });

  it("still delivers team_send_message", async () => {
    const { f, team } = await setup();
    await writeUnrelatedErrors(f);

    const result = await messenger(f, team).execute(message, toolContext(f));

    expect(result.isError).toBeUndefined();
    expect(f.sends).toHaveLength(1);
    expect(f.sends[0]?.agentId).toBe("agent-coder-a");
    expect(f.sends[0]?.options).toMatchObject({ sourceAgentId: "agent-lead", activeTurnBehavior: "queue" });
    expect(await readFile(join(f.root, teamFeedFile(team.id)), "utf8")).toContain('"seq":1');
  });

  it("still deletes, restores and reconnects the healthy team file", async () => {
    const deleting = await setup();
    await writeUnrelatedErrors(deleting.f);
    const deleted = await deleteTeam({ projectId: "prj_1", file: HEALTHY }, deleting.f.ctx);
    expect(deleted).toMatchObject({ files: [HEALTHY], archived: 3, failures: [], fileFailures: [] });
    expect(existsSync(join(deleting.f.root, HEALTHY))).toBe(false);

    const restoring = await setup({ agents: false });
    await writeUnrelatedErrors(restoring.f);
    await expect(restoreTeam({ projectId: "prj_1", file: HEALTHY }, restoring.f.ctx)).resolves.toMatchObject({ workspaceId: "wks" });
    expect(restoring.f.creates).toHaveLength(3);

    const reconnecting = await setup();
    await writeUnrelatedErrors(reconnecting.f);
    reconnecting.f.workspaces.find(workspace => workspace.id === "wks")!.title = "Renamed";
    await expect(reconnectTeam({ projectId: "prj_1", file: HEALTHY, workspaceId: "wks" }, reconnecting.f.ctx)).resolves.toEqual({ ok: true, files: [HEALTHY] });
  });
});

describe("#1 the session-open hook never throws because of config errors", () => {
  it("returns without injection when the member's own team file cannot be parsed", async () => {
    const { f, team } = await setup();
    await writeFile(join(f.root, HEALTHY), "id: [\n", "utf8");

    await expect(teamSessionEnvironment({ request: openRequest(f, team) }, f.ctx)).resolves.toBeUndefined();

    expect(existsSync(join(f.root, TEAM_STORAGE_ROOT))).toBe(false);
  });

  it("returns without injection when the member's own team file is invalid", async () => {
    const { f, team } = await setup();
    await writeFile(join(f.root, HEALTHY), "version: 2\nid: research\nworkspace: research\nroles: []\nmembers: []\n", "utf8");

    await expect(teamSessionEnvironment({ request: openRequest(f, team) }, f.ctx)).resolves.toBeUndefined();
    expect(existsSync(join(f.root, TEAM_STORAGE_ROOT))).toBe(false);
  });

  it("reports isError instead of delivering when its own team file is broken", async () => {
    const { f, team } = await setup();
    await writeFile(join(f.root, HEALTHY), "id: [\n", "utf8");

    const result = await messenger(f, team).execute(message, toolContext(f));

    expect(result.isError).toBe(true);
    expect(result.text).toContain("research");
    expect(f.sends).toEqual([]);
    expect(existsSync(join(f.root, teamFeedFile(team.id)))).toBe(false);
  });
});

describe("#1 duplicate coverage involving the target team still blocks", () => {
  it("blocks the healthy team when another file repeats its Team ID", async () => {
    const { f, team } = await setup();
    await writeTeam(f, ".agents/teams/other.yaml", { ...team, workspace: "other" });

    await expect(teamSessionEnvironment({ request: openRequest(f, team) }, f.ctx)).resolves.toBeUndefined();
    expect((await messenger(f, team).execute(message, toolContext(f))).isError).toBe(true);
    await expect(deleteTeam({ projectId: "prj_1", file: HEALTHY }, f.ctx)).rejects.toThrow(/duplicate swarm ID/i);
    await expect(restoreTeam({ projectId: "prj_1", file: HEALTHY }, f.ctx)).rejects.toThrow(/duplicate swarm ID/i);
    expect((await reconnectTeam({ projectId: "prj_1", file: HEALTHY, workspaceId: "wks" }, f.ctx)).ok).toBe(false);
    expect(existsSync(join(f.root, HEALTHY))).toBe(true);
  });

  it("blocks the healthy team when another file repeats its workspace", async () => {
    const { f, team } = await setup();
    await writeTeam(f, ".agents/teams/other.yaml", { ...team, id: "other" });

    await expect(teamSessionEnvironment({ request: openRequest(f, team) }, f.ctx)).resolves.toBeUndefined();
    expect((await messenger(f, team).execute(message, toolContext(f))).isError).toBe(true);
    await expect(deleteTeam({ projectId: "prj_1", file: HEALTHY }, f.ctx)).rejects.toThrow(/workspace/i);
    await expect(restoreTeam({ projectId: "prj_1", file: HEALTHY }, f.ctx)).rejects.toThrow(/workspace/i);
    expect((await reconnectTeam({ projectId: "prj_1", file: HEALTHY, workspaceId: "wks" }, f.ctx)).ok).toBe(false);
    expect(existsSync(join(f.root, HEALTHY))).toBe(true);
  });

  it("still applies the healthy team through a Workspace target", async () => {
    const { f, team } = await setup({ agents: false });
    await writeUnrelatedErrors(f);
    await expect(applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx)).resolves.toMatchObject({ workspaceId: "wks" });
    expect(f.creates).toHaveLength(3);
  });

  it("rejects creating a new team beside unrelated broken files, naming them and writing nothing", async () => {
    const { f } = await setup({ agents: false });
    await writeUnrelatedErrors(f);
    f.addWorkspace({ id: "wks_free", projectId: "prj_1", title: "free" });

    const failure = await applyResearch({ workspaceId: "wks_free", team: { ...teamFixture(), id: "freeteam", workspace: "free" }, bindings: {} }, f.ctx).then(() => null, (error: Error) => error);

    // A broken file may hide the same Team ID or Workspace, so uniqueness cannot be proven: fail closed and name it.
    expect(failure).toBeInstanceOf(Error);
    expect(failure?.message).toContain(BROKEN);
    expect(failure?.message).toContain(INCOMPLETE);
    expect(await readdir(join(f.root, ".agents/teams"))).toEqual(["broken.yaml", "incomplete.yaml", "research.yaml"]);
    expect(existsSync(join(f.root, ".agents/.runtime/paseo-agent-team"))).toBe(false);
    expect(existsSync(join(f.root, ".gitignore"))).toBe(false);
    expect(f.creates).toEqual([]);
  });
});
