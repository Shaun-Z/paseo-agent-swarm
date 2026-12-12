import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, readResearch } from "../server/research-team";
import { approveStewardChange, createStewardTools, discardStewardChange, startSteward } from "../server/steward";
import { cancelSwarmDraft } from "../server/swarm-draft";
import { MEMBER_LABEL, ResearchTeamSchema, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
import { STEWARD_PROPOSE_CHANGE_TOOL, stewardChangeFile, stewardDraftFile } from "../shared/steward";
import { DRAFTER_LABEL } from "../shared/swarm-draft";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map(fn => fn())); });

const REFUSED = /not a regular Project path/;
const CHANGE = stewardChangeFile("research");
const team = (): ResearchTeam => ResearchTeamSchema.parse({ version: 2, id: "research", workspace: "research",
  commonPromptFiles: ["prompts/common.md"], orchestratorMemberId: "lead", roles: [
    { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"] },
    { id: "programmer", name: "Programmer", promptFiles: ["prompts/programmer.md"] },
  ], members: [
    { id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } },
    { id: "coder-a", roleId: "programmer", launchSnapshot: { provider: "test", model: "m" } },
  ] });
/** Moves coder-a to a new session, which archives its old one, and gives its Role one more prompt file. */
const changed = (): ResearchTeam => {
  const base = team();
  return { ...base,
    roles: base.roles.map(role => role.id === "programmer" ? { ...role, promptFiles: [...role.promptFiles, "prompts/extra.md"] } : role),
    members: base.members.map(member => member.id === "coder-a" ? { ...member, launchSnapshot: { provider: "other", model: "alternative" } } : member) };
};

async function outsideDirectory() {
  const outside = await realpath(await mkdtemp(join(tmpdir(), "paseo-steward-outside-")));
  cleanups.push(() => rm(outside, { recursive: true, force: true }));
  return outside;
}
/** Replace a Project directory with a symlink to a directory outside the Project, keeping its files there. */
async function moveOutside(fixture: ServerFixture, directory: string) {
  const inside = join(fixture.root, directory), outside = join(await outsideDirectory(), "moved");
  await mkdir(inside, { recursive: true });
  await rename(inside, outside);
  await symlink(outside, inside);
  return outside;
}

async function emptyFixture() {
  const fixture = await createServerFixture();
  cleanups.push(fixture.cleanup);
  return fixture;
}
async function savedSwarm() {
  const fixture = await emptyFixture();
  const applied = await applyResearch({ workspaceId: "wks", team: team(), bindings: {} }, fixture.ctx);
  const steward = await startSteward({ workspaceId: "wks", launch: { provider: "test", model: "m" } }, fixture.ctx);
  const propose = async (files = [{ path: "prompts/extra.md", text: "Extra." }]) => {
    const tool = createStewardTools({ paseo: fixture.ctx.paseo, agentId: steward.agentId, workspaceId: "wks", targetKey: "workspace:wks" })
      .find(entry => entry.name === STEWARD_PROPOSE_CHANGE_TOOL)!;
    const result = await tool.execute(tool.input.parse({ summary: "Move coder-a", definition: changed(), files }),
      { agent: { id: steward.agentId, workspaceId: "wks" } } as never);
    expect(result.isError, result.text).toBeFalsy();
  };
  return { fixture, file: applied.file, propose };
}
/** A drafting session that left a submitted draft behind. */
async function draftingSteward(fixture: ServerFixture) {
  const agent = fixture.addAgent({ id: "drafting", workspaceId: "wks", labels: { [DRAFTER_LABEL]: "workspace:wks" } });
  const file = stewardDraftFile(agent.id);
  await mkdir(dirname(join(fixture.root, file)), { recursive: true });
  await writeFile(join(fixture.root, file), "draft");
  return { agent, file };
}

