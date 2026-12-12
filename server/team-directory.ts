import { resolveTeamWorkspaces, type TeamWorkspace } from "./team-workspaces";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { lstat, readdir, readFile, realpath } from "./guarded-files";
import { join } from "node:path";
import { workspaceLabel } from "../shared/apply-plan";
import { PackageResearchTeamSchema, ResearchTeamSchema, type ResearchTeam } from "../shared/research-team";
import { DEFINITION_DIRECTORIES, PACKAGE_DEFINITIONS, SINGLE_DEFINITIONS, SWARMS_DIR, swarmPackageDirectory } from "../shared/swarm-paths";
import type { teamProjectsRpc, teamReconnectRpc, teamRestoreRpc } from "../shared/research-rpc";
import { allPages } from "./pagination";
import { applyResearchUnlocked, atomic, researchContext, withProjectWriteLock, type AppliedPlacement } from "./research-team";
import { isTeamConfigFile, parseTeamConfig, serializeTeamConfig } from "./team-config";
import { projectImportText } from "./project-files";
import { activeGenerated, effectiveGenerated } from "./generated-layer";
import { existingRuntimeFile } from "./swarm-paths";
import { readResearchRuntimeFile } from "./team-runtime";
import { assertNativeOwned } from "./shadow/native-guard";
import { knownPlacement, observeNative, observedEffect, observedPlacementMutation, updateObservedPlacement } from "./shadow/runtime";
import { digest } from "./shadow/policy";

type Api = PluginHandlerContext["paseo"];
type Target = { workspaceId: string } | { projectId: string };
export type Project = { id: string; name: string; root: string };
export type TeamFile = { file: string; team: ResearchTeam };
type TeamConfigIssue = { files: string[]; message: string; kind?: "duplicate-workspace" };
export type TeamListing = { teams: TeamFile[]; names: string[]; errors: string[]; issues: TeamConfigIssue[] };
const key = (value: string) => value.trim().toLowerCase();
const workspaces = (paseo: Api) => allPages(cursor => paseo.workspaces.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));

async function projects(paseo: Api): Promise<Project[]> {
  return (await paseo.projects.list()).projects.map(project => ({ id: project.projectId, name: project.projectCustomName || project.projectDisplayName, root: project.projectRootPath }));
}
export async function projectOf(paseo: Api, target: Target): Promise<Project> {
  if ("projectId" in target) {
    const project = (await projects(paseo)).find(project => project.id === target.projectId);
    if (!project) throw new Error(`Project ${target.projectId} was not found.`);
    return project;
  }
  const workspace = await paseo.workspaces.ref(target.workspaceId).refresh();
  if (!workspace) throw new Error(`Workspace ${target.workspaceId} was not found.`);
  return { id: workspace.projectId, name: workspace.projectCustomName || workspace.projectDisplayName, root: workspace.projectRootPath };
}

