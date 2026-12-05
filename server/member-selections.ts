import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  diffLaunch, estimateMemberSelection, MemberSelectionEditsSchema, MemberSelectionSchema, projectMemberSelection,
  proposalLaunchIssues, SelectionOverrideSchema, StoredMemberProposalV2Schema, validateMemberProposalV2, withinSwarmGrant,
  type MemberSelectionEdits, type SelectionOverride,
} from "../shared/member-proposal-v2";
import { allowsSwarmTool, memberRole, missingGrantInstructions, type SwarmGrant } from "../shared/swarm-grants";
import { proposalSecretIssues, utf8Bytes } from "../shared/swarm-proposal";
import { ResearchIdSchema, type ResearchTeam } from "../shared/research-team";
import type { researchMemberSelectionPreviewRpc, researchMemberSelectionRpc } from "../shared/research-rpc";
import { launchCatalog } from "./launch-catalog";
import { readProjectModelGuide } from "./model-guide";
import { projectImportText, writeProjectFile } from "./project-files";
import { researchContext, withProjectWriteLock } from "./research-team";
import { proposalDirectory } from "./swarm-proposal-store";
import { projectOf, teamFileErrors } from "./team-directory";
import { activeGenerated, effectiveGenerated, generatedHash } from "./generated-layer";

function selectionFiles(id: string, files: readonly { name: string; isFile(): boolean }[]) {
  return files.flatMap(file => {
    if (!file.name.startsWith(`${id}.selection.`) || !file.name.endsWith(".json")) return [];
    const suffix = file.name.slice(id.length + ".selection.".length, -5);
    if (!/^[1-9]\d*$/.test(suffix)) return [];
    return [{ name: file.name, sequence: Number(suffix), regular: file.isFile() }];
  }).sort((a, b) => b.sequence - a.sequence);
}

export async function latestMemberSelection(root: string, directory: string, id: string, files: readonly { name: string; isFile(): boolean }[], strict = false) {
  const ordered = selectionFiles(id, files);
  for (const file of strict ? ordered.slice(0, 1) : ordered) {
    if (!file.regular) continue;
    try {
      const source = await projectImportText(root, `${directory}/${file.name}`);
      if (source === null) continue;
      const result = MemberSelectionSchema.safeParse(JSON.parse(source));
      if (result.success && result.data.proposalId === id && result.data.sequence === file.sequence &&
        !proposalSecretIssues([result.data.overrides, result.data.edits]).length) return result.data;
    } catch { /* Review can display the last valid receipt. Approval uses only the latest file. */ }
  }
  return null;
}

export async function readMemberProposal(root: string, directory: string, id: string) {
  const source = await projectImportText(root, `${directory}/${id}.json`);
  let value: unknown;
  try { value = source === null ? null : JSON.parse(source); }
  catch { throw new Error("The stored member proposal is invalid."); }
  const record = StoredMemberProposalV2Schema.safeParse(value);
  if (!record.success || record.data.id !== id || proposalSecretIssues(record.data.proposal).length) throw new Error("Only version 2 member proposals can be selected.");
  return record.data;
}

export async function validateSelectedLaunch(root: string, paseo: PluginHandlerContext["paseo"],
  catalog: Awaited<ReturnType<typeof launchCatalog>>, memberId: string, settings: ResearchTeam["members"][number]["launchSnapshot"],
  generatedRequest = false) {
  const issues = proposalLaunchIssues(settings, catalog, memberId, generatedRequest);
  if (issues.length) {
    const details = issues.map(issue => `${issue.path}: ${issue.message}`).join(" ");
    throw new Error(`Choose available launch settings for member ${memberId}. ${details}`);
  }
  const { featureValues, provider, model } = settings;
  if (!featureValues || !Object.keys(featureValues).length) return;
  const controls = await paseo.providers.listFeatures({ ...settings, provider: `${provider}/${model}`, cwd: root });
  const invalid = Object.entries(featureValues).some(([id, value]) => {
    const feature = controls.features?.find(entry => entry.id === id);
    return !feature || (feature.type === "toggle" ? typeof value !== "boolean" : !feature.options.some(option => option.id === value));
  });
  if (controls.error || invalid) throw new Error(`Choose available provider features for member ${memberId}.`);
}

