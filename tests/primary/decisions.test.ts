import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError } from "../../server/kernel-client";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { DecisionMaker, deliveryRecords, listDecisions, messageFact, type DecisionPlace } from "../../server/primary/decisions";
import { EffectGate, type EffectMarker } from "../../server/primary/effect-gate";
import { processIdentity } from "../../server/primary/effect-release";
import { FenceStore } from "../../server/primary/fence-store";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import { saveMirrorRecord } from "../../server/primary/mirror-record";
import type { MarkerApproval } from "../../server/primary/settlement";
import { ApprovalStore } from "../../server/shadow/approvals";
import type { ControlSnapshot } from "../../server/shadow/control-store";
import { shadowPaths } from "../../server/shadow/paths";
import { kernelWithdrawRpc, type DecisionChoice, type DecisionInput, type DecisionItem } from "../../shared/kernel-rpc";
import { nodeId, suffix, swarmId } from "../kernel-client/fake-kernel";
import { enrolmentRow, operatorId } from "./enrolment-fixture";

const exec = promisify(execFile);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const installation = "88be64d9-e186-452b-a00f-983638e3c88e";
const deliveryOf = (seq: number) => `dlv_${suffix.slice(0, -1)}${seq}`;
const intentOf = (index: number) => `int_${suffix.slice(0, -1)}${index}`;
const window = (letter: string) => letter.repeat(64);
type Outcome = "accepted" | "refused" | "not_attempted" | "unknown";

/** A kernel that keeps messages, intents and single-use grants, as SPEC §12.4 describes them. */
function fakeKernel() {
  const messages = new Map<number, { state: string; outcome_unknown: boolean }>();
  const intents = new Map<string, Record<string, unknown>>();
  const grants = new Set<string>(), done = new Map<string, unknown>(), resolved: Record<string, unknown>[] = [];
  const record = { authority: "kernel", worker_generation: 1, mode_revision: 1, driver_epoch: 1 };
  const kernel = { online: true, lose: false };
  const as_of = { mode_revision: 1, policy_revision: 1, lineage_revision: 1, placement_revision: 1, driver_epoch: 1, read_at_ms: 1 };
  const view = (seq: number) => ({ message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq: seq }, from_member_id: "lead", to_member_id: "worker",
    thread_id: "t", summary: `Message ${seq}`, body: "Body", admitted_at_ms: 100 + seq,
    delivery: { delivery_id: deliveryOf(seq), ...messages.get(seq)!, expires_at_ms: 900 } });
  const request = vi.fn(async (method: string, params: Record<string, any>): Promise<any> => {
    if (!kernel.online) throw new KernelClientError("kernel_unavailable", "fixture outage");
    if (method === "swarm.mode.get") return { record: { ...record } };
    if (method === "intent.list") return { as_of, intents: [...intents.values()].filter(item => !params.state || item.state === params.state) };
    if (method === "message.get") {
      const seq = params.message_id.origin_seq;
      if (!messages.has(seq)) throw new KernelClientError("not_found", "fixture");
      return { message: view(seq), as_of };
    }
    if (method !== "delivery.resolve" && method !== "intent.resolve") throw new Error(`Unexpected ${method}`);
    const repeated = done.get(params.operation_id);
    if (repeated) return repeated;
    const grant = serializeObject({ method, params }, FRAME_MAX, true).toString();
    if (!grants.delete(grant)) throw new KernelClientError("forbidden", "fixture", { reason: "approval_required" } as never);
    const target = method === "intent.resolve" ? intents.get(params.intent_id)! : [...messages].find(([seq]) => deliveryOf(seq) === params.delivery_id)![1];
    if (target.state !== "uncertain") throw new KernelClientError("conflict", "fixture");
    target.state = params.action === "abandon" ? "failed" : method === "intent.resolve" ? "pending" : "queued";
    resolved.push({ method, ...params });
    done.set(params.operation_id, { state: target.state });
    if (kernel.lose) {
      kernel.lose = false;
      throw new KernelClientError("kernel_unavailable", "fixture lost the answer");
    }
    return { state: target.state };
  });
  return { messages, intents, record, kernel, request, resolved, grants, view };
}

