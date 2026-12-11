import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { applyResearch, confirmLiveSync, readResearch } from "../server/research-team";
import { MEMBER_LABEL, ResearchTeamSchema, type ResearchTeam } from "../shared/research-team";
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

async function applied() {
  const fixture = await createServerFixture();
  cleanups.push(fixture.cleanup);
  const result = await applyResearch({ workspaceId: "wks", team: team(), bindings: {} }, fixture.ctx);
  return { fixture, result };
}

/** What Load or a hand edit produces: the same definition with coder-a on another model and mode. */
async function handEdited(file: string): Promise<ResearchTeam> {
  const saved = parse(await readFile(file, "utf8")) as ResearchTeam;
  const next = { ...saved, members: saved.members.map(member => member.id === "coder-a"
    ? { ...member, launchSnapshot: { ...member.launchSnapshot, model: "alternative", modeId: "auto" } }
    : member) };
  await writeFile(file, stringify(next));
  return ResearchTeamSchema.parse(next);
}

const coder = (fixture: ServerFixture) => fixture.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a" && !agent.archivedAt)!;
const memberState = async (fixture: ServerFixture) =>
  (await readResearch({ workspaceId: "wks" }, fixture.ctx)).members.find(member => member.id === "coder-a")!;

describe("TASK-069 B: the live-sync baseline is the session, not the definition file", () => {
  it("pushes a hand-edited model and mode as a live update and keeps the member pending until it is confirmed", async () => {
    const { fixture, result } = await applied();
    const edited = await handEdited(result.file);

    const second = await applyResearch({ workspaceId: "wks", team: edited, bindings: {} }, fixture.ctx);
    const update = second.liveUpdates?.find(entry => entry.memberId === "coder-a");
    expect(update).toBeDefined();
    expect(update!.settings).toMatchObject({ model: "alternative", modeId: "auto" });
    expect(update!.agentId).toBe(coder(fixture).id);
    // The session itself is untouched by Apply: no new session, no archive.
    expect(fixture.agents.filter(agent => agent.labels[MEMBER_LABEL] === "coder-a")).toHaveLength(1);
    expect(await memberState(fixture)).toMatchObject({ id: "coder-a", pending: true });

    // The client has not pushed the change yet: the confirmation must not claim it is in sync.
    expect(await confirmLiveSync({ workspaceId: "wks", memberId: "coder-a", agentId: update!.agentId, fingerprint: update!.fingerprint }, fixture.ctx))
      .toEqual({ synced: false });
    expect((await memberState(fixture)).pending).toBe(true);

    // The composer applies the change to the session snapshot, then the client confirms.
    coder(fixture).model = "alternative";
    coder(fixture).currentModeId = "auto";
    expect(await confirmLiveSync({ workspaceId: "wks", memberId: "coder-a", agentId: update!.agentId, fingerprint: update!.fingerprint }, fixture.ctx))
      .toEqual({ synced: true });
    expect(await memberState(fixture)).toMatchObject({ pending: false, sessionSettings: { model: "alternative", modeId: "auto" } });
  });

  it("reports no live update when the saved definition and the session already agree", async () => {
    const { fixture, result } = await applied();
    const again = await applyResearch({ workspaceId: "wks", team: team(), bindings: {} }, fixture.ctx);
    expect(again.liveUpdates ?? []).toEqual([]);
    expect(await memberState(fixture)).toMatchObject({ pending: false });
    expect(fixture.creates).toHaveLength(2);
    expect(result.file).toBe(again.file);
  });

  it("keeps a prompt-only change off the live queue and reloads the session in place", async () => {
    const { fixture, result } = await applied();
    const agent = coder(fixture);
    await writeFile(join(fixture.root, "prompts/programmer.md"), "programmer standing instructions v2");

    const again = await applyResearch({ workspaceId: "wks", team: team(), bindings: {} }, fixture.ctx);
    expect(again.liveUpdates ?? []).toEqual([]);
    expect(fixture.reloads).toContain(agent.id);
    expect(fixture.agents.filter(entry => entry.labels[MEMBER_LABEL] === "coder-a")).toHaveLength(1);
    expect((await memberState(fixture)).pending).toBe(false);
    expect(await readFile(join(fixture.root, "prompts/programmer.md"), "utf8")).toBe("programmer standing instructions v2");
    expect(await readFile(result.file, "utf8")).toContain("coder-a");
  });
});
