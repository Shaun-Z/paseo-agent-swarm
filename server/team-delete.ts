import { forgetAutomaticContinue } from "./member-continue";
import { forgetMoves } from "./member-moves";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { lstat, readdir, realpath, rm, unlink } from "./guarded-files";
import { assertNativeOwned } from "./shadow/native-guard";
import { knownPlacement, shadowRuntime, updateObservedPlacement } from "./shadow/runtime";
import { join } from "node:path";
import type { teamDeletePreviewRpc, teamDeleteRpc } from "../shared/research-rpc";
import { stewardChangeFile } from "../shared/steward";
import { hintPreferencesFile, isManagedDefinition, RUNTIME_ROOTS, runtimeFile, swarmPackageDirectory } from "../shared/swarm-paths";
import { buildTeamDeleteScope, workspaceSkipReason } from "../shared/team-delete-plan";
import { TEAM_STORAGE_ROOTS, teamPromptsDirectory, teamStateDirectory } from "../shared/team-storage";
import { allPages } from "./pagination";
import { readResearchRuntimeFile, withProjectWriteLock } from "./research-team";
import { projectOf, projectTeamWorkspaces, teamFileErrors, type Project } from "./team-directory";
import { retireGeneratedApprovals } from "./generated-layer";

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
  if (!isManagedDefinition(file)) throw new Error(`${file} is not a swarm file of ${project.name}.`);
  const definition = await ownedEntry(root, file);
  if (!definition) throw new Error(`${file} is not a swarm file of ${project.name}.`);
  if (!definition.isFile()) throw new Error(`Swarm definition is not a regular Project file: ${file}`);
  const resolution = await projectTeamWorkspaces({ ...project, root }, paseo);
  const { listing } = resolution;
  const errors = teamFileErrors(listing, file);
  if (errors.length) throw new Error(errors.join("\n"));
  const own = listing.teams.find(entry => entry.file === file);
  if (!own) throw new Error(`${file} is not a swarm file of ${project.name}.`);

  const { team } = own;
  const runtimes = RUNTIME_ROOTS.map(store => runtimeFile(team.id, store));
  const [runtimeEntries, storageEntries, workspaces, agents] = await Promise.all([
    Promise.all(runtimes.map(async path => ({ path, entry: await ownedEntry(root, path) }))),
    Promise.all(TEAM_STORAGE_ROOTS.map(async store => {
      const storage = teamStateDirectory(team.id, store);
      return { storage, prompts: teamPromptsDirectory(team.id, store), entry: await ownedEntry(root, storage) };
    })),
    allPages(cursor => paseo.workspaces.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } })),
    allPages(cursor => paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } })),
  ]);
  const configPaths: string[] = [];
  const hints = hintPreferencesFile(team.id);
  if (await ownedEntry(root, hints)) configPaths.push(hints);
  const runtimeWorkspaceIds: string[] = [], stewardIds: string[] = [];
  const change = stewardChangeFile(team.id);
  if (await ownedEntry(root, change)) configPaths.push(change);
  for (const { path, entry } of runtimeEntries) {
    if (!entry) continue;
    configPaths.push(path);
    if (entry.isFile()) {
      const runtime = await readResearchRuntimeFile(root, path).catch(error => {
        console.warn(`Could not read the member directory for swarm ${team.id}: ${String(error)}`);
        return null;
      });
      if (runtime) runtimeWorkspaceIds.push(runtime.workspaceId);
      if (runtime?.steward) stewardIds.push(runtime.steward.agentId);
    }
  }
  const recordPaths: string[] = [], storagePaths: string[] = [], recursivePaths = new Set<string>();
  for (const { storage, prompts, entry } of storageEntries) {
    if (!entry) continue;
    if (entry.isSymbolicLink()) {
      configPaths.push(storage);
      continue;
    }
    if (!entry.isDirectory()) throw new Error(`Swarm storage is not a directory: ${storage}`);
    storagePaths.push(storage);
    recursivePaths.add(storage);
    const entries = await readdir(join(root, storage));
    if (entries.includes("prompts")) {
      configPaths.push(prompts);
      recursivePaths.add(prompts);
    }
    recordPaths.push(...entries.filter(name => name !== "prompts").sort().map(name => `${storage}/${name}`));
  }
  configPaths.push(file);
  const scope = buildTeamDeleteScope(project.id, team, workspaces, agents.map(entry => entry.agent), runtimeWorkspaceIds);
  const byId = new Map(workspaces.map(workspace => [workspace.id, workspace]));
  const matchedWorkspace = resolution.byTeamFile.get(file);
  const candidates = await Promise.all(scope.workspaces.filter(candidate => !candidate.available || candidate.id === matchedWorkspace?.id).map(async candidate => {
    const workspace = byId.get(candidate.id);
    if (!candidate.available || !workspace) return candidate;
    const reason = await workspaceCheckoutSkip(root, workspace);
    return reason ? { ...candidate, available: false, reason } : candidate;
  }));
  const directory = swarmPackageDirectory(file);
  const externalPaths = directory ? [] : scope.externalPaths.filter(path => path !== file && !runtimes.includes(path));
  const remainingPackagePaths = directory ? [
    directory,
    ...(await readdir(join(root, directory))).sort().map(entry => `${directory}/${entry}`).filter(path => path !== file),
  ] : undefined;
  // The Steward is not a member, but it belongs to this swarm and stops with it.
  const stewards = agents.map(entry => entry.agent).filter(agent => stewardIds.includes(agent.id) && !agent.archivedAt)
    .map(agent => ({ agentId: agent.id, memberId: "steward" }));
  return { root, teamId: team.id, storagePaths, recursivePaths, configPaths, recordPaths, members: [...scope.members, ...stewards], externalPaths, remainingPackagePaths, workspaces: candidates };
}

