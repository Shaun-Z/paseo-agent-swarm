import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { z } from "zod";
import { canProbe, durationParts, newWait, OutageSchema, PROBE_GAP_MS, sameLimit, outageAfterFailure, outageReason, outageView, probing, RESET_MARGIN_MS, spaceTries, textResetAt,
  usageResetAt, type Outage, type OutageReason, type OutageView } from "../shared/member-outage";
import type { researchReleaseRpc } from "../shared/research-rpc";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { recordGeneratedEvent } from "./generated-events";
import { activeGenerated, availabilityFiles, availabilityStore, effectiveGenerated, generatedHash } from "./generated-layer";
import { readFile, realpath } from "./guarded-files";
import { allPages } from "./pagination";
import { projectFileInfo, writeProjectFile } from "./project-files";
import { holdMessages, isWaiting, openMessageOutbox, outboxLock, queueKey, type QueueItem, type QueueScope, type QueueSession } from "./provider-queue";
import { exclusive, readResearchRuntime, researchContext } from "./research-team";
import { kernelSide } from "./kernel-messages";
import type { SwitchedSwarm, SwitchedSwarms } from "./primary/switched";
import { nativeFence } from "./shadow/native-guard";
import { projectTeamWorkspaces, resolveProjectTeam } from "./team-directory";
import { wakeTeamQueue } from "./team-messenger";

type Api = PluginHandlerContext["paseo"];
type Turn = { agentId: string; memberId: string; provider: string; turnId: string | null;
  outcome: { kind: "completed" } | { kind: "failed"; error: { message: string; code?: string } } | { kind: "canceled" } };

/** Members of one account stop within seconds, and the user should get one notice for all of them. */
const NOTICE_DELAY_MS = 5_000;
const NOTICE_RETRY_MS = 10_000;
const FAILED_CHECK_MS = 60_000;
/** A sleeping computer stops timers, so look at the clock again from time to time. */
const LONGEST_TIMER_MS = 10 * 60_000;
const USAGE_TIMEOUT_MS = 5_000;

const BookSchema = z.object({
  // The file name is a hash, and after a plugin start nothing else says which Swarm it is for.
  scope: z.object({ root: z.string(), projectId: z.string(), workspaceId: z.string(), teamId: z.string() }),
  members: z.array(OutageSchema),
  /** Per member, the last turns of its session that were handled during an outage. They stay after its end. */
  turns: z.record(z.string(), z.object({ agentId: z.string(), ids: z.array(z.string()) })).optional(),
  /** When a message last tested a member of each provider. */
  probes: z.record(z.string(), z.number()).optional(),
});

let notifications: PluginServerContext["notifications"] | undefined;
let active = false;
let searched = false;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * The last handled turns of each session, without a file write for an ordinary good turn. After a plugin start only the saved
 * turns are known, so a repeated good turn from before the outage ends it then. The next failure opens it again.
 */
const handled = new Map<string, readonly string[]>();
const REMEMBERED_TURNS = 16;
const remembered = (ids: readonly string[] = [], id: string) => [...ids.filter(entry => entry !== id), id].slice(-REMEMBERED_TURNS);
/** When the session of a test message was first seen idle without a report of its turn. */
const idleSince = new Map<string, number>();
/** Swarms whose outages go to a kernel that holds messages. A kernel that does not know about outages gets none, and the user sees nothing of them. */
const reported = new Set<string>();
/** How the last completed or failed turn of each member ended since the plugin start. */
const lastTurns = new Map<string, { agentId: string; reportId: string; worked: boolean }>();
const memberKey = (scope: QueueScope, memberId: string) => JSON.stringify([queueKey(scope), memberId]);

const warn = (what: string) => (error: unknown) => console.warn(`${what}: ${error instanceof Error ? error.message : String(error)}`);

