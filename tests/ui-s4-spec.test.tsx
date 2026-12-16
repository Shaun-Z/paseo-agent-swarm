// @vitest-environment jsdom
// Verifier spec tests for UI-S4 (spec v1.13 section 10, with sections 2, 3, 5).
// Written from the specification, before the S4 changes; selectors use visible/spec words and existing preserved keys.
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockCopyText, mockPaseo, mockRpc, mockSettings, renderClient, translate } from "./helpers/render-client";
import { KernelPanel } from "../client/KernelPanel";
import { ShadowPanel } from "../client/ShadowPanel";
import { ProviderErrorsSettings } from "../client/ProviderErrorsSettings";
import { KernelPanelLink } from "../client/KernelNotice";
import { panelView } from "../client/kernel-texts";
import { kitPalette } from "../client/kit/theme";
import { behaviourDifferences, type DecisionItem, type KernelState, type SwitchCheck } from "../shared/kernel-rpc";
import { shadowOperations } from "../shared/shadow-rpc";
import { en } from "../shared/messages";

const colors = {
  surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#18181b", foregroundMuted: "#71717a",
  accent: "#20744a", accentForeground: "#ffffff", statusSuccess: "#16a34a", statusWarning: "#d97706", statusDanger: "#dc2626",
} as never;
const layout = { compact: false, width: 1000, height: 800 } as never;
const t = translate;
const p = (key: string, values?: Record<string, unknown>) => translate(`kernelPanel.${key}`, values);
const sh = (key: string, values?: Record<string, unknown>) => translate(`shadow.${key}`, values);
const calls = (name: string) => mockRpc.mock.calls.filter(([called]) => called === name).map(([, input]) => JSON.parse(JSON.stringify(input ?? null)));
const clean = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
const attr = (element: unknown, name: string) => (element as { getAttribute?(key: string): string | null }).getAttribute?.(name) ?? "";
const isDisabled = (element: unknown) => attr(element, "aria-disabled") === "true";
const ground = (element: unknown) => (globalThis as unknown as { getComputedStyle(e: unknown): { backgroundColor: string } }).getComputedStyle(element).backgroundColor;
const accentGround = "rgb(32, 116, 74)";
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const queryButton = (name: string | RegExp) => screen.queryByRole("button", { name });
const inputByLabel = (name: string | RegExp) => screen.getByLabelText(name);
const buttonText = (element: unknown) => (element as { textContent?: string | null }).textContent ?? "";
const bodyText = () => document.body.textContent ?? "";
const indexOfText = (text: string) => bodyText().indexOf(text);
const waitForText = async (text: string | RegExp) => await screen.findByText(text);
const stepElements = () => screen.queryAllByLabelText(/^Step \d+ of \d+/);
const stepLabel = (n: number, title: RegExp) => screen.queryAllByLabelText(/^Step \d+ of \d+/).find(el => new RegExp(`^Step ${n} of`, "i").test(attr(el, "aria-label")) && title.test(attr(el, "aria-label")));
const stepByNumber = (n: number) => screen.queryAllByLabelText(/^Step \d+ of \d+/).find(el => attr(el, "aria-label").startsWith(`Step ${n} of`));
const openStep = (n: number, title: string) => {
  const el = stepByNumber(n);
  if (!el) throw new Error(`Step ${n} was not found.`);
  expect(attr(el, "aria-label")).toContain(title);
  fireEvent.click(el);
};
const hiddenByAncestor = (element: Element) => {
  let el: Element | null = element;
  while (el) {
    if (el.getAttribute("aria-hidden") === "true") return true;
    if ((el as HTMLElement).style?.display === "none") return true;
    el = el.parentElement;
  }
  return false;
};
const headerMenu = () => {
  const found = screen.queryAllByRole("button").find(el => /more actions|^more$|^actions$|\.\.\./i.test(attr(el, "aria-label")));
  if (!found) throw new Error("No header “...” menu button was found.");
  return found;
};
const openHeaderMenu = async () => { fireEvent.click(headerMenu()); await screen.findByRole("menu"); return within(screen.getByRole("menu")); };

const paseo: KernelState = { charge: "paseo", enrolled: true, missing: [], supported: true, reloads: [], decisions: { items: [] }, stranded: [] };
const inCharge: KernelState = { ...paseo, charge: "kernel", kernel: { answers: true, returned: false, confirmedAt: 5, waiting: 2, uncertain: 1, delivery: { state: "running", since: 4 } } };
const ready: SwitchCheck = { digest: "sha256:shown", reasons: [], waiting: [{ seq: 4, from: "lead", to: "dev", summary: "Wait for me" }],
  sessions: [{ memberId: "lead", agentId: "a1", provider: "claude", backgroundWork: 2 }, { memberId: "dev", agentId: "a2", provider: "codex" }] };
const run = (value: Partial<NonNullable<KernelState["run"]>>): KernelState["run"] => ({ to: "kernel", running: true, committed: false, ...value });
const silent = { answers: false, returned: false, confirmedAt: 5 };
const answers = new Map<string, unknown>();
const showKernel = (state: KernelState, extra: { openShadow?(): void; openAgent?(id: string): void } = {}) => {
  answers.set("kernel.state", state);
  return renderClient(<KernelPanel {...({ workspaceId: "wks", theme: { colors }, layout, navigation: extra.openAgent ? { openAgent: extra.openAgent } : undefined, openShadow: extra.openShadow } as any)} />);
};

const uuid = "4f2a91c0-1d2e-4f3a-8b4c-5d6e7f809102";
const shadowBase = { supported: true, mode: "off" as const, enrolled: true, baseline: false, window: false, configured: true, credentials: true, connection: "connected", lastReceipt: 5, baselineExpired: false };
const shadowState = (state: object = {}) => ({ ...shadowBase, ...state });
const showShadow = (state: object, rpc: Record<string, (input: unknown) => unknown> = {}, onKernel?: () => void) => {
  answers.clear();
  answers.set("shadow.state", state);
  for (const [key, value] of Object.entries(rpc)) answers.set(key, value);
  return renderClient(<KernelPanelLink.Provider value={onKernel}><ShadowPanel {...({ workspaceId: "wks", theme: { colors }, layout } as any)} /></KernelPanelLink.Provider>);
};
const waitShadowLoaded = async () => {
  await waitForText(sh("title"));
  await waitFor(() => expect(screen.queryByText(sh("loading"))).toBeNull());
};
const win = { window_id: "win_0000000000000000000000000", state: "open" as const, opened_at: 1, policy_revision: 1, mode_revision: 1, control_revision: 1,
  observer: "obs_0000000000000000000000000", open_operation_id: "open1", baseline_trusted: true, control_rollback: false, comparator_version: "v1",
  trust: { host: "mixed" as const, members_sandboxed: false, operator_approved_baseline: true },
  captures: [{ run_id: "r", count: 1, min_ordinal: 1, max_ordinal: 1, ordinal_gaps: 0, ordinal_duplicates: 0 }], captures_truncated: false };
const report = (changes: object = {}, missingOperation?: string) => ({
  window: { ...win, ...(changes as object) },
  rows: shadowOperations.filter(operation => operation !== missingOperation).map(operation => ({
    operation, stage: "outcome" as const,
    counts: { match: 1, expected_difference: 0, mismatch: 0, incomplete: 0, missing: 0, late: 0, expired: 0, dropped: 0, recorded_only: 0, no_evidence: false, by_code: {}, codes_truncated: false },
  })),
  gaps: [], gaps_truncated: false,
});
const stageRecord = {
  window_id: win.window_id, observation_id: "obs1", attempt_id: "att1", operation: "spawn" as const, stage: "outcome" as const, observed_at: 10, recorded_at: 11,
  policy_revision: 1, native: { outcome: "deny" as const, cause: "native_code" }, kernel: { outcome: "allow" as const }, classification: { kind: "mismatch" as const, code: "kernel_code" },
  comparator_version: "v1", fact_high_water: 1, capture: { run_id: "r", ordinal: 1 }, observer: win.observer,
};

beforeEach(() => {
  answers.clear();
  answers.set("kernel.check", ready);
  mockSettings.mockReset();
  mockRpc.mockReset();
  mockPaseo.mockReset();
  mockCopyText.mockReset();
  mockRpc.mockImplementation(async (name, input) => {
    const found = answers.get(name);
    if (found === undefined) throw new Error(`Unexpected request ${name}.`);
    return typeof found === "function" ? (found as (input: unknown) => unknown)(input) : found;
  });
});

describe("10.1-10.2 shared parts, Page and links", () => {
  it("renders a command as a selectable monospace block in the card with Copy the command and copy results, not a dialog or second card", async () => {
    mockCopyText.mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce(undefined);
    answers.set("kernel.state", { ...inCharge, run: run({ to: "native", step: "approving", command: "swarm-kernel operator approve --home /very/long/path", until: 9 }) });
    renderClient(<KernelPanel {...({ workspaceId: "wks", theme: { colors }, layout } as any)} />);
    const command = await screen.findByText("swarm-kernel operator approve --home /very/long/path");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(command.className).toContain("userSelect");
    const style = `${attr(command, "style")} ${command.className}`.toLowerCase();
    expect(style).toMatch(/monospace|font-family|fontfamily|command/);
    fireEvent.click(button(p("command.copy")));
    expect(await screen.findByText(p("command.copyFailed"))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: p("command.copy") }));
    expect(await screen.findByText(p("command.copied"))).toBeDefined();
    expect(mockCopyText.mock.calls.map(([text]) => text)).toEqual(["swarm-kernel operator approve --home /very/long/path", "swarm-kernel operator approve --home /very/long/path"]);
    // The command block is inside the same card as the state, not in a card of its own.
    let parent: HTMLElement | null = command.parentElement;
    while (parent && !((parent.textContent ?? "").includes(p("state.approveHandback")) || (parent.textContent ?? "").includes(p("state.approveSwitch")))) parent = parent.parentElement;
    expect(parent).not.toBeNull();
  });
});

