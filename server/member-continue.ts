import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { CONTINUE_ID, PROBE_GAP_MS, probing, type Outage, type OutageReason } from "../shared/member-outage";
import type { researchContinueSetRpc } from "../shared/research-rpc";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { continueStore, generatedHash } from "./generated-layer";
import { readFile, realpath, rm } from "./guarded-files";
import { kernelSide } from "./kernel-messages";
import { checkOutages, feedEvent, openOutages, plannedAt, refusals } from "./member-outage";
import { findDelivery, readSession } from "./primary/paseo-adapter";
import type { SwitchedSwarms } from "./primary/switched";
import { projectFileInfo, writeProjectFile } from "./project-files";
import { outboxLock, type QueueScope } from "./provider-queue";
import { exclusive, researchContext } from "./research-team";
import { nativeFence } from "./shadow/native-guard";
import { nativeContinueSide, occupancyState, wakeTeamQueue } from "./team-messenger";

type Api = PluginHandlerContext["paseo"];

const SwitchSchema = z.object({ on: z.boolean() });

async function switchFile(scope: QueueScope) {
  const store = await continueStore(scope.root, scope.projectId, scope.teamId);
  return store && { home: store.home, file: `${store.directory}/${generatedHash([scope.workspaceId])}.json` };
}

/** Whether the plugin sends "continue" by itself for this Swarm. A missing or damaged file means no, because "continue" costs quota. */
export async function automaticContinue(scope: QueueScope): Promise<boolean> {
  try {
    const store = await switchFile(scope);
    if (!store || !await projectFileInfo(store.home, store.file)) return false;
    return SwitchSchema.parse(JSON.parse(await readFile(join(store.home, store.file), "utf8"))).on;
  } catch { return false; }
}

/** A later Swarm with the same ID starts with the switch off. */
export async function forgetAutomaticContinue(root: string, projectId: string, teamId: string) {
  const store = await continueStore(root, projectId, teamId);
  if (!store) return;
  // It checks every folder on the way, so that no link leads the deletion elsewhere.
  await projectFileInfo(store.home, `${store.directory}/.directory-check`);
  await rm(join(store.home, store.directory), { recursive: true, force: true });
}

/** The switch changes under the lock that every "continue" holds. So none is sent after this has turned it off. */
export async function setAutomaticContinue({ workspaceId, on }: RpcInput<typeof researchContinueSetRpc>, { paseo }: PluginHandlerContext,
  kernel?: SwitchedSwarms): Promise<RpcOutput<typeof researchContinueSetRpc>> {
  const { project, own } = await researchContext({ workspaceId }, paseo);
  if (!own) throw new Error("The Workspace has no valid Swarm definition.");
  const scope = { root: await realpath(project.root), projectId: project.id, workspaceId, teamId: own.team.id };
  await exclusive(outboxLock(scope), async () => {
    const store = await switchFile(scope);
    if (!store) throw new Error("The daemon home is unavailable.");
    await writeProjectFile(store.home, store.file, JSON.stringify({ on }) + "\n");
  });
  // The switch is saved. What follows happens later by itself if it fails here.
  const target = { projectId: project.id, workspaceId, teamId: own.team.id, definition: own.file };
  if (await nativeFence(paseo, target)) await kernelSide(kernel, paseo, target).then(({ swarm }) => swarm?.wake()).catch(() => {});
  else {
    await checkOutages(scope, paseo).catch(() => {});
    wakeTeamQueue(scope, paseo);
  }
  return { on };
}

const causes: Record<OutageReason, string> = {
  usage_limit: "a usage limit", content_refused: "a content check of the provider", overloaded: "an overload of the provider", network: "a network error",
  signed_out: "a missing sign-in at the provider", runtime_lost: "the end of the provider's program", unknown: "an unknown error",
};

export const continueText = (reason: OutageReason) => `[Sent by the Paseo Agent Swarm plugin, not by a member or the user]\n\nYour last turn stopped because of ${causes[reason]}. ` +
  "Check what is already done before you repeat anything, then continue. If nothing is left to do, say so and stop.";

