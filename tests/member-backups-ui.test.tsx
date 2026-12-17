// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { ShowNeedsYou } from "./helpers/dashboard";
import { launchInUse } from "../client/MemberBackups";
import { useTeamFeedMessages } from "../client/TeamFeedPanel";
import { en, ja, ko, zh } from "../shared/messages";
import { BACKUP_MOVE_REFUSALS } from "../shared/research-rpc";
import { teamFixture } from "./fixtures/research";

const [first] = teamFixture().members;
const launchSnapshot = { provider: "claude", model: "opus", modeId: "plan" };
const member = (id: string, backup = true) => ({ ...first!, id, launchSnapshot, ...(backup && { backup: { launch: { ...launchSnapshot, provider: "opencode", model: "flash" } } }) });
const out = { state: "unavailable", reason: "usage_limit", forMs: 0 };
const show = (id: string, state: object, { kernel = false, backup = true, when, ...open }: { kernel?: boolean; backup?: boolean; when?: object; openChat?(agentId: string): void; openSettings?(): void } = {}) =>
  renderClient(<ShowNeedsYou {...open} members={[when ? { ...member(id), backup: { ...member(id).backup!, when } } : member(id, backup)] as never} kernel={kernel}
    states={[{ id, agentId: `${id}-agent`, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false, ...state } as never]} />);
// A member that can go on shows its backup in the member dialog, not in "Needs you".
const text = () => ((screen.queryByTestId("needs-you") ?? screen.getByTestId("member-backup-a")) as unknown as { textContent: string }).textContent;
beforeEach(() => { mockRpc.mockReset(); });

it("shows nothing for a member that works on its primary, or has no backup", () => {
  const { unmount } = show("a", {});
  expect(screen.queryByTestId("needs-you")).toBeNull();
  unmount();
  show("a", { outage: out }, { backup: false });
  expect(text()).not.toContain("Backup");
  expect(screen.queryByText(en.backup.switch)).toBeNull();
});

it("moves a stopped member with the session that the user sees", async () => {
  mockRpc.mockResolvedValue({ status: "moved", agentId: "new", continued: true, unhandled: 2 });
  show("a", { outage: out });
  expect(text()).toContain(translate("backup.available", { launch: "opencode / flash · plan" }));
  fireEvent.click(screen.getByText(en.backup.switch));
  await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.backup.move", { workspaceId: "wks", memberId: "a", to: "backup", agentId: "a-agent", launch: member("a").backup!.launch }));
  await waitFor(() => expect(text()).toContain(translate("backup.unhandled", { count: 2 })));
});

it("names the backup, says when the primary should work, and asks before a return that may fail", async () => {
  mockRpc.mockResolvedValueOnce({ status: "confirm", provider: "claude", reason: "usage_limit", retryAfterMs: 130 * 60_000 }).mockResolvedValue({ status: "moved", agentId: "new", continued: false });
  show("a", { onBackup: { since: "2026-12-14T02:00:00.000Z", reason: "usage_limit", retryAfterMs: 130 * 60_000 } });
  expect(text()).toContain("On backup: opencode / flash · plan");
  expect(text()).toContain("in about 2 h 10 min");
  fireEvent.click(screen.getByText(en.backup.back));
  await waitFor(() => expect(text()).toContain(translate("backup.confirmOut", { provider: "claude", reason: en.outage.reason.usage_limit })));
  expect(mockRpc).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText(en.backup.confirm));
  await waitFor(() => expect(mockRpc).toHaveBeenLastCalledWith("research.backup.move", { workspaceId: "wks", memberId: "a", to: "primary", agentId: "a-agent", launch: launchSnapshot, confirmed: true }));
});

it("does nothing more after Cancel", async () => {
  mockRpc.mockResolvedValue({ status: "confirm", provider: "opencode", percentLeft: 4 });
  show("a", { outage: out });
  fireEvent.click(screen.getByText(en.backup.switch));
  await waitFor(() => expect(text()).toContain("opencode has 4% of its quota left."));
  fireEvent.click(screen.getByText(en.review.cancel));
  await waitFor(() => expect(screen.queryByText(en.backup.confirm)).toBeNull());
  expect(mockRpc).toHaveBeenCalledTimes(1);
});

it.each([
  [{ reason: "usage_limit", retryAfterMs: 0 }, en.backup.primaryReady],
  [{ retryAfterMs: 0 }, en.backup.primaryReady],
  [{ retryAfterMs: 130 * 60_000 }, translate("backup.primaryQuota", { duration: "2 h 10 min" })],
  [{ reason: "signed_out" }, translate("backup.primaryCheck", { reason: en.outage.reason.signed_out })],
  [{ reason: "network" }, translate("backup.primaryUnknown", { reason: en.outage.reason.network })],
])("describes the primary: %j", (onBackup, expected) => {
  show("a", { onBackup: { since: "2026-12-14T02:00:00.000Z", ...onBackup } });
  expect(text()).toContain(expected);
});

