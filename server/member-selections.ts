import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  applySelectionOverride, diffLaunch, MemberSelectionSchema, proposalLaunchIssues, StoredMemberProposalV2Schema,
  SelectionOverrideSchema, validateMemberProposalV2, type SelectionOverride,
} from "../shared/member-proposal-v2";
import { allowsSwarmTool, memberRole } from "../shared/swarm-grants";
import { proposalSecretIssues, utf8Bytes } from "../shared/swarm-proposal";
import { ResearchIdSchema, type ResearchTeam } from "../shared/research-team";
import type { researchMemberSelectionRpc } from "../shared/research-rpc";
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
        !proposalSecretIssues(result.data.overrides).length) return result.data;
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
  if (!record.success || record.data.id !== id) throw new Error("Only version 2 member proposals can be selected.");
  return record.data;
}

export async function validateSelectedLaunch(root: string, paseo: PluginHandlerContext["paseo"],
  catalog: Awaited<ReturnType<typeof launchCatalog>>, memberId: string, settings: ResearchTeam["members"][number]["launchSnapshot"]) {
  if (proposalLaunchIssues(settings, catalog, memberId).length) throw new Error(`Choose available launch settings for member ${memberId}.`);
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
  record: z.infer<typeof StoredMemberProposalV2Schema>, compositionId: string, overrides: Record<string, SelectionOverride>) {
  const { proposal, fromMemberId } = record;
  const choice = proposal.compositions.find(entry => entry.id === compositionId);
  if (!choice) throw new Error("Composition not found.");
  const role = memberRole(team, fromMemberId);
  if (team.orchestratorMemberId !== fromMemberId || !allowsSwarmTool(role, "swarm.propose")) throw new Error("The proposal no longer belongs to the authorized Orchestrator Role.");
  if (Object.keys(overrides).some(memberId => !choice.members.some(member => member.id === memberId))) {
    throw new Error("Launch overrides must refer to a member of the selected composition.");
  }
  const launches = choice.members.map(member => ({ member, settings: applySelectionOverride(member.launchSnapshot, overrides[member.id]) }));
  const requested = proposal.compositions.flatMap(entry => entry.members.map(member => member.launchSnapshot.provider));
  requested.push(...launches.map(entry => entry.settings.provider));
  const [catalog, guide] = await Promise.all([launchCatalog(paseo.providers, root, requested), readProjectModelGuide(root)]);
  const validation = validateMemberProposalV2(proposal, team, catalog, guide, new Date(), role?.grants);
  if (!validation.proposal) throw new Error("Member proposal is no longer valid. Ask the Orchestrator to submit a new proposal.");
  for (const { member, settings } of launches) {
    await validateSelectedLaunch(root, paseo, catalog, member.id, settings);
  }
  return { choice, launches, estimates: validation.estimates, parentGrants: role?.grants, modelGuideHash: generatedHash(guide) };
}

export async function selectMemberProposal(
  { workspaceId, proposalId, compositionId, overrides = {} }: RpcInput<typeof researchMemberSelectionRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof researchMemberSelectionRpc>> {
  const id = z.uuid().parse(proposalId);
  if (proposalSecretIssues(overrides).length) throw new Error("The member settings contain possible secrets.");
  const parsed = z.record(ResearchIdSchema, SelectionOverrideSchema).safeParse(overrides);
  if (!parsed.success) throw new Error("The member launch overrides are invalid.");
  overrides = parsed.data;
  const project = await projectOf(paseo, { workspaceId });
  const root = await realpath(project.root);
  return withProjectWriteLock(root, async () => {
    const { listing, own } = await researchContext({ workspaceId }, paseo, { ...project, root });
    if (!own || teamFileErrors(listing, own.file).length) throw new Error("The Workspace has no valid Swarm definition.");
    const directory = await proposalDirectory(root, own.team.id);
    const record = await readMemberProposal(root, directory, id);
    const active = await activeGenerated(root, project.id, own.team, workspaceId);
    if (active.some(entry => entry.intent.proposalId === id)) throw new Error("This member proposal was already approved.");
    const { team } = effectiveGenerated(own.team, active);
    const { launches, modelGuideHash } = await validateSelectionLaunches(root, paseo, team, record, compositionId, overrides);
    const saved: [string, SelectionOverride][] = [];
    for (const { member, settings } of launches) {
      const diff = diffLaunch(member.launchSnapshot, settings);
      if (Object.keys(diff).length) saved.push([member.id, diff]);
    }
    const existing = selectionFiles(id, await readdir(join(root, directory), { withFileTypes: true }));
    const sequence = (existing[0]?.sequence ?? 0) + 1;
    if (!Number.isSafeInteger(sequence)) throw new Error("The member proposal has run out of selection numbers.");
    const selection = MemberSelectionSchema.parse({
      proposalId: id, sequence, compositionId, proposalHash: generatedHash(record.proposal), modelGuideHash,
      overrides: Object.fromEntries(saved), createdAt: new Date().toISOString(),
    });
    const text = JSON.stringify(selection) + "\n";
    if (utf8Bytes(text) > 512 * 1024) throw new Error("The member selection exceeds 512 KiB.");
    if (!await writeProjectFile(root, `${directory}/${id}.selection.${sequence}.json`, text, false)) {
      throw new Error("A selection was saved concurrently. Try again.");
    }
    return selection;
  });
}
