import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { drainMessageOutbox, expireOverdueMessages, providerCounts, type MessageOutbox, type QueueItem } from "../server/provider-queue";
import type { ConcurrencyPolicy } from "../shared/concurrency-policy";

const now = 1_000_000;
const item = (seq: number, provider = "test", expiresAt = now + 60_000): QueueItem => ({
  provider, status: "queued", expiresAt,
  message: { seq, deliveryId: `delivery-${seq}`, threadId: "test", fromMemberId: "lead", fromAgentId: "lead-agent",
    toMemberId: `target-${seq}`, toAgentId: `agent-${seq}`, summary: "Test", body: "Body", timestamp: now - 1000 },
});
const outbox = (items: QueueItem[]): MessageOutbox => ({ items, save: async () => {} });

describe("TASK-051 provider queue", () => {
  it("queues a target that is running even when the provider is at the cap, and sends when idle", async () => {
    const one = item(1);
    const sessions = new Map([
      ["agent-1", { provider: "test", running: false, occupied: false }],
      ["slot-holder", { provider: "test", running: true, occupied: true }],
    ]);
    const sent: number[] = [];
    const delivery = { sessions, authorized: async () => true,
      send: async (value: QueueItem) => { sent.push(value.message.seq); }, settled: async () => sessions.get("agent-1") };
    await drainMessageOutbox(outbox([one]), { perProvider: { test: 1 } }, delivery, () => now);
    expect(sent).toEqual([]);
    expect(one.status).toBe("queued");
    sessions.set("slot-holder", { provider: "test", running: false, occupied: false });
    await drainMessageOutbox(outbox([one]), { perProvider: { test: 1 } }, delivery, () => now);
    expect(sent).toEqual([1]);
    expect(one.status).toBe("delivered");
  });

  it("sends to an already-running target without taking a new provider slot", async () => {
    const one = item(1);
    const sessions = new Map([
      ["agent-1", { provider: "test", running: true, occupied: true }],
      ["slot-holder", { provider: "test", running: true, occupied: true }],
    ]);
    const sent: number[] = [];
    await drainMessageOutbox(outbox([one]), { perProvider: { test: 1 } }, {
      sessions, authorized: async () => true, send: async value => { sent.push(value.message.seq); },
      settled: async () => sessions.get("agent-1"),
    }, () => now);
    expect(sent).toEqual([1]);
    expect(one.status).toBe("delivered");
    expect(sessions.get("agent-1")).toEqual({ provider: "test", running: true, occupied: true });
  });

  it("delivers FIFO under a cap and drains more after the cap rises", async () => {
    const items = [item(1), item(2), item(3)];
    const sessions = new Map(items.map((entry, index) => [`agent-${index + 1}`, { provider: "test", running: false, occupied: false }]));
    const sent: number[] = [];
    const policy: ConcurrencyPolicy = { perProvider: { test: 1 } };
    const delivery = { sessions, authorized: async () => true,
      send: async (value: QueueItem) => { sent.push(value.message.seq); sessions.set(value.message.toAgentId, { provider: "test", running: true, occupied: true }); },
      settled: async (value: QueueItem) => sessions.get(value.message.toAgentId) };
    await drainMessageOutbox(outbox(items), policy, delivery, () => now);
    expect(sent).toEqual([1]);
    sessions.set("agent-1", { provider: "test", running: false, occupied: false });
    await drainMessageOutbox(outbox(items), policy, delivery, () => now);
    expect(sent).toEqual([1, 2]);
    policy.perProvider.test = 3;
    sessions.set("agent-2", { provider: "test", running: false, occupied: false });
    await drainMessageOutbox(outbox(items), policy, delivery, () => now);
    expect(sent).toEqual([1, 2, 3]);
  });

  it("expires timed-out and inactive items once without sending", async () => {
    const timedOut = item(1, "test", now - 1);
    const inactive = item(2);
    const sent: number[] = [];
    const observeExpiry = vi.fn();
    await drainMessageOutbox(outbox([timedOut, inactive]), { perProvider: { test: 1 } }, {
      sessions: new Map([["agent-1", { provider: "test", running: false, occupied: false }], ["agent-2", { provider: "test", running: false, occupied: false }]]),
      capture: operation => operation === "expiry" ? observeExpiry : undefined,
      authorized: async value => value.message.seq !== 2,
      send: async value => { sent.push(value.message.seq); }, settled: async () => undefined,
    }, () => now);
    expect(sent).toEqual([]);
    expect(timedOut).toMatchObject({ status: "expired", expiryReason: "timeout" });
    expect(inactive).toMatchObject({ status: "expired", expiryReason: "inactive" });
    expect(observeExpiry.mock.calls.filter(([stage]) => stage === "expiry")).toEqual([
      ["expiry", "expired", expect.objectContaining({ native_alias: 1, trigger: "deadline" })],
      ["expiry", "expired", expect.objectContaining({ native_alias: 2, trigger: "authorization" })],
    ]);
  });

  it("captures deadline expiry when the outbox sweep finds a due item", async () => {
    const due = item(1, "test", now);
    const observe = vi.fn();
    await expireOverdueMessages(outbox([due]), now, () => observe);
    expect(observe).toHaveBeenNthCalledWith(1, "expiry", "expired",
      expect.objectContaining({ trigger: "deadline", now_ms: now, deadline_ms: now }));
    expect(observe).toHaveBeenNthCalledWith(2, "outcome", "expired", expect.objectContaining({ persisted: "written" }));
  });

  it("counts running sessions plus queued items and allows over-counting reservations", () => {
    const items = [item(1), item(2, "other")];
    const sessions = new Map([
      ["a", { provider: "test", running: true, occupied: true }],
      ["b", { provider: "test", running: false, occupied: false }],
      ["c", { provider: "other", running: false, occupied: false }],
    ]);
    expect(providerCounts(items, sessions, { perProvider: { test: 2, other: 1 } })).toEqual([
      { provider: "other", running: 0, queued: 1 },
      { provider: "test", running: 1, queued: 1 },
    ]);
  });

  it("wires expiry timelines, feed state, notification and sender notice", () => {
    const source = readFileSync(join(__dirname, "../server/team-messenger.ts"), "utf8");
    expect(source).toContain("takeExpiryNotices");
    expect(source).toContain("swarm-message-delivery");
    expect(source).toContain("timeline.append");
    expect(source).toContain("notify.send");
    expect(source).toContain("deliveryStatus");
    expect(source).toContain("expiryNotice");
  });

});
