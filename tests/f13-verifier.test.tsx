// @vitest-environment jsdom
// Verifier tests for REQ-1e-F13 (#4289, decisions #4293): the one quota reading rule, the editor's manual-source
// list and text, the "Needs you" quota row and its buttons, the RPC schema and translations.
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { ShowNeedsYou } from "./helpers/dashboard";
import { MemberBackupEditor } from "../client/MemberBackupEditor";
import { backupQuota, forgetQuotaGaps, noteQuotaGap, quotaGap } from "../server/member-backup";
import { quotaDue, windowsWithQuota } from "../shared/backup-decision";
import { lowQuota, QUOTA_GAPS, quotaProvidersByHand, quotaReading, readableQuotaProviders } from "../shared/member-backup";
import { needsOf } from "../shared/needs-you";
import { MemberStateSchema } from "../shared/research-rpc";
import { teamFixture } from "./fixtures/research";
import { en, ja, ko, zh } from "../shared/messages";

const minute = 60_000, hour = 60 * minute, now = Date.parse("2026-12-16T12:00:00Z");
const ago = (ms: number) => new Date(now - ms).toISOString();
const later = (ms: number) => new Date(now + ms).toISOString();
const five = { id: "five", remainingPct: 5, resetsAt: later(3 * hour) }, week = { id: "week", remainingPct: 60, resetsAt: later(90 * hour) };
const account = (providerId: string, more: object = {}) => ({ providerId, status: "available", windows: [five, week], ...more });
const list = (age: number | undefined, ...providers: ReturnType<typeof account>[]) => ({ ...(age !== undefined && { fetchedAt: ago(age) }), providers });
const gap = (usage: Parameters<typeof quotaReading>[0], provider = "claude") => quotaReading(usage, provider, now).gap;
const automatic = ["claude", "codex", "copilot", "cursor", "grok", "kimi", "minimax", "muse", "omp", "opencode-go", "openrouter-host", "zai"];

afterEach(() => { forgetQuotaGaps(); vi.restoreAllMocks(); });

