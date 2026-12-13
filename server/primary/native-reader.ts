import { realpath } from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { sessionSettingsDiffer } from "../../shared/member-settings";
import { activeGenerated, effectiveGenerated } from "../generated-layer";
import { assertNoPendingMigration } from "../migration-guard";
import { projectImportText } from "../project-files";
import { readResearchRuntime, researchContext, withProjectWriteLock } from "../research-team";
import { liveSettingsMatch } from "../session-sync";
import { projectOf, teamFileErrors } from "../team-directory";
import { highestNativeSeq, withMessagingStopped } from "../team-messenger";
import type { NativeReader } from "./enrolment";

/** Read the bound Paseo sessions. Before activation, nothing calls it in production. */
export function paseoNativeReader(paseo: PluginHandlerContext["paseo"]): NativeReader {
  return {
    now: () => performance.now(),
    async exclusive({ projectId, workspaceId, teamId }, work) {
      const root = await realpath((await projectOf(paseo, { projectId })).root);
      // Native writers hold the Project lock. Sends and drains hold the outbox and feed locks instead.
      return withProjectWriteLock(root, () => withMessagingStopped({ root, projectId, workspaceId, teamId }, work));
    },
    async read({ projectId, workspaceId, teamId, definition }) {
      const project = await projectOf(paseo, { projectId });
      const root = await realpath(project.root);
      const { own, listing } = await researchContext({ workspaceId }, paseo, { ...project, root });
      if (!own || own.file !== definition || own.team.id !== teamId || teamFileErrors(listing, own.file).length) {
        throw new Error("The saved Swarm does not match its enrolment.");
      }
      await assertNoPendingMigration(root, projectId, teamId);
      const runtime = await readResearchRuntime(root, teamId);
      if (runtime?.workspaceId !== workspaceId) throw new Error("The Swarm has no runtime binding for this Workspace.");
      const { team } = effectiveGenerated(own.team, await activeGenerated(root, projectId, own.team, workspaceId));
      const bound = new Set(runtime.members.map(member => member.id));
      // A member that was saved but never applied has no session yet.
      const missing = team.members.filter(member => !bound.has(member.id)).map(({ id }) => ({ memberId: id, pending: false, matches: false, unbound: true }));
      const sessions = await Promise.all(runtime.members.map(async ({ id, agentId, pendingFingerprint, pendingSettings, reloadPending }) => {
        const launch = team.members.find(member => member.id === id)?.launchSnapshot;
        const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
        return { memberId: id, pending: !!(pendingFingerprint || pendingSettings || reloadPending), unbound: !agent || !!agent.archivedAt,
          matches: !!launch && !!agent && !agent.archivedAt && agent.workspaceId === workspaceId &&
            // The first check needs every saved setting to be reported. The second also finds settings that the launch does not name.
            liveSettingsMatch(launch, agent) && !sessionSettingsDiffer(launch, agent) };
      }));
      return [...sessions, ...missing];
    },
    async definition({ projectId, definition }) {
      const root = await realpath((await projectOf(paseo, { projectId })).root);
      const text = await projectImportText(root, definition);
      if (text === null) throw new Error(`The saved Swarm definition is missing: ${definition}`);
      return text;
    },
    async lastSeq({ projectId, workspaceId, teamId }) {
      const root = await realpath((await projectOf(paseo, { projectId })).root);
      return highestNativeSeq({ root, projectId, workspaceId, teamId });
    },
  };
}
