import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { stringify } from "yaml";
import { applyResearch, confirmLiveSync, readResearch, resetResearchMember } from "../server/research-team";
import { digest, livePolicyProjection } from "../server/shadow/policy";
import { restoreTeam } from "../server/team-directory";
import { conditionsApplied, readResearchRuntime } from "../server/team-runtime";
import { ResearchTeamSchema, runtimeFile, type ResearchTeam } from "../shared/research-team";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const backup = (usageLimitOver = "2h") => ({ launch: { provider: "other", model: "m" }, when: { failure: { usageLimitOver } } });
const team = (lead: object = { backup: backup() }) => ResearchTeamSchema.parse({ version: 2, id: "research", workspace: "research", commonPromptFiles: [], orchestratorMemberId: "lead",
  roles: [{ id: "anchor", name: "Anchor", promptFiles: [] }],
  members: [{ id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" }, ...lead }] }) as ResearchTeam;
let f: ServerFixture;
const apply = (next: ResearchTeam) => applyResearch({ workspaceId: "wks", team: next, bindings: {} }, f.ctx);
const runtime = async () => (await readResearchRuntime(f.root, "research"))!;
const row = async () => (await runtime()).members[0]!;
const state = async () => (await readResearch({ workspaceId: "wks" }, f.ctx)).members[0]!;
/** As Load, Git import or a hand edit leaves it. */
const edit = async (next: ResearchTeam) => writeFile(join(f.root, (await readResearch({ workspaceId: "wks" }, f.ctx)).file!), stringify(next));
beforeEach(async () => { f = await createServerFixture(); await apply(team()); });
afterEach(() => f.cleanup());

it("records the backup that the user applied, and drops it with the backup", async () => {
  expect((await row()).appliedBackup).toEqual(backup());
  expect(await state()).not.toHaveProperty("conditionsNotApplied");
  await apply(team({ backup: backup("3h") }));
  expect((await row()).appliedBackup).toEqual(backup("3h"));
  await apply(team({}));
  expect(await row()).not.toHaveProperty("appliedBackup");
  expect(await state()).not.toHaveProperty("conditionsNotApplied");
});

it.each([["other conditions", { backup: backup("1m") }], ["another backup launch", { backup: { ...backup(), launch: { provider: "other", model: "alternative" } } }]])(
  "does not count %s that were only written to the file, also after a Reset", async (_what, changed) => {
    await edit(team(changed));
    expect(await state()).toMatchObject({ conditionsNotApplied: true });
    await resetResearchMember({ workspaceId: "wks", memberId: "lead" }, f.ctx);
    expect((await row()).appliedBackup).toEqual(backup());
    expect(await state()).toMatchObject({ conditionsNotApplied: true });
    await apply(team(changed));
    expect(await state()).not.toHaveProperty("conditionsNotApplied");
  });

it("does not count them after a Restore or after the operator applied the saved file for the kernel", async () => {
  const changed = team({ backup: backup("1m") });
  await edit(changed);
  const { file } = await readResearch({ workspaceId: "wks" }, f.ctx), projectId = f.projects[0]!.id;
  await restoreTeam({ projectId, file: file! }, f.ctx);
  expect((await row()).appliedBackup).toEqual(backup());
  const source = await readFile(join(f.root, file!), "utf8");
  const { policyDigest } = await livePolicyProjection(changed, f.projects[0]! as never, "wks", f.ctx.paseo);
  await applyResearch({ workspaceId: "wks", team: changed, bindings: {} }, f.ctx, { file: file!, projectId, policyDigest, sourceDigest: digest(source) });
  expect((await row()).appliedBackup).toEqual(backup());
  expect(await state()).toMatchObject({ conditionsNotApplied: true });
});

it("says nothing about a backup that only the button uses", async () => {
  await edit(team({ backup: { launch: backup().launch } }));
  expect(await state()).not.toHaveProperty("conditionsNotApplied");
});

it("counts a missing or damaged record as not applied, and keeps the rest of the runtime readable", async () => {
  const file = join(f.root, runtimeFile("research")), saved = JSON.parse(await readFile(file, "utf8"));
  for (const appliedBackup of [undefined, 5, { launch: 1 }]) {
    await writeFile(file, JSON.stringify({ ...saved, members: [{ ...saved.members[0], appliedBackup }] }));
    expect((await row()).agentId).toBe(saved.members[0].agentId);
    expect(conditionsApplied(team().members[0]!, await runtime())).toBe(false);
    expect(await state()).toMatchObject({ conditionsNotApplied: true });
  }
});

it("keeps the earlier consent when the composer confirms a launch changed by Restore", async () => {
  const changed = team({ launchSnapshot: { provider: "test", model: "alternative" }, backup: backup("1m") });
  await edit(changed);
  const { file } = await readResearch({ workspaceId: "wks" }, f.ctx);
  await restoreTeam({ projectId: f.projects[0]!.id, file: file! }, f.ctx);

  const { agentId, pendingFingerprint } = await row();
  expect(pendingFingerprint).toBeDefined();
  const agent = f.agents.find(agent => agent.id === agentId)!;
  agent.model = "alternative";
  await expect(confirmLiveSync({ workspaceId: "wks", memberId: "lead", agentId, fingerprint: pendingFingerprint! }, f.ctx))
    .resolves.toEqual({ synced: true });
  expect(await row()).toMatchObject({ agentId, appliedBackup: backup(), appliedLaunch: { model: "alternative" } });
  expect(await state()).toMatchObject({ conditionsNotApplied: true });
});
