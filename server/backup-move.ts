import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { windowsWithQuota } from "../shared/backup-decision";
import { BACKUP_DEFAULT_QUOTA, lowQuota } from "../shared/member-backup";
import { CONTINUE_ID, RESET_MARGIN_MS } from "../shared/member-outage";
import { canonical, MEMBER_LABEL, TEAM_LABEL, type Member, type ResearchTeam } from "../shared/research-team";
import type { researchBackupMoveRpc } from "../shared/research-rpc";
import { inBackground } from "./background";
import { stillDue } from "./backup-auto";
import { recordGeneratedEvent } from "./generated-events";
import { generatedHash, hostFiles } from "./generated-layer";
import { realpath } from "./guarded-files";
import { readUsage } from "./member-backup";
import { refusedBy } from "./member-continue";
import { MovesUnclear, openMoves, readMoveScope, type MemberMove } from "./member-moves";
import { openOutages, reasonTexts, spoken } from "./member-outage";
import { assertNoPendingMigration } from "./migration-guard";
import { findDelivery, readSession } from "./primary/paseo-adapter";
import { holdMessages, outboxLock, queueKey, renameSession, type QueueScope } from "./provider-queue";
import { atomic, compiled, exclusive, memberSession, readResearchRuntimeFile, researchContext, withProjectWriteLock } from "./research-team";
import { handoffTranscript, writeHandoff } from "./session-sync";
import { assertNativeOwned, nativeFence } from "./shadow/native-guard";
import { existingRuntimeFile } from "./swarm-paths";
import { projectOf, teamFileErrors } from "./team-directory";
import { ensureTeamStorage } from "./team-environment";
import { nativeContinueSide, occupancyState, wakeTeamQueue, withMessagingStopped } from "./team-messenger";
import { onBackup, type RuntimeMember } from "./team-runtime";

type Api = PluginHandlerContext["paseo"];
type Runtime = NonNullable<Awaited<ReturnType<typeof readResearchRuntimeFile>>>;
type Answer = RpcOutput<typeof researchBackupMoveRpc>;
type Usage = NonNullable<Awaited<ReturnType<typeof readUsage>>>;
type Refusal = Extract<Answer, { status: "refused" }>["reason"];

const RETRY_MS = 5_000;
const FAILED_MS = 60_000;
/** A sleeping computer stops timers, so look at the clock again from time to time. */
const LONGEST_TIMER_MS = 10 * 60_000;
/** "Continue" that found no free provider slot for so long is given up, and the waiting messages go out. */
const CONTINUE_AT_MOST_MS = 24 * 60 * 60_000;
/** Paseo may still create a session whose answer was lost. After this time it does not appear any more. */
const LATE_SESSION_MS = 60 * 60_000;
const timelinePage = 50;

const refused = (reason: Refusal): Answer => ({ status: "refused", reason });
const warn = (what: string) => (error: unknown) => console.warn(`${what}: ${error instanceof Error ? error.message : String(error)}`);

async function boundMember(scope: QueueScope, memberId: string) {
  const file = await existingRuntimeFile(scope.root, scope.teamId);
  const runtime = file ? await readResearchRuntimeFile(scope.root, file) : null;
  if (!file || runtime?.workspaceId !== scope.workspaceId) return;
  const entries = runtime.members.filter(member => member.id === memberId);
  return entries.length === 1 ? { file, runtime, entry: entries[0]! } : undefined;
}

/** Whether this is a session of the member in this Swarm and Workspace. A session can be moved or relabelled in Paseo at any time. */
const isOf = (scope: QueueScope, memberId: string, agent: { workspaceId?: string | null; labels: Record<string, string> }) =>
  agent.workspaceId === scope.workspaceId && agent.labels[TEAM_LABEL] === scope.teamId && agent.labels[MEMBER_LABEL] === memberId;

/** Whether the member can leave this session now. Throws when Paseo cannot say. */
async function sessionFree(paseo: Api, scope: QueueScope, memberId: string, agentId: string): Promise<"free" | Extract<Refusal, "running" | "background" | "no_session">> {
  // The queue comes first: a message leaves it before its turn shows.
  const queue = await paseo.agents.ref(agentId).queue.list().catch(() => undefined);
  const agent = await readSession(paseo, agentId);
  if (typeof agent === "string" || !isOf(scope, memberId, agent)) return "no_session";
  if (!queue) throw new Error("Paseo did not say whether messages wait for this session. Try again.");
  if (occupancyState(agent) !== "idle" || queue.items.some(item => !item.held)) return "running";
  return agent.backgroundWork?.count ? "background" : "free";
}

