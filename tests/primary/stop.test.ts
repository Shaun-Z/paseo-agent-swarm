import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { KernelV03Params, KernelV03Result } from "../../server/kernel-client";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { contentDigest } from "../../server/primary/content-bundles";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { ManagedPrimary } from "../../server/primary/managed";
import { privateWrite } from "../../server/shadow/private-files";
import { fakeKernel, nodeId, signedHello, suffix, swarmId, type RequestFrame } from "../kernel-client/fake-kernel";
import { enrolmentFixture } from "./enrolment-fixture";

type Intent = KernelV03Result<"driver.intents">["intents"][number];
type Terminated = KernelV03Result<"member.terminate">;

const id = (prefix: string, index: number) => `${prefix}_${suffix.slice(0, -1)}${index}`;
const session = (index: number) => ({ session_id: id("sess", index), epoch: 1 });
const result: Terminated = { terminated: [{ member_id: "helper", generation: 1, reason: "stop_all" }], intents: [], lineage_revision: 3, policy_revision: 4 };
const slow = { timeout: 20_000 };

function intent(index: number, change: Partial<Intent>): Intent {
  return { intent_id: id("int", index), swarm_id: swarmId, kind: "archive", origin: "stop_all", member_id: "helper", generation: 1,
    replay_key: `key-${index}`, state: "pending", lease_epoch: 0, outcome_unknown: false, issued_at_ms: index, expires_at_ms: 99, ...change };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "primary-stop-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const requests: RequestFrame[] = [];
  const kernel = { native: false, listFails: false, loseReply: false, transition: false, pageSize: 200,
    onList: undefined as ((state: unknown) => void) | undefined,
    intents: [] as Intent[], committed: new Map<string, { params_digest: string; result: Terminated }>() };
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(frame, connection) {
      connection.reply({ id: frame.id, result: signedHello(frame.params as Parameters<typeof signedHello>[0], { version: "0.3" }) });
    },
    request(frame, connection) {
      requests.push(frame);
      const reply = (value: object) => connection.reply({ id: frame.id, result: value });
      const refuse = (reason: string) => connection.reply({ id: frame.id, error: { code: "conflict", message: "Fixture refusal", data: { reason } } });
      const operation = String(frame.params.operation_id);
      switch (frame.method) {
        case "member.terminate": {
          if (kernel.native) return refuse("not_kernel_primary");
          kernel.committed.set(operation, kernel.committed.get(operation) ?? {
            params_digest: contentDigest(serializeObject({ method: frame.method, params: frame.params }, FRAME_MAX, true)), result });
          if (kernel.loseReply) { kernel.loseReply = false; return connection.socket.destroy(); }
          return reply(kernel.committed.get(operation)!.result);
        }
        case "operation.lookup": {
          const found = kernel.committed.get(operation);
          return reply(found ? { status: "committed", ...found } : { status: "absent" });
        }
        case "intent.list": {
          if (kernel.native || kernel.listFails) return refuse("not_kernel_primary");
          const from = Number(frame.params.cursor ?? 0);
          const next = from + kernel.pageSize;
          const { state, member_id } = frame.params;
          const rows = kernel.intents.filter(row => (!state || row.state === state) && (!member_id || row.member_id === member_id));
          kernel.onList?.(state);
          return reply({ intents: rows.slice(from, next), ...(next < rows.length && { next_cursor: String(next) }), as_of: {
            mode_revision: 1, policy_revision: 4, lineage_revision: 3, placement_revision: 1, driver_epoch: 4, read_at_ms: 1 } });
        }
        case "swarm.mode.get": return reply({ record: { authority: "native", native_mode: "off", mode_revision: 2, driver_epoch: 5, worker_generation: 0,
          placement_revision: 1, ...(kernel.transition && { transition: { transition_id: id("trn", 1), operation_id: "cutover", from: "native",
            to: "kernel", phase: "fencing_in", started_at_ms: 1, drain_deadline_ms: 2 } }) }, policy_revision: 4, lineage_revision: 3 });
        default: throw new Error(`Unexpected request ${frame.method}`);
      }
    },
  });
  const scope = { installation: "88be64d9-e186-452b-a00f-983638e3c88e", swarmId, nodeId, projectRef: "project", kernelHome: peer.home };
  const enrolment = enrolmentFixture(scope);
  const fence = new FenceStore(root, scope, enrolment.control);
  await fence.initialize("kernel_primary", { control: 1, mode: 1, driver: 4, worker: 0, placement: 1, policy: 3, lineage: 2 });
  const gate = new EffectGate();
  const managed = new ManagedPrimary(fence, gate, enrolment.ports);
  const open = () => peer.client({ versions: ["0.3"], role: "operator" }).openV03();
  /** The receipt of a create whose native session the kernel never bound. */
  const receipt = async (index: number, replay_key: string, agent_id: string) => {
    const operation = `${id("int", index)}:1`;
    const params: KernelV03Params<"session.bind"> = { swarm_id: swarmId, member_id: "helper", binding: { kind: "paseo", agent_id },
      operation_id: operation, intent_id: id("int", index) };
    const path = join(fence.directory, `intent-completion-${contentDigest(operation).slice(7)}.json`);
    await privateWrite(path, JSON.stringify({ principalId: "driver", journalOperation: operation, completion: { method: "session.bind", params },
      intent: intent(index, { kind: "create", replay_key, state: "dispatching", lease_epoch: 1 }) }), false);
    return path;
  };
  return { fence, gate, managed, kernel, requests, open, receipt };
}

