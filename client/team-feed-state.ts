import type { FeedMessage } from "../shared/team-feed";

export const feedArrivalId = (message: Pick<FeedMessage, "id" | "seqNumber">): string =>
  message.seqNumber === undefined ? `row:${message.id}` : `seq:${message.seqNumber}`;

export type FeedArrivals = { scope: string; known: ReadonlySet<string> };

export function observeFeedArrivals(
  previous: FeedArrivals | undefined,
  scope: string,
  orderedIds: readonly string[],
  visibleIds: ReadonlySet<string>,
): { next: FeedArrivals; appended: number } {
  const known = previous?.scope === scope ? previous.known : new Set<string>();
  const lastKnown = orderedIds.findLastIndex(id => known.has(id));
  const appended = lastKnown < 0 ? 0 : new Set(orderedIds.slice(lastKnown + 1).filter(id => !known.has(id) && visibleIds.has(id))).size;
  return { next: { scope, known: new Set([...known, ...orderedIds]) }, appended };
}

export type FeedLayoutGeneration = { key: string };
export type FeedJump = { id: string; viewKey: string; thread: boolean; generation: FeedLayoutGeneration | null };

export function bindFeedJump(pending: FeedJump | null, generation: FeedLayoutGeneration): FeedJump | null {
  if (!pending || pending.viewKey !== generation.key || (pending.generation && pending.generation !== generation)) return null;
  return pending.generation ? pending : { ...pending, generation };
}

export function matchesFeedJump(
  pending: FeedJump | null,
  id: string,
  thread: boolean,
  measured: FeedLayoutGeneration,
  active: FeedLayoutGeneration | null,
): boolean {
  return measured === active && pending?.generation === measured && pending.id === id && pending.thread === thread;
}
