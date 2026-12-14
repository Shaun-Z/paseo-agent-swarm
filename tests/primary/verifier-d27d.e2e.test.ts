// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/verifier-d27d.e2e.test.ts
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { parse } from "yaml";
import { paseoEnrolmentPorts } from "../../server/primary/enrolment-ports";
import { checkDigest } from "../../server/primary/panel";
import { PrimaryRuntime } from "../../server/primary/runtime";
import type { SwitchedSwarms } from "../../server/primary/switched";
import { nativeFence } from "../../server/shadow/native-guard";
import { shadowRuntime } from "../../server/shadow/runtime";
import { stopGenerated } from "../../server/swarm-spawn";
import { ensureTeamStorage } from "../../server/team-environment";
import { createTeamSendMessageTool, readTeamFeed } from "../../server/team-messenger";
import { behaviourDifferences } from "../../shared/kernel-rpc";
import { MEMBER_LABEL } from "../../shared/research-team";
import { shadowOperations } from "../../shared/shadow-rpc";
import { teamKernelFeedFile } from "../../shared/team-storage";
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
  paseo.agents.ref = ((id: string) => {
    const agent = ref(id);
    return { ...agent, queue: { list: async () => ({ items: [] }) } };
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
  const runtime = new PrimaryRuntime({ read: async () => ({ status: "ready", revision: "1", values }) }, x.paths, async () => true, undefined,
      api => paseoEnrolmentPorts(api, control), undefined, line => { lines.push(line); });
  onTestFinished(() => runtime.stop());
  /** What the runtime answers once the constant is true. */
  const switched: SwitchedSwarms = {
    switched: async (api, target) => await nativeFence(api, target) ? runtime["findSwitched"](api, target) : undefined,
    stopWhileSwitching: (...args) => runtime["stopOpenSwitch"](...args), stopPending: (...args) => runtime["savedStop"](...args),
    opened: (...args) => runtime["recordOpened"](...args), unsavedMessages: (...args) => runtime["stillInKernel"](...args),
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
  return { ...x, switched, confirmReport, approveNext, runtime, key, teamId, agent, send, approveRun, feed };
}

it.skipIf(!!skip)("keeps both original session IDs and the delivery ID across a second kernel period", async () => {
  let helper!: Awaited<ReturnType<typeof addGeneratedMember>>;
  const x = await plugin(async ({ fixture }) => { helper = await addGeneratedMember(fixture, "research", "helper"); });
  const workspace = { workspaceId };
  const approve = async (run: Promise<unknown>, state: "switched" | "returned") => {
    await Promise.race([x.approveRun(), run]);
    await expect(run).resolves.toMatchObject({ state });
  };
  const switchToKernel = () => approve(x.runtime["runSwitch"](workspace, x.paseo, {}), "switched");
  const handBack = () => approve(x.runtime["runHandback"](x.key, x.paseo, { nativeMode: "shadow" }), "returned");
  const copy = async () => {
    await x.feed();
    const text = await readFile(join(x.fixture.root, teamKernelFeedFile(x.teamId)), "utf8");
    return text.trimEnd().split("\n").map(line => JSON.parse(line));
  };
  const wait = { timeout: 30_000, interval: 100 };
  await switchToKernel();
  await expect(x.send("First period", "lead", "helper")).resolves.toMatchObject({ structuredContent: { seq: 1 } });
  const earlier = await vi.waitFor(async () => {
    const feed = await x.feed();
    expect(feed).toMatchObject({ kernel: { state: "connected" }, messages: [{
      seq: 1, fromAgentId: x.agent("lead").id, toAgentId: helper.agentId, deliveryStatus: "delivered",
    }] });
    return feed.messages[0]!;
  }, wait);
  await stopGenerated(workspace, x.context, x.switched);
  await vi.waitFor(() => expect(x.agent("helper").archivedAt).toBeTruthy(), wait);
  await handBack();
  await vi.waitFor(async () => expect(await copy()).toEqual([earlier]), wait);

  const row = x.row()!;
  await x.act({ action: "apply", workspaceId });
  await x.approveNext("policy.commit");
  await x.approveNext("shadow.window.open");
  await vi.waitFor(() => expect(x.row()!.window?.id).not.toBe(row.window?.id), wait);
  await x.settled({ baseline: true, window: true });
  await x.confirmReport();
  expect(x.row()!.baselineRevision).toBe(row.baselineRevision + 1);
  expect((await x.runtime["runCheck"](workspaceId, x.paseo)).reasons).toEqual([]);
  await switchToKernel();
  const live = await x.feed();
  expect(live.kernel?.state).toBe("connected");
  expect(live.messages).toEqual([earlier]);

  // A fresh delivery proves that the second hand-back wrote the file again.
  await expect(x.send("Second period")).resolves.toMatchObject({ structuredContent: { seq: 2 } });
  await vi.waitFor(async () => expect((await x.feed()).messages[1]).toMatchObject({ seq: 2, deliveryStatus: "delivered" }), wait);
  await handBack();
  await vi.waitFor(async () => expect(await copy()).toMatchObject([earlier, { seq: 2, deliveryStatus: "delivered" }]), wait);
}, 300_000);


it.skipIf(!!skip)("rejects a definition edit made between Apply and the kernel commit", async () => {
  const x = await plugin();
  const row = x.row()!;
  const definition = join(x.fixture.root, row.definition);
  const { goal: _goal, ...team } = parse(await readFile(definition, "utf8"));
  const handwritten = `# Team definition\n${JSON.stringify(team, null, 4)}\n`;
  await writeFile(definition, handwritten);
  await x.act({ action: "apply", workspaceId });
  await x.waiting("policy.commit");
  const applied = await readFile(definition, "utf8");
  expect(applied).not.toBe(handwritten);

  // A comment changes the file bytes while leaving the approved Policy intact.
  const edited = `${applied}# Edited after Apply and before the kernel commit\n`;
  await writeFile(definition, edited);
  await x.approveNext("policy.commit");
  await x.approveNext("shadow.window.open");
  await vi.waitFor(() => {
    expect(x.row()!.baselineRevision).toBe(row.baselineRevision + 1);
    expect(x.row()!.window?.id).not.toBe(row.window?.id);
  }, { timeout: 30_000, interval: 100 });
  expect(await readFile(definition, "utf8")).toBe(edited);

  // Wait for the drift observation before restoring the bytes. It invalidates the baseline independently.
  const check = () => x.runtime["runCheck"](workspaceId, x.paseo);
  await x.settled({ baseline: false, window: true });
  const changed = await check();
  expect(changed.reasons).toEqual(expect.arrayContaining([{ reason: "definition_changed" }, { reason: "baseline_missing" }]));
  const start = (shown: Awaited<ReturnType<typeof check>>) => x.runtime["startRun"]({
    workspaceId, to: "kernel", digest: checkDigest(shown), confirmed: [...behaviourDifferences], endBackgroundWork: false,
  }, x.paseo);

  await writeFile(definition, applied);
  const restored = await check();
  expect(restored.reasons).toEqual([{ reason: "baseline_missing" }]);
  await expect(start(restored)).resolves.toEqual({ state: "refused", reason: "baseline_missing" });

  const editedWindow = x.row()!.window?.id;
  await x.act({ action: "apply", workspaceId });
  await x.approveNext("policy.commit");
  await x.approveNext("shadow.window.open");
  await vi.waitFor(() => expect(x.row()!.window?.id).not.toBe(editedWindow), { timeout: 30_000, interval: 100 });
  await x.settled({ baseline: true, window: true });
  await x.confirmReport();
  expect(x.row()!.baselineRevision).toBe(row.baselineRevision + 2);
  expect((await check()).reasons).toEqual([]);
}, 180_000);
