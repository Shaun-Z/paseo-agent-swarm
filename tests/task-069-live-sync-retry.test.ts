import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, confirmLiveSync, readResearch } from "../server/research-team";
import { MEMBER_LABEL, ResearchTeamSchema, runtimeFile, type ResearchTeam } from "../shared/research-team";
import { en, ja, ko, zh } from "../shared/messages";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map(fn => fn())); });

type CoderLaunch = { model?: string; modeId?: string; thinkingOptionId?: string };
const team = (coder: CoderLaunch = {}): ResearchTeam => ResearchTeamSchema.parse({ version: 2, id: "research", workspace: "research",
  commonPromptFiles: ["prompts/common.md"], orchestratorMemberId: "lead", roles: [
    { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"] },
    { id: "programmer", name: "Programmer", promptFiles: ["prompts/programmer.md"] },
  ], members: [
    { id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } },
    { id: "coder-a", roleId: "programmer", launchSnapshot: { provider: "test", model: "m", ...coder } },
  ] });

async function applied() {
  const fixture = await createServerFixture();
  cleanups.push(fixture.cleanup);
  await applyResearch({ workspaceId: "wks", team: team(), bindings: {} }, fixture.ctx);
  return fixture;
}

const coder = (fixture: ServerFixture) => fixture.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a" && !agent.archivedAt)!;
const memberState = async (fixture: ServerFixture) =>
  (await readResearch({ workspaceId: "wks" }, fixture.ctx)).members.find(member => member.id === "coder-a")!;
const runtimeEntry = async (fixture: ServerFixture) => {
  const runtime = JSON.parse(await readFile(join(fixture.root, runtimeFile("research")), "utf8")) as {
    members: { id: string; appliedLaunch?: { model: string }; pendingSettings?: { model?: string; modeId?: string; thinkingOptionId?: string } }[] };
  return runtime.members.find(member => member.id === "coder-a")!;
};

