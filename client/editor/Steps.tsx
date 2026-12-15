import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useRef } from "react";
import { Text, View } from "react-native";
import { withAlpha } from "../../shared/color";
import { messages } from "../i18n";
import { a11yState, webOnly } from "../kit/a11y";
import { Button, useNameTip } from "../kit/controls";
import { Press } from "../kit/Press";
import { hairline, radius, space, type, useKit } from "../kit/theme";
import { CREATE_STEPS, type CreateStep } from "../team-create-flow";

export type StepState = "done" | "current" | "open" | "missing";

/** The steps that the user leaves on the way from one step to another, as if they pressed Continue or Back several times. */
export function stepsLeft(from: CreateStep, to: CreateStep): CreateStep[] {
  const a = CREATE_STEPS.indexOf(from), b = CREATE_STEPS.indexOf(to);
  return a < b ? CREATE_STEPS.slice(a, b) : CREATE_STEPS.slice(b + 1, a + 1);
}
export const stepState = (step: CreateStep, current: CreateStep, left: ReadonlySet<CreateStep>, missing: boolean): StepState =>
  step === current ? "current" : !left.has(step) ? "open" : missing ? "missing" : "done";

/** A state has its own shape, so that it does not depend on the color. */
function Mark({ number, state }: { number: number; state: StepState }) {
  const { colors } = useKit(), current = state === "current";
  const tone = state === "done" ? colors.soft("good") : state === "missing" ? colors.soft("warning") : undefined;
  return <View style={{ width: 24, height: 24, flexShrink: 0, alignItems: "center", justifyContent: "center", borderRadius: state === "missing" ? radius.menuRow : radius.round, backgroundColor: current ? colors.primary.ground : tone?.ground ?? colors.fill }}>
    {tone ? <Icon name={state === "done" ? "Check" : "TriangleAlert"} size={14} color={tone.text} />
      : <Text style={{ ...type.smallStrong, color: current ? colors.primary.text : colors.muted }}>{number}</Text>}
  </View>;
}

function StepButton({ number, state, name, label, disabled, onPress }: { number: number; state: StepState; name: string; label: string; disabled: boolean; onPress(): void }) {
  const { colors, compact } = useKit(), ref = useRef<View>(null), tip = useNameTip(label, ref), current = state === "current";
  return <Press ref={ref} accessibilityLabel={label} {...a11yState({ selected: current, disabled })} {...webOnly({ "aria-current": current ? "step" : undefined })}
    disabled={disabled} onPress={() => { tip.close(); onPress(); }} {...(compact && { onHover: tip.onHover, onFocusVisible: tip.onFocusVisible })}
    style={({ hovered, pressed }) => ({ minWidth: compact ? 44 : 0, minHeight: compact ? 44 : 36, flexShrink: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm, paddingHorizontal: compact ? 0 : space.sm, borderRadius: radius.control, opacity: disabled ? 0.5 : 1,
      backgroundColor: pressed ? colors.fillPress : hovered ? colors.fill : "transparent" })}>
    <Mark number={number} state={state} />
    {!compact && <Text style={{ ...(current ? type.strong : type.body), flexShrink: 1, color: current ? colors.text : colors.muted }}>{name}</Text>}
  </Press>;
}

export function StepHeader({ current, left, missing, blocked, onSelect }: {
  current: CreateStep; left: ReadonlySet<CreateStep>; missing: ReadonlySet<CreateStep>; blocked(step: CreateStep): boolean; onSelect(step: CreateStep): void;
}) {
  const { t } = useTranslation(messages), { colors, compact } = useKit(), total = CREATE_STEPS.length;
  const progress = (step: CreateStep) => t("createFlow.progress", { step: CREATE_STEPS.indexOf(step) + 1, total });
  const steps = CREATE_STEPS.map((step, index) => {
    const state = stepState(step, current, left, missing.has(step)), off = step !== current && blocked(step), name = t(`createFlow.steps.${step}`);
    const line = !compact && index > 0 && <View key={`${step}-line`} style={{ flex: 1, minWidth: space.sm, height: hairline, backgroundColor: withAlpha(colors.text, 0.2) }} />;
    return [line, <StepButton key={step} number={index + 1} state={state} name={name} label={`${progress(step)}: ${name}, ${t(`createFlow.state.${state}`)}`} disabled={off} onPress={() => { if (step !== current) onSelect(step); }} />];
  });
  // On a phone the marks stand together at the right, and only the current step has its name.
  return compact ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text style={{ ...type.small, color: colors.muted }}>{progress(current)}</Text>
      <Text accessibilityRole="header" style={{ ...type.card, color: colors.text }}>{t(`createFlow.steps.${current}`)}</Text>
    </View>
    <View style={{ flexDirection: "row", marginRight: -space.sm }}>{steps}</View>
  </View> : <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, marginHorizontal: -space.sm }}>{steps}</View>;
}

/** Back and the main action of a step. It stays below the scroll area. */
export function StepFooter({ note, back, next }: { note?: string; back?: { onPress(): void; disabled: boolean }; next: { label: string; onPress(): void; disabled: boolean; busy?: boolean; quiet?: boolean } }) {
  const { t } = useTranslation(messages), { colors, compact } = useKit();
  return <View style={{ borderTopWidth: hairline, borderColor: withAlpha(colors.text, 0.12), backgroundColor: colors.page, paddingHorizontal: compact ? space.lg : space.xl, paddingVertical: space.md, gap: space.sm }}>
    {!!note && <Text style={{ ...type.small, color: colors.muted, width: "100%", maxWidth: 980 - 2 * space.xl, alignSelf: "center" }}>{note}</Text>}
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space.sm, width: "100%", maxWidth: 980 - 2 * space.xl, alignSelf: "center" }}>
      {back ? <Button label={t("createFlow.back")} onPress={back.onPress} disabled={back.disabled} /> : <View />}
      <Button kind={next.quiet ? "secondary" : "primary"} label={next.label} onPress={next.onPress} disabled={next.disabled} busy={next.busy || undefined} />
    </View>
  </View>;
}
