import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { CREATE_STEPS, createFlowIssues } from "../client/team-create-flow";
import {
  addEditorMember,
  addEditorRole,
  createEditorRoleForMember,
  createTeamEditorDraft,
  removeEditorMember,
  serializeTeamEditorDraft,
  updateEditorMember,
  updateEditorRole,
} from "../client/team-editor-draft";
import { applyResearch } from "../server/research-team";
import { en, ja, ko, zh } from "../shared/messages";
import { ResearchIdSchema, type ResearchTeam } from "../shared/research-team";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup()));
});

function blankDraft(overrides: Partial<ResearchTeam> = {}) {
  return createTeamEditorDraft({
    version: 2,
    id: "research-team",
    workspace: "research",
    goal: "",
    commonPromptFiles: [],
    roles: [],
    members: [],
    orchestratorMemberId: "",
    ...overrides,
  }, {}, false);
}

describe("TASK-040B draft helpers: inline Role creation, sole-Role assignment, and Orchestrator defaulting", () => {
  it("creates a named Role with auto-generated, de-duplicated valid ID and assigns it immediately", () => {
    const withMember = addEditorMember(blankDraft(), true);
    const memberKey = withMember.members[0]!.rowKey;

    const first = createEditorRoleForMember(withMember, memberKey, "Code Reviewer");
    expect(first.roles).toHaveLength(1);
    expect(first.roles[0]).toMatchObject({ id: "code-reviewer", name: "Code Reviewer", promptFiles: [] });
    expect(ResearchIdSchema.safeParse(first.roles[0]!.id).success).toBe(true);
    expect(first.members[0]?.roleId).toBe("code-reviewer");
    expect(first.members[0]?.roleRowKey).toBe(first.roles[0]!.rowKey);

    // Adding a second member when 1 Role exists auto-assigns it; creating another Role de-duplicates the ID.
    const withSecond = addEditorMember(first, true);
    const secondKey = withSecond.members[1]!.rowKey;
    expect(withSecond.members[1]?.roleId).toBe("code-reviewer");
    expect(withSecond.orchestratorMemberId).toBe("member-1");

    const deduped = createEditorRoleForMember(withSecond, secondKey, "Code Reviewer");
    expect(deduped.roles.map(role => role.id)).toEqual(["code-reviewer", "code-reviewer-2"]);
    expect(deduped.members[1]?.roleId).toBe("code-reviewer-2");
    expect(deduped.members[1]?.roleRowKey).toBe(deduped.roles[1]!.rowKey);

    // Non-ASCII / punctuation-only names still produce valid de-duplicated IDs.
    const withThird = addEditorMember(deduped, true);
    const nonAscii = createEditorRoleForMember(withThird, withThird.members[2]!.rowKey, "---");
    expect(nonAscii.roles[2]?.id).toBe("role");
    expect(ResearchIdSchema.safeParse(nonAscii.roles[2]!.id).success).toBe(true);
    const nonAsciiAgain = createEditorRoleForMember(nonAscii, withThird.members[2]!.rowKey, "역할");
    expect(nonAsciiAgain.roles[3]?.id).toBe("role-2");

    // Blank names and unknown member keys are ignored.
    expect(createEditorRoleForMember(first, memberKey, "   ")).toBe(first);
    expect(createEditorRoleForMember(first, 99999, "QA")).toBe(first);
  });

  it("sets first member as Orchestrator, allows changing, and clears without silent replacement on removal", () => {
    const withRoles = addEditorRole(blankDraft());
    const one = addEditorMember(withRoles, true);
    expect(one.orchestratorMemberId).toBe("member-1");
    expect(one.orchestratorRowKey).toBe(one.members[0]!.rowKey);

    const two = addEditorMember(one, true);
    expect(two.orchestratorMemberId).toBe("member-1");

    // Switch Orchestrator to member-2, then remove member-2.
    const switched = { ...two, orchestratorRowKey: two.members[1]!.rowKey, orchestratorMemberId: two.members[1]!.id };
    const afterRemove = removeEditorMember(switched, two.members[1]!.rowKey);
    expect(afterRemove.members.map(member => member.id)).toEqual(["member-1"]);
    expect(afterRemove.orchestratorMemberId).toBe("");
    expect(afterRemove.orchestratorRowKey).toBeNull();
  });
});

