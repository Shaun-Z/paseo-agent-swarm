import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { clearTimeout, setTimeout } from "node:timers";
import { failureDue } from "../shared/backup-decision";
import { PROBE_GAP_MS, type Outage, type OutageReason } from "../shared/member-outage";
import type { Member, ResearchTeam } from "../shared/research-team";
import { changeMoves, moveMember, SessionNotCreated, tell } from "./backup-move";
import { recordGeneratedEvent } from "./generated-events";
import { generatedHash } from "./generated-layer";
import { sessionUse } from "./member-continue";
import { openMoves, type MemberMove, type MoveCause } from "./member-moves";
import { openOutages } from "./member-outage";
import { queueKey, type QueueScope } from "./provider-queue";
import { compiled, researchContext } from "./research-team";
import { nativeFence } from "./shadow/native-guard";
import { teamFileErrors } from "./team-directory";
import { conditionsApplied, readResearchRuntime } from "./team-runtime";

/**
 * The automatic switch to the backup after a failure (REQ-1e). It decides who is due and then takes the same way as the button. Nothing
 * here brings a member back: only the user does, so a member cannot go back and forth by itself.
 */
type Api = PluginHandlerContext["paseo"];
type Runtime = Awaited<ReturnType<typeof readResearchRuntime>>;

const minute = 60_000;
/** The usage reading that follows a failure can change its reset time, and a turn needs a moment to end in Paseo. */
const SETTLE_MS = 1_000;
const BUSY_MS = minute;
/** Paseo keeps usage data for this long, so an earlier look at the backup's account shows nothing new. */
const BLOCKED_MS = 5 * minute;
/** How long to wait after the first and the second session that Paseo did not create. The third one is the last. */
const CREATE_RETRY_MS = [minute, 5 * minute];
/** A sleeping computer stops timers, so look at the clock again from time to time. */
const LONGEST_TIMER_MS = 10 * minute;

let active = false;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Why a member could not be looked at the last time, so that the log names each cause once. */
const failures = new Map<string, string>();

const boundRow = (runtime: Runtime, scope: QueueScope, memberId: string) => {
  const rows = runtime?.workspaceId === scope.workspaceId ? runtime.members.filter(({ id }) => id === memberId) : [];
  return rows.length === 1 ? rows[0] : undefined;
};
/** Without reading the definition: whether the user has applied conditions for this member, and it stopped on its primary. */
const mayBeDue = (runtime: Runtime, scope: QueueScope, outage: Outage) => {
  const row = boundRow(runtime, scope, outage.memberId);
  return !!row?.appliedBackup?.when?.failure && !row.onBackup && row.agentId === outage.agentId;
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

/** Whether this outage should still move the member, asked with the runtime of now. With `asked`, the user wants the primary to be tried. */
async function failureHolds(scope: QueueScope, member: Member, runtime: Runtime, outageId: string) {
  const current = (await openOutages(scope)).find(member.id);
  return current?.outageId === outageId && !current.asked && mayBeDue(runtime, scope, current) && failureDue(current, member.backup!.when, Date.now()) === "due";
}

/**
 * Directly before the commit of an automatic move: whether the member should still leave its primary. Paseo can take long to create the
 * session, and after an interruption hours can have passed. The new session has the prompt that was checked when the move began.
 * The caller holds the Project write lock and the message locks, and looks whether the old session was used.
 */
export async function stillDue(scope: QueueScope, member: Member | undefined, { automatic }: MemberMove) {
  const runtime = await readResearchRuntime(scope.root, scope.teamId).catch(() => null);
  if (!member?.backup || !automatic || !conditionsApplied(member, runtime)) return false;
  return failureHolds(scope, member, runtime, automatic.cause);
}

/** Look soon. It costs nothing for a Swarm without applied conditions. */
export function wakeSwitches(scope: QueueScope, paseo: Api, delay = SETTLE_MS) {
  if (!active) return;
  const key = queueKey(scope);
  clearTimeout(timers.get(key));
  const timer = setTimeout(() => {
    timers.delete(key);
    void checkSwitches(scope, paseo);
  }, Math.min(Math.max(0, delay), LONGEST_TIMER_MS));
  (timer as unknown as NodeJS.Timeout).unref();
  timers.set(key, timer);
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
  if (!(await openOutages(scope)).members.some(outage => mayBeDue(seen, scope, outage))) return Infinity;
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
    try { next = Math.min(next, await (fenced ? sayOnly(scope, member, outage) : switchMember(scope, paseo, own, member, outage))); }
    catch (error) { failed ??= { error }; }
  }
  // The others had their turn. The next look is soon.
  if (failed) throw failed.error;
  return next;
}

/** Remember something about this cause. A member has one cause at a time. */
const note = (scope: QueueScope, { memberId, outageId }: Outage, change: Partial<MoveCause>) => changeMoves(scope, book => {
  const before = book.causes.find(entry => entry.memberId === memberId && entry.cause === outageId);
  book.causes = [...book.causes.filter(entry => entry.memberId !== memberId), { ...before, memberId, cause: outageId, ...change }];
});

