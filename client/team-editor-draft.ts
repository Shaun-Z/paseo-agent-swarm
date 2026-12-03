import { ProjectPathSchema, ResearchIdSchema, type Member, type ResearchTeam } from "../shared/research-team";
import { rebaseTeamStoragePath, TEAM_STORAGE_ROOT } from "../shared/team-storage";

type Role = ResearchTeam["roles"][number];
type RoleRow = Role & { rowKey: number; promptSources: string[] };
type MemberRow = Member & { rowKey: number; roleRowKey: number | null; profileBinding?: string; saved: boolean };

export type TeamEditorDraft = Omit<ResearchTeam, "roles" | "members"> & {
  roles: RoleRow[];
  members: MemberRow[];
  nextRowKey: number;
  orchestratorRowKey: number | null;
  storageOriginId: string;
  hasSavedDefinition: boolean;
  teamIdEditable: boolean;
  commonPromptSources: string[];
  recordSources?: string[];
};

export function createTeamEditorDraft(team: ResearchTeam, bindings: Record<string, string> = {}, saved = true, teamIdEditable = !saved): TeamEditorDraft {
  let nextRowKey = 0;
  const roles = team.roles.map(role => ({ ...role, rowKey: nextRowKey++, promptSources: role.promptFiles }));
  const members = team.members.map(member => ({
    ...member,
    rowKey: nextRowKey++,
    roleRowKey: roles.find(role => role.id === member.roleId)?.rowKey ?? null,
    profileBinding: Object.prototype.hasOwnProperty.call(bindings, member.id) ? bindings[member.id] : undefined,
    saved,
  }));
  const orchestratorRowKey = members.find(member => member.id === team.orchestratorMemberId)?.rowKey ?? null;
  return { ...team, roles, members, nextRowKey, orchestratorRowKey, storageOriginId: team.id, hasSavedDefinition: saved, teamIdEditable, commonPromptSources: team.commonPromptFiles, recordSources: team.recordFiles };
}

export function serializeTeamEditorDraft(draft: TeamEditorDraft): { team: ResearchTeam; bindings: Record<string, string> } {
  const { nextRowKey: _nextRowKey, orchestratorRowKey: _orchestratorRowKey, storageOriginId: _origin, hasSavedDefinition: _saved, teamIdEditable: _editable, commonPromptSources: _commonSources, recordSources: _recordSources, roles, members, ...team } = draft;
  return {
    team: {
      ...team,
      roles: roles.map(({ rowKey: _rowKey, promptSources: _promptSources, ...role }) => role),
      members: members.map(({ rowKey: _rowKey, roleRowKey: _roleRowKey, profileBinding: _binding, saved: _saved, ...member }) => member),
    },
    bindings: Object.fromEntries(members.flatMap(member => member.profileBinding !== undefined
      ? [[member.id.trim(), member.profileBinding]]
      : [])),
  };
}

function projectPaths(paths: string[], originId: string, id: string): string[] {
  if (id === originId) return paths;
  return paths.map(path => {
    const normalized = ProjectPathSchema.safeParse(path);
    if (!normalized.success) return path;
    const rebased = rebaseTeamStoragePath(normalized.data, originId, id, TEAM_STORAGE_ROOT);
    return rebased === normalized.data ? path : rebased;
  });
}

export function renameEditorTeam(draft: TeamEditorDraft, id: string, inPackage = false): TeamEditorDraft {
  if (!draft.teamIdEditable || id === draft.id) return draft;
  if (inPackage) return { ...draft, id, storageOriginId: id };
  const destination = ResearchIdSchema.safeParse(id);
  if (!destination.success) return { ...draft, id };
  const rewrite = (paths: string[]) => projectPaths(paths, draft.storageOriginId, destination.data);
  return {
    ...draft,
    id,
    commonPromptFiles: rewrite(draft.commonPromptSources),
    roles: draft.roles.map(role => ({ ...role, promptFiles: rewrite(role.promptSources) })),
    ...(draft.recordSources !== undefined ? { recordFiles: rewrite(draft.recordSources) } : {}),
  };
}