/** The place of the last input in the timeline. Throws when it cannot be read. */
async function lastInput(paseo: Api, agentId: string) {
  const { entries } = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: timelinePage });
  return Math.max(0, ...entries.filter(({ item }) => item.type === "user_message" ||
    (item.type === "tool_call" && item.callId.startsWith("paseo-agent-message:"))).map(entry => entry.seqStart));
}

const queuedIds = async (paseo: Api, agentId: string) => (await paseo.agents.ref(agentId).queue.list()).items.map(({ id }) => id);

/** The old conversation, and the messages that Paseo would drop with its session. They are not sent again. */
async function writeMoveHandoff(scope: QueueScope, paseo: Api, { runtime }: { runtime: { members: RuntimeMember[] } }, memberId: string, agentId: string, provider: string) {
  const { items } = await paseo.agents.ref(agentId).queue.list();
  const from = (sender: (typeof items)[number]["sender"]) => sender.kind === "user" ? "the user" : sender.kind === "change_request_update" ? `the change request ${sender.url}`
    : runtime.members.find(member => member.agentId === sender.agentId)?.id ?? sender.title ?? sender.agentId;
  const waiting = items.length ? ["## Messages that may not have been handled", "Paseo still held them for the previous session. They are not sent again.",
    ...items.map(item => `### From ${from(item.sender)}\n\n${item.text}`), ""].join("\n\n") : "";
  return { handoff: await writeHandoff(scope.root, scope.teamId, memberId, await handoffTranscript(paseo, agentId, provider) + (waiting && `\n${waiting}`)),
    queued: items.map(({ id }) => id) };
}

const quotaText = ({ percentLeft, label }: { percentLeft: number; label?: string }) =>
  `${Math.round(percentLeft)}% of its quota left${label ? ` (${label})` : ""}`;

const moveText = ({ to, handoff, queued, automatic, cause }: Pick<MemberMove, "to" | "handoff" | "queued" | "automatic" | "cause">) => `[Sent by the Paseo Agent Swarm plugin, not by a member or the user]\n\n` +
  `You are the same Swarm member in a new session, because ${automatic ? `${automatic.quota ? `its primary launch has ${quotaText(automatic.quota)}` : `its primary launch cannot work now${cause ? ` (${reasonTexts[cause.reason]})` : ""}`}. This is its backup launch` : `the user moved it to its ${to} launch`}. ${handoff} (Project-relative) holds the end of the previous conversation. ` +
  "Read it first and check what is already done before you repeat anything, then continue. " +
  (queued.length ? `Its last part has ${queued.length} message(s) that may not have been handled. ` : "") + "Shells and watchers of the previous session do not run here. If nothing is left to do, say so and stop.";

const movePrompt = (path: string) => ["## Session handoff",
  `This member's previous conversation ended when the member moved between its primary and its backup launch. ${path} (Project-relative) holds the transcript of its latest turns.`].join("\n");

/** What speaks against the account of the target launch. The user can go on anyway. `read` gives the usage. */
async function targetTrouble(scope: QueueScope, member: Member, to: MemberMove["to"], provider: string, read: () => Promise<Usage | undefined>): Promise<Answer | undefined> {
  const now = Date.now();
  const away = to === "primary" ? (await openMoves(scope)).away.find(entry => entry.memberId === member.id) : undefined;
  const out = (await openOutages(scope)).members.filter(outage => outage.provider === provider && outage.memberId !== member.id)
    .map(({ reason, nextTryAt }) => ({ reason, readyAt: nextTryAt }));
  const found = [...(away ? [away] : []), ...out].find(({ reason, readyAt }) =>
    reason === "signed_out" || (reason === "usage_limit" && (readyAt === undefined || readyAt > now)));
  if (found) return { status: "confirm", provider, reason: found.reason, ...(found.readyAt !== undefined && { retryAfterMs: Math.max(0, found.readyAt - now) }) };
  const usage = await read();
  const percentLeft = usage && lowQuota(usage, provider, member.backup?.when?.quota?.remainingAtMost ?? BACKUP_DEFAULT_QUOTA, now);
  return percentLeft === undefined ? undefined : { status: "confirm", provider, percentLeft };
}

