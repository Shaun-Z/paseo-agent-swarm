import { describe, expect, it } from "vitest";
import { wireV03 } from "../../server/kernel-client/wire-v03";
import { policyProjection, projectSpawnPolicy } from "../../server/shadow/policy";
import { SpawnPolicySchema } from "../../shared/spawn-policy";
import { teamFixture } from "../fixtures/research";

const policySchema = wireV03["policy.commit"].params.shape.policy;
const project = (spawnPolicy?: object) => {
  const team = { ...teamFixture(), ...(spawnPolicy && { spawnPolicy: SpawnPolicySchema.parse(spawnPolicy) }) };
  return { team, ...policyProjection(team) };
};

describe("spawn policy in the kernel policy", () => {
  it("writes the plugin's defaults out, because the kernel refuses every spawn without them", () => {
    const { policy, policyDigest } = project();
    expect(policy.spawn_policy).toEqual({ auto_approve: true, max_generated_members: 6, max_depth: 2,
      allowed_providers: ["claude", "codex", "antigravity", "antigravity-cli", "pi", "opencode"] });
    expect(policySchema.parse(policy)).toEqual(policy);
    // Saying the same explicitly changes nothing.
    expect(project({}).policyDigest).toBe(policyDigest);
    expect(project({ autoApprove: false }).policyDigest).not.toBe(policyDigest);
  });

  it("sends all five settings and lists each provider once", () => {
    const { policy } = project({ autoApprove: false, maxGeneratedMembers: 0, maxDepth: 0, allowedProviders: ["pi", "codex", "pi"],
      rate: { windowMinutes: 1440, maxSpawns: 1000 } });
    expect(policy.spawn_policy).toEqual({ auto_approve: false, max_generated_members: 0, max_depth: 0,
      allowed_providers: ["pi", "codex"], rate: { window_minutes: 1440, max_spawns: 1000 } });
    expect(policySchema.parse(policy)).toEqual(policy);
  });

  it("leaves the whole spawn policy out instead of lowering a value that the kernel cannot hold", () => {
    expect(project({ maxGeneratedMembers: 256, maxDepth: 16 }).policy.spawn_policy).toMatchObject({ max_generated_members: 256, max_depth: 16 });
    for (const [settings, aboveLimit] of [
      [{ maxGeneratedMembers: 257 }, [{ setting: "maxGeneratedMembers", value: 257, limit: 256 }]],
      [{ maxDepth: 17 }, [{ setting: "maxDepth", value: 17, limit: 16 }]],
      [{ maxGeneratedMembers: 1000, maxDepth: 99 }, [{ setting: "maxGeneratedMembers", value: 1000, limit: 256 }, { setting: "maxDepth", value: 99, limit: 16 }]],
    ] as const) {
      const { team, policy } = project(settings);
      expect(policy).not.toHaveProperty("spawn_policy");
      expect(policySchema.parse(policy)).toEqual(policy);
      expect(projectSpawnPolicy(team).aboveLimit).toEqual(aboveLimit);
    }
  });
});