/** Only member/Profile team definitions participate in the current workflow. */
export async function projectTeams(project: Project): Promise<TeamListing> {
  const single = (await Promise.all(SINGLE_DEFINITIONS.map(file => {
    return lstat(join(project.root, file)).then(() => [file], (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : [file]);
  }))).flat();
  const issues: TeamConfigIssue[] = [];
  const names = [...single];
  for (const directory of DEFINITION_DIRECTORIES) {
    const entries = await readdir(join(project.root, directory), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") issues.push({ files: [directory], message: `${directory}: ${String(error)}` });
      return [];
    });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = `${directory}/${entry.name}`;
      if (directory === SWARMS_DIR && entry.isDirectory()) {
        const children: string[] = await readdir(join(project.root, path)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") issues.push({ files: [path], message: `${path}: ${String(error)}` });
          return [];
        });
        names.push(...PACKAGE_DEFINITIONS.filter(name => children.includes(name)).map(name => `${path}/${name}`));
      } else if (isTeamConfigFile(entry.name)) names.push(path);
    }
  }
  const teams: TeamFile[] = [];
  for (const file of names) {
    try {
      const inPackage = !!swarmPackageDirectory(file);
      const source = inPackage ? await projectImportText(project.root, file) : await readFile(join(project.root, file), "utf8");
      if (source === null) continue;
      const value = parseTeamConfig(file, source);
      // Retired definitions stay on disk; they are neither converted nor managed.
      if (value && typeof value === "object" && "version" in value && value.version === 1) continue;
      const parsed = (inPackage ? PackageResearchTeamSchema : ResearchTeamSchema).safeParse(value);
      if (parsed.success) teams.push({ file, team: parsed.data });
      else issues.push(...parsed.error.issues.map(issue => ({ files: [file], message: `${file}: ${issue.path.join(".")}: ${issue.message}` })));
    } catch (error) { issues.push({ files: [file], message: `${file}: ${String(error)}` }); }
  }
  const ids = new Map<string, string>(), owners = new Map<string, string>();
  for (const { file, team } of teams) {
    const idOwner = ids.get(key(team.id)), workspaceOwner = owners.get(key(team.workspace));
    if (idOwner) issues.push({ files: [idOwner, file], message: `${idOwner} and ${file}: duplicate swarm ID ${team.id}` });
    else ids.set(key(team.id), file);
    if (workspaceOwner) issues.push({ kind: "duplicate-workspace", files: [workspaceOwner, file], message: `${workspaceOwner} and ${file}: multiple swarms use workspace ${team.workspace}` });
    else owners.set(key(team.workspace), file);
  }
  return { teams, names, issues, errors: issues.map(issue => issue.message) };
}
export async function projectTeamWorkspaces(project: Project, paseo: Api, entries?: readonly TeamWorkspace[]) {
  return resolveTeamWorkspaces(project, await projectTeams(project), entries ?? await workspaces(paseo));
}
export function teamFileErrors(listing: TeamListing, file: string): string[] {
  return listing.issues.filter(issue => issue.files.includes(file)).map(issue => issue.message);
}
export function resolveProjectTeam(listing: TeamListing, teamId: string, knownFile?: string) {
  const own = listing.teams.find(entry => entry.team.id === teamId);
  const file = own?.file ?? knownFile;
  const errors = file && listing.names.includes(file) ? teamFileErrors(listing, file) : listing.errors;
  return { own, errors };
}
export function teamFileFor(team: ResearchTeam, files: readonly TeamFile[], names: readonly string[]): string {
  const existing = files.find(entry => key(entry.team.workspace) === key(team.workspace));
  if (existing) return existing.file;
  const base = key(team.workspace).replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "") || "swarm";
  const taken = new Set(names.map(key));
  let file = `${SWARMS_DIR}/${base}.yaml`;
  for (let n = 2; taken.has(key(file)); n++) file = `${SWARMS_DIR}/${base}-${n}.yaml`;
  return file;
}
export async function projectTeamsList(_input: RpcInput<typeof teamProjectsRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof teamProjectsRpc>> {
  const [allProjects, entries] = await Promise.all([projects(paseo), workspaces(paseo)]);
  return Promise.all(allProjects.map(async project => {
    const resolution = await projectTeamWorkspaces(project, paseo, entries);
    const { teams, errors } = resolution.listing;
    const own = entries.filter(entry => entry.projectId === project.id && !entry.archivingAt);
    const rows = await Promise.all(teams.map(async ({ file, team }) => {
      const matched = resolution.byTeamFile.get(file);
      const workspaceId = matched?.id ?? null;
      try {
        if (workspaceId) ({ team } = effectiveGenerated(team, await activeGenerated(await realpath(project.root), project.id, team, workspaceId)));
        return { file, goal: team.goal, orchestratorWorkspace: matched ? workspaceLabel(matched) : team.workspace, workspaceId, roles: team.roles.length, members: team.members.length };
      } catch (error) {
        return { file, goal: team.goal, orchestratorWorkspace: matched ? workspaceLabel(matched) : team.workspace, workspaceId, roles: team.roles.length, members: team.members.length,
          error: `${file}: ${String(error)}` };
      }
    }));
    return { ...project, workspaces: own.map(entry => ({ id: entry.id, title: workspaceLabel(entry) })),
      titleConflicts: resolution.titleConflicts, bindingWarnings: resolution.bindingWarnings, errors: [...errors, ...rows.flatMap(row => row.error ? [row.error] : [])], teams: rows.map(({ error, ...row }) => row) };
  }));
}
export { deleteTeam, previewTeamDelete } from "./team-delete";
export async function reconnectTeam({ projectId, file, workspaceId }: RpcInput<typeof teamReconnectRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof teamReconnectRpc>> {
  const project = await projectOf(paseo, { projectId });
  return withProjectWriteLock(project.root, async () => {
    const resolution = await projectTeamWorkspaces(project, paseo);
    const { listing } = resolution;
    const errors = teamFileErrors(listing, file);
    if (errors.length) return { ok: false, errors };
    const own = listing.teams.find(entry => entry.file === file);
    if (!own) throw new Error(`${file} is not a swarm file of ${project.name}.`);
    const workspace = (await workspaces(paseo)).find(entry => entry.id === workspaceId && entry.projectId === projectId && !entry.archivingAt);
    if (!workspace) return { ok: false, errors: [`Workspace ${workspaceId} was not found in ${project.name}.`] };
    const root = await realpath(project.root);
    for (const path of [workspace.projectRootPath, workspace.workspaceDirectory]) {
      if (path && await realpath(path).catch(() => null) !== root) return { ok: false, errors: [`Workspace ${workspaceId} must use the Project checkout.`] };
    }
    const title = workspaceLabel(workspace);
    if (listing.teams.some(entry => entry.file !== file && key(entry.team.workspace) === key(title)) ||
        (resolution.byWorkspaceId.get(workspaceId)?.file !== undefined && resolution.byWorkspaceId.get(workspaceId)?.file !== file)) return { ok: false, errors: [`Workspace "${title}" belongs to another swarm.`] };
    await assertNativeOwned(paseo, { projectId, workspaceId, teamId: own.team.id, definition: file });
    const source = await readFile(join(project.root, file), "utf8");
    const runtime = await existingRuntimeFile(project.root, own.team.id).catch(() => null);
    const saved = runtime ? await readResearchRuntimeFile(project.root, runtime).catch(() => null) : null;
    const placement = knownPlacement(paseo, projectId, file);
    const observe = placement?.teamId === own.team.id ? observeNative(paseo, placement, "reconnect") : undefined;
    return observedPlacementMutation(paseo, placement, async () => {
      const nextSource = serializeTeamConfig(file, { ...own.team, workspace: title }, source);
      const result = await observedEffect(observe, { scope: "workspace", changes: [] }, async () => {
        await atomic(join(project.root, file), nextSource);
        // Explicit Reconnect moves the binding; implicit title resolution must never do so.
        if (runtime && saved && saved.workspaceId !== workspaceId) {
          await atomic(join(project.root, runtime), JSON.stringify({ ...saved, workspaceId }, null, 2) + "\n");
        }
        return { ok: true as const, files: [file] };
      }, () => ({ scope: "workspace", changes: (saved?.members ?? []).slice(0, 64).map(member => ({ member_id: member.id,
        old_agent_ref: member.agentId, new_agent_ref: member.agentId, result: "unchanged" })),
        total: saved?.members.length ?? 0, truncated: (saved?.members.length ?? 0) > 64 }));
      if (runtime && saved && saved.workspaceId !== workspaceId && placement?.workspaceId === saved.workspaceId) {
        updateObservedPlacement(paseo, projectId, file, own.team.id, workspaceId, observe && { before: digest(source), after: digest(nextSource) });
      }
      return result;
    });
  });
}
export async function restoreTeam({ projectId, file }: RpcInput<typeof teamRestoreRpc>, ctx: PluginHandlerContext): Promise<RpcOutput<typeof teamRestoreRpc>> {
  const project = await projectOf(ctx.paseo, { projectId });
  return withProjectWriteLock(project.root, async () => {
    const context = await researchContext({ projectId }, ctx.paseo, project);
    const errors = teamFileErrors(context.listing, file);
    if (errors.length) throw new Error(errors.join("\n"));
    const own = context.listing.teams.find(entry => entry.file === file);
    if (!own) throw new Error(`${file} is not a swarm file of ${project.name}.`);
    // Refuse before observing a Restore. Apply checks again with the Workspace it finds by title.
    await assertNativeOwned(ctx.paseo, { projectId, teamId: own.team.id, definition: file });
    const placement = knownPlacement(ctx.paseo, projectId, file);
    const observe = placement?.teamId === own.team.id ? observeNative(ctx.paseo, placement, "restore") : undefined;
    return observedPlacementMutation(ctx.paseo, placement, async () => {
      let members: AppliedPlacement[] = [];
      let savedSource: { before: string; after: string } | undefined;
      const result = await observedEffect(observe, { scope: "workspace", changes: [] },
        () => applyResearchUnlocked(context, own.team, {}, ctx.paseo, {
          observePlacement: observe && (placements => { members = placements; }),
          observeDefinition: observe && ((after, before) => { if (before) savedSource = { before, after }; }),
        }), () => ({ scope: "workspace", changes: members.slice(0, 64).map(member => ({ member_id: member.member_id,
        new_agent_ref: member.agent_ref, result: "changed" })), total: members.length, truncated: members.length > 64 }));
      if (placement?.teamId === own.team.id) updateObservedPlacement(ctx.paseo, projectId, file, own.team.id, result.workspaceId, savedSource);
      return result;
    });
  });
}
