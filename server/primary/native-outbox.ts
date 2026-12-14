import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { QueueScope } from "../provider-queue";
import type { Enrolment } from "../shadow/control-store";
import { readResearchRuntime } from "../team-runtime";
import { projectOf } from "../team-directory";
import { closeNativeMessages, nativeMessage, openNativeMessages, sendWaitingMessage } from "../team-messenger";
import { EffectsBlocked } from "./attachment";
import { findDelivery } from "./paseo-adapter";
import type { CutoverHost, LostMessage } from "./switch-run";
import type { NativeSettlementAdapter, SettlementItem, SettlementObservation, SettlementLane } from "./settlement";

type Api = PluginHandlerContext["paseo"];

/** The kernel gets this reference, so it names only the number. It also gives the items their order within a queue. */
const itemRef = (seq: number, deliveryId: string) =>
  `message:${String(seq).padStart(16, "0")}:${createHash("sha256").update(deliveryId).digest("hex").slice(0, 16)}`;

async function nativeScope(paseo: Api, { projectId, workspaceId, teamId }: Readonly<Enrolment>): Promise<QueueScope> {
  return { root: await realpath((await projectOf(paseo, { projectId })).root), projectId, workspaceId, teamId };
}

/** The frozen list for a switch to the kernel. Call it inside `NativeReader.exclusive` once the row is protected. */
export async function nativeSettlementItems(paseo: Api, row: Readonly<Enrolment>): Promise<SettlementItem[]> {
  const open = await openNativeMessages(await nativeScope(paseo, row));
  return open.map(({ message: { seq, deliveryId, toMemberId }, state, provider, expiresAt }) => ({
    item_ref: itemRef(seq, deliveryId), kind: "message", state, originalId: deliveryId, requestKey: deliveryId,
    workspaceRef: row.workspaceId, sourceRevision: row.placementRevision,
    ...(state === "queued" && { evidence: "outbox_not_sent", deadlineMs: expiresAt, queue: provider, recipient: toMemberId }),
    ...(state === "accepted" && { evidence: "outbox_accepted" }),
    ...(state === "uncertain" && { evidence: "outbox_uncertain" }),
  }));
}

/** Deliver or look up the frozen messages through Paseo. The settlement lane decides what may start and until when. */
export async function nativeSettlementAdapter(paseo: Api, row: Readonly<Enrolment>,
  stillFenced: () => boolean, givenUp?: ReadonlySet<number>): Promise<NativeSettlementAdapter> {
  const scope = await nativeScope(paseo, row);
  const unknown: SettlementObservation = { state: "unknown" };

  async function lookup(item: Readonly<SettlementItem>): Promise<SettlementObservation> {
    const saved = await nativeMessage(scope, item.originalId);
    if (!saved) return unknown;
    // The outbox says `sending` before every send, so `queued` proves that there was none.
    if (saved.status === "queued") return { state: "waiting", evidence: "outbox_not_sent" };
    if (saved.status === "delivered") return { state: "accepted", evidence: "outbox_accepted" };
    if (saved.status === "expired") return { state: "not_attempted", evidence: "outbox_expired" };
    const found = await findDelivery(paseo, saved.toAgentId, item.originalId);
    return found ? { state: "accepted", evidence: `paseo_${found}` } : unknown;
  }

  return {
    lookup,
    async execute(item, signal) {
      const sent = await sendWaitingMessage(scope, paseo, item.originalId, async () => {
        // This runs directly before the outbox records the send. After the cutoff, nothing may start any more.
        if (signal.aborted || !stillFenced()) throw new EffectsBlocked("fence_changed");
      });
      if (!sent) return unknown;
      if (sent.status === "delivered") return { state: "accepted", evidence: "paseo_accepted" };
      if (sent.status === "queued") {
        // After the cutoff, the reason no longer matters.
        if (!sent.held || signal.aborted) return { state: "waiting", evidence: "outbox_not_sent" };
        return givenUp?.has(sent.message.seq) ? { state: "not_attempted", evidence: "recipient_unavailable" }
          : { state: "waiting", evidence: "recipient_unavailable", held: true };
      }
      if (sent.status === "expired") return { state: "not_attempted", evidence: `outbox_expired_${sent.expiryReason ?? "inactive"}` };
      // Paseo's error is only a text, and the message may have arrived before it.
      return lookup(item);
    },
  };
}

/** Write the settled outcomes back to the native records. Call it after the commit and before the fence finishes. Returns what did not certainly arrive. */
export async function closeSettledMessages(paseo: Api, row: Readonly<Enrolment>,
  settled: Awaited<ReturnType<SettlementLane["outcomes"]>>): Promise<LostMessage[]> {
  const outcomes = new Map<string, "delivered" | "expired" | "uncertain">();
  for (const { item, outcome } of settled) {
    if (item.kind !== "message") continue;
    outcomes.set(item.originalId, outcome.disposition === "abandoned" ? "expired" : outcome.disposition === "uncertain" ? "uncertain" : "delivered");
  }
  const closed = await closeNativeMessages(await nativeScope(paseo, row), paseo, outcomes);
  return closed.flatMap(({ seq, deliveryId, fromMemberId, toMemberId, summary }): LostMessage[] => {
    const status = outcomes.get(deliveryId);
    return status === "delivered" ? [] : [{ seq, from: fromMemberId, to: toMemberId, summary, outcome: status === "expired" ? "not_sent" : "uncertain" }];
  });
}

/** The native side of a switch, through Paseo. Nothing constructs this in production before activation. */
export function paseoCutoverHost(paseo: Api): CutoverHost {
  return {
    freeze: row => nativeSettlementItems(paseo, row),
    async sessions(row) {
      const { root } = await nativeScope(paseo, row);
      const runtime = await readResearchRuntime(root, row.teamId);
      if (runtime?.workspaceId !== row.workspaceId) throw new EffectsBlocked("native_unverified");
      return runtime.members.map(({ id, agentId }) => ({ memberId: id, agentId }));
    },
    adapter: (row, stillFenced, givenUp) => nativeSettlementAdapter(paseo, row, stillFenced, givenUp),
    close: (row, settled) => closeSettledMessages(paseo, row, settled),
  };
}
