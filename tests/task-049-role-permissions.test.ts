import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultRoleGrants, differsFromDefault, membersWithChangedSwarmTools, removeRoleRecipient, serializeRoleGrants, unknownRoleRecipients } from "../client/role-permissions";
import { createFlowIssues } from "../client/team-create-flow";
import { createTeamEditorDraft, serializeTeamEditorDraft, updateEditorRole } from "../client/team-editor-draft";
import { parseTeamConfig, serializeTeamConfig } from "../server/team-config";
import { CreateDraftStateSchema } from "../shared/create-draft";
import { en, ja, ko, zh } from "../shared/messages";
import { ResearchTeamSchema } from "../shared/research-team";
import { SwarmGrantSchema, SwarmGrantsSchema, allowsSwarmTool, type SwarmGrant } from "../shared/swarm-grants";

function baseTeam(grants?: SwarmGrant[]) {
  return {
    version: 2 as const,
    id: "perm-swarm",
    workspace: "Alpha",
    goal: "Test Role permissions",
    commonPromptFiles: [],
    orchestratorMemberId: "lead",
    roles: [
      { id: "orchestrator", name: "Orchestrator", promptFiles: [], ...(grants !== undefined ? { grants } : {}) },
      { id: "worker", name: "Worker", promptFiles: [] },
    ],
    members: [
      { id: "lead", roleId: "orchestrator", launchSnapshot: { provider: "test", model: "m" } },
      { id: "dev-1", roleId: "worker", launchSnapshot: { provider: "test", model: "m" } },
    ],
  };
}

