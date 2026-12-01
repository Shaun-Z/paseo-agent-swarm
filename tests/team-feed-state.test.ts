import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { bindFeedJump, feedArrivalId, matchesFeedJump, observeFeedArrivals, type FeedArrivals, type FeedJump } from "../client/team-feed-state";

const panelSource = () => readFileSync(resolve(__dirname, "../client/TeamFeedPanel.tsx"), "utf8");
const ids = (...values: string[]) => values;
const visible = (...values: string[]) => new Set(values);
const observe = (previous: FeedArrivals | undefined, scope: string, ordered: string[], shown: string[]) =>
  observeFeedArrivals(previous, scope, ordered, new Set(shown));

describe("#4 unread arrivals count only newly appended messages", () => {
  it("does not count the initial load", () => {
    expect(observe(undefined, "team", ids("a", "b", "c"), ["a", "b", "c"]).appended).toBe(0);
  });

  it("counts a newly appended visible message once", () => {
    const first = observe(undefined, "team", ids("a", "b"), ["a", "b"]);
    const next = observe(first.next, "team", ids("a", "b", "c"), ["a", "b", "c"]);
    expect(next.appended).toBe(1);
    expect(observe(next.next, "team", ids("a", "b", "c"), ["a", "b", "c"]).appended).toBe(0);
  });

  it("does not count a message revealed by a filter, mode, expansion or thread switch", () => {
    const first = observe(undefined, "team", ids("a", "b"), ["a", "b"]);
    // Arrives while filtered out: not visible, so not unread, but it is now known.
    const hidden = observe(first.next, "team", ids("a", "b", "c"), ["a", "b"]);
    expect(hidden.appended).toBe(0);
    // The filter changes and reveals it: still not unread.
    expect(observe(hidden.next, "team", ids("a", "b", "c"), ["a", "b", "c"]).appended).toBe(0);
    // Revealing older known items after a mode switch or thread switch is also not unread.
    expect(observe(hidden.next, "team", ids("a", "b", "c"), ["c"]).appended).toBe(0);
  });

  it("counts only the visible subset of several appended messages", () => {
    const first = observe(undefined, "team", ids("a"), ["a"]);
    const next = observe(first.next, "team", ids("a", "b", "c", "d"), ["a", "b", "d"]);
    expect(next.appended).toBe(2);
  });

  it("ignores older items inserted before the newest known message", () => {
    const first = observe(undefined, "team", ids("a", "b", "c"), ["a", "b", "c"]);
    expect(observe(first.next, "team", ids("x", "a", "b", "c"), ["x", "a", "b", "c"]).appended).toBe(0);
  });

  it("starts a fresh baseline when the feed scope changes", () => {
    const first = observe(undefined, "w1:team", ids("a"), ["a"]);
    const switched = observe(first.next, "w2:team", ids("a", "b"), ["a", "b"]);
    expect(switched.appended).toBe(0);
    expect(observe(switched.next, "w2:team", ids("a", "b", "c"), ["a", "b", "c"]).appended).toBe(1);
  });

  it("identifies native rows and structured messages distinctly", () => {
    expect(feedArrivalId({ id: "row-1" } as never)).toBe("row:row-1");
    expect(feedArrivalId({ id: "row-2", seqNumber: 7 } as never)).toBe("seq:7");
  });
});

describe("#4 jump matching uses the layout generation token", () => {
  const request = (generation: FeedJump["generation"]): FeedJump => ({ id: "m1", viewKey: "view-1", thread: false, generation });

  it("matches only a jump bound to the active generation", () => {
    const generation = { key: "view-1" };
    const bound = bindFeedJump(request(null), generation);
    expect(bound).not.toBeNull();
    expect(matchesFeedJump(bound, "m1", false, generation, generation)).toBe(true);
  });

  it("rejects an unbound or superseded generation even with the same view key", () => {
    const generation = { key: "view-1" };
    expect(matchesFeedJump(request(null), "m1", false, generation, generation)).toBe(false);

    // A -> B -> A: the second A has the same key but a new generation token.
    const firstA = { key: "view-1" }, secondA = { key: "view-1" }, b = { key: "view-2" };
    const boundToFirstA = bindFeedJump(request(null), firstA);
    expect(bindFeedJump(boundToFirstA, b)).toBeNull();
    expect(matchesFeedJump(boundToFirstA, "m1", false, secondA, secondA)).toBe(false);
  });

  it("binds once and never re-binds to another generation", () => {
    const generation = { key: "view-1" };
    const bound = bindFeedJump(request(null), generation);
    expect(bindFeedJump(bound, generation)).toBe(bound);
    expect(bindFeedJump(bound, { key: "view-1" })).toBeNull();
    expect(bindFeedJump(null, generation)).toBeNull();
  });

  it("rejects another message, thread or view", () => {
    const generation = { key: "view-1" };
    const bound = bindFeedJump(request(null), generation)!;
    expect(matchesFeedJump(bound, "m2", false, generation, generation)).toBe(false);
    expect(matchesFeedJump(bound, "m1", true, generation, generation)).toBe(false);
    expect(matchesFeedJump(bound, "m1", false, generation, { key: "view-2" })).toBe(false);
    const otherView = bindFeedJump({ ...request(null), viewKey: "view-2" }, generation);
    expect(otherView).toBeNull();
  });
});

describe("#4 static panel wiring", () => {
  it("derives unread arrivals from the unfiltered ordered messages", () => {
    expect(panelSource()).toMatch(/observeFeedArrivals\(previous, feedScope, \(feed\?\.orderedMessages \?\? \[\]\)\.map\(feedArrivalId\)/);
  });

  it("increments unread only from appended arrivals and resets at the bottom or on scope change", () => {
    const source = panelSource();
    expect(source.match(/setUnreadCount\(count => count \+ appended\)/g)).toHaveLength(1);
    expect(source).toContain("if (atBottom) setUnreadCount(0);");
    expect(source).toContain("if (previous?.scope !== feedScope || stickToBottomRef.current) setUnreadCount(0);");
  });

  it("binds a destination request to the generation that rendered it", () => {
    const source = panelSource();
    expect(source).toContain("pendingJumpRef.current = bindFeedJump(pendingJumpRef.current, generation);");
    expect(source).toContain("generation: destination === viewKey ? generation : null");
  });

  it("validates a pending jump against the current generation at delayed scroll time", () => {
    const source = panelSource();
    expect(source).toContain("matchesFeedJump(pendingJumpRef.current, id, isThreadList, generation, activeGeneration.current)");
    expect(source).toMatch(/jumpTimerRef\.current = setTimeout\(\(\) => \{\s*if \(generation !== activeGeneration\.current\) return;/);
  });
});