/** Paseo refused the new session, or nobody knows whether it exists. Nothing has changed for the member. */
export class SessionNotCreated extends Error {}
/** The plugin moves the member by itself. `allowed` is asked under the Project write lock, with the definition and the runtime as they are then.
 * `fingerprint` is of the primary launch with the very prompt that the new session gets, so a file that changes later changes nothing. */
type Automatic = { cause: string;
  /** With the reading that it comes from. This one reading decides about the backup's account too, and the move takes no other. */
  quota?: NonNullable<MemberMove["automatic"]>["quota"]; usage?: Usage; allowed(own: { team: ResearchTeam; file: string }, member: Member, runtime: Runtime, fingerprint: string): Promise<boolean> };

/**
 * The button, and with `automatic` the switch after a failure or for little remaining quota. Until `commitMove`, only the old session is the member; from then on only the new one. The Project write lock keeps Apply,
 * a spawn and the start of a switch to the kernel away from all of it.
 */
export async function moveMember({ workspaceId, memberId, to, agentId, launch: shown, confirmed }: RpcInput<typeof researchBackupMoveRpc>,
  { paseo }: PluginHandlerContext, automatic?: Automatic): Promise<Answer> {
  const project = await projectOf(paseo, { workspaceId });
  const root = await realpath(project.root);
  return withProjectWriteLock(root, async () => {
    const { own, workspace, listing } = await researchContext({ workspaceId }, paseo, { ...project, root });
    if (!own || !workspace || teamFileErrors(listing, own.file).length ||
        await realpath(workspace.workspaceDirectory).catch(() => null) !== root) throw new Error("The Workspace has no valid Swarm definition.");
    const scope: QueueScope = { root, projectId: project.id, workspaceId, teamId: own.team.id };
    if (await nativeFence(paseo, { ...scope, definition: own.file })) return refused("kernel");
    await assertNoPendingMigration(root, project.id, own.team.id);
    const member = own.team.members.find(entry => entry.id === memberId);
    if (!member) throw new Error("Unknown swarm member");
    if (to === "backup" && !member.backup) throw new Error(`${memberId} has no backup launch.`);
    if ((await openMoves(scope)).find(memberId)) return refused("moving");
    const bound = await boundMember(scope, memberId);
    if (!bound) return refused("no_session");
    if (bound.entry.agentId !== agentId || !!onBackup(member, bound.runtime) === (to === "backup")) return refused("changed");
    const launch = to === "backup" ? member.backup!.launch : member.launchSnapshot;
    if (canonical(shown) !== canonical(launch)) return refused("changed");
    const free = await sessionFree(paseo, scope, memberId, agentId);
    if (free !== "free") return refused(free);
    // This can take seconds. What is asked after it is still true when the move begins.
    let usage = automatic?.usage;
    const read = async () => usage ??= await readUsage(paseo);
    const trouble = confirmed ? undefined : await targetTrouble(scope, member, to, launch.provider, read);
    const withQuota = !trouble && to === "primary" && bound.entry.appliedBackup?.when?.quota && await read() ? windowsWithQuota(usage!, launch.provider, Date.now()) : undefined;

    const target = { ...member, launchSnapshot: launch };
    const team = { ...own.team, members: own.team.members.map(entry => entry === member ? target : entry) };
    const prompt = (await compiled(root, team, own.file)).get(memberId)!;
    if (automatic && !await automatic.allowed(own, member, bound.runtime, prompt.fingerprintFor(member.launchSnapshot))) return refused("changed");
    if (trouble) return trouble;
    const from = { agentId, provider: (await readSession(paseo, agentId) as { provider: string }).provider, lastInput: await lastInput(paseo, agentId) };
    const outage = (await openOutages(scope)).find(memberId);
    const readyAt = outage && (outage.resetAt !== undefined ? outage.resetAt + RESET_MARGIN_MS : outage.nextTryAt);
    const move: MemberMove = { id: randomUUID(), memberId, to, at: Date.now(), from, session: randomUUID(), launch, fingerprint: prompt.fingerprint,
      ...await writeMoveHandoff(scope, paseo, bound, memberId, agentId, from.provider),
      ...(outage && { cause: { reason: outage.reason, ...(readyAt !== undefined && { readyAt }) } }), ...(automatic && { automatic: { cause: automatic.cause, ...(automatic.quota && { quota: automatic.quota }) } }), ...(withQuota && { withQuota }) };
    await changeMoves(scope, book => { book.open.push(move); });
    try {
      const handle = await paseo.workspaces.ref(workspaceId).agents.create({ ...memberSession(team, target, prompt, movePrompt(move.handoff)),
        env: await ensureTeamStorage(root, own.team.id), agentId: move.session, idempotencyKey: move.session });
      if (handle.id !== move.session) {
        await paseo.agents.ref(handle.id).archive().catch(() => {});
        throw new Error("The host did not honor the session reservation.");
      }
    } catch (error) {
      // Paseo can have created it although the answer was lost. The next look archives it then.
      await abandonMove(scope, paseo, move);
      if (!automatic) throw error;
      throw new SessionNotCreated(error instanceof Error ? error.message : String(error), { cause: error });
    }
    let answer: Awaited<ReturnType<typeof commitMove>>;
    try { answer = await commitMove(scope, paseo, own, move); }
    catch (error) {
      // The failure can be after the commit. The next look reads the runtime file and finishes or ends the move.
      arm(scope, paseo, RETRY_MS);
      throw error;
    }
    if (answer !== "committed") {
      await abandonMove(scope, paseo, move);
      return refused(answer);
    }
    const continued = await finishMoves(scope, paseo).catch(error => { warn("A member's move to its other launch was not finished")(error); return false; });
    // Also after a finished move: the time when the primary should work again needs its timer.
    arm(scope, paseo, RETRY_MS);
    return { status: "moved", agentId: move.session, continued, ...(move.queued.length && { unhandled: move.queued.length }) };
  });
}