/** The kernel serves the Swarm, and it cannot change a member's launch yet. */
async function sayOnly(scope: QueueScope, member: Member, outage: Outage) {
  const cause = (await openMoves(scope)).causes.find(entry => entry.memberId === member.id && entry.cause === outage.outageId);
  if (cause?.told) return LONGEST_TIMER_MS;
  if (!await tell(`${outage.outageId}:kernel`, "A Swarm member stays on its primary launch",
    `${member.name ?? member.id} would switch to its backup now. That is not available while the swarm kernel manages this Swarm.`, outage.agentId)) return BUSY_MS;
  await note(scope, outage, { told: true });
  return LONGEST_TIMER_MS;
}

async function switchMember(scope: QueueScope, paseo: Api, { team, file }: { team: ResearchTeam; file: string }, member: Member, { memberId, outageId }: Outage): Promise<number> {
  // The members before this one can have taken a while.
  const now = Date.now(), outage = (await openOutages(scope)).find(memberId), { causes } = await openMoves(scope);
  if (outage?.outageId !== outageId) return Infinity;
  const cause = causes.find(entry => entry.memberId === memberId && entry.cause === outageId);
  if (cause?.used) return Infinity;
  if (cause?.nextAt !== undefined && cause.nextAt > now) return cause.nextAt - now;
  // Members of one account reach its limit together, and the backups often share an account too.
  const last = Math.max(...causes.filter(({ provider }) => provider === outage.provider).map(({ at }) => at ?? -Infinity));
  if (Math.abs(now - last) < PROBE_GAP_MS) return PROBE_GAP_MS - Math.abs(now - last);
  // A test has just been sent to the primary, and Paseo may not show its turn yet.
  if (outage.probe && Math.abs(now - outage.probe.at) < PROBE_GAP_MS) return PROBE_GAP_MS;
  const use = await sessionUse(paseo, scope, outage, true);
  if (use !== "free") return use === "changed" ? LONGEST_TIMER_MS : BUSY_MS;

  const notUsed = async (event: { changed?: true; reason?: OutageReason; percentLeft?: number }) => {
    const { changed, percentLeft, reason } = event;
    await recordGeneratedEvent(scope.root, team.id, { eventId: generatedHash([outageId, "backup-not-used", ...(changed ? ["changed"] : [])]), at: new Date().toISOString(),
      memberId, agentId: outage.agentId, kind: "backup-not-used", ...(changed && { changed }), ...(reason && { reason }), ...(percentLeft !== undefined && { percentLeft: Math.round(percentLeft) }) });
  };
  if (await unapplied(scope, team, file, member, await readResearchRuntime(scope.root, scope.teamId).catch(() => null))) {
    if (cause?.unapplied) return BLOCKED_MS;
    if (!await tell(`${outageId}:unapplied`, "A Swarm member stays on its primary launch",
      `${member.name ?? memberId} should switch to its backup, but it has changes that are not applied. Review them and select Apply. The switch follows then if the member still cannot work.`, outage.agentId)) return BUSY_MS;
    await notUsed({ changed: true });
    await note(scope, outage, { unapplied: true });
    return BLOCKED_MS;
  }

  const allowed = async ({ team, file }: { team: ResearchTeam; file: string }, member: Member, runtime: NonNullable<Runtime>, fingerprint: string) =>
    await failureHolds(scope, member, runtime, outageId) && !await unapplied(scope, team, file, member, runtime, fingerprint) && await sessionUse(paseo, scope, outage, true) === "free";
  let answer: Awaited<ReturnType<typeof moveMember>>;
  try {
    answer = await moveMember({ workspaceId: scope.workspaceId, memberId, to: "backup", agentId: outage.agentId, launch: member.backup!.launch }, { paseo } as PluginHandlerContext,
      { cause: outageId, allowed });
  } catch (error) {
    if (!(error instanceof SessionNotCreated)) throw error;
    const failed = (cause?.failed ?? 0) + 1, wait = CREATE_RETRY_MS[failed - 1];
    await note(scope, outage, { failed, ...(wait === undefined ? { used: true } : { nextAt: Date.now() + wait }) });
    console.warn(`${memberId} was not switched to its backup (try ${failed}): ${error.message}`);
    if (wait !== undefined) return wait;
    await tell(`${outageId}:failed`, "A Swarm member could not switch to its backup",
      `Paseo did not start the backup session of ${member.name ?? memberId} in ${failed} tries. The plugin does not try again for this failure. Check the backup launch, then select Switch to backup in the dashboard.`, outage.agentId);
    return Infinity;
  }
  if (answer.status === "moved") return PROBE_GAP_MS;
  if (answer.status === "refused") return BUSY_MS;
  // The Feed keeps the first entry of this cause.
  await notUsed(answer);
  return BLOCKED_MS;
}

export function registerSwitches() {
  active = true;
  return () => {
    active = false;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    failures.clear();
  };
}
