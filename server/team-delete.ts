import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { lstat, readdir, realpath, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { teamDeletePreviewRpc, teamDeleteRpc } from "../shared/research-rpc";
import { runtimeFile } from "../shared/research-team";
import { buildTeamDeleteScope, workspaceSkipReason } from "../shared/team-delete-plan";
import { teamPromptsDirectory, teamStateDirectory } from "../shared/team-storage";
import { allPages } from "./pagination";
import { readResearchRuntime, withProjectWriteLock } from "./research-team";
import { isTeamConfigFile } from "./team-config";
import { projectOf, projectTeams, teamFileErrors, type Project } from "./team-directory";

type Target = RpcInput<typeof teamDeletePreviewRpc>;
type DeleteOptions = Partial<Pick<RpcInput<typeof teamDeleteRpc>, "keepRecords" | "archiveWorkspace">>;
type Api = PluginHandlerContext["paseo"];

const missing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
const entryInfo = (file: string) => lstat(file).catch(error => { if (missing(error)) return null; throw error; });

async function workspaceCheckoutSkip(root: string, workspace: Parameters<typeof workspaceSkipReason>[0] & { workspaceDirectory?: string | null; projectRootPath?: string }): Promise<string | undefined> {
  const reason = workspaceSkipReason(workspace);
  if (reason) return reason;
  const paths = [workspace.workspaceDirectory, workspace.projectRootPath ?? root];
  for (const path of paths) {
    if (!path || await realpath(path).catch(() => null) !== root) return "The Workspace uses a separate or unavailable checkout. Archiving it could remove files.";
  }
}

/** Validate every ancestor and match the entry's name exactly, including on case-insensitive hosts. */
async function ownedEntry(root: string, file: string) {
  const segments = file.split("/");
  const name = segments.pop()!;
  let parent = root;
  for (const segment of segments) {
    parent = join(parent, segment);
    const info = await entryInfo(parent);
    if (!info) return null;
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Deletion path has an unsafe parent: ${file}`);
  }
  if (await realpath(parent) !== parent) throw new Error(`Deletion path has an unsafe parent: ${file}`);
  if (!(await readdir(parent)).includes(name)) return null;
  return entryInfo(join(parent, name));
}

async function deletionPlan(project: Project, file: string, paseo: Api) {
  const root = await realpath(project.root);
  if (!/^\.agents\/(?:team\.(?:json|ya?ml)|teams\/[^/]+)$/i.test(file) || !isTeamConfigFile(file)) throw new Error(`${file} is not a team file of ${project.name}.`);
  const definition = await ownedEntry(root, file);
  if (!definition) throw new Error(`${file} is not a team file of ${project.name}.`);
  if (!definition.isFile()) throw new Error(`Team definition is not a regular Project file: ${file}`);
  const listing = await projectTeams({ ...project, root });
  const errors = teamFileErrors(listing, file);
  if (errors.length) throw new Error(errors.join("\n"));
  const own = listing.teams.find(entry => entry.file === file);
  if (!own) throw new Error(`${file} is not a team file of ${project.name}.`);

  const { team } = own;
  const storage = teamStateDirectory(team.id);
  const prompts = teamPromptsDirectory(team.id);
  const runtimePath = runtimeFile(team.id);
  const [runtimeEntry, storageEntry, workspaces, agents] = await Promise.all([
    ownedEntry(root, runtimePath),
    ownedEntry(root, storage),
    allPages(cursor => paseo.workspaces.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } })),
    allPages(cursor => paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } })),
  ]);
  const runtime = runtimeEntry?.isFile() ? await readResearchRuntime(root, team.id).catch(error => {
    console.warn(`Could not read the member directory for team ${team.id}: ${String(error)}`);
    return null;
  }) : null;

  const configPaths: string[] = [];
  if (runtimeEntry) configPaths.push(runtimePath);
  let recordPaths: string[] = [];
  if (storageEntry?.isSymbolicLink()) configPaths.push(storage);
  else if (storageEntry) {
    if (!storageEntry.isDirectory()) throw new Error(`Team storage is not a directory: ${storage}`);
    const entries = await readdir(join(root, storage));
    if (entries.includes("prompts")) configPaths.push(prompts);
    recordPaths = entries.filter(name => name !== "prompts").sort().map(name => `${storage}/${name}`);
  }
  configPaths.push(file);
  const scope = buildTeamDeleteScope(project.id, team, workspaces, agents.map(entry => entry.agent), runtime?.workspaceId);
  const byId = new Map(workspaces.map(workspace => [workspace.id, workspace]));
  const candidates = await Promise.all(scope.workspaces.map(async candidate => {
    const workspace = byId.get(candidate.id);
    if (!candidate.available || !workspace) return candidate;
    const reason = await workspaceCheckoutSkip(root, workspace);
    return reason ? { ...candidate, available: false, reason } : candidate;
  }));
  const externalPaths = scope.externalPaths.filter(path => path !== file && path !== runtimePath);
  return { root, storage, prompts, hasStorageDirectory: storageEntry?.isDirectory() ?? false, configPaths, recordPaths, members: scope.members, externalPaths, workspaces: candidates };
}

export async function previewTeamDelete({ projectId, file }: Target, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof teamDeletePreviewRpc>> {
  const project = await projectOf(paseo, { projectId });
  const plan = await withProjectWriteLock(project.root, () => deletionPlan(project, file, paseo));
  return {
    sessions: { count: plan.members.length, memberIds: plan.members.map(member => member.memberId) },
    configPaths: plan.configPaths, recordPaths: plan.recordPaths, externalPaths: plan.externalPaths, workspaces: plan.workspaces,
  };
}

export async function deleteTeam({ projectId, file, keepRecords = true, archiveWorkspace = false }: Target & DeleteOptions, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof teamDeleteRpc>> {
  const project = await projectOf(paseo, { projectId });
  return withProjectWriteLock(project.root, async () => {
    const plan = await deletionPlan(project, file, paseo);
    const result: Required<RpcOutput<typeof teamDeleteRpc>> = {
      files: [], archived: 0, failures: [], fileFailures: [], deletedPaths: [], keptRecordPaths: plan.recordPaths, workspaceResults: [],
    };
    for (const { agentId } of plan.members) {
      try { await paseo.agents.ref(agentId).archive(); result.archived++; }
      catch (error) { result.failures.push(`agent ${agentId}: ${String(error)}`); }
    }
    if (result.failures.length) return result;

    // Keep the definition available for another attempt if cleanup fails.
    const paths = plan.configPaths.filter(path => path !== file);
    if (!keepRecords && plan.hasStorageDirectory) paths.push(plan.storage);
    paths.push(file);
    for (const path of paths) {
      try {
        const info = await ownedEntry(plan.root, path);
        if (info) {
          const absolute = join(plan.root, path);
          if (info.isDirectory() && (path === plan.storage || path === plan.prompts)) {
            await rm(absolute, { recursive: true, force: true });
          } else await unlink(absolute);
          result.deletedPaths.push(path);
          if (path === file) result.files.push(file);
        }
        if (path === plan.storage) result.keptRecordPaths = [];
      } catch (error) {
        if (!missing(error)) {
          result.fileFailures.push(`${path}: ${String(error)}`);
          return result;
        }
      }
    }
    if (!archiveWorkspace) return result;

    for (const { id, title, available, reason } of plan.workspaces) {
      const workspaceResult = { id, title };
      if (!available) {
        result.workspaceResults.push({ ...workspaceResult, status: "skipped", reason });
        continue;
      }
      try {
        const handle = paseo.workspaces.ref(id);
        const current = await handle.refresh();
        const skip = !current || current.projectId !== project.id ? "Workspace is missing or no longer belongs to the Project." : await workspaceCheckoutSkip(plan.root, current);
        if (skip) {
          result.workspaceResults.push({ ...workspaceResult, status: "skipped", reason: skip });
          continue;
        }
        const archived = await handle.archive();
        if (archived?.error) throw new Error(archived.error);
        result.workspaceResults.push({ ...workspaceResult, status: "archived" });
      } catch (error) {
        result.workspaceResults.push({ ...workspaceResult, status: "failed", reason: `Workspace archive failed. Deleted files were not restored. ${String(error)}` });
      }
    }
    return result;
  });
}
