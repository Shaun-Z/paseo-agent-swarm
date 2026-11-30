import { describe, expect, it } from "vitest";
import { parseTeamEnvelope, summarizeMessage } from "../shared/message-digest";

describe("team message envelope parsing and digest", () => {
  it("parses structured headers with seq, threadId, replyToSeq, tag and summary", () => {
    const parsed = parseTeamEnvelope("[#12 | thread: perf-audit | re: #9 | report] Summary: Latency dropped 38% via sparse cache\n\n## Details\nUpdated `server/cache.ts`.");
    expect(parsed).toEqual({
      seq: 12,
      threadId: "perf-audit",
      replyToSeq: 9,
      tag: "report",
      summary: "Latency dropped 38% via sparse cache",
      body: "## Details\nUpdated `server/cache.ts`.",
    });
  });

  it("leaves ordinary prose untouched when no envelope is present", () => {
    expect(parseTeamEnvelope("Just checking [array] syntax in prose.")).toEqual({
      body: "Just checking [array] syntax in prose.",
    });
  });

  it("prefers explicit envelope summary and tracks referenced files and tags", () => {
    const res = summarizeMessage("[#3 | thread: api | blocker] Summary: Missing API token in staging env\n\nChecked `server/auth.ts` and `config/staging.yaml`.\n\nBlocker: staging secret missing.");
    expect(res.digest).toBe("Missing API token in staging env");
    expect(res.truncated).toBe(true);
    expect(res.tags).toContain("blocker");
    expect(res.fileCount).toBe(2);
  });

  it("extracts structured English and Chinese conclusions before general prose", () => {
    const en = summarizeMessage("Hello,\n\nI ran the benchmark.\n\n## Conclusion:\nSparse approximation cuts p95 by 38% with <0.1% drift.");
    expect(en.digest).toBe("Conclusion: Sparse approximation cuts p95 by 38% with <0.1% drift.");
    expect(en.tags).toEqual(["report"]);

    const zh = summarizeMessage("收到，已完成验证。\n\n**结论**：方案 B 在 100k 样本下内存稳定，建议合入。\n\n具体数据如下…");
    expect(zh.digest).toBe("结论: 方案 B 在 100k 样本下内存稳定，建议合入。");
    expect(zh.tags).toEqual(["report"]);
  });

  it("collapses fenced code blocks, strips markdown syntax, and does not truncate short clean messages", () => {
    const short = summarizeMessage("Check **tests/team.test.ts** now.");
    expect(short.digest).toBe("Check tests/team.test.ts now.");
    expect(short.truncated).toBe(false);
    expect(short.fileCount).toBe(1);

    const withCode = summarizeMessage("Patch ready:\n```ts\nconst x = 1;\n```\nSee [report](docs/report.md) for details.", { maxChars: 60 });
    expect(withCode.digest).toContain("[code]");
    expect(withCode.digest).not.toContain("```");
    expect(withCode.fileCount).toBe(1);
  });

  it("preserves full explicit summaries up to 160 chars and ends deterministic digests on complete sentences", () => {
    const longSummary = "Validated the entire end-to-end sparse attention pipeline across three datasets and confirmed p95 latency dropped by 38% without measurable accuracy drift.";
    expect(longSummary.length).toBeGreaterThan(140);
    const structured = summarizeMessage(`[#8 | thread: perf | report] Summary: ${longSummary}\n\nFull benchmark tables follow.`);
    expect(structured.digest).toBe(longSummary);
    expect(structured.truncated).toBe(true);

    const prose = "Verified the sparse cache path reduces tail latency by 38% across all benchmark batches. The second sentence lists raw timing logs from fifty individual runs that exceed two hundred characters when combined with extra detail.";
    const extracted = summarizeMessage(prose);
    expect(extracted.digest).toBe("Verified the sparse cache path reduces tail latency by 38% across all benchmark batches.");
    expect(extracted.truncated).toBe(true);
  });
});
