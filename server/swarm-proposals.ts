import { SpawnProposalSchema } from "../shared/swarm-spawn";
import { randomUUID } from "node:crypto";
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { defineAgentTool, type PluginHandlerContext } from "@getpaseo/plugin/server";
import type { researchProposalsRpc } from "../shared/research-rpc";
import { modelGuideMigrationConflicts, ModelGuideRecordSchema } from "../shared/model-guide";
import { generatedLimit } from "../shared/generated-profiles";
import { applySelectionOverride, estimateCompositions, estimateMemberSelection, projectMemberSelection, MemberProposalV2ToolSchema, StoredMemberProposalV2Schema, validateMemberProposalV2 } from "../shared/member-proposal-v2";
import { allowsSwarmTool, memberRole } from "../shared/swarm-grants";
import { latestMemberSelection } from "./member-selections";
import { proposalSecretIssues, StoredSwarmProposalSchema, utf8Bytes } from "../shared/swarm-proposal";
import { projectFileInfo, projectImportText, writeProjectFile } from "./project-files";
import { researchContext, withProjectWriteLock } from "./research-team";
import { teamFileErrors } from "./team-directory";
import { launchCatalog } from "./launch-catalog";
import { activeGenerated, effectiveGenerated, generatedEntries, generatedHash, generatedStore } from "./generated-layer";

import { modelGuideProposalStatus, readProjectModelGuide, readProjectModelGuideSnapshot } from "./model-guide";
import { currentOrchestrator, proposalDirectory, toolProject, type OrchestratorToolScope } from "./swarm-proposal-store";

export const SWARM_PROPOSAL_TOOL = "swarm_propose_members";
export const swarmProposalPrompt = "Consult swarm_model_guide before proposing members. Use coverage on the first page to identify selectable host routes the Project guide has yet to cover. When gathering evidence for the guide, keep working until unmappedRoutes is empty or the budget or task limit is reached, then state what remains uncovered and which entries are stale. Use canonical model IDs with explicit host routes. For model guide updates, fetch detail with the exact modelIds you will change, preserve existing fields in whole-entry upserts, and submit one update at a time with swarm_propose_model_guide. Treat route hints as candidates. Use swarm_propose_members to submit two to four compositions, with canonical Role grants, cited provider/model knowledge references, and distinct launch choices. The Orchestrator's saved Role grants cap the Swarm grants you can propose. Ask the user to update that Role if the task requires more. Recommend the lowest-cost adequate composition. Explain any higher-cost recommendation, and flag stale or missing knowledge. The server calculates relative costs. Omit credentials and raw provider options. A human reviews the proposal; it does not apply or spawn members.";

export function createSwarmProposeMembersTool(params: OrchestratorToolScope) {
  return defineAgentTool({
    name: SWARM_PROPOSAL_TOOL,
    title: "Propose Swarm members",
    description: "Save proposed roles and members for human review without applying them. Include a rationale and omit credentials.",
    input: MemberProposalV2ToolSchema,
    async execute(input, context) {
      const denied = { isError: true, text: "Only the current Orchestrator can submit a proposal." };
      try {
        const project = await toolProject(params, context);
        if (!project) return denied;
        const { root } = project;
        return await withProjectWriteLock(root, async () => {
          const spec = await currentOrchestrator(params, project);
          if (!spec) return denied;
          const { team } = effectiveGenerated(spec, await activeGenerated(root, project.id, spec, params.workspaceId));

          const role = memberRole(team, params.senderMemberId);
          if (!allowsSwarmTool(role, "swarm.propose")) {
            return { isError: true, text: "The current Role requires the swarm.propose grant to propose members." };
          }
          const requested = Array.isArray(input?.compositions)
            ? input.compositions.flatMap(choice => Array.isArray(choice?.members) ? choice.members.flatMap(member =>
              typeof member?.launchSnapshot?.provider === "string" ? [member.launchSnapshot.provider] : []) : [])
            : [];
          const [catalog, guide] = await Promise.all([launchCatalog(params.paseo.providers, root, requested), readProjectModelGuide(root)]);
          const now = new Date();
          const { proposal, issues, estimates } = validateMemberProposalV2(input, team, catalog, guide, now, role?.grants,
            { parentRoleId: role?.id, generatedRequest: true });
          if (!proposal) {
            return { isError: true, text: issues.map(issue => `${issue.path}: ${issue.message}`).join("\n"), structuredContent: { issues } };
          }
          const id = randomUUID();
          const record = {
            kind: "members", schemaVersion: 2, id, createdAt: now.toISOString(), fromMemberId: params.senderMemberId,
            fromAgentId: params.senderAgentId, proposal, estimates,
          };
          const text = JSON.stringify(record) + "\n";
          if (utf8Bytes(text) > 512 * 1024) return { isError: true, text: "The stored proposal would exceed 512 KiB. Use fewer knowledge references." };
          const directory = await proposalDirectory(root, team.id);
          if (!await writeProjectFile(root, `${directory}/${id}.json`, text, false)) {
            return { isError: true, text: "Could not allocate a proposal ID. Try submitting again." };
          }
          return { text: `Proposal ${id} saved for review.`, structuredContent: { proposalId: id } };
        });
      } catch {
        return { isError: true, text: "Could not validate or store the proposal. Check that the host catalog and swarm storage are available." };
      }
    },
  });
}

