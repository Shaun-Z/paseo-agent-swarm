import { join } from "node:path";
import { z } from "zod";
import { OutageReasonSchema, PROBE_GAP_MS } from "../shared/member-outage";
import { LaunchSchema } from "../shared/research-team";
import { hostFiles, memberMoveStore } from "./generated-layer";
import { readFile, rm } from "./guarded-files";
import { projectFileInfo, writeProjectFile } from "./project-files";
import type { QueueScope } from "./provider-queue";
import { readResearchRuntime, type RuntimeMember } from "./team-runtime";

const UsedWindowSchema = z.object({ provider: z.string(), window: z.string(), resetsAt: z.number().optional(), empty: z.boolean().optional() });

/**
 * One move of a member between its primary and its backup launch. The runtime file says whether it is committed: it is as soon as
 * the member is bound to `session`. So this record never gives a session the right to act; it only says what is left to do, and which sessions the member has left.
 */
const MoveSchema = z.object({
  id: z.uuid(), memberId: z.string(), to: z.enum(["backup", "primary"]), at: z.number(),
  from: z.object({ agentId: z.string(), provider: z.string(),
    /** The last input in its timeline when the handoff was written. Another one means that somebody has used the session since. */
    lastInput: z.number() }),
  /** Chosen before Paseo creates the session, so that a lost answer leaves nothing unknown. */
  session: z.uuid(),
  launch: LaunchSchema, fingerprint: z.string(), handoff: z.string(),
  /** The messages in Paseo's own queue that the handoff file has a copy of. */
  queued: z.array(z.string()),
  /** Why the session that the member leaves could not work. */
  cause: z.object({ reason: OutageReasonSchema, readyAt: z.number().optional() }).optional(),
  /** The plugin started this move by itself, for this cause. With `quota`, the primary still worked: these windows are used up by the move. */
  automatic: z.object({ cause: z.string(), announced: z.boolean().optional(),
    quota: z.object({ percentLeft: z.number(), resetsAt: z.number().optional(), label: z.string().optional(), used: z.array(UsedWindowSchema) }).optional() }).optional(),
  /** On the way back: the primary's windows that had something left. Undefined: that could not be read. */
  withQuota: z.array(z.string()).optional(),
  /** The waiting messages name the new session. */
  moved: z.boolean().optional(),
  /** "Continue" was tried. It is saved before the call, so it can be lost but never repeated. */
  continued: z.boolean().optional(),
});
export type MemberMove = z.infer<typeof MoveSchema>;

/** What the plugin did about a member's last cause for an automatic switch. One cause leads to one switch at most. */
const CauseSchema = z.object({
  memberId: z.string(), cause: z.string(),
  /** The member was switched, or the plugin has given up. */
  used: z.boolean().optional(),
  /** When it was switched away from this provider. */
  provider: z.string().optional(), at: z.number().optional(),
  /** Sessions that Paseo did not create, and when to try again. */
  failed: z.number().int().positive().optional(), nextAt: z.number().optional(),
  /** The user knows that the member has changes that were not applied. */
  unapplied: z.boolean().optional(),
  /** The user knows that nothing happens under the kernel. */
  told: z.boolean().optional(),
});
export type MoveCause = z.infer<typeof CauseSchema>;

const BookSchema = z.object({
  // The file name is a hash, and after a plugin start nothing else says which Swarm it is for.
  scope: z.object({ root: z.string(), projectId: z.string(), workspaceId: z.string(), teamId: z.string() }),
  open: z.array(MoveSchema),
  /** Sessions that a move left behind and that still have to be archived. */
  leftover: z.array(z.object({ agentId: z.string(), memberId: z.string(), since: z.number() })),
  /** Members on their backup: what is known about the primary. */
  away: z.array(z.object({ memberId: z.string(),
    /** Undefined: it left the primary because little quota was left. */
    reason: OutageReasonSchema.optional(), readyAt: z.number().optional(), told: z.boolean().optional(),
    /** The outage of the backup that the last notice named. */
    toldOut: z.string().optional() })),
  /** Every committed move, so that an approval that names an earlier session still finds the member. Only `commitMove` adds to it. */
  steps: z.array(z.object({ memberId: z.string(), from: z.string(), to: z.string() })),
  causes: z.array(CauseSchema).default([]),
  /** Quota windows that cannot switch a member again before they recover. `returned`: it came back, and no reading has been looked at since.
   * `withQuota`: the windows that had something left then. */
  windows: z.array(z.object({ memberId: z.string(), returned: z.boolean().optional(), withQuota: z.array(z.string()).optional(), used: z.array(UsedWindowSchema) })).default([]),
  /** Sessions that got "continue" a moment ago. Paseo may not show the turn yet. */
  started: z.array(z.object({ agentId: z.string(), at: z.number() })),
});
type Saved = z.infer<typeof BookSchema>;
/** A member that moves more often loses the oldest steps, and an approval that needs them is refused. */
const KEPT_STEPS = 1_000;

/** The record does not say now which session a member has: it is damaged, or a move is not finished. This can change. */
export class MovesUnclear extends Error {}
/** A spawned member cannot act, because its approval does not lead to its parent's session. */
export class ParentMoved extends Error {}

