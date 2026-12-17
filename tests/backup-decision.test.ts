import { describe, expect, it } from "vitest";
import { failureDue, quotaDue, windowsWithQuota, type UsedWindow } from "../shared/backup-decision";
import { OUTAGE_REASONS } from "../shared/member-outage";

const minute = 60_000, hour = 60 * minute, now = Date.parse("2026-12-14T12:00:00Z");
const when = { failure: { usageLimitOver: "2h", signedOutAfter: "10m", runtimeLostAfter: "10m" } };

describe("a failure condition", () => {
  const outage = (reason: string, more: object = {}) => ({ reason, since: now, ...more }) as never;
  it.each([
    ["a reset further away than the limit", { resetAt: now + 2 * hour + 1 }, "due"],
    ["a reset exactly at the limit", { resetAt: now + 2 * hour }, undefined],
    ["a nearer reset, however old the outage is", { resetAt: now + hour, since: now - 9 * hour }, undefined],
    ["a reset that has passed, for example overnight", { resetAt: now - 1, since: now - 9 * hour }, undefined],
    ["no known reset, young", { since: now - hour }, now + hour],
    ["no known reset, as old as the limit", { since: now - 2 * hour }, "due"],
  ])("usage limit: %s", (_label, more, expected) => { expect(failureDue(outage("usage_limit", more), when, now)).toBe(expected); });
  it.each(["signed_out", "runtime_lost"])("%s: by the age of the outage", reason => {
    expect(failureDue(outage(reason), when, now)).toBe(now + 10 * minute);
    expect(failureDue(outage(reason, { since: now - 10 * minute + 1 }), when, now)).toBe(now + 1);
    expect(failureDue(outage(reason, { since: now - 10 * minute }), when, now)).toBe("due");
  });
  it("never for another reason, a reason without a key, or no conditions", () => {
    const old = { since: now - 99 * hour };
    for (const reason of OUTAGE_REASONS.filter(value => !["usage_limit", "signed_out", "runtime_lost"].includes(value))) expect(failureDue(outage(reason, old), when, now)).toBeUndefined();
    expect(failureDue(outage("signed_out", old), { failure: { usageLimitOver: "2h" } }, now)).toBeUndefined();
    expect(failureDue(outage("usage_limit", old), { quota: { remainingAtMost: 10 } }, now)).toBeUndefined();
    expect(failureDue(outage("usage_limit", old), undefined, now)).toBeUndefined();
  });
});

