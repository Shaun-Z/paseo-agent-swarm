import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { workspaceLabel } from "../shared/apply-plan";
import { type MemberMigrationRequest, type MigrationPreview, type MigrationTargetSchema } from "../shared/member-migration";
import { MEMBER_LABEL, TEAM_LABEL, PackageResearchTeamSchema, ResearchTeamSchema, type ResearchTeam } from "../shared/research-team";
import { swarmPackageDirectory } from "../shared/swarm-paths";
import type { SwarmGrant } from "../shared/swarm-grants";
import type { z } from "zod";
import { activeGenerated, effectiveGenerated, GENERATED_LABEL, generatedHash, promotedSession } from "./generated-layer";
import { migrationHash, type MigrationRecord } from "./migration-records";
import { allPages } from "./pagination";
import { projectFileInfo, projectImportText } from "./project-files";
import { researchContext } from "./research-team";
import { parseTeamConfig, serializeTeamConfig } from "./team-config";
import { teamFileErrors, teamFileFor } from "./team-directory";

type Api = PluginHandlerContext["paseo"];
type Context = Awaited<ReturnType<typeof researchContext>>;
type Preview = Omit<MigrationPreview, "migrationId" | "previewHash">;
type Target = z.infer<typeof MigrationTargetSchema>;
type Plan = Omit<MigrationRecord, "request" | "preview">;

export const emptyMigrationPreview = (): Preview => ({
  target: null, orchestratorMemberId: null, preselectedOrchestrator: false,
  items: [], roles: [], sourceMembersRemoved: [], sourceRolesRemoved: [], sourceScopeChanges: [], archives: [], conflicts: [],
});
const key = (value: string) => value.trim().toLowerCase();
const schemaFor = (file: string) => swarmPackageDirectory(file) ? PackageResearchTeamSchema : ResearchTeamSchema;

export async function readMigrationPrompt(root: string, path: string) {
  const info = await projectFileInfo(root, path);
  if (!info || info.size > 512 * 1024) throw new Error(`Prompt is missing or exceeds 512 KiB: ${path}`);
  return readFile(join(root, path));
}

export function existingMigrationTargets({ project, own, listing, workspaces }: Context) {
  return listing.teams.filter(entry => entry.team.id !== own?.team.id && !teamFileErrors(listing, entry.file).length).map(({ file, team }) => ({
    file, teamId: team.id, workspace: team.workspace,
    workspaceId: workspaces.find(ws => ws.projectId === project.id && !ws.archivingAt && key(workspaceLabel(ws)) === key(team.workspace))?.id ?? null,
  }));
}

async function resolveTarget(input: MemberMigrationRequest, context: Context, root: string) {
  const { listing, project, workspaces, own } = context;
  const { target } = input;
  if (target.kind === "existing") {
    if (key(target.teamId) === key(own!.team.id)) throw new Error("Choose a different Swarm.");
    const candidate = existingMigrationTargets(context).find(entry => entry.teamId === target.teamId);
    if (!candidate) throw new Error("The target Swarm is unavailable in this Project.");
    const matching = workspaces.filter(ws =>
      ws.projectId === project.id && !ws.archivingAt && key(workspaceLabel(ws)) === key(candidate.workspace));
    if (matching.length > 1) throw new Error("The target Swarm matches multiple active Workspaces.");
    const workspace = matching[0];
    if (workspace && await realpath(workspace.workspaceDirectory).catch(() => null) !== root) {
      throw new Error("The target Workspace must use the Project checkout.");
    }
    return { target: candidate, team: listing.teams.find(entry => entry.file === candidate.file)!.team, newTarget: false };
  }
  if (listing.errors.length) throw new Error("Resolve Swarm definition errors before creating a target.");
  if (listing.teams.some(entry => key(entry.team.workspace) === key(target.workspace)) ||
      workspaces.some(ws => ws.projectId === project.id && !ws.archivingAt && key(workspaceLabel(ws)) === key(target.workspace))) {
    throw new Error("Choose an unused Workspace title for the new Swarm.");
  }
  const base = key(target.name).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "swarm";
  const ids = new Set(listing.teams.map(entry => key(entry.team.id)));
  let id = base;
  for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
  const team: ResearchTeam = { version: 2, id, workspace: target.workspace, goal: "", orchestratorMemberId: "",
    commonPromptFiles: [], roles: [], members: [] };
  const next: Target = { file: teamFileFor(team, listing.teams, listing.names), teamId: id, workspace: team.workspace, workspaceId: null };
  return { target: next, team, newTarget: true };
}

