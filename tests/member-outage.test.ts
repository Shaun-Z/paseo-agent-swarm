import { describe, expect, it } from "vitest";
import { durationParts, errorFamily, outageAfterFailure, outageReason, outageView, probing, providerErrorSettings, sameLimit, textResetAt, usageResetAt, waitAfterFailure, type Outage } from "../shared/member-outage";
import { GeneratedFeedEventSchema } from "../shared/swarm-spawn";

const minute = 60_000, hour = 60 * minute;
const limit = "You've hit your 5-hour limit · resets 11:10pm (America/Phoenix) · out of usage credits";

describe("the reason of a failed turn", () => {
  it.each([
    ["claude", limit, "usage_limit"],
    ["claude", "You've hit your weekly limit · resets Dec 18, 3pm (America/Phoenix)", "usage_limit"],
    ["claude", "Not logged in · Please run /login", "signed_out"],
    ["claude", "API Error: Unable to connect to API. Check your internet connection", "network"],
    ["codex", "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.", "content_refused"],
    ["codex", "This request has been flagged for possible cybersecurity risk.", "content_refused"],
    ["codex", "You’ve hit your usage limit. Try again at 3:04 PM.", "usage_limit"],
    ["codex", "Selected model is at capacity. Please try a different model.", "overloaded"],
    ["codex", "stream disconnected before completion: idle timeout", "network"],
    ["codex", "Your access token could not be refreshed. Please log out and sign in again.", "signed_out"],
    ["opencode", "The operation timed out.", "network"],
    ["opencode", "connect ECONNREFUSED 127.0.0.1:4096", "runtime_lost"],
  ])("%s: %s", (provider, message, reason) => { expect(outageReason(provider, { message })).toBe(reason); });

  it.each([
    ["agy", "unavailable", "overloaded"], ["agy", "credits_exhausted", "usage_limit"], ["antigravity-cli", "agy_exit", "runtime_lost"],
    ["antigravity", "agy_launch_failed", "runtime_lost"], ["agy", "constructor", "unknown"],
  ])("%s with the code %s", (provider, code, reason) => { expect(outageReason(provider, { message: "x", code })).toBe(reason); });

  it.each([
    // Real, but nobody knows what it means.
    ["opencode", "error on getting pods for model kimi-k3-1-pro"],
    // The text of one provider says nothing about another one.
    ["pi", limit], ["constructor", limit], ["claude-work", limit],
    // Quoted text is not the message of the provider.
    ["claude", `I read the log: ${limit}`], ["codex", "The test printed: This content was flagged for possible cybersecurity risk."],
    ["claude", "You've hit your head on the limit"], ["claude", "unavailable"], ["codex", ""],
  ])("%s: %s is unknown", (provider, message) => { expect(outageReason(provider, { message })).toBe("unknown"); });
});

describe("the reset time", () => {
  const at = (iso: string) => Date.parse(iso);
  it("takes Claude's clock time in its zone, also after midnight UTC", () => {
    expect(textResetAt("claude", limit, at("2026-12-14T02:00:10Z"))).toBe(at("2026-12-14T06:10:00Z"));
    expect(textResetAt("claude", limit.replace("11:10pm", "12am"), at("2026-12-14T05:00:00Z"))).toBe(at("2026-12-14T07:00:00Z"));
    expect(textResetAt("claude", limit.replace("11:10pm", "12:20pm"), at("2026-12-14T17:00:00Z"))).toBe(at("2026-12-14T19:20:00Z"));
  });
  it("is right when the clock changes in between", () => {
    // New York goes from 2:00 to 3:00 at 07:00 UTC.
    const text = "You've hit your 5-hour limit · resets 4am (America/New_York)";
    expect(textResetAt("claude", text, at("2026-03-08T05:30:00Z"))).toBe(at("2026-03-08T08:00:00Z"));
  });
  it.each([
    ["more than the window away", limit, "2026-12-14T06:30:00Z"],
    ["no zone", "You've hit your 5-hour limit · resets 11:10pm", "2026-12-14T02:00:00Z"],
    ["an unknown zone", limit.replace("America/Phoenix", "Mars/Base"), "2026-12-14T02:00:00Z"],
    ["no window length", limit.replace("5-hour", "weekly"), "2026-12-14T02:00:00Z"],
    ["an impossible time", limit.replace("11:10pm", "13:10pm"), "2026-12-14T02:00:00Z"],
  ])("gives no time with %s", (_name, text, now) => { expect(textResetAt("claude", text, at(now))).toBeUndefined(); });
  it("does not read the time of another provider", () => { expect(textResetAt("codex", limit, at("2026-12-14T02:00:00Z"))).toBeUndefined(); });

  const now = at("2026-12-14T02:00:00Z");
  const usage = (windows: object[], more: object[] = []) => ({ providers: [{ providerId: "claude", status: "available", windows }, ...more] }) as never;
  const full = { usedPct: 100, resetsAt: "2026-12-14T06:10:00Z", durationSeconds: 5 * 3600 };
  it("takes the first full window", () => {
    const weekly = { remainingPct: 0, resetsAt: "2026-12-18T00:00:00Z", durationSeconds: 7 * 86400 };
    expect(usageResetAt(usage([weekly, full, { usedPct: 40, resetsAt: "2026-12-14T03:00:00Z" }]), "claude", now)).toBe(at("2026-12-14T06:10:00Z"));
  });
  it.each([
    ["an old reading", [{ ...full, usedPct: 97 }]], ["a reset that is over", [{ ...full, resetsAt: "2026-12-14T01:00:00Z" }]],
    ["a reset later than the window", [{ ...full, resetsAt: "2026-12-15T06:10:00Z" }]], ["no reset", [{ usedPct: 100 }]],
    ["a broken reset", [{ ...full, resetsAt: "soon" }]],
  ])("gives no time with %s", (_name, windows) => { expect(usageResetAt(usage(windows), "claude", now)).toBeUndefined(); });
  it("does not choose between two accounts, and does not use an unavailable one or another provider", () => {
    expect(usageResetAt(usage([full], [{ providerId: "claude", status: "available", windows: [] }]), "claude", now)).toBeUndefined();
    expect(usageResetAt({ providers: [{ providerId: "claude", status: "error", windows: [full] }] } as never, "claude", now)).toBeUndefined();
    expect(usageResetAt(usage([full]), "codex", now)).toBeUndefined();
  });
});

