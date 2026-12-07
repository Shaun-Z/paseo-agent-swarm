import { describe, expect, it } from "vitest";
import {
  addEditorMember, addEditorRole, createTeamEditorDraft, removeEditorMember, removeEditorRole,
  serializeTeamEditorDraft, updateEditorMember, updateEditorRole, type TeamEditorDraft,
} from "../client/team-editor-draft";
import { ResearchTeamSchema, type ResearchTeam } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";

const teamWith = (overrides: Partial<ResearchTeam> = {}): ResearchTeam => ({ ...teamFixture(), ...overrides });
const serialized = (draft: TeamEditorDraft) => serializeTeamEditorDraft(draft);
const roleRow = (draft: TeamEditorDraft, id: string) => {
  const role = draft.roles.find(entry => entry.id === id);
  if (!role) throw new Error(`role ${id} missing`);
  return role;
};
const memberRow = (draft: TeamEditorDraft, id: string) => {
  const member = draft.members.find(entry => entry.id === id);
  if (!member) throw new Error(`member ${id} missing`);
  return member;
};
const bindingsOf = (draft: TeamEditorDraft) => serialized(draft).bindings;

describe("#2 editor rows keep stable, client-only keys", () => {
  it("round-trips a team and its bindings without leaking row metadata", () => {
    const team = teamWith(), bindings = { lead: "profile-a", "coder-a": "profile-b" };
    const draft = createTeamEditorDraft(team, bindings);

    const result = serialized(draft);

    expect(result.team).toEqual(team);
    expect(result.bindings).toEqual(bindings);
    const wire = JSON.stringify(result);
    for (const metadata of ["rowKey", "roleRowKey", "profileBinding", "nextRowKey", "orchestratorRowKey", "\"saved\""]) expect(wire).not.toContain(metadata);
  });

  it("assigns distinct keys that do not change when other rows are edited", () => {
    const draft = createTeamEditorDraft(teamWith());
    const keys = [...draft.roles, ...draft.members].map(row => row.rowKey);
    expect(new Set(keys).size).toBe(keys.length);
    const memberKey = memberRow(draft, "coder-b").rowKey;
    const roleKey = roleRow(draft, "programmer").rowKey;

    const edited = updateEditorRole(updateEditorMember(draft, memberKey, { name: "Renamed" }), roleKey, { name: "Coder" });

    expect(memberRow(edited, "coder-b").rowKey).toBe(memberKey);
    expect(roleRow(edited, "programmer").rowKey).toBe(roleKey);
  });

  it("re-points only the edited Role row's members", () => {
    const base = createTeamEditorDraft(teamWith());
    const draft = updateEditorRole(base, roleRow(base, "anchor").rowKey, { id: "lead-role" });

    expect(serialized(draft).team.members.map(member => [member.id, member.roleId])).toEqual([["lead", "lead-role"], ["coder-a", "programmer"], ["coder-b", "programmer"]]);
    expect(ResearchTeamSchema.safeParse(serialized(draft).team).success).toBe(true);
  });

  it("never captures another Role's members when typing through its existing ID", () => {
    const base = createTeamEditorDraft(teamWith());
    const programmerKey = roleRow(base, "programmer").rowKey;
    // Give the anchor row the programmer row's current ID: two rows now share "programmer".
    const duplicated = updateEditorRole(base, roleRow(base, "anchor").rowKey, { id: "programmer" });
    expect(serialized(duplicated).team.members.map(member => member.roleId)).toEqual(["programmer", "programmer", "programmer"]);

    // Renaming the programmer row must move only its own members, not the anchor row's.
    const renamed = updateEditorRole(duplicated, programmerKey, { id: "coder" });

    expect(serialized(renamed).team.members.map(member => [member.id, member.roleId])).toEqual([["lead", "programmer"], ["coder-a", "coder"], ["coder-b", "coder"]]);
  });

  it("keeps duplicate Role IDs as distinct rows and flags them in validation", () => {
    const base = createTeamEditorDraft(teamWith());
    const duplicated = updateEditorRole(base, roleRow(base, "anchor").rowKey, { id: "programmer" });

    expect(duplicated.roles).toHaveLength(2);
    expect(new Set(duplicated.roles.map(role => role.rowKey)).size).toBe(2);
    const result = ResearchTeamSchema.safeParse(serialized(duplicated).team);
    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(expect.objectContaining({ path: ["roles", 1, "id"], message: "duplicate id" }));
  });

  it("adds roles with fresh ids and unique keys", () => {
    const draft = addEditorRole(addEditorRole(createTeamEditorDraft(teamWith())));
    expect(draft.roles.map(role => role.id)).toEqual(["anchor", "programmer", "role-1", "role-2"]);
    const keys = draft.roles.map(role => role.rowKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("clears members when their Role row is removed", () => {
    const base = createTeamEditorDraft(teamWith());
    const withoutProgrammer = removeEditorRole(base, roleRow(base, "programmer").rowKey);

    expect(serialized(withoutProgrammer).team.members.map(member => [member.id, member.roleId])).toEqual([["lead", "anchor"], ["coder-a", ""], ["coder-b", ""]]);
    expect(ReportProblems(withoutProgrammer)).toContain("unknown role");
  });

  it("follows a Role ID rename for its own members only", () => {
    const base = createTeamEditorDraft(teamWith());
    const renamed = updateEditorRole(base, roleRow(base, "programmer").rowKey, { id: "builder" });

    expect(serialized(renamed).team.roles.map(role => role.id)).toEqual(["anchor", "builder"]);
    expect(serialized(renamed).team.members.filter(member => member.roleId === "builder").map(member => member.id)).toEqual(["coder-a", "coder-b"]);
  });
});

function ReportProblems(draft: TeamEditorDraft): string {
  const result = ResearchTeamSchema.safeParse(serialized(draft).team);
  return result.success ? "" : result.error.issues.map(issue => issue.message).join("\n");
}

describe("#3 Profile bindings follow member rows", () => {
  it("moves a binding when the member is renamed", () => {
    const draft = createTeamEditorDraft(teamWith(), { lead: "profile-a", "coder-a": "profile-b" });
    const renamed = updateEditorMember(draft, memberRow(draft, "coder-a").rowKey, { id: "coder-x" });

    const bindings = bindingsOf(renamed);
    expect(bindings).toEqual({ lead: "profile-a", "coder-x": "profile-b" });
    expect(serialized(renamed).team.members.map(member => member.id)).toContain("coder-x");
  });

  it("drops the binding with the deleted row so a reused ID starts unbound", () => {
    const draft = createTeamEditorDraft(teamWith(), { "coder-a": "profile-b" });
    const removed = removeEditorMember(draft, memberRow(draft, "coder-a").rowKey);
    expect(bindingsOf(removed)).not.toHaveProperty("coder-a");

    const withMember = addEditorMember(removed);
    const reAdded = updateEditorMember(withMember, withMember.members.at(-1)!.rowKey, { id: "coder-a" });
    expect(bindingsOf(reAdded)["coder-a"]).toBe("");
  });

  it("keeps an explicit empty binding and omits rows without one", () => {
    expect(bindingsOf(createTeamEditorDraft(teamWith(), {}))).toEqual({});
    expect(bindingsOf(createTeamEditorDraft(teamWith(), { lead: "" }))).toEqual({ lead: "" });
    const draft = createTeamEditorDraft(teamWith(), { lead: "profile-a" });
    expect(bindingsOf(updateEditorMember(draft, memberRow(draft, "lead").rowKey, { name: "Renamed" }))).toEqual({ lead: "profile-a" });
  });

  it("keeps runtime bindings omitted for an existing imported definition with no supplied binding", () => {
    // A Project-level definition is editable before Apply; an untouched member must not detach its runtime Profile.
    const draft = createTeamEditorDraft(teamWith(), {}, false);
    expect(bindingsOf(draft)).toEqual({});
    const edited = updateEditorMember(draft, memberRow(draft, "coder-a").rowKey, { name: "Renamed" });
    expect(bindingsOf(edited)).toEqual({});
    // A newly added row still sends the explicit sentinel, so a reused ID starts unbound.
    expect(bindingsOf(addEditorMember(edited))).toEqual({ "member-1": "" });
  });

  it("keeps the orchestrator pointing at the renamed member and clears it on delete", () => {
    const draft = createTeamEditorDraft(teamWith());
    const renamed = updateEditorMember(draft, memberRow(draft, "lead").rowKey, { id: "orchestrator" });
    expect(renamed.orchestratorMemberId).toBe("orchestrator");

    const removed = removeEditorMember(renamed, memberRow(renamed, "orchestrator").rowKey);
    expect(removed.orchestratorMemberId).toBe("");
    expect(serialized(removed).team.members.map(member => member.id)).toEqual(["coder-a", "coder-b"]);
  });

  it("adds members with fresh ids, auto-assigns only a sole Role in guided mode, and defaults only the first guided member as Orchestrator", () => {
    // Non-guided (tabbed) editor keeps linking to the first Role row.
    const multiRoleDraft = addEditorMember(createTeamEditorDraft(teamWith()));
    const addedMulti = multiRoleDraft.members.at(-1)!;
    expect(addedMulti.id).toBe("member-1");
    expect(addedMulti.roleId).toBe("anchor");
    expect(addedMulti.saved).toBe(false);
    expect(bindingsOf(multiRoleDraft)["member-1"]).toBe("");
    // A fresh row starts with an empty launch snapshot, which validation reports until it is configured.
    expect(ResearchTeamSchema.safeParse(serialized(multiRoleDraft).team).success).toBe(false);
    const configured = updateEditorMember(multiRoleDraft, addedMulti.rowKey, { launchSnapshot: { provider: "test", model: "m" } });
    expect(ResearchTeamSchema.safeParse(serialized(configured).team).success).toBe(true);

    // Guided mode: 0 or 2+ Roles -> unassigned; sole Role -> auto-assigned; first member -> Orchestrator.
    const emptyDraft = createTeamEditorDraft({
      version: 2, id: "blank", workspace: "research", goal: "",
      commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "",
    }, {}, false);
    const firstNoRole = addEditorMember(emptyDraft, true);
    expect(firstNoRole.members[0]?.roleId).toBe("");
    expect(firstNoRole.orchestratorMemberId).toBe("member-1");

    const twoRoles = addEditorRole(addEditorRole(emptyDraft));
    expect(addEditorMember(twoRoles, true).members[0]?.roleId).toBe("");

    const soleRoleDraft = addEditorRole(emptyDraft);
    const soleRole = soleRoleDraft.roles[0]!;
    const firstWithSole = addEditorMember(soleRoleDraft, true);
    expect(firstWithSole.members[0]?.roleId).toBe(soleRole.id);
    expect(firstWithSole.members[0]?.roleRowKey).toBe(soleRole.rowKey);
    expect(firstWithSole.orchestratorMemberId).toBe("member-1");
  });
});
