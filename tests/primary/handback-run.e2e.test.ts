import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError, type KernelV03Connection } from "../../server/kernel-client";
import { AttachmentManager } from "../../server/primary/attachment";
import type { DrainHost } from "../../server/primary/drain";
import { downgradeCommands } from "../../server/primary/downgrade-commands";
import { EffectGate } from "../../server/primary/effect-gate";
import { contentDigest } from "../../server/primary/content-bundles";
import { approveHandback, finishOffline, handBack, settleAuthority, type HandbackRunInput } from "../../server/primary/handback-run";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { ManagedPrimary } from "../../server/primary/managed";
import { kernelCommand, OfflineKernel } from "../../server/primary/offline-kernel";
import type { SwitchStep } from "../../server/primary/switch-run";
import { PrimaryTransition } from "../../server/primary/transition";
import { shadowPaths } from "../../server/shadow/paths";
import { createServerFixture } from "../fixtures/team-server";
import { runKernelPty } from "../kernel-client/operator-pty";
import { binary, policy, approve } from "./kernel-fixture";
import { losing, swarm } from "./run-fixture";
import { adopt, drainHost } from "./switched-fixture";

type Approved = Extract<Awaited<ReturnType<typeof approveHandback>>, { format: 1 }>;

/** A Swarm that the real run has switched to the kernel. `queue` leaves messages for `worker`, and the Driver is gone again. */
async function switched() {
  const x = await swarm();
  await expect(x.run()).resolves.toMatchObject({ state: "switched" });
  return harness(x);
}

async function harness(x: Awaited<ReturnType<typeof swarm>>) {
  await initializeWorkerGenerations(x.root, x.scope.installation);
  const worker = (await WorkerGeneration.start(x.root, x.enrolment.control()))!;
  let operator = x.operator, openDriver = x.openDriver, passphrase = x.passphrase, driverId = x.driverId;
  const steps: SwitchStep[] = [];
  let cancel = new AbortController(), sent = 0;
  const stop = new AbortController();
  const session = async (memberId: string) => (await operator.request("swarm.status", x.swarm)).members.find(item => item.member_id === memberId)!.session!;
  const queue = async (count: number) => {
    const client = openDriver();
    const attachment = await new AttachmentManager(worker, x.scope.nodeId, () => client.openV03())
      .attach(x.swarm.swarm_id, (await operator.request("swarm.mode.get", x.swarm)).record.mode_revision);
    const from = await session("lead");
    for (let index = 0; index < count; index++) await attachment.request("message.send", { ...x.swarm, from, to: "worker",
      idempotency_key: `queued-${++sent}`, thread_id: "t", summary: `m${sent}`, body: "Disposable fixture message" });
    client.close();
  };
  const send = vi.fn<DrainHost["messages"]["send"]>(async () => ({ kind: "handed_off", evidence: "fixture-accepted" }));
  const approveCommand = async (command: string) => {
    const request = /--request '([^']+)'/.exec(command)![1]!;
    await runKernelPty(x.binary, x.home, ["operator", "approve", "--request", request, "--ttl-seconds", "300"], ["Passphrase: "], passphrase);
  };
  let onApproval: (command: string) => unknown = approveCommand;
  /** New objects for each call, as after a restart of the plugin. */
  const input = (connection: KernelV03Connection) => {
    const { fence } = x.open();
    const managed = new ManagedPrimary(fence, new EffectGate(Date.now, worker), x.enrolment.ports);
    return { managed, fence, planner: managed.transition, connection, workerRef: "worker:1", cancel: cancel.signal, stop: stop.signal,
      approvals: { directory: x.approvals, kernelHome: x.home, binary: x.binary },
      progress: (step: SwitchStep) => { steps.push(step); if (step.step === "approving") void onApproval(step.command); } };
  };
  const approval = (connection = operator) => approveHandback({ ...input(connection), driver: async () => driverId, nativeMode: "shadow" });
  const approved = async () => {
    const run = await approval();
    if ("cancelled" in run) throw new Error(`The fixture was not approved: ${run.cancelled}.`);
    return run;
  };
  const back = async (run?: Approved, connection = operator, patch: Partial<HandbackRunInput> = {}) => {
    const { managed, ...rest } = input(connection);
    return handBack({ ...rest, run, drain: async revision =>
      managed.drain(connection, openDriver(), worker, revision, drainHost(await session("worker"), send), cancel.signal), ...patch });
  };
  const settle = (connection = operator) => settleAuthority(input(connection), x.host);
  /** The plugin protects the row before every switch. */
  const again = () => {
    x.enrolment.edit(row => { row.primaryFence = true; row.modeRevision++; });
    return x.run({ connection: operator });
  };
  const local = () => x.open().fence.read();
  const runFiles = async () => (await readdir(x.open().fence.directory)).filter(name => name.endsWith("-run.json"));
  return { ...x, worker, steps, queue, send, approval, approved, back, settle, again, local, runFiles, approveCommand, session,
    newCancel: () => { cancel = new AbortController(); }, giveUp: () => cancel.abort(),
    onApproval: (next: typeof onApproval) => { onApproval = next; },
    now: () => operator,
    use(next: { operator: KernelV03Connection; openDriver: typeof openDriver; passphrase: string; driverId: string }) {
      ({ operator, openDriver, passphrase, driverId } = next);
    } };
}