export async function readSwarmProposals(input: RpcInput<typeof researchProposalsRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchProposalsRpc>> {
  const { project, listing, own } = await researchContext(input, paseo);
  if (!own) return { proposals: [] };
  const root = await realpath(project.root);
  const directory = await proposalDirectory(root, own.team.id);
  await projectFileInfo(root, `${directory}/.directory-check`);
  const files = await readdir(join(root, directory), { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const legacy = [], members = [], guides = [], spawns = [];
  for (const file of files) {
    if (!file.isFile() || !/^[\da-f-]{36}\.json$/i.test(file.name)) continue;
    const text = await projectImportText(root, `${directory}/${file.name}`);
    if (text === null) continue;
    try {
      const value: unknown = JSON.parse(text);
      const spawn = SpawnProposalSchema.safeParse(value);
      if (spawn.success && spawn.data.workspaceId === input.workspaceId && `${spawn.data.proposalId}.json` === file.name && !proposalSecretIssues(value).length) {
        spawns.push(spawn.data);
        continue;
      }
      const guide = ModelGuideRecordSchema.safeParse(value);
      if (guide.success) {
        const { id, proposal, changes } = guide.data;
        const diff = guide.data.schemaVersion === 3 ? [guide.data.resolvedConflicts, guide.data.settingsChange] : [];
        if (`${id}.json` === file.name && !proposalSecretIssues([proposal, changes, ...diff]).length) guides.push(guide.data);
      } else {
        const v2 = StoredMemberProposalV2Schema.safeParse(value);
        if (v2.success && `${v2.data.id}.json` === file.name && !proposalSecretIssues(v2.data.proposal).length) members.push(v2.data);
        const stored = StoredSwarmProposalSchema.safeParse(value);
        if (stored.success && `${stored.data.id}.json` === file.name && !proposalSecretIssues(stored.data.proposal).length) legacy.push(stored.data);
      }
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  const validDefinition = !teamFileErrors(listing, own.file).length;
  const generated = members.length ? await activeGenerated(root, project.id, own.team, input.workspaceId)
    .then(entries => effectiveGenerated(own.team, entries)).catch(() => undefined) : undefined;
  const store = members.length || spawns.length ? await generatedStore(root, project.id, own.team.id).catch(() => null) : null;
  const approvals = store ? await generatedEntries(store).catch(() => []) : [];
  const requested = members.flatMap(record => record.proposal.compositions.flatMap(choice => choice.members.map(member => member.launchSnapshot.provider)));
  const [catalog, guideSnapshot] = await Promise.all([
    validDefinition && generated ? launchCatalog(paseo.providers, root, requested).catch(() => undefined) : undefined,
    validDefinition || members.length ? readProjectModelGuideSnapshot(root).catch(() => undefined) : undefined,
  ]);
  const knowledge = guideSnapshot?.guide;
  const proposals: RpcOutput<typeof researchProposalsRpc>["proposals"] = legacy.map(record => ({
    ...record, status: "needs-resubmission", issues: [],
  }));
  for (const record of members) {
    const role = memberRole(own.team, record.fromMemberId);
    const matching = approvals.filter(entry => entry.intent.workspaceId === input.workspaceId && entry.intent.proposalId === record.id);
    const selection = await latestMemberSelection(root, directory, record.id, files);
    const approved = matching.some(entry => entry.status === "approved");
    const failed = matching.some(entry => entry.status === "failed" && entry.intent.selection.sequence === selection?.sequence);
    const issues = catalog && generated && !approved ? validateMemberProposalV2(record.proposal, generated.team, catalog, knowledge, new Date(), role?.grants,
      { parentRoleId: role?.id }).issues : [];
    if (catalog && (own.team.orchestratorMemberId !== record.fromMemberId || !allowsSwarmTool(role, "swarm.propose"))) {
      issues.unshift({ path: "roles", message: "The proposal no longer belongs to the authorized Orchestrator Role" });
    }
    let selectionEstimate;
    if (selection && selection.proposalHash === generatedHash(record.proposal)) {
      try {
        const projected = projectMemberSelection(record.proposal, selection.compositionId, selection.overrides, selection.edits);
        selectionEstimate = estimateMemberSelection(record.proposal, projected, knowledge, new Date());
      } catch { /* An invalid selection can be replaced in review. */ }
    }
    proposals.push({ ...record, selectionEstimate, estimates: estimateCompositions(record.proposal, knowledge, new Date()),
      status: !catalog ? "unavailable" : issues.length ? "stale" : "valid", issues,
      selection, selectionHash: selection ? generatedHash(selection) : undefined,
      memberLimits: record.proposal.compositions.flatMap(choice => choice.members.map(member => ({
        compositionId: choice.id, memberId: member.id,
        limit: generatedLimit(applySelectionOverride(member.launchSnapshot,
          selection?.compositionId === choice.id ? selection.overrides[member.id] : undefined).provider),
      }))),
      approval: approved ? "approved" : failed ? "failed" : undefined,
    });
  }
  if (guides.length) {
    const guideViews = await Promise.all(guides.map(async record => ({
      ...record, status: await modelGuideProposalStatus(root, directory, record, validDefinition ? guideSnapshot : undefined), issues: [],
    })));
    proposals.push(...guideViews);
  }
  const spawnApprovals = approvals.filter(entry => entry.status === "approved" && entry.intent.workspaceId === input.workspaceId);
  for (const record of spawns) {
    const proposalHash = generatedHash(record);
    const approved = spawnApprovals.some(entry => entry.intent.proposalId === record.proposalId);
    const superseded = spawnApprovals.some(entry => entry.intent.supersededSpawnProposals?.[record.proposalId] === proposalHash);
    proposals.push({ ...record, id: record.proposalId, issues: [], proposalHash,
      status: !validDefinition ? "unavailable" : approved ? "approved" : superseded ? "superseded" : "pending",
    });
  }
  proposals.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const conflicts = validDefinition && knowledge ? modelGuideMigrationConflicts(knowledge) : [];
  return { proposals, ...(conflicts.length ? { migrationConflicts: conflicts } : {}) };
}