it("says why nothing switches after a click on Try again, only if it would switch otherwise", () => {
  const when = { failure: { usageLimitOver: "2h" } }, said = (state: object, reason = "usage_limit", extra = {}) => {
    const { unmount } = show("a", { outage: { ...out, reason, asked: true }, ...state }, { when, ...extra });
    const found = text().includes(en.backup.askedPrimary);
    unmount();
    return found;
  };
  expect(said({})).toBe(true);
  expect([said({ outage: out }), said({}, "signed_out"), said({}, "usage_limit", { when: undefined }), said({ conditionsNotApplied: true }), said({}, "usage_limit", { kernel: true }),
    said({ onBackup: { since: "2026-12-14T02:00:00.000Z" } })]).toEqual([false, false, false, false, false, false]);
});

it("has no button during a move and under the kernel", () => {
  const { unmount } = show("a", { moving: "backup" });
  expect(text()).toContain(en.backup.moving);
  expect(screen.queryByText(en.backup.switch)).toBeNull();
  unmount();
  show("a", { outage: out }, { kernel: true });
  expect(text()).toContain(en.backup.refusal.kernel);
  expect(screen.queryByText(en.backup.switch)).toBeNull();
});

it("explains each refusal in four languages", async () => {
  for (const reason of BACKUP_MOVE_REFUSALS) expect(new Set([en, ko, ja, zh].map(language => language.backup.refusal[reason])).size).toBe(4);
  mockRpc.mockResolvedValue({ status: "refused", reason: "background" });
  show("a", { outage: out });
  fireEvent.click(screen.getByText(en.backup.switch));
  await waitFor(() => expect(text()).toContain(en.backup.refusal.background));
});

it("compares a session with the launch that it should have", () => {
  expect(launchInUse(member("a"), { onBackup: { since: "x" } } as never)).toMatchObject({ provider: "opencode" });
  expect(launchInUse(member("a"), {} as never)).toMatchObject({ provider: "claude" });
  // The backup was removed from the definition.
  expect(launchInUse(member("a", false), { onBackup: { since: "x" } } as never)).toMatchObject({ provider: "claude" });
});

it("puts both moves into the Feed, from the member itself", async () => {
  const entry = (to: string, minute: number, more = {}) => ({ eventId: to, kind: "member-moved", to, at: `2026-12-14T02:0${minute}:00.000Z`, memberId: "coder-a", agentId: "a1", ...more });
  mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} } });
  mockRpc.mockResolvedValue({ teamId: "research", messages: [], events: [entry("backup", 1, { reason: "usage_limit", unhandled: 1 }), entry("primary", 2),
    { ...entry("backup", 3, { automatic: true }), eventId: "c" }, { ...entry("", 4, { reason: "signed_out" }), kind: "backup-not-used", eventId: "d" },
    { ...entry("", 5, { percentLeft: 6 }), kind: "backup-not-used", eventId: "e" },
    { ...entry("", 6, { changed: true }), kind: "backup-not-used", eventId: "f" },
    { ...entry("backup", 7, { automatic: true, percentLeft: 8, window: "5-hour limit" }), eventId: "g" }] });
  const Feed = () => <>{JSON.stringify(useTeamFeedMessages("wks", teamFixture(), [], []).merged?.orderedMessages.map(({ from, summary }) => [from, summary]) ?? [])}</>;
  const view = renderClient(<Feed />);
  await waitFor(() => expect(JSON.parse((view.container as unknown as { textContent: string }).textContent)).toEqual([
    ["coder-a", [translate("backup.moved", { member: "coder-a" }), en.outage.reason.usage_limit, translate("backup.unhandled", { count: 1 })].join(" · ")],
    ["coder-a", translate("backup.returned", { member: "coder-a" })],
    ["coder-a", translate("backup.movedAutomatic", { member: "coder-a" })],
    ["coder-a", translate("backup.notUsed", { member: "coder-a", reason: en.outage.reason.signed_out })],
    ["coder-a", translate("backup.notUsedLow", { member: "coder-a", percent: 6 })],
    ["coder-a", translate("backup.notUsedChanged", { member: "coder-a" })],
    ["coder-a", `${translate("backup.movedAutomatic", { member: "coder-a" })} · ${translate("backup.quotaLeft", { percent: 8 })} (5-hour limit)`],
  ]));
});

it("says that conditions do nothing until they are applied", () => {
  show("a", { outage: out, conditionsNotApplied: true });
  expect(text()).toContain(en.backup.notApplied);
});

it("says why the quota condition does nothing, with a way to the settings and not to the conversation", async () => {
  const opened: string[] = [], options = { when: { quota: { remainingAtMost: 10 } }, openChat: () => opened.push("chat"), openSettings: () => opened.push("settings") };
  const chat = () => screen.queryByText(en.research.constellation.openChat);
  for (const quotaGap of ["none", "old", "byHand"] as const) {
    const { unmount } = show("a", { quotaGap }, options);
    expect(text()).toContain(translate("overview.quotaGap", { member: "A" }));
    expect(text()).toContain(translate(`overview.quota.${quotaGap}`, { provider: "claude" }));
    expect(chat()).toBeNull();
    fireEvent.click(screen.getByText(en.research.ui.openConfiguration));
    unmount();
  }
  expect(opened).toEqual(["settings", "settings", "settings"]);
  // What else is wrong with the member comes first, and brings its own way on.
  show("a", { quotaGap: "old", status: "error", error: "Gone" }, options);
  expect(text().indexOf("Gone")).toBeLessThan(text().indexOf(translate("overview.quota.old", { provider: "claude" })));
  expect(chat()).not.toBeNull();
});
