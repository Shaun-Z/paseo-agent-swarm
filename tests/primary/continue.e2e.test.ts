// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/continue.e2e.test.ts
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { setAutomaticContinue } from "../../server/member-continue";
import { checkOutages, openOutages, recordTurn, registerOutages, releaseMember } from "../../server/member-outage";
import type { QueueScope } from "../../server/provider-queue";
import { readResearch } from "../../server/research-team";
import { registerConcurrencyHooks, wakeTeamQueue } from "../../server/team-messenger";
import { CONTINUE_ID } from "../../shared/member-outage";
import { hold } from "../fixtures/async";
import { workspaceId } from "../shadow/passphrase-fixture";
import { plugin, skip } from "./plugin-fixture";

// The fixture's provider "test" has no known error texts. The record must name the provider of the session, or the last look refuses it.
vi.mock("../../shared/member-outage", async original => {
  const actual = await original<typeof import("../../shared/member-outage")>();
  return { ...actual, outageReason: (_provider: string, error: Parameters<typeof actual.outageReason>[1]) => actual.outageReason("claude", error) };
});

const network = "Unable to connect to API", signedOut = "Not logged in · Please run /login";
const until = <T>(check: () => T | Promise<T>, timeout = 30_000) => vi.waitFor(check, { timeout, interval: 100 });

/** A Swarm with a real kernel, which serves it after `toKernel`. Paseo is a fixture with timelines, and turns end only where a test says so. */
async function shadowed() {
  const notifications = { send: async () => ({ status: "sent" }) };
  for (const stop of [registerOutages({ notifications } as never), registerConcurrencyHooks({ notifications, addHook: () => () => {} } as never)]) onTestFinished(stop);
  const x = await plugin();
  const scope: QueueScope = { root: await realpath(x.root), projectId: "prj_1", workspaceId, teamId: x.teamId };
  const timelines = new Map<string, object[]>();
  const paseo = { during: undefined as undefined | (() => Promise<unknown>) };
  const ref = x.paseo.agents.ref.bind(x.paseo.agents);
  x.paseo.agents.ref = ((id: string) => { const agent = ref(id); return { ...agent,
    timeline: { ...agent.timeline, refetch: async () => ({ entries: timelines.get(id) ?? [] }) },
    send: async (...args: Parameters<typeof agent.send>) => { const answer = await agent.send(...args); await paseo.during?.(); return answer; } }; }) as never;
  const toKernel = async () => {
    const there = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
    await Promise.race([x.approveRun(), there]);
    expect(await there).toMatchObject({ state: "switched" });
  };
  let sequence = 0;
  const end = async (memberId: string, outcome: object) => {
    const agentId = x.agent(memberId).id, turnId = randomUUID();
    timelines.set(agentId, [...timelines.get(agentId) ?? [], { turnId, seqStart: ++sequence, item: { type: "user_message", text: "x" } }]);
    await recordTurn(scope, x.paseo, { agentId, memberId, provider: x.agent(memberId).provider, turnId, outcome: outcome as never });
  };
  const outage = async (memberId = "coder-a") => (await readResearch({ workspaceId }, x.context, x.switched)).members.find(member => member.id === memberId)!.outage;
  const capable = async () => { await until(async () => expect((await x.runtime.state(workspaceId, x.paseo)).kernel?.delivery?.state).toBe("running"));
    return await (await x.switched.switched(x.paseo, { projectId: "prj_1", workspaceId, teamId: x.teamId }))!.outages() !== undefined; };
  return { ...x, toKernel, scope, during: paseo, outage, capable,
    fail: (message: string, memberId = "coder-a") => end(memberId, { kind: "failed", error: { message } }),
    good: (memberId = "coder-a") => end(memberId, { kind: "completed" }),
    set: (value: boolean) => setAutomaticContinue({ workspaceId, on: value }, x.context, x.switched),
    click: () => releaseMember({ workspaceId, memberId: "coder-a" }, x.context, x.switched),
    record: async () => (await openOutages(scope)).find("coder-a"),
    got: () => x.sends.map(({ text, options }) => String((options as { messageId?: string })?.messageId).startsWith(CONTINUE_ID) ? "continue" : /Summary: (.*)/.exec(text)![1]) };
}

async function switched(on: boolean) {
  const x = await shadowed();
  await x.toKernel();
  if (on) await x.set(true);
  return x;
}

