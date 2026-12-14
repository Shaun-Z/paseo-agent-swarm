import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { continueDue, continueNext } from "../member-continue";
import type { QueueScope } from "../provider-queue";
import type { DriverAttachment } from "./attachment";
import type { EffectGate } from "./effect-gate";
import type { FenceStore } from "./fence-store";
import { readSwarmView } from "./paseo-adapter";

export type ContinuePorts = {
  fence: FenceStore; gate: EffectGate; paseo: PluginHandlerContext["paseo"];
  scope(): Promise<QueueScope>;
  bindings: Parameters<typeof readSwarmView>[2];
  orchestrator(): Promise<string | undefined>;
  /** Agent IDs with a reload that has not ended. */
  reloading: ReadonlySet<string>;
};

/**
 * Send "continue" to one member that may have it now. The Driver loop calls this between two effects, so this worker delivers
 * nothing meanwhile, and its next pass reports the session as busy before it asks for a message. The gate is held until Paseo has
 * answered, so no switch, no hand-back and no Stop All of this worker goes on beside the call. See `continueNext` for what stays open.
 */
export async function continueNextSession({ fence, gate, paseo, scope, bindings, orchestrator, reloading }: ContinuePorts, attachment: DriverAttachment) {
  // A kernel that does not know about outages delivers as before, so the next message goes to the member anyway.
  if (!attachment.availability) return false;
  const place = await scope();
  if (!await continueDue(place)) return false;
  const { swarmId } = attachment;
  return gate.withSwarms([swarmId], async () => {
    if (await gate.pending(fence)) return false;
    const record = await fence.read();
    if (record.phase !== "stable" || record.mode !== "kernel_primary" || record.release) return false;
    return continueNext(place, paseo, async () => {
      const { providers } = await attachment.request("swarm.status", { swarm_id: swarmId });
      const view = await readSwarmView(swarmId, params => attachment.request("swarm.status", params), bindings);
      const orchestratorMemberId = await orchestrator();
      return {
        ...(orchestratorMemberId && { orchestratorMemberId }),
        session(memberId) {
          const member = view.members.find(item => item.memberId === memberId);
          return member?.session ? member.binding?.agentId ?? null : undefined;
        },
        mayStart(provider, agentId) {
          const row = providers.find(item => item.provider === provider);
          return !reloading.has(agentId) && (row?.cap === undefined || row.occupied + row.dispatching < row.cap);
        },
        own: () => attachment.checkAuthority(view.placementRevision),
      };
    });
  });
}
