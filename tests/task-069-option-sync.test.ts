import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, readResearch } from "../server/research-team";
import { MEMBER_LABEL, ResearchTeamSchema, type ResearchTeam } from "../shared/research-team";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map(fn => fn())); });

type CoderLaunch = { model?: string; modeId?: string; thinkingOptionId?: string; featureValues?: Record<string, unknown> };
const team = (coder: CoderLaunch = {}): ResearchTeam => ResearchTeamSchema.parse({ version: 2, id: "research", workspace: "research",
  commonPromptFiles: ["prompts/common.md"], orchestratorMemberId: "lead", roles: [
    { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"] },
    { id: "programmer", name: "Programmer", promptFiles: ["prompts/programmer.md"] },
  ], members: [
    { id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } },
    { id: "coder-a", roleId: "programmer", launchSnapshot: { provider: "test", model: "m", ...coder } },
  ] });

async function applied(coder: CoderLaunch = {}) {
  const fixture = await createServerFixture();
  cleanups.push(fixture.cleanup);
  await applyResearch({ workspaceId: "wks", team: team(coder), bindings: {} }, fixture.ctx);
  return fixture;
}

const coder = (fixture: ServerFixture) => fixture.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a" && !agent.archivedAt)!;
const memberState = async (fixture: ServerFixture) =>
  (await readResearch({ workspaceId: "wks" }, fixture.ctx)).members.find(member => member.id === "coder-a")!;
const coderCalls = (fixture: ServerFixture) => fixture.optionCalls.filter(call => call.agentId === coder(fixture).id);
const NO_OPTIONS_QUEUED = (updates: { settings: Record<string, unknown> }[] | undefined) =>
  expect((updates ?? []).every(update => !Object.hasOwn(update.settings, "options"))).toBe(true);

describe("TASK-069 C: feature options are pushed server-side through setOptions", () => {
  it("pushes a changed featureValues set as a patch and does not repeat it when nothing changes", async () => {
    const fixture = await applied();

    const result = await applyResearch({ workspaceId: "wks", team: team({ featureValues: { verbose: true, tone: "terse" } }), bindings: {} }, fixture.ctx);
    expect(coderCalls(fixture).map(call => call.patch)).toEqual([{ verbose: true, tone: "terse" }]);
    expect(coder(fixture).options).toEqual({ verbose: true, tone: "terse" });
    // Options now travel with the server-side call, never through the client's composer.
    expect(result.liveUpdates ?? []).toEqual([]);
    NO_OPTIONS_QUEUED(result.liveUpdates);
    expect((await memberState(fixture)).pending).toBe(false);

    // A second Apply with the same definition must not repeat the patch or re-pend the member.
    const calls = fixture.optionCalls.length;
    const again = await applyResearch({ workspaceId: "wks", team: team({ featureValues: { verbose: true, tone: "terse" } }), bindings: {} }, fixture.ctx);
    expect(fixture.optionCalls.length).toBe(calls);
    expect(again.optionFailures ?? []).toEqual([]);
    expect((await memberState(fixture)).pending).toBe(false);
  });

  it("never nulls a key it has no record of setting, and removes the keys it did set", async () => {
    const fixture = await applied();
    // A config.json default and a key the session picked up on its own: the swarm never applied either.
    coder(fixture).options = { fast_mode: true, picked_by_the_agent: "x" };

    await applyResearch({ workspaceId: "wks", team: team({ featureValues: { tone: "loud" } }), bindings: {} }, fixture.ctx);
    expect(coderCalls(fixture).at(-1)?.patch).toEqual({ tone: "loud" });
    expect(coder(fixture).options).toEqual({ fast_mode: true, picked_by_the_agent: "x", tone: "loud" });
    expect((await memberState(fixture)).pending).toBe(false);

    // Now `tone` is recorded as applied: dropping it from the definition nulls exactly that key.
    await applyResearch({ workspaceId: "wks", team: team(), bindings: {} }, fixture.ctx);
    expect(coderCalls(fixture).at(-1)?.patch).toEqual({ tone: null });
    expect(coder(fixture).options).toEqual({ fast_mode: true, picked_by_the_agent: "x" });
    expect((await memberState(fixture)).pending).toBe(false);

    // Converged: another Apply is a no-op.
    const calls = fixture.optionCalls.length;
    await applyResearch({ workspaceId: "wks", team: team(), bindings: {} }, fixture.ctx);
    expect(fixture.optionCalls.length).toBe(calls);
    expect((await memberState(fixture)).pending).toBe(false);
  });

  it("still patches options while an earlier model update is unconfirmed", async () => {
    const fixture = await applied();
    const unconfirmed = await applyResearch({ workspaceId: "wks", team: team({ model: "alternative" }), bindings: {} }, fixture.ctx);
    expect(unconfirmed.liveUpdates?.find(update => update.memberId === "coder-a")?.settings).toMatchObject({ model: "alternative" });
    expect((await memberState(fixture)).pending).toBe(true);
    expect(coder(fixture).model).toBe("m");

    // The client never pushed the model. The option patch must come from the session, not the saved file.
    const next = await applyResearch({ workspaceId: "wks", team: team({ model: "alternative", featureValues: { verbose: true } }), bindings: {} }, fixture.ctx);
    expect(coderCalls(fixture).at(-1)?.patch).toEqual({ verbose: true });
    expect(coder(fixture).options).toEqual({ verbose: true });
    expect(next.liveUpdates?.find(update => update.memberId === "coder-a")?.settings).toMatchObject({ model: "alternative" });
    NO_OPTIONS_QUEUED(next.liveUpdates);
    expect((await memberState(fixture)).pending).toBe(true);
  });

  it("reports a rejected setOptions per member, leaves options untouched and keeps the member pending until a retry succeeds", async () => {
    const fixture = await applied();
    const agent = coder(fixture);
    fixture.failSetOptionsFor(agent.id, "the provider cannot apply options live");

    const failed = await applyResearch({ workspaceId: "wks", team: team({ featureValues: { verbose: true } }), bindings: {} }, fixture.ctx);
    expect(failed.optionFailures).toEqual([{ memberId: "coder-a", error: "the provider cannot apply options live" }]);
    // Atomic on the host side: nothing changed, and the member is not reported as in sync.
    expect(agent.options).toEqual({});
    expect((await memberState(fixture)).pending).toBe(true);
    // The failure is not smuggled through the client's live queue.
    NO_OPTIONS_QUEUED(failed.liveUpdates);
    expect((await memberState(fixture)).error ?? null).toBeNull();

    fixture.failSetOptionsFor(null);
    const retried = await applyResearch({ workspaceId: "wks", team: team({ featureValues: { verbose: true } }), bindings: {} }, fixture.ctx);
    expect(retried.optionFailures ?? []).toEqual([]);
    expect(agent.options).toEqual({ verbose: true });
    expect((await memberState(fixture)).pending).toBe(false);
  });
});

