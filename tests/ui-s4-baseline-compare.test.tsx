// @vitest-environment jsdom
// Verifier baseline comparison for UI-S4: exact requests, values, order and conditions equal the immutable
// baseline recorded on 9976e0d (/tmp/verifier-s4-baseline.json, SHA-256 1de07188...).
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockCopyText, mockPaseo, mockRpc, mockSettings, renderClient, translate } from "./helpers/render-client";
import { KernelPanel } from "../client/KernelPanel";
import { ShadowPanel } from "../client/ShadowPanel";
import { ProviderErrorsSettings } from "../client/ProviderErrorsSettings";
import { KernelPanelLink } from "../client/KernelNotice";
import { behaviourDifferences, type DecisionItem, type KernelState, type SwitchCheck } from "../shared/kernel-rpc";
import { en } from "../shared/messages";

const colors = {
  surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#18181b", foregroundMuted: "#71717a",
  accent: "#20744a", accentForeground: "#ffffff", statusSuccess: "#16a34a", statusWarning: "#d97706", statusDanger: "#dc2626",
} as never;
const layout = { compact: false, width: 1000, height: 800 } as never;
const t = translate;
const p = (key: string, values?: Record<string, unknown>) => translate(`kernelPanel.${key}`, values);
const sh = (key: string, values?: Record<string, unknown>) => translate(`shadow.${key}`, values);
const clean = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
const calls = (name: string) => mockRpc.mock.calls.filter(([called]) => called === name).map(([, input]) => clean(input));
const sanitize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, typeof item === "string" && /^[a-f0-9]{64}$/.test(item) && ["continuation", "commitment"].includes(key) ? `<${key}:64>` : sanitize(item),
  ]));
  return value;
};
const attr = (element: unknown, name: string) => (element as { getAttribute?(key: string): string | null }).getAttribute?.(name) ?? "";
const isDisabled = (element: unknown) => attr(element, "aria-disabled") === "true";
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const stepByNumber = (n: number) => screen.queryAllByLabelText(/^Step \d+ of \d+/).find(el => attr(el, "aria-label").startsWith(`Step ${n} of`));
const openStep = (n: number, title: string) => {
  const el = stepByNumber(n);
  if (!el) throw new Error(`Step ${n} was not found.`);
  expect(attr(el, "aria-label")).toContain(title);
  fireEvent.click(el);
};
const openKernelMenu = async () => {
  fireEvent.click(screen.getAllByRole("button").find(el => /more actions/i.test(attr(el, "aria-label")))!);
  await screen.findByRole("menu");
  return within(screen.getByRole("menu"));
};

const paseo: KernelState = { charge: "paseo", enrolled: true, missing: [], supported: true, reloads: [], decisions: { items: [] }, stranded: [] };
const inCharge: KernelState = { ...paseo, charge: "kernel", kernel: { answers: true, returned: false, confirmedAt: 5, waiting: 2, uncertain: 1, delivery: { state: "running", since: 4 } } };
const ready: SwitchCheck = { digest: "sha256:shown", reasons: [], waiting: [{ seq: 4, from: "lead", to: "dev", summary: "Wait for me" }],
  sessions: [{ memberId: "lead", agentId: "a1", provider: "claude", backgroundWork: 2 }, { memberId: "dev", agentId: "a2", provider: "codex" }] };
const run = (value: Partial<NonNullable<KernelState["run"]>>): KernelState["run"] => ({ to: "kernel", running: true, committed: false, ...value });
const silent = { answers: false, returned: false, confirmedAt: 5 };
const answers = new Map<string, unknown>();
const showKernel = (state: KernelState, extra: { openShadow?(): void } = {}) => {
  answers.set("kernel.state", state);
  return renderClient(<KernelPanel {...({ workspaceId: "wks", theme: { colors }, layout, openShadow: extra.openShadow } as any)} />);
};
const waitText = (text: string | RegExp) => screen.findByText(text);

