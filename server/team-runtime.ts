import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { existingRuntimeFile } from "./swarm-paths";
import { LaunchSchema } from "../shared/research-team";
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
    appliedLaunch: LaunchSchema.optional().catch(undefined), pendingSettings: LiveSettingsSchema.optional().catch(undefined) });
}
export type RuntimeMember = z.infer<ReturnType<typeof RuntimeMemberSchema>>;
export async function readResearchRuntime(root: string, teamId: string) {
  const file = await existingRuntimeFile(root, teamId);
  return file ? readResearchRuntimeFile(root, file) : null;
}
export async function readResearchRuntimeFile(root: string, file: string) {
  try { return RuntimeSchema.parse(JSON.parse(await readFile(join(root, file), "utf8"))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
