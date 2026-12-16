// @vitest-environment jsdom
import { onlineManager } from "@tanstack/react-query";
import { readdir, readFile } from "node:fs/promises";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockCopyText, mockRpc, mockSettings, renderClient, translate } from "./helpers/render-client";
import { KernelPanel } from "../client/KernelPanel";
import { ConfirmReport } from "../client/shadow/Diagnostics";
import { InfoTipHost } from "../client/InfoTipHost";
import { KitProvider } from "../client/kit/theme";
import { KernelNotice, KernelPanelLink } from "../client/KernelNotice";
import { panelView, readableSize, reasonText, resultText, type PanelView } from "../client/kernel-texts";
import { behaviourDifferences, decisionRefusals, kernelStateRpc, switchRefusals, type DecisionItem, type KernelState, type SwitchCheck } from "../shared/kernel-rpc";
import { en } from "../shared/messages";

const p = (key: string, values?: Record<string, unknown>) => translate(`kernelPanel.${key}`, values);
const colors = new Proxy({}, { get: (_target, name) => `color-${String(name)}` });
const paseo: KernelState = { charge: "paseo", enrolled: true, missing: [], supported: true, reloads: [], decisions: { items: [] }, stranded: [] };
const inCharge: KernelState = { ...paseo, charge: "kernel", kernel: { answers: true, returned: false, confirmedAt: 5, waiting: 2, uncertain: 1, delivery: { state: "running", since: 4 } } };
const ready: SwitchCheck = { digest: "sha256:shown", reasons: [], waiting: [{ seq: 4, from: "lead", to: "dev", summary: "Wait for me" }],
  sessions: [{ memberId: "lead", agentId: "a1", provider: "claude", backgroundWork: 2 }, { memberId: "dev", agentId: "a2", provider: "codex" }] };
const run = (value: Partial<NonNullable<KernelState["run"]>>): KernelState["run"] => ({ to: "kernel", running: true, committed: false, ...value });
const silent = { answers: false, returned: false, confirmedAt: 5 };

const answers = new Map<string, unknown>();
const calls = (name: string) => mockRpc.mock.calls.filter(call => call[0] === name).map(call => call[1]);
const show = (state: KernelState, open: object = {}) => {
  answers.set("kernel.state", kernelStateRpc.output.parse(state));
  return renderClient(<KernelPanel {...{ workspaceId: "wks", theme: { colors }, layout: { compact: false }, ...open } as unknown as Parameters<typeof KernelPanel>[0]} />);
};
/** A question is a dialog, and its action has the name of the button that opened it. So an open dialog comes first. */
const button = (name: string) => {
  const dialog = screen.queryByRole("dialog"), inside = dialog && within(dialog as never).queryByRole("button", { name });
  return inside || screen.getByRole("button", { name });
};
const press = (name: string) => fireEvent.click(button(name));
/** What only looks or corrects something stands in the menu of the header. */
const openMenu = async () => { press(p("menu")); return screen.findByRole("menu"); };
/** An answer is shown a moment before its card takes the next click. */
const pressNext = async (name: string) => {
  await waitFor(() => expect((button(name) as unknown as { disabled?: boolean }).disabled).toBeFalsy());
  press(name);
};

beforeEach(() => {
  answers.clear();
  answers.set("kernel.check", ready);
  mockSettings.mockReset();
  mockRpc.mockImplementation(async name => {
    const found = answers.get(name);
    if (found === undefined) throw new Error(`Unexpected request ${name}.`);
    return typeof found === "function" ? found() : found;
  });
});

