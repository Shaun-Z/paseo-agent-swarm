// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/runtime.e2e.test.ts
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { parse } from "yaml";
import { KernelClient, KernelClientError } from "../../server/kernel-client";
import { paseoEnrolmentPorts } from "../../server/primary/enrolment-ports";
import { FenceStore } from "../../server/primary/fence-store";
import { PrimaryRuntime } from "../../server/primary/runtime";
import type { SwitchedSwarms } from "../../server/primary/switched";
import { shadowPaths } from "../../server/shadow/paths";
import { nativeFence } from "../../server/shadow/native-guard";
import { shadowRuntime } from "../../server/shadow/runtime";
import { stopGenerated } from "../../server/swarm-spawn";
import { ensureTeamStorage } from "../../server/team-environment";
import { createTeamSendMessageTool, readTeamFeed } from "../../server/team-messenger";
import { kernelStateRpc, type DecisionChoice, type DecisionItem } from "../../shared/kernel-rpc";
import { MEMBER_LABEL } from "../../shared/research-team";
import { shadowOperations } from "../../shared/shadow-rpc";
import { teamFeedFile, teamKernelFeedFile } from "../../shared/team-storage";
import { KernelHarness, resolveExecutable } from "../kernel-client/e2e-harness";
import { operatorPtySkipReason, runKernelPty } from "../kernel-client/operator-pty";
import { addGeneratedMember } from "../fixtures/generated-member";
import { shadowFixture, workspaceId } from "../shadow/passphrase-fixture";

const binary = resolveExecutable(process.env.SWARM_KERNEL_BIN);
const skip = !binary ? "set SWARM_KERNEL_BIN to a kernel executable" : operatorPtySkipReason;