it("ends members without the Swarm gate, the local fence or a pending-effect check", slow, async () => {
  const x = await fixture();
  const operator = await x.open();
  const read = vi.spyOn(x.fence, "read"), pending = vi.spyOn(x.gate, "pending");
  x.kernel.intents = [intent(1, { binding: { kind: "paseo", agent_id: "agent-helper" }, expected_session: session(1) })];
  await x.gate.withSwarms([swarmId], async () => {
    await expect(x.managed.stop(operator, { scope: "remove", memberId: "helper" }, "remove-helper")).resolves.toEqual({
      terminated: result.terminated, running: [{ memberId: "helper", generation: 1, agentId: "agent-helper", replayKey: "key-1",
        intentId: id("int", 1), state: "pending" }] });
  });
  expect(x.requests[0].params).toEqual({ swarm_id: swarmId, scope: "remove", target_member_id: "helper", operation_id: "remove-helper" });
  expect(read).not.toHaveBeenCalled();
  expect(pending).not.toHaveBeenCalled();
});

it("lists each session that may still run once, and leaves out those that were archived", slow, async () => {
  const x = await fixture();
  const agent = (name: string) => ({ kind: "paseo", agent_id: name }) as const;
  x.kernel.pageSize = 1;
  x.kernel.intents = [
    intent(9, { state: "dispatching", binding: agent("running"), expected_session: session(1) }),
    intent(8, { state: "failed", binding: agent("running"), expected_session: session(1) }),
    intent(7, { state: "done", binding: agent("archived"), expected_session: session(2) }),
    intent(6, { state: "failed", binding: agent("archived"), expected_session: session(2) }),
    intent(5, { kind: "cleanup", state: "done", replay_key: "cleaned" }),
    intent(4, { kind: "cleanup", state: "uncertain", replay_key: "cleaned" }),
    intent(3, { kind: "cleanup", state: "failed", replay_key: "known" }),
    intent(2, { kind: "cleanup", state: "uncertain", replay_key: "unreadable" }),
    intent(1, { kind: "cleanup", state: "cancelled", replay_key: "cancelled" }),
    intent(0, { kind: "create", state: "failed", replay_key: "known" }),
  ];
  await x.receipt(0, "known", "agent-unbound");
  await writeFile(await x.receipt(1, "unreadable", "agent-lost"), "{");
  const running = await x.managed.runningSessions(await x.open());
  expect(running.map(item => [item.replayKey, item.state, item.agentId])).toEqual([
    ["key-9", "dispatching", "running"], ["known", "failed", "agent-unbound"], ["unreadable", "uncertain", undefined]]);
  // Finished work is read only for members that still have something to confirm.
  const reads = x.requests.filter(frame => frame.method === "intent.list").map(frame => frame.params);
  expect(reads.filter(params => params.state === "done").every(params => params.member_id === "helper")).toBe(true);
  expect(reads.every(params => params.state !== undefined)).toBe(true);
});

it("finds a session whose lease is given back while the list is read", slow, async () => {
  const x = await fixture();
  const archive = intent(1, { state: "dispatching", binding: { kind: "paseo", agent_id: "agent-helper" }, expected_session: session(1) });
  x.kernel.intents = [archive];
  // The first read is for `pending`. Right after it, the Driver refuses the archive for now.
  x.kernel.onList = () => { archive.state = "pending"; };
  await expect(x.managed.runningSessions(await x.open())).resolves.toMatchObject([{ agentId: "agent-helper", state: "pending" }]);
});

it("returns the same result when a lost reply is repeated, also after a hand-back committed", slow, async () => {
  const x = await fixture();
  x.kernel.loseReply = true;
  const stop = async (operation: string) => x.managed.stop(await x.open(), { scope: "stop_all" }, operation);
  await expect(stop("stop-everything")).rejects.toBeDefined();
  await expect(stop("stop-everything")).resolves.toEqual({ terminated: result.terminated, running: [] });
  x.kernel.native = true;
  await expect(stop("stop-everything")).resolves.toEqual({ terminated: result.terminated, running: undefined });
  x.kernel.committed.get("stop-everything")!.params_digest = contentDigest("another request");
  await expect(stop("stop-everything")).rejects.toMatchObject({ reason: "operation_changed" });
});

it("reports a stop that took effect even when the sessions cannot be listed", slow, async () => {
  const x = await fixture();
  x.kernel.listFails = true;
  await expect(x.managed.stop(await x.open(), { scope: "stop_all" }, "stop-everything")).resolves.toEqual({ terminated: result.terminated, running: undefined });
});

it("says why the kernel cannot stop members of a Swarm that it does not control", slow, async () => {
  const x = await fixture();
  x.kernel.native = true;
  const operator = await x.open();
  const stop = () => x.managed.stop(operator, { scope: "stop_all" }, "stop-everything");
  await expect(stop()).rejects.toMatchObject({ reason: "not_kernel_primary" });
  const record = await x.fence.inspect();
  vi.spyOn(x.fence, "inspect").mockResolvedValue({ ...record, phase: "reconciling" } as never);
  await expect(stop()).rejects.toMatchObject({ reason: "handback_unfinished" });
  x.kernel.transition = true;
  await expect(stop()).rejects.toMatchObject({ reason: "switch_in_progress" });
});