export function changeMoves(scope: QueueScope, change: (book: Awaited<ReturnType<typeof openMoves>>) => void) {
  return exclusive(outboxLock(scope), async () => {
    const book = await openMoves(scope);
    change(book);
    await book.save();
  });
}

/** The member stays in its old session. */
async function abandonMove(scope: QueueScope, paseo: Api, { id, memberId, session }: MemberMove) {
  await changeMoves(scope, book => {
    book.open = book.open.filter(move => move.id !== id);
    book.leftover.push({ agentId: session, memberId, since: Date.now() });
  });
  await archiveLeftovers(scope, paseo);
  wakeTeamQueue(scope, paseo);
}

/**
 * Bind the member to its new session. No message and no tool call of the Swarm is running meanwhile: the caller holds the Project write
 * lock, and this holds both message locks. The waiting messages follow before anything can look at them.
 */
function commitMove(scope: QueueScope, paseo: Api, own: { team: ResearchTeam; file: string }, move: MemberMove): Promise<"committed" | Refusal> {
  const member = own.team.members.find(({ id }) => id === move.memberId);
  return withMessagingStopped(scope, async () => {
    await assertNativeOwned(paseo, { ...scope, definition: own.file });
    const free = await sessionFree(paseo, scope, move.memberId, move.from.agentId);
    if (free !== "free") return free;
    // Nobody asked for an automatic move, so its cause has to hold until now. A click on Try again needs the same lock.
    if (move.automatic && !await stillDue(scope, member, move)) return "changed";
    // Whatever came after the handoff file was written would be lost.
    if (await lastInput(paseo, move.from.agentId) !== move.from.lastInput ||
        (await queuedIds(paseo, move.from.agentId)).join("\n") !== move.queued.join("\n")) return "changed";
    const created = await readSession(paseo, move.session);
    if (typeof created === "string" || !isOf(scope, move.memberId, created) || created.provider !== move.launch.provider) return "no_session";
    const bound = await boundMember(scope, move.memberId);
    if (bound?.entry.agentId !== move.from.agentId) return "changed";
    const { file, runtime, entry } = bound;
    const next: RuntimeMember = { id: entry.id, agentId: move.session, fingerprint: move.fingerprint, appliedLaunch: move.launch,
      ...(move.to === "backup" && { onBackup: { since: new Date().toISOString() } }),
      ...(entry.appliedBackup && { appliedBackup: entry.appliedBackup }),
      ...(entry.appliedFingerprint && { appliedFingerprint: entry.appliedFingerprint }) };
    runtime.members = runtime.members.map(member => member === entry ? next : member);
    await atomic(join(scope.root, file), JSON.stringify(runtime, null, 2) + "\n");
    await moveMessages(scope, move);
    return "committed";
  });
}

