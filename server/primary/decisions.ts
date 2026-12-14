import { createHash, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import type { DecisionChoice, DecisionInput, DecisionItem, DecisionResult, markerWaits, messageFacts } from "../../shared/kernel-rpc";
import type { StructuredFeedMessage } from "../../shared/team-feed";
import { KernelClientError, type KernelV03Connection, type KernelV03Params, type KernelV03Result } from "../kernel-client";
import type { ApprovalStore } from "../shadow/approvals";
import { ApprovalEnded, requestApproval, type ApprovalPlace, type KernelApproval } from "../shadow/kernel-approval";
import { missing } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import type { EffectGate, EffectMarker } from "./effect-gate";
import { ownProcess, ReleaseBlocked } from "./effect-release";
import type { FenceStore } from "./fence-store";
import { intentPages } from "./intent-executor";
import { lastMirrorRecord } from "./mirror-record";
import { PendingMarkerSettlement, type MarkerApproval } from "./settlement";
import { unanswered, unboundSessions } from "./stop";
import { needsApproval } from "./switch-run";
import type { Message } from "./switched";

type Item<Kind extends DecisionItem["kind"]> = Extract<DecisionItem, { kind: Kind }>;
type Wait = (typeof markerWaits)[number];
type Intent = KernelV03Result<"intent.list">["intents"][number];

/** One Swarm, as far as a decision needs it. */
export type DecisionPlace = {
  fence: FenceStore; gate: EffectGate;
  /** Who serves the Swarm. Undefined while a switch or a hand-back is open, and then only an earlier action can be decided. */
  charge?: "kernel" | "paseo";
  /** Absent if the kernel does not answer. Only an earlier action can be decided then, and only with `offline`. */
  kernel?: { connection: KernelV03Connection; workerNumber: number };
  /** Nothing answers at the kernel's socket. The ledger has to confirm that no kernel runs before anything is recorded. */
  offline?: boolean;
  /** Whether something in this process still settles an earlier action by itself. */
  busy?: "recovering" | "switch_running";
  /** In charge: what the kernel lists as uncertain. After a hand-back: the saved copy. */
  messages(): Promise<{ message: Message; agentId?: string }[] | StructuredFeedMessage[]>;
  /** Whether Paseo has a session that is not archived. One that cannot be read counts. */
  live(agentId: string): Promise<boolean>;
  /** After a hand-back, the kernel has settled this message. The saved copy still shows it as uncertain. */
  settled?(deliveryId: string): Promise<unknown>;
  approvals: ApprovalPlace;
};

/** A normal call has a record too. Only one that lasts this long is worth showing while the plugin still works on it. */
const quietMs = 30_000;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const outcomeName = /^effect-[0-9a-f]{64}\.json$/;

/** What the journal says about each delivery. `damaged`: a record cannot be read, so nothing proves that something was not sent. */
export async function deliveryRecords(fence: FenceStore, gate: EffectGate) {
  const found = new Map<string, { operationId: string; outcome: string; agentId: string; at: number }[]>();
  let damaged = false;
  const names = await readdir(fence.directory).catch(error => { if (missing(error)) return []; throw error; });
  for (const name of names.filter(item => outcomeName.test(item)).sort()) {
    try {
      const { marker, result } = await gate.readOutcome(fence, name);
      if (marker.kind !== "delivery") continue;
      const records = found.get(marker.claimId) ?? [];
      records.push({ operationId: marker.operationId, outcome: result.outcome, agentId: marker.nativeHandle, at: marker.startedAt });
      found.set(marker.claimId, records);
    } catch (error) {
      // Retention removes a record only after the kernel has a final state for it.
      if (!missing(error)) damaged = true;
    }
  }
  const pending = await gate.pending(fence).catch(() => { damaged = true; return undefined; });
  return { found, damaged, pending };
}
type Records = Awaited<ReturnType<typeof deliveryRecords>>;

/** The first statement that the journal proves. "Not sent" speaks only for this plugin: another installation may have sent it. */
export function messageFact(deliveryId: string, { found, damaged, pending }: Pick<Records, "damaged" | "pending"> &
  { found: ReadonlyMap<string, readonly { outcome: string }[]> }): (typeof messageFacts)[number] {
  const records = found.get(deliveryId) ?? [];
  if (records.some(record => record.outcome === "accepted")) return "paseo_accepted";
  if (!damaged && records.length && records.every(record => record.outcome === "not_attempted") &&
      !(pending?.kind === "delivery" && pending.claimId === deliveryId)) return "not_sent";
  return "unknown";
}

const messageId = (seq: number, deliveryId: string) => `message:${seq}:${deliveryId}`;

function messageItem(place: DecisionPlace, message: Message, records: Records, agentId?: string): Item<"message"> {
  const { delivery, message_id: { origin_seq: seq } } = message;
  const known = messageFact(delivery.delivery_id, records);
  const attempts = [...records.found.get(delivery.delivery_id) ?? []].sort((left, right) => right.at - left.at);
  const session = attempts[0]?.agentId ?? agentId;
  return { kind: "message", id: messageId(seq, delivery.delivery_id), seq, from: message.from_member_id, memberId: message.to_member_id, summary: message.summary,
    at: message.admitted_at_ms, ...(session && { agentId: session }), known,
    choices: !place.kernel ? [] : place.charge === "kernel" ? ["settled", "send_again"] : ["settled"],
    state: digest([place.charge, delivery, known, attempts.map(({ operationId, outcome }) => [operationId, outcome])]) };
}

async function readMessage({ fence: { scope }, kernel }: DecisionPlace, seq: number) {
  try {
    return (await kernel!.connection.request("message.get",
      { message_id: { swarm_id: scope.swarmId, origin_node: scope.nodeId, origin_seq: seq } })).message;
  } catch (error) {
    if (error instanceof KernelClientError && error.code === "not_found") return;
    throw error;
  }
}

const isKernelRow = (row: Awaited<ReturnType<DecisionPlace["messages"]>>[number]): row is { message: Message; agentId?: string } => "message" in row;

async function messageItems(place: DecisionPlace) {
  const rows = await place.messages();
  if (!rows.length) return [];
  const records = await deliveryRecords(place.fence, place.gate);
  const items: DecisionItem[] = [];
  for (const row of rows) {
    if (isKernelRow(row)) {
      items.push(messageItem(place, row.message, records, row.agentId));
      continue;
    }
    const message = place.kernel && await readMessage(place, row.seq);
    if (message) {
      // The copy can be older than a decision.
      if (message.delivery.state === "uncertain") items.push(messageItem(place, message, records, row.toAgentId));
      continue;
    }
    items.push({ kind: "message", id: messageId(row.seq, row.deliveryId), seq: row.seq, from: row.fromMemberId, memberId: row.toMemberId, agentId: row.toAgentId,
      summary: row.summary, at: row.timestamp, known: messageFact(row.deliveryId, records), choices: [], state: digest(["saved", row.deliveryId]) });
  }
  return items;
}

async function intentItems({ fence, kernel }: DecisionPlace) {
  const items: DecisionItem[] = [];
  let created: Map<string, string> | undefined;
  for await (const page of intentPages({ swarm_id: fence.scope.swarmId, state: "uncertain" }, params => kernel!.connection.request("intent.list", params))) {
    for (const intent of page.intents) {
      const agentId = intent.binding?.agent_id ?? (created ??= await unboundSessions(fence)).get(intent.replay_key);
      items.push({ kind: "action", id: `action:${intent.intent_id}`, action: intent.kind, at: intent.issued_at_ms,
        ...(intent.member_id && { memberId: intent.member_id }), ...(agentId && { agentId }),
        // Any other kind can have started a session that nobody knows, and neither choice would settle that.
        choices: intent.kind === "archive" || intent.kind === "cleanup" ? ["try_again", "leave"] : [],
        // The confirmation names the session, so it is part of what was shown.
        state: digest([intent, agentId]) });
    }
  }
  return items;
}

/** Rule of D2-2: the call is over, or the kernel has replaced its worker. After a later mode, the end of its process counts too. */
async function stillOpen(marker: Readonly<EffectMarker>, gate: EffectGate, { connection, workerNumber }: NonNullable<DecisionPlace["kernel"]>,
  recovering: boolean): Promise<Wait | undefined> {
  const { record } = await connection.request("swarm.mode.get", { swarm_id: marker.swarmId });
  if (record.worker_generation > workerNumber || marker.workerGeneration > workerNumber) return "newer_worker";
  // Whoever asks holds the gate of this Swarm or has seen it free, so no call of this worker runs.
  const over = marker.workerGeneration === workerNumber || record.worker_generation === workerNumber;
  // No loop can attach to that time again, so none can settle this by itself either.
  if (record.mode_revision > marker.modeRevision) return over || await gate.callEnded(marker) ? undefined : "process_running";
  return recovering ? "recovering" : over ? undefined : "worker_not_replaced";
}

async function describeMarker({ kernel }: DecisionPlace, marker: Readonly<EffectMarker>) {
  if (marker.kind === "delivery") {
    const message = kernel && marker.message && await readMessage({ kernel, fence: { scope: {
      swarmId: marker.swarmId, nodeId: marker.message.origin_node } } } as DecisionPlace, marker.message.origin_seq);
    return { action: "message" as const, agentId: marker.nativeHandle, ...(message && { memberId: message.to_member_id }) };
  }
  if (!kernel) return {};
  let intent: Intent | undefined;
  for await (const page of intentPages({ swarm_id: marker.swarmId }, params => kernel.connection.request("intent.list", params))) {
    intent = page.intents.find(item => item.intent_id === marker.claimId);
    if (intent) break;
  }
  return intent ? { action: intent.kind, ...(intent.member_id && { memberId: intent.member_id }),
    ...(intent.binding && { agentId: intent.binding.agent_id }) } : {};
}

/** Who may still be removing this record. Nobody else may touch it then. */
async function heldBy({ fence, gate }: DecisionPlace, marker: EffectMarker) {
  try { await gate.checkReleaseQuiescence(fence, marker); }
  catch (error) { if (error instanceof ReleaseBlocked) return error.owner; throw error; }
  const target = await gate.releaseTarget(fence, marker);
  return target?.finalizer ? undefined : target;
}

async function markerItem(place: DecisionPlace): Promise<Item<"earlier"> | undefined> {
  const { fence, gate, kernel } = place;
  const marker = await gate.pending(fence);
  if (!marker) return;
  const recovering = place.busy === "recovering";
  let waits: Wait | undefined = place.busy === "switch_running" ? place.busy : gate.busy(fence.scope.swarmId) ? "call_running" : undefined;
  let owner: Item<"earlier">["owner"];
  if (!waits) {
    const held = await heldBy(place, marker);
    if (held) {
      waits = "release_pending";
      owner = { path: held.path, ...(held.finalizer && { pid: held.finalizer.pid }) };
    } else waits = kernel ? await stillOpen(marker, gate, kernel, recovering)
      : !place.offline ? "kernel_unavailable" : await gate.callEnded(marker) ? undefined : "process_running";
    if (waits === "process_running" && marker.process) owner = { pid: marker.process.pid, ...(await ownProcess(marker.process) && { self: true as const }) };
  }
  const working = waits === "switch_running" || waits === "call_running" || waits === "recovering" || (!kernel && recovering);
  if (working && Date.now() - marker.startedAt < quietMs) return;
  const offline = !kernel && !waits;
  const outcome = await gate.savedOutcome(fence, marker) ?? "unknown";
  return { kind: "earlier", id: `earlier:${marker.journalId}`, at: marker.startedAt, outcome, ...(waits && { waits }), ...(owner && { owner }),
    ...(offline && { offline }), ...await describeMarker(place, marker), choices: waits ? [] : ["record_unknown"],
    // A click for one way never counts for the other.
    state: digest([marker, outcome, ...offline ? ["offline"] : []]) };
}

/** Sessions that the last hand-back left alone, as long as they still run. */
async function sessionItems({ fence, live }: DecisionPlace) {
  const saved = await lastMirrorRecord(fence).catch(error => { if (missing(error)) return undefined; throw error; });
  if (!saved) return [];
  const { mayStillRun, inUse, mislabelled } = saved.sessions;
  const named = [...mayStillRun.map(item => ({ ...item, cause: "may_still_run" as const })),
    ...inUse.map(item => ({ ...item, cause: "in_use" as const, candidates: [] })),
    ...mislabelled.map(item => ({ ...item, cause: "other_labels" as const, candidates: [] }))];
  const items: DecisionItem[] = [];
  for (const { cause, memberId, agentId, candidates, ...rest } of named) {
    const running: string[] = [];
    for (const candidate of candidates) if (await live(candidate)) running.push(candidate);
    if (agentId ? !await live(agentId) : candidates.length > 0 && !running.length) continue;
    const key = digest([saved.handbackDigest, cause, memberId, agentId, rest]);
    items.push({ kind: "session", id: `session:${key}`, state: key, cause, candidates: running, choices: [], ...(memberId && { memberId }),
      ...(agentId && { agentId }), ...("usedBy" in rest && rest.usedBy && { usedBy: rest.usedBy }) });
  }
  return items;
}

/** Everything that waits for the user. Reads only. Throws if the kernel stops answering while this asks it. */
export async function listDecisions(place: DecisionPlace): Promise<DecisionItem[]> {
  const marker = await markerItem(place);
  const { charge, kernel } = place;
  return [...marker ? [marker] : [], ...charge ? await messageItems(place) : [], ...charge === "kernel" && kernel ? await intentItems(place) : [],
    ...charge === "paseo" ? await sessionItems(place) : []];
}

/** The one item, read again from its source. */
async function readItem(place: DecisionPlace, id: string): Promise<DecisionItem | undefined> {
  const [kind, name] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)];
  if (kind === "earlier") {
    const item = await markerItem(place);
    return item?.id === id ? item : undefined;
  }
  const seq = /^([1-9][0-9]{0,15}):/.exec(name)?.[1];
  if (kind === "message" && place.charge && seq) {
    const message = await readMessage(place, Number(seq));
    const item = message?.delivery.state === "uncertain" ? messageItem(place, message, await deliveryRecords(place.fence, place.gate)) : undefined;
    return item?.id === id ? item : undefined;
  }
  if (kind === "action" && place.charge === "kernel") return (await intentItems(place)).find(item => item.id === id);
}

