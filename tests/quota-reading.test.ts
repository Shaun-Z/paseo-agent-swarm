import { describe, expect, it } from "vitest";
import { lowQuota, quotaProvidersByHand, quotaReading, readableQuotaProviders } from "../shared/member-backup";

const minute = 60_000, hour = 60 * minute, now = Date.parse("2026-12-16T12:00:00Z");
const ago = (ms: number) => new Date(now - ms).toISOString();
const five = { id: "five", remainingPct: 5, resetsAt: ago(-3 * hour) }, week = { id: "week", remainingPct: 60, resetsAt: ago(-90 * hour) };
const account = (providerId: string, more: object = {}) => ({ providerId, status: "available", windows: [five, week], ...more });
/** The shape of Paseo 0.19 to 0.21: one time for the whole list, none of the accounts themselves. */
const list = (age: number | undefined, ...providers: ReturnType<typeof account>[]) => ({ ...(age !== undefined && { fetchedAt: ago(age) }), providers });
const gap = (usage: Parameters<typeof quotaReading>[0], provider = "claude") => quotaReading(usage, provider, now).gap;

describe("which quota readings count (REQ-1e-F13)", () => {
  it("counts an account that Paseo reads by itself, however old another one makes the whole list", () => {
    expect(quotaReading(list(10 * hour, account("claude"), account("antigravity")), "claude", now)).toEqual({ windows: [five, week] });
    // An account that nobody has read yet is not in the list, but its time is.
    expect(gap(list(10 * hour, account("claude")))).toBeUndefined();
    expect(gap(list(undefined, account("claude")))).toBeUndefined();
  });

  it("takes the account's own time before everything else", () => {
    expect(gap(list(0, account("claude", { fetchedAt: ago(15 * minute + 1) })))).toBe("old");
    expect(gap(list(10 * hour, account("claude", { fetchedAt: ago(15 * minute) })))).toBeUndefined();
    expect(gap(list(10 * hour, account("antigravity", { fetchedAt: ago(minute) })), "antigravity")).toBeUndefined();
    expect(gap(list(0, account("antigravity", { fetchedAt: ago(hour) })), "antigravity")).toBe("byHand");
    expect(gap(list(0, account("claude", { fetchedAt: "unknown" })))).toBe("old");
  });

  it.each(["antigravity", "a-plugin", "Claude", "claude-work"])("asks for a fresh common time for %s", provider => {
    expect(gap(list(15 * minute, account(provider)), provider)).toBeUndefined();
    expect(gap(list(15 * minute + 1, account(provider)), provider)).toBe("byHand");
    expect(gap(list(undefined, account(provider)), provider)).toBe("byHand");
  });

  it("does not count a reading with a window whose reset has passed, also if another window has not", () => {
    const passed = { ...five, resetsAt: ago(0) };
    expect(gap(list(0, account("claude", { windows: [passed, week] })))).toBe("old");
    expect(gap(list(0, account("claude", { windows: [week, passed], fetchedAt: ago(0) })))).toBe("old");
    // Also one that shows no percentage, because it is of the same reading.
    expect(gap(list(0, account("claude", { windows: [week, { id: "x", resetsAt: ago(hour) }] })))).toBe("old");
    expect(gap(list(0, account("antigravity", { windows: [passed, week] })), "antigravity")).toBe("byHand");
    expect(gap(list(0, account("claude", { windows: [{ ...five, resetsAt: ago(-1) }, { id: "x", remainingPct: 1, resetsAt: null }] })))).toBeUndefined();
  });

  it("keeps a last good reading that Paseo shows as new after a failed read, until its window resets", () => {
    const shown = list(0, account("claude"));
    expect(lowQuota(shown, "claude", 10, now)).toBe(5);
    expect(lowQuota(shown, "claude", 10, now + 3 * hour)).toBeUndefined();
  });

  it("says that there is nothing to read", () => {
    expect(gap(undefined)).toBe("none");
    expect(gap(list(0))).toBe("none");
    expect(gap(list(0, account("claude", { status: "error" })))).toBe("none");
    expect(gap(list(0, account("claude"), account("claude")))).toBe("none");
    expect(gap(list(0, account("claude", { windows: [{ id: "x" }] })))).toBe("none");
  });

  it("tells the editor which accounts the condition can use now, and which only after a refresh by hand", () => {
    const usage = list(hour, account("codex"), account("claude"), account("antigravity"), account("zai", { status: "unavailable" }));
    expect(readableQuotaProviders(usage, now)).toEqual(["claude", "codex"]);
    expect(quotaProvidersByHand(usage)).toEqual(["antigravity"]);
    expect(readableQuotaProviders(list(0, account("antigravity")), now)).toEqual(["antigravity"]);
  });
});
