import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { MEMBER_LABEL, TEAM_LABEL } from "../../shared/research-team";
import { exclusive } from "../research-team";
import { missing, privateDirectory, privateRead, privateWrite, syncDirectory } from "../shadow/private-files";
import { occupancyState } from "../team-messenger";
import type { DriverAttachment } from "./attachment";
import type { EffectGate } from "./effect-gate";
import type { FenceStore } from "./fence-store";
import { readSession, readSwarmView } from "./paseo-adapter";
import type { UnclearMessage } from "./switched";

const session = z.strictObject({
  memberId: z.string().min(1).max(256), agentId: z.string().min(1).max(256),
  /** The user accepted that the reload ends this session's background commands. */
  endBackgroundWork: z.boolean().optional(),
  /** Unclear messages for other sessions that the user was warned about. One that is not named here needs a new warning. */
  acceptedUnclear: z.array(z.int().min(1)).max(1024).optional(),
  /** A reload that did not open the session again, for example one without a message. It is not repeated by itself. */
  tried: z.boolean().optional(),
});
const reloadFile = z.strictObject({ format: z.literal(1), modeRevision: z.int().min(0), sessions: z.array(session).max(1024) });
export type OpenReload = z.infer<typeof session>;

/** Why a session still has its old instructions. The panel has one text for each. */
export type ReloadCause =
  /** The Driver loop has not looked yet, or it has no connection. */
  | { cause: "not_checked" | "ready" }
  /** A turn runs, starts or waits for a permission. */
  | { cause: "turn_running" }
  | { cause: "background_commands"; count: number }
  | { cause: "message_on_its_way" }
  /** Only the user can settle these. `own` are the ones for this session, and they always hold it up. */
  | { cause: "message_unclear"; own: number[]; others: number[] }
  | { cause: "apply_pending" | "binding_unverified" | "unreadable" }
  /** The reload did not work, or the session did not open with the new text. It is not repeated by itself. */
  | { cause: "failed" };
export type ReloadChoice = { endBackgroundWork?: boolean; acceptedUnclear?: number[] };

/** Whether the user can start this reload now. A reload could hide whether an unclear message for the same session has arrived. */
export function mayReloadNow(cause: ReloadCause, choice: ReloadChoice) {
  switch (cause.cause) {
    case "ready": case "failed": return true;
    case "background_commands": return choice.endBackgroundWork === true;
    case "message_unclear": return !cause.own.length && cause.others.length > 0 && cause.others.every(seq => choice.acceptedUnclear?.includes(seq));
    default: return false;
  }
}

/**
 * Sessions that may still hold the instruction to use Paseo messages, because they opened before the switch. The open hook
 * takes a session off the list when it has written the new text for it. One file for each Swarm, beside its fence.
 */
export class SessionReloads {
  constructor(private readonly fence: Pick<FenceStore, "directory">) {}

  get #path() { return join(this.fence.directory, "session-reloads.json"); }

