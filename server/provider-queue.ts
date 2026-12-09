import { readFile } from "./guarded-files";
import { join } from "node:path";
import { z } from "zod";
import type { ConcurrencyPolicy } from "../shared/concurrency-policy";
import { StructuredFeedMessageSchema } from "../shared/team-feed";
import { messageOutboxStore } from "./generated-layer";
import { projectFileInfo, writeProjectFile } from "./project-files";
import type { ObservationData, Outcome, Stage } from "./shadow/observer";

type QueueObservation = (operation: "drain" | "expiry") => ((stage: Stage, outcome: Outcome, data: ObservationData) => void) | undefined;
const EXPIRY_CAPTURE_BATCH = 128;

export type QueueScope = { root: string; projectId: string; teamId: string; workspaceId: string };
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
  timelineStatus: z.enum(["queued", "delivered", "expired", "uncertain"]).optional(),
});
const QueueSchema = z.array(ItemSchema);
export type QueueItem = z.infer<typeof ItemSchema>;
export type QueueSession = { provider: string; running: boolean; occupied: boolean };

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

export type MessageOutbox = Awaited<ReturnType<typeof openMessageOutbox>>;
export const isWaiting = (item: QueueItem) => item.status === "queued" || item.status === "sending";
export const deliveryStatusOf = (item: QueueItem) => item.status === "sending" ? "queued" : item.status;

export async function expireOverdueMessages(outbox: MessageOutbox, now: number, capture?: QueueObservation, dropped?: (count: number) => void) {
  const overdue = outbox.items.filter(item => isWaiting(item) && now >= item.expiresAt);
  const observations = capture && overdue.slice(0, EXPIRY_CAPTURE_BATCH).map(item => expiryObservation(item, now, capture));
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

export function expiryObservation(item: QueueItem, now: number, capture?: QueueObservation) {
  const observe = capture?.("expiry");
  if (!observe) return;
  const outcome = item.status === "sending" ? "uncertain" : "expired";
  const lineage = { delivery_ref: item.message.deliveryId, native_alias: item.message.seq };
  observe("expiry", outcome, { ...lineage, deadline_ms: item.expiresAt, now_ms: now, was_handed_off: outcome === "expired" ? "failed" : "unavailable" });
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
  authorized(item: QueueItem): Promise<boolean>;
  send(item: QueueItem): Promise<void>;
  // Ask the daemon about its inbox before taking a fresh session snapshot.
  settled(item: QueueItem): Promise<QueueSession | undefined>;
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
  const reserve = (provider: string, id: string) => {
    const occupied = reserved.get(provider) ?? new Set<string>();
    occupied.add(id);
    reserved.set(provider, occupied);
  };
  for (const [id, session] of sessions) if (session.occupied) reserve(session.provider, id);
  for (const item of items) if (item.reserved) reserve(item.provider, item.message.toAgentId);

  const blocked = new Set<string>();
  for (const item of items.filter(isWaiting).sort((a, b) => a.message.seq - b.message.seq)) {
    const id = item.message.toAgentId;
    const target = sessions.get(id);
    const checkedAt = now();
    const timedOut = checkedAt >= item.expiresAt;
    const observe = delivery.capture?.("drain");
    const lineage = observe && { delivery_ref: item.message.deliveryId, native_alias: item.message.seq };
    const decision = lineage && { ...lineage, from_member_id: item.message.fromMemberId, to_member_id: item.message.toMemberId,
      provider: item.provider, deadline_ms: item.expiresAt, cap: policy?.perProvider[item.provider], reserved: reserved.get(item.provider)?.size ?? 0 };
    const authorized = !timedOut && target?.provider === item.provider
      ? await delivery.authorized(item).catch(() => undefined) : false;
    if (authorized === undefined) {
      observe?.("drain", "queued", { ...decision, claimed: false, block: "unknown", unavailable: ["authorization"] });
      // A transient read failure is not a revocation. Keep FIFO and retry that provider.
      blocked.add(item.provider);
      continue;
    }
    if (!authorized) {
      observe?.("drain", "deny", { ...decision, claimed: false, block: target ? "authorization" : "placement_missing" });
      const expire = expiryObservation(item, checkedAt, delivery.capture);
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
      observe?.("drain", "queued", { ...decision, claimed: false, block: blocked.has(item.provider) ? "fifo" : "cap" });
      blocked.add(item.provider);
      continue;
    }
    item.status = "sending";
    item.reserved = true;
    reserve(item.provider, id);
    try { await save(); }
    catch (error) { observe?.("drain", "error", { ...decision, claimed: false, block: "unknown" }); throw error; }
    observe?.("drain", "allow", { ...decision, claimed: true, block: "none" });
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
      blocked.add(item.provider);
      continue;
    }
    observe?.("handoff", "handed_off", { ...lineage, paseo_attempted: true, paseo_accepted: true });
    item.status = "delivered";
    try { await save(); }
    catch (error) { observe?.("outcome", "error", { ...lineage, outbox_state: item.status, persisted: "failed" }); throw error; }
    observe?.("outcome", "handed_off", { ...lineage, outbox_state: item.status, persisted: "written" });
  }
}