async function fixture() {
  // The plugin keeps its own files on disk, but these tests need no such check.
  const root = await realpath(await mkdtemp(join(tmpdir(), "decisions-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const paths = shadowPaths(root)!;
  for (const path of [paths.approvals, paths.spent]) await mkdir(path, { recursive: true, mode: 0o700 });
  const store = join(root, "control");
  await mkdir(store, { mode: 0o700 });
  const scope = { installation, projectRef: "project", swarmId, nodeId, kernelHome: join(root, "kernel") };
  const control = { revision: 1 };
  const snapshot = (): ControlSnapshot => ({ state: "ready", index: { format: 1, revision: control.revision, installation, changedAt: 0,
    operationId: installation, action: "fixture", enrolments: [enrolmentRow(scope)] } });
  const fence = new FenceStore(store, scope, snapshot);
  await fence.initialize("kernel_primary", { control: 1, mode: 1, driver: 0, worker: 0, placement: 1, policy: 1, lineage: 1 });
  await initializeWorkerGenerations(store, installation);
  const worker = (await WorkerGeneration.start(store, snapshot()))!;
  const gate = new EffectGate(Date.now, worker);
  const fake = fakeKernel();
  const connection = { request: fake.request, signal: new AbortController().signal, kernelHome: scope.kernelHome,
    session: { version: "0.3", nodeId, principal: { kind: "operator", id: operatorId } } };
  const live = new Set<string>();
  const settled = vi.fn(async (_deliveryId: string) => {});
  const place: DecisionPlace = { fence, gate, charge: "kernel", kernel: { connection: connection as never, workerNumber: worker.number },
    messages: async () => [...fake.messages].filter(([, item]) => item.state === "uncertain").map(([seq]) => ({ message: fake.view(seq) as never, agentId: "agent-worker" })),
    live: async id => live.has(id), settled, approvals: { directory: paths.approvals, kernelHome: scope.kernelHome, binary: "/opt/swarm-kernel" } };
  const maker = new DecisionMaker(new ApprovalStore<MarkerApproval>(paths));

  let count = 0;
  const marker = (patch: Partial<EffectMarker> = {}): EffectMarker => ({ kind: "delivery", claimId: deliveryOf(1), leaseEpoch: 1, operationId: `op-${++count}`,
    requestKey: deliveryOf(1), nativeHandle: "agent-worker", expectedBinding: "sess:1", expiresAt: 9, fenceRevision: 1, controlRevision: 1,
    placementRevision: 1, status: "may_have_run", journalId: randomUUID(), swarmId, workerGeneration: worker.number, driverEpoch: 1, modeRevision: 1,
    startedAt: 1_000 + count, ...patch });
  const write = (name: string, value: unknown) => writeFile(join(fence.directory, name), typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  const journal = async (outcome: Outcome, patch: Partial<EffectMarker> = {}) => {
    const saved = marker(patch);
    await write(`effect-${hash(saved.operationId)}.json`, { marker: saved, result: { outcome, ...(outcome === "accepted" && { evidence: "paseo" }) } });
    return saved;
  };
  const pending = async (patch: Partial<EffectMarker> = {}) => {
    const saved = marker(patch);
    await write("pending-effect.json", saved);
    return saved;
  };
  const items = (at: DecisionPlace = place) => listDecisions(at);
  const item = async (id: string, at?: DecisionPlace) => (await items(at)).find(found => found.id.startsWith(id))!;
  const decide = ({ id, state }: Pick<DecisionItem, "id" | "state">, choice: DecisionChoice, continuation = window("a"), at: DecisionPlace = place) =>
    maker.decide(at, { workspaceId: "wks", id, state, choice, continuation });
  /** The human at the terminal. A kernel approval grants exactly the request in the file. */
  const approve = async (command: string) => {
    const path = /--request '([^']+)'/.exec(command)?.[1];
    if (!path) return void await exec("sh", ["-c", command]);
    const { method, params, receipt, operator } = JSON.parse(await readFile(path, "utf8"));
    expect(operator).toBe(operatorId);
    const digest = createHash("sha256").update(serializeObject({ method, params }, FRAME_MAX, true)).digest("hex");
    fake.grants.add(serializeObject({ method, params }, FRAME_MAX, true).toString());
    await writeFile(receipt, JSON.stringify({ operationId: params.operation_id, digest: `sha256:${digest}`, grantId: "grt_fixture" }), { mode: 0o600 });
  };
  const ask = async (found: DecisionItem, choice: DecisionChoice, continuation?: string, at?: DecisionPlace) => {
    const answer = await decide(found, choice, continuation, at);
    if (answer.state !== "approval") throw new Error(`No approval was asked: ${JSON.stringify(answer)}`);
    return answer;
  };
  const withdraw = ({ id, state }: Pick<DecisionItem, "id" | "state">, choice: DecisionChoice, continuation = window("a"), by = maker, at: DecisionPlace = place) =>
    by.withdraw(at.fence, { workspaceId: "wks", id, state, choice, continuation });
  const restarted = () => new DecisionMaker(new ApprovalStore<MarkerApproval>(paths));
  return { ...fake, maker, withdraw, restarted, snapshot, place, fence, gate, worker, live, settled, marker, journal, pending, write, items, item, decide, approve, ask, control, paths,
    uncertain: (...seqs: number[]) => { for (const seq of seqs) fake.messages.set(seq, { state: "uncertain", outcome_unknown: true }); },
    intent: (index: number, kind: string, more: object = {}) => { fake.intents.set(intentOf(index), { intent_id: intentOf(index), swarm_id: swarmId, kind, member_id: "helper",
      generation: 1, replay_key: `replay-${index}`, state: "uncertain", lease_epoch: 1, outcome_unknown: true, issued_at_ms: 50, expires_at_ms: 900, ...more }); },
    files: async () => (await readdir(paths.approvals)).sort() };
}

describe("what may be said about an uncertain message", () => {
  it.each<[string, "paseo_accepted" | "not_sent" | "unknown", (x: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>]>([
    ["a saved acceptance", "paseo_accepted", x => x.journal("accepted")],
    ["an acceptance and a later attempt that sent nothing", "paseo_accepted", async x => { await x.journal("accepted"); await x.journal("not_attempted", { leaseEpoch: 2 }); }],
    ["the acceptance of another message", "unknown", x => x.journal("accepted", { claimId: deliveryOf(2) })],
    ["the acceptance of an intent with the same ID", "unknown", x => x.journal("accepted", { kind: "intent" })],
    ["attempts that all sent nothing", "not_sent", async x => { await x.journal("not_attempted"); await x.journal("not_attempted", { leaseEpoch: 2 }); }],
    ["one attempt without a known result", "unknown", async x => { await x.journal("not_attempted"); await x.journal("unknown", { leaseEpoch: 2 }); }],
    ["a refused attempt whose report was lost", "unknown", x => x.journal("refused")],
    ["an attempt that is still open", "unknown", async x => { await x.journal("not_attempted"); await x.pending({ leaseEpoch: 2 }); }],
    ["an open attempt of another message", "not_sent", async x => { await x.journal("not_attempted"); await x.pending({ claimId: deliveryOf(2) }); }],
    ["a record that cannot be read", "unknown", async x => { await x.journal("not_attempted"); await x.write(`effect-${"f".repeat(64)}.json`, "{"); }],
    ["an open attempt that cannot be read", "unknown", async x => { await x.journal("not_attempted"); await x.write("pending-effect.json", "{"); }],
    ["no record at all", "unknown", async () => {}],
  ])("with %s: %s", async (_label, known, prepare) => {
    const x = await fixture();
    await prepare(x);
    expect(messageFact(deliveryOf(1), await deliveryRecords(x.fence, x.gate))).toBe(known);
  });

  it("puts the sentence, the member and the session of the last attempt beside both choices", async () => {
    const x = await fixture();
    x.uncertain(1, 2);
    x.messages.set(3, { state: "handed_off", outcome_unknown: false });
    await x.journal("accepted", { nativeHandle: "agent-before-reset" });
    expect(await x.items()).toEqual([
      { kind: "message", id: `message:1:${deliveryOf(1)}`, seq: 1, from: "lead", memberId: "worker", agentId: "agent-before-reset", summary: "Message 1", at: 101,
        known: "paseo_accepted", choices: ["settled", "send_again"], state: expect.stringMatching(/^[a-f0-9]{64}$/) },
      { kind: "message", id: `message:2:${deliveryOf(2)}`, seq: 2, from: "lead", memberId: "worker", agentId: "agent-worker", summary: "Message 2", at: 102,
        known: "unknown", choices: ["settled", "send_again"], state: expect.any(String) },
    ]);
  });
});

describe("withdrawing only the remembered request for one decision card", () => {
  const requestFile = (command: string) => /--request '([^']+)'/.exec(command)![1]!;
  const card = (item: DecisionItem, choice: DecisionChoice = "settled", continuation = window("a")): DecisionInput => ({
    workspaceId: "wks", id: item.id, state: item.state, choice, continuation,
  });
  const foreignFence = (x: Awaited<ReturnType<typeof fixture>>) =>
    new FenceStore(x.fence.root, { ...x.fence.scope, swarmId: `swarm_${"1".repeat(26)}` }, x.snapshot);

  it("rejects a path in the withdrawal RPC input", () => {
    const input = { workspaceId: "wks", id: `message:1:${deliveryOf(1)}`, state: hash("state"),
      choice: "settled", continuation: window("a") };
    expect(kernelWithdrawRpc.input.safeParse(input).success).toBe(true);
    expect(kernelWithdrawRpc.input.safeParse({ ...input, path: "some/request.json" }).success).toBe(false);
  });

  it.each(["live", "restarted"] as const)("keeps another Swarm's message and intent approvals with a %s maker", async kind => {
    const x = await fixture();
    x.uncertain(1);
    x.intent(1, "archive");
    const message = await x.item("message:1"), intent = await x.item("action:");
    const other = foreignFence(x);
    const maker = kind === "live" ? x.maker : x.restarted();
    for (const [item, choice] of [[message, "settled"], [intent, "try_again"]] as const) {
      const asked = await x.ask(item, choice);
      await x.approve(asked.command);
      const path = requestFile(asked.command);
      const request = await readFile(path, "utf8"), { receipt } = JSON.parse(request);
      const granted = await readFile(receipt, "utf8");
      const input = card(item, choice);
      const kernelCalls = x.request.mock.calls.length;

      expect(await maker.withdraw(other, { ...input, workspaceId: "another-workspace" })).toBe(false);
      await expect(readFile(path, "utf8")).resolves.toBe(request);
      await expect(readFile(receipt, "utf8")).resolves.toBe(granted);
      if (kind === "restarted") {
        expect(await maker.withdraw(x.fence, input)).toBe(false);
        await expect(readFile(path, "utf8")).resolves.toBe(request);
        await expect(readFile(receipt, "utf8")).resolves.toBe(granted);
      }
      expect(x.request.mock.calls).toHaveLength(kernelCalls);
      expect(x.resolved).toEqual([]);
    }
  });

  it("keeps a newer card's request when an older continuation, state or choice is withdrawn", async () => {
    const x = await fixture();
    x.uncertain(1);
    const item = await x.item("message:1");
    const old = card(item), current = card(item, "settled", window("b"));
    await x.ask(item, "settled");
    const asked = await x.ask(item, "settled", current.continuation);
    const files = await x.files();

    for (const input of [old, { ...current, state: hash("old state") }, { ...current, choice: "send_again" as const }]) {
      expect(await x.maker.withdraw(x.fence, input)).toBe(false);
      expect(await x.files()).toEqual(files);
    }
    expect(await x.maker.withdraw(x.fence, current)).toBe(true);
    expect(await x.maker.withdraw(x.fence, current)).toBe(false);
    await expect(lstat(requestFile(asked.command))).rejects.toMatchObject({ code: "ENOENT" });
    expect(x.resolved).toEqual([]);
  });

  it("withdraws before a concurrent re-check and ignores a receipt written after withdrawal", async () => {
    const x = await fixture();
    x.uncertain(1);
    const item = await x.item("message:1");
    const old = await x.ask(item, "settled");
    const path = requestFile(old.command), { receipt } = JSON.parse(await readFile(path, "utf8"));
    await x.approve(old.command);
    const stale = await readFile(receipt);
    const cancelling = x.maker.withdraw(x.fence, card(item));
    const confirming = x.decide(item, "settled");
    expect(await cancelling).toBe(true);
    const first = await confirming;
    expect(first.state).toBe("approval");
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(receipt)).rejects.toMatchObject({ code: "ENOENT" });

    // The terminal can finish a write that began before the request file went away.
    await writeFile(receipt, stale, { mode: 0o600 });
    const next = await x.ask(item, "settled", window("b"));
    expect(next.command).not.toBe(old.command);
    expect(await x.decide(item, "settled", window("b"))).toEqual(next);
    expect(x.messages.get(1)!.state).toBe("uncertain");
    expect(x.resolved).toEqual([]);
  });

  it.each(["request", "receipt"] as const)("unlinks the remembered %s link without touching its target", async which => {
    const x = await fixture();
    x.uncertain(1);
    const item = await x.item("message:1");
    const asked = await x.ask(item, "settled");
    const request = requestFile(asked.command), { receipt } = JSON.parse(await readFile(request, "utf8"));
    const target = join(x.fence.root, "unrelated");
    await writeFile(target, "preserve these bytes", { mode: 0o600 });
    const link = which === "request" ? request : receipt;
    if (which === "request") await rm(link);
    await symlink(target, link);

    expect(await x.maker.withdraw(x.fence, card(item))).toBe(true);
    expect(await readFile(target, "utf8")).toBe("preserve these bytes");
    await expect(lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
    expect(x.resolved).toEqual([]);
  });

  it.each(["request", "receipt"] as const)("reports a %s that cannot be removed and forgets the given approval", async which => {
    const x = await fixture();
    x.uncertain(1);
    const item = await x.item("message:1");
    const asked = await x.ask(item, "settled");
    await x.approve(asked.command);
    const request = requestFile(asked.command), { receipt } = JSON.parse(await readFile(request, "utf8"));
    const blocked = which === "request" ? request : receipt;
    await rm(blocked);
    await mkdir(blocked);

    expect(await x.maker.withdraw(x.fence, card(item))).toBe(false);
    expect((await lstat(blocked)).isDirectory()).toBe(true);
    expect(await x.maker.withdraw(x.fence, card(item))).toBe(false);
    const later = await x.ask(item, "settled", window("b"));
    expect(later.command).not.toBe(asked.command);
    expect(await x.decide(item, "settled", window("b"))).toEqual(later);
    expect(x.messages.get(1)!.state).toBe("uncertain");
    expect(x.resolved).toEqual([]);
  });

  it("keeps the same operation after a lost answer when re-checking the original continuation", async () => {
    const x = await fixture();
    x.uncertain(1);
    const item = await x.item("message:1");
    const asked = await x.ask(item, "settled");
    await x.approve(asked.command);
    const send = x.request.getMockImplementation()!;
    let lose = true;
    x.request.mockImplementation((method, params) => {
      if (method === "delivery.resolve" && lose) {
        lose = false;
        throw new KernelClientError("kernel_unavailable", "Fixture lost the submission.");
      }
      return send(method, params);
    });

    expect(await x.decide(item, "settled")).toEqual({ state: "unanswered" });
    expect(await x.maker.withdraw(x.fence, card(item))).toBe(false);
    expect(x.resolved).toEqual([]);
    expect(await x.decide(item, "settled")).toEqual({ state: "decided" });
    const resolutionRequests = x.request.mock.calls.filter(([method]) => method === "delivery.resolve");
    expect(resolutionRequests).toHaveLength(3);
    expect(resolutionRequests[1]).toEqual(resolutionRequests[0]);
    expect(resolutionRequests[2]).toEqual(resolutionRequests[0]);
    expect(x.resolved).toHaveLength(1);
  });

  it.each([false, true])("uses a new continuation safely after a lost answer (first request committed: %s)", async committed => {
    const x = await fixture();
    x.uncertain(1);
    const item = await x.item("message:1");
    const old = await x.ask(item, "send_again");
    const { params } = JSON.parse(await readFile(requestFile(old.command), "utf8"));
    await x.approve(old.command);
    if (committed) {
      x.kernel.lose = true;
    } else {
      const request = x.request.getMockImplementation()!;
      let lose = true;
      x.request.mockImplementation(async (method, input) => {
        if (method === "delivery.resolve" && lose) {
          lose = false;
          throw new KernelClientError("kernel_unavailable", "Fixture lost the submission.");
        }
        return request(method, input);
      });
    }
    expect(await x.decide(item, "send_again")).toEqual({ state: "unanswered" });
    expect(await x.maker.withdraw(x.fence, card(item, "send_again"))).toBe(false);
    const calls = () => x.request.mock.calls.filter(([method]) => method === "delivery.resolve");
    const sent = calls().length;

    if (committed) {
      expect(await x.decide(item, "send_again", window("b"))).toEqual({ state: "changed" });
      expect(calls()).toHaveLength(sent);
      expect(x.resolved).toMatchObject([{ operation_id: params.operation_id, action: "requeue" }]);
    } else {
      const fresh = await x.ask(item, "send_again", window("b"));
      const next = JSON.parse(await readFile(requestFile(fresh.command), "utf8")).params;
      expect(next.operation_id).not.toBe(params.operation_id);
      expect(await x.decide(item, "send_again", window("b"))).toEqual(fresh);
      expect(x.messages.get(1)!.state).toBe("uncertain");
      expect(x.resolved).toEqual([]);
      await x.approve(fresh.command);
      expect(await x.decide(item, "send_again", window("b"))).toEqual({ state: "decided" });
      expect(x.resolved).toMatchObject([{ operation_id: next.operation_id, action: "requeue" }]);
    }
    expect(x.messages.get(1)!.state).toBe("queued");
  });

  it("leaves the earlier action pending if its host-only receipt arrives after withdrawal", async () => {
    const x = await fixture();
    x.intent(1, "create", { state: "failed" });
    const marker = await x.pending({ kind: "intent", claimId: intentOf(1) });
    const item = await x.item("earlier:");
    const asked = await x.ask(item, "record_unknown");
    const input = card(item, "record_unknown");
    await x.approve(asked.command);
    expect((await x.files()).length).toBeGreaterThan(0);

    expect(await x.maker.withdraw(x.fence, input)).toBe(true);
    expect(await x.maker.withdraw(x.fence, input)).toBe(false);
    expect(await x.files()).toEqual([]);
    await x.approve(asked.command);
    expect(await x.ask(item, "record_unknown", window("b"))).not.toEqual(asked);
    expect(await x.gate.pending(x.fence)).toEqual(marker);
    expect(x.request.mock.calls.filter(([method]) => method.endsWith(".resolve"))).toEqual([]);
  });
});

describe("one approval for one item", () => {
  it.each([
    ["settled", { action: "abandon" }, "failed"],
    ["send_again", { action: "requeue", accept_duplicate: true }, "queued"],
  ] as const)("asks for the passphrase, then sends exactly the request of `%s`", async (choice, params, state) => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    const asked = await x.ask(found, choice);
    expect(asked).toMatchObject({ passphrase: true, command: expect.stringContaining("'/opt/swarm-kernel' --home") });
    // Nothing happens before the user has run the command, however often the panel asks.
    expect(await x.decide(found, choice)).toEqual(asked);
    expect(x.request.mock.calls.filter(([method]) => method === "delivery.resolve")).toHaveLength(1);
    await x.approve(asked.command);
    expect(await x.decide(found, choice)).toEqual({ state: "decided" });
    expect(x.resolved).toEqual([{ method: "delivery.resolve", swarm_id: swarmId, delivery_id: deliveryOf(1), operation_id: expect.stringMatching(/^decide:/), ...params }]);
    expect(x.messages.get(1)!.state).toBe(state);
    expect(await x.files()).toEqual([]);
    expect(await x.decide(found, choice)).toEqual({ state: "changed" });
  });

  it("does not let the approval of one item decide another one", async () => {
    const x = await fixture();
    x.uncertain(1, 2);
    const [first, second] = await x.items();
    const asked = await x.ask(first!, "settled");
    const other = await x.ask(second!, "settled");
    expect(other.command).not.toBe(asked.command);
    await x.approve(asked.command);
    expect(await x.decide(second!, "settled")).toEqual(other);
    expect(x.messages.get(2)!.state).toBe("uncertain");
    expect(await x.decide(first!, "settled")).toEqual({ state: "decided" });
    // The grant is used up now.
    expect(await x.decide(second!, "settled")).toEqual(other);
    expect(x.resolved.map(item => item.delivery_id)).toEqual([deliveryOf(1)]);
  });

  it("does not send a message again after the user approved that it is not needed", async () => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    await x.approve((await x.ask(found, "settled")).command);
    const again = await x.ask(found, "send_again");
    expect(x.resolved).toEqual([]);
    await x.approve(again.command);
    expect(await x.decide(found, "send_again")).toEqual({ state: "decided" });
    expect(x.resolved).toMatchObject([{ action: "requeue" }]);
  });

  it("gives another window its own approval", async () => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    await x.approve((await x.ask(found, "settled")).command);
    await x.ask(found, "settled", window("b"));
    expect(x.resolved).toEqual([]);
  });

  it.each<[string, (x: Awaited<ReturnType<typeof fixture>>) => unknown]>([
    ["arrived after all", x => { x.messages.get(1)!.state = "handed_off"; }],
    ["is waiting again", x => { x.messages.get(1)!.state = "queued"; }],
    ["is uncertain about a later attempt", x => x.journal("unknown", { leaseEpoch: 2 })],
    ["turns out to have been accepted", x => x.journal("accepted")],
    ["is gone", x => { x.messages.delete(1); }],
  ])("refuses an approved choice if the message %s, and does not use the approval later", async (_label, change) => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    await x.approve((await x.ask(found, "send_again")).command);
    await change(x);
    expect(await x.decide(found, "send_again")).toEqual({ state: "changed" });
    expect(await x.files()).toEqual([]);
    x.uncertain(1);
    const shown = await x.item("message:1");
    await x.ask(shown, "send_again");
    expect(x.resolved).toEqual([]);
  });

  it("gives an approval up, so that its command finds nothing and nothing is decided", async () => {
    const x = await fixture();
    x.uncertain(1, 2);
    const [first, second] = await x.items();
    const asked = await x.ask(first!, "send_again"), other = await x.ask(second!, "settled");
    x.kernel.online = false;
    expect(await x.withdraw(first!, "send_again")).toBe(true);
    x.kernel.online = true;
    await expect(access(/--request '([^']+)'/.exec(asked.command)![1]!)).rejects.toMatchObject({ code: "ENOENT" });
    // Only its own request went.
    expect(await x.files()).toHaveLength(1);
    expect(await x.decide(second!, "settled")).toEqual(other);
    // A late or repeated click changes nothing, and claims nothing.
    expect(await x.withdraw(first!, "send_again")).toBe(false);
    expect([x.resolved, x.messages.get(1)!.state, (await x.files()).length]).toEqual([[], "uncertain", 1]);
  });

  it("does not use an approval that arrived before it was given up", async () => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    const asked = await x.ask(found, "send_again");
    await x.approve(asked.command);
    expect(await x.withdraw(found, "send_again")).toBe(true);
    expect(await x.files()).toEqual([]);
    // Even the very same values ask for a new approval.
    const next = await x.ask(found, "send_again");
    expect(next.command).not.toBe(asked.command);
    expect(x.resolved).toEqual([]);
    await x.approve(next.command);
    expect(await x.decide(found, "send_again")).toEqual({ state: "decided" });
    expect(await x.withdraw(found, "send_again")).toBe(false);
    expect(x.resolved).toHaveLength(1);
  });

  it("leaves the request of another window alone", async () => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    await x.ask(found, "settled");
    const other = await x.ask(found, "settled", window("b"));
    expect(await x.withdraw(found, "settled")).toBe(false);
    expect(await x.decide(found, "settled", window("b"))).toEqual(other);
    await x.approve(other.command);
    expect(await x.decide(found, "settled", window("b"))).toEqual({ state: "decided" });
  });

  it("claims nothing after a restart, and removes nothing", async () => {
    const x = await fixture();
    x.uncertain(1);
    x.intent(1, "archive");
    const found = await x.item("message:1"), action = await x.item("action:");
    await x.approve((await x.ask(found, "settled")).command);
    await x.ask(action, "try_again");
    const before = await x.files(), maker = x.restarted();
    expect(await x.withdraw(found, "settled", undefined, maker)).toBe(false);
    expect(await x.withdraw(action, "try_again", undefined, maker)).toBe(false);
    expect(await x.files()).toEqual(before);
    expect(x.resolved).toEqual([]);
  });

  it.each(["running", "restarted"])("leaves the request of another Swarm alone, although an action names no Swarm (%s plugin)", async plugin => {
    const x = await fixture();
    x.intent(1, "archive");
    x.intent(2, "archive");
    const own = await x.item(`action:${intentOf(1)}`), other = await x.item(`action:${intentOf(2)}`);
    const scope = { ...x.fence.scope, swarmId: "swarm_01J00000000000000000000009" };
    const at = { ...x.place, fence: new FenceStore(dirname(dirname(x.fence.directory)), scope, x.snapshot) };
    expect(at.fence.directory).not.toBe(x.fence.directory);
    // The other Swarm has a request too.
    await x.ask(own, "try_again", undefined, at);
    const asked = await x.ask(other, "try_again");
    await x.approve(asked.command);
    const before = await x.files();
    expect(before).toHaveLength(3);
    expect(await x.withdraw(other, "try_again", undefined, plugin === "running" ? undefined : x.restarted(), at)).toBe(false);
    expect(await x.files()).toEqual(before);
    expect(await x.decide(other, "try_again")).toEqual({ state: "decided" });
  });

  it("keeps a request that was sent without an answer, so that only the same operation is repeated", async () => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    await x.approve((await x.ask(found, "send_again")).command);
    const answer = x.request.getMockImplementation()!, sent: unknown[] = [];
    x.request.mockImplementation(async (method, params) => {
      if (method !== "delivery.resolve") return answer(method, params);
      sent.push(params.operation_id);
      if (sent.length > 1) return answer(method, params);
      throw new KernelClientError("kernel_unavailable", "fixture");
    });
    expect(await x.decide(found, "send_again")).toEqual({ state: "unanswered" });
    expect(await x.withdraw(found, "send_again")).toBe(false);
    expect(await x.decide(found, "send_again")).toEqual({ state: "decided" });
    expect(new Set(sent).size).toBe(1);
  });

  it.skipIf(process.getuid?.() === 0)("says so if the request file stays, and uses no approval then either", async () => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    const asked = await x.ask(found, "send_again");
    await x.approve(asked.command);
    await chmod(x.paths.approvals, 0o500);
    onTestFinished(() => chmod(x.paths.approvals, 0o700).catch(() => {}));
    expect(await x.withdraw(found, "send_again")).toBe(false);
    await chmod(x.paths.approvals, 0o700);
    expect((await x.ask(found, "send_again")).command).not.toBe(asked.command);
    expect(x.resolved).toEqual([]);
  });

  it("says so if only the receipt of the request stays", async () => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    const { command } = await x.ask(found, "send_again");
    const { receipt } = JSON.parse(await readFile(/--request '([^']+)'/.exec(command)![1]!, "utf8"));
    // Nothing can unlink a folder.
    await mkdir(receipt);
    expect(await x.withdraw(found, "send_again")).toBe(false);
    expect(await x.files()).toEqual([basename(receipt)]);
  });

  it("shows the item again if the kernel refuses the request after the approval", async () => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    await x.approve((await x.ask(found, "send_again")).command);
    // Between the last look and the request.
    const answer = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (method, params) => {
      if (method === "delivery.resolve") x.messages.get(1)!.state = "handed_off";
      return answer(method, params);
    });
    expect(await x.decide(found, "send_again")).toEqual({ state: "changed" });
    expect(x.messages.get(1)!.state).toBe("handed_off");
  });

  it("asks for the same operation again after a lost answer, so that the message is queued once", async () => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    await x.approve((await x.ask(found, "send_again")).command);
    x.kernel.lose = true;
    expect(await x.decide(found, "send_again")).toEqual({ state: "unanswered" });
    expect(await x.decide(found, "send_again")).toEqual({ state: "changed" });
    expect(x.resolved).toHaveLength(1);

    // The kernel never got this one, and lost the grant in a restart.
    x.uncertain(2);
    const second = await x.item("message:2");
    await x.approve((await x.ask(second, "settled")).command);
    const answer = x.request.getMockImplementation()!;
    x.request.mockImplementation(async (method, params) => {
      if (method !== "delivery.resolve") return answer(method, params);
      x.request.mockImplementation(answer);
      throw new KernelClientError("kernel_unavailable", "fixture");
    });
    expect(await x.decide(second, "settled")).toEqual({ state: "unanswered" });
    x.grants.clear();
    const next = await x.ask(second, "settled");
    await x.approve(next.command);
    expect(await x.decide(second, "settled")).toEqual({ state: "decided" });
    const ids = x.request.mock.calls.filter(([method, params]) => method === "delivery.resolve" && params.delivery_id === deliveryOf(2)).map(([, params]) => params.operation_id);
    expect(new Set(ids).size).toBe(1);
  });

  it("ends an approval that came too late, or that has a wrong receipt", async () => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    const { expiresAt } = await x.ask(found, "settled");
    const now = vi.spyOn(Date, "now").mockReturnValue(expiresAt);
    onTestFinished(() => now.mockRestore());
    expect(await x.decide(found, "settled")).toEqual({ state: "approval_ended", reason: "expired" });
    now.mockRestore();

    const { command } = await x.ask(found, "settled");
    const { receipt } = JSON.parse(await readFile(/--request '([^']+)'/.exec(command)![1]!, "utf8"));
    await writeFile(receipt, JSON.stringify({ operationId: "another", digest: "sha256:" }), { mode: 0o600 });
    expect(await x.decide(found, "settled")).toEqual({ state: "approval_ended", reason: "failed" });
    expect([x.resolved, await x.files()]).toEqual([[], []]);
  });

  it("decides nothing without an answer of the kernel", async () => {
    const x = await fixture();
    x.uncertain(1);
    const found = await x.item("message:1");
    await x.approve((await x.ask(found, "send_again")).command);
    x.kernel.online = false;
    await expect(x.decide(found, "send_again")).rejects.toMatchObject({ code: "kernel_unavailable" });
    await expect(x.decide(found, "send_again", undefined, { ...x.place, kernel: undefined })).rejects.toMatchObject({ reason: "kernel_unavailable" });
    expect(x.messages.get(1)!.state).toBe("uncertain");
    // The approval still belongs to this choice.
    x.kernel.online = true;
    expect(await x.decide(found, "send_again")).toEqual({ state: "decided" });
  });

  it("decides nothing but an earlier action while a switch or a hand-back is open", async () => {
    const x = await fixture();
    x.uncertain(1);
    x.intent(1, "archive");
    const [message, action] = await x.items();
    const open = { ...x.place, charge: undefined };
    expect(await x.items(open)).toEqual([]);
    expect(await x.decide(message!, "send_again", undefined, open)).toEqual({ state: "changed" });
    expect(await x.decide(action!, "leave", undefined, open)).toEqual({ state: "changed" });
  });
});