  async #read() {
    try { return reloadFile.parse(JSON.parse(await privateRead(this.#path, 1024 * 1024))); }
    catch (error) {
      if (missing(error)) return;
      throw error;
    }
  }

  async open(modeRevision: number): Promise<OpenReload[]> {
    const saved = await this.#read();
    return saved?.modeRevision === modeRevision ? saved.sessions : [];
  }

  /** A repeat for the same switch keeps what has been done since. */
  start(modeRevision: number, sessions: readonly OpenReload[], endBackgroundWork = false) {
    return exclusive(this.#path, async () => {
      // The list only saves the user some reading, so a damaged one is replaced.
      if ((await this.#read().catch(() => undefined))?.modeRevision === modeRevision) return;
      await this.#write({ format: 1, modeRevision,
        sessions: sessions.map(({ memberId, agentId }) => ({ memberId, agentId, ...(endBackgroundWork && { endBackgroundWork }) })) });
    });
  }

  /** Change one session. Undefined takes it off the list. */
  update(modeRevision: number, agentId: string, change: (entry: OpenReload) => OpenReload | undefined) {
    return exclusive(this.#path, async () => {
      const saved = await this.#read();
      if (saved?.modeRevision !== modeRevision || !saved.sessions.some(entry => entry.agentId === agentId)) return false;
      await this.#write({ ...saved, sessions: saved.sessions.flatMap(entry => entry.agentId === agentId ? change(entry) ?? [] : [entry]) });
      return true;
    });
  }

  /** The user starts one reload now. What the user accepted stays, so a later look applies the same rule again. */
  request(modeRevision: number, agentId: string, { endBackgroundWork, acceptedUnclear }: ReloadChoice) {
    return this.update(modeRevision, agentId, ({ memberId, ...before }) => {
      const accepted = [...new Set([...before.acceptedUnclear ?? [], ...acceptedUnclear ?? []])];
      return { memberId, agentId, ...((endBackgroundWork || before.endBackgroundWork) && { endBackgroundWork: true }),
        ...(accepted.length && { acceptedUnclear: accepted }) };
    });
  }

  /** List a session again, as one that the user has to look after. */
  restore(modeRevision: number, entry: OpenReload) {
    return exclusive(this.#path, async () => {
      const saved = await this.#read();
      if (saved && saved.modeRevision !== modeRevision) return;
      const sessions = (saved?.sessions ?? []).filter(item => item.agentId !== entry.agentId);
      await this.#write({ format: 1, modeRevision, sessions: [...sessions, { ...entry, tried: true }] });
    });
  }

