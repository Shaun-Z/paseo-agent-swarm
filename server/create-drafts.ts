import { teamForWorkspaceTitle } from "./team-workspaces";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { CreateDraftRecordSchema, CreateDraftStateSchema, type CreateTarget, researchCreateDraftReadRpc, researchCreateDraftWriteRpc, researchCreateDraftClearRpc, researchCreateDraftListRpc } from "../shared/create-draft";
import { workspaceLabel } from "../shared/apply-plan";
import { allPages } from "./pagination";
import { projectOf, projectTeamWorkspaces } from "./team-directory";
import { researchContext, withProjectWriteLock } from "./research-team";
import { projectFileInfo } from "./project-files";
import { CREATE_DRAFT_DIRECTORY, clearStoredCreateDraft, createDraftFile, createTargetKey, readCreateDraftFile, readStoredCreateDraft, writeStoredCreateDraft } from "./create-draft-store";

type Context = Awaited<ReturnType<typeof researchContext>>;
function definitionExists(context: Context, state?: RpcOutput<typeof researchCreateDraftReadRpc>["state"]) {
  // Workspace identity follows its active runtime binding, then an unclaimed title.
  // An invalid duplicate ID in another draft must survive.
  if (context.workspace) return !!context.own;
  return !!state && !!teamForWorkspaceTitle(context.resolution, state.draft.workspace);
}

export async function readCreateDraft(input: RpcInput<typeof researchCreateDraftReadRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchCreateDraftReadRpc>> {
  const project = await projectOf(paseo, input);
  return withProjectWriteLock(project.root, async () => {
    const record = await readStoredCreateDraft(project.root, input);
    if (record && (record.projectId !== project.id || createTargetKey(record.target) !== createTargetKey(input))) throw new Error(`The saved create draft belongs to a different target: ${createDraftFile(input)}`);
    if (definitionExists(await researchContext(input, paseo, project), record?.state)) {
      await clearStoredCreateDraft(project.root, input); return { state: null };
    }
    return { state: record?.state ?? null };
  });
}
export async function writeCreateDraft(input: RpcInput<typeof researchCreateDraftWriteRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchCreateDraftWriteRpc>> {
  const state = CreateDraftStateSchema.parse(input.state);
  if (state.draft.hasSavedDefinition) throw new Error("Only unfinished new swarm configurations can be saved as create drafts.");
  const target: CreateTarget = "workspaceId" in input ? { workspaceId: input.workspaceId } : { projectId: input.projectId };
  const project = await projectOf(paseo, target);
  return withProjectWriteLock(project.root, async () => {
    const previous = await readStoredCreateDraft(project.root, target);
    if (previous && (previous.projectId !== project.id || createTargetKey(previous.target) !== createTargetKey(target))) throw new Error(`The saved create draft belongs to a different target: ${createDraftFile(target)}`);
    if (definitionExists(await researchContext(target, paseo, project), state)) {
      await clearStoredCreateDraft(project.root, target); return { saved: false };
    }
    await writeStoredCreateDraft(project.root, CreateDraftRecordSchema.parse({ version: 1, target, projectId: project.id, updatedAt: new Date().toISOString(), state,
      ...(previous?.drafterResult ? { drafterResult: previous.drafterResult } : {}),
    }));
    return { saved: true };
  });
}
export async function clearCreateDraft(input: RpcInput<typeof researchCreateDraftClearRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchCreateDraftClearRpc>> {
  const project = await projectOf(paseo, input);
  return withProjectWriteLock(project.root, async () => { await clearStoredCreateDraft(project.root, input); return {}; });
}
export async function listCreateDrafts(_input: RpcInput<typeof researchCreateDraftListRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchCreateDraftListRpc>> {
  const projects = (await paseo.projects.list()).projects;
  const workspaces = await allPages(cursor => paseo.workspaces.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
  const summaries: RpcOutput<typeof researchCreateDraftListRpc>["drafts"] = [];
  const warnings: RpcOutput<typeof researchCreateDraftListRpc>["warnings"] = [];
  for (const entry of projects) {
    const project = { id: entry.projectId, root: entry.projectRootPath, name: entry.projectCustomName || entry.projectDisplayName };
    try { await withProjectWriteLock(project.root, async () => {
      await projectFileInfo(project.root, `${CREATE_DRAFT_DIRECTORY}/.directory-check`);
      const files = (await readdir(join(project.root, CREATE_DRAFT_DIRECTORY)).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; })).filter(file => /^[a-f0-9]{64}\.json$/.test(file));
      if (!files.length) return;
      const resolution = await projectTeamWorkspaces(project, paseo, workspaces);
      for (const file of files) {
        const path = `${CREATE_DRAFT_DIRECTORY}/${file}`;
        try {
          const record = await readCreateDraftFile(project.root, `${CREATE_DRAFT_DIRECTORY}/${file}`);
          if (!record) continue;
          const target = record.target;
          if (record.projectId !== project.id || createDraftFile(target) !== `${CREATE_DRAFT_DIRECTORY}/${file}`) throw new Error("A saved create draft belongs to a different target.");
          const workspace = "workspaceId" in target ? workspaces.find(ws => ws.id === target.workspaceId && ws.projectId === project.id && !ws.archivingAt) : undefined;
          if ("workspaceId" in target && !workspace) continue;
          const name = workspace ? workspaceLabel(workspace) : record.state.draft.workspace;
          if (workspace ? resolution.byWorkspaceId.has(workspace.id) : !!teamForWorkspaceTitle(resolution, name)) {
            await clearStoredCreateDraft(project.root, target); continue;
          }
          summaries.push({ target, projectId: project.id, projectName: project.name, workspace: name, teamId: record.state.draft.id, updatedAt: record.updatedAt });
        } catch {
          warnings.push({ projectId: project.id, path, message: "Cannot read this saved creation. Repair the file or cancel the saved creation for its target; other drafts are unaffected." });
        }
      }
    }); } catch {
      warnings.push({ projectId: project.id, path: CREATE_DRAFT_DIRECTORY, message: "Cannot list saved creations in this Project. Check directory access; other Projects are unaffected." });
    }
  }
  return { drafts: summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), warnings };
}
