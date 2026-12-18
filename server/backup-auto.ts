import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";
import { failureDue, quotaDue, type UsedWindow } from "../shared/backup-decision";
import { QUOTA_FRESH_MS, quotaReading } from "../shared/member-backup";
import { PROBE_GAP_MS, type Outage, type OutageReason } from "../shared/member-outage";
import { canonical, type Member, type ResearchTeam } from "../shared/research-team";
import { inBackground } from "./background";
import { changeMoves, moveMember, SessionNotCreated, tell } from "./backup-move";
import { recordGeneratedEvent } from "./generated-events";
import { generatedHash } from "./generated-layer";
import { sessionUse } from "./member-continue";
import { forgetQuotaGaps, noteQuotaGap, readUsage } from "./member-backup";
import { openMoves, type MemberMove, type MoveCause } from "./member-moves";
import { openOutages } from "./member-outage";
import { queueKey, type QueueScope } from "./provider-queue";
import { compiled, researchContext } from "./research-team";
import { nativeFence } from "./shadow/native-guard";
import { teamFileErrors } from "./team-directory";
import { conditionsApplied, readResearchRuntime } from "./team-runtime";

/**
 * The automatic switch to the backup, after a failure or when little quota is left (REQ-1e). It decides who is due and then takes the same way as the button. Nothing
 * here brings a member back: only the user does, so a member cannot go back and forth by itself.
 */
type Api = PluginHandlerContext["paseo"];
type Runtime = Awaited<ReturnType<typeof readResearchRuntime>>;
type Own = { team: ResearchTeam; file: string };

const minute = 60_000;
/** The usage reading that follows a failure can change its reset time, and a turn needs a moment to end in Paseo. */
const SETTLE_MS = 1_000;
/** At most one question about the usage in this time, for the whole host. */
const READ_GAP_MS = 2 * minute;
const BUSY_MS = minute;
/** When to look once more after a reading that does not count. It is longer than Paseo keeps a copy, so the second one is another one. */
const AGAIN_MS = 6 * minute;
/** Paseo keeps usage data for this long, so an earlier look at the backup's account shows nothing new. */
const BLOCKED_MS = 5 * minute;
/** How long to wait after the first and the second session that Paseo did not create. The third one is the last. */
const CREATE_RETRY_MS = [minute, 5 * minute];
/** The causes of quota switches begin with this, and the others are the IDs of outages. */
const QUOTA = "quota:";
/** A sleeping computer stops timers, so look at the clock again from time to time. */
const LONGEST_TIMER_MS = 10 * minute;

type Usage = NonNullable<Awaited<ReturnType<typeof readUsage>>>;
type Session = Pick<Outage, "memberId" | "agentId" | "provider" | "reportId">;
/** A member that should leave its primary now. `reportId` is its last turn; another one means that somebody has used the session since. */
type Due = { cause: string; session: Session; quota?: NonNullable<MemberMove["automatic"]>["quota"]; usage?: Usage;
  /** Asked again under the Project write lock. */
  holds(member: Member, runtime: Runtime): Promise<boolean>;
  /** After three sessions that Paseo did not create. */
  giveUp?(): Promise<void> };

/** `again`: no reading counted after this turn, and then the plugin looks a second and last time. */
type Turn = Session & { at: number; again?: number };

let active = false;
/** Another value after each stop, for what was asked before it. */
let run = 0;
/** The last completed turn of each member with a condition for quota, until a reading of its account was looked at. Only a turn uses quota, so nothing else asks. */
const ended = new Map<string, Map<string, Turn>>();
/** Since when no reading of an account counted, so that a member with one short turn after the other is told about too. */
const unread = new Map<string, number>();
/** Paseo's last usage list, for all Swarms of this host. */
let reading: { at: number; usage: ReturnType<typeof readUsage> } | undefined;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Why a member could not be looked at the last time, so that the log names each cause once. */
const failures = new Map<string, string>();

