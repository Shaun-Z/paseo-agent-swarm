import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, readResearch } from "../server/research-team";
import { approveStewardChange, createStewardTools, readSteward, startSteward } from "../server/steward";
import { MEMBER_LABEL, ResearchTeamSchema, runtimeFile, type ResearchTeam } from "../shared/research-team";
import { STEWARD_PROPOSE_CHANGE_TOOL, stewardChangeFile } from "../shared/steward";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map(fn => fn())); });

const team = (): ResearchTeam => ResearchTeamSchema.parse({ version: 2, id: "research", workspace: "research",
  commonPromptFiles: ["prompts/common.md"], orchestratorMemberId: "lead", roles: [
    { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"] },
    { id: "programmer", name: "Programmer", promptFiles: ["prompts/programmer.md"] },
  ], members: [
    { id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } },
    { id: "coder-a", roleId: "programmer", launchSnapshot: { provider: "test", model: "m" } },
  ] });

/** The saved definition with coder-a moved to provider `other` and a rewritten programmer prompt. */
const changed = (): ResearchTeam => {
  const base = team();
  return { ...base, members: base.members.map(member => member.id === "coder-a"
    ? { ...member, launchSnapshot: { provider: "other", model: "alternative" } }
    : member) };
};

const PROMPT_FILES = ["prompts/common.md", "prompts/anchor.md", "prompts/programmer.md"];

async function bytes(root: string, paths: string[]) {
  return Promise.all(paths.map(async path => [path, await readFile(join(root, path), "utf8").catch(() => null)] as const));
}

async function appliedSwarm() {
  const fixture = await createServerFixture();
  cleanups.push(fixture.cleanup);
  const applied = await applyResearch({ workspaceId: "wks", team: team(), bindings: {} }, fixture.ctx);
  const steward = await startSteward({ workspaceId: "wks", launch: { provider: "test", model: "m" } }, fixture.ctx);
  const tools = createStewardTools({ paseo: fixture.ctx.paseo, agentId: steward.agentId, workspaceId: "wks", targetKey: "workspace:wks" });
  const propose = async (definition: ResearchTeam, files: { path: string; text: string }[]) => {
    const tool = tools.find(entry => entry.name === STEWARD_PROPOSE_CHANGE_TOOL)!;
    return tool.execute(tool.input.parse({ summary: "Move coder-a and rewrite its prompt", definition, files }),
      { agent: { id: steward.agentId, workspaceId: "wks" } } as never);
  };
  return { fixture, applied, steward, propose };
}

const coder = (fixture: ServerFixture) => fixture.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a" && !agent.archivedAt)!;
const pendingById = async (fixture: ServerFixture) =>
  Object.fromEntries((await readResearch({ workspaceId: "wks" }, fixture.ctx)).members.map(member => [member.id, member.pending]));

describe("TASK-069 A: approving a Steward change is atomic", () => {
  it("rejects a change for a running member without writing anything, then applies the same revision once it is idle", async () => {
    const { fixture, applied, propose } = await appliedSwarm();
    const definitionBefore = await readFile(applied.file, "utf8");
    const promptsBefore = await bytes(fixture.root, PROMPT_FILES);
    const runtimeBefore = await readFile(join(fixture.root, runtimeFile("research")), "utf8");
    const proposed = await propose(changed(), [{ path: "prompts/programmer.md", text: "NEW PROGRAMMER" }]);
    expect(proposed.isError).toBeFalsy();
    expect((await readSteward({ workspaceId: "wks" }, fixture.ctx)).change).toMatchObject({ revision: 1, stale: false });
    const pendingBefore = await pendingById(fixture);
    const changeRecord = join(fixture.root, stewardChangeFile("research"));
    const changeBytes = await readFile(changeRecord, "utf8");

    // A running member blocks the move to a new session. Nothing may be half-written.
    coder(fixture).status = "running";
    await expect(approveStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx)).rejects.toThrow(/running a turn/);

    expect(await readFile(applied.file, "utf8")).toBe(definitionBefore);
    expect(await bytes(fixture.root, PROMPT_FILES)).toEqual(promptsBefore);
    expect(await readFile(join(fixture.root, runtimeFile("research")), "utf8")).toBe(runtimeBefore);
    expect(await readFile(changeRecord, "utf8")).toBe(changeBytes);
    expect(await pendingById(fixture)).toEqual(pendingBefore);
    const afterRejection = await readSteward({ workspaceId: "wks" }, fixture.ctx);
    expect(afterRejection.change).toMatchObject({ revision: 1, stale: false });
    expect(afterRejection.change!.files.find(file => file.path === "prompts/programmer.md")?.current).toBe("programmer standing instructions");

    // The same revision now succeeds: the member moves to a new session.
    coder(fixture).status = "idle";
    const previousAgent = coder(fixture).id;
    const createsBefore = fixture.creates.length;
    const result = await approveStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx);
    expect(result.file).toBe(applied.file);
    expect(result.handoffs?.map(handoff => handoff.memberId)).toContain("coder-a");
    expect(fixture.creates.slice(createsBefore).map(entry => entry.labels[MEMBER_LABEL])).toEqual(["coder-a"]);
    expect(fixture.agents.find(agent => agent.id === previousAgent)?.archivedAt).toBeTruthy();

    const saved = (await readResearch({ workspaceId: "wks" }, fixture.ctx)).team!;
    expect(saved.members.find(member => member.id === "coder-a")?.launchSnapshot).toMatchObject({ provider: "other", model: "alternative" });
    expect(await readFile(join(fixture.root, "prompts/programmer.md"), "utf8")).toBe("NEW PROGRAMMER");
    expect(await readFile(join(fixture.root, "prompts/anchor.md"), "utf8")).toBe("anchor standing instructions");
    expect((await readSteward({ workspaceId: "wks" }, fixture.ctx)).change).toBeNull();
  });

  it("keeps the change pending and non-stale when the blocking member is resumed before approval", async () => {
    const { fixture, applied, propose } = await appliedSwarm();
    await propose(changed(), [{ path: "prompts/programmer.md", text: "NEW PROGRAMMER" }]);
    const agent = coder(fixture);
    agent.status = "running";
    await expect(approveStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx)).rejects.toThrow(/running a turn/);
    // A second blocked attempt still must not rewrite the prompt behind the change's back.
    await expect(approveStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx)).rejects.toThrow(/running a turn/);
    expect(await readFile(join(fixture.root, "prompts/programmer.md"), "utf8")).toBe("programmer standing instructions");
    expect((await readSteward({ workspaceId: "wks" }, fixture.ctx)).change).toMatchObject({ revision: 1, stale: false });
    expect(await readFile(applied.file, "utf8")).not.toContain("alternative");
  });
});
