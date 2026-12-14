// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/primary/decisions.e2e.test.ts
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { DrainHost } from "../../server/primary/drain";
import { DecisionMaker, listDecisions, type DecisionPlace } from "../../server/primary/decisions";
import { ContentBundles } from "../../server/primary/content-bundles";
import { EffectGate } from "../../server/primary/effect-gate";
import { WorkerGeneration } from "../../server/primary/generation";
import { ManagedPrimary } from "../../server/primary/managed";
import { ApprovalStore } from "../../server/shadow/approvals";
import { shadowPaths } from "../../server/shadow/paths";
import type { DecisionChoice, DecisionItem } from "../../shared/kernel-rpc";
import { deferred } from "../fixtures/async";
import { operatorPtySkipReason, runKernelPty } from "../kernel-client/operator-pty";
import { binary, controlDirectory, digest, placement } from "./kernel-fixture";
import { adopt, cutover, drainHost, queueMessages, spawning, spawningSource, type Cutover } from "./switched-fixture";

const slow = 120_000;
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 45_000, interval: 100 });
const continuation = "a".repeat(64);
type Send = DrainHost["messages"]["send"];

/** The production loop and the decisions of one plugin process, with a fake native side. */
async function plugin(x: Cutover, worker: WorkerGeneration, session: Parameters<typeof drainHost>[0], send: Send, lifecycle: Partial<DrainHost> = {}) {
  const { fence } = x.open();
  const gate = new EffectGate(Date.now, worker);
  const managed = new ManagedPrimary(fence, gate, x.enrolment.ports);
  managed.serve({ worker, host: { ...drainHost(session, send), ...lifecycle }, log: () => {}, connect: async wake => ({
    operator: x.kernel.client("operator", x.operatorToken, { versions: ["0.3"] }), driver: x.openDriver(wake) }) });
  onTestFinished(async () => { await managed.stopServing(1_000); });
  const paths = shadowPaths(await controlDirectory())!;
  for (const path of [paths.approvals, paths.spent]) await mkdir(path, { recursive: true, mode: 0o700 });
  const maker = new DecisionMaker(new ApprovalStore(paths));
  const place: DecisionPlace = { fence, gate, charge: "kernel", kernel: { connection: x.operator, workerNumber: worker.number },
    messages: async () => (await x.operator.request("message.list", x.swarm)).messages.filter(item => item.delivery.state === "uncertain").map(message => ({ message })),
    live: async () => false, approvals: { directory: paths.approvals, kernelHome: x.home, binary: x.binary } };
  const items = () => listDecisions(place);
  /** The loop settles the record of an unclear send shortly after the kernel shows its message. Until then it is an item of its own. */
  const settledItems = async () => {
    await until(async () => expect(await gate.pending(fence)).toBeUndefined());
    return items();
  };
  const decide = ({ id, state }: DecisionItem, choice: DecisionChoice) => maker.decide(place, { workspaceId: "wks", id, state, choice, continuation });
  const withdraw = ({ id, state }: DecisionItem, choice: DecisionChoice) => maker.withdraw(fence, { workspaceId: "wks", id, state, choice, continuation });
  const command = async (item: DecisionItem, choice: DecisionChoice) => {
    const asked = await decide(item, choice);
    if (asked.state !== "approval") throw new Error(`No approval was asked: ${JSON.stringify(asked)}`);
    return asked;
  };
  return { managed, gate, fence, paths, items, settledItems, decide, withdraw, command };
}