const boundRow = (runtime: Runtime, scope: QueueScope, memberId: string) => {
  const rows = runtime?.workspaceId === scope.workspaceId ? runtime.members.filter(({ id }) => id === memberId) : [];
  return rows.length === 1 ? rows[0] : undefined;
};
/** Without reading the definition: whether the user has applied conditions for this member, and it stopped on its primary. */
const mayBeDue = (runtime: Runtime, scope: QueueScope, { memberId, agentId }: Pick<Session, "memberId" | "agentId">, kind: "failure" | "quota" = "failure") => {
  const row = boundRow(runtime, scope, memberId);
  return !!row?.appliedBackup?.when?.[kind] && !row.onBackup && row.agentId === agentId;
};

/**
 * Whether the saved definition or its prompt files hold something for this member that the user has not applied. A new session would put it
 * into force without a click. What the session runs already is no such change, and what the user applied is none either, also if no open
 * client has brought the session to it yet. `runtime` and `team` are read at the same time.
 * `fingerprint`: of the primary launch with the prompt that the new session gets. Without it, the files are read now.
 */
async function unapplied(scope: QueueScope, team: ResearchTeam, file: string, member: Member, runtime: Runtime, fingerprint?: string) {
  if (!conditionsApplied(member, runtime)) return true;
  const row = boundRow(runtime, scope, member.id), now = fingerprint ?? (await compiled(scope.root, team, file).catch(() => undefined))?.get(member.id)?.fingerprint;
  return !now || ![row?.fingerprint, row?.appliedFingerprint].includes(now);
}

/** The same low phase of a window. After its reset, a window keeps its ID and gets another reset time. */
const isIn = (windows: readonly UsedWindow[], window: UsedWindow) => windows.some(entry => canonical(entry) === canonical(window));

/** Whether this outage should still move the member, asked with the runtime of now. With `asked`, the user wants the primary to be tried. */
async function failureHolds(scope: QueueScope, member: Member, runtime: Runtime, outageId: string) {
  const current = (await openOutages(scope)).find(member.id);
  return current?.outageId === outageId && !current.asked && mayBeDue(runtime, scope, current) && failureDue(current, member.backup!.when, Date.now()) === "due";
}

/**
 * Directly before the commit of an automatic move: whether the member should still leave its primary. Paseo can take long to create the
 * session, and after an interruption hours can have passed. The new session has the prompt that was checked when the move began.
 * The caller holds the Project write lock and the message locks, and looks whether the old session was used.
 * A move for quota keeps the one reading that decided it, as long as that can still be true. Its condition is still the same one, because
 * Apply refuses while a move is open.
 */
export async function stillDue(scope: QueueScope, member: Member | undefined, { automatic, from, at }: MemberMove) {
  const runtime = await readResearchRuntime(scope.root, scope.teamId).catch(() => null);
  if (!member?.backup || !automatic || !conditionsApplied(member, runtime)) return false;
  if (!automatic.quota) return failureHolds(scope, member, runtime, automatic.cause);
  if (!mayBeDue(runtime, scope, { memberId: member.id, agentId: from.agentId }, "quota")) return false;
  const now = Date.now(), before = (await openMoves(scope)).windows.find(entry => entry.memberId === member.id)?.used ?? [];
  // The windows that an earlier switch has used up are in the list too, and they do not matter here.
  const fresh = automatic.quota.used.filter(entry => !isIn(before, entry));
  return Math.abs(now - at) <= QUOTA_FRESH_MS && !fresh.some(({ resetsAt }) => resetsAt !== undefined && resetsAt <= now);
}

/** Look soon. It costs nothing for a Swarm without applied conditions. */
export function wakeSwitches(scope: QueueScope, paseo: Api, delay = SETTLE_MS) {
  if (!active) return;
  const key = queueKey(scope);
  clearTimeout(timers.get(key));
  const timer = setTimeout(() => {
    timers.delete(key);
    void inBackground(checkSwitches(scope, paseo));
  }, Math.min(Math.max(0, delay), LONGEST_TIMER_MS));
  (timer as unknown as NodeJS.Timeout).unref();
  timers.set(key, timer);
}