describe("10.3-10.5 Kernel state card, steps, reasons and running stages", () => {
  it("shows who is in charge, the panelView sentence/buttons, and only moves Check again and Edit paths into the menu in no-trouble states", async () => {
    const openShadow = vi.fn();
    showKernel(paseo, { openShadow });
    await waitForText(p("state.ready"));
    const badge = screen.getByText("Paseo", { exact: true });
    expect(badge).toBeDefined();
    expect(ground(badge.parentElement)).not.toBe(kitPalette(colors).soft("warning").ground);
    expect(screen.queryByRole("button", { name: p("button.check") })).toBeNull();
    expect(screen.queryByRole("button", { name: p("button.paths") })).toBeNull();
    const menu = await openHeaderMenu();
    expect(menu.getByRole("menuitem", { name: new RegExp(p("button.check")) })).toBeDefined();
    expect(menu.getByRole("menuitem", { name: new RegExp(p("button.paths")) })).toBeDefined();
    expect(menu.getByRole("menuitem", { name: new RegExp(p("button.shadow")) })).toBeDefined();
    // Hints are the menu entries' second line.
    expect(screen.getByText(p("hint.check"))).toBeDefined();
    expect(screen.getByText(p("hint.paths"))).toBeDefined();
    fireEvent.click(menu.getByRole("menuitem", { name: new RegExp(p("button.check")) }));
    await waitFor(() => expect(calls("kernel.check").length).toBeGreaterThanOrEqual(2));
    fireEvent.click(button(p("button.switch")));
    expect(screen.getByRole("dialog")).toBeDefined();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: p("button.cancel") }));
    await openHeaderMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: new RegExp(p("button.shadow")) }));
    expect(openShadow).toHaveBeenCalledTimes(1);

    // In a trouble state all offered buttons stay visible, and the menu does not hide them.
    cleanup();
    answers.clear();
    answers.set("kernel.state", { ...paseo, charge: "closed", run: run({ running: false }) });
    renderClient(<KernelPanel {...({ workspaceId: "wks", theme: { colors }, layout } as any)} />);
    await waitForText(p("state.interrupted"));
    const closedBadge = screen.getByText("Closed", { exact: true });
    expect(closedBadge).toBeDefined();
    expect(ground(closedBadge.parentElement)).toBe(kitPalette(colors).soft("warning").ground);
    expect(screen.getByRole("button", { name: p("button.continue") })).toBeDefined();
    expect(screen.getByRole("button", { name: p("button.cancelSwitch") })).toBeDefined();
    expect(screen.getByText(p("hint.continue"))).toBeDefined();
    expect(screen.getByText(p("hint.cancel"))).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: new RegExp(p("button.check")) })).toBeNull();
  });

  it("puts the primary button in the current step, not twice in the state card, and Hand back is secondary while the kernel serves", async () => {
    showKernel(paseo);
    await waitForText(p("state.ready"));
    expect(screen.getAllByRole("button", { name: p("button.switch") })).toHaveLength(1);
    // The switch button is inside the third step card, not the state card.
    const switchBtn = button(p("button.switch"));
    expect(ground(switchBtn)).toBe(accentGround);
    let parent: HTMLElement | null = switchBtn.parentElement;
    while (parent && !/switch/i.test(parent.textContent ?? "")) parent = parent.parentElement;
    expect(parent).not.toBeNull();

    cleanup();
    answers.clear();
    answers.set("kernel.state", { ...paseo, charge: "kernel", kernel: { ...inCharge.kernel! }, enrolled: true });
    renderClient(<KernelPanel {...({ workspaceId: "wks", theme: { colors }, layout } as any)} />);
    await waitForText(p("state.kernel"));
    expect(screen.getByText("Kernel")).toBeDefined();
    const handBack = button(p("button.handBack"));
    expect(screen.getAllByRole("button", { name: p("button.handBack") })).toHaveLength(1);
    expect(ground(handBack)).not.toBe(accentGround);
    // Today's hint stands with the button.
    expect(screen.getByText(p("hint.handBack"))).toBeDefined();
  });

  it("shows the three ordered steps, routes every reason visibly to its step, keeps unknown codes in step 3, obeys done rules and shows the Operator passphrase line", async () => {
    const step1Reason = { reason: "credential_rejected" as const, role: "driver" as const };
    const step2Reason = { reason: "baseline_missing" as const };
    const step3Reason = { reason: "member_without_session" as const, members: ["dev"] };
    answers.set("kernel.check", { ...ready, digest: "sha256:reasons", reasons: [step1Reason, step2Reason, step3Reason, { reason: "brand_new_reason" } as never] });
    const openShadow = vi.fn();
    showKernel(paseo, { openShadow });
    await waitForText(p("state.refused"));
    // 10.3/1.15: in refused, Check again is the state-card primary, Open Shadow is in step 2, Edit paths in step 1 because step 1 has a reason.
    const checkAgain = screen.getAllByRole("button", { name: p("button.check") });
    expect(checkAgain).toHaveLength(1);
    expect(ground(checkAgain[0])).toBe(accentGround);
    const editPaths = screen.getAllByRole("button", { name: new RegExp(p("button.paths") + "|Edit the kernel paths") });
    expect(editPaths).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: new RegExp(p("button.shadow") + "|Open the Shadow panel") })).toHaveLength(1);
    // Every step title is present; all reasons and every code are visible/open (nothing folded away).
    for (const title of ["Set up the kernel on this host", "Compare in Shadow mode", "Switch"]) expect(screen.getByText(title, { exact: true })).toBeDefined();
    expect(screen.getByText(p("reason.credential_rejected", { role: p("role.driver"), fields: "", limits: "", home: "", members: "", operations: "" }))).toBeDefined();
    expect(screen.getByText(p("reason.baseline_outdated", { role: `${p("role.operator")} / ${p("role.driver")}`, fields: "", limits: "", home: "", members: "", operations: "" }))).toBeDefined();
    expect(screen.getByText(p("reason.member_without_session", { members: "dev", role: `${p("role.operator")} / ${p("role.driver")}`, fields: "", limits: "", home: "", operations: "" }))).toBeDefined();
    expect(screen.getByText(p("reason.failed", { role: `${p("role.operator")} / ${p("role.driver")}`, fields: "", limits: "", home: "", members: "", operations: "" }))).toBeDefined();
    for (const code of ["credential_rejected", "baseline_missing", "member_without_session", "brand_new_reason"]) {
      const shown = screen.getByText(p("code", { code }));
      expect(shown.className).toContain("userSelect");
    }
    // The unknown code and switch reason are in step 3 (not step 1 or 2), step 1/2 reasons in their own steps.
    const text = bodyText();
    expect(text.indexOf(p("reason.member_without_session", { members: "dev", role: `${p("role.operator")} / ${p("role.driver")}`, fields: "", limits: "", home: "", operations: "" }))).toBeGreaterThan(text.indexOf(p("reason.baseline_outdated", { role: `${p("role.operator")} / ${p("role.driver")}`, fields: "", limits: "", home: "", members: "", operations: "" })));
    expect(text.indexOf("brand_new_reason")).toBeGreaterThan(text.indexOf(p("reason.member_without_session", { members: "dev", role: `${p("role.operator")} / ${p("role.driver")}`, fields: "", limits: "", home: "", operations: "" })));
    // Step 3 names the Operator passphrase requirement in one line, with the form of the command.
    expect(screen.getByText(/The Operator needs a passphrase before the switch/i)).toBeDefined();
    expect(screen.getByText(/operator passphrase set --id/i)).toBeDefined();
    // Step 2 has no own reason but step 1 has one: no later step may be marked done.
    const steps = stepElements();
    expect(steps.length).toBeGreaterThanOrEqual(3);
    const step2 = stepLabel(2, /Shadow/i);
    expect(step2).toBeDefined();
    expect(attr(step2, "aria-label")).not.toMatch(/done/i);
    // Screen-reader labels carry "Step N of M, title, state".
    for (const step of steps) expect(attr(step, "aria-label")).toMatch(/^Step \d+ of \d+, .+, (done|current step|later|needs attention|not certain)/i);

    // A reason in step 1 keeps later steps from being done even when they have no reason of their own.
    cleanup();
    answers.clear();
    answers.set("kernel.check", { ...ready, digest: "sha256:step1-only", reasons: [step1Reason] });
    showKernel(paseo, { openShadow: vi.fn() });
    await waitForText(p("state.refused"));
    for (const step of stepElements()) expect(attr(step, "aria-label")).not.toMatch(/\bdone\b/i);
    const step2Blocked = stepLabel(2, /Compare in Shadow mode/i);
    expect(step2Blocked).toBeDefined();
    expect(attr(step2Blocked, "aria-label")).toMatch(/, later, /i);

    // Refused without a step-1 reason: Edit paths is in the header menu; Open Shadow stays in step 2.
    cleanup();
    answers.clear();
    answers.set("kernel.check", { ...ready, digest: "sha256:step2-only", reasons: [step2Reason] });
    showKernel(paseo, { openShadow: vi.fn() });
    await waitForText(p("state.refused"));
    expect(screen.queryByRole("button", { name: new RegExp(p("button.paths") + "|Edit the kernel paths") })).toBeNull();
    const menu = await openHeaderMenu();
    expect(menu.getByRole("menuitem", { name: new RegExp(p("button.paths") + "|Edit the kernel paths") })).toBeDefined();
    expect(screen.getByRole("button", { name: new RegExp(p("button.shadow") + "|Open the Shadow panel") })).toBeDefined();
  });

  it("has the new checkFailed state with Check again primary and paths in the menu, keeps unsupported/stranded hosts free of step cards, and never marks a step done after a failed check", async () => {
    // Pure panelView: the third argument gives checkFailed; omitting it (or false) keeps the baseline result.
    type WithThird = (state: KernelState, check?: SwitchCheck, checkFailed?: boolean) => ReturnType<typeof panelView>;
    const view = panelView as unknown as WithThird;
    expect(view(paseo, undefined)).toEqual({ state: "checking", secondary: ["paths"] });
    expect(view(paseo, undefined, false)).toEqual({ state: "checking", secondary: ["paths"] });
    const failedView = view(paseo, undefined, true);
    expect(failedView.state).toBe("checkFailed");
    expect(failedView.primary).toBe("check");
    expect(failedView.secondary).toEqual(["paths"]);

    // UI: check RPC fails -> state sentence, Check again primary in the state card, Edit paths in menu, Open Shadow in step 2, no step done.
    let checks = 0;
    answers.set("kernel.check", () => { checks++; throw new Error("check failed on host"); });
    const openShadow = vi.fn();
    showKernel(paseo, { openShadow });
    await waitForText(p("state.checkFailed"));
    // #4195: the badge has the warning tone whenever panelView has attention (here the word is still Paseo).
    const failedBadge = screen.getByText("Paseo", { exact: true });
    expect(ground(failedBadge.parentElement)).toBe(kitPalette(colors).soft("warning").ground);
    const checkAgain = screen.getByRole("button", { name: p("button.check") });
    expect(ground(checkAgain)).toBe(accentGround);
    expect(screen.queryByRole("button", { name: new RegExp(p("button.paths") + "|Edit the kernel paths") })).toBeNull();
    const failedMenu = await openHeaderMenu();
    expect(failedMenu.getByRole("menuitem", { name: new RegExp(p("button.paths") + "|Edit the kernel paths") })).toBeDefined();
    // With no step reason, both Edit paths and Open Shadow are in the menu; no step is current/done.
    expect(failedMenu.getByRole("menuitem", { name: new RegExp(p("button.shadow") + "|Open the Shadow panel") })).toBeDefined();
    expect(screen.queryByRole("button", { name: new RegExp(p("button.shadow") + "|Open the Shadow panel") })).toBeNull();
    for (const step of stepElements()) expect(attr(step, "aria-label")).not.toMatch(/\bdone\b/i);
    const before = checks;
    fireEvent.click(checkAgain);
    await waitFor(() => expect(calls("kernel.check").length).toBeGreaterThan(before));

    // Unsupported host: no step cards; state sentence, reason and code stand in the state card.
    cleanup();
    answers.clear();
    answers.set("kernel.check", ready);
    showKernel({ ...paseo, supported: false, missing: ["kernelHome"] });
    await waitForText(p("state.refused"));
    expect(stepElements()).toHaveLength(0);
    expect(screen.getByText(p("reason.unsupported_platform", { role: `${p("role.operator")} / ${p("role.driver")}`, fields: "", limits: "", home: "", members: "", operations: "" }))).toBeDefined();
    const code = screen.getByText(p("code", { code: "unsupported_platform" }));
    expect(code.className).toContain("userSelect");
  });

  it("shows the required running stages in order, only when ordered, with the current stage marked", async () => {
    const stage = (key: string, word?: string) => word ? `${t(`kernelPanel.stage.${key}`)}, ${t(`kernelPanel.stageState.${word}`)}` : t(`kernelPanel.stage.${key}`);
    const cases: Array<[string, KernelState["run"], string[], string[]]> = [
      ["kernel closing", run({ step: "closing" }),
        [stage("checking", "done"), stage("closing", "now"), stage("approving", "later"), stage("moving", "later"), stage("finishing", "later")], ["Check", "Close the Swarm", "Your approval", "The kernel takes over", "Finish on this host"]],
      ["kernel moving", run({ step: "moving" }),
        [stage("checking", "done"), stage("closing", "done"), stage("approving", "passed"), stage("moving", "now"), stage("finishing", "later")], ["Check", "Close the Swarm", "Your approval", "The kernel takes over", "Finish on this host"]],
      ["kernel finishing", run({ step: "finishing", committed: true }),
        [stage("checking", "done"), stage("closing", "done"), stage("approving", "passed"), stage("moving", "done"), stage("finishing", "now")], ["Check", "Close the Swarm", "Your approval", "The kernel takes over", "Finish on this host"]],
      ["hand-back draining", run({ to: "native", step: "draining", until: 9 }),
        [stage("checking", "done"), stage("approving", "done"), stage("draining", "now"), stage("movingBack", "later"), stage("finishing", "later")], ["Check", "Your approval", "Last deliveries", "Paseo takes over", "Finish on this host"]],
      ["without kernel", run({ to: "native", step: "reading", command: "swarm show" }),
        [stage("reading", "now"), stage("finishing", "later")], ["Read the kernel's records", "Finish on this host"]],
    ];
    for (const [name, active, expected, names] of cases) {
      cleanup();
      answers.clear();
      const state = { ...(active?.to === "native" ? inCharge : paseo), charge: "closed" as const, run: active };
      answers.set("kernel.state", state);
      renderClient(<KernelPanel {...({ workspaceId: "wks", theme: { colors }, layout } as any)} />);
      await waitFor(() => expect(screen.getByText(p(`state.${panelView(state).state}`, { time: active?.until === undefined ? "" : new Date(active.until).toLocaleString() }))).toBeDefined());
      const list = screen.getByRole("list", { name: t("kernelPanel.stage.title") });
      const rows = within(list).getAllByLabelText(/, (done|now|later|given or not needed)$/);
      expect(rows.map(row => attr(row, "aria-label")), `${name}: stages and order`).toEqual(expected);
      // The current stage says "now", and the approval of a switch says given or not needed afterwards.
      expect(rows.some(row => attr(row, "aria-label").endsWith(", now")), `${name}: current marked`).toBe(true);
      if (name === "kernel moving" || name === "kernel finishing") {
        expect(rows.some(row => attr(row, "aria-label").endsWith(", given or not needed"))).toBe(true);
      }
      for (const title of names) expect(within(list).getAllByText(new RegExp(title)).length).toBeGreaterThan(0);
    }
    // A hand-back finishing alone shows no list; one that saw an earlier stage of the same run shows it.
    cleanup();
    answers.clear();
    answers.set("kernel.state", { ...inCharge, charge: "closed", run: run({ to: "native", step: "finishing", committed: true }) });
    renderClient(<KernelPanel {...({ workspaceId: "wks", theme: { colors }, layout } as any)} />);
    await waitForText(p("state.finishing"));
    expect(screen.queryByRole("list", { name: t("kernelPanel.stage.title") })).toBeNull();
    cleanup();
    answers.clear();
    const running = { ...inCharge, charge: "closed" as const };
    answers.set("kernel.state", { ...running, run: run({ to: "native", step: "draining", until: 9 }) });
    const observed = renderClient(<KernelPanel {...({ workspaceId: "wks", theme: { colors }, layout } as any)} />);
    await waitForText(p("state.draining", { time: new Date(9).toLocaleString() }));
    answers.set("kernel.state", { ...running, run: run({ to: "native", step: "moving" }) });
    await observed.queryClient.refetchQueries({ queryKey: ["kernel-state", "wks"] });
    await waitFor(() => expect(screen.getByText(p("state.movingHandback"))).toBeDefined());
    answers.set("kernel.state", { ...running, run: run({ to: "native", step: "finishing", committed: true }) });
    await observed.queryClient.refetchQueries({ queryKey: ["kernel-state", "wks"] });
    await waitForText(p("state.finishing"));
    expect(screen.getByRole("list", { name: t("kernelPanel.stage.title") })).toBeDefined();
    expect(screen.getByLabelText(stage("finishing", "now"))).toBeDefined();
    // Cancelling, interrupted, and an unknown step show no stage list, only the sentence.
    for (const active of [run({ step: "cancelling" }), run({ running: false }), run({ step: "unknown_step" as never })]) {
      cleanup();
      answers.clear();
      const state = { ...paseo, charge: "closed" as const, run: active };
      answers.set("kernel.state", state);
      renderClient(<KernelPanel {...({ workspaceId: "wks", theme: { colors }, layout } as any)} />);
      await screen.findByText(p(`state.${panelView(state).state}`));
      expect(screen.queryByRole("list", { name: t("kernelPanel.stage.title") })).toBeNull();
    }
  });
});