describe("TASK-049 Role permissions: defaults, scopes, validation, and YAML round-trip", () => {
  it("computes Default->Custom pre-checked sets per role assignment and leaves Workspace unchecked", () => {
    const orchDefaults = defaultRoleGrants(true);
    expect(orchDefaults).toEqual([
      { capability: "team.message" },
      { capability: "swarm.propose" },
      { capability: "paseo.read" },
    ]);
    expect(orchDefaults.some(g => g.capability === "swarm.spawn")).toBe(false);
    expect(allowsSwarmTool({ grants: undefined }, "swarm.spawn")).toBe(false);
    expect(allowsSwarmTool({ grants: orchDefaults }, "team.message", "dev-1")).toBe(true);
    expect(allowsSwarmTool({ grants: orchDefaults }, "swarm.propose")).toBe(true);
    expect(allowsSwarmTool({ grants: orchDefaults }, "paseo.read")).toBe(true);
    expect(allowsSwarmTool({ grants: orchDefaults }, "swarm.spawn")).toBe(false);

    const workerDefaults = defaultRoleGrants(false);
    expect(workerDefaults).toEqual([{ capability: "team.message" }]);

    // Default-equivalent custom grants compare equal; scoped or changed grants differ.
    expect(differsFromDefault(orchDefaults, orchDefaults)).toBe(false);
    expect(differsFromDefault([{ capability: "team.message" }], workerDefaults)).toBe(false);
    expect(differsFromDefault([{ capability: "team.message", scope: ["dev-1"] }], workerDefaults)).toBe(true);
    expect(differsFromDefault([...orchDefaults, { capability: "swarm.spawn" }], orchDefaults)).toBe(true);
    expect(differsFromDefault([...orchDefaults, { capability: "files.read" }], orchDefaults)).toBe(true);
  });

  it("normalizes empty Workspace/web.fetch scopes to unrestricted while keeping invalid scopes as blocking issues", () => {
    const normalized = serializeRoleGrants([
      { capability: "files.read", scope: ["  ", ""] },
      { capability: "files.write", scope: [" src/** ", ""] },
      { capability: "web.fetch", scope: [] },
    ]);
    expect(normalized).toEqual([
      { capability: "files.read" },
      { capability: "files.write", scope: ["src/**"] },
      { capability: "web.fetch" },
    ]);

    // Empty draft still preserves invalid scope text across CreateEditorDraftSchema persistence and blocks Apply.
    let draft = createTeamEditorDraft(baseTeam(), {}, false);
    draft = updateEditorRole(draft, 0, {
      grants: [
        { capability: "files.read", scope: ["../escape", "src/**"] },
        { capability: "web.fetch", scope: ["https://example.com/path"] },
      ],
    });
    const persisted = CreateDraftStateSchema.parse({ draft, step: "roles", pendingDrafter: null });
    expect(persisted.draft.roles[0]?.grants).toEqual([
      { capability: "files.read", scope: ["../escape", "src/**"] },
      { capability: "web.fetch", scope: ["https://example.com/path"] },
    ]);

    const issues = createFlowIssues(persisted.draft);
    expect(issues).toContainEqual({ step: "roles", kind: "roleGrants", name: "Orchestrator" });
    expect(serializeTeamEditorDraft(draft).team.roles[1]).not.toHaveProperty("grants");
  });

  it("blocks invalid scope entries and unknown team.message recipients in schema and createFlowIssues", () => {
    // Unknown syntactically-valid member ID blocks in createFlowIssues & unknownRoleRecipients.
    let draft = createTeamEditorDraft(baseTeam([{ capability: "team.message", scope: ["ghost-member"] }]), {}, false);
    expect(unknownRoleRecipients(draft.roles[0]?.grants, ["lead", "dev-1"])).toEqual(["ghost-member"]);
    expect(createFlowIssues(draft)).toContainEqual({
      step: "roles",
      kind: "roleRecipients",
      name: "Orchestrator",
      recipient: "ghost-member",
    });

    // Adding "*" or removing unknown member clears the issue.
    draft = updateEditorRole(draft, 0, { grants: [{ capability: "team.message", scope: "*" }] });
    expect(unknownRoleRecipients(draft.roles[0]?.grants, ["lead", "dev-1"])).toEqual([]);
    expect(createFlowIssues(draft).some(i => i.kind === "roleRecipients")).toBe(false);

    // Syntactically invalid member ID, invalid glob, invalid host, and invalid paseo.read tool fail SwarmGrantSchema.
    expect(SwarmGrantSchema.safeParse({ capability: "team.message", scope: ["bad member!"] }).success).toBe(false);
    expect(SwarmGrantSchema.safeParse({ capability: "files.read", scope: ["/etc/passwd"] }).success).toBe(false);
    expect(SwarmGrantSchema.safeParse({ capability: "files.write", scope: ["../secret"] }).success).toBe(false);
    expect(SwarmGrantSchema.safeParse({ capability: "web.fetch", scope: ["https://api.example.com/v1"] }).success).toBe(false);
    expect(SwarmGrantSchema.safeParse({ capability: "paseo.read", scope: ["shell"] }).success).toBe(false);
  });

  it("removes unknown team.message recipients without widening access and flags live sessions needing tool reload", () => {
    // #318(a): removing the last scoped recipient drops team.message (never re-adds unrestricted access).
    const cleared = removeRoleRecipient([{ capability: "team.message", scope: ["ghost"] }, { capability: "paseo.read" }], "ghost");
    expect(cleared).toEqual([{ capability: "paseo.read" }]);
    expect(cleared.some(grant => grant.capability === "team.message")).toBe(false);

    // #318(b): removing ghost from [known, ghost] retains [known].
    expect(removeRoleRecipient([{ capability: "team.message", scope: ["dev-1", "ghost"] }], "ghost")).toEqual([
      { capability: "team.message", scope: ["dev-1"] },
    ]);

    // Swarm tool reload detection includes only live members whose Swarm tool access changed.
    const before = baseTeam();
    const swarmChanged = baseTeam([{ capability: "team.message" }, { capability: "swarm.propose" }, { capability: "paseo.read" }, { capability: "swarm.spawn" }]);
    expect(membersWithChangedSwarmTools(before, swarmChanged, new Set(["lead"]))).toEqual(["lead"]);
    expect(membersWithChangedSwarmTools(before, swarmChanged, new Set(["dev-1"]))).toEqual([]);

    const workspaceOnly = baseTeam([
      { capability: "team.message" },
      { capability: "swarm.propose" },
      { capability: "paseo.read" },
      { capability: "files.read", scope: ["src/**"] },
    ]);
    expect(membersWithChangedSwarmTools(before, workspaceOnly, new Set(["lead", "dev-1"]))).toEqual([]);
  });

  it("round-trips Default (omits grants) and Custom (exact grants/scopes) through YAML and JSON preserving comments and 32-grant cap", () => {
    const initialYaml = [
      "# Top comment stays intact",
      "version: 2",
      "id: perm-swarm",
      "workspace: Alpha",
      "goal: Test Role permissions",
      "commonPromptFiles: []",
      "orchestratorMemberId: lead",
      "roles:",
      "  - id: orchestrator",
      "    name: Orchestrator # Role comment",
      "    promptFiles: []",
      "  - id: worker",
      "    name: Worker",
      "    promptFiles: []",
      "members:",
      "  - id: lead",
      "    roleId: orchestrator",
      "    launchSnapshot:",
      "      provider: test",
      "      model: m",
      "  - id: dev-1",
      "    roleId: worker",
      "    launchSnapshot:",
      "      provider: test",
      "      model: m",
      "",
    ].join("\n");

    const customGrants: SwarmGrant[] = [
      { capability: "team.message", scope: ["dev-1"] },
      { capability: "swarm.spawn" },
      { capability: "paseo.read", scope: ["list_providers", "inspect_provider"] },
      { capability: "files.read", scope: ["src/**", "README.md"] },
      { capability: "files.write", scope: ["src/**"] },
      { capability: "shell" },
      { capability: "web.search" },
      { capability: "web.fetch", scope: ["api.github.com"] },
    ];
    const teamWithCustom = baseTeam(customGrants);
    const updatedYaml = serializeTeamConfig("swarm.yaml", teamWithCustom, initialYaml);
    expect(updatedYaml).toContain("# Top comment stays intact");
    expect(updatedYaml).toContain("# Role comment");
    const parsedCustom = ResearchTeamSchema.parse(parseTeamConfig("swarm.yaml", updatedYaml));
    expect(parsedCustom.roles[0]?.grants).toEqual(customGrants);
    expect("grants" in (parsedCustom.roles[1] ?? {})).toBe(false);

    // Switching back to Default omits grants in serialized YAML and JSON.
    const teamBackToDefault = baseTeam(undefined);
    const revertedYaml = serializeTeamConfig("swarm.yaml", teamBackToDefault, updatedYaml);
    const reparsed = parseTeamConfig("swarm.yaml", revertedYaml) as { roles: Array<Record<string, unknown>> };
    expect(Object.hasOwn(reparsed.roles[0]!, "grants")).toBe(false);

    const jsonOut = serializeTeamConfig("swarm.json", teamWithCustom);
    expect(ResearchTeamSchema.parse(parseTeamConfig("swarm.json", jsonOut)).roles[0]?.grants).toEqual(customGrants);

    // Respects the 32-grant cap.
    const thirtyTwo: SwarmGrant[] = Array.from({ length: 32 }, (_, idx) => ({
      capability: "files.read" as const,
      scope: [`dir-${idx}/**`],
    }));
    expect(SwarmGrantsSchema.safeParse(thirtyTwo).success).toBe(true);
    expect(SwarmGrantsSchema.safeParse([...thirtyTwo, { capability: "shell" as const }]).success).toBe(false);
    expect(ResearchTeamSchema.safeParse(baseTeam([...thirtyTwo, { capability: "shell" }])).success).toBe(false);
  });

  it("enforces React Native primitives/theme colors without hex literals, docs accuracy, and 4-locale balance", () => {
    const rolePermSrc = readFileSync(resolve(__dirname, "../client/RolePermissions.tsx"), "utf8");
    expect(rolePermSrc).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    // Their roles come from the shared components: a switch per permission, two tabs for the mode, check boxes for the scope.
    for (const part of ["<SwitchRow", "<Segmented", "<CheckRow"]) expect(rolePermSrc).toContain(part);
    expect(rolePermSrc).not.toMatch(/from\s+["']react-dom["']|<div\b|<input\b|<button\b/);

    for (const locale of Object.entries({ ko, ja, zh })) {
      const [code, res] = locale;
      expect(Object.keys(res.permissions).sort(), code).toEqual(Object.keys(en.permissions).sort());
      for (const cap of Object.keys(en.permissions.capabilities) as (keyof typeof en.permissions.capabilities)[]) {
        expect(Object.keys(res.permissions.capabilities[cap]).sort(), `${code}.${cap}`).toEqual(
          Object.keys(en.permissions.capabilities[cap]).sort(),
        );
      }
      expect(Object.keys(res.createFlow.issues).sort(), code).toEqual(Object.keys(en.createFlow.issues).sort());
    }

    for (const docPath of ["../README.md", "../OVERVIEW.md", "../AGENTS.md", "../docs/limitations.md", "../docs/model-guide.md", "../docs/roles-grants-and-spawning.md"]) {
      const doc = readFileSync(resolve(__dirname, docPath), "utf8");
      expect(doc).not.toMatch(/paseo\.read\s+(selects|filters)\s+native/i);
    }
  });
});
