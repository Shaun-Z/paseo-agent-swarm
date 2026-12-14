import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { paseoEnrolmentPorts } from "../../server/primary/enrolment-ports";
import { PrimaryRuntime } from "../../server/primary/runtime";
import type { SwitchedSwarms } from "../../server/primary/switched";
import { nativeFence } from "../../server/shadow/native-guard";
import { shadowRuntime } from "../../server/shadow/runtime";
import { ensureTeamStorage } from "../../server/team-environment";
import { createTeamSendMessageTool, readTeamFeed } from "../../server/team-messenger";
import { MEMBER_LABEL } from "../../shared/research-team";
import { shadowOperations } from "../../shared/shadow-rpc";
import { KernelHarness, resolveExecutable } from "../kernel-client/e2e-harness";
import { operatorPtySkipReason, runKernelPty } from "../kernel-client/operator-pty";
import { shadowFixture, workspaceId } from "../shadow/passphrase-fixture";

export const binary = resolveExecutable(process.env.SWARM_KERNEL_BIN);
export const skip = !binary ? "set SWARM_KERNEL_BIN to a kernel executable" : operatorPtySkipReason;

/** The whole plugin side over a real kernel: only Paseo, the human at the terminal and the activation constant are replaced. */
export async function plugin(prepare: (x: Awaited<ReturnType<typeof shadowFixture>>) => Promise<unknown> = async () => {}) {
  // On disk, because the plugin refuses its own files on tmpfs.
  const x = await shadowFixture("/tmp");
  await prepare(x);
  const { paseo, context, fixture } = x;
  const ref = paseo.agents.ref.bind(paseo.agents);
  /** Paseo takes the message, but its answer is lost. */
  const lose: { answers: boolean; during?: () => Promise<unknown> } = { answers: false };
  paseo.agents.ref = ((id: string) => {
    const agent = ref(id);
    return { ...agent, queue: { list: async () => ({ items: [] }) }, send: async (...args: Parameters<typeof agent.send>) => {
      const answer = await agent.send(...args);
      await lose.during?.();
      if (lose.answers) throw new Error("The fixture lost the answer.");
      return answer;
    } };
  }) as never;
  // The kernel home has its fixed place in the daemon home, and the plugin refuses a link and tmpfs there too. One `fsync` on a
  // busy SD card can take longer than the usual 10 s.
  const kernel = new KernelHarness(binary!, x.paths.kernel, 45_000);
  onTestFinished(() => kernel.dispose(), 15_000);
  await kernel.prepare();
  const operator = await kernel.createOperator(), observer = await kernel.createObserver(operator), driver = await kernel.createDriver(operator);
  const passphrase = randomBytes(24).toString("base64url");
  await runKernelPty(binary!, x.paths.kernel, ["operator", "passphrase", "set", "--id", operator.principalId],
    ["New passphrase: ", "Repeat the new passphrase: "], passphrase);
  await kernel.start();
  /** Run the command as the panel shows it. */
  const approve = async (command: string) => {
    const [, , , ...args] = [...command.matchAll(/'([^']*)'|(\S+)/g)].map(match => match[1] ?? match[2]!);
    await runKernelPty(binary!, x.paths.kernel, args, ["Passphrase: "], passphrase);
  };
  const approveNext = async (method: string) => approve((await x.waiting(method)).command);
  await x.act({ action: "configure", path: binary! });
  await x.credentials(operator.token, observer.token);
  await x.act({ action: "enrol", workspaceId });
  await approveNext("swarm.register");
  await x.settled({ enrolled: true });
  await x.act({ action: "mode", workspaceId, mode: "shadow", host: "mixed", membersSandboxed: false });
  await x.act({ action: "apply", workspaceId });
  await approveNext("policy.commit");
  await approveNext("shadow.window.open");
  await x.settled({ baseline: true, window: true });
  const confirmReport = async () => {
    const { continuation } = await x.act({ action: "diagnostics", workspaceId });
    const asked = await x.confirm(continuation, [...shadowOperations]);
    if (asked.state === "approval") await approve(asked.command);
    expect(await x.confirm(continuation, [...shadowOperations])).toMatchObject({ state: "saved", differences: [], missing: [] });
  };
  await confirmReport();

  const token = async (name: string, value: string) => {
    const path = join(x.home, name);
    await writeFile(path, `${value}\n`, { mode: 0o600 });
    return path;
  };
  const { control } = shadowRuntime(paseo)!;
  const snapshot = control.snapshot();
  if (snapshot.state !== "ready") throw new Error("The fixture has no control index.");
  const values = { kernelHome: x.paths.kernel, binaryPath: binary!, binarySha256: createHash("sha256").update(await readFile(binary!)).digest("hex"),
    operatorTokenPath: await token("operator.token", operator.token), driverTokenPath: await token("driver.token", driver.token) };
  const lines: string[] = [];
  const start = () => {
    const runtime = new PrimaryRuntime({ read: async () => ({ status: "ready", revision: "1", values }) }, x.paths, async () => true, undefined,
      api => paseoEnrolmentPorts(api, control), undefined, line => { lines.push(line); });
    onTestFinished(() => runtime.stop());
    return runtime;
  };
  const runtime = start();
  let live = runtime;
  /** The member tools use this runtime from now on, as after a plugin restart. */
  const use = (next: PrimaryRuntime) => { live = next; };
  /** What the runtime answers once the constant is true. */
  const switched: SwitchedSwarms = {
    switched: async (api, target) => await nativeFence(api, target) ? live["findSwitched"](api, target) : undefined,
    stopWhileSwitching: (...args) => live["stopOpenSwitch"](...args), stopPending: (...args) => live["savedStop"](...args),
    opened: (...args) => live["recordOpened"](...args), unsavedMessages: (...args) => live["stillInKernel"](...args),
  };
  const { key, teamId, definition } = x.row()!;
  const agent = (memberId: string) => fixture.agents.find(item => item.labels[MEMBER_LABEL] === memberId)!;
  const send = async (summary: string, from = "lead", toMemberId = "coder-a") => {
    const sender = agent(from);
    return createTeamSendMessageTool({ projectRoot: fixture.root, projectId: "prj_1", projectName: "Demo", workspaceId, teamId, teamFile: definition,
      senderMemberId: from, senderAgentId: sender.id, paseo, kernel: switched, ensureStorage: ensureTeamStorage })
      .execute({ toMemberId, threadId: "joined", summary, body: `${summary}.` } as never, { agent: { id: sender.id, workspaceId } } as never) as
      Promise<{ isError?: boolean; text: string; structuredContent?: { seq: number } }>;
  };
  /** Approve what the panel shows for this run. */
  const approveRun = async () => {
    const { command } = await vi.waitFor(() => {
      const step = runtime.switchStep(key);
      if (step?.step !== "approving") throw new Error(`No approval waits: ${JSON.stringify(step)} ${lines.join("\n")}`);
      return step;
    }, { timeout: 60_000, interval: 50 });
    await approve(command);
  };
  const feed = () => readTeamFeed({ workspaceId }, context, switched);
  const terminal = async (command: string, asks: boolean) => {
    const script = join(x.home, `command-${randomBytes(8).toString("hex")}.sh`);
    await writeFile(script, `#!/bin/sh\n${command}\n`, { mode: 0o700 });
    await runKernelPty(script, x.paths.kernel, [], asks ? ["Passphrase: "] : [], passphrase);
  };
  return { ...x, switched, use, terminal, values, confirmReport, approveNext, kernel, runtime, key, teamId, agent, send, approve, approveRun, lose, start, passphrase, feed, lines, sends: fixture.sends, root: fixture.root };
}