describe("the state, with at most one primary button", () => {
  const cases: [string, KernelState, SwitchCheck | undefined, Partial<PanelView>][] = [
    ["no settings", { ...paseo, missing: ["kernelHome"] }, undefined, { state: "missing", primary: "paths" }],
    ["another platform", { ...paseo, supported: false, missing: ["kernelHome"] }, undefined, { state: "refused", primary: undefined, secondary: [] }],
    ["no enrolment", { ...paseo, enrolled: false }, undefined, { state: "notEnrolled", primary: "shadow" }],
    ["no check yet", paseo, undefined, { state: "checking", primary: undefined }],
    ["ready", paseo, ready, { state: "ready", primary: "switch" }],
    ["a reason", paseo, { ...ready, reasons: [{ reason: "baseline_missing" }] }, { state: "refused", primary: "check" }],
    ["unreadable records", { ...paseo, charge: "closed", blocked: "fence_untrusted", run: run({ running: false }) }, undefined, { state: "blocked", primary: "check" }],
    ["just started", { ...paseo, run: run({}) }, undefined, { state: "checking", secondary: [] }],
    ["closing", { ...paseo, charge: "closed", run: run({ step: "closing" }) }, undefined, { state: "closing", secondary: ["cancel"] }],
    ["an approval for a switch", { ...paseo, charge: "closed", run: run({ step: "approving" }) }, undefined, { state: "approveSwitch", secondary: ["cancel"] }],
    ["an approval for a hand-back", { ...inCharge, run: run({ to: "native", step: "approving" }) }, undefined, { state: "approveHandback", secondary: ["cancel"] }],
    ["moving", { ...paseo, charge: "closed", run: run({ step: "moving" }) }, undefined, { state: "moving", secondary: ["cancel"] }],
    ["moving after the commit", { ...paseo, charge: "closed", run: run({ step: "moving", committed: true }) }, undefined, { state: "sent", secondary: [] }],
    ["draining", { ...paseo, charge: "closed", run: run({ to: "native", step: "draining", until: 9 }) }, undefined, { state: "draining", secondary: ["cancel"] }],
    ["finishing", { ...paseo, charge: "closed", run: run({ step: "finishing", committed: true }) }, undefined, { state: "finishing", secondary: [] }],
    ["cancelling a hand-back", { ...paseo, charge: "closed", run: run({ to: "native", step: "cancelling" }) }, undefined, { state: "cancellingHandback", secondary: [] }],
    ["reading the ledger", { ...paseo, charge: "closed", run: run({ to: "native", step: "reading", command: "swarm show" }) }, undefined, { state: "reading", secondary: ["cancel"] }],
    ["an interrupted switch", { ...paseo, charge: "closed", run: run({ running: false }) }, undefined, { state: "interrupted", primary: "continue", secondary: ["cancel"] }],
    ["an interrupted hand-back without a kernel", { ...paseo, charge: "closed", run: run({ to: "native", running: false }), decisions: { items: [], refusal: "kernel_unavailable" } }, undefined,
      { state: "interruptedHandback", primary: "continue", secondary: ["cancel", "commands", "paths"] }],
    ["an unknown begin", { ...paseo, charge: "closed", run: run({ running: false }), failed: "begin_unresolved" }, undefined, { state: "unresolved", primary: "continue", secondary: [] }],
    ["a committed switch", { ...paseo, charge: "closed", run: run({ running: false, committed: true }) }, undefined, { state: "committed", primary: "finishSwitch", secondary: [] }],
    ["a committed hand-back", { ...paseo, charge: "closed", run: run({ to: "native", running: false, committed: true }) }, undefined, { state: "committedHandback", primary: "finish" }],
    ["a kernel that is needed once", { ...paseo, charge: "closed", run: run({ running: false, committed: true }), failed: "kernel_required" }, undefined, { state: "kernelRequired", primary: "finish" }],
    ["the kernel in charge", inCharge, undefined, { state: "kernel", primary: "handBack", secondary: ["paths"] }],
    ["a silent kernel", { ...inCharge, kernel: silent, decisions: { items: [], refusal: "kernel_unavailable" } }, undefined, { state: "silent", primary: "commands", secondary: ["finish", "paths"] }],
    ["a kernel that refuses the token", { ...inCharge, kernel: silent, decisions: { items: [], refusal: "credential_rejected" } }, undefined, { state: "unreachable", primary: "check" }],
    ["a hand-back in the terminal", { ...inCharge, kernel: { answers: true, returned: true } }, undefined, { state: "returned", primary: "finish" }],
  ];
  it.each(cases)("%s", (_name, state, check, expected) => expect({ primary: undefined, ...panelView(state, check) }).toMatchObject(expected));

  it.each(cases)("renders %s with a text beside every button", async (_name, state, check, expected) => {
    answers.set("kernel.check", check ?? ready);
    if (!check && expected.state === "checking") answers.set("kernel.check", () => new Promise(() => {}));
    show(state, { openShadow: () => {} });
    const view = panelView(state, check);
    expect(await screen.findByText(p(`state.${view.state}`, { missing: p("setting.kernelHome"), time: state.run?.until ? new Date(state.run.until).toLocaleString() : "" }))).toBeDefined();
    const offered = [...view.primary ? [view.primary] : [], ...view.secondary].map(action => p(`button.${action !== "cancel" ? action : state.run?.to === "native" ? "cancelHandback" : "cancelSwitch"}`));
    const hidden = offered.filter(name => !screen.queryByRole("button", { name }));
    const menu = hidden.length ? await openMenu() : undefined;
    for (const name of hidden) expect(within(menu as never).getByRole("menuitem", { name: new RegExp(`^${name}`) })).toBeDefined();
    expect(mockRpc.mock.calls.every(([name]) => name === "kernel.state" || name === "kernel.check")).toBe(true);
  });
});

describe("texts for the server's reasons", () => {
  const reasons = en.kernelPanel.reason;
  it.each([...new Set([...switchRefusals, ...decisionRefusals])].filter(code => code !== "failed"))("knows %s", code =>
    expect(reasonText(code, reasons, true)).not.toBe("failed"));
  it("shows a general text for anything else, with the code", async () => {
    expect(reasonText("never_seen", reasons)).toBe("failed");
    expect(reasonText("constructor", reasons)).toBe("failed");
    show({ ...inCharge, failed: "never_seen" });
    expect(await screen.findByText(p("reason.failed"))).toBeDefined();
    expect(screen.getByText(p("code", { code: "never_seen" }))).toBeDefined();
  });
  it("names the recorded kernel folder after a check, and no empty one elsewhere", async () => {
    answers.set("kernel.check", { ...ready, reasons: [{ reason: "kernel_home_changed", home: "/old" }] });
    show({ ...paseo, decisions: { items: [], refusal: "kernel_home_changed" } });
    expect(await screen.findByText(p("reason.kernel_home_changed", { home: "/old" }))).toBeDefined();
    expect(screen.getByText(p("reason.kernel_home_other"))).toBeDefined();
  });
  it("never shows an empty list of members", () => {
    expect(reasonText("member_without_session", reasons)).toBe("changed_after_check");
    expect(reasonText("member_without_session", reasons, true)).toBe("member_without_session");
  });
  it("tells an approval that failed from a fault, and an early finish from a cancelled switch", () => {
    expect(resultText("failed", "kernel", reasons)).toBe("approval_failed");
    expect(resultText("not_committed", "native", reasons)).toBe("downgrade_required");
    expect(resultText("not_committed", "kernel", reasons)).toBe("interrupted");
  });
});

