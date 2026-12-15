import { createHash, randomUUID } from "node:crypto";
import { realpath } from "./guarded-files";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { defineAgentTool, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isMap, isNode, isScalar, isSeq, parseDocument, Pair, YAMLMap } from "yaml";
import {
  applyModelGuideUpdate, MODEL_GUIDE_FILE, ModelGuideFilterSchema, modelGuideKey,
  ModelGuideEntryHashesSchema, ModelGuideRecordSchema, ModelGuideSchema, ModelGuideToolSchema, modelGuideMigrationConflicts, validateModelGuideUpdate,
  type ModelGuide, type ModelGuideRecord, type ModelGuideUpdate,
} from "../shared/model-guide";
import { canonical } from "../shared/research-team";
import type { ApplyWarningSchema, researchModelGuideReviewRpc } from "../shared/research-rpc";
import { proposalSecretIssues, utf8Bytes } from "../shared/swarm-proposal";
import { canProposeModelGuide, canReadModelGuide, MODEL_GUIDE_TOOL, PROPOSE_MODEL_GUIDE_TOOL } from "../shared/swarm-grants";
import { MODEL_GUIDE_BASELINE } from "./model-guide-baseline";
import { activeGenerated, effectiveGenerated } from "./generated-layer";
import { swarmActor } from "./swarm-spawn";
import { launchCatalog } from "./launch-catalog";
import { modelGuideToolView } from "./model-guide-view";
import { projectImportText, writeProjectFile } from "./project-files";
import { researchContext, withProjectWriteLock } from "./research-team";
import { assertActsFor } from "./team-messenger";
import { parseTeamConfig, serializeCommentedConfig } from "./team-config";
import { projectOf, teamFileErrors, type Project } from "./team-directory";
import { proposalDirectory, toolProject, type OrchestratorToolScope } from "./swarm-proposal-store";
import { observeNative, observedEffect } from "./shadow/runtime";
import { HAND_BACK_FIRST, nativeFence } from "./shadow/native-guard";

export { MODEL_GUIDE_TOOL, PROPOSE_MODEL_GUIDE_TOOL };
const denied = { isError: true, text: "The current Role requires swarm.propose or paseo.read to read the model guide." };
const proposalDenied = { isError: true, text: "The current Role requires the swarm.propose grant to propose a model guide update." };
const stale = "The model guide changed since proposal; re-propose with the current guide.";
const SIZE_LIMIT = 512 * 1024;

function guideHash(source: string | null) {
  return createHash("sha256").update(source ?? "\0missing").digest("hex");
}

function parseGuide(source: string | null) {
  try {
    const raw = source === null ? { version: 3, entries: [] } : parseTeamConfig(MODEL_GUIDE_FILE, source);
    const parsed = ModelGuideSchema.safeParse(raw);
    if (parsed.success && !proposalSecretIssues({ ...parsed.data, migrationConflicts: modelGuideMigrationConflicts(parsed.data) }).length) {
      return parsed.data;
    }
  } catch { /* Keep file contents and parser errors out of tool and RPC responses. */ }
  throw new Error("The Project model guide is invalid. Check models.yaml for invalid fields or possible secrets.");
}

/** Called during explicit Apply while holding the Project write lock. */
export async function seedProjectModelGuide(root: string): Promise<z.infer<typeof ApplyWarningSchema> | undefined> {
  let existing: string | null;
  try {
    existing = await projectImportText(root, MODEL_GUIDE_FILE);
    if (existing === null) {
      parseGuide(MODEL_GUIDE_BASELINE);
      if (await writeProjectFile(root, MODEL_GUIDE_FILE, MODEL_GUIDE_BASELINE, false)) return;
      existing = await projectImportText(root, MODEL_GUIDE_FILE);
      if (existing === null) return "model-guide-seed-failed";
    }
  } catch {
    return "model-guide-seed-failed";
  }
  try { parseGuide(existing); }
  catch { return "model-guide-invalid"; }
}

export async function readProjectModelGuide(root: string) {
  return (await readProjectModelGuideSnapshot(root)).guide;
}

export async function readProjectModelGuideSnapshot(root: string) {
  const source = await projectImportText(root, MODEL_GUIDE_FILE);
  return { guide: parseGuide(source), hash: guideHash(source) };
}