const uuid = "4f2a91c0-1d2e-4f3a-8b4c-5d6e7f809102";
const shadowBase = { supported: true, mode: "off" as const, enrolled: true, baseline: false, window: false, configured: true, credentials: true, connection: "connected", lastReceipt: 5, baselineExpired: false };
const shadowState = (state: object = {}) => ({ ...shadowBase, ...state });
const showShadow = (state: object, rpc: Record<string, (input: unknown) => unknown> = {}, onKernel?: () => void) => {
  answers.clear();
  answers.set("shadow.state", state);
  for (const [key, value] of Object.entries(rpc)) answers.set(key, value);
  return renderClient(<KernelPanelLink.Provider value={onKernel}><ShadowPanel {...({ workspaceId: "wks", theme: { colors }, layout } as any)} /></KernelPanelLink.Provider>);
};
const waitShadow = async () => {
  await screen.findByText(sh("title"));
  await waitFor(() => expect(screen.queryByText(sh("loading"))).toBeNull());
};
const win = { window_id: "win_0000000000000000000000000", state: "open" as const, opened_at: 1, policy_revision: 1, mode_revision: 1, control_revision: 1,
  observer: "obs_0000000000000000000000000", open_operation_id: "open1", baseline_trusted: true, control_rollback: false, comparator_version: "v1",
  trust: { host: "mixed" as const, members_sandboxed: false, operator_approved_baseline: true },
  captures: [{ run_id: "r", count: 1, min_ordinal: 1, max_ordinal: 1, ordinal_gaps: 0, ordinal_duplicates: 0 }], captures_truncated: false };
