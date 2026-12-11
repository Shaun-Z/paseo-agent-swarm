import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { en, ja, ko, zh } from "../shared/messages";

const source = (path: string) => readFileSync(resolve(__dirname, `../client/${path}`), "utf8");

describe("TASK-044 contextual guidance", () => {
  it("removes the post-Apply ProposalNextStep hint from ResearchTeam while preserving remaining hint preferences", () => {
    const team = source("ResearchTeam.tsx");
    expect(team).not.toContain("ProposalNextStep");
    expect(team).not.toContain("canRequestProposals");
    expect(team).toContain("dismissedHints: data.dismissedHints");
    expect(team).toContain("workspaceId: proposalWorkspace");
    expect(team).toContain("preferences={hintPreferences}");
  });

  it("explains an empty Proposals list only when neither proposals nor migration conflicts exist", () => {
    const proposals = source("SwarmProposals.tsx");
    expect(proposals).toContain("!proposals.length && !conflicts.length");
    // Always visible: how each kind of proposal arises, and where configuration changes go instead.
    for (const key of ["proposals.emptyHow", "emptySpawn", "emptyGuide", "proposals.emptySteward"]) expect(proposals).toContain(key);
    expect(proposals).not.toContain("GuidanceTip ");
    expect(proposals).toContain("query.data.migrationConflicts ?? []");
  });

  it("shows the Members promote hint only for active generated members and passes the same set to promotion", () => {
    const team = source("ResearchTeam.tsx");
    expect(team).toContain("const activeGeneratedMembers = data.generatedMembers?.filter(member =>");
    expect(team).toContain("state.agentId !== null");
    expect(team).toContain("activeGeneratedMembers.length > 0");
    expect(team).toContain("members={activeGeneratedMembers}");
    expect(team).toContain("guidance.promote");
    expect(team).toContain('id: "promote"');
  });

  it("derives configured spawn Roles and policy hints from saved Roles/policy, not generated Roles or draft policy", () => {
    const spawn = source("SpawnControls.tsx");
    const team = source("ResearchTeam.tsx");
    expect(spawn).toContain('roles: ResearchTeam["roles"]');
    expect(spawn).toContain("const spawningRoles = rolesWithSpawnGrant(roles);");
    expect(spawn).toContain('{ id: "spawn-roles", text: roleHint }');
    expect(spawn).toContain("policy.autoApprove && !spawningRoles.length");
    expect(spawn).toContain("!policy.autoApprove && spawningRoles.length");
    // TASK-057: the condition-only auto-without-spawn hint stays inline (not passive GuidanceTip).
    expect(spawn).not.toContain('"auto-without-spawn"');
    expect(spawn).toContain("guidance.spawnGrant");
    expect(spawn).toContain("guidance.spawnRoles");
    expect(spawn).toContain("guidance.noSpawnRoles");
    expect(spawn).toContain("guidance.autoWithoutSpawn");
    expect(spawn).toContain("guidance.manualSpawn");
    expect(spawn).not.toContain("data.generatedMembers");
    expect(team).toContain("roles={data.team?.roles ?? []}");
  });

  it("keeps all guidance text localized in the four supported locales", () => {
    const keys = Object.keys(en.guidance).sort();
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(Object.keys(resource.guidance).sort(), locale).toEqual(keys);
      for (const key of keys) {
        expect(resource.guidance[key as keyof typeof resource.guidance].trim().length, `${locale}.${key}`).toBeGreaterThan(0);
      }
    }
    for (const resource of [en, ko, ja, zh]) {
      expect(resource.guidance.spawnRoles).toContain("{{roles}}");
    }
  });
});
