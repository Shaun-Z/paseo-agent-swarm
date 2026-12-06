import { z } from "zod";

export const TEAM_SEND_MESSAGE_TOOL = "team_send_message";
import { FEED_TAGS, parseTeamEnvelope, summarizeMessage, validThreadId, type FeedTag } from "./message-digest";
import { USER_PARTICIPANT, type HistoryPage } from "./team-history";

export const FeedTagSchema = z.enum(FEED_TAGS);

export const StructuredFeedMessageSchema = z.object({
  seq: z.number().int().positive(),
  deliveryId: z.string().min(1),
  threadId: z.unknown().transform(validThreadId).optional(),
  threadTitle: z.string().optional(),
  replyToSeq: z.number().int().positive().optional(),
  fromMemberId: z.string().min(1),
  fromAgentId: z.string().min(1),
  toMemberId: z.string().min(1),
  toAgentId: z.string().min(1),
  summary: z.string().min(1),
  body: z.string().min(1),
  tag: FeedTagSchema.optional(),
  timestamp: z.number(),
  deliveryStatus: z.enum(["queued", "delivered", "expired", "uncertain"]).optional(),
});

export type StructuredFeedMessage = z.infer<typeof StructuredFeedMessageSchema>;

export type FeedMessageKind = "user" | "message" | "orchestrator_reply" | "assistant" | "event";

export interface FeedMessage {
  id: string;
  shortId?: string;
  seqNumber?: number;
  kind: FeedMessageKind;
  from: string;
  to?: string;
  fromAgentId?: string;
  toAgentId?: string;
  agentId: string;
  memberId: string;
  fromName?: string;
  timestamp: number | null;
  sequence: number;
  turnId?: string;
  summary: string;
  body: string;
  truncated: boolean;
  tags: FeedTag[];
  fileCount: number;
  status?: string;
  details?: string;
  replyToId?: string;
  citeConfidence?: "exact" | "inferred";
  threadId?: string;
  threadExplicit?: boolean;
  structured: boolean;
}

export interface FeedThread {
  id: string;
  title: string;
  explicit: boolean;
  rootMessageId: string;
  messageIds: string[];
  hiddenCount: number;
  participants: string[];
  replyCount: number;
  lastTimestamp: number | null;
  hasBlocker: boolean;
}

export interface MainFeedItem {
  message: FeedMessage;
  threadAnchor?: FeedThread;
}

export interface TeamFeedOptions {
  showOrchestratorReplies?: boolean;
  showAllReplies?: boolean;
  showEvents?: boolean;
}

export interface TeamFeedResult {
  orderedMessages: readonly FeedMessage[];
  allItems: FeedMessage[];
  mainItems: MainFeedItem[];
  threads: FeedThread[];
  byId: ReadonlyMap<string, FeedMessage>;
  threadById: ReadonlyMap<string, FeedThread>;
}

interface RawItem {
  type?: string;
  callId?: string;
  messageId?: string;
  clientMessageId?: string;
  text?: string;
  message?: string;
  name?: string;
  status?: string;
  detail?: unknown;
  input?: unknown;
  error?: unknown;
  agentMessage?: { event?: string; sender?: { id?: string; title?: string }; text?: string };
}

interface RawEntry {
  seq?: number;
  seqStart?: number;
  timestamp?: string;
  turnId?: string;
  item: RawItem;
}

interface OutboundCall {
  id: string;
  tool: "send_agent_prompt" | "team_send_message";
  senderAgentId: string;
  senderMemberId: string;
  targetAgentId?: string;
  targetMemberId?: string;
  promptText: string;
  summaryText?: string;
  threadId?: string;
  timestamp: number | null;
  sequence: number;
  turnId?: string;
  triggerMessageId?: string;
  used: boolean;
}