describe("10.6 Kernel questions are dialogs and keep all conditions/content", () => {
  it("orders the switch dialog content, sends the digest of the shown check, and closes when that check is replaced or fails", async () => {
    const check = { ...ready, digest: "sha256:dialog", waiting: [...ready.waiting, { seq: 9, from: "lead", to: "qa", summary: "Stopped", out: true as const }],
      sessions: [...ready.sessions, { memberId: "qa", agentId: "a3", provider: "claude" as const }] };
    answers.set("kernel.check", check);
    answers.set("kernel.start", { state: "started" });
    const { queryClient } = showKernel(paseo);
    await waitForText(p("state.ready"));
    fireEvent.click(button(p("button.switch")));
    const dialog = within(screen.getByRole("dialog", { name: p("ask.switch") }));
    expect(dialog.getByText(p("ask.switchText"))).toBeDefined();
    for (const item of ["member_level_lease_authorization", "label_routing_recovery", "manual_approval_pending", "round_robin_order", "native_provider_block"])
      expect(dialog.getByText(`• ${p(`difference.${item}`)}`)).toBeDefined();
    expect(dialog.getByText(p("ask.out", { count: 1 }))).toBeDefined();
    expect(dialog.getByText(p("ask.waiting", { count: 1 }))).toBeDefined();
    expect(dialog.getByText(p("ask.background", { member: "lead", count: 2 }))).toBeDefined();
    expect(dialog.getByText(p("ask.backgroundUnknown", { members: "dev, qa" }))).toBeDefined();
    expect(dialog.getByText(p("ask.native"))).toBeDefined();
    expect(dialog.getByText(p("ask.composer"))).toBeDefined();
    expect(dialog.getByText(p("ask.stage"))).toBeDefined();
    expect(dialog.getByText(p("ask.endBackgroundHint"))).toBeDefined();
    // Required order of decision content.
    const order = [p("ask.switchText"), p("ask.out", { count: 1 }), p("ask.waiting", { count: 1 }), p("ask.background", { member: "lead", count: 2 }),
      p("ask.endBackground"), p("ask.differences"), p("ask.stage"), p("ask.native"), p("ask.composer")].map(needle => dialog.getByText(needle));
    const position = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1;
    for (let i = 0; i < order.length - 1; i++) expect(position(order[i]!, order[i + 1]!), `dialog order ${i}`).toBe(-1);
    // Cannot switch until the stopped-member messages are given up.
    const confirm = dialog.getByRole("button", { name: p("button.switch") });
    expect(isDisabled(confirm)).toBe(true);
    fireEvent.click(dialog.getByLabelText(p("ask.giveUp")));
    expect(isDisabled(dialog.getByRole("button", { name: p("button.switch") }))).toBe(false);
    fireEvent.click(dialog.getByRole("button", { name: p("button.switch") }));
    await waitFor(() => expect(calls("kernel.start")).toHaveLength(1));
    expect(calls("kernel.start")[0]).toEqual({ to: "kernel", workspaceId: "wks", digest: "sha256:dialog", confirmed: [...behaviourDifferences], endBackgroundWork: false, giveUp: true });

    // Attack: while the dialog is open, the check is replaced by another check with another digest.
    cleanup();
    mockRpc.mockClear();
    answers.clear();
    let checkVersion = 0;
    answers.set("kernel.check", () => (++checkVersion === 1 ? ready : { ...ready, digest: "sha256:new-check" }));
    const shown = showKernel(paseo);
    await waitForText(p("state.ready"));
    fireEvent.click(button(p("button.switch")));
    expect(screen.getByRole("dialog", { name: p("ask.switch") })).toBeDefined();
    await shown.queryClient.refetchQueries({ queryKey: ["kernel-check", "wks"] });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: p("ask.switch") })).toBeNull());

    // Attack: the check fails while the dialog is open -> the dialog ends and no start is sent.
    cleanup();
    mockRpc.mockClear();
    answers.clear();
    let failing = 0;
    answers.set("kernel.check", () => { if (++failing === 1) return ready; throw new Error("host read failed"); });
    const failed = showKernel(paseo);
    await waitForText(p("state.ready"));
    fireEvent.click(button(p("button.switch")));
    await failed.queryClient.refetchQueries({ queryKey: ["kernel-check", "wks"] });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: p("ask.switch") })).toBeNull());
    expect(calls("kernel.start")).toEqual([]);
  });

  it("shows send-again and reload questions as dialogs, with no question for failed reloads", async () => {
    const item: DecisionItem = { kind: "message", id: "message:1", state: "a".repeat(64), seq: 7, from: "lead", memberId: "dev", agentId: "a2", summary: "Please look",
      known: "paseo_accepted", choices: ["settled", "send_again"] };
    answers.set("kernel.check", ready);
    showKernel({ ...inCharge, decisions: { items: [item] } });
    await waitForText(p("decide.message", { seq: 7, from: "lead", to: "dev", summary: "Please look" }));
    // The decision card shows consequence text beside each choice (not only in a tip).
    expect(screen.getByText(p("choiceHint.settled"))).toBeDefined();
    expect(screen.getByText(p("choiceHint.send_again"))).toBeDefined();
    fireEvent.click(button(p("choice.send_again")));
    const dialog = within(screen.getByRole("dialog", { name: p("decide.askTwice") }));
    expect(dialog.getByText(p("fact.paseo_accepted"))).toBeDefined();
    expect(dialog.getByRole("button", { name: p("choice.send_again") })).toBeDefined();
    expect(dialog.getByRole("button", { name: p("button.cancel") })).toBeDefined();
    fireEvent.click(dialog.getByRole("button", { name: p("button.cancel") }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls("kernel.decide")).toEqual([]);

    cleanup();
    mockRpc.mockClear();
    answers.clear();
    answers.set("kernel.check", ready);
    answers.set("kernel.reload", { state: "requested" });
    const reloads = [
      { memberId: "lead", agentId: "a1", cause: "background_commands", count: 2 },
      { memberId: "dev", agentId: "a2", cause: "message_unclear", own: [], others: [8, 9] },
      { memberId: "qa", agentId: "a3", cause: "failed" },
    ];
    showKernel({ ...inCharge, reloads: reloads as never });
    await waitForText(p("reload.title"));
    expect(screen.getByText(p("reload.text"))).toBeDefined();
    fireEvent.click(screen.getAllByRole("button", { name: p("reload.end") })[0]!);
    let dlg = within(screen.getByRole("dialog", { name: p("reload.askEnd", { member: "lead" }) }));
    expect(dlg.getByText(p("reload.nowHint"))).toBeDefined();
    fireEvent.click(dlg.getByRole("button", { name: p("reload.end") }));
    await waitFor(() => expect(calls("kernel.reload")).toHaveLength(1));
    expect(calls("kernel.reload")[0]).toEqual({ workspaceId: "wks", agentId: "a1", endBackgroundWork: true });
    // The unclear item opens a dialog; after it closes, the failed item sends directly without a dialog.
    await waitFor(() => expect(isDisabled(screen.getAllByRole("button", { name: p("reload.now") })[0]!)).toBe(false));
    fireEvent.click(screen.getAllByRole("button", { name: p("reload.now") })[0]!);
    dlg = within(screen.getByRole("dialog", { name: p("reload.askUnclear", { member: "dev", numbers: "#8, #9" }) }));
    fireEvent.click(dlg.getByRole("button", { name: p("reload.now") }));
    await waitFor(() => expect(calls("kernel.reload")).toHaveLength(2));
    expect(calls("kernel.reload")[1]).toEqual({ workspaceId: "wks", agentId: "a2", acceptedUnclear: [8, 9] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(isDisabled(screen.getAllByRole("button", { name: p("reload.now") })[1]!)).toBe(false));
    fireEvent.click(screen.getAllByRole("button", { name: p("reload.now") })[1]!);
    await waitFor(() => expect(calls("kernel.reload")).toHaveLength(3));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls("kernel.reload")[2]).toEqual({ workspaceId: "wks", agentId: "a3" });
  });

  it("closes the reload dialog when its item leaves or cause/count/others differ, does not reopen when the old item returns, and sends only what is shown", async () => {
    const base = { ...inCharge };
    const lead = { memberId: "lead", agentId: "a1", cause: "background_commands" as const, count: 2 };
    const dev = { memberId: "dev", agentId: "a2", cause: "message_unclear" as const, own: [], others: [8, 9] };
    answers.set("kernel.state", { ...base, reloads: [lead, dev] } as never);
    answers.set("kernel.reload", { state: "requested" });
    const view = renderClient(<KernelPanel {...({ workspaceId: "wks", theme: { colors }, layout } as any)} />);
    await screen.findByText(p("reload.title"));
    // Open the background question for lead.
    fireEvent.click(screen.getAllByRole("button", { name: p("reload.end") })[0]!);
    const dialogName = p("reload.askEnd", { member: "lead" });
    const first = within(screen.getByRole("dialog", { name: dialogName }));
    expect(first.getByText(p("cause.background_commands", { count: 2 }))).toBeDefined();
    // The session leaves the list -> the question closes and sends nothing.
    answers.set("kernel.state", { ...base, reloads: [dev] } as never);
    await view.queryClient.refetchQueries({ queryKey: ["kernel-state", "wks"] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls("kernel.reload")).toEqual([]);
    // The old item comes back -> the old question does not open again.
    answers.set("kernel.state", { ...base, reloads: [lead, dev] } as never);
    await view.queryClient.refetchQueries({ queryKey: ["kernel-state", "wks"] });
    await waitFor(() => expect(screen.getByRole("button", { name: p("reload.end") })).toBeDefined());
    expect(screen.queryByRole("dialog")).toBeNull();
    // Count differs -> it closes; opening the new question shows count 3 and sends the new request.
    fireEvent.click(screen.getAllByRole("button", { name: p("reload.end") })[0]!);
    expect(screen.getByRole("dialog", { name: dialogName })).toBeDefined();
    answers.set("kernel.state", { ...base, reloads: [{ ...lead, count: 3 }, dev] } as never);
    await view.queryClient.refetchQueries({ queryKey: ["kernel-state", "wks"] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls("kernel.reload")).toEqual([]);
    fireEvent.click(screen.getAllByRole("button", { name: p("reload.end") })[0]!);
    const count3 = within(screen.getByRole("dialog", { name: dialogName }));
    expect(count3.getByText(p("cause.background_commands", { count: 3 }))).toBeDefined();
    fireEvent.click(count3.getByRole("button", { name: p("reload.end") }));
    await waitFor(() => expect(calls("kernel.reload")).toHaveLength(1));
    expect(calls("kernel.reload")[0]).toEqual({ workspaceId: "wks", agentId: "a1", endBackgroundWork: true });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Cause or others differ for the unclear item -> closes; the new question sends the new acceptedUnclear list.
    fireEvent.click(screen.getAllByRole("button", { name: p("reload.now") }).at(-1)!);
    expect(screen.getByRole("dialog", { name: p("reload.askUnclear", { member: "dev", numbers: "#8, #9" }) })).toBeDefined();
    answers.set("kernel.state", { ...base, reloads: [{ ...lead, count: 3 }, { ...dev, others: [9] }] } as never);
    await view.queryClient.refetchQueries({ queryKey: ["kernel-state", "wks"] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getAllByRole("button", { name: p("reload.now") }).at(-1)!);
    const changed = within(screen.getByRole("dialog", { name: p("reload.askUnclear", { member: "dev", numbers: "#9" }) }));
    fireEvent.click(changed.getByRole("button", { name: p("reload.now") }));
    await waitFor(() => expect(calls("kernel.reload")).toHaveLength(2));
    expect(calls("kernel.reload")[1]).toEqual({ workspaceId: "wks", agentId: "a2", acceptedUnclear: [9] });
  });

  it("hand back stays in a dialog, reads held messages before offering the confirm and sends seen or omits it when unknown", async () => {
    answers.set("kernel.held", { state: "read", messages: [{ seq: 4, from: "lead", to: "dev", summary: "Wait" }, { seq: 5, from: "dev", to: "lead", summary: "Back" }] });
    answers.set("kernel.start", { state: "started" });
    showKernel(inCharge);
    await waitForText(p("state.kernel"));
    fireEvent.click(button(p("button.handBack")));
    const dialog = within(await screen.findByRole("dialog", { name: p("ask.handBack") }));
    expect(dialog.getByText(p("ask.handBackText"))).toBeDefined();
    expect(await dialog.findByText(p("ask.held", { count: 2 }))).toBeDefined();
    fireEvent.click(dialog.getByRole("button", { name: p("button.handBack") }));
    await waitFor(() => expect(calls("kernel.start")).toHaveLength(1));
    expect(calls("kernel.start")[0]).toEqual({ to: "native", workspaceId: "wks", seen: [4, 5] });

    cleanup();
    mockRpc.mockClear();
    answers.clear();
    answers.set("kernel.held", { state: "unknown" });
    answers.set("kernel.start", { state: "started" });
    showKernel(inCharge);
    await waitForText(p("state.kernel"));
    fireEvent.click(button(p("button.handBack")));
    const dlg = within(await screen.findByRole("dialog", { name: p("ask.handBack") }));
    expect(await dlg.findByText(p("ask.heldUnknown"))).toBeDefined();
    fireEvent.click(dlg.getByRole("button", { name: p("button.handBack") }));
    await waitFor(() => expect(calls("kernel.start")).toHaveLength(1));
    expect(calls("kernel.start")[0]).toEqual({ to: "native", workspaceId: "wks" });
  });
});

describe("10.7-10.8 Kernel paths dialog and below sections", () => {
  it("puts paths in a dialog with both groups, help lines, suggested/in-use/problems and asks before closing with typed unsaved values", async () => {
    let checkCount = 0;
    answers.set("kernel.check-settings", () => {
      checkCount++;
      return { suggested: checkCount === 1 ? { binarySha256: "b".repeat(64) } : {}, left: checkCount > 1 ? ["alpha", "beta"] : [], problems: [] };
    });
    const save = vi.fn(async () => true);
    mockSettings.mockReturnValue({ status: "ready", values: { kernelHome: "/old", binaryPath: "/bin/kernel" }, revision: "r1", saving: false, saveError: null, save });
    showKernel({ ...paseo, missing: ["driverTokenPath"] });
    await waitForText(p("state.missing"));
    fireEvent.click(screen.getAllByRole("button", { name: new RegExp(p("button.paths") + "|Enter the kernel paths") })[0]!);
    await screen.findByRole("dialog");
    const dialog = within(screen.getByRole("dialog"));
    // Wait for the settings check and suggested value.
    await dialog.findByText(p("hint.suggested"));
    // Both groups and the single paths help text.
    expect(dialog.getByText(t("kernelPanel.group.program"), { exact: true })).toBeDefined();
    expect(dialog.getByText(t("kernelPanel.group.tokens"), { exact: true })).toBeDefined();
    expect(dialog.getAllByText(p("hint.paths"))).toHaveLength(1);
    // One help line each for Operator and Driver, checked against the kernel/guide facts.
    const operatorHelp = dialog.getByText(t("kernelPanel.what.operatorTokenPath"));
    expect(operatorHelp.textContent).toContain("--token-file");
    expect(operatorHelp.textContent).toContain("operator.<ID>");
    expect(operatorHelp.textContent).toContain("Each new activation there replaces it");
    const driverHelp = dialog.getByText(t("kernelPanel.what.driverTokenPath"));
    expect(driverHelp.textContent).toContain("--token-file");
    expect(driverHelp.textContent).toContain("The Shadow setup does not make one.");
    expect(dialog.getAllByText(t("kernelPanel.what.binarySha256")).length).toBeGreaterThanOrEqual(1);
    // Fields and suggested marker.
    expect(inputByLabel(p("setting.kernelHome"))).toBeDefined();
    expect(inputByLabel(p("setting.binaryPath"))).toBeDefined();
    expect(inputByLabel(p("setting.binarySha256"))).toBeDefined();
    expect(inputByLabel(p("setting.operatorTokenPath"))).toBeDefined();
    expect(inputByLabel(p("setting.driverTokenPath"))).toBeDefined();
    expect(dialog.getByText(p("hint.save"))).toBeDefined();
    // Change values and save; left-behind asks for the second click with today's question.
    fireEvent.change(inputByLabel(p("setting.kernelHome")), { target: { value: "/new" } });
    fireEvent.change(inputByLabel(p("setting.driverTokenPath")), { target: { value: "/d" } });
    const saveButton = () => dialog.getByRole("button", { name: new RegExp(`^(${p("button.save")}|${p("button.saveAnyway")})$`) });
    await waitFor(() => expect(isDisabled(saveButton())).toBe(false));
    fireEvent.click(saveButton());
    expect(await dialog.findByText(p("hint.leftBehind", { teams: "alpha, beta" }))).toBeDefined();
    expect(save).not.toHaveBeenCalled();
    expect(dialog.getByRole("button", { name: p("button.saveAnyway") })).toBeDefined();
    fireEvent.click(dialog.getByRole("button", { name: p("button.saveAnyway") }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const expectedValues = { kernelHome: "/new", binaryPath: "/bin/kernel", binarySha256: "b".repeat(64), driverTokenPath: "/d" };
    expect(calls("kernel.check-settings")).toEqual([{}, { values: expectedValues }, { values: expectedValues }]);
    expect(save).toHaveBeenCalledWith(expectedValues, "r1");

    // Attack: typed values not saved ask before the dialog closes; keeping editing keeps the typed value.
    cleanup();
    mockRpc.mockClear();
    answers.clear();
    answers.set("kernel.check-settings", { suggested: {}, left: [], problems: [] });
    answers.set("kernel.check", ready);
    mockSettings.mockReturnValue({ status: "ready", values: { kernelHome: "/old", binaryPath: "/bin/kernel" }, revision: "r1", saving: false, saveError: null, save });
    showKernel(paseo);
    await waitForText(p("state.ready"));
    const menu = await openHeaderMenu();
    fireEvent.click(menu.getByRole("menuitem", { name: new RegExp(p("button.paths")) }));
    const dlg = within(await screen.findByRole("dialog"));
    await screen.findByLabelText(p("setting.kernelHome"));
    fireEvent.change(inputByLabel(p("setting.kernelHome")), { target: { value: "/typed-unsaved" } });
    fireEvent.click(dlg.getByRole("button", { name: p("button.cancel") }));
    expect(await dlg.findByText(p("hint.unsaved"))).toBeDefined();
    expect(dlg.getByRole("button", { name: p("button.keepEditing") })).toBeDefined();
    expect(dlg.getByRole("button", { name: p("button.discard") })).toBeDefined();
    fireEvent.click(dlg.getByRole("button", { name: p("button.keepEditing") }));
    expect((inputByLabel(p("setting.kernelHome")) as unknown as { value: string }).value).toBe("/typed-unsaved");
    fireEvent.click(dlg.getByRole("button", { name: p("button.cancel") }));
    fireEvent.click((await dlg.findByRole("button", { name: p("button.discard") })));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows a fixed in-use home and puts a problem at its field with nothing saved", async () => {
    const save = vi.fn(async () => true);
    mockSettings.mockReturnValue({ status: "ready", values: { binaryPath: "/bin/kernel" }, revision: "r1", saving: false, saveError: null, save });
    answers.set("kernel.check-settings", () => ({ suggested: {}, home: { path: "/fixed/home", teams: ["alpha"] }, left: [], problems: [{ setting: "binaryPath", problem: "not_found" }] }));
    showKernel(paseo);
    await waitForText(p("state.ready"));
    const menu = await openHeaderMenu();
    fireEvent.click(menu.getByRole("menuitem", { name: new RegExp(p("button.paths")) }));
    const dialog = within(await screen.findByRole("dialog"));
    await dialog.findByText("/fixed/home");
    expect(dialog.getByText(p("hint.homeInUse", { teams: "alpha" }))).toBeDefined();
    expect(screen.queryByLabelText(p("setting.kernelHome"))).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: p("button.save") }));
    await waitFor(() => expect(calls("kernel.check-settings")).toHaveLength(2));
    expect(await dialog.findByText(p("problem.not_found"))).toBeDefined();
    expect(dialog.getByText(p("hint.problems", { fields: p("setting.binaryPath") }))).toBeDefined();
    expect(save).not.toHaveBeenCalled();
  });

  it("orders and shows only the sections that have content, facts as rows, and a top stranded Notice with Back", async () => {
    const item: DecisionItem = { kind: "message", id: "message:1", state: "a".repeat(64), seq: 7, from: "lead", memberId: "dev", agentId: "a2", summary: "Please look",
      known: "paseo_accepted", choices: ["settled"] };
    answers.set("kernel.check", ready);
    showKernel({ ...paseo, kernel: inCharge.kernel, decisions: { items: [item] }, reloads: [{ memberId: "lead", agentId: "a1", cause: "failed" }],
      ledgerBytes: 12_345_678, last: { to: "native", at: 7, state: "returned", messages: [], details: undefined } } as never);
    await waitForText(p("state.ready"));
    const order = [p("state.ready"), p("decide.title"), t("kernelPanel.way.title"), p("reload.title"), p("last.title"), p("details")];
    const text = bodyText();
    const positions = order.map(item => text.indexOf(item));
    expect(positions.every(pos => pos >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // Facts as rows: labels and values are visible (not removed); ledger size.
    expect(screen.getByText(/12\.3 MB/)).toBeDefined();
    expect(screen.getByText(p("facts.waiting"), { exact: true })).toBeDefined();
    expect(screen.getByText("2")).toBeDefined();
    expect(screen.getByText(p("decide.message", { seq: 7, from: "lead", to: "dev", summary: "Please look" }))).toBeDefined();
    expect(screen.getByText(p("choiceHint.settled"))).toBeDefined();

    // Stranded list/open view: Notice names the Swarm and Workspace, Back returns.
    cleanup();
    answers.clear();
    answers.set("kernel.state", { ...paseo, enrolled: false, stranded: [{ workspaceId: "gone", teamId: "old-team", workspace: "Old work" }] });
    answers.set("kernel.check", ready);
    renderClient(<KernelPanel {...({ workspaceId: "wks", theme: { colors }, layout } as any)} />);
    await waitForText(p("hint.stranded"));
    expect(screen.getByText(p("hint.stranded"))).toBeDefined();
    fireEvent.click(button(p("button.openWorkspace", { team: "old-team", workspace: "Old work" })));
    expect(await screen.findByText(p("hint.strandedShown", { team: "old-team", workspace: "Old work" }))).toBeDefined();
    // No step cards are shown for a stranded Swarm; sentence/reasons/codes stand in the state card.
    expect(stepElements()).toHaveLength(0);
    expect(screen.getByRole("button", { name: p("button.back") })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: p("button.back") }));
    await waitForText(p("hint.stranded"));
  });
});

describe("10.8 Kernel decisions and approvals, with attack points", () => {
  it("keeps one continuation for an open approval and withdraw, and keeps it open when another step opens or the state refreshes", async () => {
    const item: DecisionItem = { kind: "message", id: "message:1", state: "a".repeat(64), seq: 7, from: "lead", memberId: "dev", agentId: "a2", summary: "Please look",
      known: "paseo_accepted", choices: ["settled", "send_again"] };
    let step = 0;
    answers.set("kernel.state", { ...inCharge, decisions: { items: [item] } });
    answers.set("kernel.decide", () => {
      step++;
      return step === 1 ? { state: "approval", command: "approve this item", expiresAt: 9, passphrase: true } : { state: "decided" };
    });
    const shown = showKernel({ ...inCharge, decisions: { items: [item] } }, { openAgent: vi.fn() });
    await waitForText(p("decide.message", { seq: 7, from: "lead", to: "dev", summary: "Please look" }));
    fireEvent.click(button(p("choice.settled")));
    expect(await screen.findByText("approve this item")).toBeDefined();
    expect(screen.getByText(p("decide.passphrase"))).toBeDefined();
    expect(screen.getByText(p("facts.until", { time: new Date(9).toLocaleString() }))).toBeDefined();
    expect(screen.getByRole("button", { name: p("button.approved") })).toBeDefined();
    expect(screen.getByRole("button", { name: p("button.cancel") })).toBeDefined();
    expect(screen.queryByRole("button", { name: p("choice.settled") })).toBeNull();
    // Attack: state refreshes while the approval is open -> the approval remains shown and the same continuation is reused.
    await shown.queryClient.refetchQueries({ queryKey: ["kernel-state", "wks"] });
    expect(await screen.findByText("approve this item")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: p("button.approved") }));
    await waitFor(() => expect(calls("kernel.decide")).toHaveLength(2));
    const decide = calls("kernel.decide") as Array<{ choice: string; state: string; continuation: string }>;
    expect(decide[0]!.continuation).toBe(decide[1]!.continuation);
    expect(decide.map(request => request.choice)).toEqual(["settled", "settled"]);
    expect(decide[0]!.state).toBe(item.state);
    await screen.findByText(p("answer.decided"));

    // Withdraw uses the same continuation as the decision of that mount.
    cleanup();
    mockRpc.mockClear();
    answers.clear();
    answers.set("kernel.check", ready);
    answers.set("kernel.decide", { state: "approval", command: "approve this item", expiresAt: 9, passphrase: true });
    answers.set("kernel.withdraw", { state: "withdrawn" });
    answers.set("kernel.state", { ...inCharge, decisions: { items: [item] } });
    showKernel({ ...inCharge, decisions: { items: [item] } });
    await waitForText(p("decide.message", { seq: 7, from: "lead", to: "dev", summary: "Please look" }));
    fireEvent.click(button(p("choice.settled")));
    await screen.findByText("approve this item");
    fireEvent.click(screen.getByRole("button", { name: p("button.cancel") }));
    await waitFor(() => expect(calls("kernel.withdraw")).toHaveLength(1));
    expect((calls("kernel.withdraw")[0] as { continuation: string }).continuation).toBe((calls("kernel.decide")[0] as { continuation: string }).continuation);
  });
});

