// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/loop-wire.e2e.test.ts
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { KernelV03Params } from "../../server/kernel-client";
import type { DrainHost } from "../../server/primary/drain";
import { EffectGate } from "../../server/primary/effect-gate";
import { WorkerGeneration } from "../../server/primary/generation";
import { ManagedPrimary } from "../../server/primary/managed";
import { deferred } from "../fixtures/async";
import { operatorPtySkipReason } from "../kernel-client/operator-pty";
import { approve, binary, digest, placement } from "./kernel-fixture";
import type { LoopProcessEvent, LoopProcessInput } from "./loop-process";
import { adopt, cutover, drainHost, queueMessages, spawning, spawningSource } from "./switched-fixture";

type Cutover = Awaited<ReturnType<typeof cutover>>;
type Send = DrainHost["messages"]["send"];
type Session = KernelV03Params<"driver.occupancy">["sessions"][number]["session"];
const slow = 90_000;
/** What the loops and the kernel show, for a failed wait. The kernel is gone before vitest's own failure hook runs. */
let explain: (() => Promise<string>)[] = [];
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 45_000, interval: 100 }).catch(async error => {
  console.log((await Promise.all(explain.map(one => one().catch(String)))).join("\n"));
  throw error;
});
const handedOff = { kind: "handed_off", evidence: "fixture-accepted" } as const;

/**
 * With the kernel's default lease. On a slow disk, saving a record can take longer than the short lease of the fixture, and
 * the message then stays with the human unsent. No case here waits for a lease to lapse.
 * Under constant writes to a slow card, the takeover cases end correctly but can take longer than `slow` and then fail by time.
 */
const switched = (text?: string, approved?: Parameters<typeof cutover>[1]) => cutover(text, approved, 120_000);

/** The production loop of one plugin process, with a fake native side. */
function startLoop(x: Cutover, worker: WorkerGeneration, session: Session, send: Send, find: DrainHost["messages"]["find"] = async () => undefined,
  lifecycle: Partial<Pick<DrainHost, "intents" | "target">> = {}) {
  const { fence } = x.open();
  const gate = new EffectGate(Date.now, worker);
  const managed = new ManagedPrimary(fence, gate, x.enrolment.ports);
  const host = { ...drainHost(session, send), ...lifecycle };
  host.messages.find = find;
  const lines: string[] = [];
  managed.serve({ worker, host, log: line => { lines.push(line); }, connect: async wake => ({
    operator: x.kernel.client("operator", x.operatorToken, { versions: ["0.3"] }), driver: x.openDriver(wake) }) });
  onTestFinished(async () => { await managed.stopServing(1_000); });
  explain.push(async () => lines.join("\n"), async () => {
    const operator = await x.openOperator();
    const { messages } = await operator.request("message.list", { swarm_id: x.swarm.swarm_id });
    return JSON.stringify([await operator.request("swarm.status", { swarm_id: x.swarm.swarm_id }), messages], null, 1);
  });
  return { managed, lines, pending: () => gate.pending(fence), state: () => managed.loopStatus!.state };
}

const newWorker = async (x: Cutover) => (await WorkerGeneration.start(x.root, x.enrolment.control()))!;
const sendSpy = (answer: Send = async (_command, confirm) => { await confirm(); return handedOff; }) => vi.fn<Send>(answer);
const sent = (send: ReturnType<typeof sendSpy>) => send.mock.calls.map(([command]) => command.message.summary);

/** `queueMessages` sends the only messages on this node, so their sequence numbers start at 1. */
const messages = (x: Cutover, count: number) => Promise.all(Array.from({ length: count }, async (_, index) =>
  (await x.operator.request("message.get", { message_id: { swarm_id: x.swarm.swarm_id, origin_node: x.scope.nodeId, origin_seq: index + 1 } })).message));
const states = async (x: Cutover, count: number) =>
  Object.fromEntries((await messages(x, count)).map(({ summary, delivery }) => [summary, delivery.state]));

async function requeue(x: Cutover, summary: string, count: number) {
  const { delivery } = (await messages(x, count)).find(message => message.summary === summary)!;
  const params: KernelV03Params<"delivery.resolve"> = { ...x.swarm, delivery_id: delivery.delivery_id, action: "requeue", accept_duplicate: true,
    operation_id: `requeue-${delivery.delivery_id}` };
  await approve(x, "delivery.resolve", params, x.passphrase);
  await expect(x.operator.request("delivery.resolve", params)).resolves.toEqual({ state: "queued" });
}