describe("the remaining quota", () => {
  const at = (hours: number) => new Date(now + hours * hour).toISOString();
  type Window = { id: string; label?: string; remainingPct?: number; usedPct?: number; resetsAt?: string; durationSeconds?: number };
  const five = (remainingPct: number, hours = 3): Window => ({ id: "five", remainingPct, resetsAt: at(hours), durationSeconds: 18_000 });
  const week = (remainingPct: number, hours = 90): Window => ({ id: "week", remainingPct, resetsAt: at(hours), durationSeconds: 604_800 });
  const judge = (windows: Window[], { used = [], returned = false, time = now, quota = { remainingAtMost: 10 }, provider = "claude", usage = {} }:
    { used?: UsedWindow[]; returned?: boolean | string[]; time?: number; quota?: { remainingAtMost: number; resetsLaterThan?: string }; provider?: string; usage?: object } = {}) =>
    quotaDue({ fetchedAt: new Date(time).toISOString(), providers: [{ providerId: "claude", status: "available", windows }], ...usage }, provider, quota, used, returned, time);

  it("switches at the threshold and under it, not above", () => {
    expect(judge([five(11)])).toEqual({ used: [] });
    expect(judge([five(10)])).toEqual({ due: { percentLeft: 10, resetsAt: now + 3 * hour }, used: [{ provider: "claude", window: "five", resetsAt: now + 3 * hour }] });
    expect(judge([{ id: "x", usedPct: 93 }])).toEqual({ due: { percentLeft: 7 }, used: [{ provider: "claude", window: "x" }] });
    expect(judge([{ id: "x", usedPct: 104 }])?.due).toEqual({ percentLeft: 0 });
  });
  it("counts only windows that reset later than the user said", () => {
    const quota = { remainingAtMost: 10, resetsLaterThan: "3h" };
    expect(judge([five(5, 3)], { quota })).toEqual({ used: [] });
    expect(judge([five(5, 3.1)], { quota })?.due).toBeDefined();
    expect(judge([{ id: "x", remainingPct: 5 }], { quota })).toEqual({ used: [] });
  });
  it("does nothing without one fresh reading of exactly this account", () => {
    const account = { providerId: "claude", status: "available", windows: [five(1)] };
    const read = (minutes: number) => new Date(now - minutes * minute).toISOString();
    const unknown = (fetchedAt?: string) => judge([], { provider: "custom", usage: { fetchedAt, providers: [{ ...account, providerId: "custom" }] } });
    expect(unknown(read(15))?.due).toBeDefined();
    expect(unknown(read(15.1))).toBeUndefined();
    expect(unknown()).toBeUndefined();
    expect(judge([five(1)], { provider: "claude-work" })).toBeUndefined();
    expect(judge([], { usage: { providers: [account, account] } })).toBeUndefined();
    expect(judge([], { usage: { providers: [{ ...account, status: "error" }] } })).toBeUndefined();
  });
  it("uses up every low window with one switch, and names the one with the latest reset", () => {
    expect(judge([five(8), week(4), { id: "free", remainingPct: 80 }])).toEqual({ due: { percentLeft: 4, resetsAt: now + 90 * hour },
      used: [{ provider: "claude", window: "five", resetsAt: now + 3 * hour }, { provider: "claude", window: "week", resetsAt: now + 90 * hour }] });
  });
  it("does not switch again for a window that stays low after the return, also if its reset time moves", () => {
    const { used } = judge([five(8)])!;
    for (const step of [1, 2]) {
      expect(judge([{ ...five(8), resetsAt: new Date(now + step * hour + 5 * hour).toISOString() }], { used, time: now + step * hour })).toEqual({ used });
    }
  });
  it("does not switch for the weekly window after the return for the shorter one, until it has recovered", () => {
    let { used } = judge([five(8), week(4)])!;
    const later = now + 4 * hour;
    const back = judge([five(100, 8), week(4)], { used, time: later })!;
    expect(back).toEqual({ used: [{ provider: "claude", window: "week", resetsAt: now + 90 * hour }] });
    used = judge([five(100, 8), week(60)], { used: back.used, time: later })!.used;
    expect(used).toEqual([]);
    expect(judge([five(100, 8), week(9)], { used, time: later })?.due).toMatchObject({ percentLeft: 9 });
  });
  it("is ready again when the saved reset time has passed", () => {
    const { used } = judge([five(8)])!;
    expect(judge([five(8, 8)], { used, time: now + 3 * hour - 1 })?.due).toBeUndefined();
    expect(judge([five(8, 8)], { used, time: now + 3 * hour })?.due).toBeDefined();
  });
  it("takes what is low at the first reading after a return as the user's choice", () => {
    const back = judge([five(8), week(50)], { returned: true })!;
    expect(back).toEqual({ used: [{ provider: "claude", window: "five", resetsAt: now + 3 * hour }] });
    // Another window that gets low later is a new cause.
    expect(judge([five(8), week(10)], { used: back.used })?.due).toMatchObject({ percentLeft: 10 });
  });
  it("names the low window that resets last, with its own name and percentage", () => {
    expect(judge([{ ...five(3), label: "5-hour" }, { ...week(4), label: "Weekly" }])?.due).toEqual({ percentLeft: 4, resetsAt: now + 90 * hour, label: "Weekly" });
    expect(judge([{ ...five(3), label: "5-hour" }, { ...week(40), label: "Weekly" }])?.due).toMatchObject({ percentLeft: 3, label: "5-hour" });
  });
  it("names no time if one of the low windows has none", () => {
    expect(judge([five(3), week(4), { id: "odd", label: "Odd", remainingPct: 9 }])?.due).toEqual({ percentLeft: 9, label: "Odd" });
    expect(judge([five(3), { id: "odd", remainingPct: 40 }])?.due).toHaveProperty("resetsAt", now + 3 * hour);
  });
  it("switches once more when a window that was only low is empty, and not again before it has recovered", () => {
    const low = judge([five(90), week(8)])!.used;
    expect(judge([five(90), week(1)], { used: low })).toEqual({ used: low });
    const empty = judge([five(90), week(0)], { used: low })!;
    expect(empty).toEqual({ due: { percentLeft: 0, resetsAt: now + 90 * hour }, used: [{ provider: "claude", window: "week", resetsAt: now + 90 * hour, empty: true }] });
    expect(judge([five(90), week(0)], { used: empty.used })).toEqual({ used: empty.used });
    // A little more than nothing is no recovery.
    expect(judge([five(90), week(2)], { used: empty.used })).toEqual({ used: empty.used });
    expect(judge([five(90), week(0)], { used: empty.used })?.due).toBeUndefined();
    const free = judge([five(90), week(60)], { used: empty.used })!.used;
    expect(judge([five(90), week(8)], { used: free })?.due).toBeDefined();
  });
  it("takes an empty window at the return as the user's choice, but not one that had something left then", () => {
    const empty = { provider: "claude", window: "week", resetsAt: now + 90 * hour, empty: true };
    expect(judge([five(90), week(0)], { returned: true })).toEqual({ used: [empty] });
    expect(judge([five(90), week(0)], { returned: ["five"] })).toEqual({ used: [empty] });
    expect(judge([five(90), week(0)], { returned: ["five", "week"] })).toMatchObject({ due: { percentLeft: 0 }, used: [empty] });
    expect(judge([five(90), week(3)], { returned: ["five", "week"] })).toEqual({ used: [{ provider: "claude", window: "week", resetsAt: now + 90 * hour }] });
  });
  it("says which windows have something left, only from a fresh reading", () => {
    const at = (fetched: number) => ({ fetchedAt: new Date(fetched).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [five(0), week(1), { id: "unknown" }] }] });
    expect(windowsWithQuota(at(now), "claude", now)).toEqual(["week"]);
    const { providers: [entry] } = at(now);
    expect(windowsWithQuota({ providers: [{ ...entry!, fetchedAt: new Date(now - hour).toISOString() }] }, "claude", now)).toBeUndefined();
    expect(windowsWithQuota(at(now), "codex", now)).toBeUndefined();
  });
  it("names an already-used low window when it resets later than the fresh cause", () => {
    // First switch at week 8%, while the short window is not low. Both are low at the next reading.
    const first = judge([{ ...five(80), label: "5-hour" }, { ...week(8), label: "Weekly" }])!;
    expect(first.used.map(window => window.window)).toEqual(["week"]);
    const next = judge([{ ...five(3), label: "5-hour" }, { ...week(4), label: "Weekly" }], { used: first.used, time: now + hour })!;
    expect(next.due).toEqual({ percentLeft: 4, resetsAt: now + 90 * hour, label: "Weekly" });
    expect(next.used).toEqual([
      { provider: "claude", window: "week", resetsAt: now + 90 * hour },
      { provider: "claude", window: "five", resetsAt: now + 3 * hour },
    ]);
  });
  it("keeps two windows of the same length apart", () => {
    const { used } = judge([week(5), { ...week(50), id: "week-opus" }])!;
    expect(judge([week(5), { ...week(5), id: "week-opus" }], { used })?.due).toMatchObject({ percentLeft: 5 });
  });
  it("keeps a used window that a reading does not name, until its reset time or a reading above the threshold", () => {
    const dated = { provider: "claude", window: "gone", resetsAt: now + hour }, undated = { provider: "claude", window: "undated" }, used = [dated, undated];
    expect(judge([five(50)], { used })).toEqual({ used });
    expect(judge([five(50)], { used, time: now + hour })).toEqual({ used: [undated] });
    expect(judge([five(50), { id: "undated", remainingPct: 5 }], { used })).toEqual({ used });
    expect(judge([five(50), { id: "undated", remainingPct: 11 }], { used })).toEqual({ used: [dated] });
  });
  it("takes a window with a new ID as a new window", () => {
    expect(judge([{ ...five(5), id: "five-new" }], { used: judge([five(5)])!.used })?.due).toMatchObject({ percentLeft: 5 });
  });
  it("takes two windows with one ID as no reading", () => {
    expect(judge([five(5), five(50)])).toBeUndefined();
    expect(judge([five(5), { id: "five" }])).toBeUndefined();
    expect(judge([five(5), { id: "other" }])?.due).toBeDefined();
  });
  it("keeps the windows of two providers apart", () => {
    const used = [{ provider: "other", window: "five" }];
    expect(judge([five(50)], { used })).toEqual({ used });
    expect(judge([five(5)], { used })?.due).toBeDefined();
  });
});

