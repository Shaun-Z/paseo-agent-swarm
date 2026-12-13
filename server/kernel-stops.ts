import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { MEMBER_LABEL, ResearchIdSchema, TEAM_LABEL } from "../shared/research-team";
import type { KernelStop } from "../shared/research-rpc";
import { GENERATED_LABEL } from "./generated-layer";
import { currentAgents } from "./generated-members";
import { KernelClientError } from "./kernel-client";
import { kernelSide } from "./kernel-messages";
import { EffectsBlocked } from "./primary/attachment";
import type { RunningSession, StopRequest } from "./primary/stop";
import type { SwitchedSwarm, SwitchedSwarms } from "./primary/switched";
import { researchContext } from "./research-team";
import { HAND_BACK_FIRST, nativeFence, type NativeTarget } from "./shadow/native-guard";
import { projectOf } from "./team-directory";

type Api = PluginHandlerContext["paseo"];
type Sessions = KernelStop["sessions"];

const nothingEnded = "Nothing was ended.";
const noArchive = "Do not archive the session yourself.";
const callerUnknown = `The kernel does not know this session as the current session of its member. ${nothingEnded} Tell the user.`;
const tryLater = `switch_in_progress: Try again later with swarm_terminate_member, or tell the user. ${noArchive}`;
const switching = `This swarm is switching between the kernel and Paseo. ${nothingEnded} ${tryLater}`;
/** What to tell the calling agent, by the reason of the refusal and then by its code. */
const notConfirmed = `The kernel did not confirm this, so the member may have ended or not. Call swarm_terminate_member again with the same member to check. ${noArchive}`;
const unsaved = `The plugin cannot save this request, so it was not sent. Tell the user. ${noArchive}`;
const refusals: Record<string, string> = {
  sender_changed: callerUnknown,
  not_live: callerUnknown,
  not_granted: "Only the Orchestrator or an ancestor with swarm.spawn can terminate this member.",
  not_ancestor: "Only the Orchestrator or an ancestor with swarm.spawn can terminate this member.",
  configured_target: "Spec members cannot be terminated.",
  authority_changed: switching,
  not_kernel_primary: switching,
  transition_in_progress: switching,
  stop_request_damaged: unsaved,
  stop_request_unsaved: unsaved,
  kernel_unavailable: `The swarm kernel cannot be reached. ${nothingEnded} Try again later, and tell the user if this continues. ${noArchive}`,
};

/** The kernel's side for an agent's terminate call, or undefined while Paseo serves the Swarm. An open switch refuses. */
export async function agentKernelSide(kernel: SwitchedSwarms | undefined, paseo: Api, target: NativeTarget) {
  const fenced = await nativeFence(paseo, target);
  if (!fenced) return;
  const { swarm, unavailable } = await kernelSide(kernel, paseo, target);
  if (swarm) return swarm;
  // Without a kernel side the refusal is the one of every other native writer.
  if (!kernel || unavailable || fenced.reason === "control_unavailable") {
    if (fenced.reason === "primary_fence") fenced.message += ` ${HAND_BACK_FIRST}`;
    throw fenced;
  }
  throw new Error(`${fenced.message} ${tryLater}`);
}

export async function terminateThroughKernel(swarm: SwitchedSwarm, actorMemberId: string, actorAgentId: string, memberId: string) {
  try {
    const terminated = await swarm.terminate(actorMemberId, actorAgentId, memberId);
    return terminated.length ? "terminated" : "already terminated";
  } catch (error) {
    if (error instanceof KernelClientError && error.code === "not_found") return "already terminated";
    const codes = error instanceof EffectsBlocked ? [error.reason] : error instanceof KernelClientError ? [error.reason ?? "", error.code] : [];
    const known = codes.find(code => Object.hasOwn(refusals, code));
    throw new Error(known ? refusals[known] : notConfirmed);
  }
}

/** Generated sessions that Paseo still lists as running. This needs no answer from the kernel. */
async function listedSessions(paseo: Api, workspaceId: string, request: StopRequest): Promise<Pick<KernelStop, "sessions" | "unlisted">> {
  const agents = await currentAgents(paseo).catch(() => undefined);
  if (!agents) return { sessions: [], unlisted: true };
  // A promoted session keeps its approval label, but its member is configured now.
  const configured = await researchContext({ workspaceId }, paseo).then(({ own }) => own?.team.members.map(({ id }) => id), () => undefined);
  return { sessions: agents.flatMap(({ agent }) => {
    const memberId = ResearchIdSchema.safeParse(agent.labels[MEMBER_LABEL]).data;
    if (agent.archivedAt || agent.workspaceId !== workspaceId || !agent.labels[TEAM_LABEL] || !agent.labels[GENERATED_LABEL] ||
        (memberId && configured?.includes(memberId)) || (request.scope === "remove" && memberId !== request.memberId)) return [];
    return [{ agentId: agent.id, ...(memberId && { memberId }) }];
  }) };
}

/** A session that the user archived by hand, or that Paseo no longer knows, has ended. */
async function stillRunning(paseo: Api, running: readonly RunningSession[]): Promise<Sessions> {
  const agents = await currentAgents(paseo).catch(() => undefined);
  const live = agents && new Set(agents.flatMap(({ agent }) => agent.archivedAt ? [] : [agent.id]));
  return running.filter(({ agentId }) => !agentId || !live || live.has(agentId)).map(({ memberId, agentId }) =>
    ({ ...(memberId && { memberId }), ...(agentId && { agentId }) }));
}

/**
 * Remove or Stop All for a Swarm that the kernel is in charge of, or undefined if it is not. This waits for no Project lock and
 * reads no definition, because a stop must also work when those are the problem. Nothing is archived here.
 */
export async function stopThroughKernel(kernel: SwitchedSwarms | undefined, paseo: Api, workspaceId: string, request: StopRequest):
  Promise<{ terminated: string[]; kernel: KernelStop } | undefined> {
  if (!kernel) return;
  const target = { projectId: (await projectOf(paseo, { workspaceId })).id, workspaceId };
  if (!await nativeFence(paseo, target)) return;
  const { swarm, unavailable } = await kernelSide(kernel, paseo, target);
  const unanswered = async (state: "unknown" | "unavailable") =>
    ({ terminated: [], kernel: { state, ...await listedSessions(paseo, workspaceId, request) } });
  if (unavailable) return unanswered("unavailable");
  // An open switch: the native path refuses.
  if (!swarm) return;
  try {
    const { terminated, running } = await swarm.stop(request);
    return { terminated: terminated.map(({ member_id }) => member_id), kernel: { state: "stopped",
      ...running ? { sessions: await stillRunning(paseo, running) } : await listedSessions(paseo, workspaceId, request) } };
  } catch (error) {
    if (!(error instanceof EffectsBlocked)) throw error;
    if (error.reason === "outcome_unknown") return unanswered("unknown");
    if (error.reason === "kernel_unavailable") return unanswered("unavailable");
    throw error;
  }
}
