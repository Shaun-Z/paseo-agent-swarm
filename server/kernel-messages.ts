import { randomUUID } from "node:crypto";
import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ConcurrencyStatusSchema } from "../shared/concurrency-policy";
import type { researchReadRpc } from "../shared/research-rpc";
import { KernelClientError } from "./kernel-client";
import { waitingText } from "./member-outage";
import { EffectsBlocked } from "./primary/attachment";
import type { OutgoingMessage, SwitchedSwarm, SwitchedSwarms } from "./primary/switched";
import type { NativeTarget } from "./shadow/native-guard";

const notSent = "This message was not sent.";
const noFallback = "Do not use send_agent_prompt instead.";

/** Added last to the prompt of every session that opens while the kernel is in charge. */
export const KERNEL_MESSAGING_PROMPT = [
  "## Swarm kernel",
  "The swarm kernel is in charge of this swarm. This replaces every earlier instruction to use send_agent_prompt, including the one in your member prompt.",
  "Use only team_send_message to contact members. If it refuses or is unavailable, tell the user. Do not use send_agent_prompt instead.",
].join("\n");

const switching = `This swarm is switching between the kernel and Paseo. ${notSent} Send it again later with team_send_message. ${noFallback}`;
const senderUnknown = `The kernel does not know this session as the current session of its member. ${notSent} Tell the user. ${noFallback}`;
const tooMany = `Too many messages of this sender or for this recipient are waiting in the kernel. ${notSent} Send it again later with team_send_message. ${noFallback}`;
const unknown = `The kernel did not confirm this message, so it may have it or not. Do not send it again. Tell the user to look for it in the Swarm feed. ${noFallback}`;
/** What to tell the sender, by the reason of the refusal and then by its code. Only `outcome_unknown` can mean that the kernel has the message. */
const refusals: Record<string, string> = {
  sender_changed: senderUnknown,
  not_live: senderUnknown,
  recipient_inactive: `The kernel has no active session for this recipient. ${notSent} Tell the user. ${noFallback}`,
  not_kernel_primary: switching,
  transition_in_progress: switching,
  authority_changed: switching,
  outcome_unknown: unknown,
  forbidden: `The kernel refused this recipient: the current Role requires a team.message grant. ${notSent} ${noFallback}`,
  not_found: `The kernel does not know the recipient or the cited message. ${notSent} Cite only a message you sent or received since the kernel took over, or leave replyTo out.`,
  invalid_params: `The kernel does not accept the content of this message. ${notSent} Remove control characters or shorten it.`,
  busy: tooMany,
  client_busy: tooMany,
};

function refusal(error: unknown) {
  const codes = error instanceof EffectsBlocked ? [error.reason] : error instanceof KernelClientError ? [error.reason ?? "", error.code] : [];
  const known = codes.find(code => Object.hasOwn(refusals, code));
  return known ? refusals[known]!
    : `The swarm kernel cannot be reached. ${notSent} Send it again later with team_send_message, and tell the user if this continues. ${noFallback}`;
}

const singleLine = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();

/** Send for a member whose identity and grants the caller has checked. The kernel checks them again by its own records. */
export async function sendThroughKernel(swarm: SwitchedSwarm, message: Omit<OutgoingMessage, "key">) {
  const { toMemberId, thread_id: threadId, replyToSeq } = message;
  try {
    const { seq, toAgentId, availability } = await swarm.send({ ...message, summary: singleLine(message.summary),
      ...(message.thread_title && { thread_title: singleLine(message.thread_title) }), key: randomUUID() });
    const outage = availability && { state: availability.state, ...("retry_after_ms" in availability && availability.retry_after_ms !== undefined && { retryAfterMs: availability.retry_after_ms }) };
    return {
      text: outage ? `The kernel took #${seq} for ${toMemberId} in thread "${threadId}". ${waitingText(seq, toMemberId, outage)}`
        : `The kernel took #${seq} for ${toMemberId} in thread "${threadId}" and delivers it when the recipient can take it.`,
      structuredContent: { seq, messageId: `#${seq}`, threadId, toMemberId, toAgentId,
        ...(replyToSeq !== undefined && { replyTo: `#${replyToSeq}` }), deliveryStatus: "queued",
        ...(outage && { recipientAvailability: outage }) },
    };
  } catch (error) { return { isError: true, text: refusal(error) }; }
}

type KernelState = NonNullable<RpcOutput<typeof researchReadRpc>["kernel"]>;

/** The kernel's side for the app, or undefined while Paseo serves the Swarm. An unreadable host record counts as unavailable. */
export async function kernelSide(kernel: SwitchedSwarms | undefined, paseo: PluginHandlerContext["paseo"], target: NativeTarget) {
  try { return { swarm: await kernel?.switched(paseo, target) }; }
  catch { return { swarm: undefined, unavailable: true as const }; }
}

export async function kernelConcurrency(swarm: SwitchedSwarm | undefined):
  Promise<{ status: ReturnType<typeof ConcurrencyStatusSchema.parse>; kernel: KernelState }> {
  try {
    const { providers, as_of } = await swarm!.status();
    return { kernel: { state: "connected", confirmedAt: as_of.read_at_ms }, status: { available: true, providers: providers.map(row => ({
      provider: row.provider, running: row.occupied, queued: row.queued })) } };
  } catch { return { kernel: { state: "unavailable" }, status: { available: false, providers: [] } }; }
}