/** The records of one Swarm. `unreadable` names a damaged file; its members count as able to work until the next failure replaces it. */
export async function openOutages(scope: QueueScope) {
  const store = await availabilityStore(scope.root, scope.projectId, scope.teamId, scope.workspaceId);
  let members: Outage[] = [];
  let turns: Record<string, { agentId: string; ids: string[] }> = {};
  let probes: Record<string, number> = {};
  let unreadable: string | undefined;
  if (store) {
    try {
      if (await projectFileInfo(store.home, store.file)) {
        const saved = BookSchema.parse(JSON.parse(await readFile(join(store.home, store.file), "utf8")));
        members = saved.members;
        turns = saved.turns ?? {};
        probes = saved.probes ?? {};
      }
    } catch { unreadable = join(store.home, store.file); }
  }
  return {
    members, probes, unreadable,
    /** The session of the last turn that was handled during an outage of this member. */
    turnOf: (memberId: string) => turns[memberId],
    turns: () => Object.entries(turns),
    find: (memberId: string) => members.find(entry => entry.memberId === memberId),
    put(memberId: string, next: Outage | undefined) {
      const index = members.findIndex(entry => entry.memberId === memberId);
      if (index >= 0) members.splice(index, 1, ...(next ? [next] : []));
      else if (next) members.push(next);
    },
    knows: ({ memberId, agentId }: Turn, reportId: string) => turns[memberId]?.agentId === agentId && turns[memberId]!.ids.includes(reportId),
    remember({ memberId, agentId }: Turn, reportId: string) {
      turns[memberId] = { agentId, ids: remembered(turns[memberId]?.agentId === agentId ? turns[memberId]!.ids : [], reportId) };
    },
    /** Drop the turns of members that are not in the Swarm any more. */
    keepTurnsOf(memberIds: readonly string[]) { turns = Object.fromEntries(Object.entries(turns).filter(([memberId]) => memberIds.includes(memberId))); },
    async save() {
      if (!store) throw new Error("The daemon home is unavailable.");
      const { root, projectId, workspaceId, teamId } = scope;
      await writeProjectFile(store.home, store.file, JSON.stringify({ scope: { root, projectId, workspaceId, teamId }, members, turns, probes }) + "\n");
    },
  };
}
type Outages = Awaited<ReturnType<typeof openOutages>>;

/** Another session of this member is the bound one, so this one says nothing about the member. */
async function replaced(scope: QueueScope, memberId: string, agentId: string) {
  const runtime = await readResearchRuntime(scope.root, scope.teamId).catch(() => null);
  const bound = runtime?.workspaceId === scope.workspaceId ? runtime.members.filter(entry => entry.id === memberId) : [];
  return bound.length > 0 && !bound.some(entry => entry.agentId === agentId);
}

async function usageReset(paseo: Api, provider: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const usage = await Promise.race([paseo.providers.listUsage(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), USAGE_TIMEOUT_MS); })]);
    return usage && usageResetAt(usage, provider, Date.now());
  } catch { return undefined; } // Usage can be switched off on this host.
  finally { clearTimeout(timer); }
}

const feedEvent = (scope: QueueScope, outage: Outage, event: { kind: "member-unavailable"; reason: OutageReason } | { kind: "member-available" }) =>
  recordGeneratedEvent(scope.root, scope.teamId, { eventId: generatedHash([outage.outageId, event.kind]), at: new Date().toISOString(),
    memberId: outage.memberId, agentId: outage.agentId, ...event }).catch(warn("The Feed entry of a Swarm member's outage was not written"));

/**
 * The end of one turn of a member session. Returns after the record is saved, so that the queue can look at it. A turn that
 * was handled before changes nothing. Without an ID nobody can tell, so each such report counts. While the kernel serves the
 * Swarm, it holds the messages, and this record is what its Driver reports.
 */
export async function recordTurn(scope: QueueScope, paseo: Api, turn: Turn) {
  const { agentId, memberId, turnId, outcome } = turn;
  const reportId = generatedHash([agentId, turnId ?? randomUUID()]);
  const known = await openOutages(scope), before = known.find(memberId);
  if (handled.get(agentId)?.includes(reportId) || known.knows(turn, reportId)) return;
  // Most turns need nothing: nobody is out.
  if (outcome.kind === "failed" || before) {
    if (before?.probe) idleSince.delete(before.probe.deliveryId);
    if (await replaced(scope, memberId, agentId)) return;
    // Before the record is saved, so that a failure that could not be saved never looks like a good turn.
    if (outcome.kind === "failed") lastTurns.set(memberKey(scope, memberId), { agentId, reportId, worked: false });
    if (outcome.kind === "failed") await recordFailure(scope, paseo, turn, outcome.error, reportId);
    else if (outcome.kind === "completed") await recordGoodTurn(scope, paseo, turn, reportId);
    else await recordCanceledTurn(scope, turn, reportId);
  }
  if (outcome.kind === "completed") lastTurns.set(memberKey(scope, memberId), { agentId, reportId, worked: true });
  if (turnId !== null) handled.set(agentId, remembered(handled.get(agentId), reportId));
}

