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

/** Derive blocking issues from the same schema Apply uses, without changing the draft. */
export function createFlowIssues(draft: TeamEditorDraft, inPackage = false, catalog?: ProviderCatalogSnapshot): CreateIssue[] {
  const team = serializeTeamEditorDraft(draft).team;
  const parsed = (inPackage ? PackageResearchTeamSchema : ResearchTeamSchema).safeParse(team);
  const allIssues = [...(parsed.success ? [] : parsed.error.issues), ...researchTeamRelationIssues(team, inPackage)];
  const issues = allIssues.map((issue): CreateIssue => {
    const [field, index, property, launchField] = issue.path;
    if (field === "roles") {
      const role = typeof index === "number" ? draft.roles[index] : undefined;
      return { step: "roles", name: role?.name || role?.id || String(Number(index) + 1),
        kind: !role ? "roles" : property === "id" ? "roleId" : property === "name" ? "roleName" : property === "grants" ? "roleGrants" : "rolePaths" };
    }
    if (field === "members") {
      const member = typeof index === "number" ? draft.members[index] : undefined;
      return { step: "members", name: member?.name || member?.id || String(Number(index) + 1),
        kind: !member ? "members" : property === "id" ? "memberId" : property === "roleId" ? "memberRole"
          : launchField === "provider" ? "provider" : launchField === "model" ? "model" : "launch" };
    }
    return { step: field === "orchestratorMemberId" ? "members" : "team", name: "",
      kind: field === "id" ? "teamId" : field === "workspace" ? "workspace" : field === "orchestratorMemberId" ? "orchestrator"
        : field === "commonPromptFiles" || field === "recordFiles" ? "paths" : "settings" };
  });
  const memberIds = draft.members.map(member => member.id.trim());
  for (const role of draft.roles) for (const recipient of unknownRoleRecipients(role.grants, memberIds)) {
    issues.push({ step: "roles", kind: "roleRecipients", name: role.name || role.id, recipient });
  }
  if (catalog) for (const member of draft.members) {
    const kinds = { provider: "availableProvider", model: "availableModel", modeId: "availableMode", thinkingOptionId: "availableThinking" } as const;
    for (const field of draftLaunchIssues(member.launchSnapshot, catalog)) {
      if (member.launchSnapshot[field]?.trim()) issues.push({ step: "members", name: member.name || member.id, kind: kinds[field] });
    }
  }
  return issues.filter((issue, index) => issues.findIndex(other => other.step === issue.step && other.kind === issue.kind &&
    other.name === issue.name && (issue.kind !== "roleRecipients" || (other.kind === "roleRecipients" && other.recipient === issue.recipient))) === index);
}
