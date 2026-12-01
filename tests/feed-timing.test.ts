import { describe, expect, it } from "vitest";
import { groupFeedRows, stickyAvatarRange, stickyAvatarTranslateY } from "../shared/feed-layout";
import { buildTeamFeed, type FeedMessage } from "../shared/team-feed";

const minute = 60_000;
const base = 1_766_000_000_000;
const message = (overrides: Partial<FeedMessage> & Pick<FeedMessage, "id">): FeedMessage => ({
  agentId: "agent-a", memberId: "lead", from: "lead", to: "coder", kind: "message", sequence: 1, structured: false,
  summary: "Summary", body: "Body", tags: [], fileCount: 0, truncated: false, timestamp: base, ...overrides,
});
const dayKey = () => "2026-11-30";

describe("#6 the five-minute window never closes backwards", () => {
  it("does not group a later item whose timestamp is earlier", () => {
    const groups = groupFeedRows([
      { message: message({ id: "a", timestamp: base }) },
      { message: message({ id: "b", timestamp: base - minute }) },
    ], dayKey);

    expect(groups.map(group => group.items.map(item => item.message.id))).toEqual([["a"], ["b"]]);
  });

  it("still groups a forward-moving pair inside five minutes", () => {
    const groups = groupFeedRows([
      { message: message({ id: "a", timestamp: base }) },
      { message: message({ id: "b", timestamp: base + minute }) },
      { message: message({ id: "c", timestamp: base + 5 * minute }) },
    ], dayKey);

    expect(groups.map(group => group.items.map(item => item.message.id))).toEqual([["a", "b", "c"]]);
  });

  it("never joins a null or non-finite timestamp into a window", () => {
    const rows = [
      { message: message({ id: "a", timestamp: base }) },
      { message: message({ id: "b", timestamp: null }) },
      { message: message({ id: "c", timestamp: base + minute }) },
      { message: message({ id: "d", timestamp: Number.NaN }) },
      { message: message({ id: "e", timestamp: base + 2 * minute }) },
    ];
    const groups = groupFeedRows(rows, dayKey);
    expect(groups.map(group => group.items.map(item => item.message.id))).toEqual([["a"], ["b"], ["c"], ["d"], ["e"]]);
  });

  it("does not infer a reply when the reply timestamp is earlier than its candidate", () => {
    const identities = new Map([["prog-old", "programmer-main"], ["prog-new", "programmer-main"]]);
    const dispatch = { seqStart: 1, seqEnd: 1, timestamp: "2026-11-30T10:00:00Z", item: { type: "tool_call", callId: "d1", name: "agent_message", status: "completed", agentMessage: { event: "message", sender: { id: "prog-old" }, text: "question to new" } } };
    const skewed = { seqStart: 1, seqEnd: 1, timestamp: "2026-11-30T09:59:00Z", item: { type: "tool_call", callId: "d2", name: "agent_message", status: "completed", agentMessage: { event: "message", sender: { id: "prog-new" }, text: "reply to old" } } };
    const forward = { ...skewed, timestamp: "2026-11-30T10:01:00Z" };

    const feed = (reply: object) => buildTeamFeed({
      pages: [{ recipient: "prog-new", epoch: "e", entries: [dispatch] }, { recipient: "prog-old", epoch: "e", entries: [reply] }],
      identities, orchestratorMemberId: "anchor-main",
    });
    const replyOf = (reply: object) => feed(reply).allItems.find(item => item.body === "reply to old");

    expect(replyOf(skewed)?.replyToId).toBeUndefined();
    expect(replyOf(forward)?.replyToId).toBeDefined();
  });

  it("does not infer a reply from or into a missing timestamp", () => {
    const identities = new Map([["prog-old", "programmer-main"], ["prog-new", "programmer-main"]]);
    const dispatch = { seqStart: 1, seqEnd: 1, timestamp: "not-a-date", item: { type: "tool_call", callId: "d1", name: "agent_message", status: "completed", agentMessage: { event: "message", sender: { id: "prog-old" }, text: "question to new" } } };
    const reply = { seqStart: 1, seqEnd: 1, timestamp: "2026-11-30T10:01:00Z", item: { type: "tool_call", callId: "d2", name: "agent_message", status: "completed", agentMessage: { event: "message", sender: { id: "prog-new" }, text: "reply to old" } } };

    const feed = buildTeamFeed({
      pages: [{ recipient: "prog-new", epoch: "e", entries: [dispatch] }, { recipient: "prog-old", epoch: "e", entries: [reply] }],
      identities, orchestratorMemberId: "anchor-main",
    });

    expect(feed.allItems.find(item => item.body === "reply to old")?.replyToId).toBeUndefined();
  });
});

describe("#7 stickyAvatarRange rejects non-finite inputs", () => {
  const valid = { groupTop: 400, groupHeight: 200, avatarSize: 26, viewportHeight: 300, bottomInset: 8 };

  it.each(["groupTop", "groupHeight", "avatarSize", "viewportHeight", "bottomInset"] as const)("returns null for a non-finite %s", key => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(stickyAvatarRange({ ...valid, [key]: value })).toBeNull();
    }
  });

  it("never returns a NaN range or translation for finite inputs", () => {
    const range = stickyAvatarRange(valid);
    expect(range).not.toBeNull();
    for (const value of [...range!.inputRange, ...range!.outputRange]) expect(Number.isFinite(value)).toBe(true);
    for (const scrollY of [-1e9, range!.inputRange[0], (range!.inputRange[0] + range!.inputRange[1]) / 2, range!.inputRange[1], 1e9]) {
      expect(Number.isFinite(stickyAvatarTranslateY(scrollY, range))).toBe(true);
    }
    expect(stickyAvatarTranslateY(Number.NaN, range)).toBeTypeOf("number");
  });
});
