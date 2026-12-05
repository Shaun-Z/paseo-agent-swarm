import { GeneratedLimitSchema, generatedRequestMode } from "./generated-profiles";
import { z } from "zod";
import { type ModelGuide, modelGuideKey, modelGuideRouteEntries, modelGuideRouteMetrics } from "./model-guide";
import { providerCatalogEntries, type ProviderCatalogSnapshot } from "./provider-catalog";
import { canonical, LaunchSchema, ResearchIdSchema, type ResearchTeam } from "./research-team";
import { deniedCapabilityIssue, missingGrantInstruction, SwarmGrantsSchema, type SwarmGrant } from "./swarm-grants";
import { proposalIssuePath, proposalSecretIssues, utf8Bytes } from "./swarm-proposal";
import { providerReadinessError } from "./validate";

const text = z.string().trim().min(1);
const id = ResearchIdSchema;
const reference = z.string().trim().regex(/^[^/\s]+\/\S+$/, "Use a provider/model reference");
const tier = z.enum(["economy", "balanced", "premium", "custom"]);
const launch = LaunchSchema.omit({ featureValues: true });
const header = {
  kind: z.literal("members").optional(), schemaVersion: z.literal(2).optional(),
  title: text, rationale: text, recommendedCompositionId: id, recommendationRationale: text.optional(),
};
const referenceFields = { title: text, url: z.url({ protocol: /^https?$/ }).optional(), note: text.optional() };
const roleFields = { id, name: text, promptBody: z.string().min(1).refine(body => utf8Bytes(body) <= 64 * 1024, "Prompt exceeds 64 KiB") };
const memberFields = { id, roleId: id, name: text.optional(), knowledgeRefs: z.array(reference).max(16) };
const compositionFields = { id, label: text, tier, rationale: text };
const member = z.strictObject({ ...memberFields, launchSnapshot: launch.strict() });
const composition = z.strictObject({ ...compositionFields, members: z.array(member).min(1).max(8) });
export const MemberProposalV2Schema = z.strictObject({
  ...header, references: z.array(z.strictObject(referenceFields)).optional(),
  roles: z.array(z.strictObject({ ...roleFields, grants: SwarmGrantsSchema })).max(8),
  compositions: z.array(composition).min(2).max(4),
});

// Preserve unknown fields until the shared redacted scan has run.
export const MemberProposalV2ToolSchema = z.looseObject({
  ...header, references: z.array(z.looseObject(referenceFields)).optional(),
  roles: z.array(z.looseObject({ ...roleFields, grants: z.array(z.looseObject({
    capability: text.describe("files.read, files.write, shell, web.search, web.fetch, team.message, swarm.propose, or paseo.read"),
    scope: z.unknown().optional().describe("Optional array of Project-relative globs for files, HTTPS hostnames for web.fetch, recipients for team.message, or list_providers/list_models/inspect_provider for paseo.read. team.message also accepts '*'."),
  })) })),
  compositions: z.array(z.looseObject({ ...compositionFields, members: z.array(z.looseObject({ ...memberFields, launchSnapshot: launch.loose() })) })),
});

const issueSchema = z.object({ path: z.string(), message: z.string() });
export const CompositionEstimateSchema = z.object({
  id, knownSum: z.number().int().nonnegative(), missingMemberIds: z.array(id),
  knowledge: z.array(z.object({ reference, status: z.enum(["current", "stale", "missing"]) })),
});
export const SelectionOverrideSchema = z.strictObject({
  provider: text.optional(), model: text.optional(),
  modeId: text.nullable().optional(), thinkingOptionId: text.nullable().optional(),
  featureValues: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])).nullable().optional(),
});
export const SelectionRoleOverrideSchema = z.strictObject({
  name: roleFields.name.optional(),
  promptBody: roleFields.promptBody.refine(body => body.trim().length > 0, "Role prompt cannot be blank").optional(),
  grants: SwarmGrantsSchema.optional(),
});
export const MemberSelectionEditsSchema = z.strictObject({
  removedMemberIds: z.array(id).max(8).optional(),
  removedRoleIds: z.array(id).max(8).optional(),
  roleOverrides: z.record(id, SelectionRoleOverrideSchema).optional(),
});
export type MemberSelectionEdits = z.infer<typeof MemberSelectionEditsSchema>;
export const MemberSelectionSchema = z.object({
  proposalId: z.uuid(), sequence: z.number().int().positive(), compositionId: id,
  proposalHash: z.hash("sha256").optional(),
  modelGuideHash: z.hash("sha256").optional(),
  overrides: z.record(id, SelectionOverrideSchema), edits: MemberSelectionEditsSchema.optional(), createdAt: z.iso.datetime(),
});
export const StoredMemberProposalV2Schema = z.object({
  kind: z.literal("members"), schemaVersion: z.literal(2), id: z.uuid(), createdAt: z.iso.datetime(), fromMemberId: id, fromAgentId: text,
  proposal: MemberProposalV2Schema, estimates: z.array(CompositionEstimateSchema),
});
export const MemberProposalV2ViewSchema = StoredMemberProposalV2Schema.extend({
  status: z.enum(["valid", "stale", "unavailable"]), issues: z.array(issueSchema),
  selection: MemberSelectionSchema.nullable(),
  selectionHash: z.hash("sha256").optional(),
  selectionEstimate: CompositionEstimateSchema.optional(),
  approval: z.enum(["approved", "failed"]).optional(),
  memberLimits: z.array(z.object({
    compositionId: id, memberId: id, limit: GeneratedLimitSchema,
  })).optional(),
});