describe("F13 one rule for quota readings", () => {
  it("counts every automatic account while another account makes the common time old, present in the list or missing", () => {
    const foreign = account("antigravity", { windows: [{ id: "g", remainingPct: 70, resetsAt: later(10 * hour) }] });
    for (const provider of automatic) {
      expect(quotaReading(list(10 * hour, account(provider), foreign), provider, now).windows, `${provider} with foreign`).toBeDefined();
      // The old foreign account is missing from the list, but its time is still the common time.
      expect(quotaReading(list(10 * hour, account(provider)), provider, now).windows, `${provider} foreign missing`).toBeDefined();
      expect(quotaReading(list(undefined, account(provider)), provider, now).windows, `${provider} no common time`).toBeDefined();
    }
  });

  it("takes the account's own time before the common time, for automatic and for manual or unknown accounts", () => {
    expect(gap(list(0, account("claude", { fetchedAt: ago(16 * minute) })))).toBe("old");
    expect(gap(list(10 * hour, account("claude", { fetchedAt: ago(15 * minute) })))).toBeUndefined();
    expect(gap(list(0, account("claude", { fetchedAt: "not-a-date" })))).toBe("old");
    for (const provider of ["antigravity", "a-plugin", "Claude", "claude-work"]) {
      expect(gap(list(15 * minute, account(provider)), provider), `${provider} fresh common`).toBeUndefined();
      expect(gap(list(15 * minute + 1, account(provider)), provider), `${provider} old common`).toBe("byHand");
      expect(gap(list(undefined, account(provider)), provider), `${provider} missing common`).toBe("byHand");
      expect(gap(list(10 * hour, account(provider, { fetchedAt: ago(5 * minute) })), provider), `${provider} own fresh`).toBeUndefined();
      expect(gap(list(0, account(provider, { fetchedAt: ago(16 * minute) })), provider), `${provider} own old`).toBe("byHand");
    }
  });

  it("refuses a whole account when any of its windows has reached its reset, including a window without a percentage", () => {
    const atReset = { ...five, resetsAt: new Date(now).toISOString() };
    expect(gap(list(0, account("claude", { windows: [atReset, week] })))).toBe("old");
    expect(gap(list(0, account("claude", { windows: [week, { id: "odd", resetsAt: ago(hour) }] })))).toBe("old");
    expect(gap(list(0, account("antigravity", { windows: [atReset, week] })), "antigravity")).toBe("byHand");
    const justBefore = { ...five, resetsAt: new Date(now + 1).toISOString() };
    expect(gap(list(0, account("claude", { windows: [justBefore, week] })))).toBeUndefined();
    expect(gap(list(0, account("claude", { windows: [week, { ...five, resetsAt: null }] })))).toBeUndefined();
  });

  it("lets a last good reading that Paseo shows as new count until its window resets in all four users", () => {
    const shown = list(10 * hour, account("claude"));
    expect(lowQuota(shown, "claude", 10, now)).toBe(5);
    expect(windowsWithQuota(shown, "claude", now)).toEqual(["five", "week"]);
    expect(quotaDue(shown, "claude", { remainingAtMost: 10 }, [], false, now)?.due).toEqual({ percentLeft: 5, resetsAt: now + 3 * hour });
    expect(lowQuota(shown, "claude", 10, now + 3 * hour)).toBeUndefined();
    expect(windowsWithQuota(shown, "claude", now + 3 * hour)).toBeUndefined();
    expect(quotaDue(shown, "claude", { remainingAtMost: 10 }, [], false, now + 3 * hour)).toBeUndefined();
    // The same rule reaches the backup's account, the return windows and the editor's readable list.
    const ownOld = list(0, account("claude", { fetchedAt: ago(16 * minute) }));
    expect(lowQuota(ownOld, "claude", 10, now)).toBeUndefined();
    expect(windowsWithQuota(ownOld, "claude", now)).toBeUndefined();
    expect(quotaDue(ownOld, "claude", { remainingAtMost: 10 }, [], false, now)).toBeUndefined();
    expect(readableQuotaProviders(ownOld, now)).toEqual([]);
    const manualFresh = list(10 * hour, account("custom", { fetchedAt: ago(minute) }));
    expect(lowQuota(manualFresh, "custom", 10, now)).toBe(5);
    expect(windowsWithQuota(manualFresh, "custom", now)).toEqual(["five", "week"]);
    expect(readableQuotaProviders(manualFresh, now)).toEqual(["custom"]);
    expect(quotaProvidersByHand(manualFresh)).toEqual(["custom"]);
  });

  it("reports no reading, duplicate answers or a failed account as no gap with no quota", () => {
    expect(quotaReading(undefined, "claude", now)).toEqual({ gap: "none" });
    for (const usage of [list(0), list(0, account("claude", { status: "error" })), list(0, account("claude"), account("claude")),
      list(0, account("claude", { windows: [{ id: "x" }] }))]) {
      expect(quotaReading(usage, "claude", now)).toEqual({ gap: "none" });
      expect(lowQuota(usage, "claude", 10, now)).toBeUndefined();
      expect(windowsWithQuota(usage, "claude", now)).toBeUndefined();
      expect(quotaDue(usage, "claude", { remainingAtMost: 10 }, [], false, now)).toBeUndefined();
    }
  });

  it("lists the accounts the editor can use now and the accounts that need a refresh by hand", () => {
    const oldCommon = list(hour, account("claude"), account("codex"), account("antigravity"), account("a-plugin", { status: "error" }));
    expect(readableQuotaProviders(oldCommon, now)).toEqual(["claude", "codex"]);
    expect(quotaProvidersByHand(oldCommon)).toEqual(["antigravity"]);
    const freshCommon = list(0, account("antigravity"), account("custom"));
    expect(readableQuotaProviders(freshCommon, now)).toEqual(["antigravity", "custom"]);
    expect(quotaProvidersByHand(freshCommon)).toEqual(["antigravity", "custom"]);
    const oldManual = list(16 * minute, account("antigravity"), account("custom"));
    expect(readableQuotaProviders(oldManual, now)).toEqual([]);
    expect(quotaProvidersByHand(oldManual)).toEqual(["antigravity", "custom"]);
  });

  it("answers the editor RPC with the same rule and manual list, and without byHand when usage is off", async () => {
    const usage = {
      fetchedAt: new Date(Date.now() - hour).toISOString(), providers: [
        { providerId: "claude", status: "available", windows: [{ id: "five", remainingPct: 5, resetsAt: new Date(Date.now() + hour).toISOString() }] },
        { providerId: "antigravity", status: "available", windows: [{ id: "g", remainingPct: 70, resetsAt: null }] },
      ],
    };
    const listUsage = vi.fn(async () => usage);
    const answer = await backupQuota({}, { paseo: { providers: { listUsage } } } as never);
    expect(listUsage).toHaveBeenCalledTimes(1);
    expect(answer).toEqual({ available: true, providers: ["claude"], byHand: ["antigravity"] });
    const off = await backupQuota({}, { paseo: { providers: { listUsage: async () => { throw new Error("Usage is off"); } } } } as never);
    expect(off).toEqual({ available: false, providers: [] });
    vi.useFakeTimers();
    try {
      const late = backupQuota({}, { paseo: { providers: { listUsage: () => new Promise(() => {}) } } } as never);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await late).toEqual({ available: false, providers: [] });
    } finally { vi.useRealTimers(); }
  });

  it("writes one warning line per gap change and forgets gaps at a stop", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(quotaGap("claude")).toBeUndefined();
    noteQuotaGap("claude", "none"); noteQuotaGap("claude", "none");
    expect([quotaGap("claude"), warn.mock.calls.length]).toEqual(["none", 1]);
    noteQuotaGap("claude", "old"); noteQuotaGap("claude", "old");
    expect([quotaGap("claude"), warn.mock.calls.length]).toEqual(["old", 2]);
    noteQuotaGap("codex", "byHand");
    expect([quotaGap("codex"), warn.mock.calls.length]).toEqual(["byHand", 3]);
    noteQuotaGap("claude", undefined);
    expect(quotaGap("claude")).toBeUndefined();
    forgetQuotaGaps();
    expect(quotaGap("codex")).toBeUndefined();
  });
});

