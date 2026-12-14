import type { MemberTurn, memberTurns } from "../member-outage";
import { isContinue, PROBE_GAP_MS } from "../../shared/member-outage";
import { KernelClientError } from "../kernel-client";
import { sessionBindingKey, type DriverAttachment } from "./attachment";
import type { DrainHost, Members } from "./drain";
import type { SwarmView } from "./paseo-adapter";
import { unanswered } from "./stop";

export type MemberTurns = ReturnType<typeof memberTurns>;
type Report = NonNullable<MemberTurn["report"]>;
type Sessions = Awaited<ReturnType<DrainHost["occupancy"]>>;

/**
 * Tells the kernel which members cannot work and which work again (SPEC §14.15). It always compares the last known turns
 * with the kernel's records, so a lost answer, a reconnect and a restart need nothing else. One instance serves one Swarm.
 */
export class AvailabilityReports {
  #attachment?: DriverAttachment;
  /** Per member, the last report that this attachment needs no more: the kernel knows it, or refused it for good. */
  readonly #settled = new Map<string, string>();
  /** The kernel takes no further outage of this member before this time. */
  readonly #busyUntil = new Map<string, number>();
  /** Per member, a report that belongs to another session than the kernel's current one. */
  readonly #foreign = new Map<string, string>();
  /** Per member, when the session of its test was first seen idle, while the file cannot take it. It outlives the attachment. */
  readonly #unsavedIdle = new Map<string, { deliveryId: string; since: number | undefined }>();
  /** Errors of the plugin's file that this attachment has logged. */
  readonly #logged = new Set<string>();

  /** `view` can give the one of an occupancy look that has just ended. */
  constructor(private readonly turns: MemberTurns, private readonly view: (fresh: boolean) => Promise<SwarmView>,
    private readonly log: (line: string) => void = () => {}) {}

  readonly beforeOccupancy = async (attachment: DriverAttachment, rows: Members, sessions: Sessions, now: number): Promise<Sessions> => {
    if (this.#attachment !== attachment) {
      this.#attachment = attachment;
      this.#settled.clear();
      this.#busyUntil.clear();
      this.#foreign.clear();
      this.#logged.clear();
    }
    const out = new Set(rows.flatMap(row => row.availability ? [row.member_id] : []));
    // Like a damaged file: the plugin knows nothing, and the kernel's own test message decides. The other members get their messages.
    const known = await this.turns.read(now).catch(error => {
      this.#logOnce("read", error);
      return [];
    });
    // A good turn is news only for a member that the kernel holds messages for.
    const turns = known.filter(turn => turn.report?.state !== "available" || out.has(turn.memberId));
    const sessionOf = new Map(rows.map(row => [row.member_id, row.session ? sessionBindingKey(row.session) : ""]));
    const foreignKey = (memberId: string, key: string) => `${sessionOf.get(memberId)} ${key}`;
    const open = ({ memberId, agentId, report }: MemberTurn) => {
      const key = report && reportKey(agentId, report);
      return key !== undefined && this.#settled.get(memberId) !== key && this.#foreign.get(memberId) !== foreignKey(memberId, key);
    };
    // An idle loop reads nothing from Paseo, so ask for the sessions only when there is something to say.
    if (!turns.some(turn => open(turn) || (turn.probe && sessions.length))) return sessions;

    const bound = new Map((await this.view(!sessions.length)).members.map(member => [member.memberId, member]));
    const heldBack = new Set<string>(), started = new Set<string>();
    for (const turn of turns) {
      const { memberId, agentId, report, probe } = turn;
      const member = bound.get(memberId);
      // The last turn was of an earlier session, which says nothing about this one.
      if (!member?.session || member.binding?.agentId !== agentId) {
        if (report) this.#foreign.set(memberId, foreignKey(memberId, reportKey(agentId, report)));
        continue;
      }
      const key = sessionBindingKey(member.session);
      if (report && open(turn) && !await this.#send(attachment, memberId, agentId, member.session, report, now)) {
        heldBack.add(key);
      }
      const state = sessions.find(item => sessionBindingKey(item.session) === key)?.state;
      // Nothing leased "continue", so the kernel would give the slot of this turn to another member.
      if (probe && state && await this.#unclear(memberId, probe, state, now)) (isContinue(probe) ? started : heldBack).add(key);
    }
    return sessions.filter(({ session, state }) => state !== "idle" || !heldBack.has(sessionBindingKey(session)))
      .map(item => item.state === "idle" && started.has(sessionBindingKey(item.session)) ? { ...item, state: "running" as const } : item);
  };

  /** False: the kernel has not taken it yet. A lost answer ends the connection, and the next one compares again. */
  async #send(attachment: DriverAttachment, memberId: string, agentId: string,
    session: NonNullable<Members[number]["session"]>, report: Report, now: number) {
    if (report.state === "unavailable" && now < (this.#busyUntil.get(memberId) ?? 0)) return false;
    try {
      const common = { swarm_id: attachment.swarmId, session, report_id: report.id };
      await attachment.request("driver.availability", report.state === "available" ? { ...common, state: report.state }
        : { ...common, state: report.state, reason: report.reason,
          ...(report.retryAfterMs !== undefined && { retry_after_ms: Math.min(Math.round(report.retryAfterMs), LONGEST_WAIT_MS) }) });
    } catch (error) {
      if (!(error instanceof KernelClientError) || unanswered.has(error.code)) throw error;
      if (error.code === "busy") {
        this.#busyUntil.set(memberId, now + (error.retryAfterMs ?? PROBE_GAP_MS));
        return false;
      }
      // `operation_conflict`: the kernel knows this failure, with the time that was left then. Any other refusal means that the
      // session or the authority has changed. Both are no reason to stop the delivery, and the next attachment compares again.
    }
    this.#settled.set(memberId, reportKey(agentId, report));
    return true;
  }

  /** A session is idle a moment before Paseo reports its turn. If that report never comes, the member must go on all the same. */
  async #unclear(memberId: string, probe: NonNullable<MemberTurn["probe"]>, state: Sessions[number]["state"], now: number) {
    const { deliveryId } = probe, memory = this.#unsavedIdle.get(memberId);
    const unsaved = memory?.deliveryId === deliveryId ? memory : undefined;
    const before = unsaved ? unsaved.since : probe.idleSince;
    const since = state === "idle" ? before ?? now : undefined;
    if (unsaved || since !== before) {
      try {
        await this.turns.idle(memberId, deliveryId, since);
        this.#unsavedIdle.delete(memberId);
      } catch (error) {
        this.#unsavedIdle.set(memberId, { deliveryId, since });
        this.#logOnce("write", error);
      }
    }
    return since !== undefined && Math.abs(now - since) < PROBE_GAP_MS;
  }

  #logOnce(action: "read" | "write", error: unknown) {
    if (this.#logged.has(action)) return;
    this.#logged.add(action);
    this.log(`Swarm ${this.#attachment!.swarmId}: the plugin could not ${action} its record of members that cannot work. Delivery goes on (${
      (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300)})`);
  }
}

/** SPEC §14.15: at most seven days. */
const LONGEST_WAIT_MS = 604_800_000;
const reportKey = (agentId: string, report: Report) => JSON.stringify([agentId, report.state, report.id]);
