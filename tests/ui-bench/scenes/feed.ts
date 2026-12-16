import type { Scene, Step } from "../scenes";
import { ago, agents, feed, isoAgo, paseo, read } from "../data";

type Message = { seq: number; summary: string; body: string; from?: string; to?: string; tag?: string; status?: string; minutes: number; replyTo?: number; thread?: string };
const row = ({ seq, summary, body, from = "backend", to = "lead", tag, status = "delivered", minutes, replyTo, thread }: Message) => ({
  seq, deliveryId: `d-${seq}`, fromMemberId: from, fromAgentId: `agent-${from}`, toMemberId: to, toAgentId: `agent-${to}`, ...(tag && { tag }), summary, body,
  ...(replyTo && { replyToSeq: replyTo }), ...(thread && { threadId: thread, threadTitle: thread === "cards" ? "Saved payment methods: limits, expired cards and what the gateway may write into its log" : "New payment step" }),
  timestamp: ago(minutes), deliveryStatus: status,
});
type Options = Parameters<typeof read>[1];
type Extra = { steps?: Step[]; options?: Options; tabState?: object; rows?: object[]; given?: object; timeline?: (agentId: string) => unknown[]; members?: number; data?: () => object };
const tab = { section: "feed", mode: "channel", density: "normal", showOrchestratorReplies: true, showAllReplies: false, showEvents: false, timeRange: "24h" };
const scene = ({ steps, options = {}, tabState, rows, given, timeline, members = 8, data }: Extra): Scene => ({ surface: "panel:agent-dashboard", ...(steps && { steps }), data: () => ({
  paseo: paseo({ agents: agents(members), timeline }), tabState: { ...tab, ...tabState },
  rpc: { "research.backup.move": { status: "refused", reason: "running" }, "research.read": read(members, options), "research.live-sync": { synced: true }, "team.projects": [],
    "research.feed": { ...(rows ? { teamId: "checkout-release", events: [], messages: rows } : feed(24)), ...given } }, ...data?.(),
}) });

const states = [
  row({ seq: 1, minutes: 58, from: "lead", to: "backend", tag: "task", summary: "Build the API for saved payment methods", body: "A customer can store up to five payment methods." }),
  row({ seq: 2, minutes: 41, from: "backend", to: "lead", tag: "question", replyTo: 1, summary: "Should an expired card count towards the limit of five?", body: "The old flow hides expired cards but keeps them.", status: "expired" }),
  row({ seq: 3, minutes: 33, from: "reviewer", to: "backend", tag: "blocker", summary: "The card token is readable in the request log of the gateway", body: "Reproduction: send a request with `?token=` in the address.", status: "uncertain" }),
  row({ seq: 4, minutes: 20, from: "frontend", to: "docs", tag: "update", replyTo: 9000, summary: "The new step has three states that the guide should show", body: "Empty, one saved card, and a rejected card.", status: "failed" }),
  row({ seq: 5, minutes: 6, from: "lead", to: "backend", tag: "decision", replyTo: 2, summary: "Expired cards do not count", body: "They stay stored for refunds, but they are outside the limit.", status: "queued" }),
];
/** Presses the words of a closed message, because its middle can be a quote, which is a control of its own. */
const open = (...messages: { summary: string }[]): Step[] => messages.map(({ summary }) => ({ label: summary }));
const markdown = `The payment methods are ready for review on commit \`4f2a91c\`.

## What changed

1. \`POST /payment-methods\` rejects a sixth method with 409.
2. Expired cards do not count towards the limit.
   - They stay stored for refunds.
   - The list shows them in grey.

| File | Change | Tests |
| --- | --- | --- |
| \`server/payment/methods.ts\` | the limit of five | 31 |
| \`server/payment/limits.ts\` | expired cards | 17 |

\`\`\`ts
export function countsTowardsLimit(card: SavedCard, now: Date): boolean {
  return !card.deletedAt && card.expiresAt.getTime() > now.getTime() && card.kind !== "voucher";
}
\`\`\`

> The old flow hides expired cards but keeps them.

More is in [the description of the API](https://example.com/payments/methods) and in **docs/checkout.md**.`;
const long = [
  row({ seq: 1, minutes: 30, from: "lead", to: "backend", tag: "task", thread: "cards", summary: "Build the API for saved payment methods", body: "A customer can store up to five payment methods." }),
  row({ seq: 2, minutes: 12, from: "backend", to: "lead", tag: "report", replyTo: 1, thread: "form", summary: "The payment methods are ready for review on commit 4f2a91c", body: markdown }),
];
const native = (agentId: string) => {
  const entry = (seq: number, minutes: number, item: object) => ({ seqStart: seq, seqEnd: seq, seq, timestamp: isoAgo(minutes), turnId: "t1", item });
  if (agentId === "agent-lead") return [entry(1, 25, { type: "user_message", text: "Prepare the release notes and ask everybody for open points. Please be brief.", messageId: "m-1" }), entry(2, 17, { type: "assistant_message", text: "Everybody has answered. Two points are open: the log filter and the pictures of the guide." })];
  return [];
};
const days = [
  row({ seq: 1, minutes: 60 * 24 * 9, from: "lead", to: "backend", tag: "task", summary: "Collect what the old checkout stores", body: "Only the names of the fields." }),
  row({ seq: 2, minutes: 60 * 24 + 5, from: "backend", to: "lead", tag: "report", summary: "The old checkout stores eleven fields", body: "The list is in docs/fields.md." }),
  row({ seq: 3, minutes: 4, from: "lead", to: "backend", summary: "Thank you", body: "Thank you" }), row({ seq: 4, minutes: 3, from: "lead", to: "backend", summary: "Please remove the fax number first", body: "Please remove the fax number first" }),
];
const wide = [["lead", "Release Lead and Coordinator of All Payment Teams", "lead"], ["backend", "Backend Engineer for Payments and Settlements", "backend"], ["frontend", "Frontend-Engineer-for-Checkout-and-Accessibility", "frontend"],
  ["docs", "Schreiberin der Zahlungsverkehrsdokumentation", "frontend"], ["reviewer", "Security Reviewer", "backend"]].map(([id, name, roleId]) => ({ id, name, roleId, launchSnapshot: { provider: "claude", model: "claude-opus-5-5" } }));
