// @vitest-environment jsdom
// Verifier tests for UI-S2 7.3: "Needs you" from the pure function through the row actions, compared with the
// faa3568 baseline for Try again and backup moves.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { SwarmDashboard } from "../client/dashboard/SwarmDashboard";
import { KernelPanelLink } from "../client/KernelNotice";
import { launchInUse } from "../client/MemberBackups";
import type { KitColors as TeamColors } from "../client/kit/theme";
import { BACKUP_MOVE_REFUSALS } from "../shared/research-rpc";
import { membersInNeed, needsOf } from "../shared/needs-you";
import { en } from "../shared/messages";

const dark: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const ids = ["lead", "alpha", "beta", "gamma"];
const launchSnapshot = { provider: "claude", model: "opus", modeId: "plan" };
const backupLaunch = { provider: "opencode", model: "flash", modeId: "plan" };
const backup = { launch: backupLaunch };
const outage = (more = {}) => ({ state: "unavailable", reason: "usage_limit", forMs: 0, ...more });
const state = (status: string, more = {}) => ({ status, error: null, ...more });

function swarm(states: Record<string, object> = {}, more: object = {}) {
  return {
    project: { id: "p", name: "Demo", root: "/project" }, workspace: "Demo swarm", file: ".agents/swarms/demo.yaml",
    team: { version: 2, id: "demo", goal: "", workspace: "Demo swarm", commonPromptFiles: [], orchestratorMemberId: "lead",
      roles: [{ id: "lead", name: "Lead", promptFiles: [] }, { id: "coder", name: "Coder", promptFiles: [] }],
      members: ids.map(id => ({ id, name: id.toUpperCase(), roleId: id === "lead" ? "lead" : "coder", launchSnapshot, backup })) },
    generatedMembers: [], teamIdEditable: false, profiles: [], bindings: {}, errors: [], identities: {},
    members: ids.map(id => ({ id, agentId: `${id}-agent`, status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false, ...states[id] })),
    ...more,
  };
}

let move: () => Promise<unknown>, release: () => Promise<unknown>, openAgent: ReturnType<typeof vi.fn>;
beforeEach(() => {
  openAgent = vi.fn();
  move = async () => ({ status: "confirmed" });
  release = async () => ({ released: true });
  mockRpc.mockReset().mockImplementation(async name => {
    if (name === "research.feed") return { teamId: "demo", messages: [], events: [] };
    if (name === "research.backup.move") return move();
    if (name === "research.member.release") return release();
    throw new Error(`Unexpected RPC: ${name}`);
  });
  mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: [] }) }, agents: {
    subscribe: () => () => {}, ref: () => ({ timeline: { refetch: async () => ({ entries: [], hasOlder: false }), subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) } }) } });
});

function View({ data, kernel = false }: { data: object; kernel?: boolean }) {
  const [tabState, setTabState] = useState<unknown>();
  const withKernel = kernel ? { ...data, kernel: { state: "connected", confirmedAt: 1 } } : data;
  return <KernelPanelLink.Provider value={() => {}}><SwarmDashboard workspaceId="wks" data={withKernel as never} theme={{ colors: dark } as never}
    layout={{ compact: false, platform: "web" } as never} navigation={{ openAgent } as never} tab={{ state: tabState, setTabState } as never}
    openConfiguration={() => {}} openShadow={() => {}} /></KernelPanelLink.Provider>;
}
let mounted: ReturnType<typeof renderClient> | undefined;
function show(data: object, kernel = false) {
  mounted?.unmount();
  const view = renderClient(<View data={data} kernel={kernel} />);
  mounted = view;
  return (next: object, nextKernel = kernel) => view.rerender(<View data={next} kernel={nextKernel} />);
}
const content = (el: unknown) => (el as { textContent: string }).textContent ?? "";
const followedBy = (first: unknown, second: unknown) => !!((first as { compareDocumentPosition(o: unknown): number }).compareDocumentPosition(second) & 4);