/** A real second process, because a paused worker holds its locks and its connection. */
function startProcess(input: LoopProcessInput) {
  const script = `import { runnerImport } from "vite"; await runnerImport(${JSON.stringify(fileURLToPath(new URL("./loop-process.ts", import.meta.url)))}, { configFile: false, logLevel: "error" });`;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script],
    { cwd: fileURLToPath(new URL("../..", import.meta.url)), stdio: ["ignore", "ignore", "inherit", "ipc"] });
  onTestFinished(() => { child.kill("SIGKILL"); });
  const events: LoopProcessEvent[] = [];
  child.on("message", event => { events.push(event as LoopProcessEvent); });
  explain.push(async () => JSON.stringify(events));
  // Node keeps this message in the channel until the script listens.
  child.send(input);
  return { events, resume: () => { child.send("resume"); } };
}

const skip = !binary ? "set SWARM_KERNEL_BIN to a kernel executable" : operatorPtySkipReason;
describe.skipIf(!!skip)(`Kernel delivery loop over the kernel 0.3 socket${skip ? ` (skipped: ${skip})` : ""}`, () => {
  beforeEach(() => { explain = []; });

  it.each([["before", "verify", 0], ["after", "send", 1]] as const)(
    "lets only the newer plugin process act when the older one stops %s the last check", async (_label, pauseAt, late) => {
      const x = await switched();
      const { sessions } = await queueMessages(x, 2);
      const session = sessions.get("worker")!;
      const old = startProcess({ root: x.root, scope: x.scope, control: x.enrolment.control(), operatorToken: x.operatorToken,
        driverToken: x.driverToken, session, pauseAt });
      await until(() => expect(old.events.map(event => event.kind)).toContain("paused"));

      const send = sendSpy();
      const loop = startLoop(x, await newWorker(x), session, send);
      await until(() => expect(sent(send)).toEqual(["Queued message 2"]));
      await until(async () => {
        expect(await loop.pending()).toBeUndefined();
        expect(await states(x, 2)).toEqual({ "Queued message 1": "uncertain", "Queued message 2": "handed_off" });
      });

      old.resume();
      await until(() => expect(old.events).toContainEqual({ kind: "log", line: expect.stringContaining("blocked (stale_worker)") }));
      // A call that had already passed the last check cannot be taken back. The older process does nothing after it.
      expect(old.events.filter(event => event.kind === "sent")).toHaveLength(late);
      expect(old.events.filter(event => event.kind === "failed")).toEqual([]);
      expect(await loop.pending()).toBeUndefined();

      // Only the human sends it again, and the newer process does so once.
      expect(sent(send)).toEqual(["Queued message 2"]);
      await requeue(x, "Queued message 1", 2);
      await until(async () => expect(await states(x, 2)).toEqual({ "Queued message 1": "handed_off", "Queued message 2": "handed_off" }));
      expect(sent(send)).toEqual(["Queued message 2", "Queued message 1"]);
      expect(old.events.filter(event => event.kind === "sent")).toHaveLength(late);
    }, slow);

  it.each(["killed", "blocked"] as const)("waits while the kernel is %s, then reports the finished send and goes on", async outage => {
    const x = await switched();
    const { worker, sessions } = await queueMessages(x, 2);
    const send = sendSpy(async (command, confirm) => {
      await confirm();
      if (command.message.summary === "Queued message 1") {
        if (outage === "killed") await x.kernel.stop("SIGKILL");
        else x.kernel.signal("SIGSTOP");
      }
      return handedOff;
    });
    const loop = startLoop(x, worker, sessions.get("worker")!, send);
    await until(() => expect(["waiting", "blocked"]).toContain(loop.state()));
    expect(await loop.pending()).toMatchObject({ kind: "delivery" });
    expect(sent(send)).toEqual(["Queued message 1"]);

    if (outage === "killed") await x.kernel.start();
    else x.kernel.signal("SIGCONT");
    const next = { ...x, operator: await x.openOperator() };
    await until(async () => expect(await states(next, 2)).toEqual({ "Queued message 1": "handed_off", "Queued message 2": "handed_off" }));
    expect(sent(send)).toEqual(["Queued message 1", "Queued message 2"]);
    await until(async () => {
      expect(loop.state()).toBe("running");
      expect(await loop.pending()).toBeUndefined();
    });
  }, slow);

  it("holds an unclear send, goes on with the next message, and looks before it sends again", async () => {
    const x = await switched();
    const { worker, sessions } = await queueMessages(x, 2);
    let arrived = false;
    const send = sendSpy(async (command, confirm) => {
      await confirm();
      if (command.message.summary === "Queued message 1") throw new Error("The fixture lost the answer.");
      return handedOff;
    });
    const loop = startLoop(x, worker, sessions.get("worker")!, send, async () => arrived ? "timeline" : undefined);
    await until(async () => expect(await states(x, 2)).toEqual({ "Queued message 1": "uncertain", "Queued message 2": "handed_off" }));
    expect(sent(send)).toEqual(["Queued message 1", "Queued message 2"]);

    // It did arrive after all, so the human's requeue ends without another send.
    arrived = true;
    await requeue(x, "Queued message 1", 2);
    await until(async () => expect(await states(x, 2)).toMatchObject({ "Queued message 1": "handed_off" }));
    expect(send).toHaveBeenCalledTimes(2);
    await until(async () => expect(await loop.pending()).toBeUndefined());
  }, slow);

  it("serves an adopted Swarm although a send of the revoked Driver never ended", async () => {
    const x = await switched();
    const { worker, sessions } = await queueMessages(x, 1);
    const session = sessions.get("worker")!;
    const hanging = deferred<void>();
    onTestFinished(() => hanging.resolve());
    const first = startLoop(x, worker, session, sendSpy(async (_command, confirm) => {
      await confirm();
      await hanging.promise;
      return { kind: "unknown" };
    }));
    await until(async () => expect(await first.pending()).toMatchObject({ principalId: x.driverId }));
    await expect(first.managed.stopServing(100)).resolves.toBe(false);

    const { next } = await adopt(x);
    const send = sendSpy();
    const loop = startLoop(next, await newWorker(next), session, send);
    await until(async () => {
      expect(loop.state()).toBe("running");
      expect(await loop.pending()).toBeUndefined();
    });
    // The new Driver can prove nothing about this message, so it stays with the human.
    expect(await states(next, 1)).toEqual({ "Queued message 1": "uncertain" });
    expect(send).not.toHaveBeenCalled();
  }, slow);

  // Before P3-34 the kernel ignores evidence for an uncertain intent, and these cases stay `uncertain`.
  it.each((["archive", "cleanup"] as const).flatMap(kind => [
    [kind, "done before its report was lost", "done"], [kind, "refused before its report was lost", "failed"], [kind, "unclear, but its session has ended", "done"],
  ] as const))("closes an %s that was %s, and goes on", async (kind, result, state) => {
    const x = await switched(spawningSource, spawning);
    const { swarm } = x;
    const { worker, sessions } = await queueMessages(x, 1, spawning, async (attachment, bound) => {
      await expect(attachment.request("member.spawn", { ...swarm, parent: bound.get("lead")!, member_id: "helper", provider: "claude", grants: [],
        request_digest: digest, launch_digest: digest, prompt_digest: digest, replay_key: "spawn-helper", operation_id: "spawn-helper" }))
        .resolves.toMatchObject({ outcome: "admitted" });
      const [create] = (await attachment.request("driver.intents", { ...swarm, max: 1 })).intents;
      // A create that was leased but never bound may have started a session, so ending the member asks for a cleanup.
      if (kind === "archive") await attachment.request("session.bind", { ...swarm, member_id: "helper", intent_id: create!.intent_id,
        binding: { kind: "paseo", agent_id: "agent-helper" }, operation_id: "bind-helper" });
    });
    await x.operator.request("member.terminate", { ...swarm, scope: "stop_all", operation_id: "fixture-stop" });
    const { record, policy_revision } = await x.operator.request("swarm.mode.get", swarm);

    const lost = result.endsWith("lost");
    const execute = vi.fn<DrainHost["intents"]["execute"]>(async () => {
      if (!lost) throw new Error("The fixture lost the answer.");
      await x.kernel.stop("SIGKILL");
      return state === "done" ? { kind: "done", evidence: "fixture-archived" }
        : { kind: "refused", reason: "fixture_refusal", retryable: false, evidence: "fixture-refused" };
    });
    const ended = vi.fn<NonNullable<DrainHost["intents"]["ended"]>>(async () => "fixture-ended");
    const send = sendSpy();
    const loop = startLoop(x, worker, sessions.get("worker")!, send, undefined, {
      intents: { verify: async () => true, execute, lookup: async () => ({ state: "unknown" }), ended },
      target: ({ member_id, generation, expected_session: session, binding }) => ({ policyRevision: policy_revision,
        placementRevision: record.placement_revision, projectRef: placement.project_ref, workspaceRef: placement.workspace_ref,
        member: { id: member_id!, generation, session, binding } }),
    });
    let operator = x.operator;
    if (lost) {
      await until(() => expect(execute).toHaveBeenCalledOnce());
      await until(() => expect(["waiting", "blocked"]).toContain(loop.state()));
      await x.kernel.start();
      operator = await x.openOperator();
    }
    await until(async () => {
      const { intents } = await operator.request("intent.list", { ...swarm, member_id: "helper" });
      const found = intents.filter(intent => intent.kind === kind);
      expect(found.map(intent => [intent.state, intent.reason])).toEqual([[state, undefined]]);
      expect(await loop.pending()).toBeUndefined();
    });
    await until(() => expect(sent(send)).toEqual(["Queued message 1"]));
    expect([execute.mock.calls.length, ended.mock.calls.length]).toEqual([1, lost ? 0 : 1]);
  }, slow);
});