export type MemberProposalV2 = z.infer<typeof MemberProposalV2Schema>;
export type SelectionOverride = z.infer<typeof SelectionOverrideSchema>;
type Launch = z.infer<typeof LaunchSchema>;
type Issue = z.infer<typeof issueSchema>;

export function estimateCompositions(proposal: MemberProposalV2, guide: ModelGuide | undefined, now: Date) {
  const lookup = modelGuideRouteEntries(guide);
  const byRef = new Map(guide?.entries.flatMap(entry => entry.routes.map(route => [`${route.provider}/${route.model}` as string, entry] as const)));
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const staleTime = (guide?.staleAfterDays ?? 90) * 86_400_000;
  return proposal.compositions.map(composition => {
    let knownSum = 0;
    const missingMemberIds = [];
    for (const entry of composition.members) {
      const model = lookup.get(modelGuideKey(entry.launchSnapshot));
      if (model) knownSum += modelGuideRouteMetrics(model.entry, model.route).costTier.value;
      else missingMemberIds.push(entry.id);
    }
    const knowledge = [...new Set(composition.members.flatMap(entry => entry.knowledgeRefs))].map(ref => {
      const entry = byRef.get(ref);
      const status = !entry ? "missing" : today - Date.parse(entry.verifiedAt) > staleTime ? "stale" : "current";
      return { reference: ref, status } as const;
    });
    return { id: composition.id, knownSum, missingMemberIds, knowledge };
  });
}

export function proposalLaunchIssues(launch: Launch, snapshot: ProviderCatalogSnapshot | undefined, path: string, generatedRequest = false): Issue[] {
  const provider = providerCatalogEntries(snapshot).find(entry => entry.provider === launch.provider);
  const error = providerReadinessError(provider);
  if (error) return [{ path: `${path}.provider`, message: `Provider ${error}` }];
  const model = provider?.models?.find(model => model.id === launch.model && model.isSelectable !== false);
  const issues: Issue[] = [];
  if (!model) issues.push({ path: `${path}.model`, message: "Model is unavailable or not selectable" });
  const requiredMode = generatedRequest ? generatedRequestMode(launch.provider) : undefined;
  const modes = (provider?.modes ?? []).map(entry => entry.id).filter(id => !requiredMode || id === requiredMode).sort();
  if (launch.modeId && !modes.includes(launch.modeId)) issues.push({ path: `${path}.modeId`,
    message: `Mode is not available for ${requiredMode ? "generated members on " : ""}${launch.provider}${model ? `/${model.id}` : ""}. ${modes.length ? `Accepted modeId: ${modes.join(", ")}.` : "Omit modeId."}` });
  const thinking = model?.thinkingOptions?.map(entry => entry.id).sort() ?? [];
  if (launch.thinkingOptionId && model && !thinking.includes(launch.thinkingOptionId)) issues.push({ path: `${path}.thinkingOptionId`,
    message: `Thinking option is not available for ${launch.provider}/${model.id}. ${thinking.length ? `Accepted thinkingOptionId: ${thinking.join(", ")}.` : "Omit thinkingOptionId."}` });
  return issues;
}

function disallowedGrantIssues(input: unknown): Issue[] {
  if (!input || typeof input !== "object" || !("roles" in input) || !Array.isArray(input.roles)) return [];
  return input.roles.flatMap((role, i) => Array.isArray(role?.grants) ? role.grants.flatMap((grant: unknown, j: number) => {
    const message = deniedCapabilityIssue(grant);
    return message ? [{ path: `roles.${i}.grants.${j}.capability`, message }] : [];
  }) : []);
}

