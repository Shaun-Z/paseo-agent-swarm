import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, exportResearch, loadResearch, resetResearchMember } from "../server/research-team";
import { parseTeamConfig, serializeTeamConfig } from "../server/team-config";
import { deleteTeam, reconnectTeam, restoreTeam } from "../server/team-directory";
import { createTeamSendMessageTool, drainTeamQueue, registerConcurrencyHooks, setTeamConcurrency } from "../server/team-messenger";
import { ensureTeamStorage } from "../server/team-environment";
import { TEAM_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";
import { flush, track } from "./fixtures/async";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

const FILE = ".agents/swarms/research.yaml";
const LEGACY_FILE = ".agents/teams/research.yaml";

async function setup() {
  const f = await createServerFixture();
  fixtures.push(f);
  return { f, team: teamFixture() };
}

/**
 * One Project, whose Workspace refreshes report a symlinked root while projects.list
 * reports the canonical root. Both must take the same Project write lock.
 */
async function aliasWorkspace(f: ServerFixture) {
  const alias = join(f.root, "project-alias");
  await symlink(f.root, alias);
  f.workspaces.find(workspace => workspace.id === "wks")!.title = "original";
  f.addWorkspace({ id: "wks_alias", projectId: "prj_1", title: "research", rootPath: alias, directory: alias });
}

/** Start an Apply and hold it inside its Project write, after read+validate. */
async function holdApply(f: ServerFixture, team = teamFixture(), target: { workspaceId: string } | { projectId: string } = { workspaceId: "wks" }) {
  const gate = f.hold("providersSnapshot");
  const applying = track(applyResearch({ ...target, team, bindings: {} }, f.ctx));
  // The Apply is parked inside its Project write, so the lock is definitely held.
  await gate.reached;
  expect(applying.state.done).toBe(false);
  return { gate, applying };
}

describe("#1/#2 the Project write lock covers every writer", () => {
  it("serialises an Apply through a symlinked root and a delete through the canonical root", async () => {
    const { f, team } = await setup();
    await aliasWorkspace(f);
    const { gate, applying } = await holdApply(f, team, { workspaceId: "wks_alias" });

    const deleting = track(deleteTeam({ projectId: "prj_1", file: FILE }, f.ctx));
    await flush();
    // The definition only exists once the held Apply writes it, so delete must read after it.
    expect(deleting.state.done).toBe(false);

    gate.release();
    await applying.promise;
    await expect(deleting.promise).resolves.toMatchObject({ files: [FILE], archived: 3, failures: [], fileFailures: [] });
    expect(existsSync(join(f.root, FILE))).toBe(false);
    expect(f.agents.filter(agent => !agent.archivedAt && agent.labels[TEAM_LABEL] === team.id)).toEqual([]);
  }, 15000);

  it("serialises an Apply and delete for an existing legacy team file", async () => {
    const { f, team } = await setup();
    await mkdir(join(f.root, ".agents/teams"), { recursive: true });
    await writeFile(join(f.root, LEGACY_FILE), serializeTeamConfig("research.yaml", team), "utf8");
    await aliasWorkspace(f);
    const { gate, applying } = await holdApply(f, team, { workspaceId: "wks_alias" });

    const deleting = track(deleteTeam({ projectId: "prj_1", file: LEGACY_FILE }, f.ctx));
    await flush();
    expect(deleting.state.done).toBe(false);

    gate.release();
    await applying.promise;
    await expect(deleting.promise).resolves.toMatchObject({ files: [LEGACY_FILE], archived: 3, failures: [], fileFailures: [] });
    expect(existsSync(join(f.root, LEGACY_FILE))).toBe(false);
  }, 15000);

  it("serialises reconnectTeam on the canonical root behind an Apply through the symlinked root", async () => {
    const { f, team } = await setup();
    await aliasWorkspace(f);
    f.addWorkspace({ id: "wks_renamed", projectId: "prj_1", title: "Renamed" });
    const { gate, applying } = await holdApply(f, team, { workspaceId: "wks_alias" });

    const reconnecting = track(reconnectTeam({ projectId: "prj_1", file: FILE, workspaceId: "wks_renamed" }, f.ctx));
    await flush();
    expect(reconnecting.state.done).toBe(false);

    gate.release();
    await applying.promise;
    await expect(reconnecting.promise).resolves.toEqual({ ok: true, files: [FILE] });
    expect(parseTeamConfig(FILE, await readFile(join(f.root, FILE), "utf8"))).toMatchObject({ workspace: "Renamed" });
    expect(f.creates).toHaveLength(3);
  }, 15000);

  it("serialises restoreTeam behind a held Apply without deadlocking", async () => {
    const { f, team } = await setup();
    await aliasWorkspace(f);
    const { gate, applying } = await holdApply(f, team, { workspaceId: "wks_alias" });

    const restoring = track(restoreTeam({ projectId: "prj_1", file: FILE }, f.ctx));
    await flush();
    expect(restoring.state.done).toBe(false);

    gate.release();
    await applying.promise;
    await expect(restoring.promise).resolves.toMatchObject({ workspaceId: "wks_alias" });
    // Restore reuses the three sessions the Apply created instead of duplicating them.
    expect(f.creates).toHaveLength(3);
  }, 15000);

  it("serialises a member reset behind an Apply", async () => {
    const { f, team } = await setup();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    const { gate, applying } = await holdApply(f, team);

    const resetting = track(resetResearchMember({ workspaceId: "wks", memberId: "lead" }, f.ctx));
    await flush();
    expect(resetting.state.done).toBe(false);

    gate.release();
    await applying.promise;
    await expect(resetting.promise).resolves.toMatchObject({ agentId: "agent-4" });
  }, 15000);

  it("serialises loadResearch through the symlinked root behind an Apply on the canonical root", async () => {
    const { f, team } = await setup();
    await aliasWorkspace(f);
    await writeFile(join(f.root, "portable.yaml"), serializeTeamConfig("portable.yaml", { ...team, goal: "From load" }), "utf8");
    const { gate, applying } = await holdApply(f, team, { projectId: "prj_1" });

    const loading = track(loadResearch({ workspaceId: "wks_alias", path: "portable.yaml" }, f.ctx));
    await flush();
    expect(loading.state.done).toBe(false);

    gate.release();
    await applying.promise;
    const loaded = await loading.promise;
    // The Workspace reports the symlinked spelling; identity is the resolved path.
    expect(await realpath(loaded.file)).toBe(join(f.root, FILE));
    // Load ran last, so its definition is the one left on disk.
    expect((parseTeamConfig(FILE, await readFile(join(f.root, FILE), "utf8")) as { goal?: string }).goal).toBe("From load");
  }, 15000);

  it("serialises an export through the symlinked root behind an Apply", async () => {
    const { f, team } = await setup();
    await aliasWorkspace(f);
    const { gate, applying } = await holdApply(f, team, { projectId: "prj_1" });

    const exporting = track(exportResearch({ workspaceId: "wks_alias", path: "exports/team.yaml", overwrite: false }, f.ctx));
    await flush();
    // Nothing is saved yet: export must wait for the Apply instead of reporting an empty definition.
    expect(exporting.state.done).toBe(false);

    gate.release();
    await applying.promise;
    const exported = await exporting.promise;
    expect(existsSync(exported.file)).toBe(true);
    expect(parseTeamConfig("team.yaml", await readFile(exported.file, "utf8"))).toMatchObject({ id: team.id, workspace: "research" });
  }, 15000);
});

describe("#5 team messaging keeps its own lock", () => {
  it("delivers team_send_message while a Project write is held", async () => {
    const { f, team } = await setup();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    const { gate, applying } = await holdApply(f, team);

    const tool = createTeamSendMessageTool({
      projectRoot: f.root, projectId: "prj_1", projectName: "Demo", workspaceId: "wks",
      teamId: team.id, senderMemberId: "lead", senderAgentId: "agent-1",
      paseo: f.ctx.paseo, ensureStorage: ensureTeamStorage,
    });
    const context = {
      agent: { id: "agent-1", workspaceId: "wks", parentAgentId: null, provider: "test", cwd: f.root, title: "Lead", background: false, metadata: {} },
      paseo: f.ctx.paseo, signal: new AbortController().signal,
    };
    const message = await tool.execute({ toMemberId: "coder-a", threadId: "lock-separation", summary: "Send", body: "Body" }, context);

    expect(message.isError).toBeUndefined();
    expect(f.sends).toHaveLength(1);
    expect(f.sends[0]?.agentId).toBe("agent-2");
    // The Project write is still held: messaging finished without waiting for it.
    expect(applying.state.done).toBe(false);

    gate.release();
    await applying.promise;
  }, 15000);

  it("queues and drains a capped team message while Apply holds the Project write lock", async () => {
    const { f, team } = await setup();
    const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    const stop = registerConcurrencyHooks({ addHook() {}, notifications: {} } as never);
    await setTeamConcurrency({ workspaceId: "wks", policy: { perProvider: { test: 1 } } }, f.ctx);
    const { gate, applying } = await holdApply(f, team);
    try {
      const lead = f.agents.find(agent => agent.id === applied.orchestratorAgentId)!;
      lead.status = "running";
      const scope = { root: f.root, projectId: "prj_1", workspaceId: "wks", teamId: team.id };
      const tool = createTeamSendMessageTool({ ...scope, projectRoot: f.root, projectName: "Demo",
        senderMemberId: "lead", senderAgentId: lead.id, paseo: f.ctx.paseo, ensureStorage: ensureTeamStorage });
      const queued = await tool.execute({ toMemberId: "coder-a", threadId: "lock-separation", summary: "Send", body: "Body" },
        { agent: { id: lead.id, workspaceId: "wks" } } as never);
      expect(queued.isError, queued.text).toBeUndefined();
      expect(queued.structuredContent).toMatchObject({ deliveryStatus: "queued", seq: 1 });
      expect(f.sends).toHaveLength(0);
      lead.status = "idle";
      await drainTeamQueue(scope, f.ctx.paseo);
      expect(f.sends).toHaveLength(1);
      expect(f.sends[0]?.agentId).toBe("agent-2");
      expect(applying.state.done).toBe(false);
    } finally {
      stop();
      gate.release();
      await applying.promise;
    }
  }, 15000);
});