describe("the size of the kernel's records", () => {
  it.each([["Paseo", paseo], ["the kernel", inCharge], ["nobody", { ...paseo, charge: "closed", blocked: "fence_untrusted" } as KernelState]])("is shown while %s is in charge", async (_name, state) => {
    show({ ...state, ledgerBytes: 12_345_678 });
    expect(await screen.findByText(p("facts.ledger", { size: readableSize(12_345_678) }))).toBeDefined();
  });

  it("is left out if nobody can tell", async () => {
    show(inCharge);
    await screen.findByText(p("title"));
    expect(screen.queryByText(new RegExp(p("facts.ledger", { size: "SIZE" }).split("SIZE")[0]!))).toBeNull();
  });

  it("clears the previously shown size when the refreshed state has no size", async () => {
    const ledger = p("facts.ledger", { size: readableSize(12_345_678) });
    const { queryClient } = show({ ...paseo, ledgerBytes: 12_345_678 });
    expect(await screen.findByText(ledger)).toBeDefined();

    answers.set("kernel.state", paseo);
    await queryClient.refetchQueries({ queryKey: ["kernel-state", "wks"] });
    await waitFor(() => expect(screen.queryByText(ledger)).toBeNull());
    expect(screen.getByText(p("title"))).toBeDefined();
  });

  it("has a unit that fits", () => {
    const decimal = (value: number) => value.toLocaleString([], { maximumFractionDigits: 1 });
    expect([1, 4_096, 999_949, 999_950, 12_345_678, 3_200_000_000, 5e15].map(readableSize)).toEqual(
      ["1 KB", `${decimal(4.1)} KB`, `${decimal(999.9)} KB`, "1 MB", `${decimal(12.3)} MB`, `${decimal(3.2)} GB`, `${decimal(5000)} TB`]);
  });
});

describe("a switch", () => {
  it("asks once, names what the user agrees to, and sends the digest of exactly that", async () => {
    answers.set("kernel.start", { state: "started" });
    show(paseo);
    await screen.findByText(p("state.ready"));
    press(p("button.switch"));
    expect(calls("kernel.start")).toEqual([]);
    for (const item of behaviourDifferences) expect(screen.getByText(`• ${p(`difference.${item}`)}`)).toBeDefined();
    expect(screen.getByText(p("last.message", ready.waiting[0]))).toBeDefined();
    expect(screen.getByText(p("ask.background", { member: "lead", count: 2 }))).toBeDefined();
    expect(screen.getByText(p("ask.backgroundUnknown", { members: "dev" }))).toBeDefined();
    // What stays outside the kernel.
    const native = screen.getByText(p("ask.native")) as HTMLElement & { readonly nextElementSibling: HTMLElement | null };
    expect(native.nextElementSibling).toBe(screen.getByText(p("ask.composer")));
    press(p("button.switch"));
    await waitFor(() => expect(calls("kernel.start")).toEqual([{ to: "kernel", workspaceId: "wks", digest: ready.digest, confirmed: [...behaviourDifferences], endBackgroundWork: false }]));
  });

  it("starts with messages for members that cannot work only after the user gives them up, for exactly this check", async () => {
    const check = { ...ready, waiting: [...ready.waiting, { seq: 9, from: "lead", to: "qa", summary: "Later", out: true as const }] };
    answers.set("kernel.check", check);
    answers.set("kernel.start", { state: "changed" });
    show(paseo);
    await screen.findByText(p("state.ready"));
    press(p("button.switch"));
    expect(screen.getByText(p("ask.waiting", { count: 1 }))).toBeDefined();
    expect(screen.getByText(p("ask.out", { count: 1 }))).toBeDefined();
    const start = () => button(p("button.switch")) as unknown as { disabled?: boolean };
    expect(start().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(p("ask.giveUp")));
    expect(start().disabled).toBeFalsy();
    answers.set("kernel.check", { ...check, digest: "sha256:newer" });
    press(p("button.switch"));
    await waitFor(() => expect(calls("kernel.start")).toEqual([{ to: "kernel", workspaceId: "wks", digest: ready.digest, confirmed: [...behaviourDifferences], endBackgroundWork: false, giveUp: true }]));
    await screen.findByText(p("ask.changed"));
    await waitFor(() => expect(calls("kernel.check")).toHaveLength(2));
    await pressNext(p("button.switch"));
    expect(start().disabled).toBe(true);
  });

  it("checks again and says so when the list has changed", async () => {
    answers.set("kernel.start", { state: "changed" });
    show(paseo);
    await screen.findByText(p("state.ready"));
    press(p("button.switch"));
    press(p("button.switch"));
    expect(await screen.findByText(p("ask.changed"))).toBeDefined();
    await waitFor(() => expect(calls("kernel.check")).toHaveLength(2));
  });

  it("names the members, limits and the role of each reason", async () => {
    answers.set("kernel.check", { ...ready, reasons: [{ reason: "member_without_session", members: ["dev", "qa"] }, { reason: "spawn_policy_limit", limits: [{ setting: "maxDepth", value: 20, limit: 16 }] },
      { reason: "credential_rejected", role: "driver" }] });
    show(paseo);
    expect(await screen.findByText(p("reason.member_without_session", { members: "dev, qa" }))).toBeDefined();
    expect(screen.getByText(p("reason.spawn_policy_limit", { limits: `${p("limit.spawn", { name: "maxDepth" })}: 20 > 16` }))).toBeDefined();
    expect(screen.getByText(p("reason.credential_rejected", { role: p("role.driver") }))).toBeDefined();
    expect(screen.queryByRole("button", { name: p("button.switch") })).toBeNull();
  });
});

