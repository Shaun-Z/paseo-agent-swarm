import { describe, expect, it } from "vitest";
import { panelView, reasonText, reasonValues, type PanelView } from "../client/kernel-texts";
import { switchRefusals, type KernelState, type SwitchCheck } from "../shared/kernel-rpc";
import { en } from "../shared/messages";
import { baselinePanelView, baselineSwitchRefusals } from "./ui-s4-baseline-data";

type Resource = Record<string, unknown>;
const lookup = (resource: unknown, key: string): unknown => key.split(".").reduce<unknown>((value, part) =>
  value && typeof value === "object" && part in value ? (value as Resource)[part] : undefined, resource);
const t = (key: string, values: Record<string, unknown> = {}) => {
  const plural = typeof values.count === "number" ? lookup(en, `${key}_${values.count === 1 ? "one" : "other"}`) : undefined;
  const message = plural ?? lookup(en, key);
  if (typeof message !== "string") throw new Error(`Missing English translation: ${key}`);
  return message.replace(/{{\s*(\w+)\s*}}/g, (placeholder, name: string) => Object.hasOwn(values, name) ? String(values[name]) : placeholder);
};
const p = (key: string, values?: Record<string, unknown>) => t(`kernelPanel.${key}`, values);
const paseo: KernelState = { charge: "paseo", enrolled: true, missing: [], supported: true, reloads: [], decisions: { items: [] }, stranded: [] };
const inCharge: KernelState = { ...paseo, charge: "kernel", kernel: { answers: true, returned: false, confirmedAt: 5, waiting: 2, uncertain: 1, delivery: { state: "running", since: 4 } } };
const ready: SwitchCheck = { digest: "sha256:shown", reasons: [], waiting: [{ seq: 4, from: "lead", to: "dev", summary: "Wait for me" }],
  sessions: [{ memberId: "lead", agentId: "a1", provider: "claude", backgroundWork: 2 }, { memberId: "dev", agentId: "a2", provider: "codex" }] };
const run = (value: Partial<NonNullable<KernelState["run"]>>): KernelState["run"] => ({ to: "kernel", running: true, committed: false, ...value });
const silent = { answers: false, returned: false, confirmedAt: 5 };
const cases: [string, KernelState, SwitchCheck | undefined][] = [
  ["no settings", { ...paseo, missing: ["kernelHome"] }, undefined],
  ["another platform", { ...paseo, supported: false, missing: ["kernelHome"] }, undefined],
  ["no enrolment", { ...paseo, enrolled: false }, undefined],
  ["no check yet", paseo, undefined],
  ["ready", paseo, ready],
  ["a reason", paseo, { ...ready, reasons: [{ reason: "baseline_missing" }] }],
  ["unreadable records", { ...paseo, charge: "closed", blocked: "fence_untrusted", run: run({ running: false }) }, undefined],
  ["just started", { ...paseo, run: run({}) }, undefined],
  ["closing", { ...paseo, charge: "closed", run: run({ step: "closing" }) }, undefined],
  ["an approval for a switch", { ...paseo, charge: "closed", run: run({ step: "approving" }) }, undefined],
  ["an approval for a hand-back", { ...inCharge, run: run({ to: "native", step: "approving" }) }, undefined],
  ["moving", { ...paseo, charge: "closed", run: run({ step: "moving" }) }, undefined],
  ["moving after the commit", { ...paseo, charge: "closed", run: run({ step: "moving", committed: true }) }, undefined],
  ["draining", { ...paseo, charge: "closed", run: run({ to: "native", step: "draining", until: 9 }) }, undefined],
  ["finishing", { ...paseo, charge: "closed", run: run({ step: "finishing", committed: true }) }, undefined],
  ["cancelling a hand-back", { ...paseo, charge: "closed", run: run({ to: "native", step: "cancelling" }) }, undefined],
  ["reading the ledger", { ...paseo, charge: "closed", run: run({ to: "native", step: "reading", command: "swarm show" }) }, undefined],
  ["an interrupted switch", { ...paseo, charge: "closed", run: run({ running: false }) }, undefined],
  ["an interrupted hand-back without a kernel", { ...paseo, charge: "closed", run: run({ to: "native", running: false }), decisions: { items: [], refusal: "kernel_unavailable" } }, undefined],
  ["an unknown begin", { ...paseo, charge: "closed", run: run({ running: false }), failed: "begin_unresolved" }, undefined],
  ["a committed switch", { ...paseo, charge: "closed", run: run({ running: false, committed: true }) }, undefined],
  ["a committed hand-back", { ...paseo, charge: "closed", run: run({ to: "native", running: false, committed: true }) }, undefined],
  ["a kernel that is needed once", { ...paseo, charge: "closed", run: run({ running: false, committed: true }), failed: "kernel_required" }, undefined],
  ["the kernel in charge", inCharge, undefined],
  ["a silent kernel", { ...inCharge, kernel: silent, decisions: { items: [], refusal: "kernel_unavailable" } }, undefined],
  ["a kernel that refuses the token", { ...inCharge, kernel: silent, decisions: { items: [], refusal: "credential_rejected" } }, undefined],
  ["a hand-back in the terminal", { ...inCharge, kernel: { answers: true, returned: true } }, undefined],
];

describe("UI-S4 baseline texts and actions recorded on 9976e0d", () => {
  it("keeps every panelView state sentence, offered primary/secondary button and attention exactly as before", () => {
    expect(cases).toHaveLength(27);
    for (const [name, state, check] of cases) {
      const view: PanelView = panelView(state, check);
      const missing = state.missing.map(entry => p(`setting.${entry}`)).join(", ");
      const sentence = p(`state.${view.state}`, { missing, time: state.run?.until === undefined ? "" : new Date(state.run.until).toLocaleString() });
      const expected = baselinePanelView[name as keyof typeof baselinePanelView];
      expect(view.state, name).toBe(expected.stateKey);
      expect(view.primary ?? null, `${name}: primary`).toBe(expected.primary);
      expect(view.secondary, `${name}: secondary`).toEqual(expected.secondary);
      expect(!!view.attention, `${name}: attention`).toBe(expected.attention);
      // The two approved 10.14 sentence changes (old-new.md): missing settings now stand as a list in step 1;
      // unreachable points to the reason below. Every other state sentence is unchanged from the baseline.
      const approved = name === "no settings" ? "Paseo is in charge. The kernel is not set up on this host yet."
        : name === "a kernel that refuses the token" ? "The kernel is in charge, but this plugin cannot work with it. The reason is below."
          : expected.sentence;
      expect(sentence, `${name}: sentence`).toBe(approved);
    }
  });

  it("keeps every switchRefusals code's visible text and shown selectable code as before", () => {
    expect(switchRefusals).toHaveLength(baselineSwitchRefusals.length);
    const values = { ...reasonValues({}), fields: "", limits: "", role: `${p("role.operator")} / ${p("role.driver")}` };
    for (const expected of baselineSwitchRefusals) {
      const code = expected.code;
      const key = reasonText(code, en.kernelPanel.reason, true);
      expect(key, code).toBe(expected.textKey);
      expect(p(`reason.${key}`, values), code).toBe(expected.text);
      expect(p("code", { code }), code).toBe(expected.codeShown);
    }
  });
});
