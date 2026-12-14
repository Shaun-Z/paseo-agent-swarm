// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/availability.e2e.test.ts
import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { DriverAttachment } from "../../server/primary/attachment";
import type { KernelV03Params } from "../../server/kernel-client";
import { openOutages, recordTurn, registerOutages, releaseMember } from "../../server/member-outage";
import { exclusive, readResearch } from "../../server/research-team";
import { openMessageOutbox, outboxLock, type QueueScope } from "../../server/provider-queue";
import { registerConcurrencyHooks, setTeamConcurrency, wakeTeamQueue } from "../../server/team-messenger";
import { hold } from "../fixtures/async";
import { workspaceId } from "../shadow/passphrase-fixture";
import { plugin, skip } from "./plugin-fixture";

/** The log of the plugin, for a failed wait. */
let explain = async () => "";
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 100 }).catch(async error => {
  console.log(await explain());
  throw error;
});

/** A Swarm under the real kernel. Turns end only where a test says so, and Paseo's hook is called by hand. */
const switched = (...prepare: Parameters<typeof plugin>) => swarm(prepare);

/** With `before`, the members work under Paseo first. It returns the messages that the user gives up. */
async function swarm(prepare: Parameters<typeof plugin>, before?: (x: Awaited<ReturnType<typeof plugin>>, scope: QueueScope) => Promise<ReadonlySet<number>>) {
  const notices: string[] = [];
  const notifications = { send: async ({ title, body }: { title: string; body: string }) => { notices.push(`${title}: ${body}`); return { status: "sent" }; } };
  for (const stop of [registerOutages({ notifications } as never), registerConcurrencyHooks({ notifications, addHook: () => () => {} } as never)]) onTestFinished(stop);
  const x = await plugin(...prepare);
  const scope = { root: await realpath(x.root), projectId: "prj_1", workspaceId, teamId: x.teamId };
  const givenUp = await before?.(x, scope);
  const there = x.runtime["runSwitch"]({ workspaceId }, x.paseo, { givenUp });
  await Promise.race([x.approveRun(), there]);
  const result = await there;
  expect(result).toMatchObject({ state: "switched" });
  const end = (memberId: string, outcome: object) => recordTurn(scope, x.paseo, { agentId: x.agent(memberId).id, memberId, provider: "claude",
    turnId: randomUUID(), outcome: outcome as never });
  const token = (await readFile(x.values.operatorTokenPath, "utf8")).trim();
  const open = () => x.kernel.client("operator", token, { versions: ["0.3"], capabilities: ["availability"] }).openV03();
  let operator = await open();
  explain = async () => [...x.lines, JSON.stringify(await openOutages(scope)), JSON.stringify((await openMessageOutbox(scope, true)).items),
    // After a hand-back, the kernel refuses this.
    await operator.request("swarm.status", { swarm_id: x.row()!.swarmId }).then(JSON.stringify, String)].join("\n");
  return { ...x, result, notices, capable: operator.session.capabilities.includes("availability"),
    scope,
    status: () => operator.request("swarm.status", { swarm_id: x.row()!.swarmId }),
    release: (memberId: string) => operator.request("member.release", { swarm_id: x.row()!.swarmId, member_id: memberId, operation_id: randomUUID() }),
    reopen: async () => { operator = await open(); },
    fail: (memberId: string, message: string) => end(memberId, { kind: "failed", error: { message } }),
    // A send that is not confirmed can still reach the kernel, so the deliveries alone do not show the error.
    send: async (...args: Parameters<typeof x.send>) => {
      const answer = await x.send(...args);
      expect(answer).not.toHaveProperty("isError");
      return answer;
    },
    good: (memberId: string) => end(memberId, { kind: "completed" }),
    got: () => x.sends.map(({ agentId, text }) => `${agentId === x.agent("coder-a").id ? "coder-a" : "other"}:${/Summary: (.*)/.exec(text)![1]}`),
    availability: async (memberId: string) => (await operator.request("swarm.status", { swarm_id: x.row()!.swarmId })).members.find(row => row.member_id === memberId)?.availability };
}