interface InternalInbound {
  id: string;
  rawText: string;
  rawMessageId?: string;
  callId?: string;
  kind: FeedMessageKind;
  from: string;
  to?: string;
  fromAgentId?: string;
  toAgentId?: string;
  agentId: string;
  memberId: string;
  fromName?: string;
  timestamp: number | null;
  sequence: number;
  turnId?: string;
  triggerMessageId?: string;
  status?: string;
  details?: string;
  seqNumber?: number;
  replyToSeq?: number;
  threadId?: string;
  threadTitle?: string;
  explicitTag?: FeedTag;
  explicitSummary?: string;
  bodyOverride?: string;
  structured: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  const direct = asRecord(value);
  if (direct) return direct;
  if (typeof value !== "string") return null;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

function extractToolInput(item: RawItem): Record<string, unknown> | null {
  const detail = asRecord(item.detail);
  return parseJsonRecord(detail?.input) ?? parseJsonRecord(item.input) ?? detail;
}

function entryOf(raw: unknown): RawEntry | null {
  if (!raw || typeof raw !== "object" || !("item" in raw) || !raw.item || typeof raw.item !== "object") return null;
  return raw as RawEntry;
}

function entryKey(entry: RawEntry): string | null {
  const item = entry.item;
  if (item.callId) return `call:${item.callId}`;
  if (typeof entry.seqStart === "number") return `seq:${entry.seqStart}`;
  if (item.messageId || item.clientMessageId) return `message:${item.messageId ?? item.clientMessageId}`;
  const seq = entry.seqStart ?? entry.seq;
  return typeof seq === "number" ? `seq:${seq}` : null;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function forwardTimeDelta(earlier: number | null, later: number | null): number | null {
  if (earlier === null || later === null) return null;
  const delta = later - earlier;
  return Number.isFinite(delta) && delta >= 0 ? delta : null;
}

function normalizeForMatch(text: string): string {
  return parseTeamEnvelope(text).body.replace(/\s+/g, " ").trim().toLowerCase();
}

function textsMatch(a: string, b: string): boolean {
  const na = normalizeForMatch(a);
  const nb = normalizeForMatch(b);
  if (!na || !nb) return false;
  return na === nb || (na.length >= 24 && nb.length >= 24 && (na.includes(nb) || nb.includes(na)));
}

function baseCompare(a: { timestamp: number | null; agentId: string; sequence: number; id: string }, b: { timestamp: number | null; agentId: string; sequence: number; id: string }): number {
  return (a.timestamp ?? Infinity) - (b.timestamp ?? Infinity) || a.agentId.localeCompare(b.agentId) || a.sequence - b.sequence || a.id.localeCompare(b.id);
}

/** Stable topological sort respecting replyToId causality while preserving chronological order elsewhere. */
function causalSort(items: FeedMessage[]): FeedMessage[] {
  const baseSorted = [...items].sort(baseCompare);
  const indexById = new Map(baseSorted.map((item, idx) => [item.id, idx]));
  const n = baseSorted.length;
  const children: number[][] = Array.from({ length: n }, () => []);
  const inDegree = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    const parentId = baseSorted[i]!.replyToId;
    if (!parentId) continue;
    const parentIdx = indexById.get(parentId);
    if (parentIdx === undefined || parentIdx === i) continue;
    children[parentIdx]!.push(i);
    inDegree[i]!++;
  }

  // Min-heap keyed by baseRank index so independent events preserve chronological base order.
  const heap: number[] = [];
  const push = (idx: number) => {
    heap.push(idx);
    let pos = heap.length - 1;
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      if (heap[parent]! <= heap[pos]!) break;
      [heap[parent], heap[pos]] = [heap[pos]!, heap[parent]!];
      pos = parent;
    }
  };
  const pop = (): number => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let pos = 0;
      for (;;) {
        const left = pos * 2 + 1;
        const right = left + 1;
        let smallest = pos;
        if (left < heap.length && heap[left]! < heap[smallest]!) smallest = left;
        if (right < heap.length && heap[right]! < heap[smallest]!) smallest = right;
        if (smallest === pos) break;
        [heap[pos], heap[smallest]] = [heap[smallest]!, heap[pos]!];
        pos = smallest;
      }
    }
    return top;
  };

  for (let i = 0; i < n; i++) {
    if (inDegree[i] === 0) push(i);
  }

  const result: FeedMessage[] = [];
  const emitted = new Uint8Array(n);
  while (heap.length > 0) {
    const idx = pop();
    emitted[idx] = 1;
    result.push(baseSorted[idx]!);
    for (const child of children[idx]!) {
      inDegree[child]!--;
      if (inDegree[child] === 0) push(child);
    }
  }

  if (result.length < n) {
    for (let i = 0; i < n; i++) {
      if (!emitted[i]) result.push(baseSorted[i]!);
    }
  }
  return result;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