describe("the record", () => {
  const failure = (reportId: string, more: object = {}) =>
    ({ memberId: "coder", agentId: "a1", provider: "codex", reason: "unknown" as const, reportId, ...more });
  it("waits longer with each failure in a row", () => {
    const waits = (reason: Parameters<typeof waitAfterFailure>[0]) => [1, 2, 3, 4, 5, 9].map(count => (waitAfterFailure(reason, count) ?? -1) / minute);
    expect(waits("unknown")).toEqual([0, 1, 5, 15, 30, 30]);
    expect(waits("content_refused")).toEqual([0, 1, 5, 15, 30, 30]);
    for (const reason of ["overloaded", "network", "runtime_lost"] as const) expect(waits(reason)).toEqual([1, 5, 15, 30, 30, 30]);
    expect(waits("usage_limit")).toEqual([30, 30, 30, 30, 30, 30]);
    expect(waitAfterFailure("signed_out", 1)).toBeUndefined();
  });
  it("keeps one outage over several failures and ignores a repeated report", () => {
    const first = outageAfterFailure(undefined, failure("r1"), 1000);
    expect(first).toMatchObject({ state: "unavailable", since: 1000, nextTryAt: 1000, failures: 1, outageId: "r1" });
    expect(outageAfterFailure(first, failure("r1"), 2000)).toBe(first);
    expect(probing({ ...first, probe: { deliveryId: "d", at: 1 }, askReady: true }, "new")).toEqual(
      { memberId: "coder", agentId: "new", provider: "codex", reason: "unknown", reportId: "r1", outageId: "r1", state: "probing", since: 1000, failures: 1 });
    const second = outageAfterFailure({ ...probing(first), stoppedNotice: true, readyNotice: true }, failure("r2"), 5000);
    expect(second).toMatchObject({ state: "unavailable", since: 1000, nextTryAt: 5000 + minute, failures: 2, outageId: "r1", reportId: "r2",
      stoppedNotice: true, readyNotice: true });
  });
  it("adds a margin to the provider's time, and looks again without one", () => {
    const known = outageAfterFailure(undefined, failure("r1", { reason: "usage_limit", resetAt: 2 * hour }), 1000);
    expect(known).toMatchObject({ nextTryAt: 2 * hour + minute });
    expect(known).not.toHaveProperty("usageCheckAt");
    expect(known).toHaveProperty("resetAt", 2 * hour);
    expect(outageAfterFailure(undefined, failure("r1", { reason: "usage_limit" }), 0)).toMatchObject({ nextTryAt: 30 * minute, usageCheckAt: 6 * minute });
  });
  it("moves others that wait for the same limit, and nobody else", () => {
    const out = (memberId: string, more: object = {}): Outage => ({ memberId, agentId: memberId, provider: "claude", state: "unavailable", reason: "usage_limit",
      since: 0, failures: 1, outageId: memberId, reportId: memberId, resetAt: hour, nextTryAt: hour + minute, ...more });
    const before = probing(out("a")), failed = out("a", { resetAt: 3 * hour, nextTryAt: 3 * hour + minute });
    const moved = { state: "unavailable", resetAt: 3 * hour, nextTryAt: 3 * hour + minute };
    expect(sameLimit(out("b", { resetAt: hour + 9 * minute }), before, failed)).toMatchObject(moved);
    const ready = sameLimit({ ...probing(out("b")), askReady: true }, before, failed);
    expect(ready).toMatchObject(moved);
    expect(ready).not.toHaveProperty("askReady");
    for (const other of [out("a"), out("b", { provider: "codex" }), out("b", { reason: "network" }), out("b", { resetAt: 2 * hour }),
      out("b", { resetAt: undefined }), out("b", { probe: { deliveryId: "d", at: 1 } }), out("b", { nextTryAt: 4 * hour })]) {
      expect(sameLimit(other, before, failed), JSON.stringify(other)).toBeUndefined();
    }
    const unknown = { resetAt: undefined };
    expect(sameLimit(out("b", unknown), { ...before, ...unknown }, out("a", { ...unknown, nextTryAt: 9 * hour, usageCheckAt: 5 })))
      .toMatchObject({ nextTryAt: 9 * hour, usageCheckAt: 5 });
    expect(sameLimit(out("b"), { ...before, reason: "network" }, failed)).toBeUndefined();
  });
  it("shows durations, and none once the waiting time is over", () => {
    const outage: Outage = outageAfterFailure(undefined, failure("r1", { reason: "network" }), 1000);
    expect(outageView(outage, 21_000)).toEqual({ state: "unavailable", reason: "network", forMs: 20_000, retryAfterMs: 40_000 });
    expect(outageView(outage, 10 * minute)).toMatchObject({ retryAfterMs: 0 });
    expect(outageView(probing(outage), 21_000)).toEqual({ state: "probing", reason: "network", forMs: 20_000 });
    expect(outageView(outage, 0)).toMatchObject({ forMs: 0 });
  });
  it("rounds durations up", () => {
    expect(durationParts(0)).toEqual({ hours: 0, minutes: 1 });
    expect(durationParts(2 * hour + 1)).toEqual({ hours: 2, minutes: 1 });
    expect(durationParts(hour)).toEqual({ hours: 1, minutes: 0 });
  });
  it("has Feed entries without text of the provider", () => {
    const entry = { eventId: "e", at: "2026-12-14T02:00:00.000Z", memberId: "coder", agentId: "a1", kind: "member-unavailable", reason: "usage_limit" };
    expect(GeneratedFeedEventSchema.parse({ ...entry, message: limit })).toEqual(entry);
  });
});