describe("TASK-040B createFlowIssues classification and server Apply invariants", () => {
  it("maps every blocking schema error to its step and plain-language issue kind", () => {
    expect(CREATE_STEPS).toEqual(["team", "roles", "members", "review"]);

    // Blank draft flags missing roles, members, and orchestrator.
    expect(createFlowIssues(blankDraft())).toEqual(expect.arrayContaining([
      { step: "roles", kind: "roles", name: expect.any(String) },
      { step: "members", kind: "members", name: expect.any(String) },
      { step: "members", kind: "orchestrator", name: "" },
    ]));

    // Basics issues: bad teamId, empty workspace, bad commonPromptFiles (both path syntax and superRefine checks like PROJECT_STATE.md).
    const badBasics = blankDraft({ id: "bad id!", workspace: "   ", commonPromptFiles: ["../outside.md"] });
    expect(createFlowIssues(badBasics)).toEqual(expect.arrayContaining([
      { step: "team", kind: "teamId", name: "" },
      { step: "team", kind: "workspace", name: "" },
      { step: "team", kind: "paths", name: "" },
    ]));
    expect(createFlowIssues(blankDraft({ commonPromptFiles: ["templates/PROJECT_STATE.md"] }))).toEqual(expect.arrayContaining([
      { step: "team", kind: "paths", name: "" },
    ]));

    // Role issues: empty name, duplicate ID, bad prompt path (normal and package).
    let badRoles = addEditorRole(addEditorRole(blankDraft()));
    badRoles = updateEditorRole(badRoles, badRoles.roles[0]!.rowKey, { id: "dup", name: "", promptFiles: ["../escape.md"] });
    badRoles = updateEditorRole(badRoles, badRoles.roles[1]!.rowKey, { id: "dup", name: "Second", promptFiles: ["templates/PROJECT_STATE.md"] });
    const roleIssues = createFlowIssues(badRoles);
    expect(roleIssues).toEqual(expect.arrayContaining([
      { step: "roles", kind: "roleName", name: "dup" },
      { step: "roles", kind: "rolePaths", name: "dup" },
      { step: "roles", kind: "roleId", name: "Second" },
      { step: "roles", kind: "rolePaths", name: "Second" },
    ]));
    expect(createFlowIssues({
      ...badRoles,
      roles: [{ ...badRoles.roles[0]!, id: "ok", name: "OK", promptFiles: ["../escape.md"] }],
    }, true)).toEqual(expect.arrayContaining([
      { step: "roles", kind: "rolePaths", name: "OK" },
    ]));

    // Member & orchestrator issues: missing role, missing provider/model, duplicate member ID, cleared orchestrator.
    let badMembers = addEditorMember(addEditorMember(addEditorRole(addEditorRole(blankDraft())), true), true);
    badMembers = updateEditorRole(badMembers, badMembers.roles[0]!.rowKey, { name: "One" });
    badMembers = updateEditorRole(badMembers, badMembers.roles[1]!.rowKey, { name: "Two" });
    badMembers = updateEditorMember(badMembers, badMembers.members[1]!.rowKey, {
      id: "member-1",
      roleId: badMembers.roles[0]!.id,
      roleRowKey: badMembers.roles[0]!.rowKey,
      launchSnapshot: { provider: "test", model: "m" },
    });
    badMembers = removeEditorMember(badMembers, badMembers.members[0]!.rowKey);
    // Add a second unassigned member without launch settings, and give it the same ID to test duplicate memberId too.
    badMembers = addEditorMember(badMembers, true);
    badMembers = updateEditorMember(badMembers, badMembers.members[1]!.rowKey, { id: "member-1" });
    const memberIssues = createFlowIssues(badMembers);
    expect(memberIssues).toEqual(expect.arrayContaining([
      { step: "members", kind: "orchestrator", name: "" },
      { step: "members", kind: "memberId", name: "member-1" },
      { step: "members", kind: "memberRole", name: "member-1" },
      { step: "members", kind: "provider", name: "member-1" },
      { step: "members", kind: "model", name: "member-1" },
    ]));

    // Valid guided draft returns zero blocking issues even with empty promptFiles & commonPromptFiles.
    let valid = addEditorRole(blankDraft());
    valid = updateEditorRole(valid, valid.roles[0]!.rowKey, { name: "Architect" });
    valid = addEditorMember(valid, true);
    valid = updateEditorMember(valid, valid.members[0]!.rowKey, { launchSnapshot: { provider: "test", model: "m" } });
    expect(createFlowIssues(valid)).toEqual([]);
  });

  it("applies guided-flow output to YAML with idle sessions, zero sent tasks, and zero directory inference", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    // Put an unreferenced role prompt on disk to verify zero directory scanning/inference.
    await mkdir(join(f.root, "prompts/extra"), { recursive: true });
    await writeFile(join(f.root, "prompts/extra/unused-role.md"), "Must never be inferred\n");

    let draft = addEditorRole(blankDraft({ id: "guided-swarm", goal: "Ship feature" }));
    draft = updateEditorRole(draft, draft.roles[0]!.rowKey, { name: "Lead" });
    draft = addEditorMember(draft, true);
    draft = updateEditorMember(draft, draft.members[0]!.rowKey, { launchSnapshot: { provider: "test", model: "m" } });
    const { team, bindings } = serializeTeamEditorDraft(draft);

    const result = await applyResearch({ workspaceId: "wks", team, bindings }, f.ctx);
    expect(existsSync(result.file)).toBe(true);
    expect(result.file).toMatch(/\.ya?ml$/);
    const saved = parse(await readFile(result.file, "utf8")) as ResearchTeam;
    expect(saved.id).toBe("guided-swarm");
    expect(saved.roles.map(role => role.id)).toEqual(["role-1"]);
    expect(saved.roles[0]?.promptFiles).toEqual([]);
    expect(f.creates).toHaveLength(1);
    expect(f.agents[0]?.status).toBe("idle");
    expect(f.sends).toEqual([]);
  });

  it("keeps createFlow keys and placeholders matched across en/ko/ja/zh and uses theme colors without hex literals", () => {
    const stepKeys = Object.keys(en.createFlow.steps).sort();
    const issueKeys = Object.keys(en.createFlow.issues).sort();
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(Object.keys(resource.createFlow).sort(), locale).toEqual(Object.keys(en.createFlow).sort());
      expect(Object.keys(resource.createFlow.steps).sort(), locale).toEqual(stepKeys);
      expect(Object.keys(resource.createFlow.issues).sort(), locale).toEqual(issueKeys);
      expect(resource.createFlow.progress, locale).toContain("{{step}}");
      expect(resource.createFlow.progress, locale).toContain("{{total}}");
      for (const key of ["roleId", "roleName", "rolePaths", "memberId", "memberRole", "provider", "model", "launch"] as const) {
        expect(resource.createFlow.issues[key], `${locale}.issues.${key}`).toContain("{{name}}");
      }
    }
    for (const locale of [ko, ja, zh]) {
      expect(locale.createFlow.next).not.toBe(en.createFlow.next);
      expect(locale.createFlow.noCommonPrompts).not.toBe(en.createFlow.noCommonPrompts);
    }

    for (const file of ["../client/ResearchTeam.tsx", "../client/team-create-flow.ts"]) {
      const source = readFileSync(resolve(__dirname, file), "utf8");
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(source).not.toContain("localStorage");
      expect(source).not.toContain("AsyncStorage");
    }
  });
});