describe("UI-S2 7.3 pure reasons and rows", () => {
  it("decides every need reason with needsOf and leaves calm members and the first load alone", () => {
    for (const status of ["idle", "running", "initializing", "unread"]) expect(needsOf(state(status))).toEqual([]);
    expect(needsOf(undefined)).toEqual([]);
    expect(needsOf(state("error"))).toEqual(["error"]);
    expect(needsOf(state("idle", { error: "Broken" }))).toEqual(["error"]);
    expect(needsOf(state("question"))).toEqual(["asks"]);
    expect(needsOf(state("attention"))).toEqual(["attention"]);
    expect(needsOf(state("missing"))).toEqual(["missing"]);
    expect(needsOf(state("unavailable"))).toEqual(["unavailable"]);
    expect(needsOf(state("unavailable", { outage: {} }))).toEqual(["outage"]);
    expect(needsOf(state("error", { outage: {} }))).toEqual(["outage", "error"]);
    expect(needsOf(state("question", { outage: {} }), "asks")).toEqual(["outage", "asks", "move"]);
    expect(needsOf(state("idle", { onBackup: { since: "x", reason: "usage_limit" } }))).toEqual([]);
    expect(needsOf(state("idle", { onBackup: { since: "x", reason: "usage_limit", retryAfterMs: 1 } }))).toEqual([]);
    expect(needsOf(state("idle", { onBackup: { since: "x", reason: "usage_limit", retryAfterMs: 0 } }))).toEqual(["primary"]);
    for (const move of ["asks", "refused", "failed", "unhandled"] as const) expect(needsOf(state("idle"), move)).toEqual(["move"]);
    expect(needsOf(state("idle"), "running")).toEqual([]);
    expect(needsOf(undefined, "running")).toEqual([]);
  });

  it("gives each member one row in definition order, including combined reasons", () => {
    const states = new Map([["a", state("idle")], ["b", state("question", { outage: outage() })], ["c", state("error")], ["d", state("idle")]]);
    const rows = membersInNeed(["c", "a", "b", "d"].map(id => ({ id })), states, id => id === "d" ? "refused" : undefined);
    expect(rows.map(({ member, needs }) => [member.id, needs])).toEqual([["c", ["error"]], ["b", ["outage", "asks"]], ["d", ["move"]]]);
  });

  it("shows nobody as missing during the first load (team known, member states still empty)", () => {
    show(swarm({}, { members: [] }));
    expect(screen.queryByTestId("needs-you")).toBeNull();
    expect(screen.queryByText(/needs? you$/)).toBeNull();
    expect(screen.queryByText(en.overview.missing.replace("{{member}}", "ALPHA"))).toBeNull();
  });

  it("uses one list for the header count, rows, order and map marks", async () => {
    show(swarm({ gamma: { status: "question" }, alpha: { status: "unavailable", outage: outage() }, lead: { status: "running" }, beta: { status: "unread" } }));
    expect(screen.getByTestId("needs-you")).toBeDefined();
    const rows = screen.getAllByTestId(/^needs-you-/).map(el => (el as unknown as { getAttribute(n: string): string }).getAttribute("data-testid"));
    expect(rows).toEqual(["needs-you-alpha", "needs-you-gamma"]);
    expect(screen.getByText("2 need you")).toBeDefined();
    expect(screen.getByText(/1 of 4 members are working/)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: en.overview.openMap }));
    await screen.findByTestId("constellation-viewport");
    expect(screen.getAllByTestId(/^constellation-needs-you-/).map(el => (el as unknown as { getAttribute(n: string): string }).getAttribute("data-testid")).sort())
      .toEqual(["constellation-needs-you-alpha", "constellation-needs-you-gamma"]);
  });

  it("does not make a pending move a reason to need the user", async () => {
    let resolveMove: (value: unknown) => void = () => {};
    move = () => new Promise(resolve => { resolveMove = resolve; });
    show(swarm({ alpha: { onBackup: { since: "2026-12-14T02:00:00.000Z", reason: "usage_limit", retryAfterMs: 60_000 } } }));
    fireEvent.click(screen.getByTestId("member-card-alpha"));
    const dialog = await screen.findByTestId("member-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Switch back: ALPHA" }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.backup.move", expect.anything()));
    // The request is in flight. Nobody needs the user yet (spec 7.3 lists a question, refusal or unhandled answer, not a move in flight).
    expect(screen.queryByTestId("needs-you")).toBeNull();
    expect(screen.queryByText(/needs? you$/)).toBeNull();
    resolveMove({ status: "confirm", provider: "claude", reason: "usage_limit" });
    await waitFor(() => expect(screen.getByTestId("needs-you-alpha")).toBeDefined());
  });

  it("keeps the row of a member with another reason while a move runs, with the switch disabled", async () => {
    move = () => new Promise(() => {});
    show(swarm({ alpha: { status: "unavailable", outage: outage() } }));
    expect(screen.getAllByTestId(/^needs-you-/)).toHaveLength(1);
    expect(screen.getByText("1 needs you")).toBeDefined();
    fireEvent.click(within(screen.getByTestId("needs-you-alpha")).getByRole("button", { name: "Switch to backup: ALPHA" }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.backup.move", expect.anything()));
    expect(screen.getAllByTestId(/^needs-you-/)).toHaveLength(1);
    expect(screen.getByText("1 needs you")).toBeDefined();
    expect((within(screen.getByTestId("needs-you-alpha")).getByRole("button", { name: "Switch to backup: ALPHA" }) as unknown as { getAttribute(n: string): string }).getAttribute("aria-disabled")).toBe("true");
  });

  it("gives a member one row for outage + backup + move question, and puts the answer below its buttons", async () => {
    move = async () => ({ status: "confirm", provider: "opencode", reason: "usage_limit" });
    show(swarm({ alpha: { status: "unavailable", outage: outage() } }));
    const row = within(screen.getByTestId("needs-you-alpha"));
    expect(screen.getAllByTestId(/^needs-you-/)).toHaveLength(1);
    expect(row.getByRole("button", { name: "Try again: ALPHA" })).toBeDefined();
    expect(row.getByRole("button", { name: "Switch to backup: ALPHA" })).toBeDefined();
    fireEvent.click(row.getByRole("button", { name: "Switch to backup: ALPHA" }));
    const answer = await row.findByText(/opencode cannot work now/);
    expect(followedBy(row.getByRole("button", { name: "Try again: ALPHA" }), answer)).toBe(true);
    expect(followedBy(row.getByRole("button", { name: "Switch to backup: ALPHA" }), answer)).toBe(true);
    expect(screen.getAllByTestId(/^needs-you-/)).toHaveLength(1);
  });
});