/** A turn has ended normally. It costs one look at the runtime file for a member without a condition for quota. Never throws. */
export async function turnCompleted(scope: QueueScope, paseo: Api, session: Session) {
  if (!active || !mayBeDue(await readResearchRuntime(scope.root, scope.teamId).catch(() => null), scope, session, "quota")) return;
  const key = queueKey(scope);
  ended.set(key, (ended.get(key) ?? new Map()).set(session.memberId, { ...session, at: Date.now() }));
  wakeSwitches(scope, paseo);
}

/**
 * After Apply: say at once if a condition for quota cannot act, because a wrong setup would show only after a turn. It decides nothing and
 * switches nothing. Never throws.
 */
export async function checkQuotaReadings(scope: QueueScope, paseo: Api, team: ResearchTeam) {
  const runtime = active ? await readResearchRuntime(scope.root, scope.teamId).catch(() => null) : null;
  const rows = runtime?.workspaceId === scope.workspaceId ? runtime.members.filter(row => mayBeDue(runtime, scope, { memberId: row.id, agentId: row.agentId }, "quota")) : [];
  const providers = new Set(rows.flatMap(({ id }) => team.members.find(member => member.id === id)?.launchSnapshot.provider ?? []));
  if (!providers.size) return;
  const answer = usageAfter(paseo, -Infinity), asked = run;
  if (typeof answer === "number") return;
  const usage = await answer;
  // No list at all, for example a slow one, says nothing about the accounts. The look after the next turn tells the user if it stays so.
  if (run !== asked || !usage) return;
  for (const provider of providers) {
    const { gap } = quotaReading(usage, provider, Date.now());
    if (gap) unread.set(provider, unread.get(provider) ?? Date.now());
    else unread.delete(provider);
    noteQuotaGap(provider, gap);
  }
}

/** A usage list that is newer than the end of the turn, or the time until Paseo may be asked again. */
function usageAfter(paseo: Api, turnAt: number) {
  const age = reading ? Math.abs(Date.now() - reading.at) : Infinity;
  if (age >= READ_GAP_MS) reading = { at: Date.now(), usage: readUsage(paseo) };
  else if (reading!.at < turnAt) return READ_GAP_MS - age;
  return reading!.usage;
}

/** Switch every member that is due, one after the other. Never throws. The caller holds no lock. */
export async function checkSwitches(scope: QueueScope, paseo: Api) {
  const key = queueKey(scope);
  clearTimeout(timers.get(key));
  timers.delete(key);
  let next: number;
  try {
    next = await look(scope, paseo);
    failures.delete(key);
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    if (failures.get(key) !== cause) console.warn(`The automatic switch of a Swarm to a backup was not checked: ${cause}`);
    failures.set(key, cause);
    next = BUSY_MS;
  }
  // Something that happened during this look may have planned one that is sooner.
  if (next !== Infinity && !timers.has(key)) wakeSwitches(scope, paseo, next);
}