/** It says nothing about the member. If it was the test, the next message is the test. */
function recordCanceledTurn(scope: QueueScope, turn: Turn, reportId: string) {
  return exclusive(outboxLock(scope), async () => {
    const book = await openOutages(scope), outage = book.find(turn.memberId);
    if (!outage) return;
    if (outage.probe) book.put(turn.memberId, probing(outage));
    book.remember(turn, reportId);
    await book.save();
  });
}

/** The record is saved first, because the messages follow from it. A damaged outbox must not undo it. */
const setClock = (scope: QueueScope, memberId: string, out: boolean, now: number) =>
  holdMessages(scope, memberId, out, now).catch(warn("The expiry of the messages for a Swarm member was not changed"));

async function recordFailure(scope: QueueScope, paseo: Api, turn: Turn, error: Parameters<typeof outageReason>[1], reportId: string) {
  const { memberId, agentId, provider } = turn;
  const reason = outageReason(provider, error);
  // A kernel that does not know about outages delivers as before, so the Feed must not say that anything waits.
  const unlisted = !reported.has(queueKey(scope)) && !!await nativeFence(paseo, scope).catch(() => undefined);
  await exclusive(outboxLock(scope), async () => {
    // With a time from before the lock, a message that was accepted meanwhile would get more than its lifetime.
    const now = Date.now();
    const resetAt = reason === "usage_limit" ? textResetAt(provider, error.message, now) : undefined;
    const book = await openOutages(scope);
    const previous = book.find(memberId);
    const missing = !previous || !!previous.unlisted;
    const next: Outage = { ...outageAfterFailure(previous, { memberId, agentId, provider, reason, reportId, resetAt }, now), ...(missing && unlisted && { unlisted }) };
    book.put(memberId, next);
    book.remember(turn, reportId);
    if (previous && next.nextTryAt !== undefined) {
      for (const other of [...book.members]) book.put(other.memberId, sameLimit(other, previous, next) ?? other);
    }
    await book.save();
    await setClock(scope, memberId, true, now);
    if (missing && !unlisted) await feedEvent(scope, next, { kind: "member-unavailable", reason });
    arm(scope, paseo, book);
  });
  // The provider's own number is better than the text, but asking can take seconds. The record is there already.
  if (reason === "usage_limit") void applyUsage(scope, paseo, provider).catch(warn("The usage limit of a Swarm member was not read"));
}

async function recordGoodTurn(scope: QueueScope, paseo: Api, turn: Turn, reportId: string) {
  const ended = await exclusive(outboxLock(scope), async () => {
    // A send can hold the lock for a while, and the messages must not lose that time.
    const now = Date.now();
    const book = await openOutages(scope);
    const outage = book.find(turn.memberId);
    if (!outage) return;
    book.put(turn.memberId, undefined);
    book.remember(turn, reportId);
    await book.save();
    await setClock(scope, turn.memberId, false, now);
    if (!outage.unlisted) await feedEvent(scope, outage, { kind: "member-available" });
    return outage;
  });
  // The outage was shorter than the delay of its notice. The user should still know that it happened.
  if (ended && !ended.stoppedNotice && (reported.has(queueKey(scope)) || !await nativeFence(paseo, scope))) await notice([ended], "The member works again.").catch(() => {});
}

/** Take the reset time from Paseo's usage data for the members that wait for this provider's limit. */
async function applyUsage(scope: QueueScope, paseo: Api, provider: string) {
  const resetAt = await usageReset(paseo, provider);
  await exclusive(outboxLock(scope), async () => {
    const book = await openOutages(scope);
    let changed = false;
    for (const outage of book.members) {
      if (outage.provider !== provider || outage.reason !== "usage_limit" || outage.state !== "unavailable") continue;
      const { usageCheckAt, ...rest } = outage;
      const checked = usageCheckAt !== undefined && usageCheckAt <= Date.now();
      if (resetAt === undefined && !checked) continue;
      const nextTryAt = resetAt === undefined ? outage.nextTryAt : resetAt + RESET_MARGIN_MS;
      book.put(outage.memberId, nextTryAt === outage.nextTryAt ? { ...rest, ...(resetAt !== undefined && { resetAt }) }
        : newWait(outage, { resetAt, nextTryAt }));
      changed = true;
    }
    if (!changed) return;
    await book.save();
    arm(scope, paseo, book);
  });
}

