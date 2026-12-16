import { type ReactNode } from "react";
import { View } from "react-native";
import type { KernelState, SwitchCheck, SwitchReason, SwitchRefusal } from "../../shared/kernel-rpc";
import type { PanelView } from "../kernel-texts";
import { CommandForm } from "../CommandBox";
import { Section } from "../kit/layout";
import { StepCard, type StepState } from "../kit/steps";
import { space } from "../kit/theme";
import { Line, Reason, useTexts } from "./parts";

export type WayStep = "host" | "compare" | "switch";
const order: readonly WayStep[] = ["host", "compare", "switch"];
/** Where a reason is solved. Every other one, also one that a newer server adds, belongs to the last step. */
const places: { [code in SwitchRefusal]?: WayStep } = {
  kernel_home_not_configured: "host", kernel_configuration_invalid: "host", credential_rejected: "host", foreign_operator: "host", kernel_unavailable: "host",
  unsupported_version: "host", node_mismatch: "host", kernel_home_changed: "host",
  enrolment_missing: "compare", definition_changed: "compare", spawn_policy_outdated: "compare", baseline_missing: "compare", comparison_missing: "compare",
  comparison_unconfirmed: "compare", comparison_differs: "compare", comparison_incomplete: "compare",
};
export const placeOf = (reason: string): WayStep => Object.hasOwn(places, reason) ? places[reason as SwitchRefusal]! : "switch";

/** The step whose turn it is. Undefined while a check runs or has failed, because then nothing proves which one it is. */
export function currentStep(view: PanelView["state"], check?: SwitchCheck): WayStep | undefined {
  return view === "missing" ? "host" : view === "notEnrolled" ? "compare" : view === "ready" ? "switch"
    : check && order.find(step => check.reasons.some(({ reason }) => placeOf(reason) === step));
}

/** The three steps from Paseo to the kernel. A mark says only what the check has proven. */
export function WaySteps({ state, check, view, actions }: {
  state: KernelState; check?: SwitchCheck; view: PanelView["state"]; /** The buttons of each step. */ actions: Record<WayStep, ReactNode>;
}) {
  const { t } = useTexts(), now = currentStep(view, check), total = order.length;
  const reasonsOf = (step: WayStep): SwitchReason[] => check?.reasons.filter(({ reason }) => placeOf(reason) === step) ?? [];
  const title = (step: WayStep) => t(`kernelPanel.way.${step}.title`);
  const steps = order.map((step, index) => {
    const reasons = reasonsOf(step), before = order.slice(0, index).find(earlier => reasonsOf(earlier).length) ?? (now && order.indexOf(now) < index ? now : undefined);
    const mark: StepState = reasons.length ? "attention" : step === now ? "current" : !check ? now && before ? "later" : "unknown" : before ? "later" : "done";
    const line = reasons.length ? t("kernelPanel.way.toSolve", { count: reasons.length }) : mark === "later" ? t("kernelPanel.way.after", { step: order.indexOf(before!) + 1 })
      : step === "host" && view === "missing" ? t("kernelPanel.way.host.missing", { count: state.missing.length }) : step === "compare" && view === "notEnrolled" ? t("kernelPanel.way.compare.notEnrolled")
        : step === "switch" && view === "ready" ? t("kernelPanel.way.switch.ready") : mark === "done" && step !== "switch" ? t(`kernelPanel.way.${step}.done`)
          : view === "notEnrolled" ? t("kernelPanel.way.host.unchecked") : t(view === "checkFailed" ? "kernelPanel.way.notChecked" : "kernelPanel.way.checking");
    return <StepCard key={step} number={index + 1} total={total} title={title(step)} line={line} state={mark}>
      {reasons.map(reason => <Reason key={`${reason.reason}:${reason.role ?? ""}`} code={reason.reason} reason={reason} />)}
      {step === "host" && view === "missing" && <View style={{ gap: space.xs }}>
        <Line>{t("kernelPanel.way.host.needs")}</Line>
        {state.missing.map(name => <Line key={name}>{`• ${t(`kernelPanel.setting.${name}`)}`}</Line>)}
      </View>}
      {mark === "later" && before && <Line>{t("steps.first", { step: order.indexOf(before) + 1, title: title(before) })}</Line>}
      {!reasons.length && <Line tone="muted">{t(`kernelPanel.way.${step}.text`)}</Line>}
      {step === "switch" && <View style={{ gap: space.sm }}>
        <Line>{t("kernelPanel.way.switch.passphrase")}</Line>
        <CommandForm command="swarm-kernel --home <kernel-home> operator passphrase set --id <operator-id>" />
        <Line small tone="muted">{t("kernelPanel.way.switch.placeholders")}</Line>
      </View>}
      {actions[step]}
    </StepCard>;
  });
  return <Section title={t("kernelPanel.way.title")}><View style={{ gap: space.md }}>{steps}</View></Section>;
}