/** Run the command as the panel shows it. */
const inTerminal = (x: Cutover, command: string) => runKernelPty(x.binary, x.home,
  [...command.matchAll(/'([^']*)'|(\S+)/g)].map(match => match[1] ?? match[2]!).slice(3), ["Passphrase: "], x.passphrase);

const skip = !binary ? "set SWARM_KERNEL_BIN to a kernel executable" : operatorPtySkipReason;
describe.skipIf(!!skip)(`Decisions of the user over the kernel 0.3 socket${skip ? ` (skipped: ${skip})` : ""}`, () => {
  it("needs one approval per message, and sends only the one that the user chose to send again", async () => {
    const x = await cutover();
    const { worker, sessions } = await queueMessages(x, 2);
    let lost = true;
    const send = vi.fn<Send>(async (_command, confirm) => {
      await confirm();
      if (lost) throw new Error("The fixture lost the answer.");
      return { kind: "handed_off", evidence: "fixture-accepted" };
    });
    const p = await plugin(x, worker, sessions.get("worker")!, send);
    await until(async () => expect((await p.items()).map(item => item.kind)).toEqual(["message", "message"]));
    lost = false;
    const found = await p.settledItems();
    expect(found).toMatchObject([{ known: "unknown", choices: ["settled", "send_again"] }, { known: "unknown" }]);
    const [first, second] = found.sort((left, right) => left.id.localeCompare(right.id)) as [DecisionItem, DecisionItem];

    const settle = await p.command(first, "settled"), again = await p.command(second, "send_again");
    await inTerminal(x, settle.command);
    // The grant of the first message serves neither the second one nor another choice for the first one.
    const refused = { code: "forbidden", reason: "approval_required" };
    const { params } = JSON.parse(await readFile(/--request '([^']+)'/.exec(settle.command)![1]!, "utf8"));
    const other = JSON.parse(await readFile(/--request '([^']+)'/.exec(again.command)![1]!, "utf8"));
    await expect(x.operator.request("delivery.resolve", other.params)).rejects.toMatchObject(refused);
    await expect(x.operator.request("delivery.resolve", { ...params, action: "requeue", accept_duplicate: true })).rejects.toMatchObject(refused);
    expect(await p.decide(second, "send_again")).toEqual(again);
    expect(await p.decide(first, "settled")).toEqual({ state: "decided" });
    expect(await p.decide(first, "settled")).toEqual({ state: "changed" });
    expect((await p.settledItems()).map(item => item.id)).toEqual([second.id]);
    expect(send).toHaveBeenCalledTimes(2);

    await inTerminal(x, again.command);
    expect(await p.decide(second, "send_again")).toEqual({ state: "decided" });
    p.managed.wake();
    await until(async () => expect((await x.operator.request("message.list", x.swarm)).messages.map(({ summary, delivery }) => [summary, delivery.state]).sort())
      .toEqual([["Queued message 1", "failed"], ["Queued message 2", "handed_off"]]));
    expect(send.mock.calls.map(([command]) => command.message.summary)).toEqual(["Queued message 1", "Queued message 2", "Queued message 2"]);
    expect(await p.items()).toEqual([]);
    expect(await readdir(p.paths.approvals)).toEqual([]);
  }, slow);

  it("ends the command of an approval that was given up, and uses no approval that came before", async () => {
    const x = await cutover();
    const { worker, sessions } = await queueMessages(x, 1);
    const p = await plugin(x, worker, sessions.get("worker")!, async (_command, confirm) => {
      await confirm();
      throw new Error("The fixture lost the answer.");
    });
    await until(async () => expect((await p.items()).map(item => item.kind)).toEqual(["message"]));
    const [item] = await p.settledItems() as [DecisionItem];
    const state = async () => (await x.operator.request("message.list", x.swarm)).messages.map(({ delivery }) => delivery.state);

    const first = await p.command(item, "settled");
    const request = /--request '([^']+)'/.exec(first.command)![1]!;
    const { params } = JSON.parse(await readFile(request, "utf8"));
    expect(await p.withdraw(item, "settled")).toBe(true);
    expect(await p.withdraw(item, "settled")).toBe(false);
    await expect(readFile(request, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(inTerminal(x, first.command)).rejects.toThrow();
    await expect(x.operator.request("delivery.resolve", params)).rejects.toMatchObject({ reason: "approval_required" });
    expect(await state()).toEqual(["uncertain"]);
    expect(await readdir(p.paths.approvals)).toEqual([]);

    const second = await p.command(item, "settled");
    await inTerminal(x, second.command);
    expect(await p.withdraw(item, "settled")).toBe(true);
    const third = await p.command(item, "settled");
    expect(third.command).not.toBe(second.command);
    expect(await p.decide(item, "settled")).toEqual(third);
    expect(await state()).toEqual(["uncertain"]);
    await inTerminal(x, third.command);
    expect(await p.decide(item, "settled")).toEqual({ state: "decided" });
    expect(await state()).toEqual(["failed"]);
  }, slow);

  it("lets an adopted Swarm go on after the user recorded a create of the revoked Driver as unknown", async () => {
    const x = await cutover(spawningSource, spawning);
    const { swarm } = x;
    const bundles = new ContentBundles(x.root);
    const launch = { launch_digest: await bundles.put("launch", "{}"), prompt_digest: await bundles.put("prompt", "Fixture prompt") };
    const { worker, sessions } = await queueMessages(x, 0, spawning, async (attachment, bound) => {
      await expect(attachment.request("member.spawn", { ...swarm, parent: bound.get("lead")!, member_id: "helper", provider: "claude", grants: [],
        request_digest: digest, ...launch, replay_key: "spawn-helper", operation_id: "spawn-helper" }))
        .resolves.toMatchObject({ outcome: "admitted" });
    });
    const { record, policy_revision } = await x.operator.request("swarm.mode.get", swarm);
    const hanging = deferred<void>();
    onTestFinished(() => hanging.resolve());
    const execute = vi.fn<DrainHost["intents"]["execute"]>(async () => { await hanging.promise; return { kind: "unknown" } as never; });
    const lifecycle: Partial<DrainHost> = {
      intents: { verify: async () => true, execute, lookup: async () => ({ state: "unknown" }) },
      target: ({ member_id, generation, expected_session: session, binding }) => ({ policyRevision: policy_revision,
        placementRevision: record.placement_revision, projectRef: placement.project_ref, workspaceRef: placement.workspace_ref,
        member: { id: member_id!, generation, session, binding } }),
    };
    const unused = vi.fn<Send>();
    const before = await plugin(x, worker, sessions.get("worker")!, unused, lifecycle);
    await until(() => expect(execute).toHaveBeenCalledOnce());
    const marker = (await before.gate.pending(before.fence))!;
    await expect(before.managed.stopServing(100)).resolves.toBe(false);

    const { next } = await adopt(x);
    const renewed = (await WorkerGeneration.start(next.root, next.enrolment.control()))!;
    const p = await plugin(next, renewed, sessions.get("worker")!, unused, lifecycle);
    await until(() => expect(p.managed.loopStatus).toMatchObject({ state: "blocked", reason: "pending_effect" }));
    const shown = await until(async () => {
      const item = (await p.items()).find(found => found.kind === "earlier");
      expect(item).toMatchObject({ action: "create", memberId: "helper", outcome: "unknown", choices: ["record_unknown"] });
      return item!;
    });
    const asked = await p.command(shown, "record_unknown");
    expect(asked.passphrase).toBe(false);
    expect(await p.gate.pending(p.fence)).toEqual(marker);
    const { operationId, digest: approved } = JSON.parse(/'(\{"operationId".*?\})'/.exec(asked.command)![1]!);
    await writeFile(join(p.paths.approvals, `${operationId}.json`), `${JSON.stringify({ operationId, digest: approved })}\n`, { flag: "wx", mode: 0o600 });
    expect(await p.decide(shown, "record_unknown")).toEqual({ state: "decided" });
    p.managed.wake();
    await until(async () => {
      expect(p.managed.loopStatus!.state).toBe("running");
      expect(await p.gate.pending(p.fence)).toBeUndefined();
    });
    expect(JSON.parse(await readFile(join(p.fence.directory, `resolution-${marker.journalId}.json`), "utf8")))
      .toMatchObject({ marker, decision: { source: "operator", disposition: "uncertain", actor: next.operatorId } });
    // Nobody started the session again, and the list still names the create.
    expect(execute).toHaveBeenCalledOnce();
    expect(await p.items()).toMatchObject([{ kind: "action", action: "create", memberId: "helper", choices: [] }]);
  }, slow);
});
