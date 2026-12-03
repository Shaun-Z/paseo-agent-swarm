import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { defineAgentTool, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  applyModelGuideUpdate, MODEL_GUIDE_FILE, ModelGuideFilterSchema, modelGuideForCatalog, modelGuideKey,
  ModelGuideRecordSchema, ModelGuideSchema, ModelGuideToolSchema, validateModelGuideUpdate, type ModelGuideRecord,
} from "../shared/model-guide";
import { canonical } from "../shared/research-team";
import type { researchModelGuideReviewRpc } from "../shared/research-rpc";
import { proposalSecretIssues, utf8Bytes } from "../shared/swarm-proposal";
import { allowsSwarmTool, memberRole } from "../shared/swarm-grants";
import { launchCatalog } from "./launch-catalog";
import { projectImportText, writeProjectFile } from "./project-files";
import { researchContext, withProjectWriteLock } from "./research-team";
import { parseTeamConfig, serializeCommentedConfig } from "./team-config";
import { projectOf, teamFileErrors } from "./team-directory";
import { currentOrchestrator, proposalDirectory, toolProject, type OrchestratorToolScope } from "./swarm-proposal-store";

export const MODEL_GUIDE_TOOL = "swarm_model_guide";
export const PROPOSE_MODEL_GUIDE_TOOL = "swarm_propose_model_guide";
const denied = { isError: true, text: "Only the current Orchestrator can use the model guide tools." };
const stale = "The model guide changed since proposal; re-propose with the current guide.";
const SIZE_LIMIT = 512 * 1024;

function guideHash(source: string | null) {
  return createHash("sha256").update(source ?? "\0missing").digest("hex");
}

function parseGuide(source: string | null) {
  try {
    const raw = source === null ? { version: 2, entries: [] } : parseTeamConfig(MODEL_GUIDE_FILE, source);
    if (!proposalSecretIssues(raw).length) {
      const parsed = ModelGuideSchema.safeParse(raw);
      if (parsed.success) return parsed.data;
    }
  } catch { /* Keep file contents and parser errors out of tool and RPC responses. */ }
  throw new Error("The Project model guide is invalid. Check models.yaml for invalid fields or possible secrets.");
}

export async function readProjectModelGuide(root: string) {
  return parseGuide(await projectImportText(root, MODEL_GUIDE_FILE));
}

function yamlEntryIdentity(value: unknown) {
  if (typeof value !== "object" || !value || !("provider" in value) || !("model" in value)) return;
  if (typeof value.provider === "string" && typeof value.model === "string") return modelGuideKey({ provider: value.provider.trim(), model: value.model.trim() });
}

export function createSwarmModelGuideTool(scope: OrchestratorToolScope) {
  return defineAgentTool({
    name: MODEL_GUIDE_TOOL,
    title: "Read the Swarm model guide",
    description: "Read sourced, dated knowledge for selectable host models. Optionally filter knowledge by task tags.",
    input: ModelGuideFilterSchema,
    async execute(input, context) {
      try {
        const project = await toolProject(scope, context);
        if (!project) return denied;
        const team = await currentOrchestrator(scope, project);
        if (!team) return denied;
        if (!allowsSwarmTool(memberRole(team, scope.senderMemberId), "paseo.read")) {
          return { isError: true, text: "The current Role requires the paseo.read grant to read the model guide." };
        }
        const guide = await readProjectModelGuide(project.root);
        const catalog = await launchCatalog(scope.paseo.providers, project.root);
        return { structuredContent: modelGuideForCatalog(guide, catalog, input?.tags ?? [], new Date()) };
      } catch {
        return { isError: true, text: "Could not read the model guide. Check models.yaml and the host provider catalog." };
      }
    },
  });
}

export function createSwarmProposeModelGuideTool(scope: OrchestratorToolScope) {
  return defineAgentTool({
    name: PROPOSE_MODEL_GUIDE_TOOL,
    title: "Propose a model guide update",
    description: "Save v2 provider/model upserts and removals for human review. Give cost tier, speed tier, and optional context their own cited or inferred basis. Use zero-based source indexes, public HTTPS URLs, and a YYYY-MM-DD review date. Cost tier 1 is least expensive, speed tier 1 is slowest. Omit credentials.",
    input: ModelGuideToolSchema,
    async execute(input, context) {
      try {
        const project = await toolProject(scope, context);
        if (!project) return denied;
        return await withProjectWriteLock(project.root, async () => {
          const team = await currentOrchestrator(scope, project);
          if (!team) return denied;
          if (!allowsSwarmTool(memberRole(team, scope.senderMemberId), "swarm.propose")) {
            return { isError: true, text: "The current Role requires the swarm.propose grant to propose a model guide update." };
          }
          const { proposal, issues } = validateModelGuideUpdate(input);
          if (!proposal) return { isError: true, text: issues.map(issue => `${issue.path}: ${issue.message}`).join("\n"), structuredContent: { issues } };
          const source = await projectImportText(project.root, MODEL_GUIDE_FILE);
          const { changes } = applyModelGuideUpdate(parseGuide(source), proposal);
          if (!changes.length) return { isError: true, text: "The proposal does not change the current model guide." };
          const id = randomUUID();
          const record: ModelGuideRecord = {
            kind: "model-guide", schemaVersion: 2, id, createdAt: new Date().toISOString(), fromMemberId: scope.senderMemberId,
            fromAgentId: scope.senderAgentId, baseline: guideHash(source), proposal, changes,
          };
          const text = JSON.stringify(record) + "\n";
          if (utf8Bytes(text) > SIZE_LIMIT) return { isError: true, text: "The proposal diff exceeds 512 KiB. Split it into smaller updates." };
          const directory = await proposalDirectory(project.root, scope.teamId);
          if (!await writeProjectFile(project.root, `${directory}/${id}.json`, text, false)) {
            return { isError: true, text: "Could not allocate a proposal ID. Try submitting again." };
          }
          return { text: `Proposal ${id} saved for review.`, structuredContent: { proposalId: id } };
        });
      } catch {
        return { isError: true, text: "Could not store the model guide proposal. Check models.yaml and the team proposal directory." };
      }
    },
  });
}