type Resolve = { method: "delivery.resolve"; params: KernelV03Params<"delivery.resolve"> } | { method: "intent.resolve"; params: KernelV03Params<"intent.resolve"> };
type Asked = Pick<DecisionInput, "state" | "choice" | "continuation"> & (
  | { request: Resolve; approval?: KernelApproval }
  | { receipt: { operationId: string; command: string; expiresAt: number }; revision: number });

function requestFor({ fence }: DecisionPlace, { kind, id }: DecisionItem, choice: DecisionChoice): Resolve {
  const operation_id = `decide:${randomUUID()}`;
  if (kind === "message") {
    const common = { swarm_id: fence.scope.swarmId, delivery_id: id.slice(id.lastIndexOf(":") + 1), operation_id };
    return { method: "delivery.resolve", params: choice === "send_again" ? { ...common, action: "requeue", accept_duplicate: true }
      : { ...common, action: "abandon" } };
  }
  const common = { intent_id: id.slice(id.indexOf(":") + 1), operation_id };
  // Archiving twice changes nothing, but this Driver does not declare that, so the kernel asks for the word.
  return { method: "intent.resolve", params: choice === "try_again" ? { ...common, action: "retry", accept_duplicate: true }
    : { ...common, action: "abandon" } };
}

const same = (asked: Asked, input: DecisionInput) =>
  asked.state === input.state && asked.choice === input.choice && asked.continuation === input.continuation;