export function withinSwarmGrant(child: SwarmGrant, parent: readonly SwarmGrant[] | undefined) {
  if (child.capability === "swarm.spawn") return parent?.some(grant => grant.capability === "swarm.spawn") ?? false;
  if (!parent || !["team.message", "swarm.propose", "paseo.read"].includes(child.capability)) return true;
  if (child.capability === "team.message") {
    const grants = parent.filter(entry => entry.capability === "team.message");
    if (grants.some(grant => grant.scope === undefined || grant.scope === "*")) return true;
    return Array.isArray(child.scope) && child.scope.every(recipient => grants.some(grant => Array.isArray(grant.scope) && grant.scope.includes(recipient)));
  }
  if (child.capability === "paseo.read") {
    const grants = parent.filter(entry => entry.capability === "paseo.read");
    if (grants.some(grant => grant.scope === undefined)) return true;
    return child.scope?.every(tool => grants.some(grant => grant.scope?.includes(tool))) ?? false;
  }
  return parent.some(grant => grant.capability === child.capability);
}

export function validateMemberProposalV2(
  input: unknown, team: Pick<ResearchTeam, "roles" | "members">, snapshot: ProviderCatalogSnapshot | undefined,
  guide?: ModelGuide, now = new Date(), parentGrants?: readonly SwarmGrant[],
  options: { parentRoleId?: string; generatedRequest?: boolean } = {},
) {
  const rejected = proposalSecretIssues(input);
  if (rejected.length) return { issues: rejected };
  if (utf8Bytes(JSON.stringify(input) ?? "") > 256 * 1024) return { issues: [{ path: "$", message: "Proposal exceeds 256 KiB" }] };
  const denied = disallowedGrantIssues(input);
  if (denied.length) return { issues: denied };
  const parsed = MemberProposalV2Schema.safeParse(input);
  if (!parsed.success) return { issues: parsed.error.issues.map(issue => ({
    path: proposalIssuePath(issue.path), message: issue.code === "custom" ? issue.message : "Invalid proposal v2 field",
  })) };
  const proposal = parsed.data, issues: Issue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  const roleIds = new Set(team.roles.map(role => role.id.toLowerCase()));
  const roleReferences = new Set([...team.roles, ...proposal.roles].map(role => role.id));
  proposal.roles.forEach((role, index) => {
    const key = role.id.toLowerCase();
    if (roleIds.has(key)) add(`roles.${index}.id`, "Role ID already exists");
    roleIds.add(key);
    role.grants.forEach((grant, grantIndex) => {
      const missing = missingGrantInstruction(grant, options.parentRoleId ?? "Orchestrator", value => withinSwarmGrant(value, parentGrants));
      if (missing) add(`roles.${index}.grants.${grantIndex}`, `Swarm grant exceeds the Orchestrator's current grant. ${missing}`);
    });
  });

  const compositionIds = new Set<string>();
  proposal.compositions.forEach((choice, index) => {
    const key = choice.id.toLowerCase(), path = `compositions.${index}`;
    if (compositionIds.has(key)) add(`${path}.id`, "Composition ID already exists");
    compositionIds.add(key);
    const memberIds = new Set(team.members.map(entry => entry.id.toLowerCase()));
    choice.members.forEach((entry, memberIndex) => {
      const memberPath = `${path}.members.${memberIndex}`, memberKey = entry.id.toLowerCase();
      if (memberIds.has(memberKey)) add(`${memberPath}.id`, "Member ID already exists");
      memberIds.add(memberKey);
      if (!roleReferences.has(entry.roleId)) add(`${memberPath}.roleId`, "Role ID is unknown");
      issues.push(...proposalLaunchIssues(entry.launchSnapshot, snapshot, `${memberPath}.launchSnapshot`, options.generatedRequest));
    });
  });

  const estimates = estimateCompositions(proposal, guide, now);
  const recommended = estimates.find(item => item.id === proposal.recommendedCompositionId);
  if (!recommended) add("recommendedCompositionId", "Recommended composition ID is unknown");
  else if (!proposal.recommendationRationale && estimates.some(item =>
    item.id !== recommended.id && !item.missingMemberIds.length && (recommended.missingMemberIds.length || item.knownSum < recommended.knownSum))) {
    add("recommendationRationale", "Explain why the recommended composition differs from the lowest known cost");
  }
  return issues.length ? { issues } : { proposal, issues, estimates };
}