const timelinePage = 50;

/**
 * Whether "continue" or a switch fits into this session now. `changed`: the session is not the member's any more, somebody used it since the
 * turn of `reportId`, or nothing proves that nobody did. `busy` and `unreadable` can pass. With `keepsHeld`, messages that Paseo holds for the
 * session are no reason against it, because they go along.
 */
export async function sessionUse(paseo: Pick<Api, "agents">, scope: Pick<QueueScope, "workspaceId" | "teamId">, outage: Pick<Outage, "agentId" | "memberId" | "provider" | "reportId">, keepsHeld = false): Promise<"free" | "busy" | "changed" | "unreadable"> {
  const { agentId, memberId, provider, reportId } = outage, ref = paseo.agents.ref(agentId);
  try {
    // The queue comes first: a message leaves it before its turn shows.
    const queue = await ref.queue.list().catch(() => undefined);
    const agent = await readSession(paseo, agentId);
    if (typeof agent === "string" || agent.labels[TEAM_LABEL] !== scope.teamId || agent.labels[MEMBER_LABEL] !== memberId ||
        agent.workspaceId !== scope.workspaceId || agent.provider !== provider) return "changed";
    if (!queue) return "unreadable";
    if (occupancyState(agent) !== "idle" || queue.items.some(item => !item.held)) return "busy";
    if (queue.items.length && !keepsHeld) return "changed";
    const { entries } = await ref.timeline.refetch({ direction: "tail", limit: timelinePage });
    // The plugin can have missed a turn, for example during a reload. The last turn in the timeline has to be the one that failed.
    for (const { item, turnId } of [...entries].sort((a, b) => b.seqStart - a.seqStart)) {
      if (turnId) return generatedHash([agentId, turnId]) === reportId ? "free" : "changed";
      const input = item.type === "user_message" ? item.clientMessageId ?? item.messageId ?? ""
        : item.type === "tool_call" && item.callId.startsWith("paseo-agent-message:") ? item.callId : undefined;
      // Paseo can keep a "continue" that it refused. It started no turn.
      if (input !== undefined && !input.startsWith(CONTINUE_ID)) return "changed";
    }
    return "changed";
  } catch { return "unreadable"; }
}

/** Where a side of the Swarm, Paseo or the kernel, knows better than the records of the outages. */
export type ContinueSide = {
  orchestratorMemberId?: string;
  /** The member's session now. Undefined: it has none. Null: that cannot be said now. */
  session(memberId: string): string | null | undefined;
  /** Whether a turn may start in this session without exceeding the limit of its provider. */
  mayStart(provider: string, agentId: string): boolean;
  /** Throws unless this side may start a turn now. Asked directly before the call. */
  own(): Promise<void>;
};

const recent = (at: number | undefined, now: number) => at !== undefined && Math.abs(now - at) < PROBE_GAP_MS;
type Outages = Awaited<ReturnType<typeof openOutages>>;

/** The Orchestrator first, then who stopped first. A click does not wait for the distance between members of one provider. */
const dueIn = (book: Outages, on: boolean, now: number) => book.members.filter(outage => (plannedAt(book, outage, on) ?? Infinity) <= now &&
  (outage.wish || !recent(book.probes[outage.provider], now)));

/** Whether there is anything to do, without a lock and without a question to Paseo or the kernel. */
export async function continueDue(scope: QueueScope) {
  const book = await openOutages(scope);
  return !!book.members.length && dueIn(book, await automaticContinue(scope), Date.now()).length > 0;
}

/**
 * Paseo's error is only a text. The texts below can mean that the message arrived. Every other one counts as a refusal, also one that
 * nobody has seen yet. That is safe: after a refusal only a click tries again, and it looks first whether the session was used.
 */
