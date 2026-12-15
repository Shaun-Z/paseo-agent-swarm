import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { applyResearch, confirmLiveSync, readResearch, resetResearchMember } from "../server/research-team";
import { activeLaunch, readResearchRuntime } from "../server/team-runtime";
import { MEMBER_LABEL, ResearchTeamSchema, runtimeFile, type ResearchTeam } from "../shared/research-team";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const primary = { provider: "test", model: "m" }, backup = { launch: { provider: "other", model: "m" } };
const team = (lead: object = { backup }) => ResearchTeamSchema.parse({ version: 2, id: "research", workspace: "research", commonPromptFiles: [], orchestratorMemberId: "lead",
  roles: [{ id: "anchor", name: "Anchor", promptFiles: [] }],
  members: [{ id: "lead", roleId: "anchor", launchSnapshot: primary, ...lead }, { id: "coder", roleId: "anchor", launchSnapshot: primary }] }) as ResearchTeam;

let f: ServerFixture;
const apply = (next: ResearchTeam) => applyResearch({ workspaceId: "wks", team: next, bindings: {} }, f.ctx);
const runtime = async () => (await readResearchRuntime(f.root, "research"))!;
const entry = async () => (await runtime()).members.find(member => member.id === "lead")!;
const state = async () => (await readResearch({ workspaceId: "wks" }, f.ctx)).members.find(member => member.id === "lead")!;
const session = async () => { const { agentId } = await entry(); return f.agents.find(agent => agent.id === agentId)!; };
const since = "2026-12-14T12:00:00.000Z";

/** A member on its backup, as the switch of a later patch leaves it: the record, and a session of the backup launch. */
beforeEach(async () => {
  f = await createServerFixture();
  await apply(team());
  const file = join(f.root, runtimeFile("research")), saved = await runtime();
  await writeFile(file, JSON.stringify({ ...saved, members: saved.members.map(member => member.id === "lead" ? { ...member, onBackup: { since } } : member) }));
  await apply(team());
  expect((await session()).provider).toBe("other");
});
afterEach(() => f.cleanup());

describe("a member that works on its backup (REQ-1e)", () => {
  it("stays there when the same or an unrelated change is applied", async () => {
    const { agentId } = await entry(), creates = f.creates.length, reloads = f.reloads.length;
    await apply(team());
    const changed = team();
    changed.members[1]!.name = "Coder";
    const result = await apply(changed);
    expect(result.handoffs ?? []).toEqual([]);
    expect(result.liveUpdates ?? []).toEqual([]);
    expect(await entry()).toMatchObject({ agentId, onBackup: { since }, appliedLaunch: backup.launch });
    expect([f.creates.length, f.reloads.length]).toEqual([creates, reloads]);
  });

  it("shows no drift, and the definition keeps the primary launch", async () => {
    expect(await state()).toMatchObject({ pending: false, settingsChanged: false, sessionSettings: { provider: "other" } });
    const { file } = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect((parse(await readFile(join(f.root, file!), "utf8")) as ResearchTeam).members[0]).toMatchObject({ launchSnapshot: primary, backup });
  });

  it("ignores a change of the primary launch until it returns", async () => {
    const { agentId } = await entry();
    const result = await apply(team({ launchSnapshot: { provider: "test", model: "alternative" }, backup }));
    expect(result.liveUpdates ?? []).toEqual([]);
    expect((await entry()).agentId).toBe(agentId);
    expect((await state()).pending).toBe(false);
  });

  it("takes a changed backup setting through the live sync", async () => {
    const { agentId } = await entry();
    const { liveUpdates } = await apply(team({ backup: { launch: { provider: "other", model: "alternative" } } }));
    expect(liveUpdates).toEqual([expect.objectContaining({ memberId: "lead", agentId, settings: { model: "alternative" } })]);
    (await session() as unknown as { model: string }).model = "alternative";
    expect(await confirmLiveSync({ workspaceId: "wks", memberId: "lead", agentId, fingerprint: liveUpdates![0]!.fingerprint }, f.ctx)).toEqual({ synced: true });
    expect(await entry()).toMatchObject({ onBackup: { since }, appliedLaunch: { provider: "other", model: "alternative" } });
    expect((await state()).pending).toBe(false);
  });

  it("gets a new session of the backup on Reset", async () => {
    const { agentId } = await entry();
    const reset = await resetResearchMember({ workspaceId: "wks", memberId: "lead" }, f.ctx);
    expect(reset.agentId).not.toBe(agentId);
    expect((await session()).provider).toBe("other");
    expect((await entry()).onBackup).toEqual({ since });
  });

  it("returns to the primary when its backup is removed, and a backup added later does not start active", async () => {
    const result = await apply(team({}));
    expect(result.handoffs).toEqual([expect.objectContaining({ memberId: "lead" })]);
    expect((await session()).provider).toBe("test");
    expect(await entry()).not.toHaveProperty("onBackup");
    const { agentId } = await entry();
    await apply(team());
    expect((await entry()).agentId).toBe(agentId);
    expect(f.agents.filter(agent => agent.labels[MEMBER_LABEL] === "lead" && !agent.archivedAt)).toHaveLength(1);
  });

  it("ends the record also when backup and primary share the provider, so that no handoff is needed", async () => {
    const { agentId } = await entry();
    const { liveUpdates } = await apply(team({ launchSnapshot: { provider: "other", model: "alternative" } }));
    expect(liveUpdates).toEqual([expect.objectContaining({ memberId: "lead", agentId, settings: { model: "alternative" } })]);
    expect(await entry()).toMatchObject({ agentId });
    expect(await entry()).not.toHaveProperty("onBackup");
    expect(activeLaunch(team().members[0]!, await runtime())).toEqual(primary);
  });
});

it("clears the backup marker when Apply saves the already active launch as primary", async () => {
  const { agentId } = await entry();
  await apply(team({ launchSnapshot: backup.launch }));
  expect(await state()).toMatchObject({ agentId, pending: false, settingsChanged: false });
  expect(await entry()).not.toHaveProperty("onBackup");
});

it("uses the saved backup as the prompt baseline when the runtime has no applied launch", async () => {
  const saved = await runtime(), { agentId } = await entry(), reloads = f.reloads.length;
  const file = join(f.root, runtimeFile("research"));
  await writeFile(file, JSON.stringify({ ...saved, members: saved.members.map(member => member.id === "lead"
    ? { ...member, appliedLaunch: undefined } : member) }));
  const { liveUpdates } = await apply(team({ backup: { launch: { provider: "other", model: "alternative" } } }));
  expect(liveUpdates).toEqual([expect.objectContaining({ memberId: "lead", agentId, settings: { model: "alternative" } })]);
  expect(f.reloads).toHaveLength(reloads);
});