export function applySelectionOverride(base: Launch, override?: SelectionOverride): Launch {
  const next: Launch = { ...base, ...override, modeId: override?.modeId === null ? undefined : override?.modeId ?? base.modeId,
    thinkingOptionId: override?.thinkingOptionId === null ? undefined : override?.thinkingOptionId ?? base.thinkingOptionId,
    featureValues: override?.featureValues === null ? undefined : override?.featureValues ?? base.featureValues };
  if (next.modeId === undefined) delete next.modeId;
  if (next.thinkingOptionId === undefined) delete next.thinkingOptionId;
  if (next.featureValues === undefined) delete next.featureValues;
  return next;
}

export function diffLaunch(base: Launch, next: Launch): SelectionOverride {
  const diff: SelectionOverride = {};
  if (base.provider !== next.provider) diff.provider = next.provider;
  if (base.model !== next.model) diff.model = next.model;
  if (base.modeId !== next.modeId) diff.modeId = next.modeId ?? null;
  if (base.thinkingOptionId !== next.thinkingOptionId) diff.thinkingOptionId = next.thinkingOptionId ?? null;
  if (canonical(base.featureValues) !== canonical(next.featureValues)) {
    diff.featureValues = SelectionOverrideSchema.shape.featureValues.parse(next.featureValues ?? null);
  }
  return diff;
}

/** Compare literal scope entries. An unscoped grant may be narrowed to a typed scope. */
export function narrowsProposalGrant(grant: SwarmGrant, original: readonly SwarmGrant[]) {
  const matching = original.filter(item => item.capability === grant.capability);
  if (matching.some(item => !("scope" in item) || item.scope === undefined || item.scope === "*")) return true;
  return "scope" in grant && Array.isArray(grant.scope) && grant.scope.every(value =>
    matching.some(item => "scope" in item && Array.isArray(item.scope) && (item.scope as string[]).includes(value)));
}

export function projectMemberSelection(proposal: MemberProposalV2, compositionId: string,
  overrides: Record<string, SelectionOverride>, edits?: MemberSelectionEdits) {
  const original = proposal.compositions.find(item => item.id === compositionId);
  if (!original) throw new Error("Composition not found.");
  const { removedMemberIds = [], removedRoleIds = [], roleOverrides = {} } = edits ?? {};
  const removed = new Set(removedMemberIds);
  const removedRoles = new Set(removedRoleIds);
  if (removed.size !== removedMemberIds.length || removedRoles.size !== removedRoleIds.length) {
    throw new Error("Remove each member or Role only once.");
  }
  if (removedMemberIds.some(id => !original.members.some(member => member.id === id))) throw new Error("Remove only members of the selected composition.");
  const members = original.members.filter(member => !removed.has(member.id));
  if (!members.length) throw new Error("Keep at least one member in the composition.");
  if (Object.keys(overrides).some(id => !members.some(member => member.id === id))) {
    throw new Error("Launch overrides must refer to a retained member of the selected composition.");
  }
  if ([...removedRoles, ...Object.keys(roleOverrides)].some(id => !proposal.roles.some(role => role.id === id))) {
    throw new Error("Only Roles authored in this proposal can be edited.");
  }
  if (members.some(member => removedRoles.has(member.roleId))) throw new Error("A retained member still uses the removed Role.");
  if (Object.keys(roleOverrides).some(id => removedRoles.has(id))) throw new Error("Role overrides must refer to a retained Role.");
  const roles = proposal.roles.filter(role => !removedRoles.has(role.id)).map(role => {
    const changes = Object.hasOwn(roleOverrides, role.id) ? roleOverrides[role.id] : undefined;
    if (changes?.grants?.some(grant => !narrowsProposalGrant(grant, role.grants))) {
      throw new Error("Role grants can only be narrowed or removed.");
    }
    return { ...role, ...changes };
  });
  const launches = members.map(member => ({
    member, settings: applySelectionOverride(member.launchSnapshot, Object.hasOwn(overrides, member.id) ? overrides[member.id] : undefined),
  }));
  return { choice: { ...original, members }, roles, launches };
}

export function estimateMemberSelection(proposal: MemberProposalV2, projected: ReturnType<typeof projectMemberSelection>,
  guide: ModelGuide | undefined, now: Date) {
  const choice = { ...projected.choice, members: projected.launches.map(({ member, settings }) => ({
    ...member, launchSnapshot: settings,
  })) };
  return estimateCompositions({ ...proposal, compositions: [choice] }, guide, now)[0]!;
}