const report = (missingOperation?: string) => ({
  window: win,
  rows: ["direct_send", "capped_send", "drain", "expiry", "agent_open", "agent_turn", "agent_archive", "spawn", "spawn_approval", "terminate",
    "model_guide", "apply", "reset", "reconnect", "restore", "feed", "status"].filter(operation => operation !== missingOperation).map(operation => ({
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

describe("UI-S4 baseline compare: kernel requests, values, order and conditions", () => {
  it("keeps kernel.check, the switch start (digest/confirmed/endBackgroundWork/giveUp), and hand-back held list + seen/unknown", async () => {
    const switchCheck: SwitchCheck = { ...ready, digest: "sha256:digest-a", waiting: [...ready.waiting, { seq: 9, from: "lead", to: "qa", summary: "Later", out: true }] };
    answers.set("kernel.check", switchCheck);
    answers.set("kernel.start", { state: "started" });
    showKernel(paseo);
    await waitText(p("state.ready"));
    await waitFor(() => expect(calls("kernel.check")).toEqual([{ workspaceId: "wks" }]));
    fireEvent.click(button(p("button.switch")));
    const dialog = within(screen.getByRole("dialog"));
    // Give up is required before the switch with stopped-member messages; both switches send the same values.
    expect(isDisabled(dialog.getByRole("button", { name: p("button.switch") }))).toBe(true);
    fireEvent.click(dialog.getByLabelText(p("ask.giveUp")));
    fireEvent.click(dialog.getByLabelText(p("ask.endBackground")));
    expect(isDisabled(dialog.getByRole("button", { name: p("button.switch") }))).toBe(false);
    fireEvent.click(dialog.getByRole("button", { name: p("button.switch") }));
    await waitFor(() => expect(calls("kernel.start")).toHaveLength(1));
    expect(calls("kernel.start")[0]).toEqual({ to: "kernel", workspaceId: "wks", digest: "sha256:digest-a", confirmed: [...behaviourDifferences], endBackgroundWork: true, giveUp: true });
    cleanup();

    mockRpc.mockClear();
    answers.clear();
    answers.set("kernel.check", ready);
    answers.set("kernel.start", { state: "started" });
    answers.set("kernel.held", { state: "read", messages: [{ seq: 4, from: "lead", to: "dev", summary: "Wait" }, { seq: 5, from: "dev", to: "lead", summary: "Back" }] });
    showKernel(inCharge);
    await waitText(p("state.kernel"));
    fireEvent.click(button(p("button.handBack")));
    const handDialog = within(await screen.findByRole("dialog", { name: p("ask.handBack") }));
    await handDialog.findByText(p("ask.held", { count: 2 }));
    expect(calls("kernel.held")[0]).toEqual({ workspaceId: "wks" });
    fireEvent.click(handDialog.getByRole("button", { name: p("button.handBack") }));
    await waitFor(() => expect(calls("kernel.start")).toHaveLength(1));
    expect(calls("kernel.start")[0]).toEqual({ to: "native", workspaceId: "wks", seen: [4, 5] });
    cleanup();

    mockRpc.mockClear();
    answers.clear();
    answers.set("kernel.check", ready);
    answers.set("kernel.start", { state: "started" });
    answers.set("kernel.held", { state: "unknown" });
    showKernel(inCharge);
    await waitText(p("state.kernel"));
    fireEvent.click(button(p("button.handBack")));
    const unknownDialog = within(await screen.findByRole("dialog", { name: p("ask.handBack") }));
    await unknownDialog.findByText(p("ask.heldUnknown"));
    fireEvent.click(unknownDialog.getByRole("button", { name: p("button.handBack") }));
    await waitFor(() => expect(calls("kernel.start")).toHaveLength(1));
    expect(calls("kernel.start")[0]).toEqual({ to: "native", workspaceId: "wks" });
  });

  it("keeps kernel.run cancel, continue, commands and prepare_again for the same conditions", async () => {
    answers.set("kernel.run", { state: "started" });
    showKernel({ ...inCharge, run: run({ to: "native", step: "approving", command: "swarm-kernel operator approve", until: 9 }) });
    await waitText("swarm-kernel operator approve");
    fireEvent.click(button(p("button.cancelHandback")));
    await waitFor(() => expect(calls("kernel.run")).toEqual([{ workspaceId: "wks", action: "cancel" }]));
    cleanup();

    mockRpc.mockClear();
    answers.clear();
    answers.set("kernel.check", ready);
    answers.set("kernel.run", { state: "started" });
    showKernel({ ...paseo, charge: "closed", run: run({ running: false }) });
    await waitText(p("state.interrupted"));
    fireEvent.click(button(p("button.continue")));
    await waitFor(() => expect(calls("kernel.run")).toEqual([{ workspaceId: "wks", action: "continue" }]));
    cleanup();

    mockRpc.mockClear();
    answers.clear();
    answers.set("kernel.check", ready);
    answers.set("kernel.run", { state: "commands", status: "one", prepare: "two", downgrade: "three" });
    showKernel({ ...inCharge, kernel: silent, decisions: { items: [], refusal: "kernel_unavailable" } });
    await waitText(p("state.silent"));
    fireEvent.click(button(p("button.commands")));
    await screen.findByText("two");
    fireEvent.click(button(p("button.prepareAgain")));
    await waitFor(() => expect(calls("kernel.run")).toEqual([
      { workspaceId: "wks", action: "commands" },
      { workspaceId: "wks", action: "prepare_again" },
    ]));
  });

  it("keeps the same continuation for kernel.decide repeats and kernel.withdraw", async () => {
    const item: DecisionItem = { kind: "message", id: "message:1", state: "a".repeat(64), seq: 7, from: "lead", memberId: "dev", agentId: "a2", summary: "Please look",
      known: "paseo_accepted", choices: ["settled", "send_again"] };
    let decideStep = 0;
    answers.set("kernel.decide", () => {
      decideStep++;
      return decideStep === 1 ? { state: "approval", command: "approve this", expiresAt: 9, passphrase: true } : { state: "decided" };
    });
    answers.set("kernel.state", { ...inCharge, decisions: { items: [item] } });
    showKernel({ ...inCharge, decisions: { items: [item] } });
    await waitText(p("decide.message", { seq: 7, from: "lead", to: "dev", summary: "Please look" }));
    fireEvent.click(button(p("choice.settled")));
    await screen.findByText("approve this");
    fireEvent.click(button(p("button.approved")));
    await screen.findByText(p("answer.decided"));
    const decideRequests = calls("kernel.decide") as Array<Record<string, unknown>>;
    expect(sanitize(decideRequests)).toEqual([
      { workspaceId: "wks", id: "message:1", state: item.state, choice: "settled", continuation: "<continuation:64>" },
      { workspaceId: "wks", id: "message:1", state: item.state, choice: "settled", continuation: "<continuation:64>" },
    ]);
    expect(decideRequests[0]!.continuation).toBe(decideRequests[1]!.continuation);
    cleanup();

    mockRpc.mockClear();
    answers.clear();
    answers.set("kernel.check", ready);
    answers.set("kernel.decide", { state: "approval", command: "approve this", expiresAt: 9, passphrase: true });
    answers.set("kernel.withdraw", { state: "withdrawn" });
    answers.set("kernel.state", { ...inCharge, decisions: { items: [item] } });
    showKernel({ ...inCharge, decisions: { items: [item] } });
    await waitText(p("decide.message", { seq: 7, from: "lead", to: "dev", summary: "Please look" }));
    fireEvent.click(button(p("choice.settled")));
    await screen.findByText("approve this");
    fireEvent.click(button(p("button.cancel")));
    await waitFor(() => expect(calls("kernel.withdraw")).toHaveLength(1));
    const withdraw = calls("kernel.withdraw")[0] as { continuation: string };
    const decide = calls("kernel.decide")[0] as { continuation: string };
    expect(sanitize(withdraw)).toEqual({ workspaceId: "wks", id: "message:1", state: item.state, choice: "settled", continuation: "<continuation:64>" });
    expect(withdraw.continuation).toBe(decide.continuation);
  });

  it("keeps kernel.reload background endBackgroundWork, unclear acceptedUnclear, and failed direct without a question", async () => {
    answers.set("kernel.reload", { state: "requested" });
    const reloads = [
      { memberId: "lead", agentId: "a1", cause: "background_commands", count: 2 },
      { memberId: "dev", agentId: "a2", cause: "message_unclear", own: [], others: [8, 9] },
      { memberId: "qa", agentId: "a3", cause: "failed" },
    ];
    showKernel({ ...inCharge, reloads: reloads as never });
    await waitText(p("reload.title"));
    fireEvent.click(screen.getAllByRole("button", { name: p("reload.end") })[0]!);
    let dialog = within(screen.getByRole("dialog", { name: p("reload.askEnd", { member: "lead" }) }));
    fireEvent.click(dialog.getByRole("button", { name: p("reload.end") }));
    await waitFor(() => expect(calls("kernel.reload")).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(isDisabled(screen.getAllByRole("button", { name: p("reload.now") })[0]!)).toBe(false));
    fireEvent.click(screen.getAllByRole("button", { name: p("reload.now") })[0]!);
    dialog = within(screen.getByRole("dialog", { name: p("reload.askUnclear", { member: "dev", numbers: "#8, #9" }) }));
    fireEvent.click(dialog.getByRole("button", { name: p("reload.now") }));
    await waitFor(() => expect(calls("kernel.reload")).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(isDisabled(screen.getAllByRole("button", { name: p("reload.now") })[1]!)).toBe(false));
    fireEvent.click(screen.getAllByRole("button", { name: p("reload.now") })[1]!);
    await waitFor(() => expect(calls("kernel.reload")).toHaveLength(3));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls("kernel.reload")).toEqual([
      { workspaceId: "wks", agentId: "a1", endBackgroundWork: true },
      { workspaceId: "wks", agentId: "a2", acceptedUnclear: [8, 9] },
      { workspaceId: "wks", agentId: "a3" },
    ]);
  });

  it("keeps kernel.check-settings and settings.save, including the second Save with the new folder click after left behind", async () => {
    let checked = 0;
    answers.set("kernel.check-settings", () => {
      checked++;
      return checked === 1 ? { suggested: {}, left: [], problems: [] }
        : { suggested: {}, left: ["alpha", "beta"], problems: [] };
    });
    const save = vi.fn(async () => true);
    mockSettings.mockReturnValue({ status: "ready", values: { kernelHome: "/old", binaryPath: "/bin/kernel" }, revision: "r1", saving: false, saveError: null, save });
    showKernel({ ...paseo, missing: ["driverTokenPath"] });
    await waitText(p("state.missing"));
    fireEvent.click(screen.getAllByRole("button", { name: new RegExp(p("button.paths") + "|Enter the kernel paths") })[0]!);
    const dialog = within(await screen.findByRole("dialog"));
    await dialog.findByLabelText(p("setting.kernelHome"));
    fireEvent.change(dialog.getByLabelText(p("setting.kernelHome")), { target: { value: "/new" } });
    fireEvent.change(dialog.getByLabelText(p("setting.driverTokenPath")), { target: { value: "/d" } });
    const saveButton = () => dialog.getByRole("button", { name: new RegExp(`^(${p("button.save")}|${p("button.saveAnyway")})$`) });
    await waitFor(() => expect(isDisabled(saveButton())).toBe(false));
    fireEvent.click(saveButton());
    expect(await dialog.findByText(p("hint.leftBehind", { teams: "alpha, beta" }))).toBeDefined();
    expect(save).not.toHaveBeenCalled();
    expect(dialog.getByRole("button", { name: p("button.saveAnyway") })).toBeDefined();
    // React Native Web gives a button its new state in an effect, after the page shows it.
    await act(async () => {});
    fireEvent.click(dialog.getByRole("button", { name: p("button.saveAnyway") }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const values = { kernelHome: "/new", binaryPath: "/bin/kernel", driverTokenPath: "/d" };
    expect(calls("kernel.check-settings")).toEqual([{}, { values }, { values }]);
    expect(save.mock.calls[0]).toEqual([values, "r1"]);
  });
});

describe("UI-S4 baseline compare: Shadow requests, values and order", () => {
  it("keeps prepare and consume for all seven Shadow actions with the same action values and continuation", async () => {
    const expected: Record<string, Record<string, unknown>> = {
      configure: { action: "configure", path: "/usr/bin/swarm-kernel", sha256: "a".repeat(64) },
      start: { action: "start" },
      credentials: { action: "credentials" },
      enrol: { action: "enrol", workspaceId: "wks" },
      mode: { action: "mode", workspaceId: "wks", mode: "shadow", host: "isolated", membersSandboxed: true },
      apply: { action: "apply", workspaceId: "wks" },
      diagnostics: { action: "diagnostics", workspaceId: "wks" },
    };
    const cases: Array<{ name: string; state: object; perform: () => void | Promise<void> }> = [
      { name: "configure", state: shadowState({ configured: false, credentials: false, enrolled: false }), perform: () => {
        fireEvent.change(screen.getByLabelText(sh("binary")), { target: { value: "/usr/bin/swarm-kernel" } });
        fireEvent.change(screen.getByLabelText(sh("pin")), { target: { value: "a".repeat(64) } });
        fireEvent.click(button(sh("configure")));
      } },
      { name: "start", state: shadowState(), perform: () => {
        openStep(2, en.shadow.step.tokens.title);
        fireEvent.click(button(sh("start")));
      } },
      { name: "credentials", state: shadowState(), perform: () => {
        openStep(2, en.shadow.step.tokens.title);
        fireEvent.click(button(sh("credentials")));
      } },
      { name: "enrol", state: shadowState({ enrolled: false }), perform: () => fireEvent.click(button(sh("enrol"))) },
      { name: "mode", state: shadowState({ enrolled: true, mode: "off" }), perform: async () => {
        fireEvent.click(screen.getByRole("button", { name: new RegExp("^" + sh("trust")) }));
        await screen.findByRole("menu");
        fireEvent.click(screen.getAllByRole("menuitemradio").find(el => /^Isolated/.test(attr(el, "aria-label")))!);
        fireEvent.click(screen.getByRole("switch", { name: sh("sandboxedMembers") }));
        fireEvent.click(button(sh("enable")));
      } },
      { name: "apply", state: shadowState({ enrolled: true, mode: "shadow", baseline: false }), perform: () => fireEvent.click(button(sh("apply"))) },
      { name: "diagnostics", state: shadowState({ enrolled: true, mode: "shadow" }), perform: () => {
        openStep(6, en.shadow.step.compare.title);
        fireEvent.click(button(sh("diagnostics")));
      } },
    ];
    for (const entry of cases) {
      cleanup();
      mockRpc.mockClear();
      const prepareCalls: unknown[] = [], consumeCalls: unknown[] = [];
      showShadow(entry.state, {
        "shadow.operator.prepare": (input: unknown) => {
          prepareCalls.push(clean(input));
          return { operationId: uuid, expiresAt: Date.now() + 60_000, command: "swarm-kernel operator approve", detail: `detail for ${entry.name}` };
        },
        "shadow.operator.consume": (input: unknown) => {
          consumeCalls.push(clean(input));
          return { outcome: "complete" };
        },
      });
      await waitShadow();
      await entry.perform();
      expect(await screen.findByText("swarm-kernel operator approve")).toBeDefined();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByRole("button", { name: sh("confirm") })).toBeDefined();
      expect(screen.getByRole("button", { name: sh("cancel") })).toBeDefined();
      fireEvent.click(button(sh("confirm")));
      await waitFor(() => expect(consumeCalls).toHaveLength(1));
      const prep = prepareCalls[0] as { action: unknown; commitment: string };
      const consumed = consumeCalls[0] as { operationId: string; continuation: string };
      expect(prep.action, `${entry.name}: action`).toEqual(expected[entry.name]);
      expect(sanitize(prep), `${entry.name}: prepare`).toEqual({ action: expected[entry.name], commitment: "<commitment:64>" });
      expect(sanitize(consumed), `${entry.name}: consume`).toEqual({ operationId: uuid, continuation: "<continuation:64>" });
    }
  });

  it("keeps shadow.operator.cancel and its request", async () => {
    showShadow(shadowState({ approval: { state: "waiting", id: uuid, method: "reset", command: "swarm-kernel operator approve", expiresAt: Date.now() + 60_000 } }), {
      "shadow.operator.cancel": () => ({ cancelled: true }),
    });
    await waitShadow();
    await screen.findByText(sh("passphrase"));
    expect(screen.getByText("swarm-kernel operator approve")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: sh("cancel") }));
    await waitFor(() => expect(calls("shadow.operator.cancel")).toHaveLength(1));
    expect(calls("shadow.operator.cancel")[0]).toEqual({ workspaceId: "wks", id: uuid });
  });

  it("keeps diagnostics initial, windowId and next-cursor requests", async () => {
    const until = Date.now() + 120_000;
    showShadow(shadowState({ enrolled: true, mode: "shadow", baseline: true, window: true }), {
      "shadow.operator.prepare": () => ({ operationId: uuid, expiresAt: Date.now() + 60_000, command: "open" }),
      "shadow.operator.consume": () => ({ outcome: "pending", viewExpiresAt: until }),
      "shadow.operator.diagnostics": (input) => {
        const request = input as { windowId?: string; cursor?: string };
        if (request.cursor) return { windows: { windows: [win], next_cursor: "cur2" }, report: report(), localDrops: {} };
        if (request.windowId) return { windows: { windows: [win], next_cursor: "cur1" }, report: report(), localDrops: {} };
        return { windows: { windows: [win], next_cursor: "cur1" }, localDrops: {} };
      },
    });
    await waitShadow();
    fireEvent.click(button(sh("diagnostics")));
    await screen.findByText("open");
    fireEvent.click(button(sh("confirm")));
    await waitFor(() => expect(calls("shadow.operator.diagnostics")).toHaveLength(1));
    let windowRow = screen.getAllByRole("button").find(el => /, open$/.test(attr(el, "aria-label")));
    expect(windowRow).toBeDefined();
    await waitFor(() => expect(isDisabled(windowRow)).toBe(false));
    fireEvent.click(windowRow!);
    await waitFor(() => expect(calls("shadow.operator.diagnostics")).toHaveLength(2));
    await waitFor(() => expect(isDisabled(button(sh("more")))).toBe(false));
    fireEvent.click(button(sh("more")));
    await waitFor(() => expect(calls("shadow.operator.diagnostics")).toHaveLength(3));
    expect(sanitize(calls("shadow.operator.diagnostics"))).toEqual([
      { workspaceId: "wks", continuation: "<continuation:64>" },
      { workspaceId: "wks", continuation: "<continuation:64>", windowId: win.window_id },
      { workspaceId: "wks", continuation: "<continuation:64>", cursor: "cur1" },
    ]);
  });

  const prepareConfirmation = async () => {
    const until = Date.now() + 120_000;
    showShadow(shadowState({ enrolled: true, mode: "shadow", baseline: true, window: true }), {
      "shadow.operator.prepare": () => ({ operationId: uuid, expiresAt: Date.now() + 60_000, command: "open diagnostics" }),
      "shadow.operator.consume": () => ({ outcome: "pending", viewExpiresAt: until }),
      "shadow.operator.diagnostics": (input) => {
        const request = input as { windowId?: string };
        return request.windowId ? { windows: { windows: [win] }, report: report("direct_send"), localDrops: {} }
          : { windows: { windows: [win], next_cursor: "cur1" }, localDrops: {} };
      },
      "shadow.operator.stages": () => ({ stages: [], next_cursor: "snext" }),
      "kernel.confirm-comparison": () => ({ state: "saved", differences: [], missing: [] }),
    });
    await waitShadow();
    fireEvent.click(button(sh("diagnostics")));
    await screen.findByText("open diagnostics");
    fireEvent.click(button(sh("confirm")));
    await waitFor(() => expect(calls("shadow.operator.diagnostics")).toHaveLength(1));
    const windowRow = screen.getAllByRole("button").find(el => /, open$/.test(attr(el, "aria-label")));
    await waitFor(() => expect(isDisabled(windowRow)).toBe(false));
    fireEvent.click(windowRow!);
    await waitFor(() => expect(calls("shadow.operator.diagnostics")).toHaveLength(2));
  };
  const openStages = async () => {
    await prepareConfirmation();
    // Stage details on spawn/outcome.
    fireEvent.click(screen.getByRole("button", { name: /operations without an unexplained difference/i }));
    await screen.findByRole("button", { name: /^spawn(?:,|$)/ });
    fireEvent.click(screen.getByRole("button", { name: /^spawn(?:,|$)/ }));
    await waitFor(() => expect(isDisabled(button(sh("stageDetails")))).toBe(false));
    fireEvent.click(button(sh("stageDetails")));
    await screen.findByText(sh("stageFilters"));
  };
  const loadStages = async (expectedCount: number) => {
    await waitFor(() => expect(isDisabled(button(sh("loadStages")))).toBe(false));
    fireEvent.click(button(sh("loadStages")));
    await waitFor(() => expect(calls("shadow.operator.stages").length).toBeGreaterThanOrEqual(expectedCount));
    await waitFor(() => expect(isDisabled(button(sh("loadStages")))).toBe(false));
  };
  const pickClassification = async (name: string) => {
    const classification = () => screen.getByRole("button", { name: new RegExp("^" + sh("classification") + ",") });
    await waitFor(() => expect(isDisabled(classification())).toBe(false));
    fireEvent.click(classification());
    await screen.findByRole("menu");
    fireEvent.click(screen.getAllByRole("menuitemradio").find(el => attr(el, "aria-label").startsWith(name))!);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  };
  const expectedStageRequests = (() => {
    const base = { workspaceId: "wks", windowId: win.window_id, continuation: "<continuation:64>" };
    return [
      { ...base, operation: "spawn", stage: "outcome" },
      { ...base, operation: "spawn", stage: "outcome", classification: "match" },
      { ...base, operation: "spawn", stage: "outcome", classification: "expected_difference" },
      { ...base, operation: "spawn", stage: "outcome", classification: "mismatch" },
      { ...base, operation: "spawn", stage: "outcome", classification: "incomplete" },
      { ...base, operation: "spawn", stage: "outcome", classification: "recorded_only" },
      { ...base, attempt_id: "att1", code: "some_code" },
      { ...base, attempt_id: "att1", code: "some_code", cursor: "snext" },
    ];
  })();
  it("keeps confirm accept with the diagnostics requests and continuation", async () => {
    await prepareConfirmation();
    // Confirm sends the accept list with the continuation.
    fireEvent.click(screen.getByRole("switch", { name: p("report.accept", { operation: "direct_send" }) }));
    fireEvent.click(button(p("report.confirm")));
    await waitFor(() => expect(calls("kernel.confirm-comparison")).toHaveLength(1));
    const confirmRequest = calls("kernel.confirm-comparison")[0] as { continuation: string };
    expect(sanitize(confirmRequest)).toEqual({ workspaceId: "wks", continuation: "<continuation:64>", accept: ["direct_send"] });
    expect(confirmRequest.continuation).toMatch(/^[a-f0-9]{64}$/);
  });
  it("keeps the all-classifications, match and expected-difference stage requests", async () => {
    await openStages();
    await pickClassification(sh("allClassifications"));
    await loadStages(1);
    for (const [index, key] of (["match", "expected_difference"] as const).entries()) {
      await pickClassification(sh(`classificationLabel.${key}`));
      await loadStages(2 + index);
    }
    expect(sanitize(calls("shadow.operator.stages"))).toEqual(expectedStageRequests.slice(0, 3));
  });
  it("keeps the mismatch, incomplete and recorded-only stage requests", async () => {
    await openStages();
    await pickClassification(sh("allClassifications"));
    await loadStages(1);
    for (const [index, key] of (["mismatch", "incomplete", "recorded_only"] as const).entries()) {
      await pickClassification(sh(`classificationLabel.${key}`));
      await loadStages(2 + index);
    }
    const stageRequests = sanitize(calls("shadow.operator.stages")) as Array<Record<string, unknown>>;
    expect(stageRequests).toEqual([expectedStageRequests[0], ...expectedStageRequests.slice(3, 6)]);
  });
  it("keeps the attempt/code filter, cursor and more-stages requests", async () => {
    await openStages();
    await pickClassification(sh("allClassifications"));
    await loadStages(1);
    fireEvent.change(screen.getByLabelText(sh("attemptFilter")), { target: { value: "att1" } });
    fireEvent.change(screen.getByLabelText(sh("codeFilter")), { target: { value: "some_code" } });
    await loadStages(2);
    await waitFor(() => expect(isDisabled(button(sh("moreStages")))).toBe(false));
    fireEvent.click(button(sh("moreStages")));
    await waitFor(() => expect(calls("shadow.operator.stages")).toHaveLength(3));
    const stageRequests = sanitize(calls("shadow.operator.stages")) as Array<Record<string, unknown>>;
    expect(stageRequests).toEqual([expectedStageRequests[0], expectedStageRequests[6], expectedStageRequests[7]]);
  });
});

describe("UI-S4 baseline compare: Provider errors save", () => {
  it("keeps the same choice values and save with revision", async () => {
    const save = vi.fn(async (_values: unknown, _revision: string) => true);
    mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: [
      { provider: "claude", label: "Claude", enabled: true, status: "ready" },
      { provider: "claude-work", label: "Claude work", enabled: true, status: "ready" },
      { provider: "omp", enabled: true, status: "ready" },
    ] }) } });
    mockSettings.mockReturnValue({ status: "ready", values: { sameAs: { omp: "codex" } }, revision: "r1", saving: false, saveError: null, save });
    renderClient(<ProviderErrorsSettings {...({ theme: { colors }, layout } as any)} />);
    const row = await screen.findByLabelText("Claude work (claude-work)") as unknown as { value: string; options: Array<{ value: string }> };
    expect(Array.from(row.options).map(option => option.value)).toEqual(["", "claude", "codex", "opencode", "agy", "pi"]);
    fireEvent.change(row as never, { target: { value: "claude" } });
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]).toEqual([{ sameAs: { omp: "codex", "claude-work": "claude" } }, "r1"]);
  });
});
