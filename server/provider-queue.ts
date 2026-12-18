import { readFile } from "./guarded-files";
import { join } from "node:path";
import { z } from "zod";
import type { ConcurrencyPolicy } from "../shared/concurrency-policy";
import { StructuredFeedMessageSchema } from "../shared/team-feed";
import { messageOutboxStore } from "./generated-layer";
import { projectFileInfo, writeProjectFile } from "./project-files";
import { ON_BACKUP, type backupsInUse } from "./team-runtime";
import type { ObservationData, Outcome, Stage } from "./shadow/observer";

type QueueObservation = (operation: "drain" | "expiry") => ((stage: Stage, outcome: Outcome, data: ObservationData) => void) | undefined;
const EXPIRY_CAPTURE_BATCH = 128;

/** An observation must never stop the queue. */
const harmless = <A extends unknown[], R>(observe: (...args: A) => R) => (...args: A): R | undefined => {
  try { return observe(...args); }
  catch (error) { console.warn(`Shadow could not observe the message queue: ${error instanceof Error ? error.message : String(error)}`); }
};
function startObservation(capture: QueueObservation | undefined, operation: "drain" | "expiry") {
  const observe = capture && harmless(capture)(operation);
  return observe && harmless(observe);
}

export type QueueScope = { root: string; projectId: string; teamId: string; workspaceId: string };
export const queueKey = (scope: QueueScope) => JSON.stringify([scope.root, scope.projectId, scope.workspaceId, scope.teamId]);
/** For `exclusive`: the outbox and the availability records of one Swarm. */
export const outboxLock = (scope: QueueScope) => `provider-outbox:${queueKey(scope)}`;

const ItemSchema = z.object({
  message: StructuredFeedMessageSchema.extend({ threadId: z.string().min(1) }),
  provider: z.string().min(1),
  generatedKey: z.string().optional(),
  expiresAt: z.number(),
  status: z.enum(["queued", "sending", "delivered", "expired", "uncertain"]),
  reserved: z.boolean().optional(),
  notified: z.boolean().optional(),
  expiryReported: z.boolean().optional(),
  expiryReason: z.enum(["timeout", "inactive"]).optional(),
  // While the recipient has an outage, `expiresAt` is the hard end and `remainingMs` the time that the message has left after
  // it. An older plugin version drops this field and sends at once.
  hold: z.object({ hardEnd: z.number(), remainingMs: z.number().optional() }).optional(),
  // A switch to the kernel settled this item. Older plugin versions ignore the field.
  settled: z.boolean().optional(),
  timelineStatus: z.enum(["queued", "delivered", "expired", "uncertain"]).optional(),
});
const QueueSchema = z.array(ItemSchema);
export type QueueItem = z.infer<typeof ItemSchema>;
export type QueueSession = { provider: string; running: boolean; occupied: boolean; memberId?: string;
  state?: "running" | "awaiting_permission" | "initializing" | "idle" };

export async function openMessageOutbox(scope: QueueScope, required = false) {
  const store = await messageOutboxStore(scope.root, scope.projectId, scope.teamId, scope.workspaceId, required);
  if (required && !store) throw new Error("The provider message outbox is unavailable.");
  const exists = store && await projectFileInfo(store.home, store.file);
  const items = exists && store ? QueueSchema.parse(JSON.parse(await readFile(join(store.home, store.file), "utf8"))) : [];
  return {
    items,
    async save() {
      if (!store) throw new Error("The provider message outbox is unavailable.");
      await writeProjectFile(store.home, store.file, JSON.stringify(items) + "\n");
    },
  };
}

const HELD_AT_MOST_MS = 24 * 60 * 60_000;

/** Stop the expiry of a message while its recipient has an outage, or let it go on. Returns whether the item changed. */
export function holdExpiry(item: QueueItem, out: boolean, now: number) {
  const paused = item.hold?.remainingMs;
  if (out === (paused !== undefined) || now >= item.expiresAt) return false;
  const hardEnd = item.hold?.hardEnd ?? Math.max(item.message.timestamp + HELD_AT_MOST_MS, item.expiresAt);
  if (paused === undefined) {
    // Never more than its lifetime, also when the clock was set back since the message was accepted.
    item.hold = { hardEnd, remainingMs: item.expiresAt - Math.max(now, item.message.timestamp) };
    item.expiresAt = hardEnd;
  } else {
    item.hold = { hardEnd };
    item.expiresAt = Math.min(now + paused, hardEnd);
  }
  return true;
}

