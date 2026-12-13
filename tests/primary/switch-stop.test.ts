import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError } from "../../server/kernel-client";
import { EffectsBlocked } from "../../server/primary/attachment";
import { StopClicks, type StopClick } from "../../server/primary/stop-click";
import { stopDuringSwitch } from "../../server/primary/switch-stop";
import { nodeId, swarmId } from "../kernel-client/fake-kernel";

const all = { scope: "stop_all" } as const;
const remove = { scope: "remove", memberId: "helper" } as const;
const lost = () => new KernelClientError("request_timeout", "fixture");
const ended = { terminated: [{ member_id: "helper", generation: 1, reason: "stop_all" }] };

/** A switch to the kernel has begun, and Paseo still serves the Swarm at mode revision 4. */
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "switch-stop-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const local: Record<string, unknown> = { phase: "settling", mode: "shadow", revision: 5, revisions: { mode: 4 },
    plan: { operationId: "cutover", target: "kernel_primary", expected: { mode: 4 } }, binding: { operatorId: "op" } };
  const mode: { record: Record<string, unknown>; last_transition?: object; last_handback?: object } = {
    record: { authority: "native", mode_revision: 4, transition: { operation_id: "cutover" } } };
  const committed = () => {
    mode.record = { authority: "kernel", mode_revision: 5 };
    mode.last_transition = { phase: "committed", operation_id: "cutover" };
  };
  const kernel = { online: true };
  const terminate = vi.fn(async (_params: { operation_id: string }): Promise<object> => ended);
  const request = vi.fn(async (method: string, params: object) => {
    if (!kernel.online) throw new KernelClientError("kernel_unavailable", "fixture");
    if (method === "swarm.mode.get") return structuredClone(mode);
    if (method === "member.terminate") return terminate(params as never);
    if (method === "lineage.get") return { members: [] };
    return { intents: [] };
  });
  const connection = { kernelHome: "/kernel", signal: new AbortController().signal, request,
    session: { version: "0.3", nodeId, principal: { kind: "operator", id: "op" } } };
  const planner = {
    abort: vi.fn(async () => { delete mode.record.transition; }),
    cancel: vi.fn(async () => {}),
    takeOver: vi.fn(async () => ({ phase: "stable" })),
  };
  const fence = { directory, scope: { swarmId, nodeId, kernelHome: "/kernel" }, inspect: async () => structuredClone(local) };
  const lines: string[] = [];
  const clicks = new StopClicks({ directory }, line => lines.push(line));
  const connect = vi.fn(async () => {
    if (!kernel.online) throw new KernelClientError("kernel_unavailable", "fixture");
    return connection;
  });
  const run = (request: typeof all | typeof remove = all, resumed?: StopClick) => stopDuringSwitch({ fence, planner, clicks, connect,
    log: (line: string) => lines.push(line), limitMs: 300 } as never, request, resumed);
  return { local, mode, kernel, terminate, request, planner, clicks, lines, committed, run };
}
const forSwitch = { kind: "switch", operationId: "cutover", modeRevision: 4 } as const;
const forHandback = { kind: "handback", handbackId: "hnd_1", modeRevision: 4 } as const;
/** The kernel has committed a hand-back that this host has not recorded. */
const handedBack = (x: ReturnType<typeof fixture>) => {
  Object.assign(x.local, { phase: "awaiting_receipt", mode: "kernel_primary", plan: { operationId: "back", target: "shadow", expected: { mode: 3 } } });
  x.mode.record = { authority: "native", mode_revision: 4 };
  x.mode.last_handback = { handback_id: "hnd_1" };
};

it("saves the click, aborts an open switch and hands the stop to Paseo", async () => {
  const x = fixture();
  x.planner.abort.mockImplementation(async () => {
    expect(await x.clicks.read()).toMatchObject({ waitsFor: forSwitch });
    delete x.mode.record.transition;
  });
  await expect(x.run()).resolves.toEqual({ state: "native" });
  expect(x.planner.cancel).toHaveBeenCalledOnce();
  expect(x.terminate).not.toHaveBeenCalled();
  // The caller removes it after the sessions have ended.
  expect(await x.clicks.read()).toMatchObject({ waitsFor: forSwitch });
});

it("only cancels when no transition is open in the kernel, and takes over from an earlier Operator", async () => {
  const x = fixture();
  delete x.mode.record.transition;
  await expect(x.run()).resolves.toEqual({ state: "native" });
  expect(x.planner.abort).not.toHaveBeenCalled();
  x.local.binding = { operatorId: "another" };
  await expect(x.run()).resolves.toEqual({ state: "native" });
  expect(x.planner.takeOver).toHaveBeenCalledOnce();
});

it("stops in the kernel when the commit was faster than the abort", async () => {
  const x = fixture();
  x.planner.abort.mockImplementation(async () => { x.committed(); throw new KernelClientError("conflict", "fixture"); });
  await expect(x.run()).resolves.toMatchObject({ state: "stopped", result: ended, sessionsEnd: "switch" });
  expect(x.terminate).toHaveBeenCalledOnce();
  expect(await x.clicks.read()).toBeUndefined();
});

it("continues after a lost abort reply by what the kernel names", async () => {
  const x = fixture();
  x.planner.abort.mockImplementation(async () => { delete x.mode.record.transition; throw lost(); });
  await expect(x.run()).resolves.toEqual({ state: "native" });
  expect(x.planner.abort).toHaveBeenCalledOnce();
  expect(x.planner.cancel).toHaveBeenCalledOnce();
});