describe("after a hand-back", () => {
  const saved = (seq: number) => ({ seq, deliveryId: deliveryOf(seq), fromMemberId: "lead", fromAgentId: "agent-lead", toMemberId: "worker", toAgentId: "agent-saved",
    summary: `Message ${seq}`, body: "Body", timestamp: 100 + seq, deliveryStatus: "uncertain" as const });

  it("offers no second delivery, and settles with the kernel and in the saved copy", async () => {
    const x = await fixture();
    const back: DecisionPlace = { ...x.place, charge: "paseo", messages: async () => [saved(1), saved(2)] };
    x.uncertain(1);
    // The copy is older than this decision.
    x.messages.set(2, { state: "failed", outcome_unknown: true });
    const items = await x.items(back);
    expect(items).toMatchObject([{ id: `message:1:${deliveryOf(1)}`, agentId: "agent-saved", choices: ["settled"] }]);
    expect(await x.decide(items[0]!, "send_again", undefined, back)).toEqual({ state: "changed" });
    await x.approve((await x.ask(items[0]!, "settled", undefined, back)).command);
    expect(await x.decide(items[0]!, "settled", undefined, back)).toEqual({ state: "decided" });
    expect(x.settled).toHaveBeenCalledExactlyOnceWith(deliveryOf(1));
    expect(x.resolved).toMatchObject([{ action: "abandon" }]);
  });

  it("shows the saved copy without choices while the kernel does not answer", async () => {
    const x = await fixture();
    await x.journal("accepted");
    const items = await x.items({ ...x.place, kernel: undefined, charge: "paseo", messages: async () => [saved(1)] });
    expect(items).toMatchObject([{ seq: 1, known: "paseo_accepted", choices: [] }]);
  });

  it("links the sessions that the last hand-back left alone, until they have ended", async () => {
    const x = await fixture();
    const sessions = { archive: [], runtimeRemovals: [], receipts: [], unexplained: [], withoutReceipt: [],
      mayStillRun: [{ memberId: "helper", agentId: "agent-left", intentId: "int_1", replayKey: "r1", candidates: [] },
        { memberId: "helper", intentId: "int_2", replayKey: "r2", candidates: ["agent-maybe", "agent-ended"] },
        { memberId: "gone", agentId: "agent-ended", intentId: "int_3", replayKey: "r3", candidates: [] }],
      inUse: [{ memberId: "old", agentId: "agent-shared", usedBy: "lead" }], mislabelled: [{ agentId: "agent-other" }] };
    const record = { format: 1 as const, handbackDigest: `sha256:${"a".repeat(64)}`, done: true, lost: [], sessions,
      definition: { file: "f", before: `sha256:${"b".repeat(64)}`, after: `sha256:${"b".repeat(64)}`, text: "", changes: [], spawningStopped: false, unpublishedApply: false, aliasesWrittenOut: false } };
    await saveMirrorRecord(x.fence, record);
    for (const id of ["agent-left", "agent-maybe", "agent-shared", "agent-other"]) x.live.add(id);
    const back: DecisionPlace = { ...x.place, charge: "paseo", messages: async () => [] };
    expect(await x.items(back)).toMatchObject([
      { kind: "session", cause: "may_still_run", agentId: "agent-left", memberId: "helper", choices: [] },
      { kind: "session", cause: "may_still_run", memberId: "helper", candidates: ["agent-maybe"], choices: [] },
      { kind: "session", cause: "in_use", agentId: "agent-shared", usedBy: "lead", choices: [] },
      { kind: "session", cause: "other_labels", agentId: "agent-other", choices: [] },
    ]);
    expect(await x.items()).toEqual([]);
    await saveMirrorRecord(x.fence, { ...record, done: false });
    expect(await x.items(back)).toEqual([]);
  });
});