export async function validateSelectionLaunches(root: string, paseo: PluginHandlerContext["paseo"], team: ResearchTeam,
  record: z.infer<typeof StoredMemberProposalV2Schema>, compositionId: string, overrides: Record<string, SelectionOverride>,
  edits?: MemberSelectionEdits) {
  const { proposal, fromMemberId } = record;
  const role = memberRole(team, fromMemberId);
  if (team.orchestratorMemberId !== fromMemberId || !role || !allowsSwarmTool(role, "swarm.propose")) throw new Error("The proposal no longer belongs to the authorized Orchestrator Role.");
  if (proposalSecretIssues([overrides, edits]).length) throw new Error("The member selection contains possible secrets.");
  const projected = projectMemberSelection(proposal, compositionId, overrides, edits);
  const requested = projected.launches.map(entry => entry.settings.provider);
  if (!edits) requested.push(...proposal.compositions.flatMap(entry => entry.members.map(member => member.launchSnapshot.provider)));
  const [catalog, guide] = await Promise.all([launchCatalog(paseo.providers, root, requested), readProjectModelGuide(root)]);
  let estimates = record.estimates;
  if (edits) {
    // Mirror proposal ID, Role reference and grant checks for the retained set.
    // Operator edits are a single composition and do not need an Orchestrator recommendation.
    const roles = new Map<string, Pick<ResearchTeam["roles"][number], "grants">>(team.roles.map(role => [role.id, role]));
    const roleIds = new Set(team.roles.map(role => role.id.toLowerCase()));
    const memberIds = new Set(team.members.map(member => member.id.toLowerCase()));
    const requireWithinCeiling = (grants: readonly SwarmGrant[]) => {
      const missing = missingGrantInstructions(grants, role.id, grant => withinSwarmGrant(grant, role.grants));
      if (missing.length) throw new Error(`A retained Role exceeds the current Orchestrator Swarm grants. ${missing.join(" ")}`);
    };
    for (const candidate of projected.roles) {
      const key = candidate.id.toLowerCase();
      if (roleIds.has(key)) throw new Error("A retained Role ID already exists.");
      roleIds.add(key);
      roles.set(candidate.id, candidate);
      requireWithinCeiling(candidate.grants);
    }
    for (const { member } of projected.launches) {
      const key = member.id.toLowerCase();
      if (memberIds.has(key)) throw new Error("A retained member ID already exists.");
      memberIds.add(key);
      const source = roles.get(member.roleId);
      if (!source) throw new Error("A retained member's Role is unavailable.");
      requireWithinCeiling(source.grants ?? []);
    }
  } else {
    const validation = validateMemberProposalV2(proposal, team, catalog, guide, new Date(), role?.grants, { parentRoleId: role?.id });
    if (!validation.proposal) {
      const details = validation.issues.map(issue => `${issue.path}: ${issue.message}`).join("\n");
      throw new Error(`Member proposal is no longer valid. Ask the Orchestrator to submit a new proposal.\n${details}`);
    }
    estimates = validation.estimates;
  }
  for (const { member, settings } of projected.launches) {
    await validateSelectedLaunch(root, paseo, catalog, member.id, settings);
  }
  return { ...projected, estimates, estimate: estimateMemberSelection(proposal, projected, guide, new Date()),
    parentGrants: role.grants, parentRoleId: role.id, modelGuideHash: generatedHash(guide) };
}

async function withMemberSelection<T>(input: RpcInput<typeof researchMemberSelectionRpc>, paseo: PluginHandlerContext["paseo"],
  action: (result: Awaited<ReturnType<typeof validateSelectionLaunches>>, root: string, directory: string,
    record: Awaited<ReturnType<typeof readMemberProposal>>, previous: number) => Promise<T>) {
  const { workspaceId, proposalId, compositionId, overrides = {}, edits, expectedSequence } = input;
  const id = z.uuid().parse(proposalId);
  if (proposalSecretIssues([overrides, edits]).length) throw new Error("The member selection contains possible secrets.");
  const parsed = z.record(ResearchIdSchema, SelectionOverrideSchema).safeParse(overrides);
  const parsedEdits = MemberSelectionEditsSchema.optional().safeParse(edits);
  if (!parsed.success || !parsedEdits.success) throw new Error("The member selection edits or launch overrides are invalid.");
  const project = await projectOf(paseo, { workspaceId });
  const root = await realpath(project.root);
  return withProjectWriteLock(root, async () => {
    const { listing, own } = await researchContext({ workspaceId }, paseo, { ...project, root });
    if (!own || teamFileErrors(listing, own.file).length) throw new Error("The Workspace has no valid Swarm definition.");
    const directory = await proposalDirectory(root, own.team.id);
    const record = await readMemberProposal(root, directory, id);
    const active = await activeGenerated(root, project.id, own.team, workspaceId);
    if (active.some(entry => entry.intent.proposalId === id)) throw new Error("This member proposal was already approved.");
    const files = await readdir(join(root, directory), { withFileTypes: true });
    const previous = selectionFiles(id, files)[0]?.sequence ?? 0;
    if ((expectedSequence !== undefined && expectedSequence !== (previous || null)) ||
        (expectedSequence === undefined && (edits || (await latestMemberSelection(root, directory, id, files, true))?.edits))) {
      throw new Error("The latest selection changed. Reopen the proposal before saving edits.");
    }
    const { team } = effectiveGenerated(own.team, active);
    const result = await validateSelectionLaunches(root, paseo, team, record, compositionId, parsed.data, parsedEdits.data);
    return action(result, root, directory, record, previous);
  });
}

export function previewMemberSelection(input: RpcInput<typeof researchMemberSelectionPreviewRpc>, { paseo }: PluginHandlerContext) {
  return withMemberSelection(input, paseo, async ({ estimate }) => estimate);
}

export async function selectMemberProposal(
  input: RpcInput<typeof researchMemberSelectionRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof researchMemberSelectionRpc>> {
  return withMemberSelection(input, paseo, async ({ launches, modelGuideHash }, root, directory, record, previous) => {
    const { proposalId, compositionId, edits } = input;
    const saved: [string, SelectionOverride][] = [];
    for (const { member, settings } of launches) {
      const diff = diffLaunch(member.launchSnapshot, settings);
      if (Object.keys(diff).length) saved.push([member.id, diff]);
    }
    const sequence = previous + 1;
    if (!Number.isSafeInteger(sequence)) throw new Error("The member proposal has run out of selection numbers.");
    const selection = MemberSelectionSchema.parse({
      proposalId, sequence, compositionId, proposalHash: generatedHash(record.proposal), modelGuideHash,
      overrides: Object.fromEntries(saved), edits, createdAt: new Date().toISOString(),
    });
    const text = JSON.stringify(selection) + "\n";
    if (utf8Bytes(text) > 512 * 1024) throw new Error("The member selection exceeds 512 KiB.");
    if (!await writeProjectFile(root, `${directory}/${proposalId}.selection.${sequence}.json`, text, false)) {
      throw new Error("A selection was saved concurrently. Try again.");
    }
    return selection;
  });
}
