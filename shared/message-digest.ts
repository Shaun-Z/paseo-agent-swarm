export const FEED_TAGS = ["task", "question", "update", "report", "blocker", "decision"] as const;
export type FeedTag = (typeof FEED_TAGS)[number];

export interface ParsedTeamEnvelope {
  seq?: number;
  threadId?: string;
  replyToSeq?: number;
  tag?: FeedTag;
  summary?: string;
  body: string;
}

export interface MessageDigest {
  digest: string;
  truncated: boolean;
  tags: FeedTag[];
  fileCount: number;
}

const FEED_TAG_SET = new Set<string>(FEED_TAGS);
const STRUCTURED_ENVELOPE = /^\[#([1-9]\d*)\s*\|\s*thread:\s*([a-zA-Z0-9][a-zA-Z0-9_-]*)(?:\s*\|\s*re:\s*#([1-9]\d*))?(?:\s*\|\s*([a-z]+))?\]\s*(?:Summary:\s*([^\r\n]+)(?:\r?\n+)?)?([\s\S]*)$/i;
const LOOSE_THREAD_HEADER = /^\[thread:\s*([a-zA-Z0-9][a-zA-Z0-9_-]*)\]\s*\r?\n+([\s\S]*)$/i;
const PRIORITY_HEADING = /^(?:#{1,6}\s*)?(?:\*\*|__)?(Conclusions?|TL;DR|Summary|Key findings?|Blockers?|Decisions?\s+needed|结论|总结|核心结论|核心发现|阻塞|待决策)(?:\*\*|__)?\s*[:：]?\s*(.*)$/i;
const TRIVIAL_GREETING = /^(?:hi|hello|hey|ok|okay|thanks|thank you|sure|got it|收到|好的|明白|谢谢|你好)[,.!！。]?$/i;

/** Extracts structured delivery headers added by team_send_message without modifying non-envelope prose. */
export function parseTeamEnvelope(text: string): ParsedTeamEnvelope {
  const trimmed = text.trimStart();
  const match = STRUCTURED_ENVELOPE.exec(trimmed);
  if (match) {
    const rawTag = match[4]?.toLowerCase();
    return {
      seq: Number(match[1]),
      threadId: match[2],
      ...(match[3] ? { replyToSeq: Number(match[3]) } : {}),
      ...(rawTag && FEED_TAG_SET.has(rawTag) ? { tag: rawTag as FeedTag } : {}),
      ...(match[5]?.trim() ? { summary: match[5].trim() } : {}),
      body: (match[6] ?? "").trim(),
    };
  }
  const loose = LOOSE_THREAD_HEADER.exec(trimmed);
  if (loose) {
    return { threadId: loose[1], body: (loose[2] ?? "").trim() };
  }
  return { body: text };
}

function cleanInlineMarkdown(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s*/, "")
    .replace(/^(?:[-*+]|\d+\.)\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function countFileReferences(body: string): number {
  const withoutUrls = body.replace(/https?:\/\/\S+/gi, " ");
  const matches = withoutUrls.matchAll(/(?:^|[\s`('"\[*_])((?:\.?\.?\/)?(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+|[a-zA-Z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|md|yaml|yml|json|sql|sh|go|rs|java|kt|swift|c|cpp|h|css|html|toml|jsonl|csv))/g);
  const paths = new Set<string>();
  for (const match of matches) {
    const candidate = match[1]?.replace(/[),.;:*_]+$/, "");
    if (candidate && !candidate.startsWith("..")) paths.add(candidate);
  }
  return paths.size;
}

function detectTags(body: string, explicitTag?: FeedTag): FeedTag[] {
  const tags = new Set<FeedTag>(explicitTag ? [explicitTag] : []);
  if (/(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:blockers?|阻塞|阻碍|卡点)(?:\*\*)?\s*[:：]/i.test(body)) tags.add("blocker");
  if (/(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:decisions?\s+needed|need\s+decision|待决策|需要决策|请决策)(?:\*\*)?\s*[:：]/i.test(body)) tags.add("decision");
  if (/(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(?:conclusions?|tl;dr|summary|key findings?|结论|总结|核心结论|核心发现)(?:\*\*)?\s*[:：]/i.test(body)) tags.add("report");
  return [...tags];
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return { text: normalized, truncated: false };
  const slice = normalized.slice(0, Math.max(1, maxChars));
  const minSentenceEnd = Math.floor(maxChars * 0.4);
  const lastSentence = [...slice.matchAll(/(?:[。！？]|[.!?](?=\s|$))/g)].at(-1);
  if (lastSentence && lastSentence.index !== undefined && lastSentence.index + 1 >= minSentenceEnd) {
    return { text: slice.slice(0, lastSentence.index + 1).trimEnd(), truncated: true };
  }
  const cutSlice = normalized.slice(0, Math.max(1, maxChars - 1));
  const lastSpace = cutSlice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? cutSlice.slice(0, lastSpace) : cutSlice;
  return { text: `${cut.trimEnd()}…`, truncated: true };
}

/** Extracts a deterministic concise summary and lightweight semantic badges from message text. */
export function summarizeMessage(text: string, options: { maxChars?: number; stripEnvelope?: boolean } = {}): MessageDigest {
  const maxChars = options.maxChars ?? 200;
  const parsed = options.stripEnvelope === false ? { body: text } : parseTeamEnvelope(text);
  const body = parsed.body.trim();
  const fileCount = countFileReferences(body);
  const tags = detectTags(body, parsed.tag);

  if (parsed.summary) {
    const normalizedSummary = parsed.summary.replace(/\s+/g, " ").trim();
    const hasMore = body.length > 0 && cleanInlineMarkdown(body) !== cleanInlineMarkdown(normalizedSummary);
    return { digest: normalizedSummary, truncated: hasMore, tags, fileCount };
  }

  const collapsedCode = body.replace(/```[\s\S]*?```/g, " [code] ");
  const rawLines = collapsedCode.split(/\r?\n/);
  const cleanedLines: string[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!.trim();
    if (!raw || /^[-*_]{3,}$/.test(raw) || /^\|?[-:\s|]+\|?$/.test(raw)) continue;
    const heading = PRIORITY_HEADING.exec(raw);
    if (heading) {
      const label = heading[1]!;
      let detail = cleanInlineMarkdown(heading[2] ?? "");
      if (!detail) {
        for (let j = i + 1; j < rawLines.length; j++) {
          const next = cleanInlineMarkdown(rawLines[j]!);
          if (next) {
            detail = next;
            break;
          }
        }
      }
      if (detail) {
        const candidate = `${label}: ${detail}`;
        const clipped = truncateText(candidate, maxChars);
        return {
          digest: clipped.text,
          truncated: clipped.truncated || cleanInlineMarkdown(body).length > clipped.text.length,
          tags,
          fileCount,
        };
      }
    }
    const clean = cleanInlineMarkdown(raw);
    if (!clean || (cleanedLines.length === 0 && TRIVIAL_GREETING.test(clean) && rawLines.length > 1)) continue;
    cleanedLines.push(clean);
    if (cleanedLines.join(" ").length >= maxChars * 1.2) break;
  }

  const joined = cleanedLines.join(" ").trim() || cleanInlineMarkdown(body);
  const clipped = truncateText(joined, maxChars);
  const plainFull = cleanInlineMarkdown(collapsedCode).replace(/\s+/g, " ").trim();
  return {
    digest: clipped.text,
    truncated: clipped.truncated || plainFull.length > clipped.text.length,
    tags,
    fileCount,
  };
}
