import { describe, expect, it } from "vitest";
import { readHistoryPages, type HistoryCache } from "../shared/history-pages";
import { messageEdges } from "../shared/research-team";

type Cursor = { epoch: string; seq: number };
type Entry = { seqStart: number; seqEnd: number; item: { type: string; text: string } };
type Options = { direction?: "before" | "after"; cursor?: Cursor; limit: number };
const EPOCH = "epoch-1";

const session = (total: number): Entry[] =>
  Array.from({ length: total }, (_, index) => ({ seqStart: index + 1, seqEnd: index + 1, item: { type: "assistant_message", text: `entry ${index + 1}` } }));
const cursorAt = (entry: Entry | undefined): Cursor | null => (entry ? { epoch: EPOCH, seq: entry.seqStart } : null);
const page = (entries: Entry[], hasOlder: boolean, hasNewer: boolean) => ({
  epoch: EPOCH, entries, startCursor: cursorAt(entries[0]), endCursor: cursorAt(entries.at(-1)), hasOlder, hasNewer,
});
/** Cursor-correct fake of the Paseo history RPC over a complete synthetic session. */
function pager(entries: Entry[], calls: Options[], overlaps = false) {
  return async (options: Options) => {
    calls.push(options);
    const limit = options.limit;
    if (!options.cursor) {
      const latest = entries.slice(-limit);
      return page(latest, entries.length > latest.length, false);
    }
    if (options.direction === "before") {
      const older = entries.filter(entry => entry.seqStart < options.cursor!.seq);
      const slice = older.slice(-limit);
      const withOverlap = overlaps && older.length > slice.length && slice.length > 0 ? [older[older.length - slice.length - 1]!, ...slice] : slice;
      return page(withOverlap, older.length > slice.length, false);
    }
    const newer = entries.filter(entry => entry.seqStart > options.cursor!.seq);
    const slice = newer.slice(0, limit);
    return page(slice, false, newer.length > slice.length);
  };
}
const seqsOf = (cache: HistoryCache) => cache.entries.map(entry => (entry as Entry).seqStart);

describe("#1 history backfill from an empty cache", () => {
  it("treats {cursor: null} as no cache and backfills a 450-entry session completely", async () => {
    const entries = session(450), calls: Options[] = [];
    const previous: HistoryCache = { epoch: EPOCH, entries: [], cursor: null };

    const result = await readHistoryPages(pager(entries, calls), previous);

    expect(calls[0]).toEqual({ limit: 200 });
    expect(calls.filter(call => call.direction === "before").length).toBeGreaterThan(0);
    expect(result.entries).toHaveLength(450);
    expect(seqsOf(result)).toEqual(Array.from({ length: 450 }, (_, index) => index + 1));
    expect(result.epoch).toBe(EPOCH);
    expect(result.cursor).toEqual({ epoch: EPOCH, seq: 450 });
  });

  it("discards stale entries when the cache holds a null cursor", async () => {
    const entries = session(450), calls: Options[] = [];
    const stale = { seqStart: 999, seqEnd: 999, item: { type: "assistant_message", text: "stale" } };

    const result = await readHistoryPages(pager(entries, calls), { epoch: EPOCH, entries: [stale], cursor: null });

    expect(seqsOf(result)).not.toContain(999);
    expect(result.entries).toHaveLength(450);
  });

  it("keeps every entry once, in order, when backfill pages overlap", async () => {
    const entries = session(450), calls: Options[] = [];

    const result = await readHistoryPages(pager(entries, calls, true), { epoch: EPOCH, entries: [], cursor: null });

    expect(seqsOf(result)).toHaveLength(450);
    expect(seqsOf(result)).toEqual(Array.from({ length: 450 }, (_, index) => index + 1));
  });

  it("keeps normal after-cursor catch-up unchanged and does not backfill", async () => {
    const entries = session(450), calls: Options[] = [];
    const previous: HistoryCache = { epoch: EPOCH, entries: session(400), cursor: { epoch: EPOCH, seq: 400 } };

    const result = await readHistoryPages(pager(entries, calls), previous);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ direction: "after", cursor: { epoch: EPOCH, seq: 400 } });
    expect(calls.some(call => call.direction === "before")).toBe(false);
    expect(seqsOf(result)).toEqual(Array.from({ length: 450 }, (_, index) => index + 1));
    expect(result.cursor).toEqual({ epoch: EPOCH, seq: 450 });
  });
});

const members = new Map([["lead-agent", "lead"], ["coder-agent", "coder-a"]]);
const delivery = (extra: Record<string, unknown>, text = "hello") => ({
  ...extra,
  item: { ...(extra.item as object ?? {}), agentMessage: { event: "message", sender: { id: "coder-agent" }, text } },
});
const pageOf = (entries: unknown[]) => ({ recipient: "lead-agent", entries });
const countOf = (pages: readonly { recipient: string; entries: readonly unknown[] }[]) => messageEdges(pages, members)[0]?.count;

describe("#2 messageEdges identity and deduplication", () => {
  it("counts entries identified only by seqStart", () => {
    expect(countOf([pageOf([delivery({ seqStart: 7 })])])).toBe(1);
  });

  it("counts entries identified only by callId or by seq", () => {
    expect(countOf([pageOf([delivery({ item: { callId: "call-1" } })])])).toBe(1);
    expect(countOf([pageOf([delivery({ seq: 9, item: { callId: undefined } })])])).toBe(1);
  });

  it("prefers callId over seqStart so two different calls sharing a seq are both counted", () => {
    const pages = [pageOf([
      delivery({ seqStart: 5, item: { callId: "call-a" } }),
      delivery({ seqStart: 5, item: { callId: "call-b" } }),
      delivery({ seqStart: 5 }),
    ])];
    expect(countOf(pages)).toBe(3);
  });

  it("deduplicates repeated pages by source identity and keeps the latest text", () => {
    const entry = delivery({ seqStart: 3, item: { callId: "call-1" } }, "first text");
    const pages = [pageOf([entry]), pageOf([entry]), pageOf([delivery({ seqStart: 4 }, "second text")])];
    const [edge] = messageEdges(pages, members);
    expect(edge).toEqual({ from: "coder-a", to: "lead", count: 2, lastText: "second text" });
  });
});