const reasonTexts: Record<OutageReason, string> = {
  usage_limit: "the usage limit is reached",
  content_refused: "the provider refused the content",
  overloaded: "the provider is overloaded",
  network: "network error",
  signed_out: "the provider needs a new sign-in",
  runtime_lost: "the provider's program is not running",
  unknown: "an error that the plugin does not recognise",
};

function listed(names: readonly string[]) {
  const shown = names.slice(0, 5).map(name => name.slice(0, 60));
  if (names.length > shown.length) return `${shown.join(", ")} and ${names.length - shown.length} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0]!;
}

function spoken(ms: number) {
  const { hours, minutes } = durationParts(ms);
  return [hours && `${hours} h`, minutes && `${minutes} min`].filter(Boolean).join(" ");
}

/** True if Paseo took the notice. The caller asks again otherwise. */
async function send(outages: readonly Outage[], kind: "stopped" | "ready", title: string, body: string) {
  if (!notifications) return false;
  // If Paseo took the notice and its answer was lost, a member that stops before the next try changes the key. Then the user
  // gets one notice too many. That is accepted.
  const result = await notifications.send({ key: generatedHash([kind, ...outages.map(outage => outage.outageId).sort()]), title, body,
    open: { type: "agent", agentId: outages[0]!.agentId } });
  return result.status !== "rate_limited";
}

function notice(outages: readonly Outage[], next: string, names = outages.map(outage => outage.memberId)) {
  return send(outages, "stopped", outages.length > 1 ? `${outages.length} Swarm members stopped` : "A Swarm member stopped",
    `${listed(names)}: ${reasonTexts[outages[0]!.reason]}. ${next}`);
}

/** Members whose notice is due, together with those that stopped for the same reason at the same provider since then. */
async function sendNotices(book: Outages, waits: (outage: Outage) => boolean, name: (memberId: string) => string,
  shown: (outage: Outage) => boolean = () => true) {
  const now = Date.now();
  let refused = false;
  const groups = (entries: readonly Outage[]) => {
    const found = new Map<string, Outage[]>();
    for (const entry of entries) {
      const key = JSON.stringify([entry.provider, entry.reason]);
      found.set(key, [...found.get(key) ?? [], entry]);
    }
    return found.values();
  };
  const due = (outage: Outage) => now >= outage.since + NOTICE_DELAY_MS;
  const deliver = async (group: readonly Outage[], done: Partial<Outage>, work: () => Promise<boolean>) => {
    if (!await work().catch(() => false)) { refused = true; return; }
    for (const { memberId } of group) book.put(memberId, { ...book.find(memberId)!, ...done });
    await book.save();
  };

  for (const outage of book.members.filter(entry => entry.askReady && shown(entry) && waits(entry))) {
    const { askReady: _ask, ...rest } = outage;
    book.put(outage.memberId, rest);
    await book.save();
  }
  for (const all of groups(book.members.filter(outage => !outage.stoppedNotice && shown(outage)))) {
    if (!all.some(due)) continue;
    // A member that can be tried at once gets only this notice, not a second one that says so.
    const idle = all.every(outage => outage.askReady);
    const group = idle ? all : all.filter(outage => !outage.askReady);
    const wait = Math.max(...group.map(outage => outage.nextTryAt === undefined ? 0 : outage.nextTryAt - now));
    const [it, they] = group.length > 1 ? ["them", "They"] : ["it", "It"];
    await deliver(group, idle ? { stoppedNotice: true, readyNotice: true, askReady: undefined } : { stoppedNotice: true }, () => notice(group,
      idle ? `No message waits for ${it}. Write to ${it} to go on.`
        : group[0]!.reason === "signed_out" ? "Sign in again, then select Try again in the dashboard."
        : wait > 0 ? `${they} can probably work again in about ${spoken(wait)}.` : `${they} will be tried again with the next message.`,
      group.map(outage => name(outage.memberId))));
  }
  for (const group of groups(book.members.filter(outage => outage.askReady && outage.stoppedNotice && shown(outage)))) {
    const it = group.length > 1 ? "them" : "it";
    await deliver(group, { readyNotice: true, askReady: undefined }, () => send(group, "ready",
      group.length > 1 ? `${group.length} Swarm members can go on` : "A Swarm member can go on",
      `${listed(group.map(outage => name(outage.memberId)))} can probably work again, but nothing waits for ${it}. Write to ${it} to go on.`));
  }
  return refused;
}

function nextCheck(members: readonly Outage[]) {
  return Math.min(...members.flatMap(outage => [
    ...(!outage.stoppedNotice ? [outage.since + NOTICE_DELAY_MS] : []), ...(outage.askReady ? [outage.since + NOTICE_DELAY_MS] : []),
    ...(outage.state === "unavailable" ? [outage.nextTryAt ?? Infinity, outage.usageCheckAt ?? Infinity] : []),
  ]));
}

function arm(scope: QueueScope, paseo: Api, book: Pick<Outages, "members">, earliest = 0) {
  if (!active) return;
  const key = queueKey(scope), at = Math.max(nextCheck(book.members), earliest);
  clearTimeout(timers.get(key));
  timers.delete(key);
  if (at === Infinity) return;
  const timer = setTimeout(() => {
    timers.delete(key);
    void checkOutages(scope, paseo).catch(error => {
      warn("The outages of a Swarm were not checked")(error);
      arm(scope, paseo, book, Date.now() + FAILED_CHECK_MS);
    });
  }, Math.min(Math.max(0, at - Date.now()), LONGEST_TIMER_MS));
  (timer as unknown as NodeJS.Timeout).unref();
  timers.set(key, timer);
}

/**
 * Which messages have to wait, for one pass over the outbox. The caller holds the outbox lock. A member that cannot work gets
 * nothing until its waiting time is over. Then one message tests it, and the rest waits for a good turn.
 */
export async function outageGate(scope: QueueScope, orchestratorMemberId: string, items: readonly QueueItem[]) {
  const book = await openOutages(scope);
  if (!book.members.length) return;
  const recent = (at: number | undefined) => at !== undefined && Math.abs(Date.now() - at) < PROBE_GAP_MS;
  /**
   * The test ended without a report, for example because the plugin was reloaded. A session is idle a moment before its turn
   * is reported, so this needs an idle session for some time.
   */
  const lost = ({ probe }: Outage, recipient: QueueSession) => {
    const { deliveryId } = probe!;
    if (recipient.occupied || items.some(item => item.message.deliveryId === deliveryId && item.reserved)) {
      idleSince.delete(deliveryId);
      return false;
    }
    const since = idleSince.get(deliveryId) ?? Date.now();
    idleSince.set(deliveryId, since);
    return !recent(since);
  };
  /** The record as it is for this session. A new session can be tried at once. */
  const current = ({ message }: QueueItem) => {
    const outage = book.find(message.toMemberId);
    return outage && outage.agentId !== message.toAgentId ? probing(outage, message.toAgentId) : outage;
  };
  return {
    out: ({ message }: QueueItem) => !!book.find(message.toMemberId),
    held(item: QueueItem, recipient: QueueSession) {
      const outage = current(item), now = Date.now();
      if (!outage) return false;
      if (!canProbe(outage, now) || (outage.probe && !lost(outage, recipient)) || recent(book.probes[item.provider])) return true;
      if (outage.memberId === orchestratorMemberId) return false;
      // The Orchestrator is tried first.
      const lead = book.find(orchestratorMemberId);
      return !!lead && lead.provider === item.provider && !lead.probe && canProbe(lead, now) &&
        items.some(other => other.status === "queued" && other.message.toMemberId === orchestratorMemberId && other.expiresAt > now);
    },
    async claiming(item: QueueItem) {
      const outage = current(item);
      if (!outage) return;
      const at = Date.now();
      if (outage.probe) idleSince.delete(outage.probe.deliveryId);
      book.put(outage.memberId, { ...probing(outage), probe: { deliveryId: item.message.deliveryId, at } });
      book.probes[item.provider] = at;
      await book.save();
    },
  };
}

/** True while no waiting message can go out soon, so that the queue does not have to look every few seconds. */
export async function allHeld(scope: QueueScope, items: readonly QueueItem[]) {
  const { members } = await openOutages(scope), soon = Date.now() + PROBE_GAP_MS;
  return items.every(item => item.status === "queued" && !item.reserved && members.some(outage => outage.memberId === item.message.toMemberId && !canProbe(outage, soon)));
}

/** What the sender of a waiting message may know: that the recipient cannot work and for how long, never why. */
export function waitingText(seq: number, memberId: string, { state, retryAfterMs }: Pick<OutageView, "state" | "retryAfterMs">) {
  return state === "probing" ? `Message #${seq} waits until ${memberId} has shown that it can work again.`
    : `Message #${seq} waits because ${memberId} cannot work now.` +
      (retryAfterMs === undefined ? " It is not known how long this takes." : ` It can probably work again in about ${spoken(retryAfterMs)}.`);
}

