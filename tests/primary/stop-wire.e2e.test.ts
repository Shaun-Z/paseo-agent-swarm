// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/stop-wire.e2e.test.ts
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EffectGate } from "../../server/primary/effect-gate";
import { generatedSessions } from "../../server/primary/generated-sessions";
import { ManagedPrimary } from "../../server/primary/managed";
import { operatorPtySkipReason } from "../kernel-client/operator-pty";
import { binary, digest } from "./kernel-fixture";
import { askAsOperator } from "../../server/primary/kernel-stop";
import { StopClicks } from "../../server/primary/stop-click";
import { stopDuringSwitch } from "../../server/primary/switch-stop";
import { KernelClientError, type KernelV03Connection } from "../../server/kernel-client";
import { commitCutover, cutover, drain, settleCutover, spawning, spawningSource, startDrain } from "./switched-fixture";

const withHelper: typeof spawning = { ...spawning,
  members: [...spawning.members, { member_id: "helper", role_id: "member", provider: "claude", parent_member_id: "lead" }] };

const all = { scope: "stop_all" } as const;
const helper = { member_id: "helper", reason: "stop_all" };
/** What a freshly started plugin does with a click, or with the saved one. */
function stopper(x: Pick<Awaited<ReturnType<typeof settleCutover>>, "open" | "operator">) {
  const { fence, planner } = x.open();
  const clicks = new StopClicks(fence, () => {});
  const run = async (connection = x.operator, resume = false) => stopDuringSwitch({ fence, planner, clicks, connect: async () => connection,
    log: () => {}, limitMs: 2_000 }, all, resume ? await clicks.read() : undefined);
  return { fence, planner, clicks, run };
}
/** The kernel carries out `method`, and its answer never arrives. */
const losing = (connection: KernelV03Connection, method: string) => new Proxy(connection, { get(target, name) {
  if (name !== "request") return Reflect.get(target, name, target);
  return async (called: string, params: never) => {
    const result = await target.request(called as never, params);
    if (called === method) throw new KernelClientError("request_timeout", "fixture");
    return result;
  };
} });

