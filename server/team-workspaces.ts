import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { workspaceLabel } from "../shared/apply-plan";
import { runtimeFile } from "../shared/research-team";
import type { Project, TeamFile, TeamListing } from "./team-directory";
import { readResearchRuntimeFile } from "./team-runtime";
import { existingRuntimeFile } from "./swarm-paths";

type Api = PluginHandlerContext["paseo"];
export type TeamWorkspace = NonNullable<Awaited<ReturnType<ReturnType<Api["workspaces"]["ref"]>["refresh"]>>> & { archivedAt?: string | null };
const key = (value: string) => value.trim().toLowerCase();

/** Stable host-local ownership wins; only unbound definitions may fall back to an unclaimed title. */
export async function resolveTeamWorkspaces(project: Project, listing: TeamListing, workspaces: readonly TeamWorkspace[], lookupWorkspace?: (id: string, entry: TeamFile) => Promise<TeamWorkspace | undefined>) {
  const active = workspaces.filter(workspace => !workspace.archivingAt && !workspace.archivedAt);
  const local = active.filter(workspace => workspace.projectId === project.id);
  const byWorkspaceId = new Map<string, TeamFile>();
  const byTeamFile = new Map<string, TeamWorkspace>();
  const matchByFile = new Map<string, "binding" | "title">();
  const unbound: TeamFile[] = [];
  const bindingWarnings: string[] = [];
  const ownershipIssues: TeamListing["issues"] = [];
  const claim = (entry: TeamFile, workspace: TeamWorkspace, match: "binding" | "title") => {
    const previous = byWorkspaceId.get(workspace.id);
    if (previous && previous.file !== entry.file) {
      ownershipIssues.push({ files: [previous.file, entry.file], message: `Workspace ${workspace.id} is claimed by ${previous.file} and ${entry.file}. Repair the conflicting swarm definitions or runtime bindings before applying.` });
      // Keep the first owner in deterministic definition order. Both files are blocked by the issue.
      return;
    }
    byWorkspaceId.set(workspace.id, entry); byTeamFile.set(entry.file, workspace); matchByFile.set(entry.file, match);
  };
  for (const entry of listing.teams) {
    let runtime, file = runtimeFile(entry.team.id);
    try {
      file = await existingRuntimeFile(project.root, entry.team.id) ?? file;
      runtime = await readResearchRuntimeFile(project.root, file);
    } catch { bindingWarnings.push(file); }
    let bound = runtime ? active.find(workspace => workspace.id === runtime.workspaceId) : undefined;
    if (!bound && runtime && lookupWorkspace) {
      const candidate = await lookupWorkspace(runtime.workspaceId, entry).catch(() => undefined);
      if (candidate && !candidate.archivingAt && !candidate.archivedAt) bound = candidate;
    }
    if (!bound) { unbound.push(entry); continue; }
    if (bound.projectId !== project.id) {
      // Copied checkouts can retain runtime files from the original Project.
      bindingWarnings.push(file); unbound.push(entry); continue;
    }
    claim(entry, bound, "binding");
  }
  for (const entry of unbound) {
    const candidates = local.filter(workspace => !byWorkspaceId.has(workspace.id) && key(workspaceLabel(workspace)) === key(entry.team.workspace));
    if (candidates.length > 1) {
      ownershipIssues.push({ files: [entry.file], message: `${entry.file}: Swarm ${entry.team.id} matches multiple active Workspaces. Give the Workspaces distinct titles or repair its runtime binding.` });
      continue;
    }
    if (candidates[0]) claim(entry, candidates[0], "title");
  }
  // After the first Apply in a title swap, stored titles may temporarily coincide.
  // Distinct active bindings still prove ownership; unbound duplicate titles remain errors.
  const titleConflicts: { first: string; second: string }[] = [];
  const issues = [...listing.issues, ...ownershipIssues].filter(issue => {
    if (issue.kind !== "duplicate-workspace") return true;
    const owners = issue.files.map(file => matchByFile.get(file) === "binding" ? byTeamFile.get(file)?.id : undefined);
    const distinct = owners.every(Boolean) && new Set(owners).size === owners.length;
    if (distinct) titleConflicts.push({ first: workspaceLabel(byTeamFile.get(issue.files[0]!)!), second: workspaceLabel(byTeamFile.get(issue.files[1]!)!) });
    return !distinct;
  });
  return { listing: { ...listing, issues, errors: issues.map(issue => issue.message) }, byWorkspaceId, byTeamFile, matchByFile, titleConflicts, bindingWarnings: [...new Set(bindingWarnings)] };
}

export type TeamWorkspaceResolution = Awaited<ReturnType<typeof resolveTeamWorkspaces>>;
/** Resolve a Project-level title without taking a definition bound to another active Workspace. */
export function teamForWorkspaceTitle(resolution: TeamWorkspaceResolution, title: string) {
  const current = [...resolution.byTeamFile].filter(([, workspace]) => key(workspaceLabel(workspace)) === key(title));
  if (current.length > 1) throw new Error("Multiple Workspaces have this title. Open the intended Workspace instead.");
  if (current[0]) return resolution.listing.teams.find(entry => entry.file === current[0]![0]);
  const unbound = resolution.listing.teams.filter(entry => !resolution.byTeamFile.has(entry.file) && key(entry.team.workspace) === key(title));
  if (unbound.length > 1) throw new Error("Multiple swarm definitions use this Workspace title. Resolve the duplicate definitions first.");
  return unbound[0];
}
