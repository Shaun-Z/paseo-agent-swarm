import { setTimeout as delay } from "node:timers/promises";
import { KernelClientError, type KernelClient, type KernelV03Connection, type KernelV03Params, type KernelV03Result } from "../kernel-client";
import { AttachmentManager, EffectsBlocked, type DriverAttachment } from "./attachment";
import { ContentBundles } from "./content-bundles";
import { DrainPermit } from "./drain-permit";
import type { EffectGate } from "./effect-gate";
import { recoverEffect, runEffect } from "./effect-step";
import type { FenceStore } from "./fence-store";
import type { WorkerGeneration } from "./generation";
import { IntentExecutor, type Intent, type IntentTarget, type NativeIntentAdapter } from "./intent-executor";
import { MessageExecutor, type NativeMessageAdapter } from "./message-executor";

type Sessions = KernelV03Params<"driver.occupancy">["sessions"];
export type Members = KernelV03Result<"swarm.status">["members"];
export type DrainHost = {
  messages: NativeMessageAdapter;
  intents: NativeIntentAdapter;
  target: (intent: Readonly<Intent>) => IntentTarget | undefined;
  /** Observe the sessions now. An observation from before the last send would free its provider slot too early. */
  occupancy: () => Promise<Sessions>;
  /** Tells the kernel first which members cannot work. Returns the sessions that the next occupancy report may name. */
  availability?: (attachment: DriverAttachment, members: Members, sessions: Sessions, now: number) => Promise<Sessions>;
};
type Item = Omit<Awaited<ReturnType<DrainPermit["items"]>>[number], "reason"> & { reason?: string };
type Outcome = { state: "drained" | "deadline" } | { state: "stalled" | "blocked"; reason: string };
/**
 * `open` work settles at the commit, once the deadline has passed. `blocked` needs a decision first.
 * `dropped` lists the expired messages and cancelled intents, with the kernel's reason if it gives one.
 * Other items carry the known reason for their state. `unlisted` leases are outside the frozen manifest and were returned unsent.
 */
export type DrainResult = Outcome & { open: Item[]; uncertain: Item[]; failed: Item[]; dropped: Item[]; unlisted: { item_ref: string; reason: string }[] };

// SPEC §7.1: without an event, a Driver leases at most once per second.
const pollMs = 1_000;
const detachMs = 5_000;
/** Repeated refusals before the effect mean that this kind of work cannot run now. The rest may still. */
const maximumRefusals = 3;
const openStates = new Set(["queued", "pending", "dispatching"]);
const droppedStates = new Set(["expired", "cancelled"]);

type Input = {
  fence: FenceStore; gate: EffectGate; operator: KernelV03Connection; driver: Pick<KernelClient, "openV03" | "close">;
  worker: WorkerGeneration; revision: number; host: DrainHost; now?: () => number; wait?: (ms: number) => Promise<unknown>;
  /** Start nothing more. What is running ends first, and a later drain goes on with the rest. */
  signal?: AbortSignal;
};

/** Deliver what the manifest still holds, then detach the Driver. The caller commits only after this returns. */
export async function drainManifest(input: Input): Promise<DrainResult> {
  const { fence, operator, driver, revision } = input;
  let attachment: DriverAttachment | undefined;
  let outcome: Outcome;
  let permit: DrainPermit;
  const reasons = new Map<string, string>();
  try {
    permit = await DrainPermit.open(fence, operator, revision);
    const connection = await driver.openV03();
    const { capabilities } = connection.session;
    if (capabilities.includes("idempotent_deliver") || capabilities.includes("idempotent_lifecycle")) {
      // The kernel would queue an uncertain item again, and this drain would lease it in a loop.
      throw new EffectsBlocked("invalid_driver_connection");
    }
    attachment = await new AttachmentManager(input.worker, fence.scope.nodeId, async () => connection, undefined, input.now)
      .attach(fence.scope.swarmId, permit.modeRevision);
    outcome = await run(input, permit, attachment, connection, reasons);
  } finally {
    attachment?.revoke("drain_finished");
    driver.close();
  }
  const record = await assertDetached(operator, fence.scope.swarmId, input.wait);
  if (record.placement_revision !== permit.placementRevision) outcome = { state: "blocked", reason: "handback_restart_required" };
  const items = (await permit.items(fence, operator)).map((item): Item => {
    if (droppedStates.has(item.state)) return item;
    // A later drain did not see the lease, but the manifest still shows that the doubt is older than this hand-back.
    const reason = reasons.get(item.item_ref) ?? item.reason ??
      (item.state === "uncertain" && item.outcome_unknown_at_begin ? "earlier_outcome_unknown" : undefined);
    return { ...item, ...(reason && { reason }) };
  });
  const listed = new Set(items.map(item => item.item_ref));
  return { ...outcome, open: items.filter(item => openStates.has(item.state)),
    uncertain: items.filter(item => item.state === "uncertain"), failed: items.filter(item => item.state === "failed"),
    dropped: items.filter(item => droppedStates.has(item.state)),
    unlisted: [...reasons].filter(([item_ref]) => !listed.has(item_ref)).map(([item_ref, reason]) => ({ item_ref, reason })) };
}