/** Returns the time until the next look. */
async function look(scope: QueueScope, paseo: Api): Promise<number> {
  const seen = await readResearchRuntime(scope.root, scope.teamId).catch(() => null);
  const turns = ended.get(queueKey(scope));
  for (const turn of turns?.values() ?? []) if (!mayBeDue(seen, scope, turn, "quota")) turns!.delete(turn.memberId);
  if (!turns?.size && !(await openOutages(scope)).members.some(outage => mayBeDue(seen, scope, outage))) return Infinity;
  const { own, listing } = await researchContext({ workspaceId: scope.workspaceId }, paseo);
  if (own?.team.id !== scope.teamId || teamFileErrors(listing, own.file).length) return LONGEST_TIMER_MS;
  const fenced = !!await nativeFence(paseo, { ...scope, definition: own.file });

  const now = Date.now();
  let next = Infinity;
  const due: { outage: Outage; member: Member; at: number }[] = [];
  for (const outage of (await openOutages(scope)).members) {
    const member = own.team.members.find(({ id }) => id === outage.memberId);
    if (!member || !mayBeDue(seen, scope, outage)) continue;
    const when = boundRow(seen, scope, outage.memberId)!.appliedBackup!.when, answer = failureDue(outage, when, now);
    if (typeof answer === "number") next = Math.min(next, answer - now);
    // At the start of the outage, the same question gives the time when it became due.
    const at = failureDue(outage, when, outage.since);
    if (answer === "due") due.push({ outage, member, at: typeof at === "number" ? at : outage.since });
  }
  let failed: { error: unknown } | undefined;
  for (const { outage, member } of due.sort((a, b) => a.at - b.at)) {
    try { next = Math.min(next, await (fenced ? sayOnly(scope, member, outage.outageId, outage.agentId) : switchAfterFailure(scope, paseo, own, member, outage))); }
    catch (error) { failed ??= { error }; }
  }
  for (const turn of [...turns?.values() ?? []].sort((a, b) => a.at - b.at)) {
    try {
      const wait = await lookAtQuota(scope, paseo, own, turn, fenced);
      // Undefined: the next turn asks again. Another turn can have ended meanwhile.
      if (wait === undefined) { if (turns!.get(turn.memberId) === turn) turns!.delete(turn.memberId); }
      else next = Math.min(next, wait);
    } catch (error) { failed ??= { error }; }
  }
  // The others had their turn. The next look is soon.
  if (failed) throw failed.error;
  return next;
}

/** Remember something about this cause. A member has one cause at a time. */
const note = (scope: QueueScope, memberId: string, cause: string, change: Partial<MoveCause>) => changeMoves(scope, book => {
  const before = book.causes.find(entry => entry.memberId === memberId && entry.cause === cause);
  book.causes = [...book.causes.filter(entry => entry.memberId !== memberId), { ...before, memberId, cause, ...change }];
});

/** The kernel serves the Swarm, and it cannot change a member's launch yet. */
async function sayOnly(scope: QueueScope, member: Member, cause: string, agentId: string) {
  if ((await openMoves(scope)).causes.find(entry => entry.memberId === member.id && entry.cause === cause)?.told) return LONGEST_TIMER_MS;
  if (!await tell(`${cause}:kernel`, "A Swarm member stays on its primary launch",
    `${member.name ?? member.id} would switch to its backup now. That is not available while the swarm kernel manages this Swarm.`, agentId)) return BUSY_MS;
  await note(scope, member.id, cause, { told: true });
  return LONGEST_TIMER_MS;
}

async function switchAfterFailure(scope: QueueScope, paseo: Api, own: Own, member: Member, { memberId, outageId }: Outage) {
  // The members before this one can have taken a while.
  const outage = (await openOutages(scope)).find(memberId);
  if (outage?.outageId !== outageId) return Infinity;
  // A test has just been sent to the primary, and Paseo may not show its turn yet.
  if (outage.probe && Math.abs(Date.now() - outage.probe.at) < PROBE_GAP_MS) return PROBE_GAP_MS;
  return switchMember(scope, paseo, own, member, { cause: outageId, session: outage, holds: (member, runtime) => failureHolds(scope, member, runtime, outageId) });
}