describe("an uncertain archive or cleanup", () => {
  it.each([
    ["try_again", { action: "retry", accept_duplicate: true }, "pending"],
    ["leave", { action: "abandon" }, "failed"],
  ] as const)("carries out `%s` for exactly one intent", async (choice, params, state) => {
    const x = await fixture();
    x.intent(1, "archive", { binding: { kind: "paseo", agent_id: "agent-helper" } });
    x.intent(2, "cleanup");
    const found = await x.items();
    // Without a receipt, nobody knows which session a cleanup is about.
    expect(found).toMatchObject([{ kind: "action", action: "archive", memberId: "helper", agentId: "agent-helper", choices: ["try_again", "leave"] },
      { action: "cleanup", choices: ["try_again", "leave"] }]);
    expect(found[1]).not.toHaveProperty("agentId");
    await x.approve((await x.ask(found[0]!, choice)).command);
    await x.ask(found[1]!, choice);
    expect(await x.decide(found[0]!, choice)).toEqual({ state: "decided" });
    expect(x.resolved).toEqual([{ method: "intent.resolve", intent_id: intentOf(1), operation_id: expect.any(String), ...params }]);
    expect([x.intents.get(intentOf(1))!.state, x.intents.get(intentOf(2))!.state]).toEqual([state, "uncertain"]);
  });

  it("offers nothing for another kind, and refuses one that another lease has changed", async () => {
    const x = await fixture();
    x.intent(1, "create");
    x.intent(2, "archive");
    const [create, archive] = await x.items();
    expect(create).toMatchObject({ action: "create", choices: [] });
    expect(await x.decide(create!, "try_again")).toEqual({ state: "changed" });
    await x.approve((await x.ask(archive!, "try_again")).command);
    x.intents.get(intentOf(2))!.lease_epoch = 2;
    expect(await x.decide(archive!, "try_again")).toEqual({ state: "changed" });
    expect(x.resolved).toEqual([]);
  });
});

