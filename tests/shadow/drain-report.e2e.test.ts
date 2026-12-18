// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/shadow/drain-report.e2e.test.ts
import { realpath } from "node:fs/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { drainMessageOutbox, type QueueItem, type QueueSession } from "../../server/provider-queue";
import { shadowRuntime } from "../../server/shadow/runtime";
import { MEMBER_LABEL, TEAM_LABEL } from "../../shared/research-team";
import { KernelHarness, resolveExecutable } from "../kernel-client/e2e-harness";
import { shadowFixture, workspaceId } from "./passphrase-fixture";

const binary = resolveExecutable(process.env.SWARM_KERNEL_BIN);

it.skipIf(!binary || process.platform !== "linux")("a real kernel counts a message that the plugin kept back as incomplete, not as a difference", async () => {
  const x = await shadowFixture(process.env.SWARM_KERNEL_TEST_ROOT ?? "/tmp", 45_000);
  const kernel = new KernelHarness(binary!, x.paths.kernel, 45_000);
  onTestFinished(() => kernel.dispose(), 15_000);
  await kernel.prepare();
  const operator = await kernel.createOperator(), observer = await kernel.createObserver(operator);
  await kernel.start();
  await x.act({ action: "configure", path: binary! });
  await x.credentials(operator.token, observer.token);
  await x.act({ action: "enrol", workspaceId });
  await x.act({ action: "mode", workspaceId, mode: "shadow", host: "mixed", membersSandboxed: false });
  await x.act({ action: "apply", workspaceId });
  await x.settled({ baseline: true, window: true });

  const { agents, projects, root } = x.fixture, agent = (memberId: string) => agents.find(entry => entry.labels[MEMBER_LABEL] === memberId)!;
  const lead = agent("lead"), coder = agent("coder-a"), provider = coder.provider;
  const scope = { root: await realpath(root), projectId: projects[0]!.id, workspaceId, teamId: lead.labels[TEAM_LABEL]! };
  const observing = shadowRuntime(x.paseo)!.observer, send = vi.fn(async () => {});
  let seq = 0;
  /** One look at a queue with one message and a free slot. */
  const look = async (how: "normal" | "stopping" | "expired") => {
    const start = Date.now(), expiresAt = start + 60_000;
    let time = start;
    const item: QueueItem = { provider, status: "queued", expiresAt, message: { seq: ++seq, deliveryId: `teammsg:${scope.teamId}:${seq}:00000000`, threadId: "t",
      fromMemberId: "lead", toMemberId: "coder-a", fromAgentId: lead.id, toAgentId: coder.id, summary: "S", body: "B", timestamp: start } };
    const idle = (memberId: string): QueueSession => ({ provider, memberId, state: "idle", running: false, occupied: false });
    await drainMessageOutbox({ items: [item], save: async () => {} }, undefined, { send, stopping: () => how === "stopping",
      sessions: new Map([[lead.id, idle("lead")], [coder.id, idle("coder-a")]]),
      capture: operation => observing.attempt(scope, operation), occupancy: data => observing.fact(scope, "occupancy", data),
      authorized: async () => { if (how === "expired") time = expiresAt; return true; }, settled: async () => undefined }, () => time);
    return item.status;
  };
  expect([await look("normal"), await look("stopping"), await look("expired")]).toEqual(["delivered", "queued", "queued"]);
  expect(send).toHaveBeenCalledOnce();

  const { continuation } = await x.act({ action: "diagnostics", workspaceId });
  await vi.waitFor(async () => {
    const { report } = await x.diagnostics(continuation);
    const drain = report!.rows.find(row => row.operation === "drain" && row.stage === "drain")!;
    expect(drain.counts).toMatchObject({ match: 1, mismatch: 0, incomplete: 2, by_code: { plugin_stopping: 1, expired_during_check: 1 } });
  }, { timeout: 20_000, interval: 250 });
}, 90_000);
