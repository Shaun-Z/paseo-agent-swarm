import { randomUUID } from "node:crypto";
import { realpath } from "./guarded-files";
import { knownPlacement, observedDefinitionChange } from "./shadow/runtime";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { workspaceLabel } from "../shared/apply-plan";
import type { MemberMigrationRequest } from "../shared/member-migration";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import type { researchMigrationCancelRpc, researchMigrationConfirmRpc, researchMigrationTargetsRpc } from "../shared/research-rpc";
import { finishGeneratedApproval, generatedEntries, generatedHash, generatedStore, projectMigrationStore, writeGeneratedMirror } from "./generated-layer";
import { emptyMigrationPreview, existingMigrationTargets, planMemberMigration, readMigrationPrompt } from "./migration-plan";
import { markMigration, migrationHash, migrationStep, migrationWorkspace, pendingMigrations, readMigration, writeMigration, type MigrationRecord } from "./migration-records";
import { allPages } from "./pagination";
import { projectImportText, writeProjectFile } from "./project-files";
import { readResearchRuntimeFile, researchContext, withProjectWriteLock } from "./research-team";
import { assertNativeOwned } from "./shadow/native-guard";
import { existingRuntimeFile } from "./swarm-paths";
import { projectOf } from "./team-directory";

type Api = PluginHandlerContext["paseo"];
type Context = Awaited<ReturnType<typeof researchContext>>;
type MigrationStore = NonNullable<Awaited<ReturnType<typeof projectMigrationStore>>>;

async function withMigrationContext<T>(workspaceId: string, paseo: Api, action: (context: Context) => Promise<T>) {
  const project = await projectOf(paseo, { workspaceId });
  const root = await realpath(project.root);
  return withProjectWriteLock(root, async () => action(await researchContext({ workspaceId }, paseo, { ...project, root })));
}

export function memberMigrationTargets({ workspaceId }: RpcInput<typeof researchMigrationTargetsRpc>, { paseo }: PluginHandlerContext) {
  return withMigrationContext(workspaceId, paseo, async context => {
    const { project: { root, id } } = context;
    const store = await projectMigrationStore(root, id);
    const pending = store ? await Promise.all((await pendingMigrations(store)).filter(record =>
      record.projectId === id && record.request.workspaceId === workspaceId).map(async record => {
      const { request, preview } = record;
      const legacyPromptConflicts = await blockedLegacyPrompts(root, record);
      return legacyPromptConflicts.length ? { request, preview, legacyPromptConflicts,
        canCancel: await canCancelLegacyMove(root, store, record) } : { request, preview };
    })) : [];
    return { targets: existingMigrationTargets(context), pending };
  });
}

export function previewMemberMigration(input: MemberMigrationRequest, { paseo }: PluginHandlerContext) {
  return withMigrationContext(input.workspaceId, paseo, async context => {
    const migrationId = randomUUID();
    try {
      const { preview, plan } = await planMemberMigration(input, context, paseo);
      return { ...preview, migrationId, previewHash: plan ? generatedHash({ input, plan, preview }) : null };
    } catch (error) {
      return { ...emptyMigrationPreview(), migrationId, previewHash: null,
        conflicts: [error instanceof Error ? error.message : "The member move could not be previewed."] };
    }
  });
}

async function definitionState(root: string, definition: MigrationRecord["source"]) {
  const source = await projectImportText(root, definition.file);
  const hash = source === null ? null : migrationHash(source);
  if (hash === definition.after) return "after";
  if (hash === definition.before) return "before";
  throw new Error(`A Swarm definition changed outside this move: ${definition.file}. Restore the reviewed file before retrying.`);
}

async function blockedLegacyPrompts(root: string, record: MigrationRecord) {
  const legacy = record.prompts.filter(prompt => !prompt.to.startsWith(".agents/"));
  const conflicts = await Promise.all(legacy.map(async prompt => {
    const bytes = await readMigrationPrompt(root, prompt.to).catch(() => null);
    return bytes === null || migrationHash(bytes) !== prompt.hash ? prompt.to : undefined;
  }));
  return conflicts.filter(path => path !== undefined);
}

async function canCancelLegacyMove(root: string, store: MigrationStore, record: MigrationRecord) {
  const { migrationId } = record.request;
  const [source, target, ...progress] = await Promise.all([
    definitionState(root, record.source).catch(() => null),
    definitionState(root, record.target).catch(() => null),
    ...(["target", "source", "archived", "workspace", "complete"] as const).map(step => migrationStep(store, migrationId, step)),
  ]);
  return source === "before" && target === "before" && progress.every(step => !step);
}

