import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, readResearch, resetResearchMember } from "../server/research-team";
import { LABEL } from "../shared/cleanup";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

const marked = (f: ServerFixture) => f.agents.filter(agent => !agent.archivedAt && agent.labels[LABEL] === "orchestrator");

describe("#5 switching the Orchestrator", () => {
  it("hands both affected members to new sessions and moves the orchestrator label on Apply", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(f.creates).toHaveLength(3);
    const before = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(marked(f).map(agent => before.identities[agent.id])).toEqual(["lead"]);
    expect(before.members.every(member => !member.pending)).toBe(true);

    team.orchestratorMemberId = "coder-a";
    // Session labels cannot change, so Apply moves both affected members to new sessions with a handoff.
    const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(applied.handoffs?.map(handoff => handoff.memberId)).toEqual(["lead", "coder-a"]);
    expect(f.creates).toHaveLength(5);
    expect(f.agents.filter(agent => agent.archivedAt)).toHaveLength(2);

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
