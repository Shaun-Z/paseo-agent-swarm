import { randomUUID } from "node:crypto";
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { defineAgentTool, type PluginHandlerContext } from "@getpaseo/plugin/server";
import type { researchProposalsRpc } from "../shared/research-rpc";
import { ModelGuideRecordSchema } from "../shared/model-guide";
import { proposalSecretIssues, StoredSwarmProposalSchema, SwarmProposalToolSchema, validateSwarmProposal } from "../shared/swarm-proposal";
import { projectFileInfo, projectImportText, writeProjectFile } from "./project-files";
import { researchContext, withProjectWriteLock } from "./research-team";
import { teamFileErrors } from "./team-directory";
import { launchCatalog } from "./launch-catalog";

import { currentModelGuideBaseline, modelGuideProposalStatus } from "./model-guide";
import { currentOrchestrator, proposalDirectory, toolProject, type OrchestratorToolScope } from "./swarm-proposal-store";

export const SWARM_PROPOSAL_TOOL = "swarm_propose_members";
export const swarmProposalPrompt = "Consult swarm_model_guide before proposing members. Cite its entries in your rationale, prefer the lowest-cost models adequate for the work, and flag stale or missing knowledge instead of guessing. Use swarm_propose_members to save roles and members for human review with a rationale and references. Use configured host providers and omit credentials. Proposed tool permissions are informational.";

export function createSwarmProposeMembersTool(params: OrchestratorToolScope) {
  return defineAgentTool({
    name: SWARM_PROPOSAL_TOOL,
    title: "Propose Swarm members",
    description: "Save proposed roles and members for human review without applying them. Include a rationale and omit credentials.",
    input: SwarmProposalToolSchema,
    async execute(input, context) {
      const denied = { isError: true, text: "Only the current Orchestrator can submit a proposal." };
      try {
        const project = await toolProject(params, context);
        if (!project) return denied;
        const { root } = project;
        return await withProjectWriteLock(root, async () => {
          const team = await currentOrchestrator(params, project);
          if (!team) return denied;

          const requested = Array.isArray(input?.members)
            ? input.members.flatMap(member => typeof member?.launchSnapshot?.provider === "string" ? [member.launchSnapshot.provider] : [])
            : [];
          const catalog = await launchCatalog(params.paseo.providers, root, requested);
          const { proposal, issues } = validateSwarmProposal(input, team, catalog);
          if (!proposal) {
            return { isError: true, text: issues.map(issue => `${issue.path}: ${issue.message}`).join("\n"), structuredContent: { issues } };
          }
          const id = randomUUID(), now = new Date().toISOString();
          const canSpawnRoleIds = proposal.roles.filter(role => role.tools?.canSpawn).map(role => role.id);
          const record = {
            kind: "members", id, createdAt: now, fromMemberId: params.senderMemberId, fromAgentId: params.senderAgentId,
            proposal, validation: { checkedAt: now, issues, canSpawnRoleIds },
          };
          const directory = await proposalDirectory(root, team.id);
          if (!await writeProjectFile(root, `${directory}/${id}.json`, JSON.stringify(record) + "\n", false)) {
            return { isError: true, text: "Could not allocate a proposal ID. Try submitting again." };
          }
          const note = canSpawnRoleIds.length ? " Requested spawning permissions are informational." : "";
          return { text: `Proposal ${id} saved for review.${note}`, structuredContent: { proposalId: id } };
        });
      } catch {
        return { isError: true, text: "Could not validate or store the proposal. Check that the host catalog and team storage are available." };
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
  const members = [], guides = [];
  for (const file of files) {
    if (!file.isFile() || !/^[\da-f-]{36}\.json$/i.test(file.name)) continue;
    const text = await projectImportText(root, `${directory}/${file.name}`);
    if (text === null) continue;
    try {
      const value: unknown = JSON.parse(text);
      const guide = ModelGuideRecordSchema.safeParse(value);
      if (guide.success) {
        const { id, proposal, changes } = guide.data;
        if (`${id}.json` === file.name && !proposalSecretIssues([proposal, changes]).length) guides.push(guide.data);
      } else {
        const stored = StoredSwarmProposalSchema.safeParse(value);
        if (stored.success && `${stored.data.id}.json` === file.name) members.push(stored.data);
      }
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  const validDefinition = !teamFileErrors(listing, own.file).length;
  const requested = members.flatMap(record => record.proposal.members.map(member => member.launchSnapshot.provider));
  const catalog = validDefinition && members.length ? await launchCatalog(paseo.providers, root, requested).catch(() => undefined) : undefined;
  const proposals: RpcOutput<typeof researchProposalsRpc>["proposals"] = [];
  for (const record of members) {
    const { issues } = validateSwarmProposal(record.proposal, own.team, catalog);
    if (issues.some(issue => issue.message === "Possible secret")) continue;
    if (!catalog) proposals.push({ ...record, status: "unavailable", issues: [] });
    else proposals.push({ ...record, status: issues.length ? "stale" : "valid", issues });
  }
  if (guides.length) {
    const baseline = validDefinition ? await currentModelGuideBaseline(root).catch(() => null) : null;
    const guideViews = await Promise.all(guides.map(async record => ({
      ...record, status: await modelGuideProposalStatus(root, directory, record, baseline), issues: [],
    })));
    proposals.push(...guideViews);
  }
  proposals.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  return { proposals };
}