async function teamMembers(scope: QueueScope, paseo: Api) {
  const { listing, byWorkspaceId } = await projectTeamWorkspaces({ id: scope.projectId, name: scope.projectId, root: scope.root }, paseo);
  const { own, errors } = resolveProjectTeam(listing, scope.teamId);
  if (errors.length) throw new Error("The Swarm definition is changing.");
  const here = own && byWorkspaceId.get(scope.workspaceId)?.file === own.file;
  return here ? effectiveGenerated(own.team, await activeGenerated(scope.root, scope.projectId, own.team, scope.workspaceId)).team.members : [];
}

function nameIn(members: Awaited<ReturnType<typeof teamMembers>>) {
  const names = new Map(members.map(member => [member.id, member.name ?? member.id]));
  return (memberId: string) => names.get(memberId) ?? memberId;
}

/** Do what is due: the notices, the second look at the usage, and the end of a waiting time. */
export async function checkOutages(scope: QueueScope, paseo: Api) {
  const before = await openOutages(scope);
  if (nextCheck(before.members) > Date.now()) return arm(scope, paseo, before);
  const fenced = await nativeFence(paseo, scope);
  for (const provider of new Set(before.members.filter(entry => (entry.usageCheckAt ?? Infinity) <= Date.now()).map(entry => entry.provider))) {
    await applyUsage(scope, paseo, provider);
  }
  if (fenced) {
    // The kernel ends the waiting times and sends the test messages.
    const { members } = await openOutages(scope);
    return arm(scope, paseo, { members }, Math.min(Date.now() + LONGEST_TIMER_MS, ...members.map(outage => outage.usageCheckAt ?? Infinity)));
  }
  const members = await teamMembers(scope, paseo);
  const agents = await allPages(cursor => paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
  const open = agents.flatMap(({ agent }) => !agent.archivedAt && agent.workspaceId === scope.workspaceId && agent.labels[TEAM_LABEL] === scope.teamId ? [agent] : []);

  await exclusive(outboxLock(scope), async () => {
    const book = await openOutages(scope), now = Date.now();
    for (const outage of [...book.members]) {
      if (!members.some(member => member.id === outage.memberId)) { book.put(outage.memberId, undefined); continue; }
      const sessions = open.filter(agent => agent.labels[MEMBER_LABEL] === outage.memberId);
      if (sessions.length === 1 && sessions[0]!.id !== outage.agentId) book.put(outage.memberId, probing(outage, sessions[0]!.id));
      else if (outage.state === "unavailable" && (outage.nextTryAt ?? Infinity) <= now) {
        book.put(outage.memberId, { ...probing(outage),
          // A member that works right now was already written to.
          ...(!outage.readyNotice && sessions[0]?.status !== "running" && { askReady: true }) });
      }
    }
    book.keepTurnsOf(members.map(member => member.id));
    await book.save();
    const outbox = await openMessageOutbox(scope);
    const refused = await sendNotices(book, outage => outbox.items.some(item => isWaiting(item) && item.message.toMemberId === outage.memberId), nameIn(members));
    arm(scope, paseo, book, refused ? now + NOTICE_RETRY_MS : 0);
  });
  wakeTeamQueue(scope, paseo);
}

/**
 * The notices while the kernel serves the Swarm. It says when a waiting time is over and how many messages wait; `rows` is its
 * last status. A member that the kernel does not name is either not reported yet or works again.
 */
export async function noticeOutages(scope: QueueScope, paseo: Api, rows: ReadonlyMap<string, { state: Outage["state"]; held: number }>) {
  if (!rows.size) return;
  // The status can be older than the last turn, so the time in the record has to be over too. A message that is the test right now is no
  // reason to write to the member.
  const ready = (outage: Outage) => outage.state === "unavailable" && !outage.probe && rows.get(outage.memberId)?.state === "probing" &&
    (outage.nextTryAt ?? Infinity) + (outage.spacingMs ?? 0) <= Date.now();
  const due = (outage: Outage) => rows.has(outage.memberId) &&
    (ready(outage) || ((!outage.stoppedNotice || outage.askReady) && Date.now() >= outage.since + NOTICE_DELAY_MS));
  if (!(await openOutages(scope)).members.some(due)) return;
  const members = await teamMembers(scope, paseo);
  await exclusive(outboxLock(scope), async () => {
    const book = await openOutages(scope);
    for (const outage of book.members.filter(ready)) {
      const running = !outage.readyNotice && (await paseo.agents.ref(outage.agentId).refresh())?.agent.status === "running";
      book.put(outage.memberId, { ...probing(outage), ...(!outage.readyNotice && !running && { askReady: true }) });
      await book.save();
    }
    await sendNotices(book, outage => !!rows.get(outage.memberId)?.held, nameIn(members), outage => rows.has(outage.memberId));
  });
}

/** The last completed or failed turn of a member, for the kernel. Without `report`, it was not a turn of this session. */
export type MemberTurn = { memberId: string; agentId: string; probe?: Outage["probe"];
  report?: { id: string } & ({ state: "available" } | { state: "unavailable"; reason: OutageReason; retryAfterMs?: number }) };

/** A changed waiting time is a new report for the kernel. */
const kernelReportId = ({ reportId, revision }: Outage) => revision ? `${reportId}-${revision}` : reportId;

/**
 * What the Driver of a Swarm under the kernel has to know. `first` is asked only when members of one provider wait for the
 * same time: the Orchestrator.
 */
export function memberTurns(scope: () => Promise<QueueScope>, first: () => Promise<string | undefined>) {
  const change = async (memberId: string, next: (outage: Outage) => Outage | undefined) => {
    const place = await scope();
    if (!(await openOutages(place)).find(memberId)) return;
    await exclusive(outboxLock(place), async () => {
      const book = await openOutages(place), outage = book.find(memberId), changed = outage && next(outage);
      if (!changed) return;
      book.put(memberId, changed);
      await book.save();
    });
  };
  return {
    async read(now: number): Promise<MemberTurn[]> {
      const place = await scope();
      // Asked only on a connection that knows about outages.
      reported.add(queueKey(place));
      let book = await openOutages(place);
      if (spaceTries(book.members, undefined).length) {
        const orchestrator = await first();
        book = await exclusive(outboxLock(place), async () => {
          const current = await openOutages(place), changed = spaceTries(current.members, orchestrator);
          for (const outage of changed) current.put(outage.memberId, outage);
          if (changed.length) await current.save();
          return current;
        });
      }
      const found = book.members.map((outage): MemberTurn => {
        const { memberId, agentId, probe, state, reason, nextTryAt, spacingMs = 0 } = outage;
        return { memberId, agentId, ...(probe && { probe }), ...(book.turnOf(memberId)?.agentId === agentId && { report: {
          id: kernelReportId(outage), state: "unavailable", reason,
          ...(state === "probing" ? { retryAfterMs: 0 } : nextTryAt !== undefined && { retryAfterMs: Math.max(0, nextTryAt - now) + spacingMs }),
        } }) };
      });
      // Only members whose last turn worked. After a damaged file, only what was seen since the plugin start counts.
      const out = new Set(book.members.map(outage => outage.memberId));
      const worked = new Map(book.turns().map(([memberId, { agentId, ids }]) => [memberId, { agentId, reportId: ids.at(-1)!, worked: true }]));
      for (const [key, turn] of lastTurns) {
        const [swarm, memberId] = JSON.parse(key) as [string, string];
        if (swarm === queueKey(place)) worked.set(memberId, turn);
      }
      for (const [memberId, turn] of worked) {
        if (turn.worked && !out.has(memberId)) found.push({ memberId, agentId: turn.agentId, report: { id: turn.reportId, state: "available" } });
      }
      return found;
    },
    /** This message goes to the member now. If the member cannot work, its turn is the test. */
    testing: (memberId: string, agentId: string, deliveryId: string, at: number) => change(memberId, outage =>
      ({ ...(outage.agentId === agentId ? outage : probing(outage, agentId)), probe: { deliveryId, at } })),
    /** When the session of the test was first seen idle. Undefined: it is not idle. It is saved, so a restart does not start the time again. */
    idle: (memberId: string, deliveryId: string, since: number | undefined) => change(memberId, outage => {
      if (outage.probe?.deliveryId !== deliveryId) return;
      const { idleSince: _since, ...probe } = outage.probe;
      return { ...outage, probe: { ...probe, ...(since !== undefined && { idleSince: since }) } };
    }),
  };
}

/** What the dashboard shows while the kernel is in charge. `unreadable` then matters only if the kernel does not answer. */
export async function kernelOutageViews(swarm: SwitchedSwarm | undefined, fromFile: () => ReturnType<typeof outageViews>): ReturnType<typeof outageViews> {
  const rows = await swarm?.outages().catch(() => null);
  if (rows) {
    return { unreadable: undefined, views: new Map([...rows].map(([memberId, { state, reason, for_ms, held, ...rest }]) => [memberId, { state, reason, forMs: for_ms, waiting: held,
      ...("retry_after_ms" in rest && rest.retry_after_ms !== undefined && { retryAfterMs: rest.retry_after_ms }) }])) };
  }
  if (swarm && !swarm.holdsMessages) return { unreadable: undefined, views: new Map() };
  const { views, unreadable } = await fromFile();
  return { unreadable, views: new Map([...views].map(([memberId, view]) => [memberId, { ...view, lastKnown: true }])) };
}

/** For the dashboard. `sessionOf` gives the member's current session. */
export async function outageViews(scope: QueueScope, sessionOf: (memberId: string) => string | null | undefined) {
  const { members, unreadable } = await openOutages(scope), now = Date.now();
  const views = new Map<string, OutageView>(members.map(outage => {
    const session = sessionOf(outage.memberId);
    return [outage.memberId, outageView(session && session !== outage.agentId ? probing(outage, session) : outage, now)];
  }));
  return { views, unreadable };
}

/** The user wants the member to be tried again now. Only a good turn ends the outage. */
export async function releaseMember({ workspaceId, memberId }: RpcInput<typeof researchReleaseRpc>,
  { paseo }: PluginHandlerContext, kernel?: SwitchedSwarms): Promise<RpcOutput<typeof researchReleaseRpc>> {
  const { project, own } = await researchContext({ workspaceId }, paseo);
  if (!own) throw new Error("The Workspace has no valid Swarm definition.");
  const scope = { root: await realpath(project.root), projectId: project.id, workspaceId, teamId: own.team.id };
  const target = { projectId: project.id, workspaceId, teamId: own.team.id, definition: own.file };
  const fenced = !!await nativeFence(paseo, target);
  const clicked = (await openOutages(scope)).find(memberId);
  if (fenced) {
    const { swarm } = await kernelSide(kernel, paseo, target);
    if (!swarm) throw new Error("This Swarm is switching between the kernel and Paseo, or the kernel cannot be reached. Try again later.");
    const released = await swarm.release(memberId).catch(error => {
      throw new Error(`The swarm kernel did not confirm this. Try again later. (${error instanceof Error ? error.message : String(error)})`);
    });
    if (!released) return { released };
  }
  const answer = await exclusive(outboxLock(scope), async () => {
    const book = await openOutages(scope), outage = book.find(memberId);
    if (outage?.state !== "unavailable") return { released: fenced };
    // The kernel answered about the report that the user saw. A newer one goes to the kernel as usual.
    if (fenced && (!clicked || kernelReportId(outage) !== kernelReportId(clicked))) return { released: true };
    book.put(memberId, probing(outage));
    await book.save();
    arm(scope, paseo, book);
    return { released: true };
  });
  if (answer.released && !fenced) wakeTeamQueue(scope, paseo);
  return answer;
}

/** Timers end with the plugin. The first call after a start finds the saved records again. */
export function resumeOutages(paseo: Api) {
  if (!active || searched) return;
  searched = true;
  void (async () => {
    for (const { home, file } of await availabilityFiles()) {
      const saved = BookSchema.safeParse(await readFile(join(home, file), "utf8").then(JSON.parse).catch(() => undefined));
      // A damaged file is named in the dashboard of its Swarm.
      if (!saved.success) continue;
      arm(saved.data.scope, paseo, saved.data);
      wakeTeamQueue(saved.data.scope, paseo);
    }
  })().catch(warn("The saved outages of Swarm members were not read"));
}

export function registerOutages(server: Pick<PluginServerContext, "notifications">) {
  notifications = server.notifications;
  active = true;
  searched = false;
  return () => {
    active = false;
    notifications = undefined;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    handled.clear();
    idleSince.clear();
    lastTurns.clear();
    reported.clear();
  };
}
