import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, readResearch } from "../server/research-team";
import { MEMBER_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup()));
});

describe("TASK-063 readResearch attentionReason & non-writeback", () => {
  it("normalizes attention reasons on readResearch without mutating saved launchSnapshot", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    f.setProvidersSnapshot({
      entries: [
        { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }], models: [{ id: "m", label: "M", isSelectable: true }] },
        { provider: "other", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "Other", isSelectable: true }] },
      ],
    });

    const team = teamFixture();
    team.members[0]!.launchSnapshot.thinkingOptionId = "medium";
    const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    const savedBefore = await readFile(applied.file, "utf8");

    const lead = f.agents.find(a => a.labels[MEMBER_LABEL] === "lead")! as typeof f.agents[number] & { attentionReason?: string | null };
    const coderA = f.agents.find(a => a.labels[MEMBER_LABEL] === "coder-a")! as typeof f.agents[number] & { attentionReason?: string | null };
    const coderB = f.agents.find(a => a.labels[MEMBER_LABEL] === "coder-b")! as typeof f.agents[number] & { attentionReason?: string | null };

    lead.status = "running";
    lead.requiresAttention = true;
    lead.attentionReason = "permission";
    lead.thinkingOptionId = "high";
    lead.effectiveThinkingOptionId = "high";

    coderA.status = "idle";
    coderA.requiresAttention = true;
    coderA.attentionReason = "finished";

    coderB.status = "idle";
    coderB.requiresAttention = true;
    coderB.attentionReason = "error";

    const state = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(state.members.find(m => m.id === "lead")?.status).toBe("question");
    expect(state.members.find(m => m.id === "coder-a")?.status).toBe("unread");
    expect(state.members.find(m => m.id === "coder-b")?.status).toBe("error");
    expect(state.team?.members.find(m => m.id === "lead")?.launchSnapshot.thinkingOptionId).toBe("medium");
    expect(await readFile(applied.file, "utf8")).toBe(savedBefore);
  });
});
