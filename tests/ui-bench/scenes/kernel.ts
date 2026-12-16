import { ago, now, paseo, type Json } from "../data";
import type { Scene, Step } from "../scenes";

const home = { charge: "paseo", enrolled: true, missing: [], supported: true, reloads: [], decisions: { items: [] }, stranded: [] };
const check = { reasons: [], waiting: [{ seq: 41, from: "backend", to: "reviewer", summary: "HANDOFF_TO_TEST: saved payment methods are ready for review" }],
  confirmation: { confirmedAt: ago(30), accepted: ["spawn_approval"] }, digest: "d", sessions: [{ memberId: "lead", agentId: "agent-lead", provider: "claude", backgroundWork: 2 }, { memberId: "docs", agentId: "agent-docs", provider: "opencode" }] };
const settings = { suggested: { kernelHome: "/home/dev/.local/share/swarm-kernel", binaryPath: "/home/dev/bin/swarm-kernel" }, left: [], problems: [] };
const kernel = (state: () => Json, steps: Step[] = [], rpc: Json = {}): Scene => ({ surface: "panel:swarm-kernel", steps,
  data: () => ({ paseo: paseo(), rpc: { "kernel.state": { ...home, ...state() }, "kernel.check": check, "kernel.check-settings": settings, ...rpc } as never }) });
const serves = () => ({ charge: "kernel", ledgerBytes: 4_300_000, kernel: { answers: true, confirmedAt: ago(0), waiting: 3, uncertain: 1, returned: false, delivery: { state: "running", since: ago(190) } } });
const hash = (digit: string) => digit.repeat(64);
const decisions = { items: [
  { kind: "message", id: "m1", state: hash("a"), seq: 57, from: "lead", memberId: "frontend", agentId: "agent-frontend", at: ago(9), summary: "Rebuild the payment step with the new form components", known: "unknown", choices: ["settled", "send_again"] },
  { kind: "action", id: "a1", state: hash("b"), action: "reset", memberId: "docs", agentId: "agent-docs", choices: ["try_again", "leave"] },
] };

const state = { supported: true, mode: "off", enrolled: false, baseline: false, window: false, configured: false, credentials: false, connection: "idle", baselineExpired: false };
const shadow = (extra: () => Json = () => ({}), steps: Step[] = [], rpc: Json = {}): Scene => ({ surface: "panel:swarm-shadow", steps,
  data: () => ({ paseo: paseo(), rpc: { "shadow.state": { ...state, ...extra() }, "shadow.operator.prepare": () => ({ operationId: "0b9f7a52-2c1e-4c5d-8d0a-6c5b7f3e1a90", expiresAt: now() + 600_000, command: "paseo-swarm-approve /home/dev/.paseo/plugin-data/paseo-agent-swarm/approvals/0b9f7a52.json" }), ...rpc } as never }) });
const opened = { "shadow.operator.consume": () => ({ outcome: "complete", viewExpiresAt: now() + 900_000 }) };
const openReport: Step[] = [{ click: "shadow.diagnostics" }, { click: "shadow.confirm" }];
const windowId = "win_01JF5QK8ZV3T7M2N4P6R8S0W1X", olderId = "win_01JF2A4B6C8D0E2F4G6H8J0K2M";
const counts = (value: Json) => ({ match: 0, expected_difference: 0, mismatch: 0, incomplete: 0, missing: 0, late: 0, expired: 0, dropped: 0, recorded_only: 0, no_evidence: false, by_code: {}, codes_truncated: false, ...value });
const windowOf = (extra: Json = {}) => ({ window_id: windowId, state: "open", opened_at: ago(190), policy_revision: 4, mode_revision: 2, control_revision: 11, observer: "obs_01JF5QK8ZV3T7M2N4P6R8S0W1X", open_operation_id: "op-1", baseline_trusted: true,
  control_rollback: false, comparator_version: "0.2/4", trust: { host: "sandboxed", members_sandboxed: true, operator_approved_baseline: true }, captures: [{ run_id: "run-1", count: 214, min_ordinal: 1, max_ordinal: 214, ordinal_gaps: 0, ordinal_duplicates: 0 }], captures_truncated: false, ...extra });
const operations = ["direct_send", "capped_send", "drain", "expiry", "agent_open", "agent_turn", "agent_archive", "spawn", "spawn_approval", "terminate", "model_guide", "apply", "reset", "reconnect", "restore", "feed", "status"];
const rows = (differs = false) => operations.filter(name => name !== "reset" && name !== "restore").map((operation, index) => ({ operation, stage: "submit", counts: counts({ match: 12 + index, ...(operation === "expiry" && { expected_difference: 2, by_code: { expiry_clock_source: 2 } }),
  ...(differs && operation === "direct_send" && { mismatch: 3, by_code: { recipient_not_granted: 2, body_limit: 1 } }), ...(differs && operation === "spawn" && { incomplete: 2 }) }) }));
