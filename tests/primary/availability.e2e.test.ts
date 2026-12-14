// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/availability.e2e.test.ts
import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { openOutages, recordTurn } from "../../server/member-outage";
import { workspaceId } from "../shadow/passphrase-fixture";
import { plugin, skip } from "./plugin-fixture";

/** The log of the plugin, for a failed wait. */
let explain = async () => "";
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 30_000, interval: 100 }).catch(async error => {
  console.log(await explain());
  throw error;
});

/** A Swarm under the real kernel. Turns end only where a test says so, and Paseo's hook is called by hand. */
async function switched() {
  const x = await plugin();
  const there = x.runtime["runSwitch"]({ workspaceId }, x.paseo, {});
  await Promise.race([x.approveRun(), there]);
  await expect(there).resolves.toMatchObject({ state: "switched" });
  const scope = { root: await realpath(x.root), projectId: "prj_1", workspaceId, teamId: x.teamId };
  const end = (memberId: string, outcome: object) => recordTurn(scope, x.paseo, { agentId: x.agent(memberId).id, memberId, provider: "claude",
    turnId: randomUUID(), outcome: outcome as never });
  const token = (await readFile(x.values.operatorTokenPath, "utf8")).trim();
  const open = () => x.kernel.client("operator", token, { versions: ["0.3"], capabilities: ["availability"] }).openV03();
  let operator = await open();
  explain = async () => [...x.lines, JSON.stringify(await openOutages(scope)), JSON.stringify(await operator.request("swarm.status", { swarm_id: x.row()!.swarmId }))].join("\n");
  return { ...x, capable: operator.session.capabilities.includes("availability"),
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

  it("delivers as before over a kernel without this capability", async context => {
    const x = await switched();
    if (x.capable) return context.skip("this kernel knows SPEC 14.15");
    await x.fail("coder-a", "Not logged in · Please run /login");
    for (const text of ["One", "Two"]) await x.send(text);
    await until(() => expect(x.got()).toEqual(["coder-a:One", "coder-a:Two"]));
    expect(x.lines.join("\n")).not.toMatch(/waiting|blocked/);
  }, 180_000);
});