describe("F13 needs-you row and messages", () => {
  it("adds quota as the last need and shows Swarm settings without Open chat when nothing else is wrong", () => {
    expect(needsOf({ status: "idle", error: null, quotaGap: "old" })).toEqual(["quota"]);
    expect(needsOf({ status: "error", error: "Gone", quotaGap: "byHand" })).toEqual(["error", "quota"]);
    expect(needsOf({ status: "idle", error: null, outage: {}, quotaGap: "none" })).toEqual(["outage", "quota"]);
    const member = { ...teamFixture().members[0]!, id: "a", name: "A", launchSnapshot: { provider: "claude", model: "opus" }, backup: { launch: { provider: "opencode", model: "flash" }, when: { quota: { remainingAtMost: 10 } } } };
    const opened: string[] = [];
    renderClient(<ShowNeedsYou members={[member as never]} states={[{ id: "a", agentId: "a-agent", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false, quotaGap: "old" } as never]}
      openSettings={() => opened.push("settings")} openChat={() => opened.push("chat")} />);
    expect(screen.getByText(translate("overview.quotaGap", { member: "A" }))).toBeDefined();
    expect(screen.getByText(translate("overview.quota.old", { provider: "claude" }))).toBeDefined();
    expect(screen.queryByText(en.research.constellation.openChat)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${translate("research.ui.openConfiguration")}`) }));
    expect(opened).toEqual(["settings"]);
  });

  it("keeps the other reason first and Open chat when something else is wrong beside the quota gap", () => {
    const member = { ...teamFixture().members[0]!, id: "a", name: "A", launchSnapshot: { provider: "claude", model: "opus" }, backup: { launch: { provider: "opencode", model: "flash" }, when: { quota: { remainingAtMost: 10 } } } };
    const opened: string[] = [];
    renderClient(<ShowNeedsYou members={[member as never]} states={[{ id: "a", agentId: "a-agent", status: "error", pending: false, error: "Gone", sessionSettings: null, settingsChanged: false, quotaGap: "byHand" } as never]}
      openSettings={() => opened.push("settings")} openChat={id => opened.push(`chat:${id}`)} />);
    const row = screen.getByTestId("needs-you-a");
    expect(row.textContent!.indexOf("Gone")).toBeLessThan(row.textContent!.indexOf(translate("overview.quota.byHand", { provider: "claude" })));
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${translate("research.constellation.openChat")}`) }));
    expect(opened).toEqual(["chat:a-agent"]);
  });

  it("accepts only the three gap values in the member state schema and keeps four-language texts with their placeholders", () => {
    const base = { id: "a", agentId: null, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false };
    for (const value of QUOTA_GAPS) expect(MemberStateSchema.safeParse({ ...base, quotaGap: value }).success, value).toBe(true);
    expect(MemberStateSchema.safeParse({ ...base, quotaGap: "stale" }).success).toBe(false);
    for (const resource of [en, ko, ja, zh]) {
      expect(resource.backup.quotaByHand).toContain("15");
      expect(resource.overview.quotaGap).toContain("{{member}}");
      for (const value of QUOTA_GAPS) expect(resource.overview.quota[value]).toContain("{{provider}}");
    }
    // The by-hand explanation also says that the plugin looks again after the member's next turn, in every language.
    for (const [resource, nextTurn] of [[en, "next turn"], [ko, "다음 턴"], [ja, "次のターン"], [zh, "下一个回合"]] as const) {
      expect(resource.overview.quota.byHand).toContain("15");
      expect(resource.overview.quota.byHand).toContain(nextTurn);
    }
  });
});

describe("F13 editor quota note", () => {
  function showQuota(quota: object) {
    mockPaseo.mockReturnValue({ providers: { subscribe: () => () => {}, snapshot: async () => ({ entries: [] }) } });
    mockRpc.mockReset().mockImplementation(async name => name === "research.backup.quota" ? quota : {});
    return renderEditor(<MemberBackupEditor value={{ launch: { provider: "other", model: "m" }, when: { quota: { remainingAtMost: 10 } } }}
      primary={{ provider: "test", model: "m", modeId: "ask" }} cwd="/project" issues={[]} onChange={() => {}} />);
  }
  it("shows the by-hand text for the primary's provider and not for another provider or an unreadable host", async () => {
    const other = showQuota({ available: true, providers: ["other"], byHand: ["other"] });
    expect(await screen.findByText(translate("backup.quotaUnavailable"))).toBeTruthy();
    expect(screen.queryByText(translate("backup.quotaByHand"))).toBeNull();
    other.unmount();
    const own = showQuota({ available: true, providers: [], byHand: ["test"] });
    expect(await screen.findByText(translate("backup.quotaByHand"))).toBeTruthy();
    expect(screen.queryByText(translate("backup.quotaUnavailable"))).toBeNull();
    own.unmount();
    const off = showQuota({ available: false, providers: [], byHand: ["test"] });
    expect(await screen.findByText(translate("backup.quotaUnknown"))).toBeTruthy();
    expect(screen.queryByText(translate("backup.quotaByHand"))).toBeNull();
  });
});