const diagnostics = (report: Json = {}, rest: Json = {}) => ({ ...opened, "shadow.operator.diagnostics": { windows: { windows: [windowOf(report.window as Json), windowOf({ window_id: olderId, state: "closed", opened_at: ago(3000), closed_at: ago(190) })] },
  report: { rows: rows(), gaps: [], gaps_truncated: false, ...report, window: windowOf(report.window as Json) }, localDrops: {}, instrumented: 214, ...rest } });
const stage = (id: string, kind: Json, kernelOutcome: string) => ({ window_id: windowId, observation_id: id, attempt_id: `attempt-${id}`, operation: "direct_send", stage: "submit", observed_at: ago(40), recorded_at: ago(40), policy_revision: 4, native: { outcome: "allow" }, kernel: { outcome: kernelOutcome },
  classification: kind, comparator_version: "0.2/4", fact_high_water: 9, capture: { run_id: "run-1", ordinal: 7 }, observer: "obs_01JF5QK8ZV3T7M2N4P6R8S0W1X" });
const ready = { configured: true, credentials: true, enrolled: true, connection: "connected" };
const observing = { ...ready, mode: "shadow", baseline: true, window: true, lastReceipt: ago(2) };

export const kernelScenes: Record<string, Scene> = {
  "kernel-missing": kernel(() => ({ enrolled: false, missing: ["kernelHome", "binaryPath", "binarySha256", "operatorTokenPath", "driverTokenPath"] })),
  "kernel-paths": kernel(() => ({ enrolled: false, missing: ["kernelHome", "binaryPath", "binarySha256", "operatorTokenPath", "driverTokenPath"] }), [{ click: "kernelPanel.button.enterPaths" }]),
  "kernel-paths-problems": kernel(() => ({ enrolled: false, missing: ["driverTokenPath"] }), [{ click: "kernelPanel.button.paths" }, { click: "kernelPanel.button.save" }], { "kernel.check-settings": (input: unknown) => ({ ...settings,
    problems: (input as Json | undefined)?.values ? [{ setting: "binarySha256", problem: "required" }, { setting: "operatorTokenPath", problem: "not_found" }, { setting: "driverTokenPath", problem: "required" }] : [] }) }),
  "kernel-paths-left": kernel(() => ({ enrolled: false, missing: ["driverTokenPath"] }), [{ click: "kernelPanel.button.paths" }, { click: "kernelPanel.button.save" }], { "kernel.check-settings": { ...settings, left: ["checkout-team", "docs-team"] } }),
  "kernel-not-enrolled": kernel(() => ({ enrolled: false })),
  "kernel-refused": kernel(() => ({}), [], { "kernel.check": { ...check, reasons: [{ reason: "comparison_unconfirmed" }, { reason: "member_on_backup", members: ["reviewer"] }, { reason: "definition_changed" }] } }),
  "kernel-credential": kernel(() => ({}), [], { "kernel.check": { ...check, reasons: [{ reason: "credential_rejected", role: "operator" }, { reason: "comparison_incomplete", operations: ["spawn", "reset"] }] } }),
  "kernel-check-failed": kernel(() => ({}), [], { "kernel.check": () => Promise.reject(new Error("No answer.")) }),
  "kernel-menu": kernel(() => ({}), [{ click: "kernelPanel.menu" }]),
  "kernel-ready": kernel(() => ({})),
  "kernel-ask-switch": kernel(() => ({}), [{ click: "kernelPanel.button.switch" }]),
  "kernel-approve": kernel(() => ({ charge: "closed", run: { to: "kernel", running: true, step: "approving", since: ago(1), until: now() + 540_000, command: "swarm-kernel approve --home /home/dev/.local/share/swarm-kernel 7c1f0b", committed: false } })),
  "kernel-interrupted": kernel(() => ({ charge: "closed", run: { to: "kernel", running: false, committed: false }, failed: "kernel_unavailable", decisions: { items: [], refusal: "kernel_unavailable" } })),
  "kernel-handing-back": kernel(() => ({ charge: "closed", run: { to: "native", running: true, step: "draining", since: ago(1), until: now() + 40_000, committed: false } })),
  "kernel-unreachable": kernel(() => ({ charge: "kernel", kernel: { answers: false, confirmedAt: ago(17), returned: false }, decisions: { items: [], refusal: "credential_rejected" } })),
  "kernel-stranded": kernel(() => ({ ...serves(), stranded: [{ workspaceId: "wks_gone", teamId: "checkout-team", workspace: "Checkout redesign" }] }), [{ click: "kernelPanel.button.openWorkspace", values: { team: "checkout-team", workspace: "Checkout redesign" } }]),
  "kernel-send-again": kernel(() => ({ ...serves(), decisions }), [{ click: "kernelPanel.choice.send_again" }]),
  "kernel-commands": kernel(() => ({ charge: "kernel", kernel: { answers: false, confirmedAt: ago(17), returned: false }, decisions: { items: [], refusal: "kernel_unavailable" } }), [{ click: "kernelPanel.button.commands" }],
    { "kernel.run": { state: "commands", status: "swarm-kernel --home /home/dev/.local/share/swarm-kernel status", prepare: "swarm-kernel --home /home/dev/.local/share/swarm-kernel swarm downgrade prepare --swarm swarm_01JF5QK8ZV3T7M2N4P6R8S0W1X --out /home/dev/.paseo/plugin-data/handback.json", downgrade: "swarm-kernel --home /home/dev/.local/share/swarm-kernel swarm downgrade --file /home/dev/.paseo/plugin-data/handback.json" } }),
  "kernel-serves": kernel(serves),
  "kernel-decisions": kernel(() => ({ ...serves(), decisions, reloads: [{ memberId: "backend", agentId: "agent-backend", cause: "background_commands", count: 2 }, { memberId: "docs", agentId: "agent-docs", cause: "ready" }] })),
  "kernel-ask-hand-back": kernel(serves, [{ click: "kernelPanel.button.handBack" }], { "kernel.held": { state: "read", messages: [{ seq: 63, from: "lead", to: "frontend", summary: "Please look at the rejected card state" }] } }),
  "kernel-silent": kernel(() => ({ charge: "kernel", kernel: { answers: false, confirmedAt: ago(17), waiting: 3, uncertain: 0, returned: false, delivery: { state: "waiting", reason: "kernel_unavailable", since: ago(17) } }, decisions: { items: [], refusal: "kernel_unavailable" } })),
  "kernel-returned": kernel(() => ({ last: { to: "native", at: ago(4), state: "returned", messages: [{ seq: 61, from: "lead", to: "docs", summary: "Describe the rejected card state", outcome: "not_sent" }, { seq: 62, from: "backend", to: "lead", outcome: "uncertain" }] } })),
  "shadow-start": shadow(),
  "shadow-configured": shadow(() => ({ configured: true, connection: "connected" })),
  "shadow-enrol": shadow(() => ({ configured: true, credentials: true, connection: "connected" })),
  "shadow-off": shadow(() => ready),
  "shadow-on": shadow(() => observing),
  "shadow-usable": shadow(() => observing, openReport, diagnostics()),
  "shadow-differs": shadow(() => observing, [...openReport, { label: "direct_send" }], diagnostics({ rows: rows(true) }, { localDrops: { definition_unverified: 2 } })),
  "shadow-trust": shadow(() => ready, [{ click: "shadow.trust", starts: true }]),
  "shadow-lost": shadow(() => ({ ...observing, connection: "kernel_unavailable", lastReceipt: ago(95) })),
  "shadow-expired": shadow(() => ({ ...observing, baseline: false, window: false, baselineExpired: true, approval: { state: "expired" } })),
  "shadow-no-window": shadow(() => ({ ...observing, window: false, approval: { state: "cancelled" } })),
  "shadow-approval-first": shadow(() => ({}), [{ click: "shadow.binary", type: "/home/dev/bin/swarm-kernel" }, { click: "shadow.configure" }]),
  "shadow-unusable": shadow(() => observing, openReport, diagnostics({ window: { baseline_trusted: false, captures: [] }, rows: [] })),
  "shadow-stages": shadow(() => observing, [...openReport, { label: "direct_send" }, { click: "shadow.stageDetails" }, { click: "shadow.loadStages" }], { ...diagnostics({ rows: rows(true) }),
    "shadow.operator.stages": { stages: [stage("o-1", { kind: "mismatch", code: "recipient_not_granted" }, "deny"), stage("o-2", { kind: "match" }, "allow")], next_cursor: "more" } }),
  "shadow-approval": shadow(() => ({ ...ready, mode: "shadow" }), [{ click: "shadow.apply" }]),
  "shadow-passphrase": shadow(() => ({ ...ready, mode: "shadow", approval: { state: "waiting", id: "5f0f7a52-2c1e-4c5d-8d0a-6c5b7f3e1a90", method: "policy.commit", command: "swarm-kernel approve --home /home/dev/.local/share/swarm-kernel 7c1f0b", expiresAt: now() + 540_000 } })),
  "provider-errors": { surface: "settings:provider-errors", data: () => ({ paseo: paseo(), rpc: {}, settings: { sameAs: { "company-gateway": "claude", "old-gateway": "codex" } } }) },
};
