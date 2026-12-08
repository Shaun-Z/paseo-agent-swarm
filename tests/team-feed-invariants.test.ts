import { describe, expect, it } from "vitest";
import { buildTeamFeed, StructuredFeedMessageSchema, type StructuredFeedMessage } from "../shared/team-feed";
import { parseTeamEnvelope } from "../shared/message-digest";

const identities = new Map([["anchor-agent", "anchor-main"], ["prog-old", "programmer-main"], ["prog-new", "programmer-main"]]);
const row = (seq: number, item: object, timestamp = "2026-11-30T10:00:00Z", turnId?: string) => ({ seqStart: seq, seqEnd: seq, timestamp, ...(turnId ? { turnId } : {}), item });
const delivery = (id: string, sender: string, text: string) => ({ type: "tool_call", callId: id, name: "agent_message", status: "completed", agentMessage: { event: "message", sender: { id: sender }, text } });
const record = (overrides: Partial<StructuredFeedMessage> & Pick<StructuredFeedMessage, "seq">): StructuredFeedMessage => ({
  deliveryId: `delivery-${overrides.seq}`, threadId: "thread-a", fromMemberId: "anchor-main", fromAgentId: "anchor-agent",
  toMemberId: "programmer-main", toAgentId: "prog-old", summary: "Summary", body: "Body", timestamp: 1_766_000_000_000, ...overrides,
});

describe("#5 buildTeamFeed never emits duplicate ids or keys", () => {
  it("collapses duplicate ledger sequences and repeated timeline identities", () => {
    const pages = [
      { recipient: "prog-new", entries: [row(1, delivery("d1", "prog-old", "hello")), row(1, delivery("d1", "prog-old", "hello"))] },
      { recipient: "prog-new", entries: [row(1, delivery("d1", "prog-old", "hello"))] },
    ];
    const structured = [
      record({ seq: 1, deliveryId: "d1", body: "hello", fromMemberId: "programmer-main", fromAgentId: "prog-old", toMemberId: "programmer-main", toAgentId: "prog-new" }),
      record({ seq: 1, deliveryId: "d1", body: "hello", fromMemberId: "programmer-main", fromAgentId: "prog-old", toMemberId: "programmer-main", toAgentId: "prog-new" }),
      record({ seq: 2, deliveryId: "d1", body: "hello", fromMemberId: "programmer-main", fromAgentId: "prog-old", toMemberId: "programmer-main", toAgentId: "prog-new" }),
    ];

    const feed = buildTeamFeed({ pages, structured, identities, orchestratorMemberId: "anchor-main" });

    const ids = feed.allItems.map(item => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(feed.byId.size).toBe(feed.allItems.length);
    const mainIds = feed.mainItems.map(item => item.message.id);
    expect(new Set(mainIds).size).toBe(mainIds.length);
    const threadIds = feed.threads.map(thread => thread.id);
    expect(new Set(threadIds).size).toBe(threadIds.length);
    // The duplicated seq 1 collapses to one message; a separately reserved seq 2 stays distinct.
    expect(feed.allItems.filter(item => item.seqNumber === 1)).toHaveLength(1);
    expect(feed.allItems.filter(item => item.seqNumber === 2)).toHaveLength(1);
  });
});

describe("#5 invalid thread ids", () => {
  const invalid = ["inferred:abc", "", "a".repeat(65), "with space"];
  const valid = "a".repeat(64);

  it.each(invalid)("drops the ledger thread id %j and keeps the message", threadId => {
    const parsed = StructuredFeedMessageSchema.parse({ ...record({ seq: 1 }), threadId });
    expect(parsed.threadId).toBeUndefined();
  });

  it("keeps a 64-character slug", () => {
    expect(StructuredFeedMessageSchema.parse({ ...record({ seq: 1 }), threadId: valid }).threadId).toBe(valid);
  });

  it("drops an invalid thread id from the delivery envelope without losing the body", () => {
    for (const threadId of invalid) {
      const envelope = parseTeamEnvelope(`[#3 | thread: ${threadId} | task] Summary: Hand off\n\nBody text`);
      expect(envelope.threadId).toBeUndefined();
      expect(envelope.body).toBe("Body text");
      expect(envelope.seq).toBe(3);
    }
  });

  it("keeps the message but never merges it into an internal inferred: group", () => {
    const pages = [{ recipient: "prog-new", entries: [row(1, delivery("d1", "prog-old", "hello peer"))] }];
    const structured = [record({
      seq: 1, deliveryId: "d1", threadId: "inferred:abc", body: "hello peer",
      fromMemberId: "programmer-main", fromAgentId: "prog-old", toMemberId: "programmer-main", toAgentId: "prog-new",
    })];

    const feed = buildTeamFeed({ pages, structured, identities, orchestratorMemberId: "anchor-main" });
    const message = feed.allItems.find(item => item.body === "hello peer");

    expect(message).toBeDefined();
    expect(message?.threadId).not.toBe("inferred:abc");
    expect(message?.threadExplicit).not.toBe(true);
    expect(feed.threads.some(thread => thread.id === "inferred:abc")).toBe(false);
    expect(feed.threadById.has("inferred:abc")).toBe(false);
  });
});

describe("Native envelope display", () => {
  it("renders text without giving native headers structured IDs or citations", () => {
    const pages = [{
      recipient: "prog-old",
      entries: [
        row(1, delivery("native-1", "anchor-agent", "[#1 | thread: thread-a] Summary: Native one\n\nShared message text")),
        row(2, delivery("native-2", "anchor-agent", "[#2 | thread: thread-a | re: #1] Summary: Native two\n\nNative body two")),
      ],
    }];
    const structured = [record({ seq: 1, body: "Shared message text", timestamp: Date.parse("2026-11-30T10:00:00Z") })];

    const feed = buildTeamFeed({ pages, structured, identities, orchestratorMemberId: "anchor-main" });

    expect(feed.allItems).toHaveLength(3);
    expect(feed.allItems.find(item => item.structured)).toMatchObject({ shortId: "#1", body: "Shared message text" });
    for (const [summary, body] of [["Native one", "Shared message text"], ["Native two", "Native body two"]]) {
      const native = feed.allItems.find(item => item.summary === summary);
      expect(native).toMatchObject({ body, structured: false });
      expect(native?.shortId).toBeUndefined();
      expect(native?.seqNumber).toBeUndefined();
      expect(native?.replyToId).toBeUndefined();
    }
  });
});
