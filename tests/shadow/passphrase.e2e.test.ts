// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/shadow/passphrase.e2e.test.ts
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { KernelClient, KernelClientError } from "../../server/kernel-client";
import { KernelHarness, resolveExecutable } from "../kernel-client/e2e-harness";
import { operatorPtySkipReason, runKernelPty } from "../kernel-client/operator-pty";
import { shadowFixture, workspaceId } from "./passphrase-fixture";

const binary = resolveExecutable(process.env.SWARM_KERNEL_BIN);
const skip = !binary ? "set SWARM_KERNEL_BIN to a kernel executable" : operatorPtySkipReason;
const shadow = { action: "mode", workspaceId, mode: "shadow", host: "mixed", membersSandboxed: false } as const;

describe.skipIf(!!skip)(`Shadow over a real kernel${skip ? ` (skipped: ${skip})` : ""}`, () => {
  async function fixture(withPassphrase: boolean) {
    const x = await shadowFixture(process.env.SWARM_KERNEL_TEST_ROOT ?? "/tmp", 45_000);
    const kernel = new KernelHarness(binary!, x.paths.kernel, 45_000);
    onTestFinished(() => kernel.dispose(), 15_000);
    await kernel.prepare();
    const operator = await kernel.createOperator(), observer = await kernel.createObserver(operator);
    const passphrase = randomBytes(24).toString("base64url");
    if (withPassphrase) await runKernelPty(binary!, x.paths.kernel, ["operator", "passphrase", "set", "--id", operator.principalId],
      ["New passphrase: ", "Repeat the new passphrase: "], passphrase);
    await kernel.start();
    await x.act({ action: "configure", path: binary! });
    await x.credentials(operator.token, observer.token);
    /** Run the command as the panel shows it, with the test terminal. */
    const approve = async (command: string) => {
      const [program, flag, home, ...args] = [...command.matchAll(/'([^']*)'|(\S+)/g)].map(match => match[1] ?? match[2]!);
      expect([program, flag, home]).toEqual([binary, "--home", x.paths.kernel]);
      await runKernelPty(binary!, x.paths.kernel, args, ["Passphrase: "], passphrase);
    };
    return { ...x, approve, approveNext: async (method: string) => approve((await x.waiting(method)).command) };
  }

  it("enrols, commits a baseline, opens a window and reads its report with a passphrase", async () => {
    const x = await fixture(true);
    await expect(x.act({ action: "enrol", workspaceId })).resolves.toMatchObject({ outcome: "approval" });
    await x.approveNext("swarm.register");
    await x.settled({ enrolled: true });
    await x.act(shadow);
    await x.act({ action: "apply", workspaceId });
    await x.approveNext("policy.commit");
    await x.approveNext("shadow.window.open");
    await x.settled({ baseline: true, window: true });

    const { continuation } = await x.act({ action: "diagnostics", workspaceId });
    const { approval } = await x.diagnostics(continuation);
    await x.approve(approval!.command);
    const { windows, report } = await x.diagnostics(continuation);
    expect(windows!.windows).toHaveLength(1);
    expect(report!.window).toMatchObject({ state: "open", baseline_trusted: true, window_id: windows!.windows[0]!.window_id });

    await expect(x.act({ ...shadow, mode: "off" })).resolves.toMatchObject({ outcome: "approval" });
    await x.approveNext("shadow.window.close");
    await x.settled({ mode: "off", window: false });
    expect((await x.diagnostics(continuation)).windows!.windows[0]).toMatchObject({ state: "closed" });
  }, 90_000);

  /** Enrolled, in Shadow, with the first Apply waiting for its baseline. */
  async function applying() {
    const x = await fixture(true);
    await x.act({ action: "enrol", workspaceId });
    await x.approveNext("swarm.register");
    await x.settled({ enrolled: true });
    await x.act(shadow);
    await x.act({ action: "apply", workspaceId });
    return x;
  }

  // Both sides limit only the handshake and a request in flight, each to 5 s. The longest real wait is 5 minutes.
  it("sends the request after a wait longer than every timeout", async () => {
    const x = await applying();
    const { command } = await x.waiting("policy.commit");
    await delay(15_000);
    await x.approve(command);
    await x.approveNext("shadow.window.open");
    await x.settled({ baseline: true, window: true });
  }, 90_000);

  it("repeats a committed baseline after a lost answer without another approval", async () => {
    const x = await applying();
    const { command } = await x.waiting("policy.commit");
    const request = KernelClient.prototype.request as (this: KernelClient, ...args: unknown[]) => Promise<unknown>;
    const commits: unknown[][] = [];
    const spy = vi.spyOn(KernelClient.prototype, "request").mockImplementation(async function (this: KernelClient, ...args: unknown[]) {
      const result = await request.apply(this, args);
      if (args[0] === "policy.commit" && commits.push([args[1], result]) === 1) throw new KernelClientError("kernel_unavailable", "The answer is lost.");
      return result;
    } as never);
    onTestFinished(() => spy.mockRestore());
    await x.approve(command);
    // The next approval is already the one for the window.
    await x.approveNext("shadow.window.open");
    await x.settled({ baseline: true, window: true });
    expect(commits).toHaveLength(2);
    expect(commits[1]).toEqual(commits[0]);
  }, 90_000);

  it("settles what waited when the plugin stopped, without another approval", async () => {
    const x = await applying();
    await x.waiting("policy.commit");
    await x.restart();
    await x.recover();
    expect(x.row()).toMatchObject({ baselineTrusted: false, baselineRevision: 0, pendingBaseline: undefined });
    await x.act({ action: "apply", workspaceId });
    await x.approveNext("policy.commit");
    await x.waiting("shadow.window.open");
    await x.restart();
    await x.recover();
    expect(x.row()).toMatchObject({ baselineTrusted: true, baselineRevision: 1, pendingWindow: undefined, window: undefined });
    expect((await x.state()).approval).toBeUndefined();
    await expect(x.act({ ...shadow, mode: "off" })).resolves.toMatchObject({ outcome: "complete" });
  }, 90_000);

  it("needs no approval without a passphrase", async () => {
    const x = await fixture(false);
    await expect(x.act({ action: "enrol", workspaceId })).resolves.toMatchObject({ outcome: "complete" });
    await x.act(shadow);
    await x.act({ action: "apply", workspaceId });
    await x.settled({ baseline: true, window: true });
    const { continuation } = await x.act({ action: "diagnostics", workspaceId });
    const { windows, approval } = await x.diagnostics(continuation);
    expect(approval).toBeUndefined();
    expect(windows!.windows).toHaveLength(1);
    expect((await x.state()).approval).toBeUndefined();
  }, 60_000);
});