export function cancelLegacyMemberMigration({ workspaceId, migrationId, previewHash }: RpcInput<typeof researchMigrationCancelRpc>, { paseo }: PluginHandlerContext) {
  return withMigrationContext(workspaceId, paseo, async ({ project: { root, id } }) => {
    const store = await projectMigrationStore(root, id, true);
    const record = await readMigration(store, migrationId);
    if (!record || record.projectId !== id || record.request.workspaceId !== workspaceId || record.request.previewHash !== previewHash) {
      throw new Error("The move does not match the reviewed migration.");
    }
    if (await migrationStep(store, migrationId, "cancelled")) return {};
    if (!(await blockedLegacyPrompts(root, record)).length || !await canCancelLegacyMove(root, store, record)) {
      throw new Error("Only an interrupted legacy move with unchanged definitions and unresolved Project-root prompts can be cancelled.");
    }
    await markMigration(store, migrationId, "cancelled");
    return {};
  });
}

async function publishDefinition(root: string, definition: MigrationRecord["source"]) {
  if (await definitionState(root, definition) === "after") return;
  if (!await writeProjectFile(root, definition.file, definition.text, definition.before !== null)) {
    throw new Error("The target definition already exists. Review the move again.");
  }
}

async function publishPrompts(root: string, prompts: MigrationRecord["prompts"], alreadyWritten: boolean) {
  for (const prompt of prompts) {
    const present = await projectImportText(root, prompt.to);
    if (present !== null) {
      if (migrationHash(await readMigrationPrompt(root, prompt.to)) !== prompt.hash) throw new Error(`The target prompt changed: ${prompt.to}`);
      continue;
    }
    // A checked legacy prompt can disappear between preflight and publishing.
    if (!prompt.to.startsWith(".agents/")) throw new Error(`The legacy target prompt is missing: ${prompt.to}`);
    if (alreadyWritten) throw new Error(`The copied target prompt disappeared: ${prompt.to}`);
    const bytes = await readMigrationPrompt(root, prompt.from);
    if (migrationHash(bytes) !== prompt.hash) throw new Error(`The source prompt changed: ${prompt.from}`);
    if (!await writeProjectFile(root, prompt.to, bytes, false) && migrationHash(await readMigrationPrompt(root, prompt.to)) !== prompt.hash) {
      throw new Error(`The target prompt changed: ${prompt.to}`);
    }
  }
}

async function removeGeneratedPlacements(root: string, record: MigrationRecord) {
  if (!record.generatedExits.length) return;
  const store = await generatedStore(root, record.projectId, record.sourceTeamId, true);
  const entries = await generatedEntries(store);
  for (const { key, memberId } of record.generatedExits) {
    const entry = entries.find(candidate => candidate.key === key && candidate.status === "approved" &&
      candidate.intent.workspaceId === record.request.workspaceId && candidate.intent.members.some(member => member.id === memberId));
    if (!entry) throw new Error("A source generated approval changed. Restore the approval before retrying.");
    await finishGeneratedApproval(store, key, `removed.${memberId}`);
    if (!entry.removed.includes(memberId)) entry.removed.push(memberId);
    await writeGeneratedMirror(root, store, entry.intent, "approved", entry.removed);
  }
}

async function archiveSource(root: string, record: MigrationRecord, paseo: Api) {
  const { preview, request: { workspaceId }, sourceTeamId } = record;
  for (const { agentId, memberId } of preview.archives) {
    const ref = paseo.agents.ref(agentId);
    const agent = (await ref.refresh())?.agent;
    if (!agent || agent.archivedAt) continue;
    if (agent.id !== agentId || agent.workspaceId !== workspaceId || agent.labels[TEAM_LABEL] !== sourceTeamId || agent.labels[MEMBER_LABEL] !== memberId) {
      throw new Error(`The source session for ${memberId} changed. No replacement session was archived.`);
    }
    await ref.archive();
  }
  const runtime = await existingRuntimeFile(root, sourceTeamId);
  const saved = runtime && await readResearchRuntimeFile(root, runtime);
  if (!runtime || !saved || saved.workspaceId !== workspaceId) return;
  const moved = new Set(preview.sourceMembersRemoved);
  const bindings = Object.fromEntries(Object.entries(saved.bindings).filter(([id]) => !moved.has(id)));
  const members = saved.members.filter(member => !moved.has(member.id));
  await writeProjectFile(root, runtime, JSON.stringify({ ...saved, members, bindings }, null, 2) + "\n");
}