function updatedPromptPaths(draft: TeamEditorDraft, files: string[], sources: string[], next: string[]) {
  if (draft.id === draft.storageOriginId) return { files: next, sources: next };
  // Preserve each unchanged path's original namespace, even when an edited Team ID
  // temporarily matches a namespace used by a different path in the same list.
  const used = new Set<number>();
  const originals = next.map(path => {
    const index = files.findIndex((file, index) => file === path && !used.has(index));
    if (index < 0) return path;
    used.add(index);
    return sources[index]!;
  });
  const destination = ResearchIdSchema.safeParse(draft.id);
  const shown = destination.success ? projectPaths(originals, draft.storageOriginId, destination.data) : next;
  return { files: shown, sources: originals };
}

export function updateEditorCommonPrompts(draft: TeamEditorDraft, next: string[]): TeamEditorDraft {
  const { files, sources } = updatedPromptPaths(draft, draft.commonPromptFiles, draft.commonPromptSources, next);
  return { ...draft, commonPromptFiles: files, commonPromptSources: sources };
}

function nextId(prefix: string, rows: readonly { id: string }[]) {
  const used = new Set(rows.map(row => row.id.trim().toLowerCase()));
  let n = 1;
  while (used.has(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

export function addEditorRole(draft: TeamEditorDraft): TeamEditorDraft {
  const rowKey = draft.nextRowKey;
  return { ...draft, nextRowKey: rowKey + 1, roles: [...draft.roles, { rowKey, id: nextId("role", draft.roles), name: "", promptFiles: [], promptSources: [] }] };
}

export function updateEditorRole(draft: TeamEditorDraft, rowKey: number, updates: Partial<Role>): TeamEditorDraft {
  const { id } = updates;
  return {
    ...draft,
    roles: draft.roles.map(role => {
      if (role.rowKey !== rowKey) return role;
      if (!updates.promptFiles) return { ...role, ...updates };
      const { files, sources } = updatedPromptPaths(draft, role.promptFiles, role.promptSources, updates.promptFiles);
      return { ...role, ...updates, promptFiles: files, promptSources: sources };
    }),
    members: id === undefined ? draft.members : draft.members.map(member => member.roleRowKey === rowKey ? { ...member, roleId: id } : member),
  };
}

export function removeEditorRole(draft: TeamEditorDraft, rowKey: number): TeamEditorDraft {
  return {
    ...draft,
    roles: draft.roles.filter(role => role.rowKey !== rowKey),
    members: draft.members.map(member => member.roleRowKey === rowKey ? { ...member, roleId: "", roleRowKey: null } : member),
  };
}

export function addEditorMember(draft: TeamEditorDraft): TeamEditorDraft {
  const rowKey = draft.nextRowKey;
  const role = draft.roles[0];
  // The new row may reuse a deleted ID. An explicit empty binding prevents Apply
  // from inheriting that ID's previous runtime binding.
  const member: MemberRow = { rowKey, id: nextId("member", draft.members), roleId: role?.id ?? "", roleRowKey: role?.rowKey ?? null, launchSnapshot: { provider: "", model: "" }, profileBinding: "", saved: false };
  return { ...draft, nextRowKey: rowKey + 1, members: [...draft.members, member] };
}

export function updateEditorMember(draft: TeamEditorDraft, rowKey: number, updates: Partial<Omit<MemberRow, "rowKey" | "saved">>): TeamEditorDraft {
  return {
    ...draft,
    orchestratorMemberId: rowKey === draft.orchestratorRowKey && updates.id !== undefined ? updates.id : draft.orchestratorMemberId,
    members: draft.members.map(member => member.rowKey === rowKey ? { ...member, ...updates } : member),
  };
}

export function removeEditorMember(draft: TeamEditorDraft, rowKey: number): TeamEditorDraft {
  const removedOrchestrator = draft.orchestratorRowKey === rowKey;
  return {
    ...draft,
    orchestratorRowKey: removedOrchestrator ? null : draft.orchestratorRowKey,
    orchestratorMemberId: removedOrchestrator ? "" : draft.orchestratorMemberId,
    members: draft.members.filter(member => member.rowKey !== rowKey),
  };
}
