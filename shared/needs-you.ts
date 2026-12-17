import { memberStatusTone } from "./member-status";
import type { OutageReason } from "./member-outage";

/** Where a move that the user started stands, as far as it still concerns the user. While it runs, there is nothing to do. */
export type MoveNews = "running" | "asks" | "refused" | "failed" | "unhandled";
type State = { status: string; error: string | null; outage?: object; onBackup?: { reason?: OutageReason; retryAfterMs?: number }; quotaGap?: string };

/** Why a member needs the user. The first reason is the one that its row names. */
export type Need = "outage" | "error" | "asks" | "attention" | "missing" | "unavailable" | "primary" | "move" | "quota";

/** A member whose state is not known yet needs nobody. */
export function needsOf(state: State | undefined, move?: MoveNews): Need[] {
  const answered = !!move && move !== "running";
  if (!state) return answered ? ["move"] : [];
  const { status } = state, tone = memberStatusTone(status), needs: Need[] = [];
  if (state.outage) needs.push("outage");
  if (state.error || status === "error") needs.push("error");
  if (status === "question") needs.push("asks");
  else if (status === "missing") needs.push("missing");
  else if (status === "unavailable" ? !state.outage : tone === "statusWarning") needs.push(status === "unavailable" ? "unavailable" : "attention");
  if (state.onBackup?.retryAfterMs === 0) needs.push("primary");
  if (answered) needs.push("move");
  // Nothing has stopped yet, so it comes last.
  if (state.quotaGap) needs.push("quota");
  return needs;
}

/** The rows of "Needs you" in the given order. The sentence in the header counts them, and the map marks them. */
export function membersInNeed<Member extends { id: string }>(members: readonly Member[], states: ReadonlyMap<string, State>, moveOf: (memberId: string) => MoveNews | undefined) {
  return members.flatMap(member => {
    const needs = needsOf(states.get(member.id), moveOf(member.id));
    return needs.length ? [{ member, needs }] : [];
  });
}
