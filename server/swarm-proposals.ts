import { randomUUID } from "node:crypto";
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { defineAgentTool, type PluginHandlerContext } from "@getpaseo/plugin/server";
import type { researchProposalsRpc } from "../shared/research-rpc";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { StoredSwarmProposalSchema, SwarmProposalToolSchema, validateSwarmProposal } from "../shared/swarm-proposal";
import { teamStateDirectory } from "../shared/team-storage";
import { projectFileInfo, projectImportText, writeProjectFile } from "./project-files";
import { researchContext, withProjectWriteLock } from "./research-team";
import { resolveTeamStorageRoot } from "./swarm-paths";
import { projectOf, teamFileErrors } from "./team-directory";
import { launchCatalog } from "./launch-catalog";

type Api = PluginHandlerContext["paseo"];
export const SWARM_PROPOSAL_TOOL = "swarm_propose_members";
export const swarmProposalPrompt = "Use swarm_propose_members to propose additional roles or members with a rationale and references. It saves a proposal for human review only. Use configured host providers and never include credentials. Proposed tool permissions are informational.";

async function proposalDirectory(root: string, id: string) {
  return `${teamStateDirectory(id, await resolveTeamStorageRoot(root, id))}/proposals`;
}

export function createSwarmProposeMembersTool(params: {
  projectRoot: string; workspaceId: string; teamId: string; senderMemberId: string; senderAgentId: string; paseo: Api;
}) {
  return defineAgentTool({
    name: SWARM_PROPOSAL_TOOL,
    title: "Propose Swarm members",
    description: "Save proposed roles and members for human review without applying them. Include a rationale and omit credentials.",
    input: SwarmProposalToolSchema,
    async execute(input, context) {
      const denied = { isError: true, text: "Only the current Orchestrator can submit a proposal." };
      if (context.agent.id !== params.senderAgentId || context.agent.workspaceId !== params.workspaceId) return denied;
      try {
        const project = await projectOf(params.paseo, { workspaceId: params.workspaceId });
        const root = await realpath(project.root);
        if (root !== await realpath(params.projectRoot)) return denied;
        return await withProjectWriteLock(root, async () => {
          const { listing, own } = await researchContext({ workspaceId: params.workspaceId }, params.paseo, { ...project, root });
          const agent = (await params.paseo.agents.ref(params.senderAgentId).refresh())?.agent;
          if (!own || teamFileErrors(listing, own.file).length || own.team.id !== params.teamId ||
            own.team.orchestratorMemberId !== params.senderMemberId || !agent || agent.archivedAt ||
            agent.workspaceId !== params.workspaceId || agent.labels[TEAM_LABEL] !== params.teamId ||
            agent.labels[MEMBER_LABEL] !== params.senderMemberId) return denied;

          const requested = Array.isArray(input?.members)
            ? input.members.flatMap(member => typeof member?.launchSnapshot?.provider === "string" ? [member.launchSnapshot.provider] : [])
            : [];
          const catalog = await launchCatalog(params.paseo.providers, root, requested);
          const { proposal, issues } = validateSwarmProposal(input, own.team, catalog);
          if (!proposal) {
            return { isError: true, text: issues.map(issue => `${issue.path}: ${issue.message}`).join("\n"), structuredContent: { issues } };
          }
          const id = randomUUID(), now = new Date().toISOString();
          const canSpawnRoleIds = proposal.roles.filter(role => role.tools?.canSpawn).map(role => role.id);
          const record = {
            id, createdAt: now, fromMemberId: params.senderMemberId, fromAgentId: params.senderAgentId,
            proposal, validation: { checkedAt: now, issues, canSpawnRoleIds },
          };
          const directory = await proposalDirectory(root, own.team.id);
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
  const records = [];
  for (const file of files) {
    if (!file.isFile() || !/^[\da-f-]{36}\.json$/i.test(file.name)) continue;
    const text = await projectImportText(root, `${directory}/${file.name}`);
    if (text === null) continue;
    try {
      const stored = StoredSwarmProposalSchema.safeParse(JSON.parse(text));
      if (stored.success && `${stored.data.id}.json` === file.name) records.push(stored.data);
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  if (!records.length) return { proposals: [] };
  const validDefinition = !teamFileErrors(listing, own.file).length;
  const requested = records.flatMap(record => record.proposal.members.map(member => member.launchSnapshot.provider));
  const catalog = validDefinition ? await launchCatalog(paseo.providers, root, requested).catch(() => undefined) : undefined;
  const proposals: RpcOutput<typeof researchProposalsRpc>["proposals"] = [];
  for (const record of records) {
    const { issues } = validateSwarmProposal(record.proposal, own.team, catalog);
    if (issues.some(issue => issue.message === "Possible secret")) continue;
    if (!catalog) proposals.push({ ...record, status: "unavailable", issues: [] });
    else proposals.push({ ...record, status: issues.length ? "stale" : "valid", issues });
  }
  proposals.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  return { proposals };
}
