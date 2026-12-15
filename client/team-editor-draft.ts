import type { SwarmDraft } from "../shared/swarm-draft";
import { ProjectPathSchema, ResearchIdSchema, type Member, type MemberBackup, type ResearchTeam } from "../shared/research-team";
import { rebaseTeamStoragePath, TEAM_STORAGE_ROOT } from "../shared/team-storage";
import { serializeRoleGrants } from "./role-permissions";

import type { DraftMemberBackup, TeamEditorDraft } from "../shared/create-draft";
export type { TeamEditorDraft } from "../shared/create-draft";

type Role = ResearchTeam["roles"][number];
type RoleRow = TeamEditorDraft["roles"][number];
type MemberRow = TeamEditorDraft["members"][number];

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

export function serializeTeamEditorDraft(draft: TeamEditorDraft): { team: ResearchTeam; bindings: Record<string, string>; promptWrites?: { path: string; text: string }[] } {
  const { nextRowKey: _nextRowKey, orchestratorRowKey: _orchestratorRowKey, storageOriginId: _origin, hasSavedDefinition: _saved, teamIdEditable: _editable, commonPromptSources: _commonSources, recordSources: _recordSources, commonPromptText: _commonText, commonPromptPath: _commonPath, commonPromptPathDefault: _commonDefault, draftRationale: _rationale, roles, members, ...team } = draft;
  return {
    team: {
      ...team,
      roles: roles.map(({ rowKey: _rowKey, promptSources: _promptSources, promptText: _text, promptPath: _path, promptPathDefault: _default, grants, ...role }) =>
        grants === undefined ? role : { ...role, grants: serializeRoleGrants(grants) }),
      members: members.map(({ rowKey: _rowKey, roleRowKey: _roleRowKey, profileBinding: _binding, saved: _saved, backup, ...member }) =>
        backup === undefined ? member : { ...member, backup: backupFromDraft(backup) }),
    },
    ...(!draft.hasSavedDefinition && (roles.some(role => role.promptText?.trim()) || draft.commonPromptText?.trim()) ? { promptWrites: [
      ...roles.flatMap(role => role.promptText?.trim() && role.promptPath ? [{ path: role.promptPath, text: role.promptText }] : []),
      ...(draft.commonPromptText?.trim() && draft.commonPromptPath ? [{ path: draft.commonPromptPath, text: draft.commonPromptText }] : []),
    ] } : {}),
    bindings: Object.fromEntries(members.flatMap(member => member.profileBinding !== undefined
      ? [[member.id.trim(), member.profileBinding]]
      : [])),
  };
}