/** A claimed message keeps its stopped expiry until the outage ends, but one that Paseo may have never gets a stopped one. */
const setHold = (item: QueueItem, out: boolean, now: number) =>
  (item.status === "queued" || (item.status === "sending" && item.hold?.remainingMs !== undefined)) && holdExpiry(item, out, now);

/** An outage of this member began or ended at `now`. The caller holds the outbox lock. The next pass over the queue repairs what fails here. */
export async function holdMessages(scope: QueueScope, memberId: string, out: boolean, now: number) {
  const outbox = await openMessageOutbox(scope);
  const changed = outbox.items.filter(item => item.message.toMemberId === memberId && setHold(item, out, now));
  if (changed.length) await outbox.save();
}

/** A member got another session. Only messages that Paseo never got follow it; they keep their number, text and place. */
export async function renameSession(scope: QueueScope, memberId: string, from: string, to: { agentId: string; provider: string }) {
  const outbox = await openMessageOutbox(scope);
  let changed = false;
  for (const item of outbox.items) {
    const { message } = item;
    if (item.status !== "queued") continue;
    if (message.toMemberId === memberId && message.toAgentId === from) {
      item.message = { ...item.message, toAgentId: to.agentId };
      item.provider = to.provider;
      changed = true;
    }
    if (message.fromMemberId === memberId && message.fromAgentId === from) {
      item.message = { ...item.message, fromAgentId: to.agentId };
      changed = true;
    }
  }
  if (changed) await outbox.save();
}

export type MessageOutbox = Awaited<ReturnType<typeof openMessageOutbox>>;
export const isWaiting = (item: QueueItem) => item.status === "queued" || item.status === "sending";
export const deliveryStatusOf = (item: QueueItem) => item.status === "sending" ? "queued" : item.status;

export async function expireOverdueMessages(outbox: MessageOutbox, now: number, capture?: QueueObservation, dropped?: (count: number) => void) {
  const overdue = outbox.items.filter(item => isWaiting(item) && now >= item.expiresAt);
  const observations = capture && overdue.slice(0, EXPIRY_CAPTURE_BATCH).map(item => expiryObservation(item, now, "deadline", capture));
  if (capture && overdue.length > EXPIRY_CAPTURE_BATCH) dropped?.(overdue.length - EXPIRY_CAPTURE_BATCH);
  for (const item of overdue) {
    item.status = item.status === "sending" ? "uncertain" : "expired";
    item.expiryReason = "timeout";
  }
  if (overdue.length) {
    try { await outbox.save(); }
    catch (error) {
      observations?.forEach(finish => finish?.("failed"));
      throw error;
    }
    observations?.forEach(finish => finish?.("written"));
  }
}

export function expiryObservation(item: QueueItem, now: number, trigger: "deadline" | "authorization", capture?: QueueObservation) {
  const observe = startObservation(capture, "expiry");
  if (!observe) return;
  const outcome = item.status === "sending" ? "uncertain" : "expired";
  const lineage = { delivery_ref: item.message.deliveryId, native_alias: item.message.seq };
  observe("expiry", outcome, { ...lineage, trigger, deadline_ms: item.expiresAt, now_ms: now, was_handed_off: outcome === "expired" ? "failed" : "unavailable" });
  return (persisted: "written" | "failed") => observe("outcome", persisted === "written" ? outcome : "error", { ...lineage, terminal_state: outcome, persisted });
}

export function providerCounts(items: readonly QueueItem[], sessions: ReadonlyMap<string, QueueSession>, policy?: ConcurrencyPolicy) {
  const providers = new Map<string, { provider: string; running: number; queued: number }>();
  const count = (provider: string) => {
    const existing = providers.get(provider) ?? { provider, running: 0, queued: 0 };
    providers.set(provider, existing);
    return existing;
  };
  for (const provider of Object.keys(policy?.perProvider ?? {})) count(provider);
  for (const session of sessions.values()) {
    if (session.running) count(session.provider).running++;
    else count(session.provider);
  }
  for (const item of items) if (isWaiting(item)) count(item.provider).queued++;
  return [...providers.values()].sort((a, b) => a.provider.localeCompare(b.provider));
}

