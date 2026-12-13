import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SessionReloads } from "../../server/primary/session-reload";
import { binary } from "./kernel-fixture";
import { losing, message, swarm } from "./run-fixture";

describe.skipIf(!binary)("the run to the kernel with the real kernel", { timeout: 60_000 }, () => {
  it("closes, asks for the passphrase, delivers what waits, and switches", async () => {
    const x = await swarm([message(1, "queued"), message(2, "sending"), message(3, "queued", { queue: "codex" })]);
    x.answers.set("native-3", { state: "not_attempted", evidence: "outbox_expired_inactive" });
    await expect(x.run()).resolves.toEqual({ state: "switched", messages: [
      { seq: 2, from: "lead", to: "worker", summary: "s", outcome: "uncertain" }, { seq: 3, from: "lead", to: "worker", summary: "s", outcome: "not_sent" }] });
    expect(x.steps.map(({ step }) => step)).toEqual(["closing", "approving", "moving", "moving", "finishing"]);
    expect(await x.mode()).toMatchObject({ authority: "kernel", mode_revision: 1 });
    const status = await x.operator.request("swarm.status", x.swarm);
    expect(status.members.map(({ member_id, session }) => [member_id, !!session])).toEqual([["lead", true], ["worker", true]]);
    expect(await x.open().fence.read()).toMatchObject({ phase: "stable", mode: "kernel_primary" });
    expect(await x.files()).toEqual([]);
    await expect(x.runFile()).rejects.toMatchObject({ code: "ENOENT" });
    expect((await new SessionReloads(x.open().fence).open(1)).map(({ agentId }) => agentId)).toEqual(["agent-lead", "agent-worker"]);
  });

  it("goes back to Paseo if the user cancels while the passphrase is missing", async () => {
    const x = await swarm();
    x.onApproval(() => x.cancel.abort());
    await expect(x.run()).resolves.toEqual({ state: "cancelled", reason: "cancelled" });
    expect(await x.mode()).toMatchObject({ authority: "native", mode_revision: 0 });
    expect((await x.mode()).transition).toBeUndefined();
    expect(x.protectedNow()).toBe(false);
    expect(await x.files()).toEqual([]);
  });

  it("goes back to Paseo if nobody approves in time, also when a restart happens after the limit", async () => {
    const x = await swarm();
    x.onApproval(() => x.stop.abort());
    await expect(x.run()).rejects.toMatchObject({ reason: "stopped" });
    expect(x.protectedNow()).toBe(true);
    // The request stays and proves that the kernel has nothing.
    expect(await x.files()).toHaveLength(1);
    const file = join(x.open().fence.directory, "switch-run.json");
    await writeFile(file, JSON.stringify({ ...await x.runFile(), approveBefore: Date.now() }), { mode: 0o600 });
    const approval = vi.fn();
    x.onApproval(approval);
    await expect(x.run({ resume: true, stop: new AbortController().signal })).resolves.toEqual({ state: "cancelled", reason: "expired" });
    expect(approval).not.toHaveBeenCalled();
    expect(x.protectedNow()).toBe(false);
    expect(await x.files()).toEqual([]);
  });

  it("asks again after a restart within the limit, for the same request", async () => {
    const x = await swarm();
    x.onApproval(() => x.stop.abort());
    await expect(x.run()).rejects.toMatchObject({ reason: "stopped" });
    const before = await x.runFile();
    x.onApproval(x.approve);
    await expect(x.run({ resume: true, stop: new AbortController().signal })).resolves.toMatchObject({ state: "switched" });
    expect(x.host.freeze).toHaveBeenCalledOnce();
    const approving = x.steps.filter(step => step.step === "approving");
    expect(approving).toHaveLength(2);
    expect(approving[1]!.expiresAt).toBeLessThanOrEqual(before.approveBefore);
  });

  it("does not start a switch by itself if a crash came right after the protection", async () => {
    const x = await swarm();
    await expect(x.run({ resume: true })).resolves.toEqual({ state: "cancelled", reason: "switch_interrupted" });
    expect(x.host.freeze).not.toHaveBeenCalled();
    expect(x.protectedNow()).toBe(false);
  });

  it.each([["swarm.mode.begin", false], ["swarm.mode.settle", false], ["swarm.mode.settle", true], ["swarm.mode.commit", false], ["swarm.mode.commit", true]] as const)(
    "continues after a lost answer to %s (request lost: %s), and sends nothing twice", async (method, before) => {
      const x = await swarm([message(1, "queued")]);
      const connection = losing(x.operator, method, before);
      await expect(x.run({ connection })).rejects.toMatchObject({ code: "kernel_unavailable" });
      expect(x.protectedNow()).toBe(true);
      await expect(x.run({ resume: true })).resolves.toEqual({ state: "switched", messages: [] });
      expect(x.adapter.execute).toHaveBeenCalledOnce();
      expect(x.host.freeze).toHaveBeenCalledOnce();
      expect(await x.mode()).toMatchObject({ authority: "kernel", mode_revision: 1 });
    });

  it("finishes after a crash between the commit and the native records", async () => {
    const x = await swarm([message(1, "queued")]);
    x.host.close.mockRejectedValueOnce(new Error("disk full"));
    await expect(x.run()).rejects.toThrow("disk full");
    expect(await x.open().fence.read()).toMatchObject({ phase: "reconciling" });
    x.cancel.abort();
    await expect(x.run({ resume: true })).resolves.toMatchObject({ state: "switched" });
    expect(x.host.close).toHaveBeenCalledTimes(2);
  });

  it("cancels an open transition during the delivery, and keeps what was not sent for Paseo", async () => {
    const x = await swarm([message(1, "queued"), message(2, "queued")]);
    x.adapter.execute.mockImplementation(async () => { x.cancel.abort(); return { state: "waiting" as never, evidence: "outbox_not_sent" }; });
    await expect(x.run()).resolves.toEqual({ state: "cancelled", reason: "cancelled" });
    expect((await x.mode())).toMatchObject({ authority: "native", mode_revision: 0 });
    expect((await x.mode()).transition).toBeUndefined();
    expect(x.host.close).not.toHaveBeenCalled();
    expect(x.protectedNow()).toBe(false);
  });

  it("continues with the cancellation if the kernel did not answer it", async () => {
    const x = await swarm([message(1, "queued")]);
    x.adapter.execute.mockImplementation(async () => { x.cancel.abort(); return { state: "waiting" as never, evidence: "outbox_not_sent" }; });
    await expect(x.run({ connection: losing(x.operator, "swarm.mode.abort") })).rejects.toMatchObject({ code: "kernel_unavailable" });
    expect((await x.runFile()).ending).toBe("cancelled");
    await expect(x.run({ resume: true, cancel: new AbortController().signal })).resolves.toEqual({ state: "cancelled", reason: "cancelled" });
    expect(x.protectedNow()).toBe(false);
  });

  it("reports every reason that begin finds, and goes back to Paseo", async () => {
    const x = await swarm();
    x.enrolment.ports.review.mockResolvedValue([{ reason: "comparison_unconfirmed" }, { reason: "member_without_parent", members: ["worker"] }]);
    await expect(x.run()).resolves.toEqual({ state: "cancelled", reason: "comparison_unconfirmed",
      reasons: [{ reason: "comparison_unconfirmed" }, { reason: "member_without_parent", members: ["worker"] }] });
    expect(x.protectedNow()).toBe(false);
  });

  it("does not begin without a working Driver, or with another one than approved", async () => {
    const x = await swarm();
    x.driver.mockResolvedValueOnce(x.driverId).mockResolvedValueOnce(x.driverId).mockResolvedValue(`drv_${"0".repeat(26)}`);
    await expect(x.run()).resolves.toEqual({ state: "cancelled", reason: "driver_changed" });
    expect((await x.mode()).transition).toBeUndefined();
  });
});