/** Whether the primary's account has little left after this turn, and the switch then. Undefined: nothing more to do for this turn. */
async function lookAtQuota(scope: QueueScope, paseo: Api, own: Own, turn: Turn, fenced: boolean): Promise<number | undefined> {
  const { memberId, provider } = turn, member = own.team.members.find(({ id }) => id === memberId);
  const runtime = await readResearchRuntime(scope.root, scope.teamId).catch(() => null), quota = boundRow(runtime, scope, memberId)?.appliedBackup?.when?.quota;
  if (!member || !quota || !mayBeDue(runtime, scope, turn, "quota")) return;
  if (turn.again !== undefined) {
    if (turn.again > Date.now()) return turn.again - Date.now();
    // The turn that uses the session now asks for itself.
    if (["busy", "changed"].includes(await sessionUse(paseo, scope, turn, true))) return;
  }
  const { windows, causes } = await openMoves(scope), saved = windows.find(entry => entry.memberId === memberId), before = saved?.used ?? [];
  const open = causes.find(entry => entry.memberId === memberId && entry.cause.startsWith(QUOTA) && !entry.used);
  // The user knows it, and Apply looks again at once. Until then nobody has to ask for the usage.
  if (open?.unapplied && await unapplied(scope, own.team, own.file, member, runtime)) return LONGEST_TIMER_MS;
  // A member that has just moved uses the backup's account, and this one may share it. So an earlier reading does not count.
  const switched = Math.max(...causes.map(({ at }) => at ?? -Infinity)), answer = usageAfter(paseo, Math.max(turn.at, switched + 1, turn.again ?? -Infinity)), asked = run;
  if (typeof answer === "number") return answer;
  const usage = await answer;
  const decision = usage && quotaDue(usage, provider, quota, before, saved?.returned ? saved.withQuota ?? true : false, Date.now());
  if (run !== asked) return;
  if (!decision) {
    const now = Date.now(), since = unread.get(provider) ?? now, last = turn.again !== undefined;
    unread.set(provider, since);
    // A reading that is missing once, for example just after a reset, is nothing to tell the user about.
    if (last || now - since >= AGAIN_MS) noteQuotaGap(provider, quotaReading(usage, provider, now).gap ?? "none");
    if (last) return;
    turn.again = now + AGAIN_MS;
    return AGAIN_MS;
  }
  unread.delete(provider);
  noteQuotaGap(provider, undefined);
  const keep = (used: typeof before) => changeMoves(scope, book => {
    book.windows = [...book.windows.filter(entry => entry.memberId !== memberId), ...(used.length ? [{ memberId, used }] : [])];
    if (!decision.due) book.causes = book.causes.filter(entry => entry.memberId !== memberId || !entry.cause.startsWith(QUOTA) || entry.used);
  });
  // The windows of a switch count as used only when it happens, and an empty one as used while it was low. The ones that have recovered are free at once.
  const used = decision.due ? before.filter(entry => isIn(decision.used, entry) ||
    (!entry.empty && decision.used.some(now => now.empty && now.provider === entry.provider && now.window === entry.window))) : decision.used;
  if (saved?.returned || canonical(used) !== canonical(before) || (open && !decision.due)) await keep(used);
  if (!decision.due) return;
  // One name for as long as the quota stays low, so that each thing is said once.
  const cause = open?.cause ?? `${QUOTA}${randomUUID()}`;
  if (!open) await note(scope, memberId, cause, {});
  if (fenced) return await sayOnly(scope, member, cause, turn.agentId) === BUSY_MS ? BUSY_MS : undefined;
  const wait = await switchMember(scope, paseo, own, member, { cause, session: turn, quota: { ...decision.due, used: decision.used }, usage,
    // Apply can have saved another condition since the decision. From here on it refuses until the move has ended.
    holds: async (_member, runtime) => mayBeDue(runtime, scope, turn, "quota") && canonical(boundRow(runtime, scope, memberId)!.appliedBackup!.when!.quota) === canonical(quota), giveUp: () => keep(decision.used) });
  return wait === Infinity ? undefined : wait;
}