/** Only a whole number becomes a number. Any other text goes on unchanged, so that validation refuses what the user typed. */
function backupFromDraft(backup: DraftMemberBackup): MemberBackup {
  const quota = backup.when?.quota;
  if (typeof quota?.remainingAtMost !== "string") return backup as MemberBackup;
  const text = quota.remainingAtMost.trim();
  return { ...backup, when: { ...backup.when, quota: { ...quota, remainingAtMost: /^[1-9]\d*$/.test(text) ? Number(text) : text } } } as MemberBackup;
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
    commonPromptFiles: draft.commonPromptText !== undefined ? promptTextFiles(draft.commonPromptText,
      draft.commonPromptPathDefault ? draftPromptPath(destination.data) : draft.commonPromptPath ?? "") : rewrite(draft.commonPromptSources),
    ...(draft.commonPromptText !== undefined && draft.commonPromptPathDefault ? { commonPromptPath: draftPromptPath(destination.data) } : {}),
    roles: draft.roles.map(role => role.promptText !== undefined ? { ...role,
      promptPath: role.promptPathDefault ? draftPromptPath(destination.data, role.id) : role.promptPath,
      promptFiles: promptTextFiles(role.promptText, role.promptPathDefault ? draftPromptPath(destination.data, role.id) : role.promptPath ?? ""),
    } : { ...role, promptFiles: rewrite(role.promptSources) }),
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
      if (!updates.promptFiles) {
        const next = { ...role, ...updates };
        if (id !== undefined && role.promptText !== undefined && role.promptPathDefault) {
          next.promptPath = draftPromptPath(draft.id, id);
          next.promptFiles = promptTextFiles(role.promptText, next.promptPath);
        }
        return next;
      }
      const { files, sources } = updatedPromptPaths(draft, role.promptFiles, role.promptSources, updates.promptFiles);
      return { ...role, ...updates, promptFiles: files, promptSources: sources,
        ...(role.promptText !== undefined ? { promptPath: files[0] ?? "", promptPathDefault: false } : {}),
      };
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

export function addEditorMember(draft: TeamEditorDraft, guided = false): TeamEditorDraft {
  const rowKey = draft.nextRowKey;
  const role = !guided || draft.roles.length === 1 ? draft.roles[0] : undefined;
  // The new row may reuse a deleted ID. An explicit empty binding prevents Apply
  // from inheriting that ID's previous runtime binding.
  const member: MemberRow = { rowKey, id: nextId("member", draft.members), roleId: role?.id ?? "", roleRowKey: role?.rowKey ?? null, launchSnapshot: { provider: "", model: "" }, profileBinding: "", saved: false };
  return { ...draft, nextRowKey: rowKey + 1, members: [...draft.members, member],
    ...(guided && !draft.members.length ? { orchestratorRowKey: rowKey, orchestratorMemberId: member.id } : {}),
  };
}

export function updateEditorMember(draft: TeamEditorDraft, rowKey: number, updates: Partial<Omit<MemberRow, "rowKey" | "saved">>): TeamEditorDraft {
  return {
    ...draft,
    orchestratorMemberId: rowKey === draft.orchestratorRowKey && updates.id !== undefined ? updates.id : draft.orchestratorMemberId,
    members: draft.members.map(member => {
      if (member.rowKey !== rowKey) return member;
      const next = { ...member, ...updates };
      // A removed backup leaves no empty key in the definition.
      if ("backup" in updates && updates.backup === undefined) delete next.backup;
      return next;
    }),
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

/** Create a named Role and assign it in the same draft update. */
export function createEditorRoleForMember(draft: TeamEditorDraft, memberRowKey: number, name: string): TeamEditorDraft {
  if (!name.trim() || !draft.members.some(member => member.rowKey === memberRowKey)) return draft;
  const base = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+|[-_]+$/g, "") || "role";
  const used = new Set(draft.roles.map(role => role.id.trim().toLowerCase()));
  let id = base, suffix = 2;
  while (used.has(id)) id = `${base}-${suffix++}`;
  const rowKey = draft.nextRowKey;
  return updateEditorMember({ ...draft, nextRowKey: rowKey + 1,
    roles: [...draft.roles, { id, name: name.trim(), promptFiles: [], promptSources: [], rowKey }],
  }, memberRowKey, { roleId: id, roleRowKey: rowKey });
}

export function draftPromptPath(teamId: string, roleId?: string): string {
  return `${TEAM_STORAGE_ROOT}/${teamId.trim()}/prompts/${roleId === undefined ? "_common" : roleId.trim()}.md`;
}
function promptTextFiles(text: string, path: string): string[] { return text.trim() ? [path] : []; }

export function fillTeamEditorDraft(draft: TeamEditorDraft, proposed: SwarmDraft): TeamEditorDraft {
  const team = serializeTeamEditorDraft(draft).team;
  const next = createTeamEditorDraft({ ...team,
    roles: proposed.roles.map(role => ({ id: role.id, name: role.name, promptFiles: promptTextFiles(role.promptText, draftPromptPath(draft.id, role.id)) })),
    members: proposed.members.map(member => ({ id: member.id, name: member.name, roleId: member.roleId, launchSnapshot: member.launch })),
    orchestratorMemberId: proposed.orchestratorMemberId,
    commonPromptFiles: proposed.commonPromptText !== undefined ? promptTextFiles(proposed.commonPromptText, draftPromptPath(draft.id)) : team.commonPromptFiles,
  }, {}, false, draft.teamIdEditable);
  return { ...next, storageOriginId: draft.storageOriginId, draftRationale: proposed.rationale,
    roles: next.roles.map((role, index) => ({ ...role, promptText: proposed.roles[index]!.promptText, promptPath: draftPromptPath(draft.id, role.id), promptPathDefault: true })),
    ...(proposed.commonPromptText !== undefined ? { commonPromptText: proposed.commonPromptText, commonPromptPath: draftPromptPath(draft.id), commonPromptPathDefault: true } : {}),
  };
}
export function updateEditorRolePrompt(draft: TeamEditorDraft, rowKey: number, updates: { text?: string; path?: string }): TeamEditorDraft {
  return { ...draft, roles: draft.roles.map(role => {
    if (role.rowKey !== rowKey) return role;
    const promptText = updates.text ?? role.promptText ?? "";
    const promptPath = updates.path ?? role.promptPath ?? draftPromptPath(draft.id, role.id);
    const promptFiles = promptTextFiles(promptText, promptPath);
    return { ...role, promptText, promptPath, promptFiles, promptSources: promptFiles,
      promptPathDefault: updates.path !== undefined ? false : role.promptPathDefault ?? true };
  }) };
}
export function updateEditorCommonPrompt(draft: TeamEditorDraft, updates: { text?: string; path?: string }): TeamEditorDraft {
  const commonPromptText = updates.text ?? draft.commonPromptText ?? "";
  const commonPromptPath = updates.path ?? draft.commonPromptPath ?? draftPromptPath(draft.id);
  const commonPromptFiles = promptTextFiles(commonPromptText, commonPromptPath);
  return { ...draft, commonPromptText, commonPromptPath, commonPromptFiles, commonPromptSources: commonPromptFiles,
    commonPromptPathDefault: updates.path !== undefined ? false : draft.commonPromptPathDefault ?? true };
}