export async function previewTeamDelete({ projectId, file }: Target, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof teamDeletePreviewRpc>> {
  const project = await projectOf(paseo, { projectId });
  const plan = await withProjectWriteLock(project.root, () => deletionPlan(project, file, paseo));
  return {
    sessions: { count: plan.members.length, memberIds: plan.members.map(member => member.memberId) },
    configPaths: plan.configPaths, recordPaths: plan.recordPaths, externalPaths: plan.externalPaths, workspaces: plan.workspaces,
    ...(plan.remainingPackagePaths && { remainingPackagePaths: plan.remainingPackagePaths }),
  };
}

export async function deleteTeam({ projectId, file, keepRecords = true, archiveWorkspace = false }: Target & DeleteOptions, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof teamDeleteRpc>> {
  const project = await projectOf(paseo, { projectId });
  return withProjectWriteLock(project.root, async () => {
    const plan = await deletionPlan(project, file, paseo);
    await assertNativeOwned(paseo, { projectId, teamId: plan.teamId, definition: file });
    // The plan can match a Workspace by title alone, so it may belong to another, protected swarm.
    if (archiveWorkspace) for (const { id, available } of plan.workspaces) {
      if (available) await assertNativeOwned(paseo, { projectId, workspaceId: id });
    }
    const result: Required<RpcOutput<typeof teamDeleteRpc>> = {
      files: [], archived: 0, failures: [], fileFailures: [], deletedPaths: [], keptRecordPaths: plan.recordPaths, workspaceResults: [],
    };
    for (const { agentId } of plan.members) {
      try { await paseo.agents.ref(agentId).archive(); result.archived++; }
      catch (error) { result.failures.push(`agent ${agentId}: ${String(error)}`); }
    }
    if (result.failures.length) return result;
    try { await retireGeneratedApprovals(plan.root, projectId, plan.teamId); }
    catch (error) {
      result.fileFailures.push(`Could not retire generated member approvals: ${String(error)}`);
      return result;
    }

    try { await forgetAutomaticContinue(plan.root, projectId, plan.teamId); }
    catch (error) {
      result.fileFailures.push(`Could not turn off the automatic "continue": ${String(error)}`);
      return result;
    }

    try { await forgetMoves(projectId, plan.teamId); }
    catch (error) {
      result.fileFailures.push(`Could not remove the record of moves to a backup: ${String(error)}`);
      return result;
    }

    // Keep the definition available for another attempt if cleanup fails.
    const paths = plan.configPaths.filter(path => path !== file);
    if (!keepRecords) paths.push(...plan.storagePaths);
    paths.push(file);
    for (const path of paths) {
      try {
        const info = await ownedEntry(plan.root, path);
        if (info) {
          const absolute = join(plan.root, path);
          if (info.isDirectory() && plan.recursivePaths.has(path)) {
            await rm(absolute, { recursive: true, force: true });
          } else await unlink(absolute);
          result.deletedPaths.push(path);
          if (path === file) {
            result.files.push(file);
            const placement = knownPlacement(paseo, projectId, file);
            if (placement?.teamId === plan.teamId) {
              const observer = shadowRuntime(paseo)?.observer;
              observer?.fact(placement, "definition_drift", { source: "destroy", provenance: "observed" });
              observer?.distrust(placement);
              updateObservedPlacement(paseo, projectId, file, plan.teamId);
            }
          }
        }
        if (plan.storagePaths.includes(path)) {
          result.keptRecordPaths = result.keptRecordPaths.filter(record => !record.startsWith(`${path}/`));
        }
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
