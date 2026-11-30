import type { FeedMessage, FeedThread } from "./team-feed";

export const STICKY_AVATAR_BOTTOM_INSET = 8;

export interface StickyAvatarRange {
  inputRange: [number, number];
  outputRange: [number, number];
}

export interface FeedLayoutItem {
  message: FeedMessage;
  threadAnchor?: FeedThread;
}

export interface FeedRowGroup {
  id: string;
  align: "left" | "right";
  senderId: string;
  day: string;
  showDay: boolean;
  items: {
    message: FeedMessage;
    threadAnchor?: FeedThread;
    grouped: boolean;
    isLastInGroup: boolean;
  }[];
}

/**
 * Computes the animated scrollY -> translateY range so a bottom-aligned avatar
 * glides upward along the viewport bottom edge until it reaches the group's top edge.
 */
export function stickyAvatarRange(input: {
  groupTop: number;
  groupHeight: number;
  avatarSize: number;
  viewportHeight: number;
  bottomInset?: number;
}): StickyAvatarRange | null {
  const maxTravel = input.groupHeight - input.avatarSize;
  if (maxTravel <= 0.5 || input.viewportHeight <= 0) return null;
  const inset = input.bottomInset ?? STICKY_AVATAR_BOTTOM_INSET;
  const s0 = input.groupTop + input.avatarSize + inset - input.viewportHeight;
  const s1 = s0 + maxTravel;
  return {
    inputRange: [s0, s1],
    outputRange: [-maxTravel, 0],
  };
}

/** Deterministic clamped linear interpolation matching RN Animated.Value.interpolate. */
export function stickyAvatarTranslateY(scrollY: number, range: StickyAvatarRange | null): number {
  if (!range) return 0;
  const [s0, s1] = range.inputRange;
  const [y0, y1] = range.outputRange;
  if (scrollY <= s0) return y0;
  if (scrollY >= s1) return y1;
  const t = (scrollY - s0) / (s1 - s0);
  return y0 + t * (y1 - y0);
}

/** Groups consecutive same-sender agent bubbles within 5 minutes so they share one sticky avatar rail. */
export function groupFeedRows(
  items: readonly FeedLayoutItem[],
  dayKeyOf: (timestamp: number | null) => string,
): FeedRowGroup[] {
  let lastDay = "";
  const prepared = items.map(item => {
    const day = dayKeyOf(item.message.timestamp);
    const showDay = Boolean(day && day !== lastDay);
    if (day) lastDay = day;
    return {
      ...item,
      day,
      showDay,
      align: (item.message.kind === "user" ? "right" : "left") as "left" | "right",
    };
  });

  const canGroup = (prev: (typeof prepared)[number], curr: (typeof prepared)[number]) => Boolean(
    !curr.showDay
    && prev.align === curr.align
    && !prev.threadAnchor
    && !curr.message.replyToId
    && prev.message.kind !== "user"
    && curr.message.kind !== "user"
    && prev.message.from === curr.message.from
    && prev.message.to === curr.message.to
    && prev.message.timestamp !== null
    && curr.message.timestamp !== null
    && curr.message.timestamp - prev.message.timestamp <= 5 * 60_000,
  );

  const rawGroups: (typeof prepared)[] = [];
  for (const entry of prepared) {
    const lastGroup = rawGroups.at(-1);
    if (lastGroup && canGroup(lastGroup.at(-1)!, entry)) {
      lastGroup.push(entry);
    } else {
      rawGroups.push([entry]);
    }
  }

  return rawGroups.map(entries => {
    const first = entries[0]!;
    return {
      id: first.message.id,
      align: first.align,
      senderId: first.message.from,
      day: first.day,
      showDay: first.showDay,
      items: entries.map((entry, index) => ({
        message: entry.message,
        threadAnchor: entry.threadAnchor,
        grouped: index > 0,
        isLastInGroup: index === entries.length - 1,
      })),
    };
  });
}