it("rejects duplicate quota window IDs even when only one carries a percentage", () => {
  const quota = { remainingAtMost: 10 };
  const windows = [{ id: "short", remainingPct: 8 }, { id: "short", resetsAt: new Date(now + hour).toISOString() }];
  const usage = { fetchedAt: new Date(now).toISOString(), providers: [{ providerId: "claude", status: "available", windows }] };
  expect(quotaDue(usage, "claude", quota, [], false, now)).toBeUndefined();
});

it("uses both low windows on return and rearms only the window seen to recover", () => {
  const quota = { remainingAtMost: 10 };
  const evaluate = (time: number, returned: boolean, used: UsedWindow[], short: number | undefined) =>
    quotaDue({ fetchedAt: new Date(time).toISOString(), providers: [{ providerId: "claude", status: "available",
      windows: [
        ...short === undefined ? [] : [{ id: "sliding", remainingPct: short, resetsAt: new Date(time + 5 * hour).toISOString() }],
        { id: "weekly", remainingPct: 4, resetsAt: new Date(now + 90 * hour).toISOString() },
      ] }] }, "claude", quota, used, returned, time)!;

  const first = evaluate(now, true, [], 8);
  expect(first.due).toBeUndefined();
  expect(first.used.map(window => window.window)).toEqual(["sliding", "weekly"]);
  expect(evaluate(now + hour, false, first.used, 8)).toEqual(first);
  expect(evaluate(now + hour, false, first.used, undefined)).toEqual(first);
  const recovered = evaluate(now + 2 * hour, false, first.used, 11);
  expect(recovered.due).toBeUndefined();
  expect(recovered.used.map(window => window.window)).toEqual(["weekly"]);
  const fell = evaluate(now + 3 * hour, false, recovered.used, 9);
  expect(fell.due).toEqual({ percentLeft: 4, resetsAt: now + 90 * hour });
  expect(fell.used.map(window => window.window)).toEqual(["weekly", "sliding"]);
  expect(evaluate(now + 4 * hour, false, fell.used, 9).due).toBeUndefined();
});
