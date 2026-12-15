import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { drainMessageOutbox, type QueueItem, type QueueSession } from "../../server/provider-queue";
import type { ControlStore, Enrolment } from "../../server/shadow/control-store";
import { KernelAccess } from "../../server/shadow/kernel";
import { ObserverQueue } from "../../server/shadow/observer";
import { createControlDirectories, shadowPaths } from "../../server/shadow/paths";
import { fakeKernel, nodeId, signedHello, suffix, swarmId, token } from "../kernel-client/fake-kernel";

it.skipIf(process.platform !== "linux")("records the real drain's cap partition and ordered occupancy facts over protocol 0.2", async () => {
  const paths = shadowPaths(await mkdtemp(join(tmpdir(), "swarm-drain-facts-")))!;
  const observer = `obs_${suffix}`, operator = `op_${suffix}`;
  const generation = randomUUID(), key = randomUUID(), windowId = `win_${suffix}`;
  const now = Date.now();
  const row = { key, projectId: "project", workspaceId: "workspace", teamId: "team", mode: "shadow",
    modeRevision: 1, baselineTrusted: true, baselineRevision: 1, window: { id: windowId, openedAt: now, controlRevision: 1 } } as Enrolment;
  const credentials = { generation, nodeId, operator, observer };
  const store = { paths, enrolled: () => row, enrolment: () => row,
    snapshot: () => ({ state: "ready", index: { credentials } }) } as unknown as ControlStore;
  type Wire = {
    observation_id: string; operation?: string; stage?: string; fact?: string;
    capture: { run_id: string; ordinal: number }; native?: { outcome: string };
    data: Record<string, string | number | boolean | undefined>;
  };
  const wire: Wire[] = [];
  const fake = await fakeKernel({
    discovery: { versions: ["0.1", "0.2"] },
    hello(frame, peer) { peer.reply({ id: frame.id, result: signedHello(frame.params as never, { version: "0.2" }) }); },
    auth(frame, peer) { peer.reply({ id: frame.id, result: { principal: { kind: "observer", id: observer, operator }, scopes: [swarmId] } }); },
    request(frame, peer) {
      const observations = frame.params.observations as Wire[];
      wire.push(...observations);
      peer.reply({ id: frame.id, result: { results: observations.map(({ observation_id }) => ({ observation_id, status: "recorded" })) } });
    },
  });
  const kernel = new KernelAccess(paths);
  const queue = new ObserverQueue(store, kernel);
  try {
    await createControlDirectories(paths);
    await writeFile(join(paths.kernel, "discovery.json"), JSON.stringify(fake.discovery), { mode: 0o600 });
    await writeFile(join(paths.credentials, `observer.${generation}`), token, { mode: 0o600 });
    const makeSession = (memberId: string, state: NonNullable<QueueSession["state"]>): QueueSession => ({
      provider: "test", memberId, state, running: state === "running" || state === "awaiting_permission", occupied: state !== "idle",
    });
    const itemFor = (seq: number, member = "target", status: QueueItem["status"] = "queued"): QueueItem => ({
      provider: "test", status, reserved: status === "sending", expiresAt: now + 60_000,
      message: { seq, deliveryId: `teammsg:team:${seq}:00000000`, threadId: "thread", fromMemberId: "sender", toMemberId: member,
        fromAgentId: "sender-session", toAgentId: `${member}-session`, summary: "Fixture", body: "Fixture", timestamp: now },
    });
    async function runPass(items: QueueItem[], target: NonNullable<QueueSession["state"]>, peer: NonNullable<QueueSession["state"]>, cap: number,
      onBackup?: { members: Set<string>; providers: Set<string> }) {
      const start = wire.length;
      const send = vi.fn(async () => {});
      await drainMessageOutbox({ items, save: async () => {} }, { perProvider: { test: cap } }, {
        sessions: new Map([["target-session", makeSession("target", target)], ["peer-session", makeSession("peer", peer)]]),
        capture: operation => queue.attempt(row, operation), occupancy: data => queue.fact(row, "occupancy", data),
        authorized: async () => true, send, settled: async () => undefined, onBackup,
      }, () => now);
      const last = items.at(-1)!;
      const finalStage = last.status === "delivered" ? "outcome" : "drain";
      await vi.waitFor(() => expect(wire.slice(start).some(frame => frame.data.delivery_ref === last.message.deliveryId &&
        frame.stage === finalStage)).toBe(true), { timeout: 5000 });
      return { captured: wire.slice(start), send };
    }
    const cases = [
      { name: "idle below cap", target: "idle", peer: "idle", prior: "queued", outcome: "allow", running: 0, reserved: 0 },
      { name: "idle at cap", target: "idle", peer: "awaiting_permission", prior: "queued", outcome: "queued", running: 1, reserved: 0 },
      { name: "running at cap", target: "running", peer: "idle", prior: "queued", outcome: "allow", running: 1, reserved: 0 },
      { name: "initializing at cap", target: "initializing", peer: "idle", prior: "queued", outcome: "queued", running: 1, reserved: 0 },
      { name: "sending retry holds slot", target: "idle", peer: "idle", prior: "sending", outcome: "allow", running: 0, reserved: 1 },
    ] as const;
    for (const [index, c] of cases.entries()) {
      const { captured, send } = await runPass([itemFor(index + 1, "target", c.prior)], c.target, c.peer, 1);
      const decision = captured.find(frame => frame.stage === "drain")!;
      expect(decision.data, c.name).toMatchObject({ prior_state: c.prior, running: c.running, reserved: c.reserved, cap: 1 });
      expect(decision.data).not.toHaveProperty("unavailable");
      const facts = captured.filter(frame => frame.fact === "occupancy");
      for (const fact of facts) {
        expect(fact.capture.run_id).toBe(decision.capture.run_id);
        expect(fact.capture.ordinal).toBeLessThan(decision.capture.ordinal);
      }
      expect(facts.find(fact => fact.data.member_id === "target")?.data).toMatchObject({ state: c.target, reserved: c.prior === "sending" });
      if (c.peer !== "idle") expect(facts.some(fact => fact.data.member_id === "peer" && fact.data.state === c.peer)).toBe(true);
      const target = facts.find(fact => fact.data.member_id === "target")!.data.state;
      const bypass = ["running", "awaiting_permission"].includes(String(target)) || decision.data.prior_state === "sending";
      const simulated = !bypass && Number(decision.data.running) + Number(decision.data.reserved) >= Number(decision.data.cap) ? "queued" : "allow";
      expect(decision.native?.outcome).toBe(simulated);
      expect(simulated).toBe(c.outcome);
      expect(send).toHaveBeenCalledTimes(c.outcome === "allow" ? 1 : 0);
    }

    const repeated = await runPass([itemFor(6), itemFor(7), itemFor(8)], "running", "initializing", 2);
    const facts = repeated.captured.filter(frame => frame.fact === "occupancy");
    const decisions = repeated.captured.filter(frame => frame.stage === "drain");
    expect(decisions).toHaveLength(3);
    expect(repeated.send).toHaveBeenCalledTimes(3);
    expect(facts.map(frame => frame.data)).toEqual([
      { member_id: "target", agent_ref: "target-session", state: "running", reserved: false },
      { member_id: "peer", agent_ref: "peer-session", state: "initializing", reserved: false },
      { member_id: "target", agent_ref: "target-session", state: "running", reserved: true },
    ]);
    expect(facts[1]!.capture.ordinal).toBeLessThan(decisions[0]!.capture.ordinal);
    expect(facts[2]!.capture.ordinal).toBeGreaterThan(decisions[0]!.capture.ordinal);
    expect(facts[2]!.capture.ordinal).toBeLessThan(decisions[1]!.capture.ordinal);

    const blocked = itemFor(9), running = itemFor(10, "peer");
    const bypass = await runPass([blocked, running], "idle", "running", 1);
    const [first, second] = bypass.captured.filter(frame => frame.stage === "drain");
    expect(first).toMatchObject({ native: { outcome: "queued" }, data: { position: 0, block: "cap" } });
    expect(second).toMatchObject({ native: { outcome: "allow" }, data: { position: 1, prior_state: "queued", running: 1, reserved: 0, cap: 1 } });
    expect(second?.data).not.toHaveProperty("unavailable");
    expect(bypass.send).toHaveBeenCalledExactlyOnceWith(running);

    // The kernel knows only the saved launch, so the report has to name the cause instead of a match.
    for (const [seq, onBackup, named] of [[11, { members: new Set(["target"]), providers: new Set(["other"]) }, true],
      [12, { members: new Set(["peer"]), providers: new Set(["test", "other"]) }, true], [13, { members: new Set(["peer"]), providers: new Set(["other"]) }, false]] as const) {
      const { captured, send } = await runPass([itemFor(seq)], "idle", "idle", 1, onBackup);
      const data = captured.find(frame => frame.stage === "drain")!.data as Record<string, unknown>;
      expect(data.unavailable).toEqual(named ? ["member_on_backup"] : undefined);
      expect(send).toHaveBeenCalledOnce();
    }
  } finally {
    await queue.close();
    kernel.close();
    await rm(paths.home, { recursive: true, force: true });
  }
}, 30_000);
