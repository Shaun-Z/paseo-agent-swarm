import { readFile } from "./guarded-files";
import { join } from "node:path";
import { z } from "zod";
import { existingRuntimeFile } from "./swarm-paths";
import { canonical, LaunchSchema, MemberBackupSchema, type Member, type ResearchTeam } from "../shared/research-team";
import { LiveSettingsSchema } from "../shared/research-rpc";

export const RuntimeSchema = z.object({
  workspaceId: z.string(), bindings: z.record(z.string(), z.string()).default({}),
  members: z.array(RuntimeMemberSchema()).default([]),
  /** The Steward session bound to this swarm, if any. It is never a member. */
  steward: z.object({ agentId: z.string() }).optional(),
});
/**
 * `fingerprint` is the configuration the session is in sync with: its create label, or a later Apply
 * that updated it in place. `appliedPrompt` is re-appended on every interactive open after such an
 * update changed the prompt; `pendingFingerprint` waits for the client to confirm `pendingSettings`
 * (model, mode, thinking), which the panel and dashboard retry until confirmed. `appliedLaunch` is the
 * launch the session was created with or last confirmed to run with; Apply compares against it rather
 * than the definition on disk, which Load, hand edits and Git import may already have changed.
 * A malformed optional value is dropped rather than making the whole runtime unreadable.
 */
function RuntimeMemberSchema() {
  return z.object({ id: z.string(), agentId: z.string(), fingerprint: z.string(),
    appliedPrompt: z.string().optional(), pendingFingerprint: z.string().optional(), reloadPending: z.boolean().optional(),
    appliedLaunch: LaunchSchema.optional().catch(undefined), pendingSettings: LiveSettingsSchema.optional().catch(undefined),
    /** The member works on its backup launch since this time (REQ-1e). Damaged, it makes the runtime unreadable, so the
     * panel shows an error instead of the wrong launch; the next Apply rebuilds the runtime on the saved launch. */
    onBackup: z.object({ since: z.iso.datetime() }).optional(),
    /** The backup with its conditions as the user last applied it. Damaged or absent, no condition acts until the next Apply. */
    appliedBackup: MemberBackupSchema.optional().catch(undefined),
    /** For a member with a backup: the configuration on its primary launch as the user last applied it. Reset, Restore and a spawn also
     * write `pendingFingerprint`, so that one does not prove it. */
    appliedFingerprint: z.string().optional().catch(undefined) });
}
export type RuntimeMember = z.infer<ReturnType<typeof RuntimeMemberSchema>>;
type BackupState = { members: readonly Pick<RuntimeMember, "id" | "onBackup">[] } | null | undefined;
/** Whether the member works on its backup. A backup that was removed from the definition cannot be active. */
export const onBackup = (member: Member, runtime: BackupState) =>
  member.backup && runtime?.members.find(entry => entry.id === member.id)?.onBackup;
/**
 * The launch that the member's session has to run with now: its backup while it works on that, otherwise its saved launch.
 * Everything that compares a launch with a session uses this. Whatever edits or shows the definition uses the saved launch.
 */
export const activeLaunch = (member: Member, runtime: BackupState): Member["launchSnapshot"] =>
  onBackup(member, runtime) ? member.backup!.launch : member.launchSnapshot;
/** The team with every member's active launch. Never write it to the definition. */
export const withActiveLaunches = <T extends { members: Member[] }>(team: T, runtime: BackupState): T =>
  ({ ...team, members: team.members.map(member => ({ ...member, launchSnapshot: activeLaunch(member, runtime) })) });
/**
 * Whether the conditions in the definition are those that the user applied. Load, Git import and a hand edit change the file without
 * asking, and an automatic switch spends quota and shows the conversation to another provider. Everything that shows or uses the
 * conditions asks here.
 */
export const conditionsApplied = (member: Member, runtime: { members: readonly Pick<RuntimeMember, "id" | "appliedBackup">[] } | null | undefined) => {
  const applied = runtime?.members.find(entry => entry.id === member.id)?.appliedBackup;
  return !!member.backup?.when && !!applied && canonical(applied) === canonical(member.backup);
};
/**
 * For Shadow: the kernel knows only the saved launches. So it cannot judge messages to these members, nor the slots of these providers,
 * and a stage that depends on them says `member_on_backup` instead of a match or a difference.
 */
export function backupsInUse({ members }: Pick<ResearchTeam, "members">, runtime: BackupState) {
  const moved = members.filter(member => onBackup(member, runtime));
  return { members: new Set(moved.map(({ id }) => id)),
    providers: new Set(moved.flatMap(({ launchSnapshot, backup }) => [launchSnapshot.provider, backup!.launch.provider])) };
}
export const ON_BACKUP = "member_on_backup";
export async function readResearchRuntime(root: string, teamId: string) {
  const file = await existingRuntimeFile(root, teamId);
  return file ? readResearchRuntimeFile(root, file) : null;
}
export async function readResearchRuntimeFile(root: string, file: string) {
  try { return RuntimeSchema.parse(JSON.parse(await readFile(join(root, file), "utf8"))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