export function refusedBy(error: unknown) {
  const { code, message } = error instanceof Error ? error as Error & { code?: unknown } : { code: undefined, message: String(error) };
  const unclear = (typeof code === "string" && (code.startsWith("DAEMON_") || code === "invalid_response")) ||
    /agent_request_(?:outcome_unknown|key_conflict)|time[ds]? ?out|no response|connection|disconnected/i.test(message);
  return unclear ? undefined : message.replace(/\s+/g, " ").trim().slice(0, 300);
}

/**
 * Send "continue" to one member that may have it now. It starts a turn like an input of the user, so Paseo gets it directly, also
 * while the kernel serves the Swarm; no member is its sender, and it overtakes the held messages.
 *
 * It has no effect marker. The try is saved before the call, so it can be lost but never repeated. Two limits follow. If the plugin
 * dies during the call, "continue" can still arrive while the next worker starts. And a session that is archived in this very moment
 * could be opened again, because a prompt takes a session out of the archive.
 *
 * The caller of a switched Swarm holds its effect gate, so no switch and no hand-back commits during the call.
 */
export async function continueNext(scope: QueueScope, paseo: Api, ask: () => Promise<ContinueSide | undefined>): Promise<boolean> {
  if (!await continueDue(scope)) return false;
  return exclusive(outboxLock(scope), async () => {
    const book = await openOutages(scope), on = await automaticContinue(scope);
    const due = dueIn(book, on, Date.now());
    const side = due.length ? await ask() : undefined;
    if (!side) return false;
    const rank = (outage: Outage) => outage.memberId === side.orchestratorMemberId ? 0 : 1;
    for (const outage of due.sort((a, b) => rank(a) - rank(b) || a.since - b.since)) {
      const { memberId, agentId, provider, reason } = outage;
      const session = side.session(memberId);
      if (session === null) continue;
      const use = session === agentId ? await sessionUse(paseo, scope, outage) : "changed";
      if (use === "changed") {
        const { wish: _wish, ...rest } = outage;
        book.put(memberId, { ...rest, used: true });
        await book.save();
        continue;
      }
      if (use !== "free" || !side.mayStart(provider, agentId)) continue;

      const { wish: _wish, ...before } = outage;
      const attempt = (outage.continues ?? 0) + 1, at = Date.now(), deliveryId = `${CONTINUE_ID}${randomUUID()}`;
      const last = book.probes[provider];
      /** Nothing was sent. The member stays as it was, apart from what `outage` says. */
      const undo = async (outage: Outage) => {
        book.put(memberId, outage);
        if (last === undefined) delete book.probes[provider]; else book.probes[provider] = last;
        await book.save();
      };
      const { refused: _refused, ...tried } = probing(before);
      book.put(memberId, { ...tried, continues: attempt, probe: { deliveryId, at } });
      book.probes[provider] = at;
      await book.save();
      try { await side.own(); }
      catch (error) {
        // This side may not start a turn at this moment. That is no refusal by Paseo, so the try does not count and the next look repeats it.
        await undo(outage);
        throw error;
      }
      let unconfirmed = false;
      try { await paseo.agents.ref(agentId).send(continueText(reason), { activeTurnBehavior: "queue", messageId: deliveryId }); }
      catch (error) {
        const refusal = refusedBy(error);
        if (refusal !== undefined) {
          refusals.set(outage.reportId, refusal);
          // Only a click tries again for this failure.
          await undo({ ...before, continues: attempt, refused: true });
          return true;
        }
        unconfirmed = !await findDelivery(paseo, agentId, deliveryId).catch(() => undefined);
      }
      refusals.delete(outage.reportId);
      await feedEvent(scope, outage, { kind: "member-continued", reason, attempt, ...(unconfirmed && { unconfirmed }) });
      return true;
    }
    return false;
  });
}

/** The same while Paseo serves the Swarm. The outbox lock and a look at the fence keep a switch away from the call. */
export const continueUnderPaseo = (scope: QueueScope, paseo: Api) => continueNext(scope, paseo, () => nativeContinueSide(scope, paseo));