type TeamMessageSources = {
  pages: readonly HistoryPage[];
  structured?: readonly StructuredFeedMessage[];
  events?: readonly FeedMessage[];
  identities: ReadonlyMap<string, string>;
  orchestratorMemberId: string;
};

export interface MergedTeamMessages {
  orderedMessages: readonly FeedMessage[];
  threadTitles: ReadonlyMap<string, string>;
}

export function buildTeamFeed(input: TeamMessageSources & { options?: TeamFeedOptions }): TeamFeedResult {
  return buildTeamFeedView(mergeTeamMessages(input), input.orchestratorMemberId, input.options);
}

/** Merges the structured ledger and native Timeline pages before applying view filters. */
export function mergeTeamMessages(input: TeamMessageSources): MergedTeamMessages {
  const { pages, structured = [], identities, orchestratorMemberId } = input;

  const inboundMap = new Map<string, InternalInbound>();
  const outboundCalls = new Map<string, OutboundCall>();

  for (const page of pages) {
    const memberId = identities.get(page.recipient);
    if (!memberId) continue;

    const sortedEntries = [...page.entries]
      .map(raw => ({ raw, entry: entryOf(raw), key: entryOf(raw) ? entryKey(entryOf(raw)!) : null }))
      .filter((item): item is { raw: unknown; entry: RawEntry; key: string } => item.entry !== null && item.key !== null)
      .sort((a, b) => (a.entry.seqStart ?? a.entry.seq ?? 0) - (b.entry.seqStart ?? b.entry.seq ?? 0));

    let currentTriggerId: string | undefined;
    const turnTriggers = new Map<string, string>();

    for (const { entry, key } of sortedEntries) {
      const item = entry.item;
      const sequence = entry.seqStart ?? entry.seq ?? 0;
      const timestamp = parseTimestamp(entry.timestamp);
      const id = JSON.stringify([page.recipient, page.epoch ?? "", key]);

      if (item.agentMessage) {
        const message = item.agentMessage;
        const sender = message.sender?.id;
        if (!sender) continue;
        const kind: FeedMessageKind = message.event === "message" ? "message" : "event";
        const from = identities.get(sender) ?? `$agent:${sender}`;
        const rawText = message.text ?? "";
        const envelope = kind === "message" ? parseTeamEnvelope(rawText) : { body: rawText };

        if (kind === "message") {
          currentTriggerId = id;
          if (entry.turnId) turnTriggers.set(entry.turnId, id);
        }

        inboundMap.set(id, {
          id,
          rawText,
          rawMessageId: item.messageId ?? item.clientMessageId,
          callId: item.callId,
          kind,
          from,
          to: memberId,
          fromAgentId: sender,
          toAgentId: page.recipient,
          agentId: page.recipient,
          memberId,
          fromName: message.sender?.title,
          timestamp,
          sequence,
          turnId: entry.turnId,
          status: kind === "event" ? message.event : undefined,
          seqNumber: envelope.seq,
          replyToSeq: envelope.replyToSeq,
          threadId: envelope.threadId,
          explicitTag: envelope.tag,
          explicitSummary: envelope.summary,
          bodyOverride: envelope.body,
          structured: false,
        });
      } else if (item.type === "user_message") {
        currentTriggerId = id;
        if (entry.turnId) turnTriggers.set(entry.turnId, id);
        const rawText = item.text ?? "";
        inboundMap.set(id, {
          id,
          rawText,
          rawMessageId: item.messageId ?? item.clientMessageId,
          kind: "user",
          from: USER_PARTICIPANT,
          to: memberId,
          toAgentId: page.recipient,
          agentId: page.recipient,
          memberId,
          timestamp,
          sequence,
          turnId: entry.turnId,
          structured: false,
        });
      } else if (item.type === "tool_call") {
        const toolName = item.name ?? "";
        const match = /(?:^|[:._/]|__)(send_agent_prompt|team_send_message)$/i.exec(toolName);
        if (match) {
          const toolKind = match[1]!.toLowerCase() as "send_agent_prompt" | "team_send_message";
          const toolInput = extractToolInput(item);
          const triggerMessageId = (entry.turnId ? turnTriggers.get(entry.turnId) : undefined) ?? currentTriggerId;
          const promptText = toolKind === "team_send_message"
            ? asString(toolInput?.body) ?? asString(toolInput?.summary) ?? ""
            : asString(toolInput?.prompt) ?? "";
          const targetAgentId = asString(toolInput?.agentId);
          const targetMemberId = asString(toolInput?.toMemberId) ?? (targetAgentId ? identities.get(targetAgentId) : undefined);

          if (item.status !== "failed" && item.status !== "canceled") {
            outboundCalls.set(id, {
              id,
              tool: toolKind,
              senderAgentId: page.recipient,
              senderMemberId: memberId,
              targetAgentId,
              targetMemberId,
              promptText,
              summaryText: asString(toolInput?.summary),
              threadId: validThreadId(toolInput?.threadId),
              timestamp,
              sequence,
              turnId: entry.turnId,
              triggerMessageId,
              used: false,
            });
          }
        }
      } else if (item.type === "assistant_message") {
        const triggerMessageId = (entry.turnId ? turnTriggers.get(entry.turnId) : undefined) ?? currentTriggerId;
        const kind: FeedMessageKind = memberId === orchestratorMemberId ? "orchestrator_reply" : "assistant";
        const rawText = item.text ?? "";
        if (rawText.trim()) {
          inboundMap.set(id, {
            id,
            rawText,
            kind,
            from: memberId,
            to: kind === "orchestrator_reply" ? USER_PARTICIPANT : undefined,
            fromAgentId: page.recipient,
            agentId: page.recipient,
            memberId,
            timestamp,
            sequence,
            turnId: entry.turnId,
            triggerMessageId,
            structured: false,
          });
        }
      } else if (item.type === "error" || item.type === "notification") {
        inboundMap.set(id, {
          id,
          rawText: item.message ?? "",
          kind: "event",
          from: memberId,
          agentId: page.recipient,
          memberId,
          timestamp,
          sequence,
          turnId: entry.turnId,
          status: item.type,
          structured: false,
        });
      }
    }
  }

  // Fuse structured feed ledger records with matching inbound timeline rows.
  const inboundList = [...inboundMap.values()];
  const matchedInboundIds = new Set<string>();
  const fusedRecords: InternalInbound[] = [];
  const messagesByPair = new Map<string, InternalInbound[]>();
  for (const row of inboundList) {
    if (row.kind !== "message") continue;
    const key = JSON.stringify([row.from, row.to]);
    const rows = messagesByPair.get(key) ?? [];
    rows.push(row);
    messagesByPair.set(key, rows);
  }
  const structuredSeqs = new Set<number>();

  for (const record of structured) {
    if (structuredSeqs.has(record.seq)) continue;
    structuredSeqs.add(record.seq);
    const match = messagesByPair.get(JSON.stringify([record.fromMemberId, record.toMemberId]))?.find(row => {
      if (matchedInboundIds.has(row.id)) return false;
      if (row.rawMessageId === record.deliveryId || row.callId === record.deliveryId) return true;
      if (row.seqNumber !== undefined && row.seqNumber === record.seq) return true;
      const delta = forwardTimeDelta(record.timestamp, row.timestamp);
      return delta !== null && delta <= 120_000 && textsMatch(row.rawText, record.body);
    });

    if (match) matchedInboundIds.add(match.id);
    const mergedId = match?.id ?? `feed:${record.seq}`;

    // Re-point any turn triggers or assistant triggers that referenced the raw row ID (already identical if match found).
    fusedRecords.push({
      id: mergedId,
      rawText: record.body,
      rawMessageId: record.deliveryId,
      kind: "message",
      from: record.fromMemberId,
      to: record.toMemberId,
      fromAgentId: match?.fromAgentId ?? record.fromAgentId,
      toAgentId: match?.toAgentId ?? record.toAgentId,
      agentId: match?.agentId ?? record.toAgentId,
      memberId: record.toMemberId,
      timestamp: match?.timestamp ?? (Number.isFinite(record.timestamp) ? record.timestamp : null),
      sequence: match?.sequence ?? record.seq,
      turnId: match?.turnId,
      seqNumber: record.seq,
      replyToSeq: record.replyToSeq,
      threadId: validThreadId(record.threadId),
      threadTitle: record.threadTitle,
      explicitTag: record.tag,
      explicitSummary: record.summary,
      status: record.deliveryStatus,
      bodyOverride: record.body,
      structured: true,
    });
  }

  const allInternal = [
    ...fusedRecords,
    ...inboundList.filter(row => !matchedInboundIds.has(row.id)),
  ];

  // Build FeedMessage list with summaries.
  const messages: FeedMessage[] = allInternal.map(row => {
    const body = (row.bodyOverride ?? parseTeamEnvelope(row.rawText).body).trim() || row.rawText;
    const digest = summarizeMessage(body, { stripEnvelope: false });
    const summaryText = row.explicitSummary?.replace(/\s+/g, " ").trim();
    const summary = summaryText || digest.digest;
    const truncated = summaryText ? body.trim() !== summaryText : digest.truncated;
    const tags = row.explicitTag && !digest.tags.includes(row.explicitTag)
      ? [row.explicitTag, ...digest.tags]
      : digest.tags;

    return {
      id: row.id,
      ...(row.seqNumber !== undefined ? { shortId: `#${row.seqNumber}`, seqNumber: row.seqNumber } : {}),
      kind: row.kind,
      from: row.from,
      ...(row.to !== undefined ? { to: row.to } : {}),
      ...(row.fromAgentId !== undefined ? { fromAgentId: row.fromAgentId } : {}),
      ...(row.toAgentId !== undefined ? { toAgentId: row.toAgentId } : {}),
      agentId: row.agentId,
      memberId: row.memberId,
      ...(row.fromName !== undefined ? { fromName: row.fromName } : {}),
      timestamp: row.timestamp,
      sequence: row.sequence,
      ...(row.turnId !== undefined ? { turnId: row.turnId } : {}),
      summary,
      body,
      truncated,
      tags,
      fileCount: digest.fileCount,
      ...(row.status !== undefined ? { status: row.status } : {}),
      ...(row.details !== undefined ? { details: row.details } : {}),
      ...(row.triggerMessageId !== undefined ? { replyToId: row.triggerMessageId, citeConfidence: "exact" as const } : {}),
      ...(row.threadId !== undefined ? { threadId: row.threadId, threadExplicit: true } : {}),
      structured: row.structured,
    };
  });

  for (const event of input.events ?? []) messages.push({ ...event });
  const byId = new Map(messages.map(msg => [msg.id, msg]));
  const bySeq = new Map<number, FeedMessage>();
  const threadTitles = new Map<string, string>();
  for (const row of allInternal) {
    if (row.seqNumber !== undefined) {
      const msg = byId.get(row.id);
      if (msg && !bySeq.has(row.seqNumber)) bySeq.set(row.seqNumber, msg);
    }
    if (row.threadId && row.threadTitle && !threadTitles.has(row.threadId)) {
      threadTitles.set(row.threadId, row.threadTitle);
    }
  }

  // Pass 1: Explicit #seq reply references.
  for (const row of allInternal) {
    if (row.replyToSeq === undefined) continue;
    const msg = byId.get(row.id);
    const parent = bySeq.get(row.replyToSeq);
    if (msg && parent && parent.id !== msg.id) {
      msg.replyToId = parent.id;
      msg.citeConfidence = "exact";
    }
  }

  // Pass 2: Dual-side turn-trigger match via outbound send_agent_prompt / team_send_message tool calls.
  const chronMessages = [...messages].sort(baseCompare);
  for (const msg of chronMessages) {
    if (msg.kind !== "message" || msg.replyToId) continue;
    let best: OutboundCall | undefined;
    let bestScore = Infinity;

    for (const call of outboundCalls.values()) {
      if (call.used) continue;
      if (call.senderMemberId !== msg.from) continue;
      if (call.targetMemberId && call.targetMemberId !== msg.to) continue;
      if (call.targetAgentId && msg.toAgentId && call.targetAgentId !== msg.toAgentId) continue;
      const delta = forwardTimeDelta(call.timestamp, msg.timestamp);
      if (delta === null) continue;

      const textMatched = textsMatch(call.promptText, msg.body) || (call.summaryText ? textsMatch(call.summaryText, msg.summary) : false);
      const threadMatched = !!(msg.threadId && call.threadId && msg.threadId === call.threadId);
      if (!textMatched && !threadMatched) continue;

      const score = (textMatched ? 0 : 1_000_000) + delta;
      if (score < bestScore) {
        bestScore = score;
        best = call;
      }
    }

    if (best) {
      best.used = true;
      if (best.triggerMessageId && best.triggerMessageId !== msg.id && byId.has(best.triggerMessageId)) {
        msg.replyToId = best.triggerMessageId;
        msg.citeConfidence = "exact";
      }
    }
  }

  // Pass 3: Fallback causal inference for native/external messages lacking outbound tool calls.
  for (let i = 0; i < chronMessages.length; i++) {
    const msg = chronMessages[i]!;
    if (msg.kind !== "message" || msg.replyToId) continue;
    let candidate: FeedMessage | undefined;

    for (let j = i - 1; j >= 0; j--) {
      const prev = chronMessages[j]!;
      if (prev.kind !== "message" && prev.kind !== "user") continue;
      const delta = forwardTimeDelta(prev.timestamp, msg.timestamp);
      if (delta === null) continue;
      if (delta > 30 * 60_000) break;
      if (prev.from === msg.to && prev.to === msg.from) {
        candidate = prev;
        break;
      }
      if (!candidate && prev.to === msg.from) {
        candidate = prev;
      }
    }

    if (candidate && candidate.id !== msg.id) {
      msg.replyToId = candidate.id;
      msg.citeConfidence = "inferred";
    }
  }

  return { orderedMessages: causalSort(messages), threadTitles };
}

