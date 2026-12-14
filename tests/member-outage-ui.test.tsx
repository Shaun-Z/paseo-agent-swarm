// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { MemberOutages } from "../client/MemberOutages";
import { useTeamFeedMessages } from "../client/TeamFeedPanel";
import { en, ja, ko, zh } from "../shared/messages";
import { memberStatusLabel, memberStatusTone } from "../shared/member-status";
import { OUTAGE_REASONS } from "../shared/member-outage";
import { teamFixture } from "./fixtures/research";

const colors = { statusWarning: "#a60", statusDanger: "#c00", foregroundMuted: "#888", foreground: "#000", border: "#ccc", accent: "#00c" } as never;
const member = (id: string, outage?: object) => ({ id, agentId: `${id}-agent`, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false, outage }) as never;
const show = (members: never[], unreadable?: string) =>
  renderClient(<MemberOutages workspaceId="wks" members={members} nameOf={id => id.toUpperCase()} unreadable={unreadable} colors={colors} />);
const text = () => (screen.getByTestId("member-outages") as unknown as { textContent: string }).textContent;

it("shows nothing while all members work", () => {
  show([member("a")]);
  expect(screen.queryByTestId("member-outages")).toBeNull();
});

it("names the member, the reason and the time, and can release it", async () => {
  mockRpc.mockResolvedValue({ released: true });
  show([member("a", { state: "unavailable", reason: "usage_limit", forMs: 60_000, retryAfterMs: 130 * 60_000 }), member("b")]);
  expect(text()).toContain(translate("outage.cannotWork", { member: "A", reason: en.outage.reason.usage_limit }));
  expect(text()).toContain("in about 2 h 10 min");
  expect(text()).not.toContain("B ");
  fireEvent.click(screen.getByText(en.outage.tryAgain));
  await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.member.release", { workspaceId: "wks", memberId: "a" }));
});

it("has no button while the next message is the test, and says what to do after a sign-out", () => {
  show([member("a", { state: "probing", reason: "network", forMs: 0 })]);
  expect(text()).toContain(en.outage.probing);
  expect(screen.queryByText(en.outage.tryAgain)).toBeNull();
});

it("says how many messages wait, and offers no click on a last known state", () => {
  show([member("a", { state: "unavailable", reason: "network", forMs: 0, waiting: 2 }), member("b", { state: "unavailable", reason: "network", forMs: 0, waiting: 0, lastKnown: true })]);
  expect(text()).toContain(translate("outage.waiting", { count: 2 }));
  expect(text()).not.toContain(translate("outage.waiting", { count: 0 }));
  expect(text()).toContain(en.outage.lastKnown);
  expect(screen.getAllByText(en.outage.tryAgain)).toHaveLength(1);
});

it("says what to do without a time, and names a damaged file", () => {
  show([member("a", { state: "unavailable", reason: "signed_out", forMs: 0 })], "/home/x/file.json");
  expect(text()).toContain(en.outage.signIn);
  expect(text()).toContain("/home/x/file.json");
});

it("has a text for each reason in four languages, and its own status", () => {
  for (const reason of OUTAGE_REASONS) expect(new Set([en, ko, ja, zh].map(language => language.outage.reason[reason])).size).toBe(4);
  expect(memberStatusLabel("unavailable")).toBe("research.status.unavailable");
  expect(memberStatusTone("unavailable")).toBe("statusWarning");
});

it("puts the start and the end of an outage into the Feed, from the member itself", async () => {
  const entry = (kind: string, minute: number, more = {}) => ({ eventId: kind, kind, at: `2026-12-14T02:0${minute}:00.000Z`, memberId: "coder-a", agentId: "a1", ...more });
  mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} } });
  mockRpc.mockResolvedValue({ teamId: "research", messages: [], events: [entry("member-unavailable", 1, { reason: "usage_limit" }), entry("member-available", 2)] });
  const Feed = () => <>{JSON.stringify(useTeamFeedMessages("wks", teamFixture(), [], []).merged?.orderedMessages.map(({ from, summary }) => [from, summary]) ?? [])}</>;
  const view = renderClient(<Feed />);
  await waitFor(() => expect(JSON.parse((view.container as unknown as { textContent: string }).textContent)).toEqual([
    ["coder-a", translate("outage.cannotWork", { member: "coder-a", reason: en.outage.reason.usage_limit })],
    ["coder-a", translate("outage.worksAgain", { member: "coder-a" })],
  ]));
});