describe("TASK-069 D: a pending live update is persisted and retried until the session matches", () => {
  it("persists the pending settings on the runtime and exposes them for retry without a new Apply", async () => {
    const fixture = await applied();
    const entry = await runtimeEntry(fixture);
    // The session's real launch is the baseline Apply compares against.
    expect(entry.appliedLaunch?.model).toBe("m");
    expect(entry.pendingSettings).toBeUndefined();

    const first = await applyResearch({ workspaceId: "wks", team: team({ model: "alternative" }), bindings: {} }, fixture.ctx);
    const update = first.liveUpdates?.find(candidate => candidate.memberId === "coder-a")!;
    expect(update.settings).toEqual({ model: "alternative" });
    expect(await runtimeEntry(fixture)).toMatchObject({ appliedLaunch: { model: "m" }, pendingSettings: { model: "alternative" } });

    // Nothing confirms it. A later read still exposes the same work for the panel or dashboard to retry.
    const state = await memberState(fixture);
    expect(state).toMatchObject({ pending: true, liveUpdate: { memberId: "coder-a", agentId: coder(fixture).id, fingerprint: update.fingerprint, settings: { model: "alternative" } } });
    expect((await memberState(fixture)).liveUpdate).toEqual(state.liveUpdate);

    // An unrelated Apply does not lose it either.
    await applyResearch({ workspaceId: "wks", team: team({ model: "alternative" }), bindings: {} }, fixture.ctx);
    expect((await memberState(fixture)).liveUpdate).toEqual(state.liveUpdate);
    expect(await runtimeEntry(fixture)).toMatchObject({ appliedLaunch: { model: "m" }, pendingSettings: { model: "alternative" } });
  });

  it("refuses to confirm until the agent snapshot matches the target model, mode and thinking", async () => {
    const fixture = await applied();
    const result = await applyResearch({ workspaceId: "wks", team: team({ model: "alternative", modeId: "auto", thinkingOptionId: "high" }), bindings: {} }, fixture.ctx);
    const update = result.liveUpdates?.find(candidate => candidate.memberId === "coder-a")!;
    expect(update.settings).toEqual({ model: "alternative", modeId: "auto", thinkingOptionId: "high" });
    const agent = coder(fixture);
    const confirm = () => confirmLiveSync({ workspaceId: "wks", memberId: "coder-a", agentId: agent.id, fingerprint: update.fingerprint }, fixture.ctx);

    // A partial push is not a sync: the client pushed the model but the snapshot is not at the target yet.
    agent.model = "alternative";
    expect(await confirm()).toEqual({ synced: false });
    expect((await memberState(fixture)).pending).toBe(true);

    // Mode still differs.
    agent.model = "m";
    agent.currentModeId = "auto";
    expect(await confirm()).toEqual({ synced: false });

    // Thinking still differs.
    agent.currentModeId = null;
    agent.thinkingOptionId = "high";
    expect(await confirm()).toEqual({ synced: false });

    // Everything matches the saved launch: now, and only now, is the member in sync.
    agent.model = "alternative";
    agent.currentModeId = "auto";
    agent.effectiveThinkingOptionId = "high";
    expect(await confirm()).toEqual({ synced: true });
    const state = await memberState(fixture);
    expect(state.pending).toBe(false);
    expect(state.liveUpdate).toBeUndefined();
    const settled = await runtimeEntry(fixture);
    expect(settled.appliedLaunch?.model).toBe("alternative");
    expect(settled.pendingSettings).toBeUndefined();
  });

  it("clears a confirmed pending update so a later Apply no longer offers it", async () => {
    const fixture = await applied();
    const result = await applyResearch({ workspaceId: "wks", team: team({ model: "alternative" }), bindings: {} }, fixture.ctx);
    const update = result.liveUpdates?.find(candidate => candidate.memberId === "coder-a")!;
    coder(fixture).model = "alternative";
    expect(await confirmLiveSync({ workspaceId: "wks", memberId: "coder-a", agentId: update.agentId, fingerprint: update.fingerprint }, fixture.ctx)).toEqual({ synced: true });

    const again = await applyResearch({ workspaceId: "wks", team: team({ model: "alternative" }), bindings: {} }, fixture.ctx);
    expect(again.liveUpdates ?? []).toEqual([]);
    expect((await memberState(fixture)).pending).toBe(false);
  });

  it("ignores a confirmation for another fingerprint or session and keeps the update pending", async () => {
    const fixture = await applied();
    const result = await applyResearch({ workspaceId: "wks", team: team({ model: "alternative" }), bindings: {} }, fixture.ctx);
    const update = result.liveUpdates?.find(candidate => candidate.memberId === "coder-a")!;
    coder(fixture).model = "alternative";

    expect(await confirmLiveSync({ workspaceId: "wks", memberId: "coder-a", agentId: update.agentId, fingerprint: "stale-fingerprint" }, fixture.ctx))
      .toEqual({ synced: false });
    expect(await confirmLiveSync({ workspaceId: "wks", memberId: "coder-a", agentId: "another-agent", fingerprint: update.fingerprint }, fixture.ctx))
      .toEqual({ synced: false });
    const state = await memberState(fixture);
    expect(state.pending).toBe(true);
    expect(state.liveUpdate).toMatchObject({ agentId: update.agentId, fingerprint: update.fingerprint });

    // The real fingerprint still confirms.
    expect(await confirmLiveSync({ workspaceId: "wks", memberId: "coder-a", agentId: update.agentId, fingerprint: update.fingerprint }, fixture.ctx))
      .toEqual({ synced: true });
  });
});

describe("TASK-069 D: the unavailable notice promises an automatic retry", () => {
  const unavailable = (resource: typeof en) => resource.research.liveSync.unavailable;
  it("texts every language consistently", () => {
    // Key parity and placeholders are enforced by messages.test.ts; this pins the retry promise.
    for (const resource of [ko, ja, zh]) expect(unavailable(resource as typeof en)).toBeTruthy();
    expect(unavailable(en)).toMatch(/\{\{member\}\}/);
    expect(unavailable(en)).toMatch(/retr(y|ies|ied)|again/i);
    expect(unavailable(en)).not.toMatch(/Apply/i);
  });
});