/** After the commit: the waiting messages, the outage and the records follow the member. It can be repeated. The caller holds the outbox lock. */
async function moveMessages(scope: QueueScope, move: MemberMove) {
  const { memberId, session, to, cause, automatic } = move;
  await renameSession(scope, memberId, move.from.agentId, { agentId: session, provider: move.launch.provider });
  const outages = await openOutages(scope), outage = outages.find(memberId);
  if (outage && outage.agentId !== session) {
    outages.put(memberId, undefined);
    await outages.save();
  }
  if (!outages.find(memberId)) await holdMessages(scope, memberId, false, Date.now());
  const book = await openMoves(scope);
  if (book.open.some(entry => entry.id === move.id && !entry.moved)) {
    book.steps.push({ memberId, from: move.from.agentId, to: session });
    const used = automatic?.quota?.used ?? book.windows.find(entry => entry.memberId === memberId)?.used ?? [];
    // Whatever is low when the user brings the member back does not move it away again. Without a condition nobody would look at it.
    const returned = to === "primary" && !!(await boundMember(scope, memberId))?.entry.appliedBackup?.when?.quota;
    book.windows = [...book.windows.filter(entry => entry.memberId !== memberId), ...(returned || used.length ? [{ memberId, used, ...(returned && { returned, ...(move.withQuota && { withQuota: move.withQuota }) }) }] : [])];
  }
  book.open = book.open.map(entry => entry.id === move.id ? { ...entry, moved: true } : entry);
  if (automatic) {
    book.causes = [...book.causes.filter(entry => entry.memberId !== memberId), { memberId, cause: automatic.cause, used: true, provider: move.from.provider, at: Date.now() }];
  }
  if (!book.leftover.some(entry => entry.agentId === move.from.agentId)) book.leftover.push({ agentId: move.from.agentId, memberId, since: Date.now() });
  book.away = [...book.away.filter(entry => entry.memberId !== memberId), ...(to !== "backup" ? [] : automatic?.quota
    ? [{ memberId, ...(automatic.quota.resetsAt !== undefined && { readyAt: automatic.quota.resetsAt + RESET_MARGIN_MS }) }] : cause ? [{ memberId, ...cause }] : [])];
  await book.save();
}

/** Archive what moves left behind, but never a session that a member is bound to or that is not this member's any more. The caller holds the Project write lock. */
async function archiveLeftovers(scope: QueueScope, paseo: Api) {
  const { leftover } = await openMoves(scope);
  const done = new Set<string>();
  for (const { agentId, memberId, since } of leftover) {
    try {
      if ((await boundMember(scope, memberId))?.entry.agentId === agentId) { done.add(agentId); continue; }
      const agent = await readSession(paseo, agentId);
      if (typeof agent !== "string") {
        if (!isOf(scope, memberId, agent)) { done.add(agentId); continue; }
        await paseo.agents.ref(agentId).archive();
      }
      if (agent !== "gone" || Date.now() - since > LATE_SESSION_MS) done.add(agentId);
    } catch (error) { warn(`The previous session of ${memberId} was not archived`)(error); }
  }
  if (done.size) await changeMoves(scope, book => { book.leftover = book.leftover.filter(({ agentId }) => !done.has(agentId)); });
}

/** Send "continue" once. True: nothing is left to do, also if Paseo refused it. The caller holds the Project write lock. */
async function continueMove(scope: QueueScope, paseo: Api, { id, memberId, session, to, handoff, queued, launch, at, automatic, cause }: MemberMove) {
  const done = await exclusive(outboxLock(scope), async () => {
    const book = await openMoves(scope), move = book.open.find(entry => entry.id === id);
    if (!move) return true;
    const end = async () => {
      book.open = book.open.filter(entry => entry.id !== id);
      await book.save();
      return true;
    };
    // After a lost answer or a stop in the middle, nobody can say whether it arrived. It is not sent again.
    if (move.continued || Date.now() - at > CONTINUE_AT_MOST_MS) return end();
    // Its last turn ended normally. Without a lost message nothing was interrupted, and a turn would cost quota for nothing.
    if (automatic?.quota && !queued.length) return end();
    const side = await nativeContinueSide(scope, paseo);
    if (!side) return false;
    const bound = side.session(memberId);
    // Apply or Reset has given the member another session meanwhile.
    if (bound !== null && bound !== session) return end();
    if (bound === null || !side.mayStart(launch.provider, session)) return false;
    const deliveryId = `${CONTINUE_ID}${id}`;
    move.continued = true;
    book.started.push({ agentId: session, at: Date.now() });
    await book.save();
    try { await side.own(); }
    catch (error) {
      delete move.continued;
      book.started = book.started.filter(({ agentId }) => agentId !== session);
      await book.save();
      throw error;
    }
    try { await paseo.agents.ref(session).send(moveText({ to, handoff, queued, automatic, cause }), { activeTurnBehavior: "queue", messageId: deliveryId }); }
    catch (error) {
      const refusal = refusedBy(error);
      const arrived = refusal === undefined && await findDelivery(paseo, session, deliveryId).catch(() => undefined);
      if (!arrived) void tell(`${id}:continue`, "A Swarm member needs a message", `${memberId} moved to its ${to} launch, but ${refusal === undefined
        ? "it is not certain that “continue” arrived" : "Paseo refused “continue”"}. Open the session and write to it if it does not work.${
        queued.length ? ` ${queued.length} message(s) of its previous session may not have been handled. They are in ${handoff}.` : ""}`, session);
    }
    return end();
  });
  if (done) wakeTeamQueue(scope, paseo);
  return done;
}