function planRoleGrants(role: ResearchTeam["roles"][number], recipients: string[] | undefined, selected: Map<string, string>,
  destination: Set<string>, holders: string[], sourceOrchestratorOnly: boolean) {
  const others: SwarmGrant[] = (role.grants ?? (sourceOrchestratorOnly
    ? [{ capability: "swarm.propose" }, { capability: "paseo.read" }] : [])).filter(grant => grant.capability !== "team.message");
  const canMessage = role.grants === undefined || role.grants.some(grant => grant.capability === "team.message");
  const wildcard = role.grants === undefined || role.grants.some(grant =>
    grant.capability === "team.message" && (grant.scope === undefined || grant.scope === "*"));
  const named = [...new Set(role.grants?.flatMap(grant =>
    grant.capability === "team.message" && Array.isArray(grant.scope) ? grant.scope : []) ?? [])];
  const missingRecipients = named.filter(id => !destination.has(selected.get(id) ?? id));
  const known = named.map(id => selected.get(id) ?? id).filter(id => destination.has(id));
  const teammates = [...selected.values()].filter(id => holders.some(holder => holder !== id));
  const allowedRecipients = [...new Set(wildcard ? [...teammates, ...known] : known)].sort();
  const scope = recipients ?? allowedRecipients;
  if (scope.some(id => !allowedRecipients.includes(id)) || (!canMessage && scope.length)) {
    throw new Error(`Role ${role.id} cannot widen its team.message scope.`);
  }
  if (scope.length) others.push({ capability: "team.message", scope: [...new Set(scope)] });
  return { grants: others, allowedRecipients, missingRecipients };
}