async function ensureTargetWorkspace(paseo: Api, root: string, record: MigrationRecord) {
  const target = record.preview.target!;
  if (target.workspaceId || record.request.target.kind !== "new") return target;
  const workspaces = await allPages(cursor => paseo.workspaces.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
  const matching = workspaces.filter(workspace => workspace.projectId === record.projectId && !workspace.archivingAt &&
    workspaceLabel(workspace).trim().toLowerCase() === target.workspace.trim().toLowerCase());
  if (matching.length > 1 || (matching.length === 1 && await realpath(matching[0]!.workspaceDirectory).catch(() => null) !== root)) {
    throw new Error("The target Workspace title is now in use. Resolve the conflict before retrying.");
  }
  const workspaceId = matching[0]?.id ?? (await paseo.workspaces.create({
    title: target.workspace, source: { kind: "directory", path: root, projectId: record.projectId },
  })).id;
  return { ...target, workspaceId };
}

/** A move changes two swarms. Check both before recording it and again when an interrupted move resumes. */
async function assertBothNative(paseo: Api, projectId: string, plan: Pick<MigrationRecord, "sourceTeamId" | "source" | "target">,
  workspaceId: string, target: NonNullable<MigrationRecord["preview"]["target"]>) {
  await assertNativeOwned(paseo, { projectId, workspaceId, teamId: plan.sourceTeamId, definition: plan.source.file });
  await assertNativeOwned(paseo, { projectId, workspaceId: target.workspaceId ?? undefined, teamId: target.teamId, definition: plan.target.file });
}

async function completeMigration(root: string, paseo: Api, store: MigrationStore, record: MigrationRecord) {
  const { migrationId } = record.request;
  if (await migrationStep(store, migrationId, "cancelled")) throw new Error("This migration was cancelled. Preview a new move.");
  if (!await migrationStep(store, migrationId, "complete")) {
    const legacyConflicts = await blockedLegacyPrompts(root, record);
    if (legacyConflicts.length) {
      const recovery = await canCancelLegacyMove(root, store, record)
        ? "Cancel it and start the migration again to use the Team prompts directory."
        : "Restore the listed prompts to their reviewed contents before resuming.";
      throw new Error(`This migration was planned by an older version that writes outside .agents. ${recovery}\n${legacyConflicts.join("\n")}`);
    }
    const source = await definitionState(root, record.source);
    const target = await definitionState(root, record.target);
    if ((target === "before" && await migrationStep(store, migrationId, "target")) ||
        (source === "before" && await migrationStep(store, migrationId, "source"))) {
      throw new Error("A published definition was reverted. Restore the reviewed move before retrying.");
    }
    await publishPrompts(root, record.prompts, !!await migrationStep(store, migrationId, "prompts"));
    await markMigration(store, migrationId, "prompts");
    await publishDefinition(root, record.target);
    const targetPlacement = knownPlacement(paseo, record.projectId, record.target.file);
    if (targetPlacement) observedDefinitionChange(paseo, targetPlacement, "migration");
    await markMigration(store, migrationId, "target");
    if (!await migrationStep(store, migrationId, "source")) {
      await publishDefinition(root, record.source);
      const sourcePlacement = knownPlacement(paseo, record.projectId, record.source.file);
      if (sourcePlacement) observedDefinitionChange(paseo, sourcePlacement, "migration");
      await removeGeneratedPlacements(root, record);
      await markMigration(store, migrationId, "source");
    }
    if (!await migrationStep(store, migrationId, "archived")) {
      await archiveSource(root, record, paseo);
      await markMigration(store, migrationId, "archived");
    }
    if (!await migrationStep(store, migrationId, "workspace")) {
      const workspace = await ensureTargetWorkspace(paseo, root, record);
      await markMigration(store, migrationId, "workspace", workspace.workspaceId);
    }
    await markMigration(store, migrationId, "complete");
  }
  const target = record.preview.target!;
  return { migrationId, target: { ...target, workspaceId: await migrationWorkspace(store, migrationId) }, archives: record.preview.archives };
}

export function confirmMemberMigration(request: RpcInput<typeof researchMigrationConfirmRpc>, { paseo }: PluginHandlerContext) {
  return withMigrationContext(request.workspaceId, paseo, async context => {
    const { project: { root, id } } = context;
    const { migrationId, previewHash, ...input } = request;
    const store = await projectMigrationStore(root, id, true);
    const saved = await readMigration(store, migrationId);
    if (saved) {
      if (saved.projectId !== id || generatedHash(saved.request) !== generatedHash(request)) throw new Error("The move does not match the reviewed migration.");
      if (!await migrationStep(store, migrationId, "complete")) await assertBothNative(paseo, id, saved, request.workspaceId, saved.preview.target!);
      return completeMigration(root, paseo, store, saved);
    }
    const { plan, preview } = await planMemberMigration(input, context, paseo);
    if (!plan) throw new Error(preview.conflicts.join("\n"));
    if (generatedHash({ input, plan, preview }) !== previewHash) throw new Error("The Swarm, prompt or session changed. Preview the move again.");
    const pending = await pendingMigrations(store);
    const ids = new Set([plan.sourceTeamId, preview.target!.teamId]);
    const target = preview.target!;
    if (pending.some(record => ids.has(record.sourceTeamId) || ids.has(record.preview.target!.teamId) ||
      record.target.file === target.file || record.preview.target!.workspace.toLowerCase() === target.workspace.toLowerCase())) {
      throw new Error("Finish the interrupted member move before starting another one for this Swarm.");
    }
    await assertBothNative(paseo, id, plan, request.workspaceId, target);
    const record = { ...plan, request, preview: { ...preview, migrationId, previewHash } };
    if (!await writeMigration(store, record)) throw new Error("The migration already exists. Retry it.");
    return completeMigration(root, paseo, store, record);
  });
}