describe("TASK-069 C: one member's rejected options do not block another member", () => {
  it("applies the member whose provider accepts the patch and reports only the rejecting member", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    const base = team({ featureValues: { verbose: true } });
    const withLead = ResearchTeamSchema.parse({ ...base,
      members: base.members.map(member => member.id === "lead"
        ? { ...member, launchSnapshot: { ...member.launchSnapshot, featureValues: { verbose: true } } }
        : member) });
    await applyResearch({ workspaceId: "wks", team: team(), bindings: {} }, fixture.ctx);
    const lead = fixture.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
    fixture.failSetOptionsFor(lead.id, "lead provider refused");

    const result = await applyResearch({ workspaceId: "wks", team: withLead, bindings: {} }, fixture.ctx);
    expect(result.optionFailures).toEqual([{ memberId: "lead", error: "lead provider refused" }]);
    expect(lead.options).toEqual({});
    expect(coder(fixture).options).toEqual({ verbose: true });
    const state = await readResearch({ workspaceId: "wks" }, fixture.ctx);
    expect(state.members.find(member => member.id === "lead")?.pending).toBe(true);
    expect(state.members.find(member => member.id === "coder-a")?.pending).toBe(false);
  });
});

describe("TASK-069 C: options a new session is created with are already in effect", () => {
  it("does not re-push featureValues that the host folded in at creation", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    const created = await applyResearch({ workspaceId: "wks", team: team({ featureValues: { verbose: true } }), bindings: {} }, fixture.ctx);
    // The host folds create-time featureValues into the session's options.
    expect(coder(fixture).options).toEqual({ verbose: true });
    expect(fixture.optionCalls).toEqual([]);
    expect(created.optionFailures ?? []).toEqual([]);

    const again = await applyResearch({ workspaceId: "wks", team: team({ featureValues: { verbose: true } }), bindings: {} }, fixture.ctx);
    expect(fixture.optionCalls).toEqual([]);
    expect(again.optionFailures ?? []).toEqual([]);
    expect((await memberState(fixture)).pending).toBe(false);
  });
});