const running = await processIdentity(), ended = { ...running, boot: randomUUID() };
describe("an earlier action without a result", () => {
  const audit = async (x: Awaited<ReturnType<typeof fixture>>, { journalId }: EffectMarker) =>
    JSON.parse(await readFile(join(x.fence.directory, `resolution-${journalId}.json`), "utf8"));

  it("is recorded as unknown after the approval on this host, and nothing else changes", async () => {
    const x = await fixture();
    x.intent(1, "create", { state: "failed" });
    const marker = await x.pending({ kind: "intent", claimId: intentOf(1) });
    const [found] = await x.items();
    expect(found).toEqual({ kind: "earlier", id: `earlier:${marker.journalId}`, at: marker.startedAt, outcome: "unknown", action: "create", memberId: "helper",
      choices: ["record_unknown"], state: expect.any(String) });
    const asked = await x.ask(found!, "record_unknown");
    expect(asked.passphrase).toBe(false);
    expect(await x.decide(found!, "record_unknown")).toEqual(asked);
    expect(await x.gate.pending(x.fence)).toEqual(marker);
    await x.approve(asked.command);
    expect(await x.decide(found!, "record_unknown")).toEqual({ state: "decided" });
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    expect(await audit(x, marker)).toMatchObject({ marker, decision: { source: "operator", disposition: "uncertain", actor: operatorId } });
    expect(x.request.mock.calls.filter(([method]) => method.endsWith(".resolve"))).toEqual([]);
    expect(await x.items()).toEqual([]);
  });

  it("does not let the approval of one record settle the next one", async () => {
    const x = await fixture();
    const first = await x.pending();
    const [shown] = await x.items();
    const asked = await x.ask(shown!, "record_unknown");
    await x.approve(asked.command);
    const second = await x.pending({ claimId: deliveryOf(2) });
    expect(await x.decide(shown!, "record_unknown")).toEqual({ state: "changed" });
    const [next] = await x.items();
    expect((await x.ask(next!, "record_unknown")).command).not.toBe(asked.command);
    expect(await x.gate.pending(x.fence)).toEqual(second);
    expect(await readdir(x.fence.directory)).not.toContain(`resolution-${first.journalId}.json`);
  });

  it("gives the approval up, and the command is worth nothing afterwards", async () => {
    const x = await fixture();
    const marker = await x.pending();
    const [shown] = await x.items();
    const asked = await x.ask(shown!, "record_unknown");
    expect(await x.withdraw(shown!, "record_unknown", window("b"))).toBe(false);
    expect(await x.decide(shown!, "record_unknown")).toEqual(asked);
    await x.approve(asked.command);
    expect(await x.withdraw(shown!, "record_unknown")).toBe(true);
    expect(await x.files()).toEqual([]);
    // The text in the terminal can still write its file. Nothing accepts it.
    await x.approve(asked.command);
    const next = await x.ask(shown!, "record_unknown");
    expect(next.command).not.toBe(asked.command);
    expect(await x.decide(shown!, "record_unknown")).toEqual(next);
    expect(await x.gate.pending(x.fence)).toEqual(marker);
    expect(await readdir(x.fence.directory)).not.toContain(`resolution-${marker.journalId}.json`);
  });

  it.skipIf(process.getuid?.() === 0)("says so if the receipt stays, and uses it no more", async () => {
    const x = await fixture();
    const marker = await x.pending();
    const [shown] = await x.items();
    const asked = await x.ask(shown!, "record_unknown");
    await x.approve(asked.command);
    await chmod(x.paths.approvals, 0o500);
    onTestFinished(() => chmod(x.paths.approvals, 0o700).catch(() => {}));
    expect(await x.withdraw(shown!, "record_unknown")).toBe(false);
    expect((await x.ask(shown!, "record_unknown")).command).not.toBe(asked.command);
    await chmod(x.paths.approvals, 0o700);
    expect(await x.gate.pending(x.fence)).toEqual(marker);
  });

  it("keeps a saved result, and shows the record again if one arrives after it was shown", async () => {
    const x = await fixture();
    const marker = await x.pending();
    const [shown] = await x.items();
    await x.approve((await x.ask(shown!, "record_unknown")).command);
    await x.write(`effect-${hash(marker.operationId)}.json`, { marker, result: { outcome: "accepted", evidence: "late" } });
    expect(await x.decide(shown!, "record_unknown")).toEqual({ state: "changed" });
    const [next] = await x.items();
    expect(next).toMatchObject({ outcome: "accepted" });
    await x.approve((await x.ask(next!, "record_unknown")).command);
    expect(await x.decide(next!, "record_unknown")).toEqual({ state: "decided" });
    x.uncertain(1);
    expect(await x.item("message:1")).toMatchObject({ known: "paseo_accepted" });
  });

  it("asks again if the host's records changed after the approval", async () => {
    const x = await fixture();
    await x.pending();
    const [shown] = await x.items();
    const first = await x.ask(shown!, "record_unknown");
    await x.approve(first.command);
    x.control.revision++;
    const second = await x.ask(shown!, "record_unknown");
    expect(second.command).not.toBe(first.command);
    await x.approve(second.command);
    expect(await x.decide(shown!, "record_unknown")).toEqual({ state: "decided" });
  });

  it("keeps the approval while an open switch tries again, and records nothing meanwhile", async () => {
    const x = await fixture();
    const marker = await x.pending();
    const [shown] = await x.items();
    const asked = await x.ask(shown!, "record_unknown");
    const running: DecisionPlace = { ...x.place, busy: "switch_running" };
    await x.approve(asked.command);
    expect(await x.decide(shown!, "record_unknown", undefined, running)).toEqual(asked);
    expect(await x.decide(shown!, "record_unknown", window("b"), running)).toEqual({ state: "changed" });
    expect(await x.gate.pending(x.fence)).toEqual(marker);
    expect(await x.decide(shown!, "record_unknown")).toEqual({ state: "decided" });
  });

  it("finishes an earlier decision without a second approval", async () => {
    const x = await fixture();
    const marker = await x.pending();
    await x.gate.decidePending(x.fence, marker.journalId, async () =>
      ({ source: "operator", disposition: "uncertain", actor: operatorId, approvalId: randomUUID(), reason: "earlier" }));
    const [shown] = await x.items();
    expect(await x.decide(shown!, "record_unknown")).toEqual({ state: "decided" });
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    expect(await audit(x, marker)).toMatchObject({ decision: { reason: "earlier" } });
  });

  it.each<[string, object, object, string | undefined]>([
    ["this worker made the call, and it has returned", {}, {}, undefined],
    ["the kernel has replaced the worker", { workerGeneration: 1 }, { worker_generation: 2 }, undefined],
    ["the kernel has not replaced the worker yet", { workerGeneration: 1 }, {}, "worker_not_replaced"],
    ["the Swarm has left that period since, and the process of the call has ended", { workerGeneration: 1, process: ended }, { mode_revision: 2 }, undefined],
    ["the Swarm has left that period since, but the process of the call still runs", { workerGeneration: 1, process: running }, { mode_revision: 2 }, "process_running"],
    ["the Swarm has left that period since, and nobody knows the process of the call", { workerGeneration: 1 }, { mode_revision: 2 }, "process_running"],
    ["the process of the call has ended, but the kernel has not replaced the worker", { workerGeneration: 1, process: ended }, {}, "worker_not_replaced"],
    ["a newer worker made the call", { workerGeneration: 3 }, { worker_generation: 3 }, "newer_worker"],
    ["a newer worker has the Swarm", { workerGeneration: 1 }, { worker_generation: 3, mode_revision: 2 }, "newer_worker"],
  ])("when %s", async (_label, patch, record, waits) => {
    const x = await fixture();
    const newer = (await WorkerGeneration.start(x.fence.root, x.snapshot()))!;
    const second = { ...x.place, gate: new EffectGate(Date.now, newer), kernel: { ...x.place.kernel!, workerNumber: newer.number } };
    await x.pending({ workerGeneration: 2, ...patch });
    Object.assign(x.record, record);
    const [found] = await x.items(second);
    expect(found).toMatchObject({ choices: waits ? [] : ["record_unknown"] });
    expect((found as { waits?: string }).waits).toBe(waits);
    if (waits) expect(await x.decide(found!, "record_unknown", undefined, second)).toEqual({ state: "changed" });
  });

  it("offers nothing while a call runs, the loop recovers or the kernel is away, and hides a normal call", async () => {
    const x = await fixture();
    await x.pending();
    const waits = async (at?: DecisionPlace) => (await x.items(at)).map(found => [found.choices, (found as { waits?: string }).waits]);
    await x.gate.withSwarms([swarmId], async () => expect(await waits()).toEqual([[[], "call_running"]]));
    expect(await waits({ ...x.place, busy: "recovering" })).toEqual([[[], "recovering"]]);
    // After a downgrade, the loop tries for nothing.
    x.record.mode_revision = 2;
    expect(await waits({ ...x.place, busy: "recovering" })).toEqual([[["record_unknown"], undefined]]);
    x.record.mode_revision = 1;
    expect(await waits({ ...x.place, busy: "switch_running" })).toEqual([[[], "switch_running"]]);
    expect(await waits({ ...x.place, kernel: undefined, charge: undefined })).toEqual([[[], "kernel_unavailable"]]);
    await x.pending({ startedAt: Date.now() });
    await x.gate.withSwarms([swarmId], async () => expect(await waits()).toEqual([]));
    expect(await waits()).toEqual([[["record_unknown"], undefined]]);
  });

  it("names who still holds the record", async () => {
    const x = await fixture();
    const marker = await x.pending();
    await x.write(`released-${marker.journalId}.json`, { operationId: marker.operationId });
    const [found] = await x.items();
    expect(found).toMatchObject({ waits: "release_pending", choices: [], owner: { path: join(x.fence.directory, `released-${marker.journalId}.json`) } });
    expect(await x.decide(found!, "record_unknown")).toEqual({ state: "changed" });
    expect(await x.gate.pending(x.fence)).toEqual(marker);
  });
});