export function buildTeamFeedView(
  { orderedMessages, threadTitles }: MergedTeamMessages,
  orchestratorMemberId: string,
  options?: TeamFeedOptions,
): TeamFeedResult {
  const showOrchestratorReplies = options?.showOrchestratorReplies ?? true;
  const showAllReplies = options?.showAllReplies ?? false;
  const showEvents = options?.showEvents ?? false;
  // Inferred threads annotate the view's messages. The shared merge stays independent of visibility.
  const allSorted = orderedMessages.map(msg => ({ ...msg }));
  const byId = new Map(allSorted.map(msg => [msg.id, msg]));

  // Filter visibility according to panel toggles.
  const isVisible = (msg: FeedMessage) => {
    if (msg.kind === "user" || msg.kind === "message") return true;
    if (msg.kind === "orchestrator_reply") return showOrchestratorReplies || showAllReplies;
    if (msg.kind === "assistant") return showAllReplies;
    return showEvents;
  };
  const visibleAll = allSorted.filter(isVisible);

  // Determine main-line eligibility vs peer sub-thread collapsing.
  const isMainLine = (msg: FeedMessage) =>
    msg.kind === "user"
    || msg.kind === "orchestrator_reply"
    || msg.kind === "assistant"
    || msg.kind === "event"
    || msg.from === orchestratorMemberId
    || msg.to === orchestratorMemberId;

  const groupedByThread = new Map<string, FeedMessage[]>();
  const anchorByMessageId = new Map<string, string>();
  const visibleSet = new Set(visibleAll.map(m => m.id));

  // First group explicit threads.
  for (const msg of visibleAll) {
    if (msg.threadExplicit && msg.threadId) {
      const list = groupedByThread.get(msg.threadId) ?? [];
      list.push(msg);
      groupedByThread.set(msg.threadId, list);
    }
  }

  // Then group remaining peer messages into inferred threads anchored at their nearest Orchestrator dispatch or peer root.
  const findInferredAnchor = (msg: FeedMessage): string => {
    let cursor: FeedMessage | undefined = msg;
    const seen = new Set<string>();
    let earliestPeer = msg;
    while (cursor?.replyToId && !seen.has(cursor.replyToId)) {
      seen.add(cursor.replyToId);
      const parent = byId.get(cursor.replyToId);
      if (!parent || !visibleSet.has(parent.id)) break;
      if (parent.threadExplicit && parent.threadId) return parent.threadId;
      if (parent.kind === "message" && parent.from === orchestratorMemberId) return `inferred:${parent.id}`;
      if (parent.kind === "user") return `inferred:${cursor.id}`;
      if (!isMainLine(parent)) earliestPeer = parent;
      cursor = parent;
    }
    return `inferred:${earliestPeer.id}`;
  };

  for (const msg of visibleAll) {
    if (msg.threadExplicit && msg.threadId) continue;
    if (isMainLine(msg)) continue;
    const threadKey = findInferredAnchor(msg);
    msg.threadId = threadKey;
    msg.threadExplicit = false;
    const list = groupedByThread.get(threadKey) ?? [];
    list.push(msg);
    groupedByThread.set(threadKey, list);
    anchorByMessageId.set(msg.id, threadKey);
  }

  // Ensure inferred threads anchored on a visible main-line dispatch include that anchor message at the head.
  const threads: FeedThread[] = [];
  const threadById = new Map<string, FeedThread>();
  const threadByRootId = new Map<string, FeedThread>();
  const hiddenInChannel = new Set<string>();

  for (const [threadKey, rawMembers] of groupedByThread) {
    const members = [...rawMembers];
    let rootMessage = members[0]!;
    if (threadKey.startsWith("inferred:")) {
      const anchorId = threadKey.slice("inferred:".length);
      const anchorMsg = byId.get(anchorId);
      if (anchorMsg && visibleSet.has(anchorMsg.id) && !members.some(m => m.id === anchorMsg.id)) {
        members.unshift(anchorMsg);
        rootMessage = anchorMsg;
      }
    }

    const explicit = members.some(m => m.threadExplicit);
    // In Channel view, collapse non-main-line peer exchanges under the thread's root message.
    // Never hide the root message itself so its thread pill stays anchored in the channel.
    let hiddenCount = 0;
    for (const m of members) {
      const canHide = !isMainLine(m) && m.id !== rootMessage.id;
      if (canHide) {
        hiddenInChannel.add(m.id);
        hiddenCount++;
      }
    }

    const participants = [...new Set(members.flatMap(m => [m.from, ...(m.to ? [m.to] : [])]).filter(p => p !== USER_PARTICIPANT))];
    const lastTimestamp = members.reduce<number | null>((latest, m) => (m.timestamp !== null && (latest === null || m.timestamp > latest) ? m.timestamp : latest), null);
    const hasBlocker = members.some(m => m.tags.includes("blocker"));
    const title = threadTitles.get(threadKey) ?? (explicit ? threadKey : rootMessage.summary);

    // Show in Threads tab when explicit (>= 1 message) or inferred with >= 2 messages (or hidden peer replies).
    if (explicit || members.length >= 2 || hiddenCount > 0) {
      const thread: FeedThread = {
        id: threadKey,
        title,
        explicit,
        rootMessageId: rootMessage.id,
        messageIds: members.map(m => m.id),
        hiddenCount,
        participants,
        replyCount: Math.max(0, members.length - 1),
        lastTimestamp,
        hasBlocker,
      };
      threads.push(thread);
      threadById.set(thread.id, thread);
      if (hiddenCount > 0 && !threadByRootId.has(rootMessage.id)) {
        threadByRootId.set(rootMessage.id, thread);
      }
    }
  }

  threads.sort((a, b) => (a.lastTimestamp ?? Infinity) - (b.lastTimestamp ?? Infinity) || a.id.localeCompare(b.id));

  const mainItems: MainFeedItem[] = visibleAll
    .filter(msg => !hiddenInChannel.has(msg.id))
    .map(message => {
      const threadAnchor = threadByRootId.get(message.id);
      return threadAnchor ? { message, threadAnchor } : { message };
    });

  return {
    orderedMessages: allSorted,
    allItems: visibleAll,
    mainItems,
    threads,
    byId,
    threadById,
  };
}