describe.skipIf(!!skip)(`members that cannot work, under the real kernel${skip ? ` (skipped: ${skip})` : ""}`, () => {
  it("holds the messages of a member whose turn failed, and delivers them after a good turn", async context => {
    const x = await switched();
    if (!x.capable) return context.skip("this kernel does not know SPEC 14.15");
    await x.fail("coder-a", "Not logged in · Please run /login");
    await until(async () => expect(await x.availability("coder-a")).toMatchObject({ state: "unavailable", reason: "signed_out" }));
    for (const text of ["One", "Two"]) await x.send(text);
    await x.send("For the other", "lead", "coder-b");
    await until(() => expect(x.got()).toEqual(["other:For the other"]));
    await until(async () => expect(await x.availability("coder-a")).toMatchObject({ held: 2 }));
    expect(x.got()).toEqual(["other:For the other"]);
    await x.good("coder-a");
    await until(() => expect(x.got()).toEqual(["other:For the other", "coder-a:One", "coder-a:Two"]));
    expect(await x.availability("coder-a")).toBeUndefined();
  }, 180_000);

  it("sends one message as a test and no second one before its turn was reported", async context => {
    const x = await switched();
    if (!x.capable) return context.skip("this kernel does not know SPEC 14.15");
    await x.fail("coder-a", "odd error");
    await until(async () => expect(await x.availability("coder-a")).toMatchObject({ state: "probing" }));
    for (const text of ["One", "Two"]) await x.send(text);
    await until(() => expect(x.got()).toEqual(["coder-a:One"]));
    // Paseo shows the session as idle, but no turn was reported. The loop looks several times in this time.
    await new Promise(resolve => setTimeout(resolve, 8_000));
    expect(x.got()).toEqual(["coder-a:One"]);
    await x.fail("coder-a", "odd error");
    await until(async () => expect(await x.availability("coder-a")).toMatchObject({ state: "unavailable", held: 1 }));
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(x.got()).toEqual(["coder-a:One"]);
    await x.good("coder-a");
    await until(() => expect(x.got()).toEqual(["coder-a:One", "coder-a:Two"]));
  }, 180_000);

  it("goes on when the turn of a test is never reported", async context => {
    const x = await switched();
    if (!x.capable) return context.skip("this kernel does not know SPEC 14.15");
    await x.fail("coder-a", "odd error");
    await until(async () => expect(await x.availability("coder-a")).toMatchObject({ state: "probing" }));
    for (const text of ["One", "Two"]) await x.send(text);
    await until(() => expect(x.got()).toEqual(["coder-a:One"]));
    const first = Date.now();
    await vi.waitFor(() => expect(x.got()).toEqual(["coder-a:One", "coder-a:Two"]), { timeout: 60_000, interval: 200 });
    expect(Date.now() - first).toBeGreaterThan(25_000);
  }, 180_000);

  it("tells a kernel that was away about the failure before it leases anything", async context => {
    const x = await switched();
    if (!x.capable) return context.skip("this kernel does not know SPEC 14.15");
    // Queued while the member is out, so that a message waits when the kernel comes back.
    await x.fail("coder-a", "Not logged in · Please run /login");
    await until(async () => expect(await x.availability("coder-a")).toMatchObject({ state: "unavailable" }));
    await x.send("One");
    await x.kernel.stop("SIGKILL");
    await x.good("coder-a");
    await x.fail("coder-a", "You've hit your weekly limit");
    await x.kernel.start();
    await x.reopen();
    await until(async () => expect(await x.availability("coder-a")).toMatchObject({ state: "unavailable", reason: "usage_limit", held: 1 }));
    expect(x.got()).toEqual([]);
  }, 180_000);

  it("keeps a manual probe through reattach and waits for the failed-turn hook before the next delivery", async context => {
    const x = await switched();
    if (!x.capable) return context.skip("this kernel does not know SPEC 14.15");
    await x.fail("coder-a", "Not logged in · Please run /login");
    await until(async () => expect(await x.availability("coder-a")).toMatchObject({ state: "unavailable" }));
    expect(await x.release("coder-a")).toEqual({ released: true });
    await x.kernel.stop("SIGKILL");
    await x.kernel.start();
    await x.reopen();
    expect(await x.availability("coder-a")).toMatchObject({ state: "probing" });
    await x.send("One");
    await x.send("Two");
    await until(() => expect(x.got()).toEqual(["coder-a:One"]));
    await until(async () => expect((await openOutages(x.scope)).find("coder-a")?.probe?.idleSince).toEqual(expect.any(Number)));

    const hooks = new Map<string, (event: never, context: never) => Promise<void>>();
    const wake = vi.fn();
    onTestFinished(registerConcurrencyHooks({
      addHook: (name: string, handler: never) => { hooks.set(name, handler); }, notifications: {},
    } as never, undefined, wake));
    const lock = hold();
    const held = exclusive(outboxLock(x.scope), async () => { lock.markReached(); await lock.wait; });
    const finish = (outcome: object) => hooks.get("agent.turn.after")!({
      agent: { id: x.agent("coder-a").id, workspaceId }, turnId: randomUUID(), outcome,
    } as never, { paseo: x.paseo } as never);
    await lock.reached;
    try {
      await finish({ kind: "failed", error: { message: "Not logged in · Please run /login" } });
      await x.send("Peer", "lead", "coder-b");
      await until(() => expect(x.got()).toEqual(["coder-a:One", "other:Peer"]));
      expect(wake).not.toHaveBeenCalled();
      expect(await x.availability("coder-a")).toMatchObject({ state: "probing", held: 1 });
    } finally {
      lock.release();
      await held;
    }
    await until(() => expect(wake).toHaveBeenCalledOnce());
    await until(async () => expect(await x.availability("coder-a")).toMatchObject({ state: "unavailable", held: 1 }));
    expect(x.got()).toEqual(["coder-a:One", "other:Peer"]);
    await finish({ kind: "completed" });
    await until(() => expect(x.got()).toEqual(["coder-a:One", "other:Peer", "coder-a:Two"]));
  }, 180_000);

  it("reports a pending failure during hand-back and the kernel refuses it once native authority returns", async context => {
    const x = await switched();
    if (!x.capable) return context.skip("this kernel does not know SPEC 14.15");
    await until(async () => expect((await x.runtime["readState"](workspaceId, x.paseo)).kernel?.delivery?.state).toBe("running"));

    const request = DriverAttachment.prototype.request;
    let accepted: KernelV03Params<"driver.availability"> | undefined;
    let recorded = false;
    const spy = vi.spyOn(DriverAttachment.prototype, "request").mockImplementation(async function (this: DriverAttachment, method, params) {
      if (!recorded && method === "swarm.status" && (await x.status()).record.transition?.phase === "draining_out") {
        recorded = true;
        await x.fail("coder-a", "Not logged in · Please run /login");
      }
      const result = await request.call(this, method, params);
      if (method === "driver.availability") accepted = params as KernelV03Params<"driver.availability">;
      return result;
    });
    onTestFinished(() => spy.mockRestore());
    const back = x.runtime["runHandback"](x.key, x.paseo, { nativeMode: "shadow" });
    await Promise.race([x.approveRun(), back]);
    await expect(back).resolves.toMatchObject({ state: "returned" });
    expect(accepted).toMatchObject({ state: "unavailable", reason: "signed_out" });

    const token = (await readFile(x.values.driverTokenPath, "utf8")).trim();
    const client = x.kernel.client("driver", token, { versions: ["0.3"], capabilities: ["availability"] });
    onTestFinished(() => client.close());
    const driver = await client.openV03();
    await expect(driver.request("driver.availability", accepted!)).rejects.toMatchObject({ code: "conflict", reason: "not_kernel_primary" });
  }, 180_000);

  it("shows the kernel's state, tells the sender and the user, and releases the member for one message", async context => {
    const x = await switched();
    if (!x.capable) return context.skip("this kernel does not know SPEC 14.15");
    const shown = async () => (await readResearch({ workspaceId }, x.context, x.switched)).members.find(member => member.id === "coder-a")!.outage;
    await x.fail("coder-a", "You've hit your weekly limit");
    await until(async () => expect(await shown()).toMatchObject({ state: "unavailable", reason: "usage_limit", waiting: 0 }));
    expect((await x.send("One")).text).toMatch(/waits because coder-a cannot work now\. It can probably work again in about (29|30) min\.$/);
    await x.send("Two");
    expect(await shown()).toMatchObject({ waiting: 2 });
    await until(() => expect(x.notices).toEqual([expect.stringContaining("the usage limit is reached")]));
    expect(x.got()).toEqual([]);
    await expect(releaseMember({ workspaceId, memberId: "coder-a" }, x.context, x.switched)).resolves.toEqual({ released: true });
    await until(() => expect(x.got()).toEqual(["coder-a:One"]));
    expect(await shown()).toMatchObject({ state: "probing", waiting: 1 });
    await x.kernel.stop("SIGKILL");
    await until(async () => expect(await shown()).toMatchObject({ lastKnown: true }));
    await expect(releaseMember({ workspaceId, memberId: "coder-a" }, x.context, x.switched)).rejects.toThrow();
  }, 180_000);

  it("tells the user and the sender of a message that expired in the kernel", async context => {
    const x = await switched(async ({ context }) => {
      await setTeamConcurrency({ workspaceId, policy: { perProvider: { test: 1 }, expiryMinutes: 1 } }, context);
    });
    if (!x.capable) return context.skip("this kernel does not know SPEC 14.15");
    // The sender is at work and has the only slot of the provider.
    x.agent("lead").status = "running";
    const { structuredContent } = await x.send("Late");
    await vi.waitFor(() => expect(x.notices).toEqual([`Swarm message expired: Your message #${structuredContent!.seq} to coder-a expired after 1 min.`]), { timeout: 150_000, interval: 500 });
    expect(x.got()).toEqual([]);
    x.agent("lead").status = "idle";
    expect((await x.send("Next")).text).toContain(`Note: Your message #${structuredContent!.seq} to coder-a expired after 1 min.`);
    expect((await x.send("Last")).text).not.toContain("Note:");
  }, 240_000);

  it("switches and hands back while a member is out: nothing is sent to it, and the user and the senders know what ended", async context => {
    const failed = (scope: QueueScope, x: Awaited<ReturnType<typeof plugin>>) => recordTurn(scope, x.paseo, { agentId: x.agent("coder-a").id, memberId: "coder-a", provider: "claude",
      turnId: randomUUID(), outcome: { kind: "failed", error: { message: "Not logged in · Please run /login" } } as never });
    let started = 0;
    const x = await swarm([], async (x, scope) => {
      await failed(scope, x);
      await x.send("Native");
      const { waiting } = await x.runtime["runCheck"](workspaceId, x.paseo);
      expect(waiting).toEqual([expect.objectContaining({ to: "coder-a", summary: "Native", out: true })]);
      started = Date.now();
      return new Set(waiting.map(({ seq }) => seq));
    });
    // Less than the time that a waiting message gets.
    expect(Date.now() - started).toBeLessThan(55_000);
    expect(x.result).toMatchObject({ messages: [{ to: "coder-a", summary: "Native", outcome: "not_sent" }] });
    expect(x.got()).toEqual([]);
    if (!x.capable) return context.skip("this kernel does not know SPEC 14.15");
    await until(async () => expect(await x.availability("coder-a")).toMatchObject({ state: "unavailable", reason: "signed_out" }));
    const { structuredContent } = await x.send("Held");
    await x.send("Peer", "lead", "coder-b");
    await until(() => expect(x.got()).toEqual(["other:Peer"]));
    expect(await x.runtime["readHeld"](workspaceId, x.paseo)).toEqual({ state: "read", messages: [{ seq: structuredContent!.seq, from: "lead", to: "coder-a", summary: "Held" }] });
    const back = x.runtime["runHandback"](x.key, x.paseo, { nativeMode: "shadow" });
    await Promise.race([x.approveRun(), back]);
    await expect(back).resolves.toMatchObject({ state: "returned" });
    const ended = `Your message #${structuredContent!.seq} to coder-a was not delivered before this Swarm returned to Paseo.`;
    await until(() => expect(x.notices).toContain(`Swarm message expired: ${ended}`));
    // Paseo's side knows about the outage and holds the next message itself.
    const next = await x.send("Next");
    expect(next.text).toContain(ended);
    expect(next.structuredContent).toMatchObject({ deliveryStatus: "queued", recipientAvailability: { state: "unavailable" } });
    expect(x.got()).toEqual(["other:Peer"]);
    expect(x.notices.filter(text => text.includes(ended))).toHaveLength(1);
    await x.good("coder-a");
    // The hook for a finished turn does this after it has recorded the turn.
    wakeTeamQueue(x.scope, x.paseo);
    await until(() => expect(x.got()).toEqual(["other:Peer", "coder-a:Next"]));
  }, 240_000);

  it("lists a message that waited the whole time of the switch for a member that is out", async () => {
    const x = await swarm([], async (x, scope) => {
      await recordTurn(scope, x.paseo, { agentId: x.agent("coder-a").id, memberId: "coder-a", provider: "claude", turnId: randomUUID(),
        outcome: { kind: "failed", error: { message: "Not logged in · Please run /login" } } as never });
      await x.send("Waits");
      // The user was not asked about this one, for example because the member failed after the check.
      return new Set();
    });
    expect(x.result).toMatchObject({ messages: [{ to: "coder-a", summary: "Waits", outcome: "not_sent" }] });
    expect(x.got()).toEqual([]);
  }, 240_000);

  it("delivers as before over a kernel without this capability", async context => {
    const x = await switched();
    if (x.capable) return context.skip("this kernel knows SPEC 14.15");
    await x.fail("coder-a", "Not logged in · Please run /login");
    for (const text of ["One", "Two"]) await x.send(text);
    await until(() => expect(x.got()).toEqual(["coder-a:One", "coder-a:Two"]));
    expect(x.lines.join("\n")).not.toMatch(/waiting|blocked/);
  }, 180_000);
});
