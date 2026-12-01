import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { lstat, readdir, readFile, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { workspaceLabel } from "../shared/apply-plan";
import { MEMBER_LABEL, ResearchTeamSchema, runtimeFile, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
import type { teamDeleteRpc, teamProjectsRpc, teamReconnectRpc, teamRestoreRpc } from "../shared/research-rpc";
import { allPages } from "./pagination";
import { applyResearchUnlocked, atomic, readResearchRuntime, researchContext, withProjectWriteLock } from "./research-team";
import { isTeamConfigFile, parseTeamConfig, serializeTeamConfig } from "./team-config";

type Api = PluginHandlerContext["paseo"];
type Target = { workspaceId: string } | { projectId: string };
export type Project = { id: string; name: string; root: string };
export type TeamFile = { file: string; team: ResearchTeam };
type TeamConfigIssue = { files: string[]; message: string };
type TeamListing = { teams: TeamFile[]; names: string[]; errors: string[]; issues: TeamConfigIssue[] };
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
  const single = (await Promise.all(["json", "yaml", "yml"].map(ext => {
    const file = `.agents/team.${ext}`;
    return lstat(join(project.root, file)).then(() => [file], (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : [file]);
  }))).flat();
  const issues: TeamConfigIssue[] = [];
  const entries = await readdir(join(project.root, ".agents/teams")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") issues.push({ files: [".agents/teams"], message: `.agents/teams: ${String(error)}` });
    return [];
  });
  const names = [...single, ...entries.filter(isTeamConfigFile).sort().map(name => `.agents/teams/${name}`)];
  const teams: TeamFile[] = [];
  for (const file of names) {
    try {
      const value = parseTeamConfig(file, await readFile(join(project.root, file), "utf8"));
      // Retired definitions stay on disk; they are neither converted nor managed.
      if (value && typeof value === "object" && "version" in value && value.version === 1) continue;
      const parsed = ResearchTeamSchema.safeParse(value);
      if (parsed.success) teams.push({ file, team: parsed.data });
      else issues.push(...parsed.error.issues.map(issue => ({ files: [file], message: `${file}: ${issue.path.join(".")}: ${issue.message}` })));
    } catch (error) { issues.push({ files: [file], message: `${file}: ${String(error)}` }); }
  }
  const ids = new Map<string, string>(), owners = new Map<string, string>();
  for (const { file, team } of teams) {
    const idOwner = ids.get(key(team.id)), workspaceOwner = owners.get(key(team.workspace));
    if (idOwner) issues.push({ files: [idOwner, file], message: `${idOwner} and ${file}: duplicate team ID ${team.id}` });
    else ids.set(key(team.id), file);
    if (workspaceOwner) issues.push({ files: [workspaceOwner, file], message: `${workspaceOwner} and ${file}: multiple teams use workspace ${team.workspace}` });
    else owners.set(key(team.workspace), file);
  }
  return { teams, names, issues, errors: issues.map(issue => issue.message) };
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
  const base = key(team.workspace).replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "") || "team";
  const taken = new Set(names.map(key));
  let file = `.agents/teams/${base}.yaml`;
  for (let n = 2; taken.has(key(file)); n++) file = `.agents/teams/${base}-${n}.yaml`;
  return file;
}
export async function projectTeamsList(_input: RpcInput<typeof teamProjectsRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof teamProjectsRpc>> {
  const [allProjects, entries] = await Promise.all([projects(paseo), workspaces(paseo)]);
  return Promise.all(allProjects.map(async project => {
    const { teams, errors } = await projectTeams(project);
    const own = entries.filter(entry => entry.projectId === project.id && !entry.archivingAt);
    return { ...project, workspaces: own.map(entry => ({ id: entry.id, title: workspaceLabel(entry) })), errors,
      teams: teams.map(({ file, team }) => ({ file, goal: team.goal, orchestratorWorkspace: team.workspace,
        workspaceId: own.find(entry => key(workspaceLabel(entry)) === key(team.workspace))?.id ?? null, roles: team.roles.length, members: team.members.length })) };
  }));
}
export async function deleteTeam({ projectId, file }: RpcInput<typeof teamDeleteRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof teamDeleteRpc>> {
  const project = await projectOf(paseo, { projectId });
  return withProjectWriteLock(project.root, async () => {
    const listing = await projectTeams(project);
    const errors = teamFileErrors(listing, file);
    if (errors.length) throw new Error(errors.join("\n"));
    const own = listing.teams.find(entry => entry.file === file);
    if (!own) throw new Error(`${file} is not a team file of ${project.name}.`);
    const [entries, agents, runtime] = await Promise.all([
      workspaces(paseo),
      allPages(cursor => paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } })),
      readResearchRuntime(project.root, own.team.id).catch(error => {
        console.warn(`Could not read the member directory for team ${own.team.id}: ${String(error)}`);
        return null;
      }),
    ]);
    const projectWorkspaces = entries.filter(entry => entry.projectId === projectId);
    const projectWorkspaceIds = new Set(projectWorkspaces.map(entry => entry.id));
    const scope = new Set(projectWorkspaces.filter(entry => entry.id === runtime?.workspaceId || key(workspaceLabel(entry)) === key(own.team.workspace)).map(entry => entry.id));
    const labelled = agents.map(entry => entry.agent).filter(agent => !agent.archivedAt && agent.labels[TEAM_LABEL] === own.team.id && !!agent.labels[MEMBER_LABEL]);
    // Use the title and runtime Workspace as candidates, then extend the scope to every
    // Project Workspace with a matching labelled session so stale routing leaves no orphans.
    for (const agent of labelled) if (agent.workspaceId && projectWorkspaceIds.has(agent.workspaceId)) scope.add(agent.workspaceId);
    const members = labelled.filter(agent => agent.workspaceId && scope.has(agent.workspaceId));
    const failures: string[] = [], fileFailures: string[] = [], files: string[] = [];
    for (const agent of members) { try { await paseo.agents.ref(agent.id).archive(); } catch (error) { failures.push(`agent ${agent.id}: ${String(error)}`); } }
    if (failures.length) return { files, archived: members.length - failures.length, failures, fileFailures };
    for (const path of [file, runtimeFile(own.team.id)]) {
      try { await unlink(join(project.root, path)); if (path === file) files.push(file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") fileFailures.push(`${path}: ${String(error)}`); }
    }
    return { files, archived: members.length, failures, fileFailures };
  });
}
export async function reconnectTeam({ projectId, file, workspaceId }: RpcInput<typeof teamReconnectRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof teamReconnectRpc>> {
  const project = await projectOf(paseo, { projectId });
  return withProjectWriteLock(project.root, async () => {
    const listing = await projectTeams(project);
    const errors = teamFileErrors(listing, file);
    if (errors.length) return { ok: false, errors };
    const own = listing.teams.find(entry => entry.file === file);
    if (!own) throw new Error(`${file} is not a team file of ${project.name}.`);
    const workspace = (await workspaces(paseo)).find(entry => entry.id === workspaceId && entry.projectId === projectId && !entry.archivingAt);
    if (!workspace) return { ok: false, errors: [`Workspace ${workspaceId} was not found in ${project.name}.`] };
    const root = await realpath(project.root);
    for (const path of [workspace.projectRootPath, workspace.workspaceDirectory]) {
      if (path && await realpath(path).catch(() => null) !== root) return { ok: false, errors: [`Workspace ${workspaceId} must use the Project checkout.`] };
    }
    const title = workspaceLabel(workspace);
    if (listing.teams.some(entry => entry.file !== file && key(entry.team.workspace) === key(title))) return { ok: false, errors: [`Workspace "${title}" belongs to another team.`] };
    const source = await readFile(join(project.root, file), "utf8");
    await atomic(join(project.root, file), serializeTeamConfig(file, { ...own.team, workspace: title }, source));
    return { ok: true, files: [file] };
  });
}
export async function restoreTeam({ projectId, file }: RpcInput<typeof teamRestoreRpc>, ctx: PluginHandlerContext): Promise<RpcOutput<typeof teamRestoreRpc>> {
  const project = await projectOf(ctx.paseo, { projectId });
  return withProjectWriteLock(project.root, async () => {
    const context = await researchContext({ projectId }, ctx.paseo, project);
    const errors = teamFileErrors(context.listing, file);
    if (errors.length) throw new Error(errors.join("\n"));
    const own = context.listing.teams.find(entry => entry.file === file);
    if (!own) throw new Error(`${file} is not a team file of ${project.name}.`);
    return applyResearchUnlocked(context, own.team, {}, ctx.paseo);
  });
}