/** The whole plugin side over a real kernel: only Paseo, the human at the terminal and the activation constant are replaced. */
async function plugin(prepare: (x: Awaited<ReturnType<typeof shadowFixture>>) => Promise<unknown> = async () => {}) {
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

describe.skipIf(!!skip)(`a Swarm goes to the kernel and back${skip ? ` (skipped: ${skip})` : ""}`, () => {
  it("numbers every message once, and keeps the kernel's messages in the Feed", async () => {
    const x = await plugin();
    const ledger = () => readFile(join(x.root, teamFeedFile(x.teamId)), "utf8");
    await expect(x.send("Before the switch")).resolves.toMatchObject({ structuredContent: { seq: 1 } });

    const there = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
    await Promise.race([x.approveRun(), there]);
    await expect(there).resolves.toEqual({ state: "switched", messages: [] });
    const before = await ledger();
    await expect(x.send("Through the kernel")).resolves.toMatchObject({ structuredContent: { seq: 2 } });
    await vi.waitFor(() => expect(x.sends).toHaveLength(2), { timeout: 20_000, interval: 50 });
    expect(x.sends[1]).toMatchObject({ agentId: x.agent("coder-a").id, text: expect.stringContaining("[#2 | thread: joined] Summary: Through the kernel") });
    await vi.waitFor(async () => expect(await x.feed()).toMatchObject({ kernel: { state: "connected" },
      messages: [{ seq: 1 }, { seq: 2, deliveryStatus: "delivered" }] }), { timeout: 10_000, interval: 100 });
    expect(await ledger()).toBe(before);
    // What the panel shows, from the real kernel.
    const panel = async () => kernelStateRpc.output.parse({ available: true, ...await x.runtime["readState"](workspaceId, x.paseo) });
    expect(await panel()).toMatchObject({ charge: "kernel", ledgerBytes: expect.any(Number), kernel: { answers: true, returned: false, waiting: 0, uncertain: 0, delivery: { state: expect.any(String) } },
      decisions: { items: [] }, last: { to: "kernel", state: "switched", messages: [] } });

    const back = x.runtime["runHandback"](x.key, x.paseo, {});
    await Promise.race([x.approveRun(), back]);
    await expect(back).resolves.toMatchObject({ state: "returned", handback: { id: expect.stringMatching(/^hbk_/) } });
    expect(x.row()).not.toHaveProperty("primaryFence");
    const kept = { seq: 2, summary: "Through the kernel", fromAgentId: x.agent("lead").id, toAgentId: x.agent("coder-a").id, deliveryStatus: "delivered" };
    await vi.waitFor(async () => {
      const lines = (await readFile(join(x.root, teamKernelFeedFile(x.teamId)), "utf8")).trimEnd().split("\n");
      expect(lines.map(line => JSON.parse(line))).toMatchObject([kept]);
    }, { timeout: 10_000, interval: 50 });

    const returned = await panel();
    expect(returned).toMatchObject({ charge: "paseo", decisions: { items: [] }, last: { to: "native", state: "returned", messages: [],
      details: { sessions: { archived: [], mayStillRun: [], unexplained: [], inUse: [] }, lost: [] } } });
    expect(returned).not.toHaveProperty("run");
    expect(returned).not.toHaveProperty("kernel");
    // The kernel is no longer needed for anything.
    await x.kernel.stop();
    await expect(x.send("After the hand-back")).resolves.toMatchObject({ structuredContent: { seq: 3 } });
    expect(x.sends[2]).toMatchObject({ text: expect.stringContaining("[#3 | thread: joined] Summary: After the hand-back") });
    const feed = await x.feed();
    expect(feed).toMatchObject({ messages: [{ seq: 1 }, kept, { seq: 3 }] });
    expect(feed.kernel).toBeUndefined();
    await vi.waitFor(async () => expect((await x.feed()).kernelHistory).toBeUndefined());
  }, 180_000);

  it("names the recorded kernel home after a hand-back, and switches again once the settings name it", async () => {
    const x = await plugin(), home = x.values.kernelHome, other = join(x.home, "other-kernel");
    const there = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
    await Promise.race([x.approveRun(), there]);
    await expect(there).resolves.toMatchObject({ state: "switched" });
    // The first attach of the Driver changes the kernel's record, and a hand-back that was planned before it is cancelled.
    await vi.waitFor(async () => expect((await x.runtime["readState"](workspaceId, x.paseo)).kernel?.delivery?.state).toBe("running"), { timeout: 20_000, interval: 100 });
    const back = x.runtime["runHandback"](x.key, x.paseo, { nativeMode: "shadow" });
    await Promise.race([x.approveRun(), back]);
    await expect(back).resolves.toMatchObject({ state: "returned" });
    const check = async () => (await x.runtime["runCheck"](workspaceId, x.paseo)).reasons;

    await mkdir(other, { mode: 0o700 });
    expect((await x.runtime["readSettings"]({ ...x.values, kernelHome: other }, x.paseo)).left).toEqual([x.teamId]);
    x.values.kernelHome = other;
    expect(await check()).toContainEqual({ reason: "kernel_home_changed", home });
    expect(await check()).not.toContainEqual({ reason: "fence_untrusted" });

    x.values.kernelHome = home;
    // The user approved an earlier policy as the baseline, and off and on does not bring that trust back.
    expect(await check()).toEqual([{ reason: "baseline_missing" }]);
    for (const mode of ["off", "shadow"] as const) await x.act({ action: "mode", workspaceId, mode, host: "mixed", membersSandboxed: false });
    expect(x.row()).toMatchObject({ mode: "shadow", baselineTrusted: false });
    expect([x.row()!.window, x.row()!.pendingWindow]).toEqual([undefined, undefined]);
    expect(await check()).toEqual([{ reason: "baseline_missing" }]);
    await x.act({ action: "apply", workspaceId });
    await x.approveNext("policy.commit");
    await x.approveNext("shadow.window.open");
    await x.settled({ baseline: true, window: true });
    await x.confirmReport();
    expect(await check()).toEqual([]);
    const again = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
    await Promise.race([x.approveRun(), again]);
    await expect(again).resolves.toMatchObject({ state: "switched" });
  }, 300_000);

  it("switches after one baseline with a hand-written definition, and sees a later edit", async () => {
    let file!: string, written!: string;
    const x = await plugin(async ({ fixture }) => {
      const folder = join(fixture.root, ".agents/swarms");
      file = join(folder, (await readdir(folder)).find(name => name.endsWith(".yaml"))!);
      // Apply fills in the goal that this file leaves out.
      const { goal: _goal, ...team } = parse(await readFile(file, "utf8"));
      written = `# Our team\n${JSON.stringify(team, null, 4)}\n`;
      await writeFile(file, written);
    });
    const check = async () => (await x.runtime["runCheck"](workspaceId, x.paseo)).reasons;
    const applied = await readFile(file, "utf8");
    expect(applied).not.toBe(written);
    expect(await check()).toEqual([]);
    await writeFile(file, `${applied}# note\n`);
    expect(await check()).toContainEqual({ reason: "definition_changed" });
    await writeFile(file, applied);
    const there = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
    await Promise.race([x.approveRun(), there]);
    await expect(there).resolves.toMatchObject({ state: "switched" });
  }, 300_000);

  it.each([["online", false], ["online", true], ["offline", false], ["offline", true]] as const)(
    "gives a Swarm back %s that went to the kernel with a generated member and its Role (Stop All before: %s)", async (way, stopAll) => {
    let helper!: Awaited<ReturnType<typeof addGeneratedMember>>;
    const x = await plugin(async ({ fixture }) => { helper = await addGeneratedMember(fixture, "research", "helper"); });
    const session = () => x.fixture.agents.find(agent => agent.id === helper.agentId)!;
    const definition = () => readFile(join(x.root, x.row()!.definition), "utf8");
    const before = await definition();
    const there = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
    await Promise.race([x.approveRun(), there]);
    await expect(there).resolves.toMatchObject({ state: "switched" });
    await x.send("To the generated member", "lead", "helper");
    await vi.waitFor(() => expect(x.sends).toMatchObject([{ agentId: helper.agentId }]), { timeout: 20_000, interval: 50 });
    if (stopAll) {
      await stopGenerated({ workspaceId }, x.context, x.switched);
      await vi.waitFor(() => expect(session().archivedAt).toBeTruthy(), { timeout: 20_000, interval: 50 });
      // Paseo has archived it, but its record stays until the kernel knows. A kernel that ends before that leaves a decision to the user.
      const records = async () => (await readdir(shadowPaths(x.home)!.control, { recursive: true })).filter(name => name.endsWith("pending-effect.json"));
      await vi.waitFor(async () => expect(await records()).toEqual([]), { timeout: 20_000, interval: 50 });
    }

    if (way === "online") {
      const back = x.runtime["runHandback"](x.key, x.paseo, { nativeMode: "shadow" });
      await Promise.race([x.approveRun(), back]);
      await expect(back).resolves.toMatchObject({ state: "returned" });
    } else {
      await x.kernel.stop("SIGKILL");
      const commands = await x.runtime["offlineCommands"](x.key, x.paseo, { nativeMode: "shadow" });
      await x.terminal(commands.prepare, false);
      await x.terminal(commands.downgrade, true);
      await expect(x.runtime["resumeRun"](x.key, x.paseo, "continue")).resolves.toMatchObject({ state: "returned" });
    }
    expect(x.row()).not.toHaveProperty("primaryFence");
    expect(!!session().archivedAt).toBe(stopAll);
    const told = { seq: 1, summary: "To the generated member", toMemberId: "helper", toAgentId: helper.agentId };
    const copied = (seq: number) => vi.waitFor(async () => {
      await x.feed();
      const lines = (await readFile(join(x.root, teamKernelFeedFile(x.teamId)), "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
      expect(lines.map(line => line.seq)).toContain(seq);
      return lines;
    }, { timeout: 60_000, interval: 250 });
    if (way === "online") expect(await copied(1)).toMatchObject([told]);
    // The Role stays with its receipt. The file only learns that spawning is off.
    const after = await definition();
    expect(after).not.toContain(helper.roleId);
    if (stopAll) expect(after).toContain("autoApprove: false"); else expect(after).toBe(before);
    await expect(x.send("After the hand-back")).resolves.toMatchObject({ structuredContent: { seq: 2 } });
    if (way === "offline") return;

    // The same Swarm goes to the kernel again, with the generated member if it still runs.
    const baseline = async () => {
      const earlier = x.row()!.window?.id;
      await x.act({ action: "apply", workspaceId });
      await x.approveNext("policy.commit");
      await x.approveNext("shadow.window.open");
      // Until the kernel has answered, the state still shows the window of the last baseline.
      await vi.waitFor(() => expect(x.row()!.window?.id).not.toBe(earlier), { timeout: 10_000, interval: 50 });
      await x.settled({ baseline: true, window: true });
      await x.confirmReport();
      return (await x.runtime["runCheck"](workspaceId, x.paseo)).reasons;
    };
    // After Stop All, the hand-back added one spawn setting, and this Apply writes the others too.
    expect(await baseline()).toEqual([]);
    const again = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
    await Promise.race([x.approveRun(), again]);
    await expect(again).resolves.toMatchObject({ state: "switched" });
    await expect(x.send("Again", "lead", stopAll ? "coder-a" : "helper")).resolves.toMatchObject({ structuredContent: { seq: 3 } });
    // The kernel still lists the first message, whose recipient may have ended since.
    await vi.waitFor(async () => expect(await x.feed()).toMatchObject({ kernel: { state: "connected" },
      messages: [told, { seq: 2 }, { seq: 3, deliveryStatus: "delivered" }] }), { timeout: 20_000, interval: 100 });
    const last = x.runtime["runHandback"](x.key, x.paseo, { nativeMode: "shadow" });
    await Promise.race([x.approveRun(), last]);
    await expect(last).resolves.toMatchObject({ state: "returned" });
    expect(await copied(3)).toMatchObject([told, { seq: 3 }]);
  }, 300_000);

  it("delivers after a plugin restart by its own timer, when the kernel was away during the only call", async () => {
    const x = await plugin();
    const there = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
    await Promise.race([x.approveRun(), there]);
    await expect(there).resolves.toMatchObject({ state: "switched" });
    // The message reaches the kernel, and the plugin ends before it has delivered it.
    const agent = x.agent("coder-a"), status = agent.status;
    agent.status = "running";
    await x.send("Waits over the restart");
    await x.runtime.stop();
    await x.kernel.stop();
    agent.status = status;
    expect(x.sends).toEqual([]);

    const next = x.start(), from = x.lines.length;
    next["startMissing"](x.paseo);
    await vi.waitFor(() => expect(x.lines.slice(from)).toEqual([expect.stringContaining("kernel delivery not started (kernel_unavailable)")]), { timeout: 10_000, interval: 50 });
    await x.kernel.start();
    const back = Date.now();
    await vi.waitFor(() => expect(x.sends).toHaveLength(1), { timeout: 45_000, interval: 100 });
    expect(Date.now() - back).toBeLessThan(35_000);
    expect(x.sends[0]).toMatchObject({ agentId: agent.id, text: expect.stringContaining("Waits over the restart") });
    expect(x.lines.filter(line => line.includes("not started"))).toHaveLength(1);
  }, 180_000);

  it.each(["switch", "hand-back"] as const)("finishes a committed %s by its own timer, when the plugin ended before the receipt and the kernel was away", async way => {
    const x = await plugin();
    const there = async () => {
      const run = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
      await Promise.race([x.approveRun(), run]);
      return run;
    };
    if (way === "hand-back") {
      await expect(there()).resolves.toMatchObject({ state: "switched" });
      await vi.waitFor(async () => expect((await x.runtime["readState"](workspaceId, x.paseo)).kernel?.delivery?.state).toBe("running"), { timeout: 20_000, interval: 100 });
    }
    // The kernel commits, but the plugin ends before it reads the answer.
    const recover = FenceStore.prototype.recover;
    const commit = vi.spyOn(FenceStore.prototype, "recover").mockImplementation(async function (this: FenceStore, connection) {
      if ((await this.inspect()).phase !== "awaiting_receipt") return recover.call(this, connection);
      void x.runtime.stop();
      throw new Error("The plugin ended.");
    });
    const run = way === "switch" ? there() : x.runtime["runHandback"](x.key, x.paseo, { nativeMode: "shadow" });
    if (way === "hand-back") await Promise.race([x.approveRun(), run.catch(() => {})]);
    await expect(run).rejects.toThrow();
    expect(commit).toHaveBeenCalled();
    commit.mockRestore();
    await x.runtime.stop();
    await x.kernel.stop();

    const next = x.start(), from = x.lines.length;
    const panel = () => next["readState"](workspaceId, x.paseo);
    next["startMissing"](x.paseo);
    await vi.waitFor(() => expect(x.lines.slice(from)).toEqual([expect.stringContaining("It waits for the user.")]), { timeout: 10_000, interval: 50 });
    expect(await panel()).toMatchObject({ charge: "closed", run: { running: false, committed: true } });
    await x.kernel.start();
    const back = Date.now();
    await vi.waitFor(() => expect(x.lines.slice(from)).toContainEqual(expect.stringMatching(/an interrupted .* was finished/)), { timeout: 45_000, interval: 100 });
    expect(Date.now() - back).toBeLessThan(35_000);
    expect(await panel()).toMatchObject({ charge: way === "switch" ? "kernel" : "paseo", last: { to: way === "switch" ? "kernel" : "native", state: way === "switch" ? "switched" : "returned" } });
    x.use(next);
    await expect(x.send("After it was finished")).resolves.toMatchObject({ structuredContent: { seq: 1 } });
    await vi.waitFor(() => expect(x.sends).toHaveLength(1), { timeout: 20_000, interval: 100 });
  }, 240_000);

  it.each(["kernel", "native"] as const)("finishes a committed move to %s after a restart and one call while the kernel is away", async target => {
    const x = await plugin();
    const workspace = { workspaceId };
    const switchThere = () => x.runtime["runSwitch"](workspace, x.paseo, {});
    if (target === "native") {
      const there = switchThere();
      await Promise.race([x.approveRun(), there]);
      await expect(there).resolves.toMatchObject({ state: "switched" });
      await vi.waitFor(async () => expect((await x.runtime["readState"](workspaceId, x.paseo)).kernel?.delivery?.state).toBe("running"),
        { timeout: 20_000, interval: 100 });
    }

    let stopping: Promise<void> | undefined;
    let committed = 0;
    const open = KernelClient.prototype.openV03;
    const lostReply = vi.spyOn(KernelClient.prototype, "openV03").mockImplementation(async function (this: KernelClient) {
      const connection = await open.call(this);
      const { request } = connection;
      connection.request = async (method, params) => {
        const reply = await request(method, params);
        if (method !== "swarm.mode.commit") return reply;
        committed++;
        stopping = x.runtime.stop();
        throw new KernelClientError("kernel_unavailable", "The fixture lost the commit reply.");
      };
      return connection;
    });
    try {
      const move = target === "kernel" ? switchThere() : x.runtime["runHandback"](x.key, x.paseo, { nativeMode: "shadow" });
      const failed = expect(move).rejects.toMatchObject({ reason: "kernel_unavailable" });
      await Promise.race([x.approveRun(), failed]);
      await failed;
      expect(committed).toBe(1);
      expect(stopping).toBeDefined();
      await stopping;
    } finally {
      lostReply.mockRestore();
    }

    const directory = (await readdir(x.paths.control)).find(name => name.startsWith("fence-"));
    expect(directory).toBeDefined();
    const checkpoint = join(x.paths.control, directory!, "current.json");
    const record = async () => JSON.parse(await readFile(checkpoint, "utf8")).record;
    const waiting = await record();
    expect(waiting.phase).toBe("awaiting_receipt");
    await x.kernel.stop();

    const restarted = x.start(), logStart = x.lines.length;
    restarted["startMissing"](x.paseo);
    await vi.waitFor(() => expect(x.lines.slice(logStart)).toContainEqual(expect.stringContaining("It waits for the user.")),
      { timeout: 10_000, interval: 50 });
    await expect(record()).resolves.toEqual(waiting);
    await x.kernel.start();

    // Read only the checkpoint and diagnostic log while the timer finishes.
    const back = Date.now();
    const mode = target === "kernel" ? "kernel_primary" : "shadow";
    await vi.waitFor(async () => {
      expect(await record()).toMatchObject({ phase: "stable", mode });
      expect(x.lines.slice(logStart)).toContainEqual(expect.stringMatching(/an interrupted .* was finished/));
    }, { timeout: 36_000, interval: 100 });
    expect(Date.now() - back).toBeLessThan(35_000);
    x.use(restarted);
    await expect(x.send("After the recovered commit")).resolves.toMatchObject({ structuredContent: { seq: 1 } });
    await vi.waitFor(() => expect(x.sends).toHaveLength(1), { timeout: 20_000, interval: 100 });
  }, 180_000);

  it("waits for the same Operator approval on the first call and does not begin after the original limit", async () => {
    const x = await plugin();
    const wait = { timeout: 60_000, interval: 50 };
    const approving = async (runtime: PrimaryRuntime) => vi.waitFor(() => {
      const step = runtime.switchStep(x.key);
      if (step?.step !== "approving") throw new Error("No switch approval waits.");
      return step;
    }, wait);

    const outcomes: string[] = [];
    const open = KernelClient.prototype.openV03;
    const spy = vi.spyOn(KernelClient.prototype, "openV03").mockImplementation(async function (this: KernelClient) {
      const connection = await open.call(this);
      const { request } = connection;
      connection.request = async (method, params) => {
        if (method !== "swarm.mode.begin") return request(method, params);
        try {
          const answer = await request(method, params);
          outcomes.push("accepted");
          return answer;
        } catch (error) {
          outcomes.push(error instanceof KernelClientError ? error.reason ?? error.code : "failed");
          throw error;
        }
      };
      return connection;
    });
    try {
      const first = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
      const stopped = expect(first).rejects.toThrow();
      const initial = await approving(x.runtime);
      expect(outcomes).toEqual(["approval_required"]);
      await x.runtime.stop();
      await stopped;

      const directory = (await readdir(x.paths.control)).find(name => name.startsWith("fence-"));
      expect(directory).toBeDefined();
      const fence = join(x.paths.control, directory!);
      const savedPlan = () => readFile(join(fence, "switch-run.json"), "utf8").then(JSON.parse);
      const original = await savedPlan();
      const next = x.start();
      for (let index = 0; index < 20; index++) next["startMissing"](x.paseo);
      const resumed = await approving(next);
      expect(resumed.expiresAt).toBeLessThanOrEqual(initial.expiresAt);
      expect(await savedPlan()).toEqual(original);
      expect(outcomes).toEqual(["approval_required", "approval_required"]);
      await next.stop();

      const realNow = Date.now, elapsedAt = original.approveBefore + 1;
      const time = vi.spyOn(Date, "now").mockImplementation(() => Math.max(realNow(), elapsedAt));
      try {
        const expired = x.start();
        expired["startMissing"](x.paseo);
        await vi.waitFor(() => expect(x.lines).toContainEqual(expect.stringContaining("was cancelled (expired)")), wait);
        expect(await expired["readState"](workspaceId, x.paseo)).toMatchObject({
          charge: "paseo", last: { to: "kernel", state: "cancelled", reason: "expired" },
        });
        expect(outcomes).toEqual(["approval_required", "approval_required"]);
      } finally {
        time.mockRestore();
      }
    } finally {
      spy.mockRestore();
    }
  }, 180_000);

  it("lets the user decide about unclear messages with the kernel and after the hand-back", async () => {
    const x = await plugin();
    const list = () => x.runtime["listDecisions"](workspaceId, x.paseo);
    const decide = ({ id, state }: DecisionItem, choice: DecisionChoice) =>
      x.runtime["runDecision"]({ workspaceId, id, state, choice, continuation: "a".repeat(64) }, x.paseo);
    const approved = async (item: DecisionItem, choice: DecisionChoice) => {
      const asked = await decide(item, choice);
      if (asked.state !== "approval") throw new Error(`No approval was asked: ${JSON.stringify(asked)}`);
      await x.approve(asked.command);
      return decide(item, choice);
    };
    const waiting = (seq: number) => vi.waitFor(async () => {
      const { items } = await list();
      expect(items).toMatchObject([{ kind: "message", seq, known: "unknown", agentId: x.agent("coder-a").id }]);
      return items[0]!;
    }, { timeout: 30_000, interval: 200 });
    // Before the first switch there is nothing to read, and the entry points stay behind the activation check.
    expect(await list()).toEqual({ items: [] });
    expect(await x.runtime.state(workspaceId, x.paseo)).toEqual({ available: false });
    expect(await x.runtime.decide({ workspaceId, id: "message:1:d", state: "0".repeat(64), choice: "settled", continuation: "a".repeat(64) }, x.paseo))
      .toEqual({ state: "unavailable" });

    const there = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
    await Promise.race([x.approveRun(), there]);
    await expect(there).resolves.toMatchObject({ state: "switched" });
    x.lose.answers = true;
    await x.send("Sent again");
    const first = await waiting(1);
    x.lose.answers = false;
    expect(first.choices).toEqual(["settled", "send_again"]);
    expect(x.sends).toHaveLength(1);
    expect(await approved(first, "send_again")).toEqual({ state: "decided" });
    await vi.waitFor(async () => expect(await x.feed()).toMatchObject({ messages: [{ seq: 1, deliveryStatus: "delivered" }] }), { timeout: 20_000, interval: 200 });
    expect(x.sends).toHaveLength(2);

    x.lose.answers = true;
    await x.send("Settled later");
    const second = await waiting(2);
    x.lose.answers = false;
    const back = x.runtime["runHandback"](x.key, x.paseo, {});
    await Promise.race([x.approveRun(), back]);
    await expect(back).resolves.toMatchObject({ state: "returned" });
    // What was shown before the hand-back no longer holds.
    expect(await decide(second, "send_again")).toEqual({ state: "changed" });
    const kept = await waiting(2);
    expect(kept.choices).toEqual(["settled"]);

    await x.kernel.stop();
    expect(await list()).toMatchObject({ refusal: "kernel_unavailable", items: [{ seq: 2, choices: [] }] });
    expect(await decide(kept, "settled")).toEqual({ state: "refused", reason: "kernel_unavailable" });
    await x.kernel.start();
    const shown = await waiting(2);
    expect(await approved(shown, "settled")).toEqual({ state: "decided" });
    expect(await list()).toEqual({ items: [] });
    expect((await x.feed()).messages).toMatchObject([{ seq: 1, deliveryStatus: "delivered" }, { seq: 2, deliveryStatus: "failed" }]);
    expect(x.sends).toHaveLength(3);
  }, 240_000);

  it.each([["a saved outcome", "a running kernel"], ["a saved outcome", "no kernel"], ["no outcome", "a running kernel"], ["no outcome", "no kernel"]] as const)(
    "gives a Swarm back after a downgrade although its kernel died during a send, with %s and %s", async (outcome, after) => {
    const x = await plugin();
    const there = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
    await Promise.race([x.approveRun(), there]);
    await expect(there).resolves.toMatchObject({ state: "switched" });
    let end = () => {};
    onTestFinished(() => end());
    x.lose.during = async () => {
      await x.kernel.stop("SIGKILL");
      if (outcome === "no outcome") await new Promise<void>(resolve => { end = resolve; });
    };
    await x.send("Sent while the kernel died");
    await vi.waitFor(() => expect(x.sends).toHaveLength(1), { timeout: 20_000, interval: 50 });
    let runtime = x.runtime;
    if (outcome === "no outcome") {
      // The plugin ends during the call too.
      await runtime.stop();
      runtime = x.start();
    }
    const list = () => runtime["listDecisions"](workspaceId, x.paseo);
    if (outcome === "no outcome") {
      expect((await list()).items).toMatchObject([{ waits: "process_running", owner: { pid: process.pid, self: true }, choices: [] }]);
      // Here, both plugins share one process. Let the marker say that the first one ended with an earlier start of this host.
      const control = shadowPaths(x.home)!.control, name = (await readdir(control)).find(entry => entry.startsWith("fence-"))!;
      const path = join(control, name, "pending-effect.json"), marker = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...marker, process: { ...marker.process, boot: randomUUID() } }));
    }
    const decide = ({ id, state }: DecisionItem) =>
      runtime["runDecision"]({ workspaceId, id, state, choice: "record_unknown", continuation: "a".repeat(64) }, x.paseo);
    // While the loop still looks for the kernel, the item takes 30 s to appear.
    const offered = (offline: boolean) => vi.waitFor(async () => {
      const { items } = await list();
      expect(items).toMatchObject([{ kind: "earlier", action: "message", choices: ["record_unknown"], ...(offline && { offline }),
        outcome: outcome === "no outcome" ? "unknown" : "accepted" }]);
      return items[0]!;
    }, { timeout: 45_000, interval: 500 });
    expect(await decide(await offered(true))).toEqual({ state: "refused", reason: "downgrade_required" });

    const commands = await runtime["offlineCommands"](x.key, x.paseo, { nativeMode: "shadow" });
    await x.terminal(commands.prepare, false);
    await x.terminal(commands.downgrade, true);
    if (after === "a running kernel") await x.kernel.start();
    await expect(runtime["resumeRun"](x.key, x.paseo, "continue")).rejects.toMatchObject({ reason: "pending_effect" });

    const item = await offered(after === "no kernel");
    if (after === "a running kernel") {
      const asked = await decide(item);
      if (asked.state !== "approval") throw new Error(`No approval was asked: ${JSON.stringify(asked)}`);
      expect(asked.passphrase).toBe(false);
      await promisify(execFile)("sh", ["-c", asked.command]);
    }
    expect(await decide(item)).toEqual({ state: "decided" });
    await expect(runtime["resumeRun"](x.key, x.paseo, "continue")).resolves.toMatchObject({ state: "returned" });
    expect(x.row()).not.toHaveProperty("primaryFence");
    expect(x.row()).toMatchObject({ baselineTrusted: false, baselineRevision: 2 });
    // The message stays in doubt, and nobody sends it again.
    x.lose.during = undefined;
    await x.send("After the hand-back");
    expect(x.sends.map(({ text }) => /Summary: (.*)/.exec(text)?.[1])).toEqual(["Sent while the kernel died", "After the hand-back"]);
    if (after === "a running kernel") {
      await vi.waitFor(async () => expect((await list()).items).toMatchObject([{ kind: "message", choices: ["settled"],
        known: outcome === "no outcome" ? "unknown" : "paseo_accepted" }]), { timeout: 10_000, interval: 200 });
    }
  }, 240_000);
});