describe("10.9-10.12 Shadow panel", () => {
  it("shows a warning and the warning badge when Shadow is on and the connection is lost, hides the next sentence, and keeps the code visible", async () => {
    const warningGround = kitPalette(colors).soft("warning").ground;
    const goodGround = kitPalette(colors).soft("good").ground;
    for (const [connection, key] of [["kernel_unavailable", "silent"], ["request_timeout", "silent"], ["client_closed", "silent"], ["some_gateway_error", "other"]] as const) {
      cleanup();
      showShadow(shadowState({ mode: "shadow", baseline: true, window: true, configured: true, credentials: true, enrolled: true, connection }));
      await waitShadowLoaded();
      expect(screen.getByText(sh(`lost.${key}`))).toBeDefined();
      const badge = screen.getByText(sh("charge.on"), { exact: true });
      expect(ground(badge.parentElement), connection).toBe(warningGround);
      expect(ground(badge.parentElement), connection).not.toBe(goodGround);
      expect(screen.queryByText(sh("next"))).toBeNull();
      expect(screen.getByText(p("code", { code: connection }))).toBeDefined();
    }
    // Connected/idle while on stays a good badge with the next sentence and no lost warning.
    cleanup();
    showShadow(shadowState({ mode: "shadow", baseline: true, window: true, configured: true, credentials: true, enrolled: true, connection: "connected" }));
    await waitShadowLoaded();
    expect(screen.queryByText(sh("lost.silent"))).toBeNull();
    expect(screen.queryByText(sh("lost.other"))).toBeNull();
    expect(ground(screen.getByText(sh("charge.on"), { exact: true }).parentElement)).toBe(goodGround);
    expect(screen.getByText(sh("next"))).toBeDefined();
    // Shadow off with a lost connection is not the Shadow-on lost warning.
    cleanup();
    showShadow(shadowState({ mode: "off", connection: "kernel_unavailable" }));
    await waitShadowLoaded();
    expect(screen.queryByText(sh("lost.silent"))).toBeNull();
  });

  it("shows the state card in words, connection wording, receipt row, notices and the off action as secondary", async () => {
    showShadow(shadowState({ mode: "shadow", connection: "not_started", lastReceipt: 5, baselineExpired: true, baselineUnconfirmed: true }));
    await waitShadowLoaded();
    expect(screen.getByText(/Observing/i)).toBeDefined();
    expect(screen.getByText(/Paseo delivers.*kernel only records|kernel only records/i)).toBeDefined();
    // An unknown code is shown in words with the code; the known idle code is "not tried yet" without a code.
    expect(screen.getByText(/stopped by an error/i)).toBeDefined();
    expect(screen.getByText(p("code", { code: "not_started" }))).toBeDefined();
    expect(screen.getByText(sh("lastReceipt"))).toBeDefined();
    expect(screen.getByText(new Date(5).toLocaleString())).toBeDefined();
    expect(screen.getByText(sh("baselineExpired"))).toBeDefined();
    expect(screen.getByText(sh("baselineUnconfirmed"))).toBeDefined();
    const off = screen.getByRole("button", { name: sh("disable") });
    expect(off).toBeDefined();
    expect(ground(off)).not.toBe(accentGround);
    // Other connection codes are shown in words with the code.
    cleanup();
    showShadow(shadowState({ connection: "some_new_code" }));
    await waitShadowLoaded();
    expect(screen.getByText(/some_new_code/)).toBeDefined();
    expect(screen.queryByText(/^some_new_code$/)).toBeNull();
    cleanup();
    showShadow(shadowState({ connection: "idle" }));
    await waitShadowLoaded();
    expect(screen.getByText(/not tried yet/i)).toBeDefined();
    expect(screen.queryByText(new RegExp(p("code", { code: "idle" }).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeNull();
    cleanup();
    showShadow(shadowState({ connection: "connected" }));
    await waitShadowLoaded();
    expect(screen.getByText(/^connected$/i)).toBeDefined();
    cleanup();
    showShadow(shadowState({ connection: "kernel_unavailable" }));
    await waitShadowLoaded();
    expect(screen.getByText(/^no answer$/i)).toBeDefined();
    expect(screen.getByText(p("code", { code: "kernel_unavailable" }))).toBeDefined();
    // Approval ended and another Workspace waiting are Notices with today's texts.
    cleanup();
    showShadow(shadowState({ approval: { state: "expired" }, mode: "shadow", baseline: true, window: false }));
    await waitShadowLoaded();
    expect(screen.getByText(sh("passphraseEnded.expired"))).toBeDefined();
    expect(screen.getByText(sh("passphraseWindow"))).toBeDefined();
    cleanup();
    showShadow(shadowState({ approval: { state: "elsewhere" } }));
    await waitShadowLoaded();
    expect(screen.getAllByText(sh("passphraseElsewhere")).length).toBeGreaterThan(0);
    cleanup();
    // 10.9/1.15: Turn Shadow off and its approval are in the state card, not in step 4 and not a dialog.
    showShadow(shadowState({ mode: "shadow" }), {
      "shadow.operator.prepare": (input: unknown) => {
        expect(clean(input)).toMatchObject({ action: { action: "mode", workspaceId: "wks", mode: "off", host: "unknown", membersSandboxed: false } });
        return { operationId: uuid, expiresAt: Date.now() + 60_000, command: "approve turn off", detail: "turn off detail" };
      },
    });
    await waitShadowLoaded();
    const turnOff = screen.getByRole("button", { name: sh("disable") });
    fireEvent.click(turnOff);
    const offApproval = await screen.findByText("approve turn off");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("turn off detail")).toBeDefined();
    expect(screen.getByRole("button", { name: /I have run the command/i })).toBeDefined();
    // It sits before the step cards, in the state card.
    expect(screen.getByText(t("shadow.approvalHelp", { button: sh("confirm") }))).toBeDefined();
    const stepTitle = screen.getByText(en.shadow.step.program.title, { exact: true });
    expect(offApproval.compareDocumentPosition(stepTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("walks the six steps from nothing to a confirmed report, with marks from shadow.state, requested wording, disabled reasons and the Kernel panel link", async () => {
    // Step 1 current: nothing configured; later steps can be opened and say what comes first.
    showShadow(shadowState({ configured: false, credentials: false, enrolled: false, baseline: false, mode: "off" }), {
      "shadow.operator.prepare": () => ({ operationId: uuid, expiresAt: Date.now() + 60_000, command: "approve", detail: "detail" }),
      "shadow.operator.consume": () => ({ outcome: "starting" }),
    });
    await waitShadowLoaded();
    for (const title of [en.shadow.step.program.title, en.shadow.step.tokens.title, en.shadow.step.enrol.title, en.shadow.step.on.title,
      en.shadow.step.baseline.title, en.shadow.step.compare.title]) expect(screen.getByText(title, { exact: true })).toBeDefined();
    // Step 1 content: fields, "(optional)" and what the checksum protects against, help text.
    expect(screen.getByText(sh("binary"))).toBeDefined();
    expect(screen.getByText(sh("pin"))).toBeDefined();
    expect(screen.getByText(sh("pin"))).toBeDefined();
    expect(inputByLabel(sh("binary"))).toBeDefined();
    expect(inputByLabel(sh("pin"))).toBeDefined();
    expect(sh("pin")).toMatch(/\(optional\)/i);
    expect(screen.getByText(sh("pinHint"))).toBeDefined();
    expect(screen.getByText(sh("binaryHint"))).toBeDefined();
    // Save is off with path missing and says why in words beside it.
    expect(isDisabled(button(sh("configure")))).toBe(true);
    expect(screen.getByText(sh("whyPath"))).toBeDefined();
    // Step 2 is later and folded; opening it shows the credential help, why Start is off, and "not needed if it already runs".
    openStep(2, en.shadow.step.tokens.title);
    expect(screen.getAllByText(t("steps.first", { step: 1, title: en.shadow.step.program.title })).length).toBeGreaterThan(0);
    expect(screen.getByText(sh("credentialHelp"))).toBeDefined();
    expect(screen.getByText(sh("credentialRotate"))).toBeDefined();
    expect(screen.getByText(/operator\.staged/)).toBeDefined();
    expect(isDisabled(button(sh("start")))).toBe(true);
    cleanup();

    // Start kernel: approval inline, then "requested" only — never proof that the kernel runs.
    const startingState = shadowState({ configured: true, credentials: false, enrolled: false, mode: "off", connection: "idle" });
    showShadow(startingState, {
      "shadow.operator.prepare": (input: unknown) => {
        expect(clean(input)).toMatchObject({ action: { action: "start" } });
        return { operationId: uuid, expiresAt: Date.now() + 60_000, command: "start approve", detail: "start detail" };
      },
      "shadow.operator.consume": () => ({ outcome: "starting" }),
      "shadow.state": () => startingState,
    });
    await waitShadowLoaded();
    expect(isDisabled(button(sh("start")))).toBe(false);
    expect(screen.getByText(/Not needed if it already runs/i)).toBeDefined();
    fireEvent.click(button(sh("start")));
    await screen.findByText("start approve");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(button(sh("confirm")));
    expect(await screen.findByText(sh("starting"))).toBeDefined();
    expect(screen.queryByText(/^connected$/i)).toBeNull();
    expect(attr(stepByNumber(2), "aria-label")).not.toMatch(/\bdone\b/i);
    cleanup();

    // Step 3 current: enrol opens the approval.
    showShadow(shadowState({ configured: true, credentials: true, enrolled: false, mode: "off" }), {
      "shadow.operator.prepare": () => ({ operationId: uuid, expiresAt: Date.now() + 60_000, command: "enrol approve", detail: "enrol detail" }),
    });
    await waitShadowLoaded();
    fireEvent.click(button(sh("enrol")));
    await screen.findByText("enrol approve");
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();

    // Step 5 current: baseline explanation and action.
    showShadow(shadowState({ configured: true, credentials: true, enrolled: true, mode: "shadow", baseline: false }));
    await waitShadowLoaded();
    expect(screen.getByText(/applies the saved Swarm.*sends it to the kernel as the baseline/i)).toBeDefined();
    expect(screen.getByRole("button", { name: sh("apply") })).toBeDefined();
    cleanup();

    // Steps 1-5 done: state card says what comes next; step 6 opens diagnostics, confirms with accept, then links to the Kernel panel.
    let kernelOpened = 0;
    const fullState = shadowState({ configured: true, credentials: true, enrolled: true, mode: "shadow", baseline: true, window: true });
    const until = Date.now() + 120_000;
    showShadow(fullState, {
      "shadow.state": () => fullState,
      "shadow.operator.prepare": () => ({ operationId: uuid, expiresAt: Date.now() + 60_000, command: "open diagnostics", detail: "diagnostics detail" }),
      "shadow.operator.consume": () => ({ outcome: "pending", viewExpiresAt: until }),
      "shadow.operator.diagnostics": () => ({ windows: { windows: [win] }, report: report({}, "direct_send"), localDrops: {} }),
      "shadow.operator.stages": () => ({ stages: [stageRecord], next_cursor: "snext" }),
      "kernel.confirm-comparison": () => ({ state: "saved", differences: [], missing: [] }),
    }, () => { kernelOpened++; });
    await waitShadowLoaded();
    expect(screen.getByText(sh("next"))).toBeDefined();
    fireEvent.click(button(sh("diagnostics")));
    await screen.findByText("open diagnostics");
    fireEvent.click(button(sh("confirm")));
    await waitFor(() => expect(calls("shadow.operator.diagnostics")).toHaveLength(1));
    expect(await screen.findByText(sh("openUntil", { time: new Date(until).toLocaleString() }))).toBeDefined();
    // Judgement in words first, then the missing observation before Confirm the report.
    expect(screen.getByText(sh("judgement"))).toBeDefined();
    expect(screen.getByText(sh("noEvidence", { operations: "direct_send" }))).toBeDefined();
    const acceptSwitch = screen.getByRole("switch", { name: p("report.accept", { operation: "direct_send" }) });
    const confirmReport = button(p("report.confirm"));
    expect(acceptSwitch.compareDocumentPosition(confirmReport) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(sh("noEvidence", { operations: "direct_send" })).compareDocumentPosition(confirmReport) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(acceptSwitch);
    fireEvent.click(confirmReport);
    await waitFor(() => expect(calls("kernel.confirm-comparison")).toHaveLength(1));
    expect(calls("kernel.confirm-comparison")[0]).toMatchObject({ workspaceId: "wks", accept: ["direct_send"] });
    expect(await screen.findByText(p("report.saved"))).toBeDefined();
    // With a complete saved confirmation the step is done in this view, and its link opens the Kernel panel.
    const kernelLinks = screen.getAllByRole("button", { name: p("button.open") });
    expect(kernelLinks.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(kernelLinks.at(-1)!);
    expect(kernelOpened).toBe(1);
    // Stage details: open the clean-operation group, then the spawn operation row and Stage details; names and codes stay as the kernel writes them.
    fireEvent.click(screen.getByRole("button", { name: /operations without an unexplained difference/i }));
    const spawnRow = screen.getByRole("button", { name: /^spawn(?:,|$)/ });
    fireEvent.click(spawnRow);
    fireEvent.click(screen.getByRole("button", { name: sh("stageDetails") }));
    expect(await screen.findByText(sh("stageFilters"))).toBeDefined();
    expect((screen.getByLabelText(sh("attemptFilter")) as unknown as { value: string }).value).toBe("");
    const classification = screen.getByRole("button", { name: new RegExp("^" + sh("classification") + ",") });
    fireEvent.click(classification);
    await screen.findByRole("menu");
    fireEvent.click(screen.getAllByRole("menuitemradio").find(el => /^Mismatch/i.test(attr(el, "aria-label")))!);
    fireEvent.click(button(sh("loadStages")));
    await waitFor(() => expect(calls("shadow.operator.stages")).toHaveLength(1));
    expect(calls("shadow.operator.stages")[0]).toMatchObject({ workspaceId: "wks", windowId: win.window_id, operation: "spawn", stage: "outcome", classification: "mismatch" });
    expect(await screen.findByText(/spawn · outcome · Mismatch/)).toBeDefined();
    expect(screen.getByText(sh("stageDecisions", { native: "deny", kernel: "allow" }))).toBeDefined();
    expect(screen.getByText("kernel_code")).toBeDefined();
  });

  it("shows trust values with second lines in the menu, keeps non-current actions reachable, and gives reasons in words for off buttons", async () => {
    showShadow(shadowState({ configured: true, credentials: true, enrolled: true, mode: "off", baseline: false }), {
      "shadow.operator.prepare": () => ({ operationId: uuid, expiresAt: Date.now() + 60_000, command: "open diagnostics", detail: "diagnostics detail" }),
    });
    await waitShadowLoaded();
    // The statement by the user is text on the page, not only a tip.
    expect(screen.getByText(sh("trustHelp"))).toBeDefined();
    const trustRow = screen.getByRole("button", { name: new RegExp("^" + sh("trust")) });
    fireEvent.click(trustRow);
    await screen.findByRole("menu");
    for (const value of ["isolated", "sandboxed", "mixed", "unknown"] as const) expect(screen.getAllByText(sh(`trustHint.${value}`)).length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole("menuitemradio").find(el => /^Isolated/.test(attr(el, "aria-label")))!);
    expect(screen.getByRole("switch", { name: sh("sandboxedMembers") })).toBeDefined();
    // A done step can still be opened and changed; a later step can act today (diagnostics while off).
    openStep(1, en.shadow.step.program.title);
    expect(inputByLabel(sh("binary"))).toBeDefined();
    openStep(6, en.shadow.step.compare.title);
    expect(button(sh("diagnostics"))).toBeDefined();
    fireEvent.click(button(sh("diagnostics")));
    await screen.findByText(/^open diagnostics$/);
    cleanup();

    // Missing crypto: the button is off and the reason is visible in words.
    const originalCrypto = globalThis.crypto;
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: { getRandomValues: undefined, subtle: { digest: undefined } } });
    try {
      showShadow(shadowState({ configured: true, credentials: true, enrolled: true, mode: "shadow", baseline: true, window: true }));
      await waitShadowLoaded();
      expect(screen.getAllByText(sh("proofUnavailable")).length).toBeGreaterThan(0);
      expect(isDisabled(button(sh("diagnostics")))).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "crypto", { configurable: true, value: originalCrypto });
    }
    cleanup();

    // Approval waiting: the passphrase card is a warning below the state card; actions are off with the reason next to them.
    const expiresAt = Date.now() + 60_000;
    showShadow(shadowState({ configured: true, credentials: true, enrolled: true, mode: "shadow", baseline: true, window: true,
      approval: { state: "waiting", id: uuid, method: "reset", command: "approve command", expiresAt } }));
    await waitShadowLoaded();
    expect(screen.getByText(sh("passphrase"))).toBeDefined();
    expect(screen.getByText("approve command")).toBeDefined();
    expect(screen.getAllByText(sh("whyWaiting")).length).toBeGreaterThan(0);
    expect(screen.getByText(sh("passphraseHelp", { method: "reset", time: new Date(expiresAt).toLocaleString() }))).toBeDefined();
    expect(isDisabled(button(sh("diagnostics")))).toBe(true);
    // The passphrase warning sits above the step cards.
    expect(screen.getByText(sh("passphrase")).compareDocumentPosition(screen.getByText(sh("steps"))) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("stands a host approval inside the step that asked, not in a dialog, keeps it through folding/other steps/refresh, and cancels locally", async () => {
    const prepare = (input: unknown) => {
      expect(clean(input)).toMatchObject({ action: { action: "configure", path: "/usr/bin/swarm-kernel" } });
      return { operationId: uuid, expiresAt: Date.now() + 60_000, command: "swarm-kernel stage approve", detail: "detail for configure" };
    };
    const consume = vi.fn((_input: unknown) => ({ outcome: "complete" }));
    const state = shadowState({ configured: false, credentials: false, enrolled: false, mode: "off" });
    const view = showShadow(state, { "shadow.state": () => state, "shadow.operator.prepare": prepare, "shadow.operator.consume": consume });
    await waitShadowLoaded();
    fireEvent.change(inputByLabel(sh("binary")), { target: { value: "/usr/bin/swarm-kernel" } });
    fireEvent.click(button(sh("configure")));
    const command = await screen.findByText("swarm-kernel stage approve");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("detail for configure")).toBeDefined();
    expect(screen.getByText(sh("approvalHelp", { button: sh("confirm") }))).toBeDefined();
    expect(screen.getByRole("button", { name: sh("confirm") })).toBeDefined();
    expect(screen.getByRole("button", { name: sh("cancel") })).toBeDefined();
    // Attack: the asking step is folded and opened again; the open approval is not lost.
    openStep(1, en.shadow.step.program.title);
    expect(hiddenByAncestor(command)).toBe(true);
    openStep(1, en.shadow.step.program.title);
    expect(hiddenByAncestor(command)).toBe(false);
    expect(screen.getByText("swarm-kernel stage approve")).toBeDefined();
    // Attack: another step opens; the approval stays.
    openStep(2, en.shadow.step.tokens.title);
    expect(hiddenByAncestor(command)).toBe(false);
    expect(screen.getByText("swarm-kernel stage approve")).toBeDefined();
    // Attack: the state is refreshed; the pending approval keeps its continuation and can still be confirmed.
    await view.queryClient.refetchQueries({ queryKey: ["shadow-state", "wks"] });
    await waitFor(() => expect(calls("shadow.state").length).toBeGreaterThanOrEqual(2));
    expect(hiddenByAncestor(command)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: sh("confirm") }));
    await waitFor(() => expect(consume).toHaveBeenCalledTimes(1));
    const prepareCalls = calls("shadow.operator.prepare") as Array<{ action: unknown; commitment: string }>;
    const consumeCalls = calls("shadow.operator.consume") as Array<{ operationId: string; continuation: string }>;
    expect(prepareCalls).toHaveLength(1);
    expect(consumeCalls[0]!.operationId).toBe(uuid);
    expect(consumeCalls[0]!.continuation).toMatch(/^[a-f0-9]{64}$/);
    cleanup();

    // Pending Cancel closes locally without calling consume or cancel.
    const freshState = shadowState({ configured: false, credentials: false, enrolled: false, mode: "off" });
    showShadow(freshState, { "shadow.state": () => freshState, "shadow.operator.prepare": prepare, "shadow.operator.consume": consume });
    await waitShadowLoaded();
    fireEvent.change(inputByLabel(sh("binary")), { target: { value: "/usr/bin/swarm-kernel" } });
    fireEvent.click(button(sh("configure")));
    await screen.findByText("swarm-kernel stage approve");
    fireEvent.click(screen.getByRole("button", { name: sh("cancel") }));
    await waitFor(() => expect(screen.queryByText("swarm-kernel stage approve")).toBeNull());
    expect(consume).toHaveBeenCalledTimes(1);
    expect(calls("shadow.operator.cancel")).toEqual([]);
    cleanup();

    // Waiting passphrase approval is a warning card directly below the state card, with Cancel sending shadow.operator.cancel.
    const waiting = shadowState({ approval: { state: "waiting", id: uuid, method: "reset", command: "approve command", expiresAt: Date.now() + 60_000 } });
    showShadow(waiting, { "shadow.operator.cancel": () => ({ cancelled: true }) });
    await waitShadowLoaded();
    expect(screen.getByText(sh("passphrase"))).toBeDefined();
    const approval = (answers.get("shadow.state") as { approval: { expiresAt: number } }).approval;
    expect(screen.getByText(sh("passphraseHelp", { method: "reset", time: new Date(approval.expiresAt).toLocaleString() }))).toBeDefined();
    const cancel = screen.getAllByRole("button", { name: sh("cancel") })[0]!;
    fireEvent.click(cancel);
    await waitFor(() => expect(calls("shadow.operator.cancel")).toHaveLength(1));
    expect(calls("shadow.operator.cancel")[0]).toEqual({ workspaceId: "wks", id: uuid });
  });

  it("shows diagnostics judgement first, rows in words, window details behind a disclosure, Open until, and keeps stage filter requests equal to baseline", async () => {
    const until = Date.now() + 15 * 60_000;
    showShadow(shadowState({ configured: true, credentials: true, enrolled: true, mode: "shadow", baseline: true, window: true }), {
      "shadow.operator.prepare": () => ({ operationId: uuid, expiresAt: Date.now() + 60_000, command: "open diagnostics" }),
      "shadow.operator.consume": () => ({ outcome: "pending", viewExpiresAt: until }),
      "shadow.operator.diagnostics": (input) => {
        const request = input as { windowId?: string; cursor?: string };
        if (request.cursor) return { windows: { windows: [win], next_cursor: "cur2" }, report: report(), localDrops: {} };
        if (request.windowId) return { windows: { windows: [win], next_cursor: "cur1" }, report: report(), localDrops: {} };
        return { windows: { windows: [win], next_cursor: "cur1" }, localDrops: {} };
      },
      "shadow.operator.stages": () => ({ stages: [stageRecord], next_cursor: "snext" }),
    });
    await waitShadowLoaded();
    fireEvent.click(button(sh("diagnostics")));
    await screen.findByText("open diagnostics");
    fireEvent.click(button(sh("confirm")));
    await waitFor(() => expect(calls("shadow.operator.diagnostics")).toHaveLength(1));
    expect(screen.getByText(sh("openUntil", { time: new Date(until).toLocaleString() }))).toBeDefined();
    // Open a window row -> report.
    const windowRow = screen.getAllByRole("button").find(el => /, open$/.test(attr(el, "aria-label")));
    expect(windowRow).toBeDefined();
    fireEvent.click(windowRow!);
    await waitFor(() => expect(calls("shadow.operator.diagnostics")).toHaveLength(2));
    expect(screen.getByText(sh("judgement"))).toBeDefined();
    expect(screen.getByText(/usable/i)).toBeDefined();
    // Clean operations are in one closed group with their number.
    const cleanGroup = screen.getByRole("button", { name: /17 operations without an unexplained difference/i });
    expect(attr(cleanGroup, "aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: /^spawn(?:,|$)/ })).toBeNull();
    fireEvent.click(cleanGroup);
    const spawn = await screen.findByRole("button", { name: /^spawn(?:,|$)/ });
    fireEvent.click(spawn);
    expect(await screen.findByText(/spawn · outcome/)).toBeDefined();
    expect(screen.getByText(sh("counts", { paired: 1, match: 1, expected_difference: 0, mismatch: 0, incomplete: 0, missing: 0, late: 0, expired: 0, dropped: 0, recorded_only: 0 }))).toBeDefined();
    // Window facts are behind Window details, not raw on the page before opening.
    expect(screen.queryByText(en.shadow.fact.host)).toBeNull();
    fireEvent.click(button(sh("windowDetails")));
    expect(await screen.findByText(en.shadow.fact.host)).toBeDefined();
    expect(screen.getByText(en.shadow.trustLabel.mixed)).toBeDefined();
    // More windows sends cursor request equal to baseline.
    fireEvent.click(button(sh("more")));
    await waitFor(() => expect(calls("shadow.operator.diagnostics")).toHaveLength(3));
    const diag = calls("shadow.operator.diagnostics") as Array<Record<string, unknown>>;
    expect(diag[0]).toMatchObject({ workspaceId: "wks" });
    expect(typeof diag[0]!.continuation).toBe("string");
    expect(diag[1]).toMatchObject({ workspaceId: "wks", windowId: win.window_id });
    expect(diag[2]).toMatchObject({ workspaceId: "wks", cursor: "cur1" });
    // Stage details: classification is a menu row; attempt ID and code are labelled fields; requests equal baseline.
    const stageDetails = screen.getByRole("button", { name: sh("stageDetails") });
    fireEvent.click(stageDetails);
    expect(await screen.findByText(sh("stageFilters"))).toBeDefined();
    const classification = screen.getByRole("button", { name: new RegExp("^" + sh("classification") + ",") });
    fireEvent.click(classification);
    await screen.findByRole("menu");
    fireEvent.click(screen.getAllByRole("menuitemradio").find(el => /^Mismatch/.test(attr(el, "aria-label")))!);
    fireEvent.click(button(sh("loadStages")));
    await waitFor(() => expect(calls("shadow.operator.stages")).toHaveLength(1));
    expect(calls("shadow.operator.stages")[0]).toMatchObject({ workspaceId: "wks", windowId: win.window_id, operation: "spawn", stage: "outcome", classification: "mismatch" });
    expect(screen.getByLabelText(sh("attemptFilter"))).toBeDefined();
    expect(screen.getByLabelText(sh("codeFilter"))).toBeDefined();
    fireEvent.change(screen.getByLabelText(sh("attemptFilter")), { target: { value: "att1" } });
    fireEvent.change(screen.getByLabelText(sh("codeFilter")), { target: { value: "some_code" } });
    fireEvent.click(button(sh("loadStages")));
    await waitFor(() => expect(calls("shadow.operator.stages")).toHaveLength(2));
    const attemptRequest = calls("shadow.operator.stages")[1] as Record<string, unknown>;
    expect(attemptRequest).toMatchObject({ workspaceId: "wks", windowId: win.window_id, attempt_id: "att1", code: "some_code" });
    expect(attemptRequest).not.toHaveProperty("operation");
  });

  it("keeps unmatched/incomplete/unpaired operations visible, folds clean ones into one closed group with a count, and makes Confirm secondary while differences are unexplained", async () => {
    const cleanCounts = { match: 2, expected_difference: 0, mismatch: 0, incomplete: 0, missing: 0, late: 0, expired: 0, dropped: 0, recorded_only: 0, no_evidence: false, by_code: {}, codes_truncated: false };
    const rows = shadowOperations.filter(operation => operation !== "apply").map(operation => ({
      operation, stage: "outcome" as const,
      counts: operation === "spawn" ? { ...cleanCounts, match: 0, mismatch: 1, by_code: { kernel_code: 1 } }
        : operation === "direct_send" ? { ...cleanCounts, match: 0, incomplete: 1 }
          : cleanCounts,
    }));
    const differing = { window: win, rows, gaps: [], gaps_truncated: false };
    const until = Date.now() + 120_000;
    showShadow(shadowState({ configured: true, credentials: true, enrolled: true, mode: "shadow", baseline: true, window: true }), {
      "shadow.operator.prepare": () => ({ operationId: uuid, expiresAt: Date.now() + 60_000, command: "open diagnostics" }),
      "shadow.operator.consume": () => ({ outcome: "pending", viewExpiresAt: until }),
      "shadow.operator.diagnostics": (input) => {
        const request = input as { windowId?: string };
        return request.windowId ? { windows: { windows: [win] }, report: differing, localDrops: {} } : { windows: { windows: [win] }, localDrops: {} };
      },
      "kernel.confirm-comparison": () => ({ state: "saved", differences: ["spawn"], missing: [] }),
    });
    await waitShadowLoaded();
    fireEvent.click(button(sh("diagnostics")));
    await screen.findByText("open diagnostics");
    fireEvent.click(button(sh("confirm")));
    await waitFor(() => expect(calls("shadow.operator.diagnostics")).toHaveLength(1));
    const windowRow = screen.getAllByRole("button").find(el => /, open$/.test(attr(el, "aria-label")));
    expect(windowRow).toBeDefined();
    fireEvent.click(windowRow!);
    await waitFor(() => expect(calls("shadow.operator.diagnostics")).toHaveLength(2));
    // Visible without opening: difference, incomplete and no-comparison operations (the missing observation names apply).
    expect(screen.getByRole("button", { name: /^spawn(?:,|$)/ })).toBeDefined();
    expect(screen.getByRole("button", { name: /^direct_send(?:,|$)/ })).toBeDefined();
    expect(screen.getByText(sh("noEvidence", { operations: "apply" }))).toBeDefined();
    expect(screen.getByText(sh("different", { count: 1 }))).toBeDefined();
    // Clean operations are in one closed group with their number; not visible until that group opens.
    expect(screen.queryByRole("button", { name: /^feed(?:,|$)/ })).toBeNull();
    const cleanGroup = screen.getByRole("button", { name: /^14 operations without an unexplained difference/i });
    expect(attr(cleanGroup, "aria-expanded")).toBe("false");
    fireEvent.click(cleanGroup);
    expect(await screen.findByRole("button", { name: /^feed(?:,|$)/ })).toBeDefined();
    // Everything before confirming, including missing observations, stands above Confirm the report.
    const confirm = button(p("report.confirm"));
    expect(screen.getByText(sh("noEvidence", { operations: "apply" })).compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(sh("differs", { operations: "spawn" })).compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Confirm stays possible with unexplained differences, but is secondary.
    expect(isDisabled(confirm)).toBe(false);
    expect(ground(confirm)).not.toBe(accentGround);
    fireEvent.click(confirm);
    await waitFor(() => expect(calls("kernel.confirm-comparison")).toHaveLength(1));
    expect(calls("kernel.confirm-comparison")[0]).toMatchObject({ workspaceId: "wks", accept: [] });
  });
});

describe("10.13 Provider errors page", () => {
  it("puts the explanation as text above rows rather than a row, keeps the title single-sourced, names rows for screen readers and preserves save requests", async () => {
    const save = vi.fn(async (_values: unknown, _revision: string) => true);
    mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: [
      { provider: "claude", label: "Claude", enabled: true, status: "ready" },
      { provider: "claude-work", label: "Claude work", enabled: true, status: "ready" },
      { provider: "omp", enabled: true, status: "ready" },
    ] }) } });
    mockSettings.mockReturnValue({ status: "ready", values: { sameAs: { omp: "codex" } }, revision: "r1", saving: false, saveError: null, save });
    renderClient(<ProviderErrorsSettings {...({ theme: { colors }, layout } as any)} />);
    // The title belongs to SettingsSection; no duplicate title row is rendered here.
    expect(screen.queryByText(en.providerErrors.title)).toBeNull();
    const hint = await screen.findByText(en.providerErrors.hint);
    expect(hint.parentElement?.textContent).not.toContain(en.providerErrors.title);
    const row = await screen.findByLabelText("Claude work (claude-work)") as unknown as { value: string; options: Array<{ value: string; textContent: string }> };
    const rowOmp = await screen.findByLabelText("omp") as unknown as { value: string };
    // The explanation is above the rows, not a row of its own.
    expect(hint.compareDocumentPosition(row as unknown as Element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(Array.from(row.options).map(option => option.value)).toEqual(["", "claude", "codex", "opencode", "agy", "pi"]);
    expect(Array.from(row.options).map(option => option.textContent)).toEqual([en.providerErrors.none,
      translate("providerErrors.like", { name: "Claude" }), translate("providerErrors.like", { name: "Codex" }),
      translate("providerErrors.like", { name: "OpenCode" }), translate("providerErrors.like", { name: "agy" }), translate("providerErrors.like", { name: "Pi" })]);
    // Each row has the provider as its name; choices save the same request with revision.
    expect(rowOmp.value).toBe("codex");
    fireEvent.change(row as never, { target: { value: "claude" } });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]).toEqual([{ sameAs: { omp: "codex", "claude-work": "claude" } }, "r1"]);
    // A provider gone from the host keeps its choice and says "Not on this host now" as second line.
    cleanup();
    showProviderErrors([{ provider: "claude", label: "Claude", enabled: true, status: "ready" }], { values: { sameAs: { gone: "claude" } } }, save);
    expect((await screen.findByLabelText("gone") as unknown as { value: string }).value).toBe("claude");
    expect(screen.getByText(en.providerErrors.missing)).toBeDefined();
    // Errors are shown where they happened; a failed save is at the changed provider, not a separate row above.
    cleanup();
    showProviderErrors([{ provider: "claude", label: "Claude", enabled: true, status: "ready" }], { status: "error", values: undefined, error: "x" }, save);
    expect(await screen.findByText(en.providerErrors.loadFailed)).toBeDefined();
    cleanup();
    showProviderErrors([{ provider: "omp", enabled: true, status: "ready" }], { saveError: "x", values: { sameAs: {} } }, save);
    expect(await screen.findByText(en.providerErrors.saveFailed)).toBeDefined();
    cleanup();
    // Saving then failing in this view shows the error at the provider row that was changed.
    const failSave = vi.fn(async () => { mockSettings.mockReturnValue({ status: "ready", values: { sameAs: {} }, revision: "r1", saving: false, saveError: "x", save: failSave }); return false; });
    mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: [{ provider: "omp", enabled: true, status: "ready" }] }) } });
    mockSettings.mockReturnValue({ status: "ready", values: { sameAs: {} }, revision: "r1", saving: false, saveError: null, save: failSave });
    renderClient(<ProviderErrorsSettings {...({ theme: { colors }, layout } as any)} />);
    const omp = await screen.findByLabelText("omp") as unknown as HTMLSelectElement;
    fireEvent.change(omp, { target: { value: "codex" } });
    await waitFor(() => expect(failSave).toHaveBeenCalledTimes(1));
    const saveFailure = await screen.findByText(en.providerErrors.saveFailed);
    expect(omp.parentElement?.textContent).toContain(en.providerErrors.saveFailed);
    expect(screen.getAllByText(en.providerErrors.saveFailed)).toHaveLength(1);
    expect(saveFailure).toBeDefined();
    cleanup();
    showProviderErrors([{ provider: "claude", label: "Claude", enabled: true, status: "ready" }, { provider: "omp", enabled: true, status: "ready" }], { saving: true, values: { sameAs: {} } }, save);
    expect((await screen.findByLabelText("omp") as unknown as { disabled: boolean }).disabled).toBe(true);
  });
});

function showProviderErrors(entries: object[], settings: object, save: (values: unknown, revision: string) => Promise<boolean>) {
  mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries }) } });
  mockSettings.mockReturnValue({ status: "ready", values: { sameAs: {} }, revision: "r1", saving: false, saveError: null, save, ...settings });
  renderClient(<ProviderErrorsSettings {...({ theme: { colors }, layout } as any)} />);
}
