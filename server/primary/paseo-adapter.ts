import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { MEMBER_LABEL, TEAM_LABEL } from "../../shared/research-team";
import type { KernelV03Params, KernelV03Result } from "../kernel-client";
import { formatDeliveredEnvelope, occupancyState } from "../team-messenger";
import { EffectsBlocked, sessionBindingKey } from "./attachment";
import { AvailabilityReports, type MemberTurns } from "./availability-reports";
import type { DrainHost } from "./drain";
import type { Intent, IntentTarget, NativeIntentAdapter, NativeIntentCommand, NativeIntentOutcome } from "./intent-executor";
import type { NativeMessageAdapter, NativeMessageCommand } from "./message-executor";

type Status = KernelV03Result<"swarm.status">;
type Session = NonNullable<Status["members"][number]["session"]>;
type KernelMember = { memberId: string; generation?: number; session?: Session };
/** The host's own record of the Paseo session that the kernel bound for a member. */
export type NativeBinding = { agentId: string; provider: string };
/** What the kernel decides now, with the Paseo session behind each member. Ended members are not listed. */
export interface SwarmView {
  policyRevision: number;
  placementRevision: number;
  projectRef: string;
  workspaceRef?: string;
  members: readonly (KernelMember & { binding?: NativeBinding })[];
}

/** Paseo refuses the next message at this depth (`MAX_AGENT_QUEUE_DEPTH`). */
const maximumQueueDepth = 100;
const timelinePage = 400;
const agentMessageCall = "paseo-agent-message:";

/** Read the kernel's side of the view. `bindings` adds the sessions from the host records, by member ID. */
export async function readSwarmView(swarmId: string,
  status: (params: KernelV03Params<"swarm.status">) => Promise<Status>,
  bindings: (members: readonly KernelMember[]) => Promise<ReadonlyMap<string, NativeBinding>>): Promise<SwarmView> {
  const members: KernelMember[] = [];
  const cursors = new Set<string>();
  let first: Status | undefined;
  for (let cursor: string | undefined; ;) {
    const page = await status({ swarm_id: swarmId, ...(cursor && { member_cursor: cursor }) });
    first ??= page;
    // Pages from two revisions could miss a member that is still in use.
    if (page.as_of.policy_revision !== first.as_of.policy_revision || page.as_of.lineage_revision !== first.as_of.lineage_revision ||
        page.as_of.placement_revision !== first.as_of.placement_revision || page.as_of.driver_epoch !== first.as_of.driver_epoch) {
      throw new EffectsBlocked("view_changed");
    }
    for (const { member_id: memberId, generation, session, state } of page.members) {
      if (state !== "terminated") members.push({ memberId, ...(generation && { generation }), ...(session && { session }) });
    }
    cursor = page.members_next_cursor;
    if (!cursor) break;
    if (cursors.has(cursor)) throw new EffectsBlocked("view_page_cycle");
    cursors.add(cursor);
  }
  const { record, as_of } = first;
  if (!record.placement) throw new EffectsBlocked("placement_unknown");
  const bound = await bindings(members.filter(member => member.session));
  return { policyRevision: as_of.policy_revision, placementRevision: as_of.placement_revision,
    projectRef: record.placement.project_ref, workspaceRef: record.placement.workspace_ref,
    members: members.map(member => {
      const binding = member.session && bound.get(member.memberId);
      return { ...member, ...(binding && { binding }) };
    }) };
}

/** A live session, or why there is none. */
export async function readSession(paseo: Pick<PluginHandlerContext["paseo"], "agents">, agentId: string) {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  // Paseo also resolves names, so an unknown ID can answer with another session.
  if (!agent || agent.id !== agentId) return "gone";
  return agent.archivedAt ? "archived" : agent;
}

/**
 * Where Paseo shows this delivery. Undefined proves nothing: the message can be between both places, and some providers
 * drop the ID. The queue comes first, because a message moves from there to the timeline. Throws when Paseo could not
 * answer, so that nobody takes a failed look for "not there".
 */
export async function findDelivery(paseo: Pick<PluginHandlerContext["paseo"], "agents">, agentId: string,
  deliveryId: string): Promise<"queue" | "timeline" | undefined> {
  const agent = paseo.agents.ref(agentId);
  const queue = await agent.queue.list().catch(() => undefined);
  if (queue?.items.some(item => item.id === deliveryId)) return "queue";
  const timeline = await agent.timeline.refetch({ direction: "tail", limit: timelinePage }).catch(() => undefined);
  if (timeline?.entries.some(({ item }) => item.type === "user_message"
    ? item.clientMessageId === deliveryId || item.messageId === deliveryId
    : item.type === "tool_call" && item.callId === agentMessageCall + deliveryId)) return "timeline";
  if (queue && timeline) return undefined;
  // An archive clears the queue, and Paseo then refuses to list it. A session that is gone has neither, and takes no message again.
  const session = await readSession(paseo, agentId);
  if (session === "gone" || (session === "archived" && timeline)) return undefined;
  throw new EffectsBlocked("delivery_unreadable");
}