/** The moves of one Swarm. Whoever changes them holds the outbox lock. Throws for a damaged file. */
export async function openMoves(scope: QueueScope) {
  const store = await memberMoveStore(scope.root, scope.projectId, scope.teamId, scope.workspaceId);
  const found = store && await projectFileInfo(store.home, store.file);
  const parsed = found && BookSchema.safeParse(await readFile(join(store.home, store.file), "utf8").then(JSON.parse).catch(() => undefined));
  const named = parsed?.data?.scope;
  if (parsed && (!named || named.projectId !== scope.projectId || named.workspaceId !== scope.workspaceId || named.teamId !== scope.teamId)) {
    throw new MovesUnclear(`The record of moves between primary and backup launches is damaged. Remove this file, then try again: ${join(store!.home, store!.file)} Members that a moved member spawned earlier then have to be terminated and spawned again.`);
  }
  const saved: Omit<Saved, "scope"> = parsed?.data ?? { open: [], leftover: [], away: [], steps: [], causes: [], windows: [], started: [] };
  return {
    ...saved,
    find: (memberId: string) => saved.open.find(move => move.memberId === memberId),
    async save(this: Omit<Saved, "scope">) {
      if (!store) throw new Error("The daemon home is unavailable.");
      const { root, projectId, workspaceId, teamId } = scope;
      const now = Date.now(), started = this.started.filter(({ at }) => Math.abs(now - at) < PROBE_GAP_MS);
      await writeProjectFile(store.home, store.file, JSON.stringify({ scope: { root, projectId, workspaceId, teamId },
        open: this.open, leftover: this.leftover, away: this.away, steps: this.steps.slice(-KEPT_STEPS), causes: this.causes, windows: this.windows, started }) + "\n");
    },
  };
}
export type MemberMoves = Awaited<ReturnType<typeof openMoves>>;

/**
 * Without a binding in the runtime file, for example during a repair, a session acts by its labels as before, unless this record shows
 * that the member has left it. While a move is open, nobody can say which of its two sessions is the member.
 */
export function mayActUnbound({ open, steps }: Pick<MemberMoves, "open" | "steps">, { memberId, agentId }: { memberId: string; agentId: string }) {
  if (steps.some(step => step.memberId === memberId && step.from === agentId)) return false;
  const move = open.find(move => move.memberId === memberId && !move.moved);
  if (move && [move.from.agentId, move.session].includes(agentId)) throw unfinished(memberId);
  return true;
}
const unfinished = (memberId: string) =>
  new MovesUnclear(`The move of ${memberId} to its other launch has not finished. Try again in a few seconds.`);

/**
 * The session that a spawned member's parent works in now. The approval names the session that spawned it, and the parent may have moved to
 * its backup or back since. Only committed moves of the same member in the same Swarm and Workspace count, and they must lead to the
 * session that the runtime file binds. A Reset, a handoff or a Reconnect leaves no step, so it ends the line.
 * Throws `ParentMoved` if they do not lead there, and `MovesUnclear`. The caller still checks the session that this returns.
 */
export async function parentSession(scope: QueueScope, parent: { memberId: string; agentId: string }) {
  const runtime = await readResearchRuntime(scope.root, scope.teamId).catch(() => null);
  const bound = runtime?.workspaceId === scope.workspaceId ? runtime.members.filter(({ id }) => id === parent.memberId) : [];
  if (bound.length === 1 && bound[0]!.agentId === parent.agentId) return parent.agentId;
  const moves = await openMoves(scope), steps = moves.steps.filter(({ memberId }) => memberId === parent.memberId);
  if (!bound.length && mayActUnbound(moves, parent)) return parent.agentId;
  // A return can lead to a session that the member had before.
  const reached = new Set([parent.agentId]);
  for (const session of reached) for (const step of steps) if (step.from === session) reached.add(step.to);
  if (bound.length === 1 && reached.has(bound[0]!.agentId)) return bound[0]!.agentId;
  // An open move proves nothing, but after a stop right after its commit the step is written within seconds.
  if (moves.open.some(move => move.memberId === parent.memberId && !move.moved)) throw unfinished(parent.memberId);
  throw new ParentMoved(`${parent.memberId} has another session now than the one that spawned this member, and no move to or from its backup explains it. Nothing was done.`);
}

/** For readers that must go on with a damaged file. The runtime file still says which session may act. */
export const movesOrNone = (scope: QueueScope) => openMoves(scope).catch(() => undefined);

/** Sessions that carry the label of a member but are not the member: the one it left, or the one it has not moved to yet. */
export function asideSessions(moves: Pick<MemberMoves, "open" | "leftover"> | undefined, members: readonly RuntimeMember[] | undefined) {
  const bound = new Set(members?.map(member => member.agentId));
  return new Set([...moves?.leftover ?? [], ...moves?.open.flatMap(({ from, session }) => [{ agentId: from.agentId }, { agentId: session }]) ?? []]
    .map(({ agentId }) => agentId).filter(agentId => !bound.has(agentId)));
}

export const justMoved = (moves: Pick<MemberMoves, "started"> | undefined) =>
  moves?.started.filter(({ at }) => Math.abs(Date.now() - at) < PROBE_GAP_MS).map(({ agentId }) => agentId) ?? [];

/** A later Swarm with the same ID starts without old moves. */
export async function forgetMoves(projectId: string, teamId: string) {
  for (const { home, file } of await hostFiles("member-moves")) {
    const saved = await readMoveScope(home, file);
    if (saved?.projectId === projectId && saved.teamId === teamId) await rm(join(home, file), { force: true });
  }
}

/** Which Swarm a move file is for. Undefined for a damaged file. */
export async function readMoveScope(home: string, file: string): Promise<QueueScope | undefined> {
  const parsed = z.object({ scope: BookSchema.shape.scope }).safeParse(await readFile(join(home, file), "utf8").then(JSON.parse).catch(() => undefined));
  return parsed.success ? parsed.data.scope : undefined;
}
