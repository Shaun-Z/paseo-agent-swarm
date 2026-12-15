import { CreateStepSchema } from "../shared/create-draft";
import { draftLaunchIssues } from "../shared/swarm-draft";
import type { ProviderCatalogSnapshot } from "../shared/provider-catalog";
import { PackageResearchTeamSchema, ResearchTeamSchema, researchTeamRelationIssues } from "../shared/research-team";
import { serializeTeamEditorDraft, type TeamEditorDraft } from "./team-editor-draft";
import { unknownRoleRecipients } from "./role-permissions";

export const CREATE_STEPS = CreateStepSchema.options;
export type CreateStep = typeof CREATE_STEPS[number];
type IssueKind = "teamId" | "workspace" | "paths" | "roles" | "roleId" | "roleName" | "rolePaths" | "roleGrants" | "roleRecipients" | "members" | "memberId" | "memberRole" | "provider" | "model" | "launch" | "orchestrator" | "settings" | "availableProvider" | "availableModel" | "availableMode" | "availableThinking";
export type CreateIssue = { step: Exclude<CreateStep, "review">; name: string } &
  ({ kind: "roleRecipients"; recipient: string } | { kind: Exclude<IssueKind, "roleRecipients"> });

/** An issue with the row of the Role or member that it is about. */
export type LocatedIssue = CreateIssue & { rowKey?: number };

/** Derive blocking issues from the same schema Apply uses, without changing the draft. */
export function createFlowIssues(draft: TeamEditorDraft, inPackage = false, catalog?: ProviderCatalogSnapshot): CreateIssue[] {
  return once(everyIssue(draft, inPackage, catalog)).map(({ rowKey: _, ...issue }) => issue);
}

// The order of the fields on the page of each step.
const ORDER: readonly IssueKind[] = ["teamId", "workspace", "paths", "settings", "roles", "roleId", "roleName", "rolePaths", "roleGrants", "roleRecipients",
  "orchestrator", "members", "memberId", "memberRole", "provider", "availableProvider", "model", "availableModel", "availableMode", "availableThinking", "launch"];

/** The issues as the page names them: in its order, and without those that only follow from another one. */
export function locatedIssues(draft: TeamEditorDraft, inPackage = false, catalog?: ProviderCatalogSnapshot): LocatedIssue[] {
  const issues = everyIssue(draft, inPackage, catalog), wrongIds = new Set(issues.filter(issue => issue.kind === "roleId").map(issue => issue.rowKey));
  // The member has a Role. Only the ID of that Role is wrong, and the Role says so itself.
  const follows = (issue: LocatedIssue) => issue.kind === "memberRole" && draft.members.some(member => member.rowKey === issue.rowKey && member.roleRowKey !== null && wrongIds.has(member.roleRowKey));
  // Without a row it is about the top of the page.
  const row = ({ step, rowKey }: LocatedIssue) => step === "team" ? -1 : draft[step].findIndex(entry => entry.rowKey === rowKey);
  return once(issues.filter(issue => !follows(issue)).sort((a, b) => CREATE_STEPS.indexOf(a.step) - CREATE_STEPS.indexOf(b.step) || row(a) - row(b) || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind)));
}
const once = (issues: LocatedIssue[]) => issues.filter((issue, index) => issues.findIndex(other => other.step === issue.step && other.kind === issue.kind &&
  other.name === issue.name && (issue.kind !== "roleRecipients" || (other.kind === "roleRecipients" && other.recipient === issue.recipient))) === index);

function everyIssue(draft: TeamEditorDraft, inPackage: boolean, catalog?: ProviderCatalogSnapshot): LocatedIssue[] {
  const team = serializeTeamEditorDraft(draft).team;
  const parsed = (inPackage ? PackageResearchTeamSchema : ResearchTeamSchema).safeParse(team);
  const allIssues = [...(parsed.success ? [] : parsed.error.issues), ...researchTeamRelationIssues(team, inPackage)];
  const issues = allIssues.map((issue): LocatedIssue => {
    const [field, index, property, launchField] = issue.path;
    if (field === "roles") {
      const role = typeof index === "number" ? draft.roles[index] : undefined;
      return { step: "roles", ...(role && { rowKey: role.rowKey }), name: role?.name || role?.id || String(Number(index) + 1),
        kind: !role ? "roles" : property === "id" ? "roleId" : property === "name" ? "roleName" : property === "grants" ? "roleGrants" : "rolePaths" };
    }
    if (field === "members") {
      const member = typeof index === "number" ? draft.members[index] : undefined;
      return { step: "members", ...(member && { rowKey: member.rowKey }), name: member?.name || member?.id || String(Number(index) + 1),
        kind: !member ? "members" : property === "id" ? "memberId" : property === "roleId" ? "memberRole"
          : launchField === "provider" ? "provider" : launchField === "model" ? "model" : "launch" };
    }
    return { step: field === "orchestratorMemberId" ? "members" : "team", name: "",
      kind: field === "id" ? "teamId" : field === "workspace" ? "workspace" : field === "orchestratorMemberId" ? "orchestrator"
        : field === "commonPromptFiles" || field === "recordFiles" ? "paths" : "settings" };
  });
  const memberIds = draft.members.map(member => member.id.trim());
  for (const role of draft.roles) for (const recipient of unknownRoleRecipients(role.grants, memberIds)) {
    issues.push({ step: "roles", kind: "roleRecipients", rowKey: role.rowKey, name: role.name || role.id, recipient });
  }
  if (catalog) for (const member of draft.members) {
    const kinds = { provider: "availableProvider", model: "availableModel", modeId: "availableMode", thinkingOptionId: "availableThinking" } as const;
    for (const field of draftLaunchIssues(member.launchSnapshot, catalog)) {
      if (member.launchSnapshot[field]?.trim()) issues.push({ step: "members", rowKey: member.rowKey, name: member.name || member.id, kind: kinds[field] });
    }
  }
  return issues;
}