const archives = (intent: Readonly<Intent>) => intent.kind === "archive" || intent.kind === "cleanup";

/**
 * Perform kernel decisions through Paseo, and claim only what Paseo can prove. One instance serves one Swarm.
 * Nothing constructs this in production before activation.
 */
export class PaseoAdapter implements DrainHost {
  #view?: SwarmView;
  #command?: NativeIntentCommand;

  constructor(private readonly paseo: Pick<PluginHandlerContext["paseo"], "agents">, private readonly teamId: string,
    private readonly sources: {
      view(): Promise<SwarmView>;
      /** Agent IDs from completion receipts, by replay key. See `unboundSessions`. */
      created(): Promise<ReadonlyMap<string, string>>;
      /** Agent IDs with a reload that has not ended. Paseo can show such a session as idle, or not at all. */
      reloading?: ReadonlySet<string>;
      /** What the plugin knows about members that cannot work. */
      turns?: MemberTurns;
      log?: (line: string) => void;
    }) {
    if (sources.turns) this.availability = new AvailabilityReports(sources.turns, async fresh => (!fresh && this.#view) || this.#refresh(), sources.log).beforeOccupancy;
  }

  readonly availability?: DrainHost["availability"];

  readonly messages: NativeMessageAdapter = {
    verify: async command => {
      await this.#refresh();
      const reason = await this.#undeliverable(command);
      // A full queue empties again. The message goes back to the kernel instead of ending as failed.
      if (reason === "recipient_queue_full") throw new EffectsBlocked(reason);
      return !reason;
    },
    send: async (command, confirm) => {
      // The executor saves its journal and asks the kernel between `verify` and this call, so look once more.
      let retryable = false;
      const reason = await this.#undeliverable(command).catch(error => {
        retryable = true;
        return error instanceof EffectsBlocked ? error.reason : "session_unreadable";
      });
      if (reason) return { kind: "refused", reason, retryable: retryable || reason === "recipient_queue_full", evidence: "nothing_sent" };
      const { delivery_id: deliveryId, message, recipient } = command;
      const agentId = recipient.binding.agent_id;
      // Without this mark, the kernel can only hear earlier that the session is idle again, which costs one more message.
      await this.sources.turns?.testing(recipient.member_id, agentId, deliveryId, Date.now()).catch(() => {});
      await confirm();
      try {
        await this.paseo.agents.ref(agentId).send(formatDeliveredEnvelope({
          seq: message.message_id.origin_seq, threadId: message.thread_id, summary: message.summary, body: message.body,
          ...(message.reply_to && { replyToSeq: message.reply_to.origin_seq }), ...(message.tag && { tag: message.tag }),
        }), { sourceAgentId: this.#member(message.from_member_id)!.binding!.agentId, activeTurnBehavior: "queue", messageId: deliveryId });
        return { kind: "handed_off", evidence: "paseo_accepted" };
      } catch {
        // Paseo's error is only a text, and the message may have arrived before it. Only a read can prove that it did.
        const found = await this.findDelivery(agentId, deliveryId).catch(() => undefined);
        return found ? { kind: "handed_off", evidence: `paseo_${found}` } : { kind: "unknown" };
      }
    },
    find: (agentId, deliveryId) => this.findDelivery(agentId, deliveryId),
    closed: agentId => this.sources.reloading?.has(agentId) ?? false,
  };

  readonly intents: NativeIntentAdapter = {
    // Every refusal comes from `execute`, because a false result here could only end the intent for good.
    verify: async command => {
      this.#command = command;
      await this.#refresh();
      return true;
    },
    execute: async command => archives(command.intent) ? this.#archive(command)
      : { kind: "refused", reason: "not_supported", retryable: false, evidence: "nothing_changed" },
    lookup: async requestKey => {
      const command = this.#command;
      if (command?.requestKey !== requestKey || !archives(command.intent)) return { state: "unknown" };
      const agentId = await this.#sessionToEnd(command.intent);
      const session = agentId && await this.#session(agentId);
      return session === "gone" || session === "archived"
        ? { state: "completed", fingerprint: command.fingerprint, outcome: { kind: "done", evidence: `session_${session}` } }
        // Archiving twice is harmless with every provider (check A).
        : { state: agentId ? "repeatable" : "unknown" };
    },
    ended: async intent => {
      const agentId = await this.#sessionToEnd(intent);
      const session = agentId && await this.#session(agentId);
      return typeof session === "string" && session ? `session_${session}` : undefined;
    },
  };

  /**
   * The identity comes from the intent, because an ended member is no longer in the view. `execute` checks the session itself.
   * The revisions come from the last view, so a change such as Stop All makes the claim stale.
   */
  readonly target = (intent: Readonly<Intent>): IntentTarget | undefined => {
    const view = this.#view;
    if (!view) return undefined;
    const { member_id: id, generation, expected_session: session, placement } = intent;
    const agentId = intent.binding?.agent_id ?? view.members.find(member => session && member.session &&
      sessionBindingKey(member.session) === sessionBindingKey(session))?.binding?.agentId;
    return { policyRevision: view.policyRevision, placementRevision: view.placementRevision,
      projectRef: intent.project_ref ?? placement?.project_ref ?? view.projectRef,
      workspaceRef: placement?.workspace_ref ?? view.workspaceRef,
      ...(id && { member: { id, ...(generation && { generation }), ...(session && { session }),
        ...(agentId && { binding: { kind: "paseo", agent_id: agentId } }) } }) };
  };

  readonly occupancy: DrainHost["occupancy"] = async () => {
    const { members } = await this.#refresh();
    const observed = await Promise.all(members.map(async ({ session, binding }) =>
      session && binding ? [{ session, state: await this.#occupancy(binding.agentId) }] : []));
    return observed.flat();
  };

  findDelivery(agentId: string, deliveryId: string) { return findDelivery(this.paseo, agentId, deliveryId); }

  async #refresh() {
    return this.#view = await this.sources.view();
  }

  #session(agentId: string) { return readSession(this.paseo, agentId); }

  #member(memberId: string) {
    return this.#view?.members.find(member => member.memberId === memberId);
  }

  /** Why this message must not be sent now. Throws when that cannot be read. */
  async #undeliverable({ message, recipient }: NativeMessageCommand): Promise<string | undefined> {
    const member = this.#member(recipient.member_id);
    if (!member?.session || sessionBindingKey(member.session) !== sessionBindingKey(recipient.session)) {
      throw new EffectsBlocked("recipient_changed");
    }
    const { agent_id: agentId } = recipient.binding;
    // The host records must agree with the kernel. Otherwise nothing says which provider to expect.
    if (member.binding?.agentId !== agentId) throw new EffectsBlocked("binding_unknown");
    // Without its sender, Paseo would show the message as the user's own words.
    const sender = this.#member(message.from_member_id);
    if (!sender?.session) return "sender_ended";
    if (!sender.binding) throw new EffectsBlocked("binding_unknown");
    // Paseo refuses to list the queue of an archived session, so the session decides first what a failed read means.
    const queue = await this.paseo.agents.ref(agentId).queue.list().catch(() => undefined);
    const session = await this.#session(agentId);
    if (typeof session === "string") return `session_${session}`;
    if (!queue) throw new EffectsBlocked("queue_unreadable");
    if (session.labels[TEAM_LABEL] !== this.teamId || session.labels[MEMBER_LABEL] !== recipient.member_id) return "session_labels";
    if (session.workspaceId !== this.#view!.workspaceRef) return "session_moved";
    if (session.provider !== member.binding.provider) return "session_provider";
    return queue.items.length >= maximumQueueDepth ? "recipient_queue_full" : undefined;
  }

  async #occupancy(agentId: string) {
    // A waiting message starts a turn, so its session is not free yet. Read the queue first: a message leaves it before the turn shows.
    const queue = await this.paseo.agents.ref(agentId).queue.list().catch(() => undefined);
    const session = await this.#session(agentId);
    if (typeof session === "string") return "idle";
    if (!queue) throw new EffectsBlocked("queue_unreadable");
    const state = occupancyState(session);
    return state === "idle" && queue.items.some(item => !item.held) ? "running" : state;
  }

  async #sessionToEnd(intent: Readonly<Intent>) {
    return intent.binding?.agent_id ?? (await this.sources.created()).get(intent.replay_key);
  }

  async #archive({ intent }: NativeIntentCommand): Promise<NativeIntentOutcome> {
    const done = (evidence: string): NativeIntentOutcome => ({ kind: "done", evidence });
    const refused = (reason: string, retryable: boolean): NativeIntentOutcome => ({ kind: "refused", reason, retryable, evidence: "nothing_changed" });
    let agentId: string | undefined;
    try {
      agentId = await this.#sessionToEnd(intent);
      // No record names the session, so nothing can tell whether the unfinished attempt left one.
      if (!agentId) return refused("session_unknown", true);
      const bound = (await this.#refresh()).members.filter(member => member.session);
      if (bound.some(member => member.binding?.agentId === agentId)) {
        return intent.kind === "cleanup" ? done("session_in_use") : refused("session_in_use", false);
      }
      if (bound.some(member => !member.binding)) return refused("binding_unknown", true);
      const session = await this.#session(agentId);
      if (typeof session === "string") return done(`session_${session}`);
      if (session.labels[TEAM_LABEL] !== this.teamId || !session.labels[MEMBER_LABEL] ||
          (intent.member_id && session.labels[MEMBER_LABEL] !== intent.member_id)) return refused("session_labels", false);
    } catch { return refused("session_unreadable", true); }
    try {
      await this.paseo.agents.ref(agentId).archive();
      return done("paseo_archived");
    } catch {
      const session = await this.#session(agentId).catch(() => undefined);
      if (!session) return { kind: "unknown" };
      // Archiving again is harmless, so a session that still shows can be tried later.
      return typeof session === "string" ? done(`session_${session}`)
        : { kind: "refused", reason: "archive_unconfirmed", retryable: true, evidence: "session_live" };
    }
  }
}