const broken = (agentId: string) => { if (agentId === "agent-docs") throw new Error("The connection to the session was lost"); return []; };
/** Three messages arrive after the first press, while the list is not at its end. */
const later = () => {
  let count = 24;
  const wakers = new Set<() => void>(), api = paseo({ agents: agents(8) });
  (globalThis as unknown as { addEventListener(type: string, done: () => void, options: object): void }).addEventListener("mouseup", () => { count = 27; for (const wake of wakers) wake(); }, { once: true });
  const all = feed(27).messages.map((message, index) => ({ ...message, timestamp: ago((26 - index) * 11 + 1) }));
  return { paseo: { ...api, agents: { ...api.agents, subscribe: (wake: () => void) => { wakers.add(wake); return () => { wakers.delete(wake); }; } } },
    rpc: { "research.read": read(8), "research.live-sync": { synced: true }, "team.projects": [], "research.backup.move": { status: "refused", reason: "running" }, "research.feed": () => ({ teamId: "checkout-release", events: [], messages: all.slice(0, count) }) } };
};
const silent = { state: "unavailable" as const, confirmedAt: ago(26) };
const notices: Extra = { options: { extra: { kernel: silent, errors: [".agents/swarms/checkout-release.yaml: the file was changed while it was read"], identities: { "agent-lead": "lead", "agent-old": "reviewer" } } }, given: { kernel: silent },
  timeline: agentId => { if (agentId === "agent-old") throw new Error("gone"); return broken(agentId); } };
const threadRow: Step = { label: "Saved payment methods", starts: true };

export const feedScenes: Record<string, Scene> = {
  "feed-states": scene({ rows: states }),
  "feed-states-open": scene({ rows: states.map(({ replyToSeq: _, ...message }) => message), steps: open(...states) }),
  "feed-compact": scene({ rows: states, tabState: { density: "compact" } }),
  "feed-compact-many": scene({ tabState: { density: "compact", mode: "all" } }),
  "feed-compact-open": scene({ rows: states, tabState: { density: "compact" }, steps: open(...states.slice(1, 3)) }),
  "feed-markdown": scene({ rows: long, tabState: { mode: "all" }, steps: open(long[1]!) }),
  "feed-open-chat": scene({ rows: states.slice(0, 1), steps: [...open(states[0]!), { click: "research.constellation.openChat", menu: true }] }),
  "feed-native": scene({ rows: states.slice(0, 1), tabState: { mode: "all", showAllReplies: true }, timeline: native }),
  "feed-highlight": scene({ rows: states, steps: [{ label: "Jump to cited message from Backend Engineer" }] }),
  "feed-days": scene({ rows: days }),
  "feed-member-menu": scene({ members: 12, steps: [{ click: "research.feed.allParticipants", menu: true }] }),
  "feed-member": scene({ members: 12, tabState: { mode: "all" }, steps: [{ click: "research.feed.allParticipants", menu: true }, { label: "Security Reviewer" }] }),
  "feed-view-menu": scene({ steps: [{ click: "research.feed.view", nth: 1, menu: true }] }),
  "feed-from-dashboard": scene({ tabState: { section: "overview", timeRange: "1h" }, steps: [{ click: "overview.fromTo", values: { from: "Release Lead", to: "Backend Engineer" }, starts: true }] }),
  "feed-nothing": scene({ steps: [{ click: "research.feed.searchPlaceholder", type: "invoice" }] }),
  "feed-hidden": scene({ rows: [], given: { events: [{ eventId: "e1", kind: "member-unavailable", at: isoAgo(44), memberId: "frontend", agentId: "agent-frontend", reason: "usage_limit" }] }, timeline: () => [] }),
  "feed-thread": scene({ steps: [{ click: "research.feed.openThread", starts: true }] }),
  "feed-threads-open": scene({ tabState: { mode: "threads" }, steps: [threadRow] }),
  "feed-threads-none": scene({ tabState: { mode: "threads" }, rows: [], timeline: () => [] }),
  "feed-scrolled": scene({ steps: [{ label: "Release Lead to Backend Engineer, Build", starts: true }] }),
  "feed-new": scene({ tabState: { mode: "all" }, steps: [{ label: "Release Lead to Backend Engineer, Build", starts: true }, { click: "research.feed.jumpToLatest", values: { count: 3 }, hover: true }], data: later }),
  "feed-notices": scene(notices),
  "feed-long": scene({ rows: states.map(message => ({ ...message })), members: 5, options: { team: { members: wide } } }),
};
