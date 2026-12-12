import type { HandbackRecord } from "./downgrade";
import { EffectsBlocked } from "./attachment";
import type { GeneratedSession } from "./generated-sessions";
import type { NativeIntentAdapter } from "./intent-executor";

type Handback = HandbackRecord["handback"];
type Intent = Handback["intents"][number];
type Member = { memberId: string; agentId: string };
/** What the kernel says about members and unfinished session work. Before a hand-back begins, `intents` is empty. */
export type MemberRecord = {
  policy: Pick<Handback["policy"], "members">;
  lineage: readonly Pick<Handback["lineage"][number], "member_id" | "generation" | "state">[];
  intents: readonly Intent[];
};
/** An approval that the native side still treats as active, with the members that were not removed. */
export type ActiveReceipt = { key: string; members: readonly string[]; sessions: ReadonlyMap<string, string> };
export type NativeSession = { state: "gone" | "archived" } | { state: "live"; teamId?: string; memberId?: string };

export type SessionSource = {
  teamId: string;
  runtime: readonly Member[];
  receipts: readonly ActiveReceipt[];
  /** Undefined if no cutover saved the list. */
  generated?: readonly GeneratedSession[];
  /** Configured members in the definitions that the kernel accepted since the cutover. */
  accepted: ReadonlySet<string>;
  /** Agent IDs from completion receipts, by replay key. */
  created: ReadonlyMap<string, string>;
  /** Throw when the host cannot answer. */
  session(agentId: string): Promise<NativeSession>;
  /** Sessions that are not archived and carry this member's labels. */
  labelled(memberId: string): Promise<readonly string[]>;
  lookup: NativeIntentAdapter["lookup"];
};

export type SessionArchive = { agentId: string; memberId?: string; generation?: number; replayKeys: string[] };
/**
 * A session that the user has to look at. With an agent ID, an unfinished attempt of a remaining member started it and the
 * kernel never bound it. Without one, nothing can tell whether it exists, and the candidates are only a hint.
 */
export type LeftRunning = { memberId?: string; generation?: number; agentId?: string; intentId: string; replayKey: string; candidates: string[] };
export type SessionMirror = {
  archive: SessionArchive[];
  runtimeRemovals: Member[];
  receipts: { key: string; memberId: string }[];
  mayStillRun: LeftRunning[];
  /** No record explains these native members. They stay as they are. */
  unexplained: NamedSession[];
  /** Only after the commit: problems that nobody can repair any more. These sessions stay as they are. */
  inUse: NamedSession[];
  mislabelled: NamedSession[];
  withoutReceipt: NamedSession[];
};
export type NamedSession = { memberId?: string; agentId?: string; usedBy?: string };

const explanations = {
  session_in_use: "A session that must be archived is still used by another member",
  session_labels: "These sessions do not carry the labels of their member",
  generated_without_receipt: "These generated members have no matching native approval",
};
/** The sessions cannot be handed back safely. Nothing was changed. */
export class SessionsRefused extends EffectsBlocked {
  constructor(reason: keyof typeof explanations, readonly members: readonly NamedSession[]) {
    super(reason);
    this.message = `${explanations[reason]}: ${members.map(({ memberId = "unknown member", agentId, usedBy }) =>
      `${memberId}${agentId ? ` (${agentId})` : ""}${usedBy ? `, used by ${usedBy}` : ""}`).join("; ")}.`;
  }
}

const binds = (intent: Intent) => intent.kind === "create" || intent.kind === "reset" || intent.kind === "rebind";

/**
 * Decide which sessions end with the hand-back. This reads and never changes anything. Before the hand-back begins a
 * problem refuses, because the kernel can still solve it. After the commit a refusal would keep the Swarm closed for
 * good, so the session is left alone and reported.
 */