describe("a hand-back", () => {
  it("asks once before it starts", async () => {
    answers.set("kernel.start", { state: "started" });
    show(inCharge);
    await screen.findByText(p("state.kernel"));
    expect(calls("kernel.check")).toEqual([]);
    press(p("button.handBack"));
    expect(screen.getByText(p("ask.handBackText"))).toBeDefined();
    expect(calls("kernel.start")).toEqual([]);
    // Without the list, the question is a general one and the hand-back can still start.
    expect(await screen.findByText(p("ask.heldUnknown"))).toBeDefined();
    press(p("button.handBack"));
    await waitFor(() => expect(calls("kernel.start")).toEqual([{ to: "native", workspaceId: "wks" }]));
  });

  it("names the messages that wait for members that cannot work, and sends the numbers that were shown", async () => {
    answers.set("kernel.start", { state: "changed" });
    let messages = [{ seq: 4, from: "lead", to: "dev", summary: "Wait" }];
    answers.set("kernel.held", () => ({ state: "read", messages }));
    show(inCharge);
    await screen.findByText(p("state.kernel"));
    press(p("button.handBack"));
    expect(await screen.findByText(p("ask.held", { count: 1 }))).toBeDefined();
    expect(screen.getByText(p("last.message", messages[0]!))).toBeDefined();
    await pressNext(p("button.handBack"));
    await waitFor(() => expect(calls("kernel.start")).toEqual([{ to: "native", workspaceId: "wks", seen: [4] }]));
    expect(await screen.findByText(p("ask.changed"))).toBeDefined();
    // The next question reads the list again.
    messages = [];
    await pressNext(p("button.handBack"));
    await waitFor(() => expect(calls("kernel.held")).toHaveLength(2));
    await waitFor(() => expect(screen.queryByText(p("loading"))).toBeNull());
    expect(screen.queryByText(p("ask.heldUnknown"))).toBeNull();
    expect(screen.queryByText(p("ask.held", { count: 1 }))).toBeNull();
    await pressNext(p("button.handBack"));
    await waitFor(() => expect(calls("kernel.start")[1]).toEqual({ to: "native", workspaceId: "wks", seen: [] }));
  });

  it("uses the generic hand-back question if a fresh read fails after an earlier list", async () => {
    answers.set("kernel.start", { state: "started" });
    answers.set("kernel.held", { state: "read", messages: [{ seq: 4, from: "lead", to: "dev", summary: "Old list" }] });
    show(inCharge);
    await screen.findByText(p("state.kernel"));
    press(p("button.handBack"));
    await screen.findByText(p("ask.held", { count: 1 }));
    press(p("button.cancel"));

    answers.set("kernel.held", () => { throw new Error("The connection went away."); });
    await pressNext(p("button.handBack"));
    await waitFor(() => expect(calls("kernel.held")).toHaveLength(2));
    await waitFor(() => expect(screen.queryByText(p("loading"))).toBeNull());
    expect(screen.getByText(p("ask.heldUnknown"))).toBeDefined();
    expect(screen.queryByText(p("ask.held", { count: 1 }))).toBeNull();
    await pressNext(p("button.handBack"));
    await waitFor(() => expect(calls("kernel.start")).toEqual([{ to: "native", workspaceId: "wks" }]));
  });

  it("starts with no held list when a fresh read is paused offline", async () => {
    answers.set("kernel.held", { state: "read", messages: [{ seq: 4, from: "lead", to: "dev", summary: "Old list" }] });
    const { queryClient } = show(inCharge);
    await screen.findByText(p("state.kernel"));
    press(p("button.handBack"));
    await screen.findByText(p("ask.held", { count: 1 }));
    press(p("button.cancel"));
    onlineManager.setOnline(false);
    try {
      await pressNext(p("button.handBack"));
      await waitFor(() => expect(queryClient.getQueryState(["kernel-held", "wks"])?.fetchStatus).toBe("paused"));
      expect(calls("kernel.held")).toHaveLength(1);
      expect(screen.queryByText(p("ask.held", { count: 1 }))).toBeNull();
    } finally {
      cleanup();
      onlineManager.setOnline(true);
    }
  });

  it("waits for the list, so that nobody starts without having seen it", async () => {
    answers.set("kernel.held", () => new Promise(() => {}));
    show(inCharge);
    await screen.findByText(p("state.kernel"));
    press(p("button.handBack"));
    expect((button(p("button.handBack")) as unknown as { disabled?: boolean }).disabled).toBe(true);
  });

  it("lets the user hand back while the browser believes that it is offline", async () => {
    answers.set("kernel.held", { state: "read", messages: [{ seq: 4, from: "lead", to: "dev", summary: "Never read" }] });
    const { onlineManager } = await import("@tanstack/react-query");
    show(inCharge);
    await screen.findByText(p("state.kernel"));
    onlineManager.setOnline(false);
    try {
      press(p("button.handBack"));
      await screen.findByText(p("ask.heldUnknown"));
      await pressNext(p("button.handBack"));
      await waitFor(() => expect(calls("kernel.start")).toEqual([{ to: "native", workspaceId: "wks" }]));
      expect(calls("kernel.held")).toEqual([]);
    } finally {
      cleanup();
      onlineManager.setOnline(true);
    }
  });

  it("shows the command and cancels the open run", async () => {
    answers.set("kernel.run", { state: "started" });
    show({ ...inCharge, run: run({ to: "native", step: "approving", command: "swarm-kernel operator approve", until: 9 }) });
    expect(await screen.findByText("swarm-kernel operator approve")).toBeDefined();
    expect(screen.getByText(p("hint.cancelHandback"))).toBeDefined();
    expect(screen.queryByRole("button", { name: p("button.cancel") })).toBeNull();
    press(p("button.cancelHandback"));
    await waitFor(() => expect(calls("kernel.run")).toEqual([{ workspaceId: "wks", action: "cancel" }]));
  });

  it("shows the terminal commands in order and can prepare again", async () => {
    answers.set("kernel.run", { state: "commands", status: "one", prepare: "two", downgrade: "three" });
    show({ ...inCharge, kernel: silent, decisions: { items: [], refusal: "kernel_unavailable" } });
    await screen.findByText(p("state.silent"));
    press(p("button.commands"));
    expect(await screen.findByText("two")).toBeDefined();
    press(p("button.prepareAgain"));
    await waitFor(() => expect(calls("kernel.run")).toEqual([{ workspaceId: "wks", action: "commands" }, { workspaceId: "wks", action: "prepare_again" }]));
    expect(screen.getByText("three")).toBeDefined();
  });

  it("lists what the last one left, without empty groups", async () => {
    const sessions = { archived: [], mayStillRun: [{ memberId: "dev", agentId: "a2" }], unexplained: [], inUse: [], mislabelled: [], withoutReceipt: [] };
    const openAgent = vi.fn();
    show({ ...paseo, last: { to: "native", at: 7, state: "returned", messages: [{ seq: 3, from: "lead", to: "dev", outcome: "not_sent" }],
      details: { sessions, spawningStopped: true, unpublishedApply: false, reformatted: false, lost: [] } } }, { navigation: { openAgent } });
    expect(await screen.findByText(p("last.returned", { time: new Date(7).toLocaleString() }))).toBeDefined();
    expect(screen.getByText(p("last.message", { seq: 3, from: "lead", to: "dev", summary: "–" }))).toBeDefined();
    expect(screen.getByText(p("last.spawningStopped"))).toBeDefined();
    for (const group of ["uncertain", "archived", "inUse", "unpublishedApply"]) expect(screen.queryByText(p(`last.${group}`))).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: p("button.session", { member: "dev" }) }));
    expect(openAgent).toHaveBeenCalledWith({ agentId: "a2" });
  });
});