describe.skipIf(!binary)("the run back to Paseo with the real kernel", { timeout: 90_000 }, () => {
  it("keeps the kernel in charge until the approval, delivers what waits, and gives the Swarm back", async () => {
    const x = await switched();
    await x.queue(2);
    let during: unknown;
    x.onApproval(async command => {
      during = [(await x.local()).phase, (await x.mode()).transition, x.enrolment.ports.mirror.check.mock.calls.length];
      await x.approveCommand(command);
    });
    const run = await x.approved();
    expect(during).toEqual(["stable", undefined, 1]);
    expect(await x.runFiles()).toEqual([]);
    await expect(x.back(run)).resolves.toMatchObject({ state: "returned", handback: { id: expect.stringMatching(/^hbk_/), digest: expect.any(String) } });
    expect(x.steps.map(({ step }) => step)).toEqual(["checking", "approving", "draining", "moving", "finishing"]);
    expect(x.send).toHaveBeenCalledTimes(2);
    expect(await x.mode()).toMatchObject({ authority: "native", native_mode: "shadow", mode_revision: 2 });
    expect(await x.local()).toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.protectedNow()).toBe(false);
    expect(x.enrolment.ports.mirror.apply).toHaveBeenCalledOnce();
    expect([await x.files(), await x.runFiles()]).toEqual([[], []]);
  });

  it("switches a second time, and gives the Swarm back a second time", async () => {
    const x = await switched();
    await expect(x.back(await x.approved())).resolves.toMatchObject({ state: "returned" });
    await expect(x.again()).resolves.toMatchObject({ state: "switched" });
    expect(await x.mode()).toMatchObject({ authority: "kernel", mode_revision: 3 });
    await x.queue(1);
    await expect(x.back(await x.approved())).resolves.toMatchObject({ state: "returned" });
    expect(x.send).toHaveBeenCalledOnce();
    expect(await x.mode()).toMatchObject({ authority: "native", mode_revision: 4 });
    expect(x.protectedNow()).toBe(false);
  });

  it("changes nothing if the user cancels before the approval, or if the kernel's state changes meanwhile", async () => {
    const x = await switched();
    x.onApproval(() => x.giveUp());
    await expect(x.approval()).resolves.toEqual({ cancelled: "cancelled" });
    x.newCancel();
    x.onApproval(x.approveCommand);
    const run = await x.approved();
    // Another connection of the Driver raises the epoch that the human approved.
    await x.queue(1);
    await expect(x.back(run)).resolves.toEqual({ state: "cancelled", reason: "authority_changed" });
    expect((await x.mode()).transition).toBeUndefined();
    expect(await x.local()).toMatchObject({ phase: "stable", mode: "kernel_primary" });
    expect(x.protectedNow()).toBe(true);
    expect([await x.files(), await x.runFiles()]).toEqual([[], []]);
  });

  it.each([["swarm.mode.begin", false], ["swarm.mode.commit", false], ["swarm.mode.commit", true], ["swarm.handback.consume", false], ["swarm.handback.consume", true]] as const)(
    "continues after a lost answer to %s (request lost: %s), and sends nothing twice", async (method, before) => {
      const x = await switched();
      await x.queue(1);
      await expect(x.back(await x.approved(), losing(x.now(), method, before))).rejects.toMatchObject({ code: "kernel_unavailable" });
      expect(x.protectedNow()).toBe(true);
      await expect(x.back()).resolves.toMatchObject({ state: "returned", handback: { id: expect.any(String) } });
      expect(x.send).toHaveBeenCalledOnce();
      expect(await x.mode()).toMatchObject({ authority: "native", mode_revision: 2 });
      expect(x.protectedNow()).toBe(false);
    });

  it("finishes after the native side refused the mirror, and asks for no second approval", async () => {
    const x = await switched();
    x.enrolment.ports.mirror.apply.mockRejectedValueOnce(new Error("disk full"));
    await expect(x.back(await x.approved())).rejects.toThrow("disk full");
    expect(await x.local()).toMatchObject({ phase: "reconciling" });
    // It has changed hands, so a cancellation comes too late.
    x.giveUp();
    await expect(x.back()).resolves.toMatchObject({ state: "returned" });
    expect(x.steps.filter(({ step }) => step === "approving")).toHaveLength(1);
  });

  it("gives the kernel the Swarm again if the user cancels during the drain", async () => {
    const x = await switched();
    await x.queue(2);
    x.send.mockImplementationOnce(async () => { x.giveUp(); return { kind: "handed_off", evidence: "fixture-accepted" }; });
    await expect(x.back(await x.approved())).resolves.toEqual({ state: "cancelled", reason: "cancelled" });
    expect(x.send).toHaveBeenCalledOnce();
    expect((await x.mode())).toMatchObject({ authority: "kernel", mode_revision: 1 });
    expect((await x.mode()).transition).toBeUndefined();
    expect(await x.local()).toMatchObject({ phase: "stable", mode: "kernel_primary" });
    // The message that is left goes with the next one.
    x.newCancel();
    await expect(x.back(await x.approved())).resolves.toMatchObject({ state: "returned" });
    expect(x.send).toHaveBeenCalledTimes(2);
  });

  it.each(["connected", "unavailable"] as const)("waits only 5 seconds if another Driver owns every session, with the new one %s", async driver => {
    const x = await switched();
    await x.queue(1);
    const requested = async () => {
      let found = 0;
      x.onApproval(async command => {
        found = JSON.parse(await readFile(/--request '([^']+)'/.exec(command)![1]!, "utf8")).params.drain_timeout_ms;
        x.giveUp();
      });
      await x.approval();
      x.newCancel();
      return found;
    };
    expect(await requested()).toBe(60_000);
    const { next } = await adopt(x.fixture);
    x.use(next);
    expect(await requested()).toBe(5_000);

    // The new Operator goes on. No Driver can deliver the message, so it is listed and never sent.
    x.onApproval(x.approveCommand);
    expect(await x.settle()).toMatchObject({ phase: "stable", mode: "kernel_primary" });
    const started = Date.now();
    const without = { drain: async () => { throw new KernelClientError("kernel_unavailable", "The fixture has no Driver."); } };
    await expect(x.back(await x.approved(), x.now(), driver === "unavailable" ? without : {})).resolves.toMatchObject({ state: "returned" });
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(x.send).not.toHaveBeenCalled();
    const [, , record] = x.enrolment.ports.mirror.apply.mock.calls.at(-1) as unknown as [unknown, unknown, { handback: { deliveries: { state: object }[] } }];
    expect(record.handback.deliveries.map(item => item.state)).toEqual([{ before: "queued", after: "expired" }]);
  });

  /** Run a command as the panel shows it, with the passphrase on a real terminal. */
  async function terminal(x: Awaited<ReturnType<typeof switched>>, command: string, passphrase: boolean) {
    const script = join(x.home, `command-${randomUUID()}.sh`);
    await writeFile(script, `#!/bin/sh\n${command}\n`, { mode: 0o700 });
    await runKernelPty(script, x.home, [], passphrase ? ["Passphrase: "] : [], x.passphrase);
  }

  /** What the human does in the terminal while the kernel is stopped. */
  async function downgrade(x: Awaited<ReturnType<typeof switched>>, stale = false, start = true) {
    const place = { kernelHome: x.home, binary: x.binary };
    const commands = await downgradeCommands(x.open().fence, place, { nativeMode: "shadow" });
    const restart = async () => {
      await x.kernel.start();
      x.use({ operator: await x.openOperator(), openDriver: x.openDriver, passphrase: x.passphrase, driverId: x.driverId });
    };
    await x.kernel.stop();
    await terminal(x, commands.prepare, false);
    if (stale) {
      // The kernel ran once more, and a Driver connected. The request names revisions of before.
      await restart();
      await x.queue(1);
      await x.kernel.stop();
      await expect(terminal(x, commands.downgrade, true)).rejects.toThrow("did not reach a secret prompt");
      await expect(terminal(x, commands.prepare, false)).rejects.toThrow("rejected");
      const again = await downgradeCommands(x.open().fence, place, { prepareAgain: true });
      expect(again).toMatchObject({ operationId: commands.operationId, attempt: 2 });
      await terminal(x, again.prepare, false);
      await terminal(x, again.downgrade, true);
    } else await terminal(x, commands.downgrade, true);
    if (start) await restart();
    return restart;
  }

  /** The plugin after a restart, with the real binary and no connection. `onCommand` sees each command before it starts. */
  async function offline(x: Awaited<ReturnType<typeof switched>>, onCommand: (command: string, stop: AbortController) => unknown = () => {}) {
    const f = await createServerFixture();
    onTestFinished(f.cleanup);
    const directory = await realpath(await mkdtemp(join(tmpdir(), "offline-run-")));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const paths = { ...shadowPaths(directory)!, kernel: x.home };
    for (const path of [paths.plugin, paths.control]) await mkdir(path, { recursive: true, mode: 0o700 });
    // The plugin accepts no binary in a directory that others can write.
    const path = join(directory, "swarm-kernel"), bytes = await readFile(x.binary);
    await writeFile(path, bytes, { mode: 0o700 });
    const { fence } = x.open();
    const stop = new AbortController();
    const kernel = new OfflineKernel(fence.scope, x.operatorId, { signal: stop.signal, binary: path,
      run: kernelCommand(paths, f.ctx.paseo, { path, sha256: createHash("sha256").update(bytes).digest("hex") }),
      progress: command => { onCommand(command, stop); } });
    return finishOffline({ fence, kernel, planner: new PrimaryTransition(fence, new EffectGate(), () => true, x.enrolment.ports), progress: () => {} });
  }

  it("finishes a downgrade without any kernel, and the kernel agrees when one runs again", async () => {
    const x = await switched();
    await x.queue(1);
    await expect(offline(x)).rejects.toMatchObject({ reason: "kernel_running", message: "The kernel or another command uses the ledger. Try again." });
    await x.kernel.stop();
    await expect(offline(x)).rejects.toMatchObject({ reason: "downgrade_required" });
    const restart = await downgrade(x, false, false);
    await expect(offline(x)).resolves.toMatchObject({ state: "returned", handback: { id: expect.any(String) } });
    expect(await x.local()).toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.protectedNow()).toBe(false);
    expect(x.send).not.toHaveBeenCalled();
    const [, , record] = x.enrolment.ports.mirror.apply.mock.calls.at(-1) as unknown as [unknown, unknown, { handback: { deliveries: object[] } }];
    expect(record.handback.deliveries).toHaveLength(1);
    await restart();
    expect(x.enrolment.row()).toMatchObject({ baselineTrusted: false, baselineRevision: (await x.now().request("swarm.mode.get", x.swarm)).policy_revision });
    expect((await x.now().request("swarm.mode.get", x.swarm)).record).toMatchObject({ authority: "native", mode_revision: (await x.local()).revisions.mode });
    await expect(x.again()).resolves.toMatchObject({ state: "switched" });
  });

  it("takes over the ledger's policy revision without any kernel, also if the policy changed after the switch", async () => {
    const x = await switched();
    const { policy_revision } = await x.now().request("swarm.mode.get", x.swarm);
    const changed = { ...x.swarm, operation_id: "changed-policy", expected_revision: policy_revision, policy, digest: contentDigest("another definition"), plan: [] };
    await approve(x.fixture, "policy.commit", changed, x.passphrase);
    await x.now().request("policy.commit", changed);
    const restart = await downgrade(x, false, false);
    await expect(offline(x)).resolves.toMatchObject({ state: "returned" });
    expect(x.enrolment.row()).toMatchObject({ baselineTrusted: false, baselineRevision: policy_revision + 1 });
    await restart();
    expect(await x.now().request("swarm.mode.get", x.swarm)).toMatchObject({ policy_revision: policy_revision + 1 });
  });

  it.each([0, 5, 20, 60])("finishes after the consume was killed %d ms after its start", async delay => {
    const x = await switched();
    await x.kernel.stop();
    await downgrade(x, false, false);
    const first = await offline(x, (command, stop) => {
      if (command === "swarm receipt consume") setTimeout(() => stop.abort(), delay);
    }).catch(error => error);
    // With a long delay the command can be faster, and then a later step stops or nothing does.
    if (first instanceof Error) {
      expect(await x.local()).toMatchObject({ mode: "kernel_primary" });
      await expect(offline(x)).resolves.toMatchObject({ state: "returned" });
    }
    expect(await x.local()).toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.protectedNow()).toBe(false);
  });

  it.each(["before a hand-back", "during the drain", "after a lost commit"] as const)("finishes a downgrade in the terminal %s", async when => {
    const x = await switched();
    await x.queue(1);
    if (when !== "before a hand-back") {
      const method = when === "during the drain" ? "swarm.mode.begin" : "swarm.mode.commit";
      await expect(x.back(await x.approved(), losing(x.now(), method, when === "after a lost commit"))).rejects.toMatchObject({ code: "kernel_unavailable" });
    }
    await downgrade(x, when === "before a hand-back");
    expect(await x.settle()).toMatchObject({ phase: "reconciling", receipt: { offline: { handbackId: expect.any(String) } } });
    await expect(x.back()).resolves.toMatchObject({ state: "returned", handback: { id: expect.any(String) } });
    expect(x.send).toHaveBeenCalledTimes(when === "after a lost commit" ? 1 : 0);
    expect(await x.local()).toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.protectedNow()).toBe(false);
    // A repeat finds nothing that it could change.
    await expect(x.back()).rejects.toBeDefined();
    await expect(x.again()).resolves.toMatchObject({ state: "switched" });
  });

  it("gets out of a switch that a foreign policy stopped, after a downgrade in the terminal", async () => {
    const x = await swarm();
    x.host.close.mockRejectedValueOnce(new Error("The fixture stops before the native records."));
    await expect(x.run()).rejects.toThrow("The fixture stops");
    const { policy_revision } = await x.operator.request("swarm.mode.get", x.swarm);
    const foreign = { ...x.swarm, operation_id: "foreign-policy", expected_revision: policy_revision, policy, digest: contentDigest("another definition"), plan: [] };
    await approve(x.fixture, "policy.commit", foreign, x.passphrase);
    await x.operator.request("policy.commit", foreign);
    const y = await harness(x);
    await expect(x.run({ resume: true })).rejects.toMatchObject({ reason: "policy_changed" });
    x.host.close.mockClear();
    await downgrade(y);
    expect(await y.settle()).toMatchObject({ phase: "reconciling", plan: { target: "shadow" } });
    // The queue of Paseo must not send again what the switch had settled.
    expect(y.host.close).toHaveBeenCalledOnce();
    await expect(y.back()).resolves.toMatchObject({ state: "returned" });
    expect(y.protectedNow()).toBe(false);
    expect(y.enrolment.row()).toMatchObject({ baselineTrusted: false, baselineRevision: policy_revision + 1 });
  });
});
