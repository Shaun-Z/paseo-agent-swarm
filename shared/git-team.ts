import { z } from "zod";
import { canonical, ResearchTeamSchema, type ResearchTeam } from "./research-team";

export const GitChangeSchema = z.object({
  id: z.string(), kind: z.enum(["team", "role", "member", "prompt", "record"]), key: z.string(), field: z.array(z.string()),
  status: z.enum(["added", "changed", "removed"]), before: z.string().nullable(), after: z.string().nullable(),
  /** With this change the mode of the member's backup can allow more than its primary mode. */
  allowsMore: z.boolean().optional(),
});
export type GitChange = z.infer<typeof GitChangeSchema>;
const json = (value: unknown) => value === undefined ? null : JSON.stringify(value, null, 2);
export function gitChange(kind: GitChange["kind"], key: string, before: unknown, after: unknown, field: string[] = []): GitChange | null {
  if (canonical(before) === canonical(after)) return null;
  return { id: JSON.stringify([kind, key, ...field]), kind, key, field,
    status: before === undefined ? "added" : after === undefined ? "removed" : "changed", before: json(before), after: json(after) };
}

/** Config identities are stable; updates expose individual launch fields so local model choices can be retained. */
export function gitTeamChanges(before: ResearchTeam | null, incoming: ResearchTeam): GitChange[] {
  const changes: (GitChange | null)[] = [];
  for (const key of ["goal", "commonPromptFiles", "orchestratorMemberId"] as const) changes.push(gitChange("team", key, before?.[key], incoming[key]));
  for (const [kind, key] of [["role", "roles"], ["member", "members"]] as const) {
    for (const entry of incoming[key]) {
      const old = before?.[key].find(item => item.id === entry.id);
      if (!old) {
        // A new member's backup launch is a choice of its own (REQ-1e).
        const { backup, ...member } = entry as ResearchTeam["members"][number];
        changes.push(gitChange(kind, entry.id, undefined, kind === "member" ? member : entry));
        if (kind === "member" && backup) changes.push(gitChange(kind, entry.id, undefined, backup, ["backup"]));
        continue;
      }
      if (kind === "role") {
        const a = old as ResearchTeam["roles"][number], b = entry as typeof a;
        for (const field of ["name", "promptFiles"] as const) changes.push(gitChange(kind, entry.id, a[field], b[field], [field]));
      } else {
        const a = old as ResearchTeam["members"][number], b = entry as typeof a;
        for (const field of ["name", "roleId", "color"] as const) changes.push(gitChange(kind, entry.id, a[field], b[field], [field]));
        for (const field of ["provider", "model", "modeId", "thinkingOptionId", "featureValues"] as const) changes.push(gitChange(kind, entry.id, a.launchSnapshot[field], b.launchSnapshot[field], ["launchSnapshot", field]));
        changes.push(gitChange(kind, entry.id, a.backup, b.backup, ["backup"]));
      }
    }
    for (const entry of before?.[key] ?? []) if (!incoming[key].some(item => item.id === entry.id)) changes.push(gitChange(kind, entry.id, entry, undefined));
  }
  return changes.filter((change): change is GitChange => change !== null);
}

/** Select or clear one change. The backup of a new member cannot come without the member, so both follow each other. */
export function toggleGitChange(changes: readonly GitChange[], selected: readonly string[], id: string): string[] {
  const change = changes.find(entry => entry.id === id);
  if (!change) return [...selected];
  const ofMember = changes.filter(entry => entry.kind === "member" && change.kind === "member" && entry.key === change.key);
  const added = ofMember.find(entry => !entry.field.length && entry.status === "added");
  if (!selected.includes(id)) return [...new Set([...selected, ...added ? [added.id] : [], id])];
  const cleared = new Set(added?.id === id ? ofMember.map(entry => entry.id) : [id]);
  return selected.filter(entry => !cleared.has(entry));
}

/** Pure preview of the exact selection. Structural validation is shared with the import writer. */
export function mergeGitTeam(before: ResearchTeam | null, incoming: ResearchTeam, changes: readonly GitChange[], selected: readonly string[]): ResearchTeam {
  const result: ResearchTeam = JSON.parse(JSON.stringify(before ?? { ...incoming, goal: "", commonPromptFiles: [], recordFiles: undefined, orchestratorMemberId: "", roles: [], members: [] }));
  const ids = new Set(selected);
  for (const change of changes) {
    if (!ids.has(change.id) || change.kind === "prompt") continue;
    if (change.kind === "record") {
      // The local record inventory follows selected files, never the template's complete inventory.
      if (change.after !== null) result.recordFiles = [...new Set([...(result.recordFiles ?? []), change.key])];
      continue;
    }
    const value: unknown = change.after === null ? undefined : JSON.parse(change.after);
    if (change.kind === "team") {
      if (!["goal", "commonPromptFiles", "recordFiles", "orchestratorMemberId"].includes(change.key)) throw new Error("Unknown swarm field");
      Object.assign(result, { [change.key]: value });
      continue;
    }
    const entries = result[change.kind === "role" ? "roles" : "members"];
    const index = entries.findIndex(entry => entry.id === change.key);
    if (!change.field.length) {
      if (index >= 0) entries.splice(index, 1);
      if (value !== undefined) entries.splice(index >= 0 ? index : entries.length, 0, value as never);
    } else {
      if (index < 0) throw new Error(`Missing ${change.kind}: ${change.key}`);
      let owner = entries[index] as unknown as Record<string, unknown>;
      for (const field of change.field.slice(0, -1)) owner = owner[field] as Record<string, unknown>;
      const field = change.field.at(-1)!;
      if (value === undefined) delete owner[field]; else owner[field] = value;
    }
  }
  return ResearchTeamSchema.parse(result);
}