/** The copy button in the frame of this command. */
const framed = (text: unknown) => within((text as { parentElement: never }).parentElement).getByRole("button", { name: p("command.copy") });

describe("a command that the user has to run", () => {
  const long = `'/opt/${"deep/".repeat(40)}swarm-kernel' operator approve`;
  it("stands in a frame, can be selected and copied, and says so if copying failed", async () => {
    mockCopyText.mockReset().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    show({ ...inCharge, run: run({ to: "native", step: "approving", command: long, until: 9 }) });
    const text = await screen.findByText(long);
    expect(framed(text)).toBeDefined();
    press(p("command.copy"));
    expect(await screen.findByText(p("command.copyFailed"))).toBeDefined();
    press(p("command.copy"));
    expect(await screen.findByRole("button", { name: p("command.copied") })).toBeDefined();
    expect(screen.queryByText(p("command.copyFailed"))).toBeNull();
    expect(mockCopyText.mock.calls).toEqual([[long], [long]]);
  });

  it("frames each terminal command, but not the step that the plugin runs itself", async () => {
    answers.set("kernel.run", { state: "commands", status: "show status", prepare: "write request", downgrade: "hand back" });
    show({ ...inCharge, kernel: silent, decisions: { items: [], refusal: "kernel_unavailable" } });
    press(await screen.findByRole("button", { name: p("button.commands") }).then(() => p("button.commands")));
    await screen.findByText("hand back");
    expect(screen.getAllByRole("button", { name: p("command.copy") })).toHaveLength(3);
    cleanup();
    show({ ...inCharge, run: run({ to: "native", step: "reading", command: "swarm show" }) });
    expect(await screen.findByText(p("facts.command", { command: "swarm show" }))).toBeDefined();
    expect(screen.queryByRole("button", { name: p("command.copy") })).toBeNull();
  });

  it.each([["KernelPanel", "kernel"], ["ShadowPanel", "shadow"]])("has one component for this in %s", async (name, folder) => {
    const parts = (await readdir(`client/${folder}`)).map(part => `client/${folder}/${part}`);
    const source = (await Promise.all([`client/${name}.tsx`, ...parts].map(path => readFile(path, "utf8")))).join("\n");
    expect(source.match(/<CommandBox /g)).toHaveLength(4);
    expect(source.match(/<Text[^\n]*>\{[\w.]*commands?\b[^}]*\}<\/Text>/g)).toBeNull();
  });

  it("uses a monospace font and a background, and cuts nothing off", async () => {
    const source = await readFile("client/CommandBox.tsx", "utf8"), box = source.slice(source.indexOf("export function CommandBox"));
    expect(box).toMatch(/<Text selectable style=\{\{[^\n]*flexShrink: 1, fontFamily: "monospace", color: colors\.text/);
    expect(box).toMatch(/<View style=\{\{ alignSelf: "stretch"[^\n]*borderRadius: radius\.control, backgroundColor: colors\.fill/);
    expect(source).not.toMatch(/overflow|numberOfLines|ellipsize/);
  });
});

it("names the settings that differ while the approved copy is missing", async () => {
  const state: KernelState = { ...inCharge, charge: "closed", run: run({ to: "native", running: false, committed: true }), failed: "definition_copy_missing" };
  show({ ...state, failedFields: ["roles.one.grants", "spawnPolicy.autoApprove"] });
  expect(await screen.findByText(p("reason.definition_copy_missing", { fields: "roles.one.grants, spawnPolicy.autoApprove" }))).toBeDefined();
  cleanup();
  show(state);
  expect(await screen.findByText(p("reason.failed"))).toBeDefined();
});

describe("decisions", () => {
  const message: DecisionItem = { kind: "message", id: "message:1", state: "a".repeat(64), seq: 7, from: "lead", memberId: "dev", agentId: "a2", summary: "Please look",
    known: "paseo_accepted", choices: ["settled", "send_again"] };
  const withItems = (...items: DecisionItem[]): KernelState => ({ ...inCharge, decisions: { items } });

  it("asks before a message is sent twice, and repeats the same request after the approval", async () => {
    answers.set("kernel.decide", { state: "approval", command: "approve this", expiresAt: 9, passphrase: true });
    show(withItems(message));
    await screen.findByText(p("decide.message", { seq: 7, from: "lead", to: "dev", summary: "Please look" }));
    press(p("choice.send_again"));
    expect(calls("kernel.decide")).toEqual([]);
    // What the plugin knows stands directly beside the second click.
    const question = screen.getByRole("dialog", { name: p("decide.askTwice") });
    expect(within(question as never).getByText(p("fact.paseo_accepted"))).toBeDefined();
    press(p("choice.send_again"));
    expect(framed(await screen.findByText("approve this"))).toBeDefined();
    answers.set("kernel.decide", { state: "decided" });
    await pressNext(p("button.approved"));
    expect(await screen.findByText(p("answer.decided"))).toBeDefined();
    const [first, second] = calls("kernel.decide");
    expect(first).toMatchObject({ workspaceId: "wks", id: "message:1", state: message.state, choice: "send_again", continuation: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(second).toEqual(first);
  });

  it.each([
    ["withdrawn", { state: "withdrawn" }, false], ["kept", { state: "kept" }, true], ["lost", () => { throw new Error("fixture"); }, true],
  ])("withdraws the request on Cancel and closes the card, with a warning unless it is certain (%s)", async (_name, answer, warns) => {
    answers.set("kernel.decide", { state: "approval", command: "approve this", expiresAt: 9, passphrase: true });
    show({ ...withItems(message), run: run({ to: "native", step: "approving" }) });
    await screen.findByText(p("decide.title"));
    press(p("choice.settled"));
    await screen.findByText("approve this");
    // The run that can be cancelled at the same time has another name.
    expect(screen.getAllByRole("button", { name: p("button.cancel") })).toHaveLength(1);
    expect(screen.getByRole("button", { name: p("button.cancelHandback") })).toBeDefined();

    answers.set("kernel.withdraw", answer);
    await pressNext(p("button.cancel"));
    await waitFor(() => expect(screen.queryByText("approve this")).toBeNull());
    expect(!!screen.queryByText(p("answer.kept"))).toBe(warns);
    const [asked] = calls("kernel.decide") as { continuation: string }[];
    expect(calls("kernel.withdraw")).toEqual([asked]);
    expect(calls("kernel.run")).toEqual([]);

    // The next choice asks for something new.
    await pressNext(p("choice.settled"));
    await screen.findByText("approve this");
    expect(screen.queryByText(p("answer.kept"))).toBeNull();
    expect((calls("kernel.decide").at(-1) as { continuation: string }).continuation).not.toBe(asked!.continuation);
  });

  it("closes the question about a second sending on Cancel, and asks for nothing", async () => {
    show(withItems(message));
    await screen.findByText(p("decide.title"));
    press(p("choice.send_again"));
    press(p("button.cancel"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect([...calls("kernel.decide"), ...calls("kernel.withdraw")]).toEqual([]);
  });

  it("repeats the same request after a lost answer, and starts again after a changed item", async () => {
    answers.set("kernel.decide", { state: "unanswered" });
    show(withItems(message));
    await screen.findByText(p("decide.title"));
    press(p("choice.settled"));
    expect(await screen.findByText(p("answer.unanswered"))).toBeDefined();
    answers.set("kernel.decide", { state: "changed" });
    await pressNext(p("choice.settled"));
    expect(await screen.findByText(p("answer.changed"))).toBeDefined();
    await pressNext(p("choice.settled"));
    await waitFor(() => expect(calls("kernel.decide")).toHaveLength(3));
    const [first, second, third] = calls("kernel.decide") as { continuation: string }[];
    expect(second).toEqual(first);
    expect(third!.continuation).not.toBe(first!.continuation);
  });

  it.each([
    ["another process", { pid: 12 }, "wait.process_running"], ["the plugin itself", { pid: 12, self: true as const }, "wait.own_process"],
  ])("names what to end when %s may still run", async (_name, owner, key) => {
    show(withItems({ kind: "earlier", id: "earlier:1", state: "b".repeat(64), at: 1, outcome: "unknown", waits: "process_running", owner, choices: [] }));
    expect(await screen.findByText(p(key, { pid: 12 }))).toBeDefined();
    expect(screen.queryByRole("button", { name: p("choice.record_unknown") })).toBeNull();
  });

  it("names the session that a given-up action may leave running, if it is known", async () => {
    show(withItems({ kind: "action", id: "i1", state: "c".repeat(64), action: "archive", memberId: "dev", agentId: "a2", choices: ["try_again", "leave"] },
      { kind: "action", id: "i2", state: "d".repeat(64), action: "cleanup", choices: ["leave"] },
      { kind: "action", id: "i3", state: "e".repeat(64), action: "create", choices: [] }));
    expect(await screen.findByText(p("choiceHint.leave", { session: "dev" }))).toBeDefined();
    expect(screen.getByText(p("choiceHint.leaveUnknown"))).toBeDefined();
    expect(screen.getByText(p("decide.noChoice"))).toBeDefined();
  });

  it("shows why a decision was refused, with the command for an older ledger", async () => {
    answers.set("kernel.decide", { state: "refused", reason: "ledger_older", command: "principal list" });
    show({ ...withItems({ kind: "earlier", id: "earlier:1", state: "b".repeat(64), at: 1, outcome: "accepted", offline: true, choices: ["record_unknown"] }) });
    expect(await screen.findByText(p("decide.offline"))).toBeDefined();
    press(p("choice.record_unknown"));
    expect(await screen.findByText(p("reason.ledger_older"))).toBeDefined();
    expect(framed(screen.getByText("principal list"))).toBeDefined();
  });
});

describe("sessions that still have to reload", () => {
  it("asks before commands end, and offers nothing while the session's own message is unclear", async () => {
    answers.set("kernel.reload", { state: "requested" });
    show({ ...inCharge, reloads: [{ memberId: "lead", agentId: "a1", cause: "background_commands", count: 2 }, { memberId: "dev", agentId: "a2", cause: "message_unclear", own: [7], others: [8] }] });
    expect(await screen.findByText(p("cause.background_commands", { count: 2 }))).toBeDefined();
    expect(screen.getByText(p("cause.own_unclear", { numbers: "#7" }))).toBeDefined();
    expect(screen.queryByRole("button", { name: p("reload.now") })).toBeNull();
    press(p("reload.end"));
    expect(calls("kernel.reload")).toEqual([]);
    press(p("reload.end"));
    await waitFor(() => expect(calls("kernel.reload")).toEqual([{ workspaceId: "wks", agentId: "a1", endBackgroundWork: true }]));
  });

  it("names the unclear messages that the user accepts", async () => {
    answers.set("kernel.reload", { state: "requested" });
    show({ ...inCharge, reloads: [{ memberId: "dev", agentId: "a2", cause: "message_unclear", own: [], others: [8, 9] }] });
    await screen.findByText(p("cause.other_unclear", { numbers: "#8, #9" }));
    press(p("reload.now"));
    expect(screen.getByRole("dialog", { name: p("reload.askUnclear", { member: "dev", numbers: "#8, #9" }) })).toBeDefined();
    press(p("reload.now"));
    await waitFor(() => expect(calls("kernel.reload")).toEqual([{ workspaceId: "wks", agentId: "a2", acceptedUnclear: [8, 9] }]));
  });
});

describe("the confirmation in the Shadow panel", () => {
  const open = vi.fn();
  const confirm = () => renderClient(<KernelPanelLink.Provider value={open}><KitProvider colors={colors as never} compact={false}><InfoTipHost><ConfirmReport workspaceId="wks" continuation="c" unpaired={["direct_send"]} /></InfoTipHost></KitProvider></KernelPanelLink.Provider>);

  it("sends only what the user accepts one by one, and shows what stays open", async () => {
    answers.set("kernel.state", paseo);
    answers.set("kernel.confirm-comparison", { state: "saved", differences: [], missing: ["direct_send"] });
    confirm();
    const button = await screen.findByRole("button", { name: p("report.confirm") });
    fireEvent.click(button);
    expect(await screen.findByText(p("report.missing", { operations: "direct_send" }))).toBeDefined();
    press(p("button.open"));
    expect(open).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(button);
    await waitFor(() => expect(calls("kernel.confirm-comparison").map(input => (input as { accept: string[] }).accept)).toEqual([[], ["direct_send"]]));
  });
});

describe("the kernel paths", () => {
  const settings = (values: object) => {
    const save = vi.fn(async () => true);
    mockSettings.mockReturnValue({ status: "ready", values, revision: "r1", saving: false, saveError: null, save });
    return save;
  };
  const answer = (value: object) => { answers.set("kernel.check-settings", { suggested: {}, left: [], problems: [], ...value }); };
  const field = (name: string) => screen.getByLabelText(p(`setting.${name}`));
  const open = async (state: KernelState) => {
    show(state);
    await waitFor(() => expect(screen.queryByRole("button", { name: p("button.paths") }) ?? screen.queryByRole("button", { name: p("menu") })).toBeTruthy());
    if (screen.queryByRole("button", { name: p("button.paths") })) press(p("button.paths"));
    else fireEvent.click(within(await openMenu() as never).getByRole("menuitem", { name: new RegExp(`^${p("button.paths")}`) }));
    await screen.findByLabelText(p("setting.binaryPath"));
  };

  it("checks them first, then saves them as one document and keeps no empty one", async () => {
    const save = settings({ kernelHome: "/k", driverTokenPath: "/d" });
    answer({});
    await open({ ...paseo, missing: ["binaryPath"] });
    fireEvent.change(field("binaryPath"), { target: { value: " /bin/kernel " } });
    fireEvent.change(field("driverTokenPath"), { target: { value: "" } });
    press(p("button.save"));
    await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ kernelHome: "/k", binaryPath: "/bin/kernel" }, "r1"));
    expect(calls("kernel.check-settings").at(-1)).toEqual({ values: { kernelHome: "/k", binaryPath: "/bin/kernel" } });
  });

  it("marks what the Shadow setup suggests, and saves it only on the click", async () => {
    const save = settings({});
    answer({ suggested: { kernelHome: "/shadow", binaryPath: "/bin/kernel", binarySha256: "ab" } });
    await open({ ...paseo, missing: ["kernelHome"] });
    expect(screen.getByDisplayValue("/shadow")).toBe(field("kernelHome"));
    expect(screen.getAllByText(p("hint.suggested"))).toHaveLength(3);
    expect(save).not.toHaveBeenCalled();
    press(p("button.save"));
    await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ kernelHome: "/shadow", binaryPath: "/bin/kernel", binarySha256: "ab" }, "r1"));
  });

  it("shows every problem at once and saves nothing", async () => {
    const save = settings({ kernelHome: "/k" });
    answer({ problems: [{ setting: "kernelHome", problem: "not_found" }, { setting: "binarySha256", problem: "sha_mismatch" }, { setting: "operatorTokenPath", problem: "unusable" }] });
    await open({ ...paseo, missing: ["binaryPath"] });
    press(p("button.save"));
    for (const text of ["problem.not_found", "problem.sha_mismatch", "unusable.operatorTokenPath"]) expect(await screen.findByText(p(text))).toBeDefined();
    expect(save).not.toHaveBeenCalled();
  });

  it("names the Swarms that a new folder leaves behind, and saves only on a second click for the same folder", async () => {
    const save = settings({ kernelHome: "/old", binaryPath: "/bin/kernel" });
    answer({ left: ["alpha", "beta"] });
    await open({ ...paseo, missing: ["driverTokenPath"] });
    const warning = p("hint.leftBehind", { teams: "alpha, beta" });
    fireEvent.change(field("kernelHome"), { target: { value: "/new" } });
    press(p("button.save"));
    expect(await screen.findByText(warning)).toBeDefined();
    // Another folder asks again.
    fireEvent.change(field("kernelHome"), { target: { value: "/newer" } });
    expect(screen.queryByText(warning)).toBeNull();
    await pressNext(p("button.save"));
    expect(await screen.findByText(warning)).toBeDefined();
    expect(save).not.toHaveBeenCalled();
    await pressNext(p("button.saveAnyway"));
    await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ kernelHome: "/newer", binaryPath: "/bin/kernel" }, "r1"));
  });

  it("keeps the kernel folder of protected Swarms, and changes the rest", async () => {
    const save = settings({ kernelHome: "/wrong", binaryPath: "/old" });
    answer({ home: { path: "/k", teams: ["alpha", "beta"] } });
    await open(inCharge);
    expect(screen.queryByLabelText(p("setting.kernelHome"))).toBeNull();
    expect(screen.getByText(p("hint.homeInUse", { teams: "alpha, beta" }))).toBeDefined();
    fireEvent.change(field("binaryPath"), { target: { value: "/new" } });
    press(p("button.save"));
    await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith({ kernelHome: "/k", binaryPath: "/new" }, "r1"));
  });

  it("says so when the check does not answer, and saves nothing", async () => {
    const save = settings({});
    answer({});
    await open({ ...paseo, missing: ["kernelHome"] });
    answers.delete("kernel.check-settings");
    press(p("button.save"));
    expect(await screen.findByText(p("hint.saveFailed"))).toBeDefined();
    expect(save).not.toHaveBeenCalled();
  });
});

