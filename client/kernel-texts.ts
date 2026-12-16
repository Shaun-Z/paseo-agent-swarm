import type { en } from "../shared/messages";
import type { KernelState, SwitchCheck, SwitchReason } from "../shared/kernel-rpc";

type Texts = (typeof en)["kernelPanel"];
export type ReasonText = keyof Texts["reason"];
export type StateText = keyof Texts["state"];
export type PanelButton = "switch" | "handBack" | "check" | "cancel" | "continue" | "finish" | "finishSwitch" | "commands" | "shadow" | "paths";

/** Reasons with the same way out share one text. The panel shows the code beside it, so nothing gets lost. */
const texts: Record<string, ReasonText> = {
  node_mismatch: "other_kernel", installation_mismatch: "other_kernel",
  fence_untrusted: "records_untrusted", fence_missing: "records_untrusted", enrolment_changed: "records_untrusted",
  authority_changed: "record_changed", revision_mismatch: "record_changed", generation_mismatch: "record_changed",
  fence_changed: "record_changed", transition_changed: "record_changed", manifest_mismatch: "record_changed", handback_mismatch: "record_changed",
  placement_unverified: "placement", placement_changed: "placement", placement_claimed: "placement", placement_unknown: "placement",
  update_pending: "settings_changed",
  spawn_policy_outdated: "baseline_outdated", definition_changed: "baseline_outdated", baseline_missing: "baseline_outdated",
  ledger_missing: "ledger_unreadable", ledger_unusable: "ledger_unreadable", corrupt_store: "ledger_unreadable", home_unusable: "ledger_unreadable",
  ledger_newer: "binary_outdated",
  output_failed: "command_unfinished", command_failed: "command_unfinished", time_limit: "command_unfinished",
  request_timeout: "kernel_unavailable", client_closed: "kernel_unavailable", drain_pending: "driver_not_quiesced", driver_loop_running: "driver_not_quiesced",
  release_pending: "pending_effect", driver_changed: "changed_after_check",
  plan_expired: "expired", too_large: "approval_failed", switch_interrupted: "interrupted",
  import_mismatch: "changed_after_check", parentless_member: "changed_after_check", depth_exceeded: "changed_after_check", busy: "changed_after_check",
  definition_copy_damaged: "file_damaged", definition_moved: "file_damaged", generated_list_damaged: "file_damaged", generated_list_missing: "file_damaged",
  mirror_record_damaged: "file_damaged", saved_handback_invalid: "file_damaged", stop_request_damaged: "file_damaged", handback_unreadable: "file_damaged",
  invalid_handback: "file_damaged", queue_unreadable: "file_damaged", delivery_unreadable: "file_damaged", kernel_stop_unreadable: "file_damaged",
};
/** These name members, limits or operations. Without a list, only a new check can fill them in. */
const named = new Set<string>(["member_without_session", "member_on_backup", "member_without_parent", "spawn_unfinished", "too_many_members", "settings_changed",
  "spawn_policy_limit", "comparison_differs", "comparison_incomplete"] satisfies ReasonText[]);

/** A size as disks are sold, with at most one decimal. */
export function readableSize(bytes: number) {
  const units = ["KB", "MB", "GB", "TB"];
  let value = Math.max(bytes / 1000, 1), unit = 0;
  // 999.95 would read "1000 KB".
  while (value >= 999.95 && unit < units.length - 1) { value /= 1000; unit += 1; }
  return `${value.toLocaleString([], { maximumFractionDigits: 1 })} ${units[unit]}`;
}

export function reasonText(code: string, reasons: Texts["reason"], detailed = false): ReasonText {
  const text = Object.hasOwn(texts, code) ? texts[code]! : Object.hasOwn(reasons, code) ? code as ReasonText : "failed";
  // Only the check names the folder.
  if (text === "kernel_home_changed" && !detailed) return "kernel_home_other";
  // The settings to look at are the point of this text.
  if (text === "definition_copy_missing" && !detailed) return "failed";
  return named.has(text) && !detailed ? "changed_after_check" : text;
}

/** How a run ended. Here `failed` is the approval's own result, and an unexpected fault never ends a run. */
export function resultText(code: string, to: "kernel" | "native", reasons: Texts["reason"]): ReasonText {
  if (code === "failed") return "approval_failed";
  if (code === "not_committed") return to === "native" ? "downgrade_required" : "interrupted";
  return reasonText(code, reasons);
}

export const reasonValues = ({ members, operations, home }: Pick<SwitchReason, "members" | "operations" | "home">) =>
  ({ home: home ?? "", members: members?.join(", ") ?? "", operations: operations?.join(", ") ?? "" });

export type PanelView = { state: StateText; primary?: PanelButton; secondary: PanelButton[]; attention?: boolean };

/** The one sentence, and the buttons that fit it. `check` is only asked while Paseo is in charge. */
export function panelView({ charge, enrolled, missing, supported, blocked, run, failed, kernel, decisions }: KernelState,
  check?: SwitchCheck, /** The last check gave no answer, and nothing repeats it by itself. */ checkFailed = false): PanelView {
  const silent = decisions.refusal === "kernel_unavailable";
  if (run?.running) {
    const back = run.to === "native", cancel: PanelButton[] = run.committed || !run.step ? [] : ["cancel"];
    switch (run.step) {
      case "closing": return { state: "closing", secondary: cancel };
      case "approving": return { state: back ? "approveHandback" : "approveSwitch", secondary: cancel, attention: true };
      case "moving": return { state: run.committed ? "sent" : back ? "movingHandback" : "moving", secondary: cancel };
      case "draining": return { state: "draining", secondary: cancel };
      case "reading": return { state: "reading", secondary: ["cancel"] };
      case "finishing": return { state: "finishing", secondary: [] };
      case "cancelling": return { state: back ? "cancellingHandback" : "cancelling", secondary: [] };
      default: return { state: back ? "checkingHandback" : "checking", secondary: cancel };
    }
  }
  if (blocked) return { state: "blocked", primary: "check", secondary: ["paths"], attention: true };
  if (run) {
    const back = run.to === "native", commands: PanelButton[] = silent ? ["commands", "paths"] : [];
    if (failed === "kernel_required") return { state: "kernelRequired", primary: "finish", secondary: [], attention: true };
    if (run.committed) return { state: back ? "committedHandback" : "committed", primary: back ? "finish" : "finishSwitch", secondary: commands, attention: true };
    if (failed === "begin_unresolved") return { state: "unresolved", primary: "continue", secondary: commands, attention: true };
    return { state: back ? "interruptedHandback" : "interrupted", primary: "continue", secondary: ["cancel", ...commands], attention: true };
  }
  if (charge === "kernel") {
    if (kernel?.returned) return { state: "returned", primary: "finish", secondary: [], attention: true };
    if (kernel?.answers) return { state: "kernel", primary: "handBack", secondary: ["paths"] };
    return silent ? { state: "silent", primary: "commands", secondary: ["finish", "paths"], attention: true }
      : { state: "unreachable", primary: "check", secondary: ["paths"], attention: true };
  }
  if (!supported) return { state: "refused", secondary: [] };
  if (missing.length) return { state: "missing", primary: "paths", secondary: [] };
  if (!enrolled) return { state: "notEnrolled", primary: "shadow", secondary: ["paths"] };
  if (checkFailed) return { state: "checkFailed", primary: "check", secondary: ["paths"], attention: true };
  if (!check) return { state: "checking", secondary: ["paths"] };
  return check.reasons.length ? { state: "refused", primary: "check", secondary: ["shadow", "paths"] } : { state: "ready", primary: "switch", secondary: ["check", "paths"] };
}
