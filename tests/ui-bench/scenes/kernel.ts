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

const state = { supported: true, mode: "off", enrolled: false, baseline: false, window: false, configured: false, credentials: false, connection: "not_started", baselineExpired: false };
const shadow = (extra: () => Json = () => ({}), steps: Step[] = [], rpc: Json = {}): Scene => ({ surface: "panel:swarm-shadow", steps,
  data: () => ({ paseo: paseo(), rpc: { "shadow.state": { ...state, ...extra() }, "shadow.operator.prepare": () => ({ operationId: "0b9f7a52-2c1e-4c5d-8d0a-6c5b7f3e1a90", expiresAt: now() + 600_000, command: "paseo-swarm-approve /home/dev/.paseo/plugin-data/paseo-agent-swarm/approvals/0b9f7a52.json" }), ...rpc } as never }) });
const ready = { configured: true, credentials: true, enrolled: true, connection: "connected" };

export const kernelScenes: Record<string, Scene> = {
  "kernel-missing": kernel(() => ({ enrolled: false, missing: ["kernelHome", "binaryPath", "binarySha256", "operatorTokenPath", "driverTokenPath"] })),
  "kernel-paths": kernel(() => ({ enrolled: false, missing: ["kernelHome", "binaryPath", "binarySha256", "operatorTokenPath", "driverTokenPath"] }), [{ click: "kernelPanel.button.paths" }]),
  "kernel-not-enrolled": kernel(() => ({ enrolled: false })),
  "kernel-refused": kernel(() => ({}), [], { "kernel.check": { ...check, reasons: [{ reason: "comparison_unconfirmed" }, { reason: "member_on_backup", members: ["reviewer"] }, { reason: "definition_changed" }] } }),
  "kernel-ready": kernel(() => ({})),
  "kernel-ask-switch": kernel(() => ({}), [{ click: "kernelPanel.button.switch" }]),
  "kernel-approve": kernel(() => ({ charge: "closed", run: { to: "kernel", running: true, step: "approving", since: ago(1), until: now() + 540_000, command: "swarm-kernel approve --home /home/dev/.local/share/swarm-kernel 7c1f0b", committed: false } })),
  "kernel-serves": kernel(serves),
  "kernel-decisions": kernel(() => ({ ...serves(), decisions, reloads: [{ memberId: "backend", agentId: "agent-backend", cause: "background_commands", count: 2 }, { memberId: "docs", agentId: "agent-docs", cause: "ready" }] })),
  "kernel-ask-hand-back": kernel(serves, [{ click: "kernelPanel.button.handBack" }], { "kernel.held": { state: "read", messages: [{ seq: 63, from: "lead", to: "frontend", summary: "Please look at the rejected card state" }] } }),
  "kernel-silent": kernel(() => ({ charge: "kernel", kernel: { answers: false, confirmedAt: ago(17), waiting: 3, uncertain: 0, returned: false, delivery: { state: "waiting", reason: "kernel_unavailable", since: ago(17) } }, decisions: { items: [], refusal: "kernel_unavailable" } })),
  "kernel-returned": kernel(() => ({ last: { to: "native", at: ago(4), state: "returned", messages: [{ seq: 61, from: "lead", to: "docs", summary: "Describe the rejected card state", outcome: "not_sent" }, { seq: 62, from: "backend", to: "lead", outcome: "uncertain" }] } })),
  "shadow-start": shadow(),
  "shadow-configured": shadow(() => ({ configured: true, connection: "connected" })),
  "shadow-enrol": shadow(() => ({ configured: true, credentials: true, connection: "connected" })),
  "shadow-off": shadow(() => ready),
  "shadow-on": shadow(() => ({ ...ready, mode: "shadow", baseline: true, window: true, lastReceipt: ago(2) })),
  "shadow-approval": shadow(() => ({ ...ready, mode: "shadow" }), [{ click: "shadow.apply" }]),
  "shadow-passphrase": shadow(() => ({ ...ready, mode: "shadow", approval: { state: "waiting", id: "5f0f7a52-2c1e-4c5d-8d0a-6c5b7f3e1a90", method: "policy.commit", command: "swarm-kernel approve --home /home/dev/.local/share/swarm-kernel 7c1f0b", expiresAt: now() + 540_000 } })),
  "provider-errors": { surface: "settings:provider-errors", data: () => ({ paseo: paseo(), rpc: {}, settings: { sameAs: { "company-gateway": "claude", "old-gateway": "codex" } } }) },
};
