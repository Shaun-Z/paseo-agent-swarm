import { randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { StructuredFeedMessage } from "../../shared/team-feed";
import { unknownSession } from "../kernel-feed";
import { KernelClientError, type KernelV03Connection, type KernelV03Params, type KernelV03Result } from "../kernel-client";
import type { NativeTarget } from "../shadow/native-guard";
import { EffectsBlocked } from "./attachment";
import type { FenceStore } from "./fence-store";
import { settleStop, stopAsOperator } from "./kernel-stop";
import { memberRows } from "./drain";
import { readSwarmView } from "./paseo-adapter";
import { unanswered, type StopRequest } from "./stop";
import type { SwitchStop } from "./switch-stop";

type Page = KernelV03Result<"message.list">;
export type Message = Page["messages"][number];
type CachedPage = { cursor?: string; page: Page };
type SendParams = KernelV03Params<"message.send">;

/** Finds the kernel's side of a Swarm. Everything outside `server/primary` reaches a switched Swarm through this. */
export interface SwitchedSwarms {
  /** Undefined while Paseo serves the Swarm, and while a switch is open. Throws when the host's records cannot say. */
  switched(paseo: PluginHandlerContext["paseo"], target: NativeTarget): Promise<SwitchedSwarm | undefined>;
  /** Remove or Stop All while a switch or a hand-back is open. Undefined if Paseo serves the Swarm by now. */
  stopWhileSwitching(paseo: PluginHandlerContext["paseo"], target: NativeTarget, request: StopRequest): Promise<SwitchStopAnswer | undefined>;
  /** Whether a saved Stop All has not chosen its sessions yet. A member that starts now could be ended by it. */
  stopPending(paseo: PluginHandlerContext["paseo"], target: NativeTarget): Promise<boolean>;
  /** The numbers of messages that a hand-back left in the kernel alone. Asking for them also starts a copy into the Project. */
  unsavedMessages(paseo: PluginHandlerContext["paseo"], target: NativeTarget): Promise<{ first: number; last: number } | undefined>;
  /** This session opens now with the instructions for a switched Swarm, so it needs no reload. */
  opened(paseo: PluginHandlerContext["paseo"], target: NativeTarget, agentId: string): Promise<void>;
}

export type NativeStopResult = { terminated: string[]; failed: string[] };
/** As `SwitchStop`, but a Stop All that returned to Paseo has run. */
export type SwitchStopAnswer = Exclude<SwitchStop, { state: "native" | "outdated" }> | ({ state: "switch_cancelled" } & NativeStopResult);

export type UnclearMessage = { seq: number; toMemberId: string };
/**
 * `minutes` is how long it waited. Without it, something else than its time ended it. The kernel knows the sender only as a member;
 * `openAgentId` is the last known session of this member, which need not be the one that sent the message.
 */
export type ExpiredMessage = { seq: number; deliveryId: string; senderMemberId: string; recipient: string; minutes?: number; openAgentId?: string;
  /** The Swarm is back with Paseo, and nobody was told before. */ returned?: true };

export type OutgoingMessage = Pick<SendParams, "thread_id" | "thread_title" | "summary" | "tag" | "body"> & {
  senderMemberId: string; senderAgentId: string; toMemberId: string; replyToSeq?: number;
  /** One for each message. A repeated call with the same key returns the first result. */
  key: string;
};

const pageSize = 200;
/** How long a click or an agent waits for a stop. */
const stopLimitMs = 10_000;
/** How long a sender waits for a Driver connection, or for the answer after a lost one. */
const sendLimitMs = 10_000;
const final = new Set<Message["delivery"]["state"]>(["handed_off", "failed", "expired"]);
const deliveryStatus = { admitted: "queued", queued: "queued", dispatching: "queued", handed_off: "delivered",
  uncertain: "uncertain", failed: "failed", expired: "expired" } as const satisfies Record<Message["delivery"]["state"], StructuredFeedMessage["deliveryStatus"]>;

function feedMessage({ message_id, reply_to, delivery, ...message }: Message, agents: ReadonlyMap<string, string>): StructuredFeedMessage {
  const agent = (memberId: string) => agents.get(memberId) ?? unknownSession(memberId);
  return {
    seq: message_id.origin_seq, deliveryId: delivery.delivery_id, threadId: message.thread_id,
    ...(message.thread_title && { threadTitle: message.thread_title }), ...(reply_to && { replyToSeq: reply_to.origin_seq }),
    fromMemberId: message.from_member_id, fromAgentId: agent(message.from_member_id),
    toMemberId: message.to_member_id, toAgentId: agent(message.to_member_id),
    summary: message.summary, body: message.body, ...(message.tag && { tag: message.tag }),
    timestamp: message.admitted_at_ms, deliveryStatus: deliveryStatus[delivery.state],
  };
}

const messagePage = (connection: KernelV03Connection, swarm_id: string, cursor?: string) =>
  connection.request("message.list", { swarm_id, limit: pageSize, ...(cursor && { cursor }) });

/** Every message that the kernel still has, after it has handed the Swarm back. Only the Operator may read this. */
export async function readEveryMessage(connection: KernelV03Connection, swarmId: string, agents: ReadonlyMap<string, string>) {
  const messages: StructuredFeedMessage[] = [];
  const cursors = new Set<string>();
  for (let cursor: string | undefined; ;) {
    const page: Page = await messagePage(connection, swarmId, cursor);
    messages.push(...page.messages.map(message => feedMessage(message, agents)));
    cursor = page.next_cursor;
    if (!cursor) return messages;
    if (cursors.has(cursor)) throw new EffectsBlocked("message_page_cycle");
    cursors.add(cursor);
  }
}

/** The messages, Feed and status of one Swarm that the kernel is in charge of. Nothing here falls back to Paseo. */
export class SwitchedSwarm {
  #pages: CachedPage[] = [];
  #confirmedAt?: number;
  #reading?: Promise<void>;
  /** The last known session of each member, also after it has ended. */
  readonly #agents = new Map<string, string>();
  /** Whether the kernel that answered last holds messages for members that cannot work (SPEC §14.15). */
  #holds?: boolean;

  constructor(private readonly swarmId: string, private readonly nodeId: string, private readonly ports: {
    reader(): Promise<KernelV03Connection>;
    bindings: Parameters<typeof readSwarmView>[2];
    send(params: SendParams, limitMs: number): Promise<KernelV03Result<"message.send">>;
    terminate(params: KernelV03Params<"member.terminate"> & { scope: "one" }, limitMs: number): Promise<KernelV03Result<"member.terminate">>;
    /** Let the delivery loop look now. */
    wake?(): Promise<void>;
    fence: FenceStore;
  }) {}

  async status(params: KernelV03Params<"swarm.status"> = { swarm_id: this.swarmId }) {
    const status = await (await this.ports.reader()).request("swarm.status", params);
    if (status.record.authority !== "kernel") throw new EffectsBlocked("authority_changed");
    return status;
  }

  /** The kernel decides about grants. This adds that the calling session is the one that the kernel has bound for the member. */
  async send({ senderMemberId, senderAgentId, toMemberId, replyToSeq, key, ...content }: OutgoingMessage) {
    const { members } = await this.#view();
    const sender = members.find(member => member.memberId === senderMemberId);
    if (!sender?.session || sender.binding?.agentId !== senderAgentId) throw new EffectsBlocked("sender_changed");
    const recipient = members.find(member => member.memberId === toMemberId);
    if (!recipient?.session || !recipient.binding) throw new EffectsBlocked("recipient_inactive");
    const { message_id, recipient_availability } = await this.ports.send({ swarm_id: this.swarmId, from: sender.session, to: toMemberId, ...content,
      ...(replyToSeq !== undefined && { reply_to: { swarm_id: this.swarmId, origin_node: this.nodeId, origin_seq: replyToSeq } }),
      idempotency_key: key }, sendLimitMs);
    return { seq: message_id.origin_seq, toAgentId: recipient.binding.agentId, ...(recipient_availability && { availability: recipient_availability }) };
  }

  /**
   * Remove or Stop All, for the user. `outcome_unknown` means that the members may have ended: the same click asks for the same
   * operation again. `kernel_unavailable` means that nothing was changed. The sessions end later, through the kernel's intents.
   */
  stop(request: StopRequest) { return stopAsOperator(this.ports.fence, () => this.ports.reader(), request, stopLimitMs); }

  /** End a member for another one. The caller has checked identity and grants, and the kernel checks them by its own records. */
  async terminate(actorMemberId: string, actorAgentId: string, memberId: string) {
    const { members } = await this.#view().catch(error => {
      throw error instanceof KernelClientError ? new EffectsBlocked("kernel_unavailable") : error;
    });
    const actor = members.find(member => member.memberId === actorMemberId);
    if (!actor?.session || actor.binding?.agentId !== actorAgentId) throw new EffectsBlocked("sender_changed");
    const { session_id, epoch } = actor.session;
    const { terminated } = await settleStop(this.ports.fence, { scope: "one", memberId, actor: { session_id, epoch } },
      async operation_id => this.ports.terminate({ swarm_id: this.swarmId, scope: "one", actor: { session_id, epoch },
        target_member_id: memberId, operation_id }, stopLimitMs),
      async () => (await this.#view()).members.some(member => member.memberId === memberId));
    return terminated;
  }

  /** The kernel's messages. If it cannot answer, the last confirmed ones with `live: false`. */
  async feed(): Promise<{ messages: StructuredFeedMessage[]; live: boolean; confirmedAt?: number }> {
    const live = await this.#read().then(() => true, () => false);
    const agents = this.#agents;
    return { live, ...(this.#confirmedAt !== undefined && { confirmedAt: this.#confirmedAt }),
      messages: this.#pages.flatMap(({ page }) => page.messages.map(message => feedMessage(message, agents))) };
  }

  /** Every message that may or may not have arrived, until the user decides about it. Throws without a current answer. No text leaves here. */
  async unclear(): Promise<UnclearMessage[]> {
    await this.#read();
    return this.#pages.flatMap(({ page }) => page.messages.flatMap(({ message_id, to_member_id, delivery }) =>
      delivery.state === "uncertain" ? [{ seq: message_id.origin_seq, toMemberId: to_member_id }] : []));
  }

  /** The same messages, as the kernel shows them, with the session of each recipient. */
  async uncertain() {
    await this.#read();
    return this.#pages.flatMap(({ page }) => page.messages.flatMap(message =>
      message.delivery.state === "uncertain" ? [{ message, agentId: this.#agents.get(message.to_member_id) }] : []));
  }

  /** Every message that expired in the kernel. Throws without a current answer. No text leaves here. */
  async expired(): Promise<ExpiredMessage[]> {
    await this.#read();
    return this.#pages.flatMap(({ page }) => page.messages.flatMap(({ message_id, from_member_id, to_member_id, admitted_at_ms, delivery }) => {
      const openAgentId = this.#agents.get(from_member_id);
      return delivery.state !== "expired" ? [] : [{ seq: message_id.origin_seq, deliveryId: delivery.delivery_id, recipient: to_member_id,
        senderMemberId: from_member_id, ...(openAgentId && { openAgentId }),
        ...(delivery.expires_at_ms <= page.as_of.read_at_ms && { minutes: Math.max(1, Math.round((delivery.expires_at_ms - admitted_at_ms) / 60_000)) }) }];
    }));
  }

  /** Who cannot work, by member ID. Undefined: this kernel knows nothing about it. Throws without a current answer. */
  async outages() {
    if (!await this.#outageReader()) return;
    const rows = await memberRows(this.swarmId, params => this.status(params));
    return new Map(rows.flatMap(({ member_id, availability }) => availability ? [[member_id, availability] as const] : []));
  }

  /** Every message that waits for a member that cannot work. Throws without a current answer. */
  async held() {
    const outages = await this.outages();
    if (!outages?.size) return [];
    await this.#read();
    return this.#pages.flatMap(({ page }) => page.messages.flatMap(({ message_id, from_member_id, to_member_id, summary, delivery }) =>
      delivery.state === "queued" && outages.has(to_member_id) ? [{ seq: message_id.origin_seq, from: from_member_id, to: to_member_id, summary }] : []));
  }

  /** False once a kernel has answered that does not know about outages. */
  get holdsMessages() { return this.#holds !== false; }

  async #outageReader() {
    const reader = await this.ports.reader();
    this.#holds = reader.session.capabilities.includes("availability");
    return this.#holds ? reader : undefined;
  }

  /** Let one message test a member that cannot work. False: it has no outage, or the next message is the test already. */
  async release(memberId: string) {
    const params = { swarm_id: this.swarmId, member_id: memberId, operation_id: `release:${randomUUID()}` };
    const ask = async () => {
      const reader = await this.#outageReader();
      return !!reader && (await reader.request("member.release", params)).released;
    };
    // The kernel answers a repeated operation with its first result, so a lost answer never releases a later outage.
    return ask().catch(error => {
      if (error instanceof KernelClientError && unanswered.has(error.code)) return ask();
      throw error;
    });
  }

  /** The delivery loop sends what a click has saved. Without one it does so as soon as it runs again. */
  async wake() { await this.ports.wake?.(); }

  /** One read at a time, shared by everyone who asks meanwhile. */
  #read() { return this.#reading ??= this.#refresh().finally(() => { this.#reading = undefined; }); }

  async #view() {
    const view = await readSwarmView(this.swarmId, params => this.status(params), this.ports.bindings);
    for (const { memberId, binding } of view.members) if (binding) this.#agents.set(memberId, binding.agentId);
    return view;
  }

  /** Read only pages that can still change. A full page of finished messages never does. */
  async #refresh() {
    await this.status();
    // The sessions only link a message to its place in a conversation, so the Feed does not depend on them.
    await this.#view().catch(() => {});
    const reader = await this.ports.reader();
    const pages: CachedPage[] = [];
    let known = this.#pages;
    let cursor: string | undefined;
    for (;;) {
      let page = known[pages.length]?.page;
      if (!page?.next_cursor || page.messages.some(message => !final.has(message.delivery.state))) {
        try { page = await messagePage(reader, this.swarmId, cursor); }
        catch (error) {
          if (!cursor || !known.length || !(error instanceof KernelClientError) || error.code !== "invalid_params") throw error;
          // The kernel no longer takes a saved cursor, for example after an update. Start again without any.
          pages.length = 0;
          known = [];
          cursor = undefined;
          continue;
        }
        // A page is also limited by its size, so a changed state can move its end.
        if (page.next_cursor !== known[pages.length]?.page.next_cursor) known = [];
      }
      pages.push({ ...(cursor && { cursor }), page });
      if (!page.next_cursor) break;
      if (pages.some(item => item.cursor === page.next_cursor)) throw new EffectsBlocked("message_page_cycle");
      cursor = page.next_cursor;
    }
    this.#pages = pages;
    this.#confirmedAt = pages.at(-1)!.page.as_of.read_at_ms;
  }
}