const switchedText = (memberId: string, cause: MemberMove["cause"], quota: NonNullable<MemberMove["automatic"]>["quota"]) => {
  if (quota) {
    const wait = quota.resetsAt === undefined ? 0 : quota.resetsAt + RESET_MARGIN_MS - Date.now();
    return `${memberId}: the primary launch has ${quotaText(quota)}. The plugin switched it to its backup launch. ${wait > 0 ? `That quota resets in about ${spoken(wait)}. Then` : "When it has quota again,"} select Switch back in the dashboard.`;
  }
  const wait = cause?.readyAt === undefined ? undefined : cause.readyAt - Date.now();
  return `${memberId}: ${cause ? reasonTexts[cause.reason] : "the primary launch cannot work"}. The plugin switched it to its backup launch. ` + (
    cause?.reason === "signed_out" ? "Sign in again, then select Switch back in the dashboard."
      : cause?.reason === "usage_limit" && wait !== undefined && wait > 0 ? `Its primary can probably work again in about ${spoken(wait)}. Then select Switch back in the dashboard.`
      : "When its primary works again, select Switch back in the dashboard.");
};

/** Everything after the commit, in order. Each step can be repeated. True: nothing is left to do now. */
async function finishMoves(scope: QueueScope, paseo: Api) {
  const { open } = await openMoves(scope);
  for (const { id, memberId, session, to, cause, queued, at, automatic } of open) {
    await recordGeneratedEvent(scope.root, scope.teamId, { eventId: generatedHash([id, "moved"]), at: new Date(at).toISOString(), memberId, agentId: session,
      kind: "member-moved", to, ...(automatic && { automatic: true }),
      ...(automatic?.quota && { percentLeft: Math.round(automatic.quota.percentLeft), ...(automatic.quota.label && { window: automatic.quota.label.slice(0, 80) }) }), ...(cause && { reason: cause.reason }), ...(queued.length && { unhandled: queued.length }) }).catch(warn("The Feed entry of a member's move was not written"));
    if (automatic && !automatic.announced && await tell(`${id}:automatic`, "A Swarm member works on its backup", switchedText(memberId, cause, automatic.quota), session)) {
      await changeMoves(scope, book => { for (const move of book.open) if (move.id === id) move.automatic = { ...automatic, announced: true }; });
    }
  }
  await archiveLeftovers(scope, paseo);
  let done = true;
  for (const move of open) done = await continueMove(scope, paseo, move) && done;
  return done;
}

let notifications: PluginServerContext["notifications"] | undefined;
let active = false;
let searched = false;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Swarms whose damaged record was reported. Each look finds it again until the user has repaired it. */
const reported = new Set<string>();

export async function tell(key: string, title: string, body: string, agentId: string) {
  if (!notifications) return false;
  return notifications.send({ key: generatedHash(["member-move", key]), title, body, open: { type: "agent", agentId } })
    .then(({ status }) => status !== "rate_limited", () => false);
}

function arm(scope: QueueScope, paseo: Api, delay: number) {
  if (!active) return;
  const key = queueKey(scope);
  clearTimeout(timers.get(key));
  const timer = setTimeout(() => {
    timers.delete(key);
    void inBackground(lookAtMoves(scope, paseo)).then(() => { reported.delete(key); }, error => {
      if (!(error instanceof MovesUnclear) || !reported.has(key)) warn("A member's move between its launches was not checked")(error);
      if (error instanceof MovesUnclear) reported.add(key);
      arm(scope, paseo, FAILED_MS);
    });
  }, Math.min(Math.max(0, delay), LONGEST_TIMER_MS));
  (timer as unknown as NodeJS.Timeout).unref();
  timers.set(key, timer);
}

