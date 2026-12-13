import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { MEMBER_LABEL, TEAM_LABEL } from "../../shared/research-team";
import { EffectGate } from "../../server/primary/effect-gate";
import { mayReloadNow, reloadNextSession, SessionReloads, type ReloadCause } from "../../server/primary/session-reload";

const swarmId = "swarm_fixture";

async function fixture() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "reloads-")));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const record = { phase: "stable", mode: "kernel_primary" } as Record<string, unknown>;
  const fence = { directory, scope: { swarmId }, read: async () => record };
  const reloads = new SessionReloads(fence);
  const agent = (memberId: string) => ({ id: `agent-${memberId}`, provider: memberId === "lead" ? "codex" : "claude", status: "idle",
    labels: { [TEAM_LABEL]: "team", [MEMBER_LABEL]: memberId } }) as Record<string, any>;
  const agents = new Map(["lead", "worker"].map(id => [`agent-${id}`, agent(id)]));
  const member = (id: string) => ({ member_id: id, state: "active", generation: 1, session: { session_id: `sess_${id}`, epoch: 1 } }) as Record<string, any>;
  const members = [member("lead"), member("worker")];
  const bound = new Map([["lead", "agent-lead"], ["worker", "agent-worker"]]);
  const providers = [{ provider: "claude", dispatching: 0, uncertain: 0 }, { provider: "codex", dispatching: 0, uncertain: 0 }];
  const queued = new Map<string, object[]>();
  /** As Paseo: a reload opens the session, and the hook takes it off the list. */
  const reload = vi.fn(async (agentId: string) => { await reloads.update(1, agentId, () => undefined); });
  const paseo = { agents: { ref: (id: string) => ({
    refresh: async () => agents.has(id) ? { agent: agents.get(id) } : null,
    queue: { list: async () => ({ items: queued.get(id) ?? [] }) }, reload: () => reload(id) }) } };
  const checkAuthority = vi.fn(async () => {});
  const attachment = { swarmId, modeRevision: 1, checkAuthority, request: async () => ({ members, providers,
    record: { placement: { project_ref: "p", workspace_ref: "w" } },
    as_of: { policy_revision: 1, lineage_revision: 1, placement_revision: 2, driver_epoch: 1 } }) };
  const updatePending = vi.fn(async (_agentId: string) => false);
  const unclear = vi.fn(async (): Promise<{ seq: number; toMemberId: string }[]> => []);
  const seen = new Map<string, ReloadCause>();
  const gate = new EffectGate(), lines: string[] = [], limit: { limitMs?: number } = {}, reloading = new Set<string>();
  const pass = () => reloadNextSession({ ...limit, reloading, teamId: "team", fence, gate, paseo, updatePending, unclear, seen, log: (line: string) => lines.push(line),
    bindings: async () => new Map([...bound].map(([id, agentId]) => [id, { agentId, provider: agents.get(agentId)?.provider }])) } as never, attachment as never);
  await reloads.start(1, [{ memberId: "lead", agentId: "agent-lead" }, { memberId: "worker", agentId: "agent-worker" }]);
  const left = async () => (await reloads.open(1)).map(({ agentId, tried }) => tried ? `${agentId} tried` : agentId);
  return { unclear, seen, directory, fence, record, reloads, agents, members, bound, providers, queued, reload, checkAuthority, updatePending, gate, lines, limit, reloading, pass, left };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

it("reloads one session in each pass and leaves no file behind", async () => {
  const x = await fixture();
  expect(await x.pass()).toBe(true);
  expect(await x.left()).toEqual(["agent-worker"]);
  expect(await x.pass()).toBe(true);
  expect(await x.pass()).toBe(false);
  expect(x.reload.mock.calls).toEqual([["agent-lead"], ["agent-worker"]]);
  expect(x.checkAuthority).toHaveBeenCalledWith(2);
  expect(await readdir(x.directory)).toEqual([]);
});