describe("texts for a lost program and a refused key", () => {
  it("knows Paseo's text for the end of Codex's program, only at the start of the error", () => {
    for (const message of ["Codex app-server exited with code null and signal SIGKILL", "Codex app-server exited with code 1 and signal null\nthread main panicked",
      "Codex app-server exited", "Codex app-server exited\nlast words"]) expect(outageReason("codex", { message }), message).toBe("runtime_lost");
    for (const message of ["I saw: Codex app-server exited with code 1 and signal null", "Codex app-server exited with code 1 and signal null, says the log",
      "Codex app-server exited early", "Failed.\nCodex app-server exited"]) expect(outageReason("codex", { message }), message).toBe("unknown");
    expect(outageReason("claude", { message: "Codex app-server exited" })).toBe("unknown");
  });
  it("knows only the proven text of a refused key behind pi", () => {
    const seen = '401: {"message":"Authentication Fails, Your api key: **** is invalid (request_id: x)","type":"authentication_error","param":null,"code":"authentication_error"} (stopReason=error, model=deepseek/deepseek-flash)';
    expect(outageReason("pi", { message: seen })).toBe("signed_out");
    for (const message of [`It said ${seen}`, '401: {"message":"Something else"}', `OpenAI API error (401): ${seen.slice(5)}`, "Pi turn failed"]) expect(outageReason("pi", { message }), message).toBe("unknown");
    expect(outageReason(errorFamily("pi-trial", { sameAs: { "pi-trial": "pi" } }), { message: seen })).toBe("signed_out");
    expect(outageReason("pi-trial", { message: seen })).toBe("unknown");
  });
});

describe("a provider with its own name", () => {
  const settings = { sameAs: { "claude-work": "claude", claude: "codex", antigravity: "claude", "my-codex": "codex" } } as const;
  it("has the errors of the provider that the user chose, and a known ID always means itself", () => {
    expect(["claude-work", "my-codex", "claude", "antigravity", "other", "constructor"].map(provider => errorFamily(provider, settings)))
      .toEqual(["claude", "codex", "claude", "agy", "other", "constructor"]);
    expect(errorFamily("claude-work")).toBe("claude-work");
  });
  it("accepts only known families, and no settings as none", () => {
    expect(providerErrorSettings.schema.parse({})).toEqual({ sameAs: {} });
    expect(providerErrorSettings.schema.safeParse({ sameAs: { x: "gemini" } }).success).toBe(false);
  });
});
