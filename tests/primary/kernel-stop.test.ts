import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError, type KernelV03Params } from "../../server/kernel-client";
import { EffectsBlocked } from "../../server/primary/attachment";
import type { FenceStore } from "../../server/primary/fence-store";
import { settleStop, stopAsOperator } from "../../server/primary/kernel-stop";
import type { SavedRequest } from "../../server/primary/stop-requests";
import { nodeId, swarmId } from "../kernel-client/fake-kernel";

type Behaviour = "answer" | "lost before" | "lost after" | "offline";
const home = "/kernel-home";

/** The kernel's own rule: one result for each operation ID, and a repeat never ends anybody else. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "kernel-stop-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "fence-fixture");
  await mkdir(directory, { mode: 0o700 });
  const fence = { directory, scope: { swarmId, nodeId, kernelHome: home } } as FenceStore;
  const live = new Set(["a", "b"]);
  const committed = new Map<string, { terminated: object[] }>();
  const operations: string[] = [];
  let next: Behaviour[] = [];
  const connect = vi.fn(async () => {
    if (next[0] === "offline") {
      next.shift();
      throw new KernelClientError("kernel_unavailable", "fixture outage");
    }
    return { signal: new AbortController().signal, kernelHome: home, session: { version: "0.3", nodeId, principal: { kind: "operator", id: "op" } },
      async request(method: string, params: KernelV03Params<"member.terminate">) {
        if (method === "lineage.get") return { members: [...live].map(member_id => ({ member_id, generation: 1, state: "active" })) };
        if (method === "intent.list") return { intents: [] };
        const { operation_id, target_member_id } = params;
        operations.push(operation_id);
        const behaviour = next.shift() ?? "answer";
        if (behaviour === "lost before") throw new KernelClientError("request_timeout", "fixture");
        if (!committed.has(operation_id)) {
          if (target_member_id && !live.has(target_member_id)) throw new KernelClientError("not_found", "fixture");
          const ended = target_member_id ? [target_member_id] : [...live];
          for (const id of ended) live.delete(id);
          committed.set(operation_id, { terminated: ended.map(member_id => ({ member_id, generation: 1, reason: "stop_all" })) });
        }
        if (behaviour === "lost after") throw new KernelClientError("protocol_error", "fixture");
        return committed.get(operation_id)!;
      } } as never;
  });
  return { fence, directory, live, operations, connect, plan(...value: Behaviour[]) { next = value; },
    files: () => readdir(directory),
    stop: (limitMs = 0) => stopAsOperator(fence, connect, { scope: "stop_all" }, limitMs),
    remove: (memberId: string) => stopAsOperator(fence, connect, { scope: "remove", memberId }, 0) };
}
const names = ({ terminated }: { terminated: { member_id: string }[] }) => terminated.map(item => item.member_id);

it("ends members once and leaves no open operation", async () => {
  const x = await fixture();
  expect(names(await x.stop())).toEqual(["a", "b"]);
  expect(x.operations).toHaveLength(1);
  expect(await x.files()).toEqual([]);
});

it.each(["lost before", "lost after"] as const)("asks for the same operation again after a lost answer (%s)", async lost => {
  const x = await fixture();
  x.plan(lost);
  expect(names(await x.stop(2_000))).toEqual(["a", "b"]);
  expect(x.operations).toHaveLength(2);
  expect(new Set(x.operations).size).toBe(1);
});

it.each(["lost before", "lost after"] as const)("calls the outcome unknown, and a second click causes no second operation (%s)", async lost => {
  const x = await fixture();
  x.plan(lost);
  await expect(x.stop()).rejects.toMatchObject({ reason: "outcome_unknown" });
  expect(await x.files()).toHaveLength(1);
  // While the kernel is away the first attempt is still unknown.
  x.plan("offline");
  await expect(x.stop()).rejects.toMatchObject({ reason: "outcome_unknown" });
  expect(names(await x.stop())).toEqual(["a", "b"]);
  expect(new Set(x.operations).size).toBe(1);
  expect(await x.files()).toEqual([]);
});

it("says that nothing changed if the kernel was never reached", async () => {
  const x = await fixture();
  x.plan("offline");
  await expect(x.stop()).rejects.toMatchObject({ reason: "kernel_unavailable" });
  expect(x.operations).toEqual([]);
  expect(await x.files()).toEqual([]);
});

it("does not show an old answer for members that started later", async () => {
  const x = await fixture();
  x.plan("lost after");
  await expect(x.stop()).rejects.toMatchObject({ reason: "outcome_unknown" });
  x.live.add("later");
  expect(names(await x.stop())).toEqual(["a", "b", "later"]);
  expect(x.live.size).toBe(0);
  expect(new Set(x.operations).size).toBe(2);
});

it("counts a member that ended in another way meanwhile as removed, but reports an unknown one", async () => {
  const x = await fixture();
  x.plan("lost before");
  await expect(x.remove("a")).rejects.toMatchObject({ reason: "outcome_unknown" });
  x.live.delete("a");
  await expect(x.remove("a")).resolves.toMatchObject({ terminated: [] });
  await expect(x.remove("a")).rejects.toMatchObject({ code: "not_found" });
  expect([...x.live]).toEqual(["b"]);
  expect(await x.files()).toEqual([]);
});

it("keeps the operation open while nobody can say whether later members are left", async () => {
  const x = await fixture();
  const request: SavedRequest = { scope: "stop_all" };
  const unknown = vi.fn(async () => { throw new EffectsBlocked("outcome_unknown"); });
  await expect(settleStop(x.fence, request, unknown, async () => false)).rejects.toMatchObject({ reason: "outcome_unknown" });
  const ask = vi.fn(async (_operationId: string) => ({ terminated: [] }));
  await expect(settleStop(x.fence, request, ask, async () => { throw new Error("fixture"); })).rejects.toMatchObject({ reason: "outcome_unknown" });
  expect(await x.files()).toHaveLength(1);
  await settleStop(x.fence, request, ask, async () => false);
  expect(new Set(ask.mock.calls.map(([operationId]) => operationId)).size).toBe(1);
});

it("stops although the record is damaged or the disk refuses every write", async () => {
  const x = await fixture();
  x.plan("lost before");
  await expect(x.stop()).rejects.toMatchObject({ reason: "outcome_unknown" });
  await writeFile(join(x.directory, (await x.files())[0]!), "{}");
  expect(names(await x.stop())).toEqual(["a", "b"]);

  x.live.add("a").add("b");
  await chmod(x.directory, 0o500);
  onTestFinished(() => chmod(x.directory, 0o700));
  x.plan("lost after");
  await expect(x.remove("a")).rejects.toMatchObject({ reason: "outcome_unknown" });
  expect(names(await x.remove("a"))).toEqual(["a"]);
  expect(new Set(x.operations.slice(-2)).size).toBe(1);
  expect(names(await x.stop())).toEqual(["b"]);
});

it.each([{ scope: "stop_all" }, { scope: "remove", memberId: "a" }, { scope: "one", memberId: "a", actor: { session_id: "sess", epoch: 1 } }] as SavedRequest[])(
  "keeps a confirmed answer if its record cannot be removed: $scope", async request => {
    const x = await fixture();
    const log = vi.fn();
    const operations: string[] = [];
    const ended = { terminated: [{ member_id: "a", generation: 1, reason: "removed" as const }] };
    const ask = async (operationId: string) => {
      operations.push(operationId);
      await chmod(x.directory, 0o500);
      return ended;
    };
    onTestFinished(() => chmod(x.directory, 0o700));
    await expect(settleStop(x.fence, request, ask, async () => true, log)).resolves.toEqual(ended);
    expect(log).toHaveBeenCalledOnce();
    expect(await x.files()).toHaveLength(1);
    // The record is still there. The next request settles it, and does not repeat it for a member that started later.
    await expect(settleStop(x.fence, request, ask, async () => true, log)).resolves.toMatchObject({ terminated: [{}, {}] });
    expect(operations).toEqual([operations[0], operations[0], expect.any(String)]);
    expect(operations[2]).not.toBe(operations[0]);
  });
