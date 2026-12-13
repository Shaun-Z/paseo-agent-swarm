import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { KernelClientError, type KernelV03Connection, type KernelV03Params, type KernelV03Result } from "../kernel-client";
import { FRAME_MAX, serializeObject } from "../kernel-client/framing";
import { wireV03 } from "../kernel-client/wire-v03";
import { missing } from "../shadow/private-files";
import { EffectsBlocked, sessionBindingKey } from "./attachment";
import { contentDigest } from "./content-bundles";
import type { FenceStore } from "./fence-store";
import { intentPages, isCompletionReceipt, readCompletionReceipt, type Intent } from "./intent-executor";

export type StopRequest = { scope: "remove"; memberId: string } | { scope: "stop_all" };
/** The member is revoked, but this Paseo session may still be running. Without an agent ID, only its replay key is known. */
export type RunningSession = { memberId?: string; generation?: number; agentId?: string; replayKey: string; intentId: string;
  state: "pending" | "dispatching" | "uncertain" | "failed" };
type Terminated = KernelV03Result<"member.terminate">["terminated"];
/** `running` is absent if the stop took effect but the list could not be read. Read it again with `runningSessions`. */
export type StopResult = { terminated: Terminated; running?: RunningSession[] };

/** The kernel may have done what was asked, but its answer did not arrive. */
export const unanswered: ReadonlySet<string> = new Set(["kernel_unavailable", "request_timeout", "protocol_error", "client_closed", "internal"]);

/** Read by state, because a busy Swarm has more finished intents than one full listing covers. `pending` comes twice: a lease can be given back meanwhile. */
const unconfirmed = ["pending", "dispatching", "uncertain", "failed", "pending"] as const;
const archives = (intent: Intent) => intent.kind === "archive" || intent.kind === "cleanup";
const identities = (intent: Intent) => [`key:${intent.replay_key}`,
  ...(intent.expected_session ? [`session:${sessionBindingKey(intent.expected_session)}`] : [])];

/**
 * End members in the kernel. This takes no Swarm gate and ignores a pending effect, because a stuck send is when a user needs it.
 * The kernel serializes the change with every lease and report. Repeat a lost reply with the same operation ID.
 */
export async function stopMembers(fence: FenceStore, operator: KernelV03Connection, request: StopRequest, operationId: string): Promise<StopResult> {
  assertOperator(fence, operator);
  const params: KernelV03Params<"member.terminate"> = { swarm_id: fence.scope.swarmId, scope: request.scope, operation_id: operationId,
    ...(request.scope === "remove" && { target_member_id: request.memberId }) };
  const { terminated } = await terminate(fence, operator, params);
  return { terminated, running: await runningSessions(fence, operator).catch(() => undefined) };
}

async function terminate(fence: FenceStore, operator: KernelV03Connection, params: KernelV03Params<"member.terminate">) {
  try { return await operator.request("member.terminate", params); }
  catch (error) {
    if (!(error instanceof KernelClientError) || error.reason !== "not_kernel_primary") throw error;
  }
  // The stop may have committed before a hand-back did. The kernel then refuses the repeat, but keeps the result.
  const found = await operator.request("operation.lookup", { method: "member.terminate", operation_id: params.operation_id });
  const committed = committedStop(found, params);
  if (committed) return committed;
  const { record } = await operator.request("swarm.mode.get", { swarm_id: params.swarm_id });
  if (record.transition) throw new EffectsBlocked("switch_in_progress");
  throw new EffectsBlocked((await fence.inspect()).phase === "stable" ? "not_kernel_primary" : "handback_unfinished");
}

/** The saved result of this exact request, or undefined if it never committed. */
export function committedStop(found: KernelV03Result<"operation.lookup">, params: KernelV03Params<"member.terminate">) {
  if (found.status !== "committed") return;
  if (found.params_digest !== contentDigest(serializeObject({ method: "member.terminate", params }, FRAME_MAX, true))) {
    throw new EffectsBlocked("operation_changed");
  }
  return wireV03["member.terminate"].result.parse(found.result);
}

/**
 * Sessions of ended members that nothing has confirmed as archived. The kernel holds the list, so it survives a restart.
 * After a hand-back has committed, the kernel refuses this read and the saved hand-back record names them instead.
 */
export async function runningSessions(fence: FenceStore, operator: KernelV03Connection): Promise<RunningSession[]> {
  assertOperator(fence, operator);
  const found = new Map<string, Intent>();
  const archived = new Set<string>();
  const read = async (filter: Pick<KernelV03Params<"intent.list">, "state" | "member_id">, add: (intent: Intent) => void) => {
    for await (const { intents } of intentPages({ swarm_id: fence.scope.swarmId, ...filter }, params => operator.request("intent.list", params))) {
      intents.filter(archives).forEach(add);
    }
  };
  for (const state of unconfirmed) await read({ state }, intent => found.set(intent.intent_id, intent));
  for (const member_id of new Set([...found.values()].map(intent => intent.member_id))) {
    await read({ state: "done", ...(member_id && { member_id }) }, intent => identities(intent).forEach(key => archived.add(key)));
  }
  // An older attempt on the same session adds nothing.
  const listed = new Set<string>();
  const open = [...found.values()].sort((left, right) => right.issued_at_ms - left.issued_at_ms).filter(intent => {
    const keys = identities(intent);
    if (keys.some(key => archived.has(key) || listed.has(key))) return false;
    for (const key of keys) listed.add(key);
    return true;
  });
  const created = open.some(intent => !intent.binding) ? await unboundSessions(fence) : new Map<string, string>();
  return open.map(intent => {
    const agentId = intent.binding?.agent_id ?? created.get(intent.replay_key);
    return { ...(intent.member_id && { memberId: intent.member_id }), ...(intent.generation && { generation: intent.generation }),
      ...(agentId && { agentId }), replayKey: intent.replay_key, intentId: intent.intent_id, state: intent.state as RunningSession["state"] };
  });
}

/** A cleanup names no session. Only the receipt of the create or reset that started it holds the agent ID. */
export async function unboundSessions(fence: FenceStore) {
  const found = new Map<string, string>();
  const names = await readdir(fence.directory).catch(error => {
    if (missing(error)) return [];
    throw error;
  });
  for (const name of names.filter(isCompletionReceipt)) {
    // An unreadable receipt leaves its session listed without an agent ID.
    const saved = await readCompletionReceipt(join(fence.directory, name)).catch(() => undefined);
    if (saved?.intent.swarm_id === fence.scope.swarmId && saved.completion.method === "session.bind") {
      found.set(saved.intent.replay_key, saved.completion.params.binding.agent_id);
    }
  }
  return found;
}

function assertOperator(fence: FenceStore, operator: KernelV03Connection) {
  if (operator.signal.aborted || operator.session.version !== "0.3" || operator.session.principal.kind !== "operator" ||
      operator.session.nodeId !== fence.scope.nodeId || operator.kernelHome !== fence.scope.kernelHome) {
    throw new EffectsBlocked("invalid_operator_connection");
  }
}