/** Finish or end what an interrupted move left, and say when a primary should work again. */
export async function lookAtMoves(scope: QueueScope, paseo: Api) {
  await withProjectWriteLock(scope.root, async () => {
    // A switch does not start with an open move, so under the kernel nothing waits here.
    if (await nativeFence(paseo, scope)) return arm(scope, paseo, LONGEST_TIMER_MS);
    const { own } = await researchContext({ workspaceId: scope.workspaceId }, paseo);
    if (own?.team.id !== scope.teamId) return;
    for (const move of (await openMoves(scope)).open.filter(entry => !entry.moved)) {
      const bound = (await boundMember(scope, move.memberId))?.entry.agentId;
      if (bound === move.session) await exclusive(outboxLock(scope), () => moveMessages(scope, move));
      // Without a session, or if the old one was used meanwhile, the user has to decide again.
      else if (bound !== move.from.agentId || await commitMove(scope, paseo, own, move) !== "committed") await abandonMove(scope, paseo, move);
    }
    const done = await finishMoves(scope, paseo);
    const next = await tellReady(scope, own.team);
    const { leftover } = await openMoves(scope);
    const delay = Math.min(done ? Infinity : RETRY_MS, leftover.length ? FAILED_MS : Infinity, next);
    if (delay !== Infinity) arm(scope, paseo, delay);
  });
}

/** One notice for each member whose primary should work again. Only a known time counts. Returns the time until the next look. */
async function tellReady(scope: QueueScope, team: ResearchTeam) {
  const now = Date.now(), outages = await openOutages(scope);
  let next = Infinity;
  for (const entry of (await openMoves(scope)).away) {
    if (entry.readyAt === undefined) continue;
    const member = team.members.find(({ id }) => id === entry.memberId), bound = await boundMember(scope, entry.memberId);
    // The backup stopped too. Nothing happens by itself then, so one notice has to say both.
    const found = outages.find(entry.memberId), out = found && found.agentId === bound?.entry.agentId ? found : undefined;
    if (entry.told && (!out || out.outageId === entry.toldOut)) continue;
    if (entry.readyAt > now) { next = Math.min(next, entry.readyAt - now); continue; }
    if (member && bound && onBackup(member, bound.runtime) && !await tell(`${entry.memberId}:${entry.readyAt}:ready${out ? `:${out.outageId}` : ""}`, "A primary launch should work again",
      `${member.name ?? member.id} works on its backup${out ? `, and the backup cannot work now either: ${reasonTexts[out.reason]}` : ""}. The waiting time of its primary is over. Select Switch back in the dashboard to return.`, bound.entry.agentId)) {
      next = Math.min(next, FAILED_MS);
      continue;
    }
    await changeMoves(scope, book => { book.away = book.away.map(other => other.memberId === entry.memberId ? { ...other, told: true, ...(out && { toldOut: out.outageId }) } : other); });
    if (out) await exclusive(outboxLock(scope), async () => {
      const book = await openOutages(scope), outage = book.find(out.memberId);
      if (outage?.outageId !== out.outageId) return;
      book.put(out.memberId, { ...outage, stoppedNotice: true });
      await book.save();
    });
  }
  return next;
}

/** A member on its backup stopped. If the waiting time of its primary is over, the user has to know both. */
export async function backupStopped(scope: QueueScope, paseo: Api, memberId: string) {
  if (active && (await openMoves(scope)).away.some(entry => entry.memberId === memberId)) arm(scope, paseo, 0);
}

/** Timers end with the plugin. The first call after a start finds the saved moves again. */
export function resumeMoves(paseo: Api) {
  if (!active || searched) return;
  searched = true;
  void (async () => {
    for (const { home, file } of await hostFiles("member-moves")) {
      const scope = await readMoveScope(home, file);
      if (scope) arm(scope, paseo, 0);
    }
  })().catch(warn("The saved moves of Swarm members were not read"));
}

export function registerMoves(server: Pick<PluginServerContext, "notifications">) {
  notifications = server.notifications;
  active = true;
  searched = false;
  return () => {
    active = false;
    notifications = undefined;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    reported.clear();
  };
}