/**
 * Carries out one choice for one item. The kernel grants one approval for one exact request, and a request names one item, so
 * no approval can serve a second one. Nothing here waits: the caller repeats the call after the user has approved it.
 */
export class DecisionMaker {
  readonly #asked = new Map<string, Asked>();
  #tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly markers: ApprovalStore<MarkerApproval>) {}

  /** One at a time, so that two windows cannot ask for two approvals of the same choice. */
  decide(place: DecisionPlace, input: DecisionInput): Promise<DecisionResult> {
    const run = this.#tail.then(() => this.#decide(place, input));
    this.#tail = run.catch(() => {});
    return run;
  }

  async #decide(place: DecisionPlace, input: DecisionInput): Promise<DecisionResult> {
    const { kernel } = place;
    if (!kernel) throw new EffectsBlocked("kernel_unavailable");
    const slot = JSON.stringify([place.fence.directory, input.id]);
    const item = await readItem(place, input.id);
    const earlier = this.#asked.get(slot);
    if (!item || item.state !== input.state) {
      await this.#forget(slot);
      return { state: "changed" };
    }
    if (!item.choices.includes(input.choice)) {
      // An open switch tries again by itself from time to time. The approval of the same item outlasts such an attempt.
      if (item.kind !== "earlier" || !item.waits || !earlier || !("receipt" in earlier) || !same(earlier, input)) return { state: "changed" };
      const { command, expiresAt } = earlier.receipt;
      return { state: "approval", command, expiresAt, passphrase: false };
    }
    // Another choice or another window needs its own approval.
    if (earlier && !same(earlier, input)) await this.#forget(slot);
    return item.kind === "earlier" ? this.#recordUnknown(place, kernel, slot, input) : this.#resolve(place, kernel.connection, slot, item, input);
  }

  async #forget(slot: string) {
    const asked = this.#asked.get(slot);
    this.#asked.delete(slot);
    if (asked && "request" in asked) await asked.approval?.discard();
  }

  /**
   * The user gave the approval up. This decides nothing and asks no kernel. It touches only what this process remembers for this
   * Swarm and this very input, because a request file does not always say which Swarm asked. False if nothing is remembered, for
   * example after a restart, or if a file may still be there. The approval is of no use here either way, and the file expires.
   */
  withdraw(fence: FenceStore, input: DecisionInput): Promise<boolean> {
    const run = this.#tail.then(() => this.#withdraw(fence, input));
    this.#tail = run.catch(() => {});
    return run;
  }

  async #withdraw(fence: FenceStore, input: DecisionInput) {
    const slot = JSON.stringify([fence.directory, input.id]), asked = this.#asked.get(slot);
    if (!asked || !same(asked, input)) return false;
    // This request was sent, and the kernel may have carried it out. The window that sent it can still repeat the same operation.
    if ("request" in asked && !asked.approval) return false;
    this.#asked.delete(slot);
    return "receipt" in asked ? this.markers.withdraw(asked.receipt.operationId) : asked.approval!.discard();
  }

  async #resolve(place: DecisionPlace, connection: KernelV03Connection, slot: string, item: DecisionItem,
    { state, choice, continuation }: DecisionInput): Promise<DecisionResult> {
    let asked = this.#asked.get(slot);
    if (!asked || !("request" in asked)) {
      this.#asked.set(slot, asked = { state, choice, continuation, request: requestFor(place, item, choice) });
    }
    const { request: { method, params }, approval } = asked;
    if (approval) {
      const shown = { state: "approval" as const, command: approval.command, expiresAt: approval.expiresAt, passphrase: true };
      const given = await approval.granted().catch(error => { if (error instanceof ApprovalEnded) return undefined; throw error; });
      if (given === undefined || (!given && Date.now() >= approval.expiresAt)) {
        await this.#forget(slot);
        return { state: "approval_ended", reason: given === undefined ? "failed" : "expired" };
      }
      if (!given) return shown;
      // One approval serves one request. If the kernel refuses it, the user has to approve a new one.
      asked.approval = undefined;
      await approval.discard();
    }
    try {
      if (method === "delivery.resolve") await connection.request(method, params);
      else await connection.request(method, params);
    } catch (error) {
      if (needsApproval(error)) {
        const next = asked.approval = await requestApproval(place.approvals, { operator: connection.session.principal.id, kind: "operation", method, params });
        return { state: "approval", command: next.command, expiresAt: next.expiresAt, passphrase: true };
      }
      // The kernel may have it. The operation stays the same, so a repeated call cannot carry it out twice.
      if (error instanceof KernelClientError && unanswered.has(error.code)) return { state: "unanswered" };
      await this.#forget(slot);
      if (error instanceof KernelClientError && ["conflict", "not_found", "stale_lease"].includes(error.code)) return { state: "changed" };
      throw error;
    }
    await this.#forget(slot);
    // The kernel has decided. If this fails, only the Feed goes on showing the message as uncertain.
    if (method === "delivery.resolve" && place.charge === "paseo") await place.settled?.(params.delivery_id).catch(() => {});
    return { state: "decided" };
  }

  /** Changes only records of this host, so the approval is a receipt of this host. */
  async #recordUnknown({ fence, gate, busy }: DecisionPlace, kernel: NonNullable<DecisionPlace["kernel"]>, slot: string, { state, choice, continuation }: DecisionInput): Promise<DecisionResult> {
    const { connection } = kernel;
    const settlement = new PendingMarkerSettlement(fence, gate, this.markers, async marker => !await stillOpen(marker, gate, kernel, busy === "recovering"));
    // A decision that was already made is finished first, and needs no second approval.
    const repaired = await settlement.repair();
    if (repaired.state !== "decision_needed") {
      await this.#forget(slot);
      return { state: repaired.state === "resumed" ? "decided" : "changed" };
    }
    const asked = this.#asked.get(slot);
    // The receipt is bound to the control revision, and any change of the host's records raises that.
    if (asked && "receipt" in asked && asked.revision === fence.controlRevision()) {
      const { operationId, command, expiresAt } = asked.receipt;
      if (Date.now() >= expiresAt) {
        await this.#forget(slot);
        return { state: "approval_ended", reason: "expired" };
      }
      if (!await this.markers.given(operationId)) return { state: "approval", command, expiresAt, passphrase: false };
      await this.#forget(slot);
      return { state: await settlement.resolveApproved(connection, operationId, continuation) ? "decided" : "changed" };
    }
    const revision = fence.controlRevision();
    const receipt = await settlement.prepare(connection, "uncertain", "user_recorded_unknown", createHash("sha256").update(continuation).digest("hex"));
    this.#asked.set(slot, { state, choice, continuation, receipt, revision });
    return { state: "approval", command: receipt.command, expiresAt: receipt.expiresAt, passphrase: false };
  }

  /** The marker that a click without a kernel may decide. `recordOffline` follows, once the ledger has agreed. */
  async offlineMarker(place: DecisionPlace, { id, state, choice }: DecisionInput) {
    const item = await markerItem(place);
    if (item?.id === id && item.waits === "process_running") throw new EffectsBlocked(item.waits);
    return item?.offline && item.id === id && item.state === state && item.choices.includes(choice) ? place.gate.pending(place.fence) : undefined;
  }

  /** The ledger shows that the kernel has given the Swarm back after this marker. Nothing here can send or retry anything. */
  async recordOffline({ fence, gate }: DecisionPlace, { journalId }: EffectMarker): Promise<DecisionResult> {
    const settlement = new PendingMarkerSettlement(fence, gate, this.markers, async marker =>
      marker.journalId === journalId && gate.callEnded(marker));
    const repaired = await settlement.repair();
    const done = repaired.state === "decision_needed" ? await settlement.recordUnverified(journalId, "user_recorded_unknown_without_kernel")
      : repaired.state === "resumed";
    return { state: done ? "decided" : "changed" };
  }
}
