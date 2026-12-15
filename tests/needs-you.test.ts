import { expect, it } from "vitest";
import { membersInNeed, needsOf } from "../shared/needs-you";
import type { FeedMessage } from "../shared/team-feed";
import { countExchange, latestMessages } from "../shared/team-overview";

const state = (status: string, more = {}) => ({ status, error: null, ...more });

it("counts nobody who works, rests, has news or is not known yet", () => {
  for (const status of ["idle", "running", "initializing", "unread"]) expect(needsOf(state(status))).toEqual([]);
  expect(needsOf(undefined)).toEqual([]);
});

it("names every reason, the most urgent one first", () => {
  expect(needsOf(state("error"))).toEqual(["error"]);
  expect(needsOf({ status: "idle", error: "Not found" })).toEqual(["error"]);
  expect(needsOf(state("question"))).toEqual(["asks"]);
  expect(needsOf(state("attention"))).toEqual(["attention"]);
  expect(needsOf(state("missing"))).toEqual(["missing"]);
  expect(needsOf(state("unavailable"))).toEqual(["unavailable"]);
  expect(needsOf(state("unavailable", { outage: {} }))).toEqual(["outage"]);
  expect(needsOf(state("error", { outage: {} }))).toEqual(["outage", "error"]);
  expect(needsOf(state("question", { outage: {} }), "asks")).toEqual(["outage", "asks", "move"]);
});

it("counts a member on its backup only when its primary is ready again", () => {
  expect(needsOf(state("idle", { onBackup: { reason: "usage_limit" } }))).toEqual([]);
  expect(needsOf(state("idle", { onBackup: { reason: "usage_limit", retryAfterMs: 1 } }))).toEqual([]);
  expect(needsOf(state("idle", { onBackup: { reason: "usage_limit", retryAfterMs: 0 } }))).toEqual(["primary"]);
});

it("needs nobody for a move that only runs, and keeps a row that is there for another reason", () => {
  expect(needsOf(state("idle"), "running")).toEqual([]);
  expect(needsOf(undefined, "running")).toEqual([]);
  expect(needsOf(state("unavailable", { outage: {} }), "running")).toEqual(["outage"]);
  expect(needsOf(state("idle", { onBackup: { reason: "usage_limit", retryAfterMs: 0 } }), "running")).toEqual(["primary"]);
  for (const answer of ["asks", "refused", "failed", "unhandled"] as const) expect(needsOf(state("idle"), answer)).toEqual(["move"]);
});

it("keeps the given order and gives each member one row", () => {
  const states = new Map([["a", state("idle")], ["b", state("question", { outage: {} })], ["c", state("error")], ["d", state("idle")]]);
  const rows = membersInNeed(["c", "a", "b", "d"].map(id => ({ id })), states, id => id === "d" ? "refused" : undefined);
  expect(rows.map(({ member, needs }) => [member.id, needs])).toEqual([["c", ["error"]], ["b", ["outage", "asks"]], ["d", ["move"]]]);
});

const message = (id: string, from: string, to: string | undefined, timestamp: number | null) => ({ kind: "message", id, from, to, timestamp, summary: id }) as unknown as FeedMessage;
const log = [message("1", "a", "b", 10), message("2", "c", "b", 30), message("3", "a", "b", 20), message("4", "a", "c", null), message("5", "a", "$agent:x", 25), message("6", "a", undefined, 40)];

it("finds the newest message to each member", () => {
  expect([...latestMessages(log)].map(([to, { id }]) => [to, id])).toEqual([["b", "2"], ["c", "4"], ["$agent:x", "5"]]);
});

it("counts only what members wrote to each other in the chosen time", () => {
  const members = new Set(["a", "b", "c", "d"]);
  expect(countExchange(log, null, members)).toEqual({ messages: 4, members: 3 });
  expect(countExchange(log, { start: 25 }, members)).toEqual({ messages: 1, members: 2 });
  expect(countExchange([], null, members)).toEqual({ messages: 0, members: 0 });
});
