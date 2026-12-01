import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, readResearch, resetResearchMember } from "../server/research-team";
import { LABEL } from "../shared/cleanup";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

const marked = (f: ServerFixture) => f.agents.filter(agent => !agent.archivedAt && agent.labels[LABEL] === "orchestrator");

describe("#5 switching the Orchestrator", () => {
  it("reuses existing sessions and moves the orchestrator label to the new member", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(f.creates).toHaveLength(3);
    const before = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(marked(f).map(agent => before.identities[agent.id])).toEqual(["lead"]);
    expect(before.members.every(member => !member.pending)).toBe(true);

    team.orchestratorMemberId = "coder-a";
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    // Both members keep their session: Apply never archives or recreates a running agent.
    expect(f.creates).toHaveLength(3);
    expect(f.agents.filter(agent => agent.archivedAt)).toEqual([]);

    const switched = await readResearch({ workspaceId: "wks" }, f.ctx);
    const affected = switched.members.filter(member => member.id === "lead" || member.id === "coder-a");
    expect(affected.map(member => member.id)).toEqual(["lead", "coder-a"]);
    const live = marked(f);
    if (live.length === 1 && switched.identities[live[0]!.id] === "coder-a") {
      // The host can rewrite labels on an existing session, so the new Orchestrator is already marked.
    } else {
      // Label sync is unavailable: the old label survives on the reused session until that member is reset,
      // and both affected members are reported as needing a reset.
      expect(live.map(agent => switched.identities[agent.id])).toEqual(["lead"]);
      expect(affected.map(member => member.pending)).toEqual([true, true]);
    }

    await resetResearchMember({ workspaceId: "wks", memberId: "lead" }, f.ctx);
    await resetResearchMember({ workspaceId: "wks", memberId: "coder-a" }, f.ctx);

    const reset = await readResearch({ workspaceId: "wks" }, f.ctx);
    const after = marked(f);
    expect(after).toHaveLength(1);
    expect(reset.identities[after[0]!.id]).toBe("coder-a");
    expect(reset.members.filter(member => member.id === "lead" || member.id === "coder-a").map(member => member.pending)).toEqual([false, false]);

    // The rendered coordinator identity follows orchestratorMemberId, not the surviving label.
    const leadPrompt = String(f.creates[3]!.config.systemPrompt), coderPrompt = String(f.creates[4]!.config.systemPrompt);
    expect(leadPrompt).toContain("The coordinator member is coder-a.");
    expect(leadPrompt).not.toContain("You are the Orchestrator");
    expect(coderPrompt).toContain("The coordinator member is coder-a.");
    expect(coderPrompt).toContain("You are the Orchestrator");
  });
});
