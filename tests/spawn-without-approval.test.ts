import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SPAWN_GUIDANCE } from "../server/team-environment";
import { en, ja, ko, zh } from "../shared/messages";
import { memberPrompt } from "../shared/research-team";
import { SpawnPolicySchema, spawnPolicyReasonText } from "../shared/spawn-policy";
import { GeneratedFeedEventSchema } from "../shared/swarm-spawn";
import { teamFixture } from "./fixtures/research";

describe("spawning without user approval", () => {
  it("keeps the member prompt identical when only swarm.spawn is granted", () => {
    const team = teamFixture();
    const lead = team.members.find(member => member.id === team.orchestratorMemberId)!;
    const granted = { ...team, roles: team.roles.map(role => role.id === lead.roleId ? { ...role, grants: [{ capability: "swarm.spawn" as const }] } : role) };
    expect(memberPrompt(granted, lead, "swarm.yaml", "", "")).toBe(memberPrompt(team, lead, "swarm.yaml", "", ""));
  });

  it("has no rule against creating agents and keeps launch settings with the user", () => {
    const team = teamFixture();
    for (const member of team.members) {
      const text = memberPrompt(team, member, "swarm.yaml", "", "");
      expect(text).not.toMatch(/do not create/i);
      expect(text).toContain("start generated members with swarm_spawn_member when that tool is available to you");
      expect(text).toContain("use your provider's own subagents");
      expect(text).toContain("The user owns configured members' launch settings");
    }
  });

  it("encourages useful spawns and says no approval is needed", () => {
    expect(SPAWN_GUIDANCE).toContain("Your Role grants swarm.spawn");
    expect(SPAWN_GUIDANCE).toContain("No user approval is needed");
    expect(SPAWN_GUIDANCE).toMatch(/parallel/);
    expect(SPAWN_GUIDANCE).toContain("swarm_terminate_member");
    expect(SPAWN_GUIDANCE).not.toMatch(/proposal|pending|review/i);
  });

  it("allows spawning on every provider by default and explains each refusal", () => {
    const policy = SpawnPolicySchema.parse({});
    expect(policy.autoApprove).toBe(true);
    expect(policy.allowedProviders).toContain("claude");
    for (const text of Object.values(spawnPolicyReasonText)) expect(text).not.toMatch(/proposal|review|approv/i);
  });

  it("parses refused feed events and labels them in every language", () => {
    const event = { kind: "generated-member-refused", eventId: "e1", at: "2026-12-11T00:00:00.000Z",
      memberId: "helper", agentId: "agent-1", byMemberId: "lead", reasons: ["count", "rate"] };
    expect(GeneratedFeedEventSchema.parse(event)).toEqual(event);
    expect(GeneratedFeedEventSchema.safeParse({ ...event, reasons: [] }).success).toBe(false);
    const feed = readFileSync(resolve(__dirname, "../client/TeamFeedPanel.tsx"), "utf8");
    expect(feed).toContain("generated-member-refused");
    expect(feed).toContain("spawn.refused");
    for (const resource of [en, ko, ja, zh]) expect(resource.spawn.refused).toContain("{{member}}");
  });

  it("removes the spawn approval UI and RPC", () => {
    const sources = ["../client/SpawnControls.tsx", "../client/SwarmProposals.tsx", "../index.server.ts", "../shared/research-rpc.ts"]
      .map(path => readFileSync(resolve(__dirname, path), "utf8")).join("\n");
    expect(sources).not.toContain("researchSpawnApprovalRpc");
    expect(sources).not.toContain("spawn-proposal.approve");
    expect(sources).not.toContain("SpawnProposal");
  });
});