async function switchMember(scope: QueueScope, paseo: Api, { team, file }: Own, member: Member, { cause: causeId, session, quota, usage, holds, giveUp }: Due): Promise<number> {
  const now = Date.now(), { causes } = await openMoves(scope), { memberId, agentId } = session;
  const cause = causes.find(entry => entry.memberId === memberId && entry.cause === causeId);
  if (cause?.used) return Infinity;
  if (cause?.nextAt !== undefined && cause.nextAt > now) return cause.nextAt - now;
  // Members of one account reach its limit together, and the backups often share an account too.
  const last = Math.max(...causes.filter(({ provider }) => provider === session.provider).map(({ at }) => at ?? -Infinity));
  if (Math.abs(now - last) < PROBE_GAP_MS) return PROBE_GAP_MS - Math.abs(now - last);
  const use = await sessionUse(paseo, scope, session, true);
  if (use !== "free") return use !== "changed" ? BUSY_MS : quota ? Infinity : LONGEST_TIMER_MS;

  const notUsed = async (event: { changed?: true; reason?: OutageReason; percentLeft?: number }) => {
    const { changed, percentLeft, reason } = event;
    await recordGeneratedEvent(scope.root, team.id, { eventId: generatedHash([causeId, "backup-not-used", ...(changed ? ["changed"] : [])]), at: new Date().toISOString(),
      memberId, agentId, kind: "backup-not-used", ...(changed && { changed }), ...(reason && { reason }), ...(percentLeft !== undefined && { percentLeft: Math.round(percentLeft) }) });
  };
  if (await unapplied(scope, team, file, member, await readResearchRuntime(scope.root, scope.teamId).catch(() => null))) {
    if (cause?.unapplied) return BLOCKED_MS;
    if (!await tell(`${causeId}:unapplied`, "A Swarm member stays on its primary launch",
      `${member.name ?? memberId} should switch to its backup, but it has changes that are not applied. Review them and select Apply. The switch follows then if ${quota ? "its quota is still low" : "the member still cannot work"}.`, agentId)) return BUSY_MS;
    await notUsed({ changed: true });
    await note(scope, memberId, causeId, { unapplied: true });
    return BLOCKED_MS;
  }

  const allowed = async ({ team, file }: Own, member: Member, runtime: NonNullable<Runtime>, fingerprint: string) =>
    await holds(member, runtime) && !await unapplied(scope, team, file, member, runtime, fingerprint) && await sessionUse(paseo, scope, session, true) === "free";
  let answer: Awaited<ReturnType<typeof moveMember>>;
  try {
    answer = await moveMember({ workspaceId: scope.workspaceId, memberId, to: "backup", agentId, launch: member.backup!.launch }, { paseo } as PluginHandlerContext,
      { cause: causeId, allowed, ...(quota && { quota, usage }) });
  } catch (error) {
    if (!(error instanceof SessionNotCreated)) throw error;
    const failed = (cause?.failed ?? 0) + 1, wait = CREATE_RETRY_MS[failed - 1];
    if (wait === undefined) await giveUp?.();
    await note(scope, memberId, causeId, { failed, ...(wait === undefined ? { used: true } : { nextAt: Date.now() + wait }) });
    console.warn(`${memberId} was not switched to its backup (try ${failed}): ${error.message}`);
    if (wait !== undefined) return wait;
    await tell(`${causeId}:failed`, "A Swarm member could not switch to its backup",
      `Paseo did not start the backup session of ${member.name ?? memberId} in ${failed} tries. The plugin does not try again for this ${quota ? "quota window" : "failure"}. Check the backup launch, then select Switch to backup in the dashboard.`, agentId);
    return Infinity;
  }
  if (answer.status === "moved") return PROBE_GAP_MS;
  if (answer.status === "refused") return BUSY_MS;
  // The Feed keeps the first entry of this cause.
  await notUsed(answer);
  // The primary still works, so the next turn can ask again.
  return quota ? Infinity : BLOCKED_MS;
}

export function registerSwitches() {
  active = true;
  return () => {
    active = false;
    run++;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    failures.clear();
    ended.clear();
    unread.clear();
    forgetQuotaGaps();
    reading = undefined;
  };
}