export async function planMemberMigration(input: MemberMigrationRequest, context: Context, paseo: Api): Promise<{ preview: Preview; plan?: Plan }> {
  const { workspaceId } = input;
  const { project: { id: projectId, root }, own, listing, workspace } = context;
  if (!own || !workspace || teamFileErrors(listing, own.file).length ||
      await realpath(workspace.workspaceDirectory).catch(() => null) !== root) {
    throw new Error("Move members only from a valid Swarm in the Project checkout.");
  }
  const preview = emptyMigrationPreview();
  const targetInfo = await resolveTarget(input, context, root);
  const { target, team: targetTeam, newTarget } = targetInfo;
  preview.target = target;
  const [sourceBefore, targetBefore, sourceEntries, targetEntries, agentRows] = await Promise.all([
    projectImportText(root, own.file),
    projectImportText(root, target.file),
    activeGenerated(root, projectId, own.team, workspaceId),
    target.workspaceId ? activeGenerated(root, projectId, targetTeam, target.workspaceId) : [],
    allPages(cursor => paseo.agents.list({ filter: { includeArchived: true, includeBackground: true }, page: { limit: 100, cursor } })),
  ]);
  if (sourceBefore === null || generatedHash(schemaFor(own.file).parse(parseTeamConfig(own.file, sourceBefore))) !== generatedHash(own.team) ||
      (newTarget ? targetBefore !== null : targetBefore === null ||
        generatedHash(schemaFor(target.file).parse(parseTeamConfig(target.file, targetBefore))) !== generatedHash(targetTeam))) {
    throw new Error("A Swarm definition changed. Preview the move again.");
  }
  const source = effectiveGenerated(own.team, sourceEntries);
  const destination = effectiveGenerated(targetTeam, targetEntries);
  const selected = new Map(input.members.map(row => [row.memberId, row.targetMemberId ?? row.memberId]));
  if (selected.size !== input.members.length) throw new Error("Select each member only once.");
  const chosen = input.members.map(({ memberId }) => {
    const member = source.team.members.find(item => item.id === memberId);
    if (!member) throw new Error(`Unknown source member ${memberId}.`);
    return member;
  });
  const occupied = new Set(destination.team.members.map(member => key(member.id)));
  for (const id of selected.values()) {
    if (occupied.has(key(id))) preview.conflicts.push(`Member ID ${id} already exists in the target. Choose a different ID.`);
    occupied.add(key(id));
  }

  const agents = agentRows.map(row => row.agent).filter(agent => agent.workspaceId === workspaceId && agent.labels[TEAM_LABEL] === own.team.id);
  const belongs = (memberId: string, agent: typeof agents[number]) => {
    if (agent.labels[MEMBER_LABEL] !== memberId) return false;
    const launch = source.launch.get(memberId);
    if (launch) return agent.labels[GENERATED_LABEL] === launch.key && launch.sessions.get(agent.id) === memberId;
    return !agent.labels[GENERATED_LABEL] || !!promotedSession(source, workspaceId, memberId, agent);
  };
  // A live replacement session with the same member ID does not inherit earlier descendants.
  const matchesParent = (memberId: string, agentId: string) => {
    const sessions = agents.filter(agent => belongs(memberId, agent));
    const live = sessions.filter(agent => !agent.archivedAt);
    if (live.length) return live.some(agent => agent.id === agentId);
    return source.launch.get(memberId)?.sessions.get(agentId) === memberId || sessions.some(agent => agent.id === agentId);
  };
  const remainingGenerated = source.members.filter(member => !selected.has(member.id));
  for (const child of remainingGenerated) {
    if (!agents.some(agent => !agent.archivedAt && belongs(child.id, agent))) continue;
    let parent = source.launch.get(child.id)?.parent;
    const seen = new Set<string>();
    while (parent && !seen.has(parent.memberId)) {
      const { memberId, agentId } = parent;
      seen.add(memberId);
      if (!matchesParent(memberId, agentId)) break;
      const parentLaunch = source.launch.get(memberId);
      if (selected.has(memberId)) {
        preview.conflicts.push(`Move or terminate live descendant ${child.id} before moving ${memberId}.`);
        break;
      }
      parent = parentLaunch?.parent;
    }
  }
  const sourceMembers = own.team.members.filter(member => !selected.has(member.id));
  let sourceLead = own.team.orchestratorMemberId;
  if (selected.has(sourceLead)) {
    if (!sourceMembers.some(member => member.id === input.sourceOrchestratorMemberId)) {
      preview.conflicts.push("Choose a remaining spec member as the source Orchestrator.");
    } else sourceLead = input.sourceOrchestratorMemberId!;
    const dependent = remainingGenerated.filter(member => source.launch.get(member.id)?.orchestratorMemberId === own.team.orchestratorMemberId);
    if (dependent.length) preview.conflicts.push(`Move or terminate generated members approved under the source Orchestrator: ${dependent.map(member => member.id).join(", ")}.`);
  } else if (input.sourceOrchestratorMemberId) {
    throw new Error("The source Orchestrator can change here only when it is being moved.");
  }

  const copiedRoles = new Set(chosen.map(member => member.roleId));
  if (Object.keys(input.roles ?? {}).some(id => !copiedRoles.has(id))) throw new Error("Edit only Roles used by the moved members.");
  const retainedGeneratedRoles = new Set(remainingGenerated.map(member => member.roleId));
  const retainedRoles = new Set([...sourceMembers.map(member => member.roleId), ...retainedGeneratedRoles]);
  const sourceRoles = own.team.roles.filter(role => retainedRoles.has(role.id) || !copiedRoles.has(role.id)).map(role => {
    if (retainedGeneratedRoles.has(role.id) || !role.grants) return role;
    const removed = new Set<string>();
    const grants = role.grants.flatMap(grant => {
      if (grant.capability !== "team.message" || !Array.isArray(grant.scope)) return [grant];
      const scope = grant.scope.filter(id => !selected.has(id));
      grant.scope.filter(id => selected.has(id)).forEach(id => removed.add(id));
      return scope.length ? [{ ...grant, scope }] : [];
    });
    if (removed.size) preview.sourceScopeChanges.push({ roleId: role.id, recipientsRemoved: [...removed] });
    return { ...role, grants };
  });
  preview.sourceMembersRemoved = [...selected.keys()];
  preview.sourceRolesRemoved = own.team.roles.filter(role => !sourceRoles.some(retained => retained.id === role.id)).map(role => role.id);
  preview.archives = [...selected.keys()].flatMap(memberId => agents
    .filter(agent => !agent.archivedAt && belongs(memberId, agent)).map(agent => ({ memberId, agentId: agent.id })).sort((a, b) => a.agentId.localeCompare(b.agentId)));
  const promptCopies: Plan["prompts"] = [];
  const usedTargetRoles = new Set(destination.team.roles.map(role => key(role.id)));
  const targetRecipients = new Set([...selected.values(), ...destination.team.members.map(member => member.id)]);
  const targetDir = swarmPackageDirectory(target.file);
  const sourceDir = swarmPackageDirectory(own.file);

  for (const id of copiedRoles) {
    const original = source.team.roles.find(role => role.id === id)!;
    const edits = input.roles && Object.hasOwn(input.roles, id) ? input.roles[id] : undefined;
    const roleId = edits?.targetRoleId ?? id;
    if (usedTargetRoles.has(key(roleId))) preview.conflicts.push(`Role ID ${roleId} already exists in the target. Choose a different ID.`);
    usedTargetRoles.add(key(roleId));
    const holders = chosen.filter(member => member.roleId === id).map(member => member.id);
    const { grants, allowedRecipients, missingRecipients } = planRoleGrants(original, edits?.messageRecipients, selected, targetRecipients,
      holders.map(memberId => selected.get(memberId)!), holders.every(memberId => memberId === own.team.orchestratorMemberId));
    if (missingRecipients.length && edits?.messageRecipients === undefined) {
      preview.conflicts.push(`Role ${id} has recipients missing from the target: ${missingRecipients.join(", ")}. Narrow or drop its team.message scope.`);
    }
    const promptPaths: string[] = [];
    const promptFiles = [];
    for (const [index, file] of original.promptFiles.entries()) {
      const name = `${roleId}${index ? `.${index + 1}` : ""}.md`;
      const relative = targetDir ? `roles/${name}` : `roles/${target.teamId}/${name}`;
      const to = targetDir ? `${targetDir}/${relative}` : relative;
      const from = sourceDir && !source.roleIds.has(id) ? `${sourceDir}/${file}` : file;
      if (await projectFileInfo(root, to)) preview.conflicts.push(`Target prompt ${to} already exists. Choose a different Role ID.`);
      promptCopies.push({ from, to, hash: migrationHash(await readMigrationPrompt(root, from)) });
      promptPaths.push(to);
      promptFiles.push(relative);
    }
    preview.roles.push({ sourceRoleId: id, role: { ...original, id: roleId, grants, promptFiles }, promptPaths, missingRecipients, allowedRecipients });
  }

  preview.items = chosen.map(member => ({ sourceMemberId: member.id,
    member: { ...member, id: selected.get(member.id)!, roleId: preview.roles.find(role => role.sourceRoleId === member.roleId)!.role.id } }));
  const targetLead = input.target.kind === "new" ? input.target.orchestratorMemberId ?? preview.items[0]!.member.id : targetTeam.orchestratorMemberId;
  preview.preselectedOrchestrator = input.target.kind === "new" && input.target.orchestratorMemberId === undefined;
  preview.orchestratorMemberId = targetLead;
  if (newTarget && !preview.items.some(item => item.member.id === targetLead)) preview.conflicts.push("Choose a moved member as the target Orchestrator.");
  if (preview.conflicts.length) return { preview };

  const nextSource = schemaFor(own.file).parse({ ...own.team, members: sourceMembers, roles: sourceRoles, orchestratorMemberId: sourceLead });
  const nextTarget = schemaFor(target.file).parse({ ...targetTeam, orchestratorMemberId: targetLead,
    roles: [...targetTeam.roles, ...preview.roles.map(item => item.role)], members: [...targetTeam.members, ...preview.items.map(item => item.member)] });
  effectiveGenerated(nextSource, sourceEntries.map(entry => ({
    ...entry, removed: [...entry.removed, ...entry.intent.members.filter(member => selected.has(member.id)).map(member => member.id)],
  })));
  effectiveGenerated(nextTarget, targetEntries);
  const writes = (file: string, team: ResearchTeam, before: string | null) => {
    const text = serializeTeamConfig(file, team, before ?? undefined);
    return { file, before: before === null ? null : migrationHash(before), after: migrationHash(text), text };
  };
  return { preview, plan: { projectId, sourceTeamId: own.team.id, source: writes(own.file, nextSource, sourceBefore),
    target: writes(target.file, nextTarget, targetBefore), prompts: promptCopies,
    generatedExits: [...selected.keys()].flatMap(memberId => {
      const launch = source.launch.get(memberId);
      return launch ? [{ key: launch.key, memberId }] : [];
    }) } };
}