describe("UI-S2 7.3 Try again and backup moves against the faa3568 baseline", () => {
  it("Try again follows the old conditions, exact release request, pending disable and hints", async () => {
    let resolveRelease: (value: unknown) => void = () => {};
    release = () => new Promise(resolve => { resolveRelease = resolve; });
    const update = show(swarm({ alpha: { status: "unavailable", outage: outage({ retryAfterMs: 130 * 60_000 }) } }));
    const row = within(screen.getByTestId("needs-you-alpha"));
    expect(content(screen.getByTestId("needs-you-alpha"))).toContain(translate("outage.cannotWork", { member: "ALPHA", reason: en.outage.reason.usage_limit }));
    expect(content(screen.getByTestId("needs-you-alpha"))).toContain("in about 2 h 10 min");
    const tryAgain = row.getByRole("button", { name: "Try again: ALPHA" });
    fireEvent.click(tryAgain);
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.member.release", { workspaceId: "wks", memberId: "alpha" }));
    expect((tryAgain as unknown as { getAttribute(n: string): string }).getAttribute("aria-disabled") ?? (tryAgain as unknown as { disabled?: boolean }).disabled).toBeTruthy();
    resolveRelease({ released: true });

    show(swarm({ alpha: { status: "unavailable", outage: outage({ reason: "content_refused" }) } }));
    const row2 = within(screen.getByTestId("needs-you-alpha"));
    fireEvent.click(row2.getByRole("button", { name: translate("info.more", { label: en.outage.tryAgain }) }));
    expect(await screen.findByText(en.outage.tryAgainMessage)).toBeDefined();

    show(swarm({ alpha: { status: "unavailable", outage: outage({ reason: "usage_limit" }) } }));
    const row3 = within(screen.getByTestId("needs-you-alpha"));
    fireEvent.click(row3.getByRole("button", { name: translate("info.more", { label: en.outage.tryAgain }) }));
    expect(await screen.findByText(en.outage.tryAgainHint)).toBeDefined();

    show(swarm({ alpha: { status: "probing", outage: outage({ state: "probing", reason: "network" }) } }));
    expect(within(screen.getByTestId("needs-you-alpha")).queryByRole("button", { name: /^Try again/ })).toBeNull();

    show(swarm({ alpha: { status: "probing", outage: outage({ state: "probing", reason: "unknown", canContinue: true }) } }));
    expect(within(screen.getByTestId("needs-you-alpha")).getByRole("button", { name: "Try again: ALPHA" })).toBeDefined();

    show(swarm({ alpha: { status: "unavailable", outage: outage({ reason: "network", lastKnown: true }) } }));
    expect(within(screen.getByTestId("needs-you-alpha")).queryByRole("button", { name: /^Try again/ })).toBeNull();
  });

  it("shows the member's outage waiting count, refusal, last known state and damaged-file notice", () => {
    show(swarm({ alpha: { status: "unavailable", outage: outage({ reason: "network", waiting: 2 }) },
      beta: { status: "unavailable", outage: outage({ reason: "network", lastKnown: true, waiting: 0 }) },
      gamma: { status: "unavailable", outage: outage({ reason: "content_refused", refusal: "Refused by check." }) } }, { unreadableOutages: "/home/x/file.json" }));
    expect(content(screen.getByTestId("needs-you-alpha"))).toContain(translate("outage.waiting", { count: 2 }));
    expect(content(screen.getByTestId("needs-you-beta"))).not.toContain(translate("outage.waiting", { count: 0 }));
    expect(content(screen.getByTestId("needs-you-beta"))).toContain(en.outage.lastKnown);
    expect(content(screen.getByTestId("needs-you-gamma"))).toContain(translate("outage.refused", { error: "Refused by check." }));
    expect(screen.getByText(translate("outage.unreadable", { path: "/home/x/file.json" }))).toBeDefined();
    expect(within(screen.getByTestId("needs-you-beta")).queryByRole("button", { name: /^Try again/ })).toBeNull();
  });

  it("moves to backup with the visible session and launch and shows unhandled messages", async () => {
    move = async () => ({ status: "moved", agentId: "new", continued: true, unhandled: 2 });
    show(swarm({ alpha: { status: "unavailable", outage: outage() } }));
    const row = within(screen.getByTestId("needs-you-alpha"));
    expect(content(screen.getByTestId("needs-you-alpha"))).toContain(translate("backup.available", { launch: "opencode / flash · plan" }));
    fireEvent.click(row.getByRole("button", { name: "Switch to backup: ALPHA" }));
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.backup.move", {
      workspaceId: "wks", memberId: "alpha", to: "backup", agentId: "alpha-agent", launch: backupLaunch,
    }));
    await waitFor(() => expect(content(screen.getByTestId("needs-you-alpha"))).toContain(translate("backup.unhandled", { count: 2 })));
    fireEvent.click(within(screen.getByTestId("needs-you-alpha")).getByRole("button", { name: /Dismiss/ }));
    await waitFor(() => expect(content(screen.getByTestId("needs-you-alpha"))).not.toContain(translate("backup.unhandled", { count: 2 })));
  });

  it("asks before switching back, sends confirmed only on Confirm, and sends nothing more after Cancel", async () => {
    mockRpc.mockReset().mockImplementation(async name => {
      if (name === "research.feed") return { teamId: "demo", messages: [], events: [] };
      if (name === "research.backup.move") return move();
      throw new Error(`Unexpected RPC: ${name}`);
    });
    move = async () => ({ status: "confirm", provider: "claude", reason: "usage_limit", retryAfterMs: 130 * 60_000 });
    const ready = { onBackup: { since: "2026-12-14T02:00:00.000Z", reason: "usage_limit", retryAfterMs: 0 } };
    show(swarm({ alpha: ready }));
    expect(within(screen.getByTestId("needs-you-alpha")).getByText(/can go back to its primary launch/)).toBeDefined();
    expect(content(screen.getByTestId("needs-you-alpha"))).toContain("On backup: opencode / flash · plan");
    fireEvent.click(within(screen.getByTestId("needs-you-alpha")).getByRole("button", { name: "Switch back: ALPHA" }));
    await waitFor(() => expect(screen.getByText(new RegExp(translate("backup.confirmOut", { provider: "claude", reason: en.outage.reason.usage_limit }).replace(".", "\\.")))).toBeDefined());
    expect(mockRpc.mock.calls.filter(([name]) => name === "research.backup.move")).toHaveLength(1);
    expect(mockRpc).toHaveBeenLastCalledWith("research.backup.move", {
      workspaceId: "wks", memberId: "alpha", to: "primary", agentId: "alpha-agent", launch: launchSnapshot,
    });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(en.backup.confirm) }));
    await waitFor(() => expect(mockRpc).toHaveBeenLastCalledWith("research.backup.move", {
      workspaceId: "wks", memberId: "alpha", to: "primary", agentId: "alpha-agent", launch: launchSnapshot, confirmed: true,
    }));

    mockRpc.mockReset().mockImplementation(async name => {
      if (name === "research.feed") return { teamId: "demo", messages: [], events: [] };
      if (name === "research.backup.move") return { status: "confirm", provider: "opencode", percentLeft: 4 };
      throw new Error(`Unexpected RPC: ${name}`);
    });
    show(swarm({ alpha: { status: "unavailable", outage: outage() } }));
    const row = within(screen.getByTestId("needs-you-alpha"));
    fireEvent.click(row.getByRole("button", { name: "Switch to backup: ALPHA" }));
    await waitFor(() => expect(content(screen.getByTestId("needs-you-alpha"))).toContain("opencode has 4% of its quota left."));
    fireEvent.click(within(screen.getByTestId("needs-you-alpha")).getByRole("button", { name: /Cancel/i }));
    await waitFor(() => expect(screen.queryByText(/4% of its quota/)).toBeNull());
    expect(mockRpc.mock.calls.filter(([name]) => name === "research.backup.move")).toHaveLength(1);
  });

  it.each(BACKUP_MOVE_REFUSALS.map(reason => [reason] as const))("shows the refusal %s and its Dismiss", async reason => {
    move = async () => ({ status: "refused", reason });
    show(swarm({ alpha: { status: "unavailable", outage: outage() } }));
    fireEvent.click(within(screen.getByTestId("needs-you-alpha")).getByRole("button", { name: "Switch to backup: ALPHA" }));
    await waitFor(() => expect(content(screen.getByTestId("needs-you-alpha"))).toContain(translate(`backup.refusal.${reason}`)));
    fireEvent.click(within(screen.getByTestId("needs-you-alpha")).getByRole("button", { name: /Dismiss/ }));
    await waitFor(() => expect(content(screen.getByTestId("needs-you-alpha"))).not.toContain(translate(`backup.refusal.${reason}`)));
  });

  it("keeps moving, kernel, conditions and asked-primary rules; no move under kernel or while moving", async () => {
    const when = { failure: { usageLimitOver: "2h" } };
    const withWhen = (stateOverride: object) => {
      const data = swarm({ alpha: stateOverride });
      (data.team.members.find(member => member.id === "alpha") as { backup: { launch?: object; when?: object } }).backup = { launch: backupLaunch, when };
      return data;
    };
    const first = renderClient(<View data={withWhen({ status: "unavailable", outage: outage({ asked: true }) })} />);
    expect(screen.getByText(en.backup.askedPrimary)).toBeDefined();
    first.unmount();
    const view = renderClient(<View data={withWhen({ status: "unavailable", outage: outage() })} kernel />);
    expect(content(screen.getByTestId("needs-you-alpha"))).toContain(en.backup.refusal.kernel);
    expect(within(screen.getByTestId("needs-you-alpha")).queryByRole("button", { name: /^Switch / })).toBeNull();
    view.unmount();

    show(swarm({ alpha: { status: "unavailable", outage: outage(), moving: "backup" } }));
    expect(content(screen.getByTestId("needs-you-alpha"))).toContain(en.backup.moving);
    expect(within(screen.getByTestId("needs-you-alpha")).queryByRole("button", { name: /^Switch / })).toBeNull();

    show(swarm({ alpha: { status: "unavailable", outage: outage(), conditionsNotApplied: true } }));
    expect(content(screen.getByTestId("needs-you-alpha"))).toContain(en.backup.notApplied);
    expect((within(screen.getByTestId("needs-you-alpha")).getByText(en.backup.notApplied) as unknown as { style: { color: string } }).style.color).not.toBe("rgb(170, 170, 170)");

    // askedPrimary only when the plugin would switch by itself otherwise.
    show(swarm({ alpha: { status: "unavailable", outage: outage({ asked: true }), onBackup: { since: "2026-12-14T02:00:00.000Z" } } }));
    expect(screen.queryByText(en.backup.askedPrimary)).toBeNull();
  });

  it("says why a stopped member with no backup has no Switch button and offers Open chat instead when it can go on", async () => {
    const noBackup = swarm({ alpha: { status: "unavailable", outage: outage() } });
    delete (noBackup.team.members.find(member => member.id === "alpha") as { backup?: unknown }).backup;
    show(noBackup);
    const row = within(screen.getByTestId("needs-you-alpha"));
    expect(row.queryByRole("button", { name: /^Switch/ })).toBeNull();
    expect(row.getByRole("button", { name: "Try again: ALPHA" })).toBeDefined();
    // Without Try again or a backup (last known), a stopped member with an agent has Open chat.
    const lastKnownNoBackup = swarm({ alpha: { status: "unavailable", outage: outage({ lastKnown: true }) } });
    delete (lastKnownNoBackup.team.members.find(member => member.id === "alpha") as { backup?: unknown }).backup;
    show(lastKnownNoBackup);
    const row2 = within(screen.getByTestId("needs-you-alpha"));
    fireEvent.click(row2.getByRole("button", { name: "Open chat: ALPHA" }));
    expect(openAgent).toHaveBeenCalledWith({ agentId: "alpha-agent" });
  });

  it("keeps launchInUse behavior for primary, backup and a removed backup", () => {
    const member = { launchSnapshot, backup };
    expect(launchInUse(member, { onBackup: { since: "x" } } as never)).toMatchObject({ provider: "opencode" });
    expect(launchInUse(member, {} as never)).toMatchObject({ provider: "claude" });
    expect(launchInUse({ launchSnapshot }, { onBackup: { since: "x" } } as never)).toMatchObject({ provider: "claude" });
  });
});