describe.skipIf(!!skip)(`"continue" under the real kernel${skip ? ` (skipped: ${skip})` : ""}`, () => {
  it("goes before the messages that the kernel holds, and they follow after a good turn", async context => {
    const x = await switched(true);
    if (!await x.capable()) return context.skip("this kernel does not know SPEC 14.15");
    const failed = Date.now();
    await x.fail(network);
    await until(async () => expect(await x.outage()).toMatchObject({ state: "unavailable", continues: "planned" }));
    await x.send("Held");
    await until(() => expect(x.got()).toEqual(["continue"]), 90_000);
    expect(Date.now() - failed).toBeGreaterThan(59_000);
    await until(async () => expect(await x.outage()).toMatchObject({ continues: "sent", waiting: 1 }));
    // The loop looks several times. The kernel would give the message away now if it still had the old time.
    await new Promise(resolve => setTimeout(resolve, 12_000));
    expect(x.got()).toEqual(["continue"]);
    await x.good();
    await until(() => expect(x.got()).toEqual(["continue", "Held"]));
    expect(await x.outage()).toBeUndefined();
  }, 240_000);

  it("gives the kernel its own test back when the switch is turned off while waiting", async context => {
    const x = await switched(true);
    if (!await x.capable()) return context.skip("this kernel does not know SPEC 14.15");
    await x.fail(network);
    await until(async () => expect(await x.outage()).toMatchObject({ continues: "planned" }));
    await x.send("Held");
    await x.set(false);
    await until(() => expect(x.got()).toEqual(["Held"]), 90_000);
  }, 240_000);

  it("is sent by a click, once, also when the kernel restarts after it", async context => {
    const x = await switched(false);
    if (!await x.capable()) return context.skip("this kernel does not know SPEC 14.15");
    await x.fail(signedOut);
    await until(async () => expect(await x.outage()).toMatchObject({ state: "unavailable", reason: "signed_out" }));
    await x.send("Held");
    await expect(x.click()).resolves.toEqual({ released: true });
    await until(() => expect(x.got()).toEqual(["continue"]));
    await x.kernel.stop("SIGKILL");
    await x.kernel.start();
    await until(async () => expect(await x.outage()).toMatchObject({ continues: "sent", waiting: 1 }));
    await new Promise(resolve => setTimeout(resolve, 8_000));
    expect(x.got()).toEqual(["continue"]);
    await x.fail(signedOut);
    await until(async () => expect(await x.outage()).toMatchObject({ state: "unavailable", waiting: 1 }));
    expect(x.got()).toEqual(["continue"]);
  }, 240_000);

  it("is sent by a click to a member that the kernel lets test after its first unknown error", async context => {
    const x = await switched(false);
    if (!await x.capable()) return context.skip("this kernel does not know SPEC 14.15");
    await x.fail("Something new");
    await until(async () => expect(await x.outage()).toMatchObject({ state: "probing", reason: "unknown", canContinue: true }));
    await expect(x.click()).resolves.toEqual({ released: true });
    await until(() => expect(x.got()).toEqual(["continue"]));
    await until(async () => expect(await x.outage()).toMatchObject({ continues: "sent" }));
    expect(await x.outage()).not.toHaveProperty("canContinue");
    await x.send("Held");
    // The kernel has to hold the message until the turn of "continue" has ended.
    await new Promise(resolve => setTimeout(resolve, 12_000));
    expect(x.got()).toEqual(["continue"]);
    await x.good();
    await until(() => expect(x.got()).toEqual(["continue", "Held"]));
    expect(await x.outage()).toBeUndefined();
  }, 240_000);

  it("does not hand the Swarm back during the call, and Paseo's side does not send it again", async context => {
    const x = await switched(false);
    if (!await x.capable()) return context.skip("this kernel does not know SPEC 14.15");
    await x.fail(signedOut);
    await until(async () => expect(await x.outage()).toMatchObject({ state: "unavailable" }));
    const call = hold();
    x.during.during = async () => { call.markReached(); await call.wait; };
    await x.click();
    await call.reached;
    let ended = false;
    const back = x.runtime["runHandback"](x.key, x.paseo, { nativeMode: "shadow" }).finally(() => { ended = true; });
    // It waits for the call. The Swarm stays with the kernel meanwhile.
    await new Promise(resolve => setTimeout(resolve, 5_000));
    expect(ended).toBe(false);
    expect(await x.row()).toMatchObject({ primaryFence: true });
    expect(await x.switched.switched(x.paseo, { projectId: "prj_1", workspaceId, teamId: x.teamId })).toBeDefined();
    x.during.during = undefined;
    call.release();
    await until(async () => expect(await x.record()).toMatchObject({ continues: 1 }));
    await Promise.race([x.approveRun(), back]);
    await expect(back).resolves.toMatchObject({ state: "returned" });
    await setAutomaticContinue({ workspaceId, on: true }, x.context, x.switched);
    await checkOutages(x.scope, x.paseo);
    wakeTeamQueue(x.scope, x.paseo);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(x.got()).toEqual(["continue"]);
  }, 240_000);

  it("does not switch to the kernel during the call on Paseo's side, and the kernel's side does not send it again", async context => {
    const x = await shadowed();
    await x.fail(signedOut);
    const call = hold();
    x.during.during = async () => { call.markReached(); await call.wait; };
    const click = x.click();
    await call.reached;
    let ended = false;
    const there = x.toKernel().finally(() => { ended = true; });
    await new Promise(resolve => setTimeout(resolve, 8_000));
    expect(ended).toBe(false);
    expect(x.row()!.primaryFence).not.toBe(true);
    x.during.during = undefined;
    call.release();
    await expect(click).resolves.toEqual({ released: true });
    await there;
    expect(x.row()).toMatchObject({ primaryFence: true });
    if (!await x.capable()) return context.skip("this kernel does not know SPEC 14.15");
    await x.set(true);
    await until(async () => expect(await x.outage()).toMatchObject({ continues: "sent" }));
    await new Promise(resolve => setTimeout(resolve, 8_000));
    expect(x.got()).toEqual(["continue"]);
    await x.good();
    await until(async () => expect(await x.outage()).toBeUndefined());
    expect(x.got()).toEqual(["continue"]);
  }, 240_000);
});