function preserveConflictRows(source: string | null, guide: ModelGuide) {
  if (source === null || guide.migrationConflicts.every(conflict => conflict.sourceRows)) return guide;
  const document = parseDocument(source, { keepSourceTokens: true });
  const sequence = document.get("entries", true);
  if (!isSeq(sequence)) throw new Error("Could not preserve the original model conflict rows.");
  const byId = new Map<string, string[]>();
  const token = sequence.srcToken;
  const items = token && "items" in token ? token.items : [];
  const parsed = document.toJS({ maxAliasCount: 100 }) as { entries: { model: string }[] };
  sequence.items.forEach((row, index) => {
    if (!isNode(row) || !row.range) return;
    const model = parsed.entries[index]?.model;
    if (typeof model !== "string") return;
    const startTokens = items[index]?.start ?? [];
    const start = startTokens.find(item => item.type === "seq-item-ind" || item.type === "comment");
    let offset = start?.offset ?? row.range[0];
    if (start || row.commentBefore) {
      const line = source.lastIndexOf("\n", offset - 1) + 1;
      if (/^\s*$/.test(source.slice(line, offset))) {
        offset = line;
        // YAML associates a preceding comment block with the first row via the sequence node.
        while (offset > 0) {
          const previous = source.lastIndexOf("\n", offset - 2) + 1;
          if (!/^ *#/.test(source.slice(previous, offset))) break;
          offset = previous;
        }
      }
    }
    const rows = byId.get(model.trim()) ?? [];
    rows.push(source.slice(offset, row.range[2]));
    byId.set(model.trim(), rows);
  });
  return { ...guide, migrationConflicts: guide.migrationConflicts.map(conflict => {
    if (conflict.sourceRows) return conflict;
    const sourceRows = byId.get(conflict.modelId);
    if (sourceRows?.length !== conflict.rows.length) throw new Error("Could not preserve the original model conflict rows.");
    return { ...conflict, sourceRows };
  }) };
}

// Retain comments on the identity fields when their YAML nodes move to the v3 layout.
function migrationCommentSource(source: string | null) {
  if (source === null) return undefined;
  const document = parseDocument(source);
  if (document.get("version") === 3) return source;
  const sequence = document.get("entries", true);
  if (!isSeq(sequence)) return source;
  for (const row of sequence.items) {
    if (!isMap(row)) continue;
    const model = row.items.find(pair => isScalar(pair.key) && pair.key.value === "model");
    const provider = row.items.find(pair => isScalar(pair.key) && pair.key.value === "provider");
    if (!model || !provider || !isScalar(model.key) || !isScalar(model.value)) continue;
    const route = new YAMLMap();
    route.items.push(provider, new Pair(document.createNode("model"), document.createNode(model.value.value)));
    row.items.splice(row.items.indexOf(provider), 1);
    model.key.value = "modelId";
    row.items.push(new Pair(document.createNode("routes"), document.createNode([route])));
  }
  return document.toString({ lineWidth: 0 });
}

function yamlEntryIdentity(value: unknown) {
  if (typeof value !== "object" || !value) return;
  if ("modelId" in value && typeof value.modelId === "string") return JSON.stringify(["entry", value.modelId.trim()]);
  if (!("provider" in value) || !("model" in value) || typeof value.provider !== "string" || typeof value.model !== "string") return;
  return "vendor" in value ? JSON.stringify(["entry", value.model.trim()]) : modelGuideKey({ provider: value.provider.trim(), model: value.model.trim() });
}

/** `refused`: this session may not act for the member, whatever its Role allows. Undefined: no Role grant can be shown. */
async function guideActor(scope: OrchestratorToolScope, project: Project) {
  const { own, workspace, listing } = await researchContext({ workspaceId: scope.workspaceId }, scope.paseo, project);
  if (!own || own.team.id !== scope.teamId || teamFileErrors(listing, own.file).length ||
      !workspace || await realpath(workspace.workspaceDirectory).catch(() => null) !== project.root) return;
  try { await assertActsFor({ root: project.root, projectId: project.id, workspaceId: scope.workspaceId, teamId: scope.teamId }, scope.senderMemberId, scope.senderAgentId); }
  catch (error) { return { refused: error instanceof Error ? error.message : String(error) }; }
  const entries = await activeGenerated(project.root, project.id, own.team, scope.workspaceId);
  const effective = effectiveGenerated(own.team, entries);
  const auth = await swarmActor({ paseo: scope.paseo, own, effective, root: project.root, projectId: project.id, workspaceId: scope.workspaceId },
    scope.senderMemberId, scope.senderAgentId).catch(() => null);
  if (auth) return { team: own.team, chain: auth.chain };
}

/** The native grants no longer decide for a switched Swarm, and the kernel cannot decide about the model guide yet. */
async function guideFence(scope: OrchestratorToolScope, project: Project) {
  const fenced = await nativeFence(scope.paseo, { projectId: project.id, workspaceId: scope.workspaceId, teamId: scope.teamId });
  return fenced && { isError: true, text: `${fenced.message} ${HAND_BACK_FIRST}` };
}

export function createSwarmModelGuideTool(scope: OrchestratorToolScope) {
  return defineAgentTool({
    name: MODEL_GUIDE_TOOL,
    title: "Read the Swarm model guide",
    description: "Read the Swarm model guide as compact lines by default. Filter with exact modelIds, providers or routes (provider/model pairs), or by task tags. Coverage on the first page counts the whole host. Routes marked selectable: false in compact view or listed under unselectableRoutes in detail cannot be launched on this host. For another page, repeat your filters and pass the returned cursor. Before proposing an update, use detail: true with the exact modelIds you will change to fetch the complete saved entries and evidence. Preserve existing authored fields and omit derived fields from upserts.",
    input: ModelGuideFilterSchema,
    async execute(input, context) {
      try {
        const project = await toolProject(scope, context);
        if (!project) return denied;
        const fenced = await guideFence(scope, project);
        if (fenced) return fenced;
        const actor = await guideActor(scope, project);
        const observe = observeNative(scope.paseo, { projectId: project.id, workspaceId: scope.workspaceId, teamId: scope.teamId }, "model_guide");
        const data = { actor_member_id: scope.senderMemberId, action: "read" };
        if (actor && "refused" in actor) {
          observe?.("submit", "deny", data);
          return { isError: true, text: actor.refused };
        }
        if (!actor || !actor.chain.every(({ memberId, role }) => canReadModelGuide(role, actor.team.orchestratorMemberId === memberId))) {
          observe?.("submit", "deny", data);
          return denied;
        }
        return await observedEffect(observe, data, async () => {
          const guide = await readProjectModelGuide(project.root);
          const catalog = await launchCatalog(scope.paseo.providers, project.root);
          return modelGuideToolView(guide, catalog, input ?? {}, new Date(), project.root);
        });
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
    description: "Save v3 canonical modelId upserts and removals for human review. Each upsert lists explicit provider/model routes; use an empty list for off-host models. A route may override cost tier, speed tier, context window and maximum output with its own evidence. Omitted metrics inherit from the model. Optional ignoredRoutes replaces the current ignore list. Give cost tier, speed tier and context their own cited or inferred basis. Use zero-based source indexes, public HTTPS URLs, and a YYYY-MM-DD review date. Cost tier 1 is least expensive; speed tier 1 is slowest. Limit: 256 KiB input. Wait for the proposal ID before sending another update. Omit credentials.",
    input: ModelGuideToolSchema,
    async execute(input, context) {
      try {
        const project = await toolProject(scope, context);
        if (!project) return proposalDenied;
        return await withProjectWriteLock(project.root, async () => {
          const fenced = await guideFence(scope, project);
          if (fenced) return fenced;
          const observe = observeNative(scope.paseo, { projectId: project.id, workspaceId: scope.workspaceId, teamId: scope.teamId }, "model_guide");
          const data = { actor_member_id: scope.senderMemberId, action: "propose" };
          const actor = await guideActor(scope, project);
          if (actor && "refused" in actor) {
            observe?.("submit", "deny", data);
            return { isError: true, text: actor.refused };
          }
          if (!actor || !actor.chain.every(({ memberId, role }) =>
            canProposeModelGuide(role, actor.team.orchestratorMemberId === memberId))) {
            observe?.("submit", "deny", data);
            return proposalDenied;
          }
          const { team } = actor;
          const { proposal, issues } = validateModelGuideUpdate(input);
          if (!proposal) return { isError: true, text: issues.map(issue => `${issue.path}: ${issue.message}`).join("\n"), structuredContent: { issues } };
          const source = await projectImportText(project.root, MODEL_GUIDE_FILE);
          const before = parseGuide(source);
          const { guide, changes, resolvedConflicts, settingsChange } = applyModelGuideUpdate(before, proposal);
          if (!guide) return { isError: true, text: conflictingRoutes };
          if (canonical(guide) === canonical(before)) return { isError: true, text: "The proposal does not change the current model guide." };
          const id = randomUUID();
          const record: ModelGuideRecord = {
            kind: "model-guide", schemaVersion: 3, id, createdAt: new Date().toISOString(), fromMemberId: scope.senderMemberId,
            fromAgentId: scope.senderAgentId, baseline: guideHash(source), entryBaselines: entryHashes(before, proposal), proposal, changes, resolvedConflicts, settingsChange,
          };
          const text = JSON.stringify(record) + "\n";
          if (utf8Bytes(text) > SIZE_LIMIT) return { isError: true, text: "The proposal diff exceeds 512 KiB. Split it into smaller updates." };
          const directory = await proposalDirectory(project.root, scope.teamId);
          const evidence = { ...data, proposal_ref: id, baseline_digest: `sha256:${record.baseline}` };
          observe?.("submit", "allow", evidence);
          try {
            if (!await writeProjectFile(project.root, `${directory}/${id}.json`, text, false)) {
              observe?.("outcome", "error", evidence);
              return { isError: true, text: "Could not allocate a proposal ID. Try submitting again." };
            }
            observe?.("outcome", "allow", evidence);
            return { text: `Proposal ${id} saved for review.`, structuredContent: { proposalId: id } };
          } catch (error) { observe?.("outcome", "error", evidence); throw error; }
        });
      } catch {
        return { isError: true, text: "Could not store the model guide proposal. Check models.yaml and the swarm proposal directory." };
      }
    },
  });
}

const ReviewSchema = z.object({ status: z.enum(["approved", "rejected"]), decidedAt: z.iso.datetime() });
const ApprovalSchema = z.object({
  result: z.hash("sha256"),
  recordHash: z.hash("sha256").optional(),
  entryResults: ModelGuideEntryHashesSchema.optional(),
});
const reviewPath = (dir: string, id: string) => `${dir}/${id}.review.json`;
const approvalPath = (dir: string, id: string) => `${dir}/${id}.approval.json`;
const conflictingRoutes = "A provider/model route is already assigned to another model or is ignored. Review the current model guide.";
type CurrentRecord = Extract<ModelGuideRecord, { schemaVersion: 3 }>;

async function readRecord<S extends z.ZodType>(root: string, path: string, schema: S): Promise<z.output<S> | null> {
  const source = await projectImportText(root, path);
  if (source === null) return null;
  return schema.parse(JSON.parse(source));
}

function entryHashes(guide: ModelGuide, proposal: ModelGuideUpdate) {
  const entries = new Map(guide.entries.map(entry => [entry.modelId, entry]));
  const conflicts = new Map(modelGuideMigrationConflicts(guide).map(conflict => [conflict.modelId, conflict]));
  return Object.fromEntries([...proposal.upserts, ...proposal.removals].map(({ modelId }) => {
    const entry = entries.get(modelId) ?? conflicts.get(modelId);
    return [modelId, entry ? guideHash(canonical(entry)) : null];
  }));
}

function touchesGlobals(proposal: ModelGuideUpdate) {
  return proposal.ignoredRoutes !== undefined || proposal.staleAfterDays !== undefined;
}

function baselineMatches(record: CurrentRecord, before: ModelGuide, hash: string) {
  return (!touchesGlobals(record.proposal) || hash === record.baseline) &&
    canonical(entryHashes(before, record.proposal)) === canonical(record.entryBaselines);
}

function approvalApplied(record: CurrentRecord, approval: z.infer<typeof ApprovalSchema>, guide: ModelGuide, hash: string) {
  if (approval.recordHash !== guideHash(canonical(record))) throw new Error("The proposal approval record does not match the update.");
  return touchesGlobals(record.proposal) ? hash === approval.result :
    !!approval.entryResults && canonical(approval.entryResults) === canonical(entryHashes(guide, record.proposal));
}

export async function modelGuideProposalStatus(root: string, dir: string, record: ModelGuideRecord, snapshot: Awaited<ReturnType<typeof readProjectModelGuideSnapshot>> | undefined): Promise<"pending" | "stale" | "approved" | "rejected" | "unavailable" | "needs-resubmission"> {
  try {
    const decision = await readRecord(root, reviewPath(dir, record.id), ReviewSchema);
    if (decision) return decision.status;
    if (record.schemaVersion !== 3) return "needs-resubmission";
    if (!snapshot) return "unavailable";
    const { guide: before, hash } = snapshot;
    const approval = await readRecord(root, approvalPath(dir, record.id), ApprovalSchema);
    if (approval && approvalApplied(record, approval, before, hash)) return "pending";
    if (!baselineMatches(record, before, hash)) return "stale";
    const { guide } = applyModelGuideUpdate(before, record.proposal);
    return guide ? "pending" : "stale";
  } catch {
    return "unavailable";
  }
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
    const observe = observeNative(paseo, { projectId: project.id, workspaceId, teamId: own.team.id }, "model_guide");
    const evidence = { action: "review", proposal_ref: id };
    const dir = await proposalDirectory(root, own.team.id);
    const record = await readRecord(root, `${dir}/${id}.json`, ModelGuideRecordSchema).catch(() => null);
    if (!record || record.id !== id || proposalSecretIssues(record.schemaVersion === 3 ?
      [record.proposal, record.changes, record.resolvedConflicts, record.settingsChange] : [record.proposal, record.changes]).length) {
      observe?.("submit", "deny", evidence);
      throw new Error("Model guide proposal not found.");
    }
    return observedEffect(observe, { ...evidence, baseline_digest: `sha256:${record.baseline}` }, async () => {
      const status = decision === "approve" ? "approved" : "rejected";
      const previous = await readRecord(root, reviewPath(dir, id), ReviewSchema).catch(() => { throw new Error("The proposal review record is invalid."); });
      if (previous) {
        if (previous.status !== status) throw new Error("The proposal was already reviewed.");
        return { status };
      }
      const approval = await readRecord(root, approvalPath(dir, id), ApprovalSchema).catch(() => { throw new Error("The proposal approval record is invalid."); });
      if (decision === "reject" && approval) throw new Error("Approval has already started. Retry approval.");
      if (decision === "approve") {
        if (record.schemaVersion !== 3) throw new Error("This model guide proposal uses a legacy format. Ask the Orchestrator to re-propose (v3).");
        const source = await projectImportText(root, MODEL_GUIDE_FILE);
        const before = parseGuide(source), hash = guideHash(source);
        if (!approval || !approvalApplied(record, approval, before, hash)) {
          if (!baselineMatches(record, before, hash)) throw new Error(stale);
          const { guide, changes, resolvedConflicts, settingsChange } = applyModelGuideUpdate(before, record.proposal);
          if (!guide) throw new Error(conflictingRoutes);
          if (canonical(guide) === canonical(before) || canonical([changes, resolvedConflicts, settingsChange]) !==
            canonical([record.changes, record.resolvedConflicts, record.settingsChange])) {
            throw new Error("The stored proposal diff is invalid.");
          }
          const text = serializeCommentedConfig(MODEL_GUIDE_FILE, preserveConflictRows(source, guide), migrationCommentSource(source), yamlEntryIdentity, true);
          if (utf8Bytes(text) > SIZE_LIMIT) throw new Error("The updated model guide exceeds 512 KiB.");
          const intent = {
            result: guideHash(text), recordHash: guideHash(canonical(record)), entryResults: entryHashes(guide, record.proposal),
          };
          if (approval && (canonical(approval.entryResults) !== canonical(intent.entryResults) ||
            (touchesGlobals(record.proposal) && approval.result !== intent.result))) {
            throw new Error("The proposal approval record does not match the update.");
          }
          // Record intent before replacement. Entry-scoped retries can complete after unrelated edits.
          if (!approval && !await writeProjectFile(root, approvalPath(dir, id), JSON.stringify(intent) + "\n", false)) {
            throw new Error("Approval has already started. Retry approval.");
          }
          if (await projectImportText(root, MODEL_GUIDE_FILE) !== source) throw new Error(stale);
          if (!await writeProjectFile(root, MODEL_GUIDE_FILE, text, source !== null)) throw new Error(stale);
        }
      }
      if (!await writeProjectFile(root, reviewPath(dir, id), JSON.stringify({ status, decidedAt: new Date().toISOString() }) + "\n", false)) {
        throw new Error("The proposal was already reviewed.");
      }
      return { status };
    });
  });
}
