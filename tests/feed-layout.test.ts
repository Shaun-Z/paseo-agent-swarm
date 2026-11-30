import { describe, expect, it } from "vitest";
import { groupFeedRows, STICKY_AVATAR_BOTTOM_INSET, stickyAvatarRange, stickyAvatarTranslateY } from "../shared/feed-layout";
import type { FeedMessage, FeedThread } from "../shared/team-feed";

function makeMessage(overrides: Partial<FeedMessage> & Pick<FeedMessage, "id">): FeedMessage {
  return {
    agentId: "agent-1",
    memberId: "lead",
    from: "lead",
    to: "coder",
    kind: "message",
    sequence: 1,
    structured: false,
    summary: "Summary",
    body: "Body",
    tags: [],
    fileCount: 0,
    truncated: false,
    timestamp: 1_700_000_000_000,
    ...overrides,
  };
}

const dayKey = (timestamp: number | null) => {
  if (timestamp === null) return "";
  return new Date(timestamp).toISOString().slice(0, 10);
};

describe("sticky avatar scroll range", () => {
  it("returns null when group is no taller than the avatar or viewport is unmeasured", () => {
    expect(stickyAvatarRange({ groupTop: 100, groupHeight: 26, avatarSize: 26, viewportHeight: 500 })).toBeNull();
    expect(stickyAvatarRange({ groupTop: 100, groupHeight: 26.4, avatarSize: 26, viewportHeight: 500 })).toBeNull();
    expect(stickyAvatarRange({ groupTop: 100, groupHeight: 220, avatarSize: 26, viewportHeight: 0 })).toBeNull();
  });

  it("rests at bottom-left, rides the viewport bottom edge on scroll up, and clamps at top-left", () => {
    const groupTop = 400;
    const groupHeight = 200; // bottom = 600
    const avatarSize = 26;
    const viewportHeight = 300;
    const inset = STICKY_AVATAR_BOTTOM_INSET; // 8
    const range = stickyAvatarRange({ groupTop, groupHeight, avatarSize, viewportHeight, bottomInset: inset })!;
    expect(range).not.toBeNull();

    // When scrolled far down so groupBottom (600) is above stickyBottom (scrollY + 292), translateY is 0 (bottom-left rest).
    expect(stickyAvatarTranslateY(350, range)).toBe(0);
    expect(stickyAvatarTranslateY(308, range)).toBe(0); // 308 + 292 = 600

    // When scrolling UP mid-group (scrollY = 200), stickyBottom = 492 -> avatar bottom rides at 492.
    const midTranslate = stickyAvatarTranslateY(200, range);
    expect(groupTop + groupHeight + midTranslate).toBeCloseTo(200 + viewportHeight - inset, 5);
    expect(midTranslate).toBeLessThan(0);
    expect(midTranslate).toBeGreaterThan(-(groupHeight - avatarSize));

    // When scrolling UP past groupTop (scrollY = 50), translateY clamps at -(groupHeight - avatarSize) = -174 (top-left).
    expect(stickyAvatarTranslateY(134, range)).toBe(-(groupHeight - avatarSize)); // 134 + 300 - 8 = 426 = groupTop + avatarSize
    expect(stickyAvatarTranslateY(50, range)).toBe(-(groupHeight - avatarSize));
    expect(stickyAvatarTranslateY(0, range)).toBe(-(groupHeight - avatarSize));
  });
});

describe("feed row grouping for shared avatar rail", () => {
  it("groups consecutive same-direction agent messages within 5 minutes and marks boundaries", () => {
    const t0 = Date.UTC(2026, 10, 30, 10, 0, 0);
    const items = [
      { message: makeMessage({ id: "m1", timestamp: t0 }) },
      { message: makeMessage({ id: "m2", timestamp: t0 + 60_000 }) },
      { message: makeMessage({ id: "m3", timestamp: t0 + 120_000 }) },
    ];
    const groups = groupFeedRows(items, dayKey);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.id).toBe("m1");
    expect(groups[0]?.align).toBe("left");
    expect(groups[0]?.showDay).toBe(true);
    expect(groups[0]?.items.map(item => [item.grouped, item.isLastInGroup])).toEqual([
      [false, false],
      [true, false],
      [true, true],
    ]);
  });

  it("splits groups on user messages, cites, thread anchors, recipient changes, >5 min gaps, and day changes", () => {
    const t0 = Date.UTC(2026, 10, 30, 23, 58, 0);
    const anchor: FeedThread = {
      id: "t1",
      title: "Thread",
      explicit: true,
      rootMessageId: "m3",
      messageIds: ["m3"],
      hiddenCount: 1,
      replyCount: 1,
      participants: ["lead", "coder"],
      hasBlocker: false,
      lastTimestamp: t0,
    };
    const items = [
      { message: makeMessage({ id: "u1", kind: "user", from: "$user", to: "lead", timestamp: t0 }) },
      { message: makeMessage({ id: "m1", from: "lead", to: "coder", timestamp: t0 + 10_000 }) },
      { message: makeMessage({ id: "m2", from: "lead", to: "reviewer", timestamp: t0 + 20_000 }) }, // recipient changed
      { message: makeMessage({ id: "m3", from: "lead", to: "reviewer", timestamp: t0 + 30_000 }), threadAnchor: anchor },
      { message: makeMessage({ id: "m4", from: "lead", to: "reviewer", timestamp: t0 + 40_000 }) }, // previous had threadAnchor
      { message: makeMessage({ id: "m5", from: "lead", to: "reviewer", timestamp: t0 + 50_000, replyToId: "m4" }) }, // replyToId starts new group
      { message: makeMessage({ id: "m6", from: "lead", to: "reviewer", timestamp: t0 + 7 * 60_000 }) }, // >5 min & next UTC day
    ];
    const groups = groupFeedRows(items, dayKey);
    expect(groups.map(group => group.items.map(item => item.message.id))).toEqual([
      ["u1"],
      ["m1"],
      ["m2", "m3"],
      ["m4"],
      ["m5"],
      ["m6"],
    ]);
    expect(groups[0]?.align).toBe("right");
    expect(groups[5]?.showDay).toBe(true);
  });
});