async function run({ fence, gate, operator, host, signal, now = Date.now, wait = delay }: Input, permit: DrainPermit,
  attachment: DriverAttachment, connection: KernelV03Connection, reasons: Map<string, string>): Promise<Outcome> {
  const messages = new MessageExecutor(fence, gate, host.messages);
  const intents = new IntentExecutor(fence, gate, new ContentBundles(fence.root), host.intents, host.target);
  const recover = () => recoverEffect({ intents, messages, attachment, driver: connection, operator });
  try {
    if (!await recover()) return { state: "blocked", reason: "pending_effect" };
  } catch (error) {
    if (error instanceof KernelClientError) throw error;
    // The native side cannot be read now. The marker stays, and a later drain looks again.
    return { state: "blocked", reason: error instanceof EffectsBlocked ? error.reason : "pending_effect" };
  }
  const refusals = { intent: 0, message: 0 };
  let reason = "";
  while (now() < permit.deadline) {
    if (signal?.aborted) return { state: "stalled", reason: "stopped" };
    const observed = await host.occupancy();
    const sessions = host.availability && attachment.availability
      ? await host.availability(attachment, await memberRows(attachment.swarmId, params => attachment.request("swarm.status", params)), observed, now()) : observed;
    if (sessions.length) await attachment.request("driver.occupancy", { sessions });
    let progressed = false;
    for (const kind of ["intent", "message"] as const) {
      if (refusals[kind] >= maximumRefusals || signal?.aborted) continue;
      const step = await runEffect(kind === "intent" ? intents : messages, { fence, gate, attachment, permit, recover });
      if (step.state === "idle") continue;
      const { itemRef } = step;
      if (itemRef && step.reason) reasons.set(itemRef, step.reason);
      if (step.state === "blocked") return { state: "blocked", reason: step.reason };
      if (step.state === "paused") {
        reason = step.reason;
        refusals[kind]++;
        continue;
      }
      if (step.state === "recovered") {
        reason = step.reason;
        if (itemRef) reasons.delete(itemRef);
        // Count it, or a claim that the kernel offers again after every recovery would keep this loop busy.
        refusals[kind]++;
      } else refusals[kind] = 0;
      progressed = true;
    }
    if (progressed) continue;
    const open = (await permit.items(fence, operator)).filter(item => openStates.has(item.state));
    if (!open.length) return { state: "drained" };
    if (open.every(item => refusals[item.kind === "message" ? "message" : "intent"] >= maximumRefusals)) return { state: "stalled", reason };
    await wait(Math.max(0, Math.min(pollMs, permit.deadline - now())));
  }
  return { state: "deadline" };
}

/** Every member row. `first` is a page that was read already. */
export async function memberRows(swarmId: string, status: (params: KernelV03Params<"swarm.status">) => Promise<KernelV03Result<"swarm.status">>,
  first?: KernelV03Result<"swarm.status">) {
  const seen = new Set<string>();
  let page = first ?? await status({ swarm_id: swarmId });
  const rows = [...page.members];
  for (let cursor = page.members_next_cursor; cursor && !seen.has(cursor); cursor = page.members_next_cursor) {
    seen.add(cursor);
    page = await status({ swarm_id: swarmId, member_cursor: cursor });
    rows.push(...page.members);
  }
  return rows;
}

/** Closing the socket is not proof. The kernel must report that no Driver is attached. */
export async function assertDetached(operator: KernelV03Connection, swarmId: string, wait: NonNullable<Input["wait"]> = delay) {
  for (let waited = 0; ; waited += 50) {
    const { attached, record } = await operator.request("swarm.status", { swarm_id: swarmId });
    if (!attached) return record;
    if (waited >= detachMs) throw new EffectsBlocked("driver_not_quiesced");
    await wait(50);
  }
}