it("serves a Swarm whose Workspace is gone under that Workspace's ID", async () => {
  show({ ...paseo, enrolled: false, stranded: [{ workspaceId: "gone", teamId: "old-team", workspace: "Old work" }] });
  await screen.findByText(p("hint.stranded"));
  press(p("button.openWorkspace", { team: "old-team", workspace: "Old work" }));
  await waitFor(() => expect(calls("kernel.state").at(-1)).toEqual({ workspaceId: "gone" }));
  // It has no Workspace to switch in, whatever the check says.
  cleanup();
  show({ ...paseo, stranded: [{ workspaceId: "gone", teamId: "old-team", workspace: "Old work" }] });
  expect(await screen.findByRole("button", { name: p("button.switch") })).toBeDefined();
  press(p("button.openWorkspace", { team: "old-team", workspace: "Old work" }));
  expect(await screen.findByText(p("hint.strandedShown", { team: "old-team", workspace: "Old work" }))).toBeDefined();
  await waitFor(() => expect(calls("kernel.check").at(-1)).toEqual({ workspaceId: "gone" }));
  expect(await screen.findByText(p("state.ready"))).toBeDefined();
  expect(screen.queryByRole("button", { name: p("button.switch") })).toBeNull();
});

it("links the short notice to the panel", () => {
  const open = vi.fn();
  renderClient(<KernelPanelLink.Provider value={open}><KernelNotice kernel={{ state: "unavailable" }} color="#cc0000" /></KernelPanelLink.Provider>);
  fireEvent.click(screen.getByRole("link"));
  expect(open).toHaveBeenCalledOnce();
});
