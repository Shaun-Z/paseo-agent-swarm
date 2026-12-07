import { describe, expect, it } from "vitest";
import { parseTeamConfig } from "../server/team-config";

const json = (scale: string) => JSON.stringify({
  version: 2, id: "research", workspace: "research", commonPromptFiles: [], orchestratorMemberId: "lead",
  roles: [{ id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"] }],
  members: [{ id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } }],
}).replace('"model":"m"', `"model":"m","featureValues":{"scale":${scale}}`);

describe("#5 non-finite numbers are rejected in JSON and YAML alike", () => {
  it.each([
    ["1e400", "positive overflow"],
    ["-1e400", "negative overflow"],
    ["1e999", "larger overflow"],
  ])("rejects JSON %s (%s)", scale => {
    expect(() => parseTeamConfig("team.json", json(scale))).toThrow("Swarm configuration numbers must be finite");
  });

  it.each(["1e400", "-1e400", ".inf", "-.inf", ".nan"])("rejects the same values in YAML: %s", value => {
    expect(() => parseTeamConfig("team.yaml", `launchSnapshot:\n  featureValues:\n    scale: ${value}\n`)).toThrow("Swarm configuration numbers must be finite");
  });

  it("keeps finite JSON numbers, including zero, negatives and the largest finite double", () => {
    for (const scale of ["0", "-1", "1.5", "1.7976931348623157e308"]) {
      const parsed = parseTeamConfig("team.json", json(scale)) as { members: { launchSnapshot: { featureValues: { scale: number } } }[] };
      expect(parsed.members[0]!.launchSnapshot.featureValues.scale).toBe(Number(scale));
    }
  });

  it("rejects a non-finite number nested in a role, not only beside a member", () => {
    const source = JSON.stringify({ version: 2, id: "research", workspace: "research", roles: [], members: [] }).replace('"roles":[]', '"roles":[{"id":"anchor","name":"Anchor","promptFiles":[],"weight":1e400}]');
    expect(() => parseTeamConfig("team.json", source)).toThrow("Swarm configuration numbers must be finite");
  });
});
