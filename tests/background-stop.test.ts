import { describe, expect, it, onTestFinished, vi } from "vitest";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backgroundEnded, inBackground } from "../server/background";
import contribute from "../index.server";
import { drainMessageOutbox, openMessageOutbox, type QueueItem } from "../server/provider-queue";
import { applyResearch } from "../server/research-team";
import { ensureTeamStorage } from "../server/team-environment";
import { createTeamSendMessageTool, registerConcurrencyHooks, setTeamConcurrency, wakeTeamQueue } from "../server/team-messenger";
import { MEMBER_LABEL } from "../shared/research-team";
import { hold } from "./fixtures/async";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

describe("work in the background", () => {
  it("is waited for, also when its end starts other work", async () => {
    const first = hold(), second = hold();
    const ended: string[] = [];
    void inBackground(first.wait).then(() => inBackground(second.wait)).then(() => ended.push("second"));
    const all = backgroundEnded(10_000).then(answer => { ended.push("all"); return answer; });
    first.release();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(ended).toEqual([]);
    second.release();
    expect(await all).toBe(true);
    expect(ended).toEqual(["second", "all"]);
  });
  it("is waited for only for a limited time, and a failure counts as an end", async () => {
    const stuck = hold();
    void inBackground(stuck.wait);
    expect(await backgroundEnded(20)).toBe(false);
    stuck.release();
    await inBackground(Promise.reject(new Error("Fixture"))).catch(() => {});
    expect(await backgroundEnded(10_000)).toBe(true);
  });
});

describe("the plugin's own cleanup", () => {
  /** Every registration of the plugin, without a daemon. */
  const server = (): never => new Proxy(() => {}, { get: (_target, key) => key === "then" ? undefined : server(), apply: () => server() }) as never;
  it("waits for a running look, but not without end, also after a reload in the same process", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-stop-")));
    vi.stubEnv("PASEO_HOME", home);
    onTestFinished(async () => { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); });
    for (const _reload of [1, 2]) {
      const look = hold(), cleanup = contribute(server());
      let ended = false;
      void inBackground(look.wait);
      const stopping = cleanup().then(() => { ended = true; });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(ended).toBe(false);
      look.release();
      await stopping;
      expect(await backgroundEnded(0)).toBe(true);
    }
    const stuck = hold(), cleanup = contribute(server()), from = performance.now();
    void inBackground(stuck.wait);
    await cleanup();
    expect(performance.now() - from).toBeLessThan(5_000);
    stuck.release();
    expect(await backgroundEnded(10_000)).toBe(true);
  });
});

it.each([["plugin_stopping", "the stop"], ["expired_during_check", "a deadline that passed during the permission check"]])("reports %s to the kernel, so that %s is no difference", async (reason) => {
  let time = 0;
  const item = { provider: "test", status: "queued", reserved: false, expiresAt: 1_000,
    message: { seq: 1, deliveryId: "d", threadId: "t", fromMemberId: "lead", toMemberId: "coder-a", fromAgentId: "a", toAgentId: "b", summary: "S", body: "B", timestamp: 0 } } as QueueItem;
  const before = structuredClone(item), seen: unknown[][] = [], send = vi.fn(), save = vi.fn();
  await drainMessageOutbox({ items: [item], save }, { perProvider: { test: 1 } }, { send, stopping: () => reason === "plugin_stopping",
    sessions: new Map([["b", { provider: "test", memberId: "coder-a", state: "idle", running: false, occupied: false }]]),
    capture: () => (...observed: unknown[]) => { seen.push(observed); }, authorized: async () => { if (reason === "expired_during_check") time = 1_000; return true; }, settled: async () => undefined } as never, () => time);
  expect(seen).toEqual([["drain", "queued", expect.objectContaining({ claimed: false, unavailable: [reason] })]]);
  expect(item).toEqual(before);
  expect(send).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

describe("stopping the plugin during a look at the queue", () => {
  it("lets the running send end and be saved, starts no other one, and the next start sends the rest", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-stop-")));
    vi.stubEnv("PASEO_HOME", home);
    const f = await createServerFixture();
    const call = hold();
    let stop = () => {};
    onTestFinished(async () => { call.release(); stop(); await f.cleanup(); await rm(home, { recursive: true, force: true }); vi.unstubAllEnvs(); });
    const start = () => registerConcurrencyHooks({ addHook() {}, notifications: {} } as never);
    stop = start();
    const team = teamFixture(), provider = "test";
    team.members.push({ ...team.members.find(({ id }) => id === "coder-b")!, id: "coder-c" });
    for (const member of team.members) member.launchSnapshot = { ...member.launchSnapshot, provider };
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    await setTeamConcurrency({ workspaceId: "wks", policy: { perProvider: { [provider]: 2 } } }, f.ctx);
    const scope = { root: await realpath(f.root), projectId: f.projects[0]!.id, workspaceId: "wks", teamId: team.id };
    const agent = (memberId: string) => f.agents.find(entry => entry.labels[MEMBER_LABEL] === memberId)!;
    const lead = agent("lead"), others = ["coder-a", "coder-b"];
    const sent: string[] = [], ref = f.ctx.paseo.agents.ref;
    f.ctx.paseo.agents.ref = ((id: string) => ({ ...ref(id), queue: { list: async () => ({ items: [] }) },
      send: async () => { sent.push(id); call.markReached(); await call.wait; } })) as never;
    const statuses = async () => (await openMessageOutbox(scope)).items.map(({ status }) => status);
    const second = async () => {
      const item = (await openMessageOutbox(scope)).items[1]!;
      const feed = await readFile(join(scope.root, ".agents/paseo-agent-swarm", team.id, "feed.jsonl"), "utf8");
      return { item, feed: feed.split("\n").filter(line => line.includes(item.message.deliveryId)) };
    };

    // Two others take both places, so both messages wait.
    lead.status = agent("coder-c").status = "running";
    for (const toMemberId of others) {
      const answer = await createTeamSendMessageTool({ ...scope, projectRoot: scope.root, projectName: "P", senderMemberId: "lead", senderAgentId: lead.id,
        paseo: f.ctx.paseo, ensureStorage: ensureTeamStorage }).execute({ toMemberId, threadId: "t", summary: "S", body: "B" }, { agent: { id: lead.id, workspaceId: "wks" } } as never);
      expect(answer.structuredContent, answer.text).toMatchObject({ deliveryStatus: "queued" });
    }
    lead.status = agent("coder-c").status = "idle";
    wakeTeamQueue(scope, f.ctx.paseo);
    await call.reached;
    stop();
    expect(await backgroundEnded(50)).toBe(false);
    expect(await statuses()).toEqual(["sending", "queued"]);
    const waiting = await second();
    call.release();
    expect(await backgroundEnded(10_000)).toBe(true);
    expect(await statuses()).toEqual(["delivered", "queued"]);
    expect(sent).toEqual([agent(others[0]!).id]);
    // No try, no expiry and no word about it in the Feed: the message waits as if this look had not been.
    expect(waiting.feed).toHaveLength(1);
    expect(waiting.item.status).toBe("queued");
    expect(waiting.item.reserved).toBeFalsy();
    expect(await second()).toEqual(waiting);

    stop = start();
    wakeTeamQueue(scope, f.ctx.paseo);
    await vi.waitFor(async () => expect(await statuses()).toEqual(["delivered", "delivered"]), { timeout: 10_000 });
    expect(sent).toEqual(others.map(id => agent(id).id));
  }, 30_000);
});