type Delivery = {
  sessions: Map<string, QueueSession>;
  capture?: QueueObservation;
  occupancy?(data: ObservationData): void;
  authorized(item: QueueItem): Promise<boolean>;
  send(item: QueueItem): Promise<void>;
  // Ask the daemon about its inbox before taking a fresh session snapshot.
  settled(item: QueueItem): Promise<QueueSession | undefined>;
  /** The recipient has an outage. The expiry of its messages stands still until that ends, also while one may go out as a test. */
  out?(item: QueueItem): boolean;
  /** The message may not go out now: the recipient cannot work, or another message tests whether it can. */
  held?(item: QueueItem, recipient: QueueSession): boolean;
  /** Only for Shadow. */
  onBackup?: ReturnType<typeof backupsInUse>;
  /** Runs before the message is claimed and sent. */
  claiming?(item: QueueItem): Promise<void>;
  /** The plugin stops, so no other send starts. The next start finds the message in the queue. */
  stopping?(): boolean;
};

export async function drainMessageOutbox(outbox: MessageOutbox, policy: ConcurrencyPolicy | undefined, delivery: Delivery, now = Date.now) {
  const { items, save } = outbox;
  const sessions = delivery.sessions;
  for (const item of items) {
    if (!item.reserved || isWaiting(item)) continue;
    const id = item.message.toAgentId;
    const result = await delivery.settled(item).catch(() => undefined);
    if (result?.occupied) continue;
    if (!result && sessions.has(id)) continue;
    if (result) sessions.set(id, result);
    item.reserved = false;
    await save();
  }

  const reserved = new Map<string, Set<string>>();
  const claims = delivery.occupancy && new Map<string, Set<string>>();
  const publishedOccupancy = delivery.occupancy && new Map<string, { state: QueueSession["state"]; reserved: boolean }>();
  const occupy = (byProvider: Map<string, Set<string>>, provider: string, id: string) => {
    const occupied = byProvider.get(provider) ?? new Set<string>();
    occupied.add(id);
    byProvider.set(provider, occupied);
  };
  for (const [id, session] of sessions) if (session.occupied) occupy(reserved, session.provider, id);
  for (const item of items) if (item.reserved) {
    occupy(reserved, item.provider, item.message.toAgentId);
    if (claims) occupy(claims, item.provider, item.message.toAgentId);
  }

  const blocked = new Map<string, number>();
  const blockProvider = (provider: string) => blocked.set(provider, (blocked.get(provider) ?? 0) + 1);
  for (const item of items.filter(isWaiting).sort((a, b) => a.message.seq - b.message.seq)) {
    const id = item.message.toAgentId;
    const target = sessions.get(id);
    const priorState = item.status === "sending" ? "sending" : "queued";
    const checkedAt = now();
    // Only a message that Paseo never got can wait. A missing recipient is handled below, as always.
    const held = item.status === "queued" && target?.provider === item.provider && !!delivery.held?.(item, target);
    if (setHold(item, !!delivery.out?.(item), checkedAt)) await save();
    const timedOut = checkedAt >= item.expiresAt;
    const observe = startObservation(delivery.capture, "drain");
    let authorized: boolean | undefined;
    const lineage = observe && { delivery_ref: item.message.deliveryId, native_alias: item.message.seq };
    const decision = observe && harmless((outcome: Outcome, claimed: boolean, block: string, missing: string[] = []) => {
      // The kernel knows only the saved launch, so it would judge another provider's slots.
      const unavailable = [...missing, ...(delivery.onBackup?.members.has(item.message.toMemberId) || delivery.onBackup?.providers.has(item.provider) ? [ON_BACKUP] : [])];
      const occupied = reserved.get(item.provider);
      let running = 0;
      for (const agentId of occupied ?? []) if (sessions.get(agentId)?.occupied && sessions.get(agentId)?.provider === item.provider) running++;
      const participants = new Set(occupied);
      participants.add(id);
      for (const agentId of participants) {
        const session = sessions.get(agentId);
        if (!session?.memberId || !session.state || session.provider !== item.provider) {
          if (!unavailable.includes("occupancy")) unavailable.push("occupancy");
          continue;
        }
        const hasReservation = claims?.get(item.provider)?.has(agentId) ?? false;
        const previous = publishedOccupancy?.get(agentId);
        if (previous?.state === session.state && previous.reserved === hasReservation) continue;
        delivery.occupancy?.({ member_id: session.memberId, agent_ref: agentId, state: session.state, reserved: hasReservation });
        publishedOccupancy?.set(agentId, { state: session.state, reserved: hasReservation });
      }
      observe("drain", outcome, { ...lineage, from_member_id: item.message.fromMemberId, to_member_id: item.message.toMemberId,
        provider: item.provider, deadline_ms: item.expiresAt, cap: policy?.perProvider[item.provider], running,
        reserved: (occupied?.size ?? 0) - running, prior_state: priorState, claimed, block,
        position: blocked.get(item.provider) ?? 0,
        ...(authorized && { sender_binding: "matched", recipient_binding: "matched" }),
        ...(unavailable.includes("availability") && { sender_binding: "unchecked", recipient_binding: "unchecked" }),
        ...(unavailable.length && { unavailable }) });
    });
    if (held && !timedOut) {
      decision?.("queued", false, "unknown", ["availability"]);
      // Other members of this provider do not wait for this one. The permission is checked when the message can go out.
      continue;
    }
    authorized = !timedOut && target?.provider === item.provider
      ? await delivery.authorized(item).catch(() => undefined) : false;
    if (authorized === undefined) {
      decision?.("queued", false, "unknown", ["authorization"]);
      // A transient read failure is not a revocation. Keep FIFO and retry that provider.
      blockProvider(item.provider);
      continue;
    }
    if (!authorized) {
      decision?.("deny", false, target ? "authorization" : "placement_missing");
      const expire = expiryObservation(item, checkedAt, timedOut ? "deadline" : "authorization", delivery.capture);
      item.status = item.status === "sending" ? "uncertain" : "expired";
      item.expiryReason = timedOut ? "timeout" : "inactive";
      try { await save(); }
      catch (error) { expire?.("failed"); throw error; }
      expire?.("written");
      continue;
    }
    const cap = policy?.perProvider[item.provider];
    if (item.status === "queued" && !target?.running &&
        (blocked.has(item.provider) || (cap !== undefined && (reserved.get(item.provider)?.size ?? 0) >= cap))) {
      decision?.("queued", false, blocked.has(item.provider) ? "fifo" : "cap");
      blockProvider(item.provider);
      continue;
    }
    // The permission check can take a while. The next pass ends a message whose time is over.
    if (now() >= item.expiresAt) {
      // The kernel sees only a free slot, so the report names the cause, here and below. Otherwise it would count as a difference.
      decision?.("queued", false, "unknown", ["expired_during_check"]);
      continue;
    }
    if (delivery.stopping?.()) {
      decision?.("queued", false, "unknown", ["plugin_stopping"]);
      continue;
    }
    await delivery.claiming?.(item);
    item.status = "sending";
    item.reserved = true;
    try { await save(); }
    catch (error) { decision?.("error", false, "unknown"); throw error; }
    decision?.("allow", true, "none");
    occupy(reserved, item.provider, id);
    if (claims) occupy(claims, item.provider, id);
    try { await delivery.send(item); }
    catch (error) {
      const uncertain = /agent_request_(?:outcome_unknown|key_conflict)/i.test(String(error));
      observe?.("handoff", uncertain ? "uncertain" : "error", { ...lineage, paseo_attempted: true, unavailable: ["paseo_accepted"] });
      if (uncertain) {
        item.status = "uncertain";
        try { await save(); }
        catch (saveError) { observe?.("outcome", "error", { ...lineage, outbox_state: item.status, persisted: "failed" }); throw saveError; }
      }
      observe?.("outcome", uncertain ? "uncertain" : "error", { ...lineage, outbox_state: item.status,
        persisted: uncertain ? "written" : "not_applicable" });
      blockProvider(item.provider);
      continue;
    }
    observe?.("handoff", "handed_off", { ...lineage, paseo_attempted: true, paseo_accepted: true });
    item.status = "delivered";
    try { await save(); }
    catch (error) { observe?.("outcome", "error", { ...lineage, outbox_state: item.status, persisted: "failed" }); throw error; }
    observe?.("outcome", "handed_off", { ...lineage, outbox_state: item.status, persisted: "written" });
  }
}