it("waits only for a limited time, goes on with the next session, and accepts a reload that finishes later", async () => {
  const x = await fixture();
  x.limit.limitMs = 50;
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  x.reload.mockImplementationOnce(() => promise);
  expect(await x.pass()).toBe(true);
  expect(x.seen.get("agent-lead")).toEqual({ cause: "failed" });
  expect(x.lines).toEqual([`Swarm ${swarmId}: the session of lead was not reloaded within 0.05 seconds. Messages for it wait until the reload has ended.`]);
  expect([...x.reloading]).toEqual(["agent-lead"]);
  // The other session gets the normal limit, because its reload saves a file.
  delete x.limit.limitMs;
  // A second reload would only wait behind the first one, also if the user asks for it.
  await x.reloads.request(1, "agent-lead", {});
  expect(await x.pass()).toBe(true);
  expect(x.seen.get("agent-lead")).toEqual({ cause: "failed" });
  expect(await x.left()).toEqual(["agent-lead"]);
  expect([...x.reloading]).toEqual(["agent-lead"]);
  // The hook of the late reload.
  await x.reloads.update(1, "agent-lead", () => undefined);
  resolve();
  await vi.waitFor(() => expect(x.reloading.size).toBe(0));
  expect(await x.pass()).toBe(false);
  expect([x.reload.mock.calls.length, await x.left(), x.lines.length]).toEqual([2, [], 1]);
});

it("ignores a late failure of a reload", async () => {
  const x = await fixture();
  x.limit.limitMs = 50;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((_done, fail) => { reject = fail; });
  x.reload.mockImplementationOnce(() => promise);
  await x.pass();
  reject(new Error("too late"));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(await x.left()).toEqual(["agent-lead tried", "agent-worker"]);
  expect([x.lines.length, x.reloading.size]).toEqual([1, 0]);
});

it.each<[string, (x: Fixture) => unknown, ReloadCause]>([
  ["it runs a turn", x => { x.agents.get("agent-lead")!.status = "running"; }, { cause: "turn_running" }],
  ["it waits for a permission", x => { x.agents.get("agent-lead")!.attentionReason = "permission"; }, { cause: "turn_running" }],
  ["it has background commands", x => { x.agents.get("agent-lead")!.backgroundWork = { count: 2 }; }, { cause: "background_commands", count: 2 }],
  ["an Apply has to update it first", x => x.updatePending.mockImplementation(async id => id === "agent-lead"), { cause: "apply_pending" }],
  ["a message is on its way to its provider", x => { x.providers[1]!.dispatching = 1; }, { cause: "message_on_its_way" }],
  ["a message for it is unclear", x => { x.providers[1]!.uncertain = 1; x.unclear.mockResolvedValue([{ seq: 4, toMemberId: "lead" }]); },
    { cause: "message_unclear", own: [4], others: [] }],
  ["a message for another session of its provider is unclear", x => {
    x.providers[1]!.uncertain = 1;
    x.members.push({ ...x.members[0]!, member_id: "third" });
    x.agents.set("agent-third", { ...x.agents.get("agent-lead"), id: "agent-third" });
    x.bound.set("third", "agent-third");
    x.unclear.mockResolvedValue([{ seq: 7, toMemberId: "third" }]);
  }, { cause: "message_unclear", own: [], others: [7] }],
  ["a message for a member that has ended is unclear", x => {
    x.providers[1]!.uncertain = 1;
    x.bound.delete("worker");
    x.members.splice(1, 1);
    x.unclear.mockResolvedValue([{ seq: 7, toMemberId: "worker" }]);
  }, { cause: "message_unclear", own: [], others: [7] }],
  ["the unclear message is not in the list yet", x => { x.providers[1]!.uncertain = 1; }, { cause: "message_unclear", own: [], others: [] }],
  ["Paseo still holds a message for it", x => x.queued.set("agent-lead", [{ id: "m" }]), { cause: "message_on_its_way" }],
  ["it carries the labels of another member", x => { x.agents.get("agent-lead")!.labels[MEMBER_LABEL] = "worker"; }, { cause: "binding_unverified" }],
  ["the host records do not name its session", x => x.bound.delete("lead"), { cause: "binding_unverified" }],
])("leaves a session alone while %s, says why, and goes on with the next one", async (_label, change, cause) => {
  const x = await fixture();
  await change(x);
  await x.pass();
  expect(await x.pass()).toBe(false);
  expect(x.reload.mock.calls.flat()).not.toContain("agent-lead");
  expect(await x.left()).toEqual(["agent-lead"]);
  expect([...x.seen]).toEqual([["agent-lead", cause]]);
});

