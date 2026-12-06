import { describe, expect, it } from "vitest";
import { canonical, changeLaunchProvider, launchFromProfile, messageEdges, ResearchTeamSchema } from "../shared/research-team";
import { deriveConstellation, ForceLayout, nodeRadius, SETTLED_ENERGY } from "../shared/constellation";

import { teamFixture } from "./fixtures/research";
describe("research team identity", () => {
  it("allows multiple members of one role and rejects broken member/role references", () => {
    const team = teamFixture();
    expect(team.members.filter(m => m.roleId === "programmer")).toHaveLength(2);
    expect(ResearchTeamSchema.safeParse({ ...team, members: [...team.members, team.members[0]] }).success).toBe(false);
    expect(ResearchTeamSchema.safeParse({ ...team, orchestratorMemberId: "absent" }).success).toBe(false);
    expect(ResearchTeamSchema.safeParse({ ...team, members: [{ ...team.members[0], roleId: "absent" }] }).success).toBe(false);
    expect(ResearchTeamSchema.safeParse({ ...team, id: "../../other" }).success).toBe(false);
  });
  it("preserves explicit Profile settings, including false feature values, without inferring modes", () => {
    expect(launchFromProfile({ id: "p", name: "P", provider: "pi", model: "vendor/model", featureValues: { toggle: false } })).toEqual({ provider: "pi", model: "vendor/model", featureValues: { toggle: false } });
    expect(canonical({ b: 2, a: { b: false, a: 1 } })).toBe(canonical({ a: { a: 1, b: false }, b: 2 }));
    expect(JSON.parse(canonical({ b: 2, a: 1 }))).toEqual({ a: 1, b: 2 });
  });
  it("drops feature overrides only when the member switches providers", () => {
    const launch = { provider: "antigravity-cli", model: "gemini-4-carbon", modeId: "accept-edits", thinkingOptionId: "low",
      featureValues: { approvalPolicy: "skip", sandbox: "on", shareMcp: "on" } };
    expect(changeLaunchProvider(launch, launch.provider)).toEqual(launch);
    expect(changeLaunchProvider(launch, "claude")).toEqual({
      provider: "claude", model: launch.model, modeId: launch.modeId, thinkingOptionId: launch.thinkingOptionId,
    });
    expect(launch.featureValues.sandbox).toBe("on");
  });
  it("accepts additional user-defined roles without a built-in role enumeration", () => {
    const team = teamFixture();
    expect(ResearchTeamSchema.parse({ ...team, roles: [...team.roles, { id: "reviewer", name: "Reviewer", promptFiles: [".prompts/review.md"] }], members: [...team.members, { ...team.members[0], id: "review", roleId: "reviewer" }] }).members).toHaveLength(4);
  });
  it("accepts optional curated member colors and rejects unknown color names", () => {
    const team = teamFixture();
    const withColor = { ...team, members: team.members.map((member, index) => index === 0 ? { ...member, color: "rose" } : index === 1 ? { ...member, color: "cyan" } : member) };
    const parsed = ResearchTeamSchema.parse(withColor);
    expect(parsed.members[0]?.color).toBe("rose");
    expect(parsed.members[1]?.color).toBe("cyan");
    expect(ResearchTeamSchema.safeParse({ ...team, members: [{ ...team.members[0], color: "neon-pink" }, ...team.members.slice(1)] }).success).toBe(false);
  });
});
describe("Project-relative team paths", () => {
  it("normalizes record, common prompt and Role prompt paths to POSIX form", () => {
    const team = teamFixture();
    const parsed = ResearchTeamSchema.parse({
      ...team,
      recordFiles: ["./notes/archive/../state.md"],
      commonPromptFiles: [".\\prompts\\common.md"],
      roles: team.roles.map(role => ({ ...role, promptFiles: [`./unused/../prompts//${role.id}.md`] })),
    });
    expect(parsed.recordFiles).toEqual(["notes/state.md"]);
    expect(parsed.commonPromptFiles).toEqual(["prompts/common.md"]);
    expect(parsed.roles.map(role => role.promptFiles)).toEqual(team.roles.map(role => role.promptFiles));
  });
  it.each(["", "./", "/notes/state.md", "C:\\notes\\state.md", "\\\\host\\share\\state.md", "notes/../../state.md"])("rejects invalid path %j", path => {
    expect(ResearchTeamSchema.safeParse({ ...teamFixture(), recordFiles: [path] }).success).toBe(false);
  });
  it("rejects normalized record aliases as system prompts", () => {
    const result = ResearchTeamSchema.safeParse({ ...teamFixture(), recordFiles: ["./notes/state.md"], commonPromptFiles: ["notes\\drafts\\..\\state.md"] });
    expect(result.error?.issues).toContainEqual(expect.objectContaining({ path: ["commonPromptFiles", 0], message: "Shared records cannot be system prompt files" }));
  });
});
describe("observed member communication", () => {
  it("deduplicates timeline pages, ignores callbacks and preserves identities across session reset", () => {
    const message = { seq: 1, item: { callId: "delivery-1", agentMessage: { event: "message", sender: { id: "old-a" }, text: "curated result" } } };
    const finished = { seq: 2, item: { callId: "callback", agentMessage: { event: "finished", sender: { id: "old-a" }, text: "raw final" } } };
    expect(messageEdges([{ recipient: "lead-agent", entries: [message, finished] }, { recipient: "lead-agent", entries: [message] }], new Map([["old-a", "coder-a"], ["new-a", "coder-a"], ["lead-agent", "lead"]]))).toEqual([{ from: "coder-a", to: "lead", count: 1, lastText: "curated result" }]);
  });
});
describe("member graph layout", () => {
  it("keeps the orchestrator and same-role members separately addressable without overlapping", () => {
    const graph = deriveConstellation(
      [{ id: "lead" }, { id: "coder-a" }, { id: "coder-b" }, { id: "review" }],
      [{ from: "coder-a", to: "coder-b", latestTimestamp: 1000 }],
    );
    expect(graph.ids).toEqual(["coder-a", "coder-b", "lead", "review"]);
    const layout = new ForceLayout(graph, "lead");
    for (let i = 0; i < 400; i++) {
      if (layout.step() < SETTLED_ENERGY) break;
    }
    expect(layout.positions.size).toBe(4);
    const a = layout.positions.get("coder-a")!;
    const b = layout.positions.get("coder-b")!;
    expect(a).not.toEqual(b);
    expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(
      nodeRadius(graph.neighbours.get("coder-a")!.size, false) + nodeRadius(graph.neighbours.get("coder-b")!.size, false),
    );
  });
});