describe("P3-22: Steward cleanup stays inside the Project", () => {
  it("refuses to discard through a symlinked changes directory and says so", async () => {
    const { fixture, propose } = await savedSwarm();
    await propose();
    const outside = await moveOutside(fixture, dirname(CHANGE));
    const before = await readFile(join(outside, "research.json"), "utf8");
    await expect(discardStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx)).rejects.toThrow(REFUSED);
    expect(await readFile(join(outside, "research.json"), "utf8")).toBe(before);
  });

  it("refuses to discard a record that is a symlink and leaves both files", async () => {
    const { fixture, propose } = await savedSwarm();
    await propose();
    const record = join(fixture.root, CHANGE), outside = join(await outsideDirectory(), "record.json");
    await rename(record, outside);
    await symlink(outside, record);
    const before = await readFile(outside, "utf8");
    await expect(discardStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx)).rejects.toThrow(REFUSED);
    expect(await readFile(outside, "utf8")).toBe(before);
    expect((await lstat(record)).isSymbolicLink()).toBe(true);
  });

  it("refuses to discard through a symlink inside the Project, and works again once it is removed", async () => {
    const { fixture, propose } = await savedSwarm();
    await propose();
    const directory = join(fixture.root, dirname(CHANGE)), elsewhere = join(fixture.root, "elsewhere");
    await rename(directory, elsewhere);
    await symlink(elsewhere, directory);
    const discard = () => discardStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx);
    await expect(discard()).rejects.toThrow(REFUSED);
    expect(existsSync(join(elsewhere, "research.json"))).toBe(true);
    await rm(directory);
    await rename(elsewhere, directory);
    expect(await discard()).toEqual({});
    expect(existsSync(join(fixture.root, CHANGE))).toBe(false);
  });

  it("discards a pending change, and discarding a missing one still succeeds", async () => {
    const { fixture, propose } = await savedSwarm();
    await propose();
    expect(await discardStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx)).toEqual({});
    expect(existsSync(join(fixture.root, CHANGE))).toBe(false);
    expect(await discardStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx)).toEqual({});
  });

  it("keeps an approved change applied and warns when its record moved outside the Project", async () => {
    const { fixture, propose } = await savedSwarm();
    await propose();
    const gate = fixture.hold("archive");
    const approving = approveStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx);
    await Promise.race([gate.reached, approving]);
    const outside = await moveOutside(fixture, dirname(CHANGE));
    gate.release();
    const result = await approving;
    expect(result.warnings).toEqual(["steward-change-cleanup-failed"]);
    expect(existsSync(join(outside, "research.json"))).toBe(true);
    const saved = (await readResearch({ workspaceId: "wks" }, fixture.ctx)).team!;
    expect(saved.members.find(member => member.id === "coder-a")?.launchSnapshot.provider).toBe("other");
  });

  it("approves without a cleanup warning when the record is removed or already gone", async () => {
    for (const gone of [false, true]) {
      const { fixture, propose } = await savedSwarm();
      await propose();
      const gate = fixture.hold("archive");
      const approving = approveStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx);
      await Promise.race([gate.reached, approving]);
      if (gone) await rm(join(fixture.root, CHANGE));
      gate.release();
      expect((await approving).warnings ?? []).not.toContain("steward-change-cleanup-failed");
      expect(existsSync(join(fixture.root, CHANGE))).toBe(false);
    }
  });

  it("rolls back a new prompt inside the Project but never through a symlinked prompt directory", async () => {
    for (const moved of [false, true]) {
      const { fixture, file, propose } = await savedSwarm();
      await propose();
      const definition = await readFile(file, "utf8");
      // A second session for coder-a is archived after the prompts are written and before the definition is.
      fixture.addAgent({ id: "duplicate", workspaceId: "wks", labels: { [TEAM_LABEL]: "research", [MEMBER_LABEL]: "coder-a" } });
      fixture.failArchiveFor("duplicate");
      const gate = fixture.hold("archive");
      const approving = approveStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx);
      approving.catch(() => {});
      await Promise.race([gate.reached, approving]);
      expect(await readFile(join(fixture.root, "prompts/extra.md"), "utf8")).toBe("Extra.");
      const outside = moved ? await moveOutside(fixture, "prompts") : undefined;
      gate.release();
      await expect(approving).rejects.toThrow("agent is busy");
      expect(await readFile(file, "utf8")).toBe(definition);
      if (outside) expect(await readFile(join(outside, "extra.md"), "utf8")).toBe("Extra.");
      else expect(existsSync(join(fixture.root, "prompts/extra.md"))).toBe(false);
    }
  });

  it("restores an existing prompt when the approval fails after writing it", async () => {
    const { fixture, file, propose } = await savedSwarm();
    const prompt = join(fixture.root, "prompts/programmer.md");
    const [before, definition] = [await readFile(prompt, "utf8"), await readFile(file, "utf8")];
    await propose([{ path: "prompts/extra.md", text: "Extra." }, { path: "prompts/programmer.md", text: "Changed." }]);
    fixture.addAgent({ id: "duplicate", workspaceId: "wks", labels: { [TEAM_LABEL]: "research", [MEMBER_LABEL]: "coder-a" } });
    fixture.failArchiveFor("duplicate");
    const gate = fixture.hold("archive");
    const approving = approveStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx);
    approving.catch(() => {});
    await Promise.race([gate.reached, approving]);
    expect(await readFile(prompt, "utf8")).toBe("Changed.");
    gate.release();
    await expect(approving).rejects.toThrow("agent is busy");
    expect(await readFile(prompt, "utf8")).toBe(before);
    expect(await readFile(file, "utf8")).toBe(definition);
    expect(existsSync(join(fixture.root, "prompts/extra.md"))).toBe(false);
  });

  it("cancels a draft but warns when its file sits behind a symlink", async () => {
    const fixture = await emptyFixture();
    const { agent, file } = await draftingSteward(fixture);
    const outside = await moveOutside(fixture, dirname(file));
    const { warnings } = await cancelSwarmDraft({ workspaceId: "wks", agentId: agent.id }, fixture.ctx);
    expect(warnings).toEqual([expect.stringMatching(REFUSED)]);
    expect(agent.archivedAt).toBeTruthy();
    expect(await readFile(join(outside, "drafting.json"), "utf8")).toBe("draft");
  });

  it("cancels a draft without a warning when its file is removed or already gone", async () => {
    for (const gone of [false, true]) {
      const fixture = await emptyFixture();
      const { agent, file } = await draftingSteward(fixture);
      if (gone) await rm(join(fixture.root, file));
      expect(await cancelSwarmDraft({ workspaceId: "wks", agentId: agent.id }, fixture.ctx)).toEqual({ warnings: [] });
      expect(existsSync(join(fixture.root, file))).toBe(false);
    }
  });

  it("adopts the drafting Steward without deleting its draft through a symlink", async () => {
    for (const moved of [false, true]) {
      const fixture = await emptyFixture();
      const { agent, file } = await draftingSteward(fixture);
      const outside = moved ? await moveOutside(fixture, dirname(file)) : undefined;
      const result = await applyResearch({ workspaceId: "wks", team: team(), bindings: {}, stewardAgentId: agent.id }, fixture.ctx);
      expect(result.warnings ?? []).not.toContain("steward-not-adopted");
      if (outside) expect(await readFile(join(outside, "drafting.json"), "utf8")).toBe("draft");
      else expect(existsSync(join(fixture.root, file))).toBe(false);
    }
  });
});