export async function decideSessions(record: MemberRecord, source: SessionSource, phase: "before" | "after"): Promise<SessionMirror> {
  const { runtime, receipts, generated = [], created, accepted } = source;
  const problem = (reason: keyof typeof explanations, sessions: NamedSession[]) => {
    if (sessions.length && phase === "before") throw new SessionsRefused(reason, sessions);
    return sessions;
  };
  const configured = new Set(record.policy.members.map(member => member.member_id));
  const live = new Map(record.lineage.filter(member => member.state !== "terminated").map(member => [member.member_id, member.generation]));
  const stays = (memberId: string, generation?: number) => configured.has(memberId) ||
    (live.has(memberId) && (generation === undefined || live.get(memberId) === generation));
  // A list entry without a generation was terminated before its cutover finished.
  const ended = generated.filter(({ memberId, generation }) => generation === undefined || live.get(memberId) !== generation);
  const endedAgents = new Set(ended.flatMap(({ agentId }) => agentId ?? []));

  // Every session that a remaining member uses, with its member.
  const used = new Map<string, string>();
  const current = runtime.filter(({ memberId, agentId }) => stays(memberId) && (configured.has(memberId) || !endedAgents.has(agentId)));
  for (const { memberId, agentId } of current) used.set(agentId, memberId);
  const inRuntime = new Set(current.map(({ memberId }) => memberId));
  for (const { memberId, generation, agentId } of generated) {
    if (agentId && generation !== undefined && live.get(memberId) === generation && !inRuntime.has(memberId)) used.set(agentId, memberId);
  }
  for (const intent of record.intents) {
    // An unfinished reset still names the session that it was meant to replace.
    if (binds(intent) && intent.state.after !== "done" && intent.binding && intent.member_id && stays(intent.member_id, intent.generation)) {
      used.set(intent.binding.agent_id, intent.member_id);
    }
  }

  const targets = new Map<string, SessionArchive>();
  const archive = (agentId: string, memberId?: string, generation?: number, replayKey?: string) => {
    const target = targets.get(agentId) ?? { agentId, replayKeys: [] };
    target.memberId ??= memberId;
    target.generation ??= generation;
    if (replayKey && !target.replayKeys.includes(replayKey)) target.replayKeys.push(replayKey);
    targets.set(agentId, target);
  };
  const unknown = new Map<string, Intent>();
  const unbound = new Map<string, Intent>();
  /** Find the session that an attempt under this replay key left behind. */
  const leftover = async (intent: Intent) => {
    const saved = created.get(intent.replay_key);
    if (saved) return saved;
    const found = await source.lookup(intent.replay_key);
    if (found.state === "completed" && found.outcome.kind === "bound") return found.outcome.binding.agent_id;
    // A refused attempt started nothing.
    if (found.state === "not_attempted" || (found.state === "completed" && found.outcome.kind === "refused")) return undefined;
    unknown.set(intent.replay_key, intent);
    return undefined;
  };
  const cleanups = new Set(record.intents.filter(intent => intent.kind === "cleanup").map(intent => intent.replay_key));
  for (const intent of record.intents) {
    if (intent.state.after === "done") continue;
    const { member_id: memberId, generation, replay_key: key } = intent;
    if (intent.kind === "archive") {
      if (intent.binding) archive(intent.binding.agent_id, memberId, generation, key);
      else unknown.set(key, intent);
    } else if (intent.kind === "cleanup") {
      const agentId = await leftover(intent);
      // If a member uses the session, nothing is left to remove (SPEC 14.7).
      if (agentId && !used.has(agentId)) archive(agentId, memberId, generation, key);
    } else if (binds(intent) && !cleanups.has(key) &&
        (intent.state.after === "uncertain" || intent.outcome_unknown || created.has(key))) {
      // The kernel never bound this session and will not act on it again, so this is the last place that sees it.
      const agentId = await leftover(intent);
      if (!agentId || used.has(agentId)) continue;
      // Nobody decided to end a session of a member that stays. Only the user can tell which one is right.
      if (memberId && stays(memberId, generation)) unbound.set(agentId, intent);
      else archive(agentId, memberId, generation, key);
    }
  }
  for (const { memberId, generation, agentId } of ended) if (agentId) archive(agentId, memberId, generation);

  const known = (receipt: ActiveReceipt, memberId: string) => live.has(memberId) || generated.some(item => item.memberId === memberId &&
    (item.agentId === undefined || receipt.sessions.get(item.agentId) === memberId));
  const unexplained: NamedSession[] = [];
  for (const { memberId, agentId } of runtime) {
    if (stays(memberId) || targets.has(agentId)) continue;
    // Absence from the record proves nothing. The kernel must have accepted this member once.
    if (accepted.has(memberId)) archive(agentId, memberId);
    else unexplained.push({ memberId, agentId });
  }
  for (const receipt of receipts) {
    for (const memberId of receipt.members) {
      if (!known(receipt, memberId) && !unexplained.some(item => item.memberId === memberId)) unexplained.push({ memberId });
    }
  }

  // A member that ended loses its entry even if its session cannot be archived.
  const endingAgents = new Set(targets.keys());
  const inUse = problem("session_in_use", [...targets.values()].filter(({ agentId }) => used.has(agentId))
    .map(({ agentId, memberId }) => ({ ...(memberId && { memberId }), agentId, usedBy: used.get(agentId) })));
  for (const { agentId } of inUse) targets.delete(agentId!);

  // An admitted member has no session yet, and creating it writes the approval. The drain still finishes or drops that.
  const starting = new Set(phase === "before" ? record.lineage.filter(member => member.state === "admitted").map(member => member.member_id) : []);
  const withoutReceipt = problem("generated_without_receipt", [...live.keys()].filter(memberId => !starting.has(memberId)).flatMap(memberId => {
    const agentId = current.find(item => item.memberId === memberId)?.agentId;
    return receipts.some(receipt => receipt.members.includes(memberId) && (!agentId || receipt.sessions.get(agentId) === memberId))
      ? [] : [{ memberId, ...(agentId && { agentId }) }];
  }));

  const wrong: NamedSession[] = [];
  const expected = [...targets.values(), ...current.map(item => ({ ...item, replayKeys: [] }))];
  for (const item of expected) {
    const session = await source.session(item.agentId);
    // A session that is gone or already archived has nothing left to check.
    if (session.state === "live" && (session.teamId !== source.teamId || !session.memberId ||
        (item.memberId !== undefined && session.memberId !== item.memberId))) {
      wrong.push({ ...(item.memberId && { memberId: item.memberId }), agentId: item.agentId });
    }
  }
  const mislabelled = problem("session_labels", wrong);
  for (const { agentId } of mislabelled) targets.delete(agentId!);

  const mayStillRun: LeftRunning[] = [];
  const identity = ({ member_id: memberId, generation, intent_id: intentId, replay_key: replayKey }: Intent) =>
    ({ ...(memberId && { memberId }), ...(generation && { generation }), intentId, replayKey });
  for (const [agentId, intent] of unbound) {
    if (!targets.has(agentId) && (await source.session(agentId)).state === "live") mayStillRun.push({ ...identity(intent), agentId, candidates: [] });
  }
  for (const intent of unknown.values()) {
    const candidates = intent.member_id ? (await source.labelled(intent.member_id))
      .filter(agentId => !used.has(agentId) && !targets.has(agentId) && !unbound.has(agentId)) : [];
    mayStillRun.push({ ...identity(intent), candidates });
  }
  return {
    archive: [...targets.values()],
    runtimeRemovals: runtime.filter(item => endingAgents.has(item.agentId) && !current.includes(item)),
    receipts: receipts.flatMap(receipt => receipt.members.filter(memberId => ended.some(item => item.memberId === memberId &&
      (item.agentId === undefined ? !live.has(memberId) : receipt.sessions.get(item.agentId) === memberId)))
      .map(memberId => ({ key: receipt.key, memberId }))),
    mayStillRun, unexplained, inUse, mislabelled, withoutReceipt,
  };
}