describe.skipIf(!binary || !!operatorPtySkipReason)("Stop All around a switch, with the real kernel", { timeout: 120_000 }, () => {
  it("finishes a switch after a Stop All that came between its commit and its finish", async () => {
    const { committed, ...x } = await commitCutover(spawningSource, withHelper);
    const { fence } = x.open();
    const managed = new ManagedPrimary(fence, new EffectGate(), x.enrolment.ports);
    const before = await x.operator.request("swarm.mode.get", x.swarm);
    await expect(managed.stop(x.operator, { scope: "stop_all" }, "stop-in-the-gap")).resolves.toMatchObject({
      terminated: [{ member_id: "helper", reason: "stop_all" }], running: [{ memberId: "helper", agentId: "agent-helper" }] });
    const after = await x.operator.request("swarm.mode.get", x.swarm);
    // Both revisions moved, and the digest of the definition did not.
    expect([after.policy_revision, after.lineage_revision]).toEqual([before.policy_revision + 1, before.lineage_revision + 1]);

    // A restarted plugin continues the saved switch.
    const { fence: restarted, planner } = x.open();
    await expect(planner.recover(x.operator)).resolves.toEqual({ state: "reconciling", record: committed });
    await expect(planner.finish(x.operator, committed.revision, async () => true)).resolves.toMatchObject({ phase: "stable", mode: "kernel_primary",
      revisions: { policy: after.policy_revision, lineage: after.lineage_revision } });
    // Without a generation the next hand-back treats the session as ended, so its mirror archives it.
    await expect(generatedSessions(restarted)).resolves.toEqual([{ memberId: "helper", agentId: "agent-helper" }]);
    // The Swarm is not closed: a hand-back can begin.
    await expect(drain(x, 1_000)).resolves.toMatchObject({ settling: { phase: "settling" } });
  });

  it.each([false, true])("cancels an open switch, with the abort reply lost: %s", async lost => {
    const { commit, ...x } = await settleCutover(spawningSource, withHelper);
    const stop = stopper(x);
    await expect(stop.run(lost ? losing(x.operator, "swarm.mode.abort") : x.operator)).resolves.toEqual({ state: "native" });
    const { record } = await x.operator.request("swarm.mode.get", x.swarm);
    expect(record).toMatchObject({ authority: "native" });
    expect(record).not.toHaveProperty("transition");
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
    // The host's own record is enough to see that the saved click still belongs here.
    const click = (await stop.clicks.read())!;
    expect(click.waitsFor).toMatchObject({ kind: "switch", operationId: commit.operation_id, modeRevision: record.mode_revision });
    await expect(stop.fence.inspect()).resolves.toMatchObject({ phase: "stable", revisions: { mode: click.waitsFor.modeRevision } });
  });

  it("stops in the kernel after a lost commit reply, and the switch can still be finished", async () => {
    const { settled, commit, ...x } = await settleCutover(spawningSource, withHelper);
    await expect(x.open().planner.commit(losing(x.operator, "swarm.mode.commit"), settled.revision, commit)).rejects.toMatchObject({ code: "request_timeout" });
    const stop = stopper(x);
    await expect(stop.fence.inspect()).resolves.toMatchObject({ phase: "awaiting_receipt" });
    await expect(stop.run()).resolves.toMatchObject({ state: "stopped", sessionsEnd: "switch", result: { terminated: [helper] } });
    await expect(stop.run()).resolves.toMatchObject({ state: "stopped", result: { terminated: [] } });
    const { planner } = x.open();
    const recovered = await planner.recover(x.operator);
    if (recovered.state !== "reconciling") throw new Error(`Recovery ended ${recovered.state}.`);
    await expect(planner.finish(x.operator, recovered.record.revision, async () => true)).resolves.toMatchObject({ phase: "stable", mode: "kernel_primary" });
  });

  it("continues with the saved click after a crash, and repeats its one operation", async () => {
    const { settled, commit, ...x } = await settleCutover(spawningSource, withHelper);
    const before = stopper(x);
    const { click } = await before.clicks.save({ kind: "switch", operationId: commit.operation_id,
      modeRevision: (await x.operator.request("swarm.mode.get", x.swarm)).record.mode_revision });
    await x.open().planner.commit(x.operator, settled.revision, commit);
    const after = stopper(x);
    await expect(after.run(x.operator, true)).resolves.toMatchObject({ state: "stopped", result: { terminated: [helper] } });
    await expect(after.clicks.read()).resolves.toBeUndefined();
    const revision = (await x.operator.request("swarm.mode.get", x.swarm)).lineage_revision;
    // As after a crash between the kernel's answer and the removal of the click: the first result again, and no second operation.
    await expect(askAsOperator(after.fence, async () => x.operator, all, 2_000)(`stop:${click.clickId}`)).resolves.toMatchObject({ terminated: [helper] });
    expect((await x.operator.request("swarm.mode.get", x.swarm)).lineage_revision).toBe(revision);
  });

  it("stops in the kernel during a drain, and waits for Paseo after the hand-back has committed", async () => {
    const x = await cutover(spawningSource, withHelper);
    const { revision, commit, expected } = await startDrain(x, 1_000);
    await expect(stopper(x).run()).resolves.toMatchObject({ state: "stopped", sessionsEnd: "handback", result: { terminated: [helper] } });

    const { planner } = x.open();
    const settling = await planner.prepareHandback(x.operator, revision, digest);
    await expect(planner.commit(losing(x.operator, "swarm.mode.commit"), settling.revision, commit)).rejects.toMatchObject({ code: "request_timeout" });
    const stop = stopper(x);
    await expect(stop.run()).resolves.toEqual({ state: "after_handback" });
    const click = (await stop.clicks.read())!;
    expect(click.waitsFor).toMatchObject({ kind: "handback", modeRevision: expected.mode + 1 });

    // A crash comes before `finish`. The restarted plugin keeps waiting, with the same click.
    const recovered = await x.open().planner.recover(x.operator);
    if (recovered.state !== "reconciling") throw new Error(`Recovery ended ${recovered.state}.`);
    await expect(stopper(x).run(x.operator, true)).resolves.toEqual({ state: "after_handback" });
    await expect(stopper(x).run()).resolves.toEqual({ state: "after_handback" });
    await expect(stop.clicks.read()).resolves.toEqual(click);
    await expect(x.open().planner.finish(x.operator, recovered.record.revision, async () => true)).resolves.toMatchObject({ phase: "stable",
      revisions: { mode: click.waitsFor.modeRevision } });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  });

  it("refuses to finish when the definition of the switch is not the one in the kernel", async () => {
    const { committed, ...x } = await commitCutover(spawningSource, withHelper);
    const { fence, planner } = x.open();
    await new ManagedPrimary(fence, new EffectGate(), x.enrolment.ports).stop(x.operator, { scope: "stop_all" }, "stop-in-the-gap");
    for (const name of await readdir(fence.directory)) if (name.startsWith("definition-copy-")) await rm(join(fence.directory, name));
    await expect(planner.finish(x.operator, committed.revision, async () => true)).rejects.toMatchObject({ reason: "policy_changed" });
  });
});
