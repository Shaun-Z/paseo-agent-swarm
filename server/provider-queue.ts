import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ConcurrencyPolicy } from "../shared/concurrency-policy";
import { StructuredFeedMessageSchema } from "../shared/team-feed";
import { messageOutboxStore } from "./generated-layer";
import { projectFileInfo, writeProjectFile } from "./project-files";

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

export async function expireOverdueMessages(outbox: MessageOutbox, now: number) {
  const overdue = outbox.items.filter(item => isWaiting(item) && now >= item.expiresAt);
  for (const item of overdue) {
    item.status = item.status === "sending" ? "uncertain" : "expired";
    item.expiryReason = "timeout";
  }
  if (overdue.length) await outbox.save();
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
    const timedOut = now() >= item.expiresAt;
    const authorized = !timedOut && target?.provider === item.provider
      ? await delivery.authorized(item).catch(() => undefined) : false;
    if (authorized === undefined) {
      // A transient read failure is not a revocation. Keep FIFO and retry that provider.
      blocked.add(item.provider);
      continue;
    }
    if (!authorized) {
      item.status = item.status === "sending" ? "uncertain" : "expired";
      item.expiryReason = timedOut ? "timeout" : "inactive";
      await save();
      continue;
    }
    const cap = policy?.perProvider[item.provider];
    if (item.status === "queued" && !target?.running &&
        (blocked.has(item.provider) || (cap !== undefined && (reserved.get(item.provider)?.size ?? 0) >= cap))) {
      blocked.add(item.provider);
      continue;
    }
    item.status = "sending";
    item.reserved = true;
    reserve(item.provider, id);
    await save();
    try { await delivery.send(item); }
    catch (error) {
      if (/agent_request_(?:outcome_unknown|key_conflict)/i.test(String(error))) {
        item.status = "uncertain";
        await save();
      }
      blocked.add(item.provider);
      continue;
    }
    item.status = "delivered";
    await save();
  }
}