it("reloads now beside an unclear message only if the user was warned about exactly that one", async () => {
  const x = await fixture();
  x.providers[0]!.uncertain = 1;
  x.agents.get("agent-lead")!.provider = "claude";
  x.unclear.mockResolvedValue([{ seq: 7, toMemberId: "worker" }]);
  await x.pass();
  expect([...x.seen.values()]).toEqual([{ cause: "message_unclear", own: [], others: [7] }, { cause: "message_unclear", own: [7], others: [] }]);
  // The one that the message was for stays, whatever the request says.
  for (const id of ["agent-lead", "agent-worker"]) await x.reloads.request(1, id, { acceptedUnclear: [6] });
  expect(await x.pass()).toBe(false);
  for (const id of ["agent-lead", "agent-worker"]) await x.reloads.request(1, id, { acceptedUnclear: [7] });
  expect(await x.pass()).toBe(true);
  expect(await x.pass()).toBe(false);
  expect(x.reload.mock.calls).toEqual([["agent-lead"]]);
  // The user decided about the message.
  x.providers[0]!.uncertain = 0;
  expect(await x.pass()).toBe(true);
  expect(await x.left()).toEqual([]);
  expect(x.seen.size).toBe(0);
});

it("allows a reload now only for what the user can accept", () => {
  const all = { endBackgroundWork: true, acceptedUnclear: [1, 2] };
  for (const cause of ["not_checked", "turn_running", "message_on_its_way", "apply_pending", "binding_unverified", "unreadable"] as const) {
    expect(mayReloadNow({ cause }, all)).toBe(false);
  }
  expect(mayReloadNow({ cause: "failed" }, {})).toBe(true);
  expect(mayReloadNow({ cause: "background_commands", count: 1 }, {})).toBe(false);
  expect(mayReloadNow({ cause: "background_commands", count: 1 }, all)).toBe(true);
  expect(mayReloadNow({ cause: "message_unclear", own: [], others: [1, 2] }, all)).toBe(true);
  expect(mayReloadNow({ cause: "message_unclear", own: [], others: [1, 3] }, all)).toBe(false);
  expect(mayReloadNow({ cause: "message_unclear", own: [1], others: [] }, all)).toBe(false);
  expect(mayReloadNow({ cause: "message_unclear", own: [], others: [] }, all)).toBe(false);
});

it("keeps the user's choice to end background commands from the start of the switch", async () => {
  const x = await fixture();
  await x.reloads.start(3, [{ memberId: "lead", agentId: "agent-lead" }], true);
  expect(await x.reloads.open(3)).toEqual([{ memberId: "lead", agentId: "agent-lead", endBackgroundWork: true }]);
});

it("ends background commands only after the user agreed for that session", async () => {
  const x = await fixture();
  for (const agent of x.agents.values()) agent.backgroundWork = { count: 1 };
  expect(await x.pass()).toBe(false);
  await x.reloads.update(1, "agent-worker", entry => ({ ...entry, endBackgroundWork: true }));
  expect(await x.pass()).toBe(true);
  expect(x.reload.mock.calls).toEqual([["agent-worker"]]);
});

it.each<[string, (x: Fixture) => unknown]>([
  ["is archived", x => { x.agents.get("agent-lead")!.archivedAt = "now"; }],
  ["is gone", x => x.agents.delete("agent-lead")],
  ["belongs to a member that ended", x => { x.members[0]!.state = "terminated"; }],
  ["was replaced by another session", x => { x.bound.set("lead", "agent-new"); }],
])("forgets a session that %s", async (_label, change) => {
  const x = await fixture();
  await change(x);
  expect(await x.pass()).toBe(true);
  expect(x.reload.mock.calls).toEqual([["agent-worker"]]);
  expect(await x.left()).toEqual([]);
});