const ReviewSchema = z.object({ status: z.enum(["approved", "rejected"]), decidedAt: z.iso.datetime() });
const ApprovalSchema = z.object({ result: z.hash("sha256") });
const reviewPath = (dir: string, id: string) => `${dir}/${id}.review.json`;
const approvalPath = (dir: string, id: string) => `${dir}/${id}.approval.json`;

async function readRecord<S extends z.ZodType>(root: string, path: string, schema: S): Promise<z.output<S> | null> {
  const source = await projectImportText(root, path);
  if (source === null) return null;
  return schema.parse(JSON.parse(source));
}

export async function modelGuideProposalStatus(root: string, dir: string, record: ModelGuideRecord, baseline: string | null): Promise<"pending" | "stale" | "approved" | "rejected" | "unavailable" | "needs-resubmission"> {
  try {
    const decision = await readRecord(root, reviewPath(dir, record.id), ReviewSchema);
    if (decision) return decision.status;
    if (record.schemaVersion === 1) return "needs-resubmission";
    if (baseline === null) return "unavailable";
    const approval = await readRecord(root, approvalPath(dir, record.id), ApprovalSchema);
    if (approval && baseline === approval.result) return "pending";
    return baseline === record.baseline ? "pending" : "stale";
  } catch {
    return "unavailable";
  }
}

export async function currentModelGuideBaseline(root: string) {
  return guideHash(await projectImportText(root, MODEL_GUIDE_FILE));
}

export async function reviewModelGuideProposal(
  { workspaceId, proposalId, decision }: RpcInput<typeof researchModelGuideReviewRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof researchModelGuideReviewRpc>> {
  const project = await projectOf(paseo, { workspaceId });
  const root = await realpath(project.root);
  const id = z.uuid().parse(proposalId);
  return withProjectWriteLock(root, async () => {
    const { listing, own } = await researchContext({ workspaceId }, paseo, { ...project, root });
    if (!own || teamFileErrors(listing, own.file).length) throw new Error("The Workspace has no valid Swarm definition.");
    const dir = await proposalDirectory(root, own.team.id);
    const record = await readRecord(root, `${dir}/${id}.json`, ModelGuideRecordSchema).catch(() => null);
    if (!record || record.id !== id || proposalSecretIssues([record.proposal, record.changes]).length) throw new Error("Model guide proposal not found.");
    if (decision === "approve" && record.schemaVersion === 1) throw new Error("This model guide proposal uses v1. Ask the Orchestrator to re-propose (v2).");
    const status = decision === "approve" ? "approved" : "rejected";
    const previous = await readRecord(root, reviewPath(dir, id), ReviewSchema).catch(() => { throw new Error("The proposal review record is invalid."); });
    if (previous) {
      if (previous.status !== status) throw new Error("The proposal was already reviewed.");
      return { status };
    }
    const approval = await readRecord(root, approvalPath(dir, id), ApprovalSchema).catch(() => { throw new Error("The proposal approval record is invalid."); });
    if (decision === "reject" && approval) throw new Error("Approval has already started. Retry approval.");
    if (decision === "approve") {
      const source = await projectImportText(root, MODEL_GUIDE_FILE);
      const baseline = guideHash(source);
      if (!approval || baseline !== approval.result) {
        if (baseline !== record.baseline) throw new Error(stale);
        const { guide, changes } = applyModelGuideUpdate(parseGuide(source), record.proposal);
        if (!changes.length || canonical(changes) !== canonical(record.changes)) throw new Error("The stored proposal diff is invalid.");
        const text = serializeCommentedConfig(MODEL_GUIDE_FILE, guide, source ?? undefined, yamlEntryIdentity, true);
        if (utf8Bytes(text) > SIZE_LIMIT) throw new Error("The updated model guide exceeds 512 KiB.");
        const result = guideHash(text);
        if (approval && approval.result !== result) throw new Error("The proposal approval record does not match the update.");
        // Record intent before the atomic replacement so a retry can finish after a partial failure.
        if (!approval && !await writeProjectFile(root, approvalPath(dir, id), JSON.stringify({ result }) + "\n", false)) {
          throw new Error("Approval has already started. Retry approval.");
        }
        if (await currentModelGuideBaseline(root) !== record.baseline) throw new Error(stale);
        if (!await writeProjectFile(root, MODEL_GUIDE_FILE, text, source !== null)) throw new Error(stale);
      }
    }
    if (!await writeProjectFile(root, reviewPath(dir, id), JSON.stringify({ status, decidedAt: new Date().toISOString() }) + "\n", false)) {
      throw new Error("The proposal was already reviewed.");
    }
    return { status };
  });
}
