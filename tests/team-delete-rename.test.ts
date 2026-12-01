import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch } from "../server/research-team";
import { parseTeamConfig } from "../server/team-config";
import { deleteTeam, reconnectTeam } from "../server/team-directory";
import { MEMBER_LABEL, runtimeFile, TEAM_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, teamLabels, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

/** A team applied in the "research" Workspace, so its runtime file records that workspaceId. */
async function applied() {
  const f = await createServerFixture();
  fixtures.push(f);
  const team = teamFixture();
  const { file } = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  return { f, team, file: relative(f.root, file) };
}

/** Sessions of this team in this Project's Workspaces, i.e. what a delete must leave none of. */
const orphaned = (f: ServerFixture, teamId: string) => {
  const projectWorkspaces = new Set(f.workspaces.filter(workspace => workspace.projectId === "prj_1").map(workspace => workspace.id));
  return f.agents.filter(agent => !agent.archivedAt && agent.labels[TEAM_LABEL] === teamId && !!agent.labels[MEMBER_LABEL] && !!agent.workspaceId && projectWorkspaces.has(agent.workspaceId));
};

describe("#2 deleteTeam archives member sessions after the Workspace was renamed", () => {
  it("finds sessions through the runtime workspaceId and leaves no orphans", async () => {
    const { f, team, file } = await applied();
    expect(JSON.parse(await readFile(join(f.root, runtimeFile(team.id)), "utf8")).workspaceId).toBe("wks");
    f.workspaces.find(workspace => workspace.id === "wks")!.title = "Renamed";
    // Sessions the team must not touch: other team, other project, no member label, already archived.
    f.addAgent({ id: "other-team", workspaceId: "wks", labels: teamLabels("other-team", "lead") });
    await f.addProject("prj_2");
    f.addWorkspace({ id: "wks_foreign", projectId: "prj_2", title: "Renamed" });
    f.addAgent({ id: "foreign", workspaceId: "wks_foreign", labels: teamLabels(team.id, "lead") });
    f.addAgent({ id: "no-member-label", workspaceId: "wks", labels: { [TEAM_LABEL]: team.id } });
    f.addAgent({ id: "already-archived", workspaceId: "wks", labels: teamLabels(team.id, "lead"), archivedAt: "earlier" });

    const result = await deleteTeam({ projectId: "prj_1", file }, f.ctx);

    expect(result.archived).toBe(3);
    expect(result.failures).toEqual([]);
    expect(result.fileFailures).toEqual([]);
    expect(result.files).toEqual([file]);
    expect(existsSync(join(f.root, file))).toBe(false);
    expect(existsSync(join(f.root, runtimeFile(team.id)))).toBe(false);
    expect(orphaned(f, team.id)).toEqual([]);
    expect(f.agents.find(agent => agent.id === "other-team")!.archivedAt).toBeNull();
    expect(f.agents.find(agent => agent.id === "foreign")!.archivedAt).toBeNull();
    expect(f.agents.find(agent => agent.id === "no-member-label")!.archivedAt).toBeNull();
    expect(f.agents.find(agent => agent.id === "already-archived")!.archivedAt).toBe("earlier");
  });

  it("keeps the definition and runtime file when archiving a member session fails", async () => {
    const { f, team, file } = await applied();
    f.workspaces.find(workspace => workspace.id === "wks")!.title = "Renamed";
    f.failArchiveFor("agent-2");

    const failed = await deleteTeam({ projectId: "prj_1", file }, f.ctx);

    expect(failed.files).toEqual([]);
    expect(failed.archived).toBe(2);
    expect(failed.failures).toHaveLength(1);
    expect(existsSync(join(f.root, file))).toBe(true);
    expect(existsSync(join(f.root, runtimeFile(team.id)))).toBe(true);

    const retried = await deleteTeam({ projectId: "prj_1", file }, f.ctx);
    expect(retried.failures).toEqual([]);
    expect(retried.files).toEqual([file]);
    expect(orphaned(f, team.id)).toEqual([]);
  });
});

describe("#2 reconnectTeam requires the Project checkout", () => {
  it("reconnects to a renamed Workspace in the same checkout", async () => {
    const { f, file } = await applied();
    f.addWorkspace({ id: "wks_renamed", projectId: "prj_1", title: "Renamed" });

    expect(await reconnectTeam({ projectId: "prj_1", file, workspaceId: "wks_renamed" }, f.ctx)).toEqual({ ok: true, files: [file] });
    expect(parseTeamConfig(file, await readFile(join(f.root, file), "utf8"))).toMatchObject({ workspace: "Renamed" });
  });

  it("rejects a Workspace in another checkout root and keeps the file", async () => {
    const { f, file } = await applied();
    const elsewhere = await f.addProject("prj_2");
    f.addWorkspace({ id: "wks_worktree", projectId: "prj_1", title: "Renamed", directory: elsewhere });
    const before = await readFile(join(f.root, file), "utf8");

    const result = await reconnectTeam({ projectId: "prj_1", file, workspaceId: "wks_worktree" }, f.ctx);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected reconnect to be rejected");
    expect(result.errors).not.toEqual([]);
    expect(await readFile(join(f.root, file), "utf8")).toBe(before);
  });
});