  async #write(value: z.infer<typeof reloadFile>) {
    await privateDirectory(this.fence.directory);
    if (value.sessions.length) return privateWrite(this.#path, JSON.stringify(reloadFile.parse(value)), true);
    await unlink(this.#path).catch(error => { if (!missing(error)) throw error; });
    await syncDirectory(this.fence.directory);
  }
}

export type ReloadPorts = {
  teamId: string; fence: FenceStore; gate: EffectGate; paseo: Pick<PluginHandlerContext["paseo"], "agents">; log(line: string): void;
  bindings: Parameters<typeof readSwarmView>[2];
  /** Whether a prompt or launch change of this session still waits. Then an Apply has to come first. */
  updatePending(agentId: string): Promise<boolean>;
  /** Asked only while the kernel counts unclear messages. */
  unclear(): Promise<UnclearMessage[]>;
  /** Receives the cause of every open reload, by agent ID. */
  seen?: Map<string, ReloadCause>;
  /** Agent IDs with a reload that has not ended. Messages for them wait, because a reload could hide whether one arrived. */
  reloading: Set<string>;
  /** How long one reload may hold up the messages of the other sessions. */
  limitMs?: number;
};

/**
 * Look at every open reload, and reload the first session that may be reloaded now. The Driver loop calls this between two
 * effects, so this worker sends nothing meanwhile. A session keeps its ID, so the kernel's binding stays as it is.
 */
export async function reloadNextSession({ teamId, fence, gate, paseo, log, bindings, updatePending, unclear, reloading, seen = new Map(), limitMs = 60_000 }: ReloadPorts,
  attachment: DriverAttachment) {
  const reloads = new SessionReloads(fence);
  const { swarmId, modeRevision } = attachment;
  if (!(await reloads.open(modeRevision)).length) {
    seen.clear();
    return false;
  }
  const isMember = (agent: Awaited<ReturnType<typeof readSession>>, memberId: string) => typeof agent !== "string" &&
    agent.labels[TEAM_LABEL] === teamId && agent.labels[MEMBER_LABEL] === memberId;
  return gate.withSwarms([swarmId], async () => {
    seen.clear();
    if (await gate.pending(fence)) return false;
    const record = await fence.read();
    if (record.phase !== "stable" || record.mode !== "kernel_primary" || record.release) return false;
    const { providers } = await attachment.request("swarm.status", { swarm_id: swarmId });
    const view = await readSwarmView(swarmId, params => attachment.request("swarm.status", params), bindings);
    // The kernel counts per provider, and only the messages themselves say whom they are for.
    const open = providers.some(provider => provider.uncertain > 0) ? await unclear() : [];
    const unclearFor = (memberId: string, provider: string, count: number): ReloadCause | undefined => {
      const own = open.filter(message => message.toMemberId === memberId).map(({ seq }) => seq);
      const others = open.filter(message => message.toMemberId !== memberId &&
        // Nothing says which provider a member had that has no session any more.
        (view.members.find(member => member.memberId === message.toMemberId)?.binding?.provider ?? provider) === provider).map(({ seq }) => seq);
      // The two reads can differ for a moment. Then no list is complete enough to be accepted.
      if (own.length + others.length < count) return { cause: "message_unclear", own, others: [] };
      return own.length || others.length ? { cause: "message_unclear", own, others } : undefined;
    };

    /** Undefined: there is nothing to reload any more. */
    const causeOf = async ({ agentId, memberId, tried, ...choice }: OpenReload): Promise<ReloadCause | undefined> => {
      const member = view.members.find(item => item.memberId === memberId);
      const agent = await readSession(paseo, agentId).catch(() => undefined);
      if (!agent) return { cause: "unreadable" };
      // A member that ended or got another session needs no reload: every new session opens with the new text.
      if (typeof agent === "string" || !member?.session || (member.binding && member.binding.agentId !== agentId)) return;
      if (!member.binding || !isMember(agent, memberId)) return { cause: "binding_unverified" };
      // A second reload would only wait behind the first one.
      if (tried || reloading.has(agentId)) return { cause: "failed" };
      if (await updatePending(agentId)) return { cause: "apply_pending" };
      if (occupancyState(agent) !== "idle") return { cause: "turn_running" };
      const queue = await paseo.agents.ref(agentId).queue.list().catch(() => undefined);
      if (!queue) return { cause: "unreadable" };
      const counts = providers.find(item => item.provider === agent.provider);
      if (queue.items.length || counts?.dispatching) return { cause: "message_on_its_way" };
      const doubt = unclearFor(memberId, agent.provider, counts?.uncertain ?? 0);
      if (doubt && !mayReloadNow(doubt, choice)) return doubt;
      // A reload ends shells and watchers. Without a count, Paseo cannot tell, and the user was told so.
      const commands = agent.backgroundWork?.count;
      if (commands && !choice.endBackgroundWork) return { cause: "background_commands", count: commands };
      return { cause: "ready" };
    };

    let next: OpenReload | undefined;
    for (const entry of await reloads.open(modeRevision)) {
      const cause = await causeOf(entry);
      if (!cause) {
        await reloads.update(modeRevision, entry.agentId, () => undefined);
        continue;
      }
      seen.set(entry.agentId, cause);
      if (cause.cause === "ready") next ??= entry;
    }
    if (!next) return false;

    const { agentId, memberId } = next;
    await attachment.checkAuthority(view.placementRevision);
    await reloads.update(modeRevision, agentId, entry => ({ ...entry, tried: true }));
    const failed = async (text: string) => {
      log(`Swarm ${swarmId}: ${text}`);
      // The hook may have taken it off the list before the reload failed.
      await reloads.restore(modeRevision, { memberId, agentId });
    };
    try {
      const limit = new AbortController();
      reloading.add(agentId);
      const reload = (async () => paseo.agents.ref(agentId).reload())().finally(() => reloading.delete(agentId));
      const ended = await Promise.race([reload.then(() => true),
        delay(limitMs, false, { signal: limit.signal }).catch(() => false)]).finally(() => limit.abort());
      // A reload that finishes later is harmless: it is the same session, and the open hook takes it off the list.
      if (!ended) log(`Swarm ${swarmId}: the session of ${memberId} was not reloaded within ${limitMs / 1_000} seconds. Messages for it wait until the reload has ended.`);
      // Every delivery checks the labels too, so nothing more goes to a session that lost them. Nobody binds it again by itself.
      const after = ended ? await readSession(paseo, agentId).catch(() => undefined) : undefined;
      if (after && !isMember(after, memberId)) {
        await failed(`after its reload, the session ${agentId} no longer belongs to ${memberId}. It gets no more messages.`);
      }
    } catch (error) {
      await failed(`the session of ${memberId} could not be reloaded: ${String(error).replace(/\s+/g, " ").slice(0, 300)}`);
    }
    if ((await reloads.open(modeRevision)).some(entry => entry.agentId === agentId)) seen.set(agentId, { cause: "failed" });
    else seen.delete(agentId);
    return true;
  });
}
