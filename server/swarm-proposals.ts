import { SpawnProposalSchema } from "../shared/swarm-spawn";
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { researchProposalsRpc } from "../shared/research-rpc";
import { modelGuideMigrationConflicts, ModelGuideRecordSchema } from "../shared/model-guide";
import { proposalSecretIssues } from "../shared/swarm-proposal";
import { projectFileInfo, projectImportText } from "./project-files";
import { researchContext } from "./research-team";
import { teamFileErrors } from "./team-directory";
import { modelGuideProposalStatus, readProjectModelGuideSnapshot } from "./model-guide";
import { proposalDirectory } from "./swarm-proposal-store";

// Historical values used only to strip retired tools/instructions on reopen; never register or inject.
export const SWARM_PROPOSAL_TOOL = "swarm_propose_members";
export const swarmProposalPrompt = "Consult swarm_model_guide before proposing members. Use coverage on the first page to identify selectable host routes the Project guide has yet to cover. When gathering evidence for the guide, keep working until unmappedRoutes is empty or the budget or task limit is reached, then state what remains uncovered and which entries are stale. Use canonical model IDs with explicit host routes. For model guide updates, fetch detail with the exact modelIds you will change, preserve existing fields in whole-entry upserts, and submit one update at a time with swarm_propose_model_guide. Treat route hints as candidates. Use swarm_propose_members to submit two to four compositions, with canonical Role grants, cited provider/model knowledge references, and distinct launch choices. The Orchestrator's saved Role grants cap the Swarm grants you can propose. Ask the user to update that Role if the task requires more. Recommend the lowest-cost adequate composition. Explain any higher-cost recommendation, and flag stale or missing knowledge. The server calculates relative costs. Omit credentials and raw provider options. A human reviews the proposal; it does not apply or spawn members.";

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
  const guides = [];
  for (const file of files) {
    if (!file.isFile() || !/^[\da-f-]{36}\.json$/i.test(file.name)) continue;
    const text = await projectImportText(root, `${directory}/${file.name}`);
    if (text === null) continue;
    try {
      const value: unknown = JSON.parse(text);
      // Spawning no longer asks for approval; earlier spawn requests stay on disk but are not listed.
      if (SpawnProposalSchema.safeParse(value).success) continue;
      const guide = ModelGuideRecordSchema.safeParse(value);
      if (guide.success) {
        const { id, proposal, changes } = guide.data;
        const diff = guide.data.schemaVersion === 3 ? [guide.data.resolvedConflicts, guide.data.settingsChange] : [];
        if (`${id}.json` === file.name && !proposalSecretIssues([proposal, changes, ...diff]).length) guides.push(guide.data);
      }
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  const validDefinition = !teamFileErrors(listing, own.file).length;
  const guideSnapshot = validDefinition ? await readProjectModelGuideSnapshot(root).catch(() => undefined) : undefined;
  const knowledge = guideSnapshot?.guide;
  const proposals: RpcOutput<typeof researchProposalsRpc>["proposals"] = [];
  if (guides.length) {
    const guideViews = await Promise.all(guides.map(async record => ({
      ...record, status: await modelGuideProposalStatus(root, directory, record, validDefinition ? guideSnapshot : undefined), issues: [],
    })));
    proposals.push(...guideViews);
  }
  proposals.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const conflicts = validDefinition && knowledge ? modelGuideMigrationConflicts(knowledge) : [];
  return { proposals, ...(conflicts.length ? { migrationConflicts: conflicts } : {}) };
}