it("keeps the click when the kernel goes silent after the abort, and continues on the next wake", async () => {
  const x = fixture();
  x.planner.abort.mockImplementationOnce(async () => { x.kernel.online = false; throw lost(); });
  await expect(x.run()).resolves.toEqual({ state: "after_switch" });
  const click = (await x.clicks.read())!;
  await expect(x.run(all, click)).resolves.toEqual({ state: "after_switch" });

  x.kernel.online = true;
  x.committed();
  await expect(x.run(all, click)).resolves.toMatchObject({ state: "stopped" });
  expect(x.terminate.mock.calls[0]![0].operation_id).toBe(`stop:${click.clickId}`);
  expect(await x.clicks.read()).toBeUndefined();
});

it("repeats the click's own operation after a crash, so that the kernel ends no later member", async () => {
  const x = fixture();
  const { click } = await x.clicks.save(forSwitch);
  x.committed();
  x.terminate.mockRejectedValueOnce(lost());
  await expect(x.run(all, click)).resolves.toMatchObject({ state: "stopped" });
  expect(new Set(x.terminate.mock.calls.map(([params]) => params.operation_id))).toEqual(new Set([`stop:${click.clickId}`]));
});

it.each([all, remove])("changes and saves nothing without an answer: $scope", async request => {
  const x = fixture();
  x.kernel.online = false;
  await expect(x.run(request)).rejects.toMatchObject({ reason: "kernel_unavailable" });
  expect(await x.clicks.read()).toBeUndefined();
  expect(x.planner.cancel).not.toHaveBeenCalled();
});

it.each([all, remove])("stops in the kernel during a drain: $scope", async request => {
  const x = fixture();
  Object.assign(x.local, { mode: "kernel_primary", plan: { operationId: "back", target: "shadow", expected: { mode: 5 } } });
  x.mode.record = { authority: "kernel", mode_revision: 5, transition: { operation_id: "back" } };
  await expect(x.run(request)).resolves.toMatchObject({ state: "stopped", sessionsEnd: "handback" });
  expect(x.planner.abort).not.toHaveBeenCalled();
});

it("moves to the hand-back when it commits before the stop", async () => {
  const x = fixture();
  Object.assign(x.local, { mode: "kernel_primary" });
  x.mode.record = { authority: "kernel", mode_revision: 3, transition: { operation_id: "back" } };
  x.terminate.mockImplementation(async () => {
    handedBack(x);
    throw new EffectsBlocked("handback_unfinished");
  });
  await expect(x.run()).resolves.toEqual({ state: "after_handback" });
  expect(await x.clicks.read()).toMatchObject({ waitsFor: forHandback });
});

it("saves the click for a committed hand-back, also without the kernel when this host has recorded it", async () => {
  const x = fixture();
  handedBack(x);
  await expect(x.run()).resolves.toEqual({ state: "after_handback" });
  const click = (await x.clicks.read())!;
  expect(click.waitsFor).toEqual(forHandback);

  Object.assign(x.local, { phase: "reconciling", receipt: { result: { handback_id: "hnd_1" }, authority: { record: { mode_revision: 4 } } } });
  x.kernel.online = false;
  // A second click is the same click.
  await expect(x.run()).resolves.toEqual({ state: "after_handback" });
  expect(await x.clicks.read()).toEqual(click);
  expect(x.planner.cancel).not.toHaveBeenCalled();
});

it("does not remove one member in either gap, and saves nothing", async () => {
  const x = fixture();
  await expect(x.run(remove)).resolves.toEqual({ state: "switching" });
  handedBack(x);
  await expect(x.run(remove)).resolves.toEqual({ state: "switching" });
  expect(await x.clicks.read()).toBeUndefined();
  expect([x.planner.abort, x.planner.cancel].flatMap(spy => spy.mock.calls)).toEqual([]);
});

it.each([
  ["another switch to the kernel", forSwitch, { authority: "kernel", mode_revision: 5 }, { operation_id: "later" }],
  ["a later hand-back", forSwitch, { authority: "native", mode_revision: 6 }, { operation_id: "cutover" }],
  ["another open switch", forSwitch, { authority: "native", mode_revision: 4, transition: { operation_id: "later" } }, undefined],
  ["a switch after the hand-back", forHandback, { authority: "kernel", mode_revision: 5 }, { operation_id: "later" }],
])("drops a saved click when the kernel names %s", async (_label, waitsFor, record, last_transition) => {
  const x = fixture();
  const { click } = await x.clicks.save(waitsFor);
  x.mode.record = record;
  x.mode.last_transition = last_transition;
  await expect(x.run(all, click)).resolves.toEqual({ state: "outdated" });
  expect(await x.clicks.read()).toBeUndefined();
  expect(x.lines).toEqual([expect.stringContaining("earlier switch")]);
  expect(x.terminate).not.toHaveBeenCalled();
  expect([x.planner.abort, x.planner.cancel].flatMap(spy => spy.mock.calls)).toEqual([]);
});

it("releases the Swarm when only the last step of a finished hand-back is missing", async () => {
  const x = fixture();
  const { click } = await x.clicks.save(forHandback);
  Object.assign(x.local, { phase: "stable", mode: "shadow", revisions: { mode: 4 }, release: {} });
  delete x.local.plan;
  x.mode.record = { authority: "native", mode_revision: 4 };
  await expect(x.run(all, click)).resolves.toEqual({ state: "native" });
  expect(x.planner.cancel).toHaveBeenCalledOnce();
});
