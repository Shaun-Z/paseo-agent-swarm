import { describe, expect, it } from "vitest";
import { buildTeamFeed, type StructuredFeedMessage } from "../shared/team-feed";
import { USER_PARTICIPANT } from "../shared/team-history";

const identities = new Map([
  ["anchor-agent", "anchor-main"],
  ["prog-old", "programmer-main"],
  ["prog-new", "programmer-main"],
  ["math-agent", "mathematician-main"],
]);

const row = (seq: number, item: object, timestamp = "2026-11-30T10:00:00Z", turnId?: string) => ({
  seqStart: seq,
  seqEnd: seq,
  timestamp,
  ...(turnId ? { turnId } : {}),
  item,
});

const delivery = (id: string, sender: string, text: string, event = "message", extra?: object) => ({
  type: "tool_call",
  callId: id,
  name: "agent_message",
  status: "completed",
  ...extra,
  agentMessage: { event, sender: { id: sender }, text },
});

const sendPromptCall = (id: string, agentId: string, prompt: string) => ({
  type: "tool_call",
  callId: id,
  name: "mcp__paseo__send_agent_prompt",
  status: "completed",
  detail: { type: "unknown", input: { agentId, prompt, notifyOnFinish: false }, output: {} },
});

describe("dual-track team feed reconstruction", () => {
  it("reconstructs exact causal cites and peer threads from historical send_agent_prompt timelines", () => {
    const pages = [
      {
        recipient: "anchor-agent",
        entries: [
          row(1, { type: "user_message", text: "Optimize latency and verify error bound" }, "2026-11-30T10:00:00Z", "t-a1"),
          row(2, sendPromptCall("out-1", "prog-old", "Investigate latency and consult mathematician"), "2026-11-30T10:00:05Z", "t-a1"),
          row(3, delivery("in-4", "prog-new", "## Conclusion:\nSparse cache reduces p95 by 38%."), "2026-11-30T10:03:00Z", "t-a2"),
          row(4, { type: "assistant_message", text: "Integrated findings: p95 improved by 38%, bound verified." }, "2026-11-30T10:03:10Z", "t-a2"),
        ],
      },
      {
        recipient: "prog-old",
        entries: [
          row(1, delivery("in-1", "anchor-agent", "Investigate latency and consult mathematician"), "2026-11-30T10:00:06Z", "t-p1"),
          row(2, sendPromptCall("out-2", "math-agent", "Verify L2 error bound for sparse cache"), "2026-11-30T10:00:20Z", "t-p1"),
        ],
      },
      {
        recipient: "math-agent",
        entries: [
          row(1, delivery("in-2", "prog-old", "Verify L2 error bound for sparse cache"), "2026-11-30T10:00:22Z", "t-m1"),
          row(2, sendPromptCall("out-3", "prog-new", "L2 error bound is < 1e-4 under k=32"), "2026-11-30T10:01:30Z", "t-m1"),
        ],
      },
      {
        recipient: "prog-new",
        entries: [
          row(1, delivery("in-3", "math-agent", "L2 error bound is < 1e-4 under k=32"), "2026-11-30T10:01:31Z", "t-p2"),
          row(2, sendPromptCall("out-4", "anchor-agent", "## Conclusion:\nSparse cache reduces p95 by 38%."), "2026-11-30T10:02:58Z", "t-p2"),
        ],
      },
    ];

    const feed = buildTeamFeed({ pages, identities, orchestratorMemberId: "anchor-main" });

    // All 6 items in allItems: User -> Anchor, Anchor -> Prog, Prog -> Math, Math -> Prog, Prog -> Anchor, Anchor reply to User
    expect(feed.allItems).toHaveLength(6);
    const [u, d1, p1, p2, rpt, finalReply] = feed.allItems;
    expect(u?.kind).toBe("user");
    expect(d1?.replyToId).toBe(u?.id);
    expect(d1?.citeConfidence).toBe("exact");
    expect(p1?.replyToId).toBe(d1?.id);
    expect(p2?.replyToId).toBe(p1?.id);
    expect(rpt?.replyToId).toBe(p2?.id);
    expect(finalReply?.kind).toBe("orchestrator_reply");
    expect(finalReply?.to).toBe(USER_PARTICIPANT);
    expect(finalReply?.replyToId).toBe(rpt?.id);

    // Main channel folds peer exchanges (p1, p2) under d1's thread anchor while keeping User, d1, rpt, finalReply visible.
    expect(feed.mainItems.map(item => item.message.id)).toEqual([u!.id, d1!.id, rpt!.id, finalReply!.id]);
    expect(feed.mainItems[1]?.threadAnchor?.hiddenCount).toBe(2);
    expect(feed.mainItems[1]?.threadAnchor?.messageIds).toEqual([d1!.id, p1!.id, p2!.id]);
    expect(feed.threads).toHaveLength(1);
    expect(feed.threads[0]?.participants).toEqual(["anchor-main", "programmer-main", "mathematician-main"]);
  });

  it("deduplicates structured feed.jsonl messages against timeline deliveries and orders ties causally", () => {
    const structured: StructuredFeedMessage[] = [
      {
        seq: 1,
        deliveryId: "teammsg:research:1:abcd",
        threadId: "perf-audit",
        threadTitle: "Latency audit",
        fromMemberId: "anchor-main",
        fromAgentId: "anchor-agent",
        toMemberId: "programmer-main",
        toAgentId: "prog-new",
        summary: "Run latency profile on sparse path",
        body: "Please run the latency profiler.",
        tag: "task",
        timestamp: 1_700_000_000_000,
      },
      {
        seq: 2,
        deliveryId: "teammsg:research:2:efgh",
        threadId: "perf-audit",
        replyToSeq: 1,
        fromMemberId: "programmer-main",
        fromAgentId: "prog-new",
        toMemberId: "mathematician-main",
        toAgentId: "math-agent",
        summary: "Verify sparse bound",
        body: "Does k=32 preserve L2 error?",
        tag: "question",
        timestamp: 1_700_000_000_000, // Equal reconstructed timestamp!
      },
      {
        seq: 3,
        deliveryId: "teammsg:research:3:ijkl",
        threadId: "perf-audit",
        replyToSeq: 2,
        fromMemberId: "mathematician-main",
        fromAgentId: "math-agent",
        toMemberId: "programmer-main",
        toAgentId: "prog-new",
        summary: "Verified bound < 1e-4",
        body: "Yes, L2 error stays below 1e-4.",
        tag: "report",
        timestamp: 1_700_000_000_000, // Even if agentId sorts earlier ("math-agent" vs "prog-new"), causality puts #3 after #2!
      },
    ];

    const pages = [
      {
        recipient: "anchor-agent",
        entries: [
          row(1, { type: "user_message", text: "Kick off audit" }, "2023-11-14T22:13:15Z", "t0"),
          row(2, { type: "tool_call", callId: "tc-1", name: "team_send_message", status: "completed", detail: { type: "unknown", input: { toMemberId: "programmer-main", threadId: "perf-audit", summary: "Run latency profile on sparse path", body: "Please run the latency profiler." } } }, "2023-11-14T22:13:20Z", "t0"),
        ],
      },
      {
        recipient: "prog-new",
        entries: [
          row(1, delivery("d-1", "anchor-agent", "[#1 | thread: perf-audit | task] Summary: Run latency profile on sparse path\n\nPlease run the latency profiler.", "message", { messageId: "teammsg:research:1:abcd" }), "2023-11-14T22:13:20Z", "t1"),
          row(2, delivery("d-3", "math-agent", "[#3 | thread: perf-audit | re: #2 | report] Summary: Verified bound < 1e-4\n\nYes, L2 error stays below 1e-4.", "message", { messageId: "teammsg:research:3:ijkl" }), "2023-11-14T22:13:20Z", "t2"),
        ],
      },
      {
        recipient: "math-agent",
        entries: [
          row(1, delivery("d-2", "prog-new", "[#2 | thread: perf-audit | re: #1 | question] Summary: Verify sparse bound\n\nDoes k=32 preserve L2 error?", "message", { messageId: "teammsg:research:2:efgh" }), "2023-11-14T22:13:20Z", "t3"),
        ],
      },
    ];

    const feed = buildTeamFeed({ pages, structured, identities, orchestratorMemberId: "anchor-main" });

    // No duplicates: 1 user + 3 fused structured messages = 4
    expect(feed.allItems).toHaveLength(4);
    expect(feed.allItems.map(m => m.shortId ?? "user")).toEqual(["user", "#1", "#2", "#3"]);
    expect(feed.allItems[1]?.replyToId).toBe(feed.allItems[0]?.id);
    expect(feed.allItems[2]?.replyToId).toBe(feed.allItems[1]?.id);
    expect(feed.allItems[3]?.replyToId).toBe(feed.allItems[2]?.id);
    expect(feed.threads[0]?.title).toBe("Latency audit");
    expect(feed.threads[0]?.hiddenCount).toBe(2);
    expect(feed.mainItems.map(item => item.message.shortId ?? "user")).toEqual(["user", "#1"]);
  });

  it("keeps explicit peer-started threads visible at their root and respects visibility toggles", () => {
    const pages = [
      {
        recipient: "anchor-agent",
        entries: [
          row(1, { type: "assistant_message", text: "Orchestrator summary" }, "2026-11-30T10:05:00Z"),
          row(2, { type: "notification", message: "Socket reconnected" }, "2026-11-30T10:06:00Z"),
        ],
      },
      {
        recipient: "prog-new",
        entries: [
          row(1, { type: "assistant_message", text: "Internal programmer thought" }, "2026-11-30T10:01:00Z"),
          row(2, delivery("p2p-2", "math-agent", "[#2 | thread: peer-chat | re: #1] Summary: Checked edge case\n\nLooks good."), "2026-11-30T10:02:00Z"),
        ],
      },
      {
        recipient: "math-agent",
        entries: [
          row(1, delivery("p2p-1", "prog-new", "[#1 | thread: peer-chat] Summary: Quick math check\n\nCan we drop term 2?"), "2026-11-30T10:00:00Z"),
        ],
      },
    ];

    const defaultFeed = buildTeamFeed({ pages, identities, orchestratorMemberId: "anchor-main" });
    expect(defaultFeed.allItems.map(m => m.kind)).toEqual(["message", "message", "orchestrator_reply"]);
    // The native peer thread's root remains visible in Channel with its response collapsed underneath.
    expect(defaultFeed.mainItems.map(i => i.message.summary)).toEqual(["Quick math check", "Orchestrator summary"]);
    expect(defaultFeed.mainItems[0]?.message.shortId).toBeUndefined();
    expect(defaultFeed.mainItems[0]?.threadAnchor?.hiddenCount).toBe(1);

    const verboseFeed = buildTeamFeed({
      pages,
      identities,
      orchestratorMemberId: "anchor-main",
      options: { showOrchestratorReplies: false, showAllReplies: true, showEvents: true },
    });
    expect(verboseFeed.allItems.map(m => m.kind)).toEqual(["message", "assistant", "message", "orchestrator_reply", "event"]);
  });

  it("preserves structured 150-character summaries verbatim without cutting them off", () => {
    const longSummary = "Completed cross-checking the full theorem proof and empirical runtime numbers across all four benchmarks without detecting any regression.";
    expect(longSummary.length).toBeGreaterThan(130);
    const feed = buildTeamFeed({
      pages: [],
      structured: [{
        seq: 1,
        deliveryId: "teammsg:research:1:long",
        threadId: "proof-check",
        fromMemberId: "mathematician-main",
        fromAgentId: "math-agent",
        toMemberId: "anchor-main",
        toAgentId: "anchor-agent",
        summary: longSummary,
        body: "Detailed derivation in docs/proof.md.",
        tag: "report",
        timestamp: 1_700_000_000_000,
      }],
      identities,
      orchestratorMemberId: "anchor-main",
    });
    expect(feed.allItems[0]?.summary).toBe(longSummary);
    expect(feed.allItems[0]?.truncated).toBe(true);
  });
});
