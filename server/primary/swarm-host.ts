import { realpath } from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { activeGenerated, effectiveGenerated } from "../generated-layer";
import { readResearchRuntime, researchContext } from "../research-team";
import type { Enrolment } from "../shadow/control-store";
import { projectOf } from "../team-directory";
import { generatedSessions } from "./generated-sessions";
import type { FenceStore } from "./fence-store";
import type { NativeBinding, SwarmView } from "./paseo-adapter";

export type BoundMember = Pick<SwarmView["members"][number], "memberId" | "generation">;
export type SwarmBindings = (fence: FenceStore, row: Enrolment, members: readonly BoundMember[]) => Promise<ReadonlyMap<string, NativeBinding>>;

/**
 * The Paseo session behind each member that the kernel calls bound, from the host's own files. A member without a certain
 * record is left out, and the adapter then refuses to use its session. Nothing constructs this in production before activation.
 */
export function swarmBindings(paseo: PluginHandlerContext["paseo"]): SwarmBindings {
  return async (fence, { projectId, workspaceId, teamId, definition }, members) => {
    const project = await projectOf(paseo, { projectId });
    const root = await realpath(project.root);
    const { own } = await researchContext({ workspaceId }, paseo, { ...project, root });
    if (!own || own.file !== definition || own.team.id !== teamId) throw new Error("The saved Swarm does not match its enrolment.");
    const runtime = await readResearchRuntime(root, teamId);
    if (runtime?.workspaceId !== workspaceId) throw new Error("The Swarm has no runtime binding for this Workspace.");
    const { team } = effectiveGenerated(own.team, await activeGenerated(root, projectId, own.team, workspaceId));
    const generated = await generatedSessions(fence) ?? [];
    const found = new Map<string, NativeBinding>();
    for (const { memberId, generation } of members) {
      const saved = runtime.members.find(member => member.id === memberId);
      const provider = saved?.appliedLaunch?.provider ?? team.members.find(member => member.id === memberId)?.launchSnapshot.provider;
      if (!saved || !provider) continue;
      // A member ID can be used again after a termination, so the list must name this exact generation.
      if (generation !== undefined && !generated.some(item => item.memberId === memberId && item.generation === generation &&
        item.agentId === saved.agentId)) continue;
      found.set(memberId, { agentId: saved.agentId, provider });
    }
    return found;
  };
}