it.each<[string, (x: Fixture) => unknown]>([
  ["a transition is open", x => { x.record.phase = "blocking"; }],
  ["Paseo is in charge again", x => { x.record.mode = "shadow"; }],
  ["a release waits", x => { x.record.release = {}; }],
  ["an effect has not been settled", x => { x.gate.pending = async () => ({}) as never; }],
])("reloads nothing while %s", async (_label, change) => {
  const x = await fixture();
  await change(x);
  expect(await x.pass()).toBe(false);
  expect(x.reload).not.toHaveBeenCalled();
  expect(await x.left()).toEqual(["agent-lead", "agent-worker"]);
});

it("reloads nothing when the kernel names another Driver or mode", async () => {
  const x = await fixture();
  x.checkAuthority.mockRejectedValue(new Error("authority_changed"));
  await expect(x.pass()).rejects.toThrow("authority_changed");
  expect(x.reload).not.toHaveBeenCalled();
  expect(await x.left()).toEqual(["agent-lead", "agent-worker"]);
});

it("waits for an effect that runs now", async () => {
  const x = await fixture();
  let end!: () => void;
  const effect = x.gate.withSwarms([swarmId], () => new Promise<void>(resolve => { end = resolve; }));
  const pass = x.pass();
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(x.reload).not.toHaveBeenCalled();
  end();
  await effect;
  expect(await pass).toBe(true);
});

it.each<[string, (x: Fixture) => unknown, RegExp | undefined]>([
  ["fails", x => x.reload.mockRejectedValueOnce(new Error("no provider")), /lead could not be reloaded: Error: no provider/],
  ["fails after the hook ran", x => x.reload.mockImplementationOnce(async id => {
    await x.reloads.update(1, id, () => undefined);
    throw new Error("late");
  }), /lead could not be reloaded/],
  ["does not run the hook", x => x.reload.mockResolvedValueOnce(undefined), undefined],
  ["loses the labels", x => x.reload.mockImplementationOnce(async id => {
    await x.reloads.update(1, id, () => undefined);
    x.agents.get(id)!.labels = {};
  }), /agent-lead no longer belongs to lead/],
])("keeps a session on the list for the user, and does not repeat it, when the reload %s", async (_label, change, line) => {
  const x = await fixture();
  await change(x);
  await x.pass();
  await x.pass();
  expect(await x.pass()).toBe(false);
  expect(x.reload.mock.calls).toEqual([["agent-lead"], ["agent-worker"]]);
  expect(await x.left()).toEqual(["agent-lead tried"]);
  expect([...x.seen]).toEqual([["agent-lead", { cause: _label === "loses the labels" ? "binding_unverified" : "failed" }]]);
  // A click of the user tries once more.
  x.agents.get("agent-lead")!.labels = { [TEAM_LABEL]: "team", [MEMBER_LABEL]: "lead" };
  await x.reloads.request(1, "agent-lead", {});
  expect(await x.pass()).toBe(true);
  expect(await x.left()).toEqual([]);
  expect(x.lines).toEqual(line ? [expect.stringMatching(line)] : []);
});

it("keeps the progress when the switch is finished again, and forgets an older switch", async () => {
  const x = await fixture();
  await x.pass();
  await x.reloads.start(1, [{ memberId: "lead", agentId: "agent-lead" }]);
  expect(await x.left()).toEqual(["agent-worker"]);
  expect(await x.reloads.open(3)).toEqual([]);
  expect(await x.reloads.update(3, "agent-worker", () => undefined)).toBe(false);
  await x.reloads.start(3, [{ memberId: "lead", agentId: "agent-lead" }]);
  expect(await x.reloads.open(1)).toEqual([]);
  expect(await x.reloads.open(3)).toHaveLength(1);
});

it("replaces a damaged list at the next switch", async () => {
  const x = await fixture();
  await writeFile(join(x.directory, "session-reloads.json"), "{", { mode: 0o600 });
  await expect(x.reloads.open(1)).rejects.toThrow();
  await x.reloads.start(1, [{ memberId: "lead", agentId: "agent-lead" }]);
  expect(await x.left()).toEqual(["agent-lead"]);
});
