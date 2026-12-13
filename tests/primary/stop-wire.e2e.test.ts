// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/stop-wire.e2e.test.ts
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EffectGate } from "../../server/primary/effect-gate";
import { generatedSessions } from "../../server/primary/generated-sessions";
import { ManagedPrimary } from "../../server/primary/managed";
import { operatorPtySkipReason } from "../kernel-client/operator-pty";
import { binary } from "./kernel-fixture";
import { commitCutover, drain, spawning, spawningSource } from "./switched-fixture";

const withHelper: typeof spawning = { ...spawning,
  members: [...spawning.members, { member_id: "helper", role_id: "member", provider: "claude", parent_member_id: "lead" }] };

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

  it("refuses to finish when the definition of the switch is not the one in the kernel", async () => {
    const { committed, ...x } = await commitCutover(spawningSource, withHelper);
    const { fence, planner } = x.open();
    await new ManagedPrimary(fence, new EffectGate(), x.enrolment.ports).stop(x.operator, { scope: "stop_all" }, "stop-in-the-gap");
    for (const name of await readdir(fence.directory)) if (name.startsWith("definition-copy-")) await rm(join(fence.directory, name));
    await expect(planner.finish(x.operator, committed.revision, async () => true)).rejects.toMatchObject({ reason: "policy_changed" });
  });
});
