import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { z } from "zod";
import { durationParts, OutageSchema, outageAfterFailure, outageReason, outageView, probing, RESET_MARGIN_MS, textResetAt,
  usageResetAt, type Outage, type OutageReason, type OutageView } from "../shared/member-outage";
import type { researchReleaseRpc } from "../shared/research-rpc";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { recordGeneratedEvent } from "./generated-events";
import { activeGenerated, availabilityFiles, availabilityStore, effectiveGenerated, generatedHash } from "./generated-layer";
import { readFile, realpath } from "./guarded-files";
import { allPages } from "./pagination";
import { projectFileInfo, writeProjectFile } from "./project-files";
import { isWaiting, openMessageOutbox, outboxLock, queueKey, type QueueScope } from "./provider-queue";
import { exclusive, readResearchRuntime, researchContext } from "./research-team";
import { nativeFence } from "./shadow/native-guard";
import { projectTeamWorkspaces, resolveProjectTeam } from "./team-directory";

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

const warn = (what: string) => (error: unknown) => console.warn(`${what}: ${error instanceof Error ? error.message : String(error)}`);

/** The records of one Swarm. `unreadable` names a damaged file; its members count as able to work until the next failure replaces it. */
export async function openOutages(scope: QueueScope) {
  const store = await availabilityStore(scope.root, scope.projectId, scope.teamId, scope.workspaceId);
  let members: Outage[] = [];
  let turns: Record<string, { agentId: string; ids: string[] }> = {};
  let unreadable: string | undefined;
  if (store) {
    try {
      if (await projectFileInfo(store.home, store.file)) {
        const saved = BookSchema.parse(JSON.parse(await readFile(join(store.home, store.file), "utf8")));
        members = saved.members;
        turns = saved.turns ?? {};
      }
    } catch { unreadable = join(store.home, store.file); }
  }
  return {
    members, unreadable,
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
    forget(memberId: string) { delete turns[memberId]; },
    async save() {
      if (!store) throw new Error("The daemon home is unavailable.");
      const { root, projectId, workspaceId, teamId } = scope;
      await writeProjectFile(store.home, store.file, JSON.stringify({ scope: { root, projectId, workspaceId, teamId }, members, turns }) + "\n");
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
 * was handled before changes nothing. Without an ID nobody can tell, so each such report counts.
 */
export async function recordTurn(scope: QueueScope, paseo: Api, turn: Turn) {
  const { agentId, memberId, turnId, outcome } = turn;
  const reportId = generatedHash([agentId, turnId ?? randomUUID()]);
  const known = await openOutages(scope);
  if (handled.get(agentId)?.includes(reportId) || known.knows(turn, reportId)) return;
  // Most turns need nothing: nobody is out.
  if (outcome.kind === "failed" || (outcome.kind === "completed" && known.find(memberId))) {
    if (await nativeFence(paseo, scope) || await replaced(scope, memberId, agentId)) return;
    if (outcome.kind === "failed") await recordFailure(scope, paseo, turn, outcome.error, reportId);
    else await recordGoodTurn(scope, turn, reportId);
  }
  if (turnId !== null) handled.set(agentId, remembered(handled.get(agentId), reportId));
}

async function recordFailure(scope: QueueScope, paseo: Api, turn: Turn, error: Parameters<typeof outageReason>[1], reportId: string) {
  const { memberId, agentId, provider } = turn;
  const now = Date.now();
  const reason = outageReason(provider, error);
  const resetAt = reason === "usage_limit" ? textResetAt(provider, error.message, now) : undefined;
  await exclusive(outboxLock(scope), async () => {
    const book = await openOutages(scope);
    const previous = book.find(memberId);
    const next = outageAfterFailure(previous, { memberId, agentId, provider, reason, reportId, resetAt }, now);
    book.put(memberId, next);
    book.remember(turn, reportId);
    await book.save();
    if (!previous) await feedEvent(scope, next, { kind: "member-unavailable", reason });
    arm(scope, paseo, book);
  });
  // The provider's own number is better than the text, but asking can take seconds. The record is there already.
  if (reason === "usage_limit") void applyUsage(scope, paseo, provider).catch(warn("The usage limit of a Swarm member was not read"));
}

async function recordGoodTurn(scope: QueueScope, turn: Turn, reportId: string) {
  const ended = await exclusive(outboxLock(scope), async () => {
    const book = await openOutages(scope);
    const outage = book.find(turn.memberId);
    if (!outage) return;
    book.put(turn.memberId, undefined);
    book.remember(turn, reportId);
    await book.save();
    await feedEvent(scope, outage, { kind: "member-available" });
    return outage;
  });
  // The outage was shorter than the delay of its notice. The user should still know that it happened.
  if (ended && !ended.stoppedNotice) await notice([ended], "The member works again.").catch(() => {});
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
      book.put(outage.memberId, { ...rest, ...(resetAt !== undefined && { nextTryAt: resetAt + RESET_MARGIN_MS }) });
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
async function sendNotices(book: Outages, waits: (outage: Outage) => boolean, name: (memberId: string) => string) {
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

  for (const outage of book.members.filter(entry => entry.askReady && waits(entry))) {
    const { askReady: _ask, ...rest } = outage;
    book.put(outage.memberId, rest);
    await book.save();
  }
  for (const all of groups(book.members.filter(outage => !outage.stoppedNotice))) {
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
  for (const group of groups(book.members.filter(outage => outage.askReady && outage.stoppedNotice))) {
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

/** Do what is due: the notices, the second look at the usage, and the end of a waiting time. */
export async function checkOutages(scope: QueueScope, paseo: Api) {
  const before = await openOutages(scope);
  if (nextCheck(before.members) > Date.now()) return arm(scope, paseo, before);
  if (await nativeFence(paseo, scope)) return arm(scope, paseo, before, Date.now() + LONGEST_TIMER_MS);
  for (const provider of new Set(before.members.filter(entry => (entry.usageCheckAt ?? Infinity) <= Date.now()).map(entry => entry.provider))) {
    await applyUsage(scope, paseo, provider);
  }
  const { listing, byWorkspaceId } = await projectTeamWorkspaces({ id: scope.projectId, name: scope.projectId, root: scope.root }, paseo);
  const { own, errors } = resolveProjectTeam(listing, scope.teamId);
  if (errors.length) throw new Error("The Swarm definition is changing.");
  const here = own && byWorkspaceId.get(scope.workspaceId)?.file === own.file;
  const members = here ? effectiveGenerated(own.team, await activeGenerated(scope.root, scope.projectId, own.team, scope.workspaceId)).team.members : [];
  const agents = await allPages(cursor => paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
  const open = agents.flatMap(({ agent }) => !agent.archivedAt && agent.workspaceId === scope.workspaceId && agent.labels[TEAM_LABEL] === scope.teamId ? [agent] : []);

  await exclusive(outboxLock(scope), async () => {
    const book = await openOutages(scope), now = Date.now();
    for (const outage of [...book.members]) {
      if (!members.some(member => member.id === outage.memberId)) {
        book.put(outage.memberId, undefined);
        book.forget(outage.memberId);
        continue;
      }
      const sessions = open.filter(agent => agent.labels[MEMBER_LABEL] === outage.memberId);
      if (sessions.length === 1 && sessions[0]!.id !== outage.agentId) book.put(outage.memberId, probing(outage, sessions[0]!.id));
      else if (outage.state === "unavailable" && (outage.nextTryAt ?? Infinity) <= now) {
        book.put(outage.memberId, { ...probing(outage),
          // A member that works right now was already written to.
          ...(!outage.readyNotice && sessions[0]?.status !== "running" && { askReady: true }) });
      }
    }
    await book.save();
    const outbox = await openMessageOutbox(scope);
    const names = new Map(members.map(member => [member.id, member.name ?? member.id]));
    const refused = await sendNotices(book, outage => outbox.items.some(item => isWaiting(item) && item.message.toMemberId === outage.memberId),
      memberId => names.get(memberId) ?? memberId);
    arm(scope, paseo, book, refused ? now + NOTICE_RETRY_MS : 0);
  });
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
  { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchReleaseRpc>> {
  const { project, own } = await researchContext({ workspaceId }, paseo);
  if (!own) throw new Error("The Workspace has no valid Swarm definition.");
  const scope = { root: await realpath(project.root), projectId: project.id, workspaceId, teamId: own.team.id };
  if (await nativeFence(paseo, { ...scope, definition: own.file })) return { released: false };
  return exclusive(outboxLock(scope), async () => {
    const book = await openOutages(scope), outage = book.find(memberId);
    if (outage?.state !== "unavailable") return { released: false };
    book.put(memberId, probing(outage));
    await book.save();
    arm(scope, paseo, book);
    return { released: true };
  });
}

/** Timers end with the plugin. The first call after a start finds the saved records again. */
export function resumeOutages(paseo: Api) {
  if (!active || searched) return;
  searched = true;
  void (async () => {
    for (const { home, file } of await availabilityFiles()) {
      const saved = BookSchema.safeParse(await readFile(join(home, file), "utf8").then(JSON.parse).catch(() => undefined));
      // A damaged file is named in the dashboard of its Swarm.
      if (saved.success && saved.data.members.length) arm(saved.data.scope, paseo, saved.data);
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
  };
}
