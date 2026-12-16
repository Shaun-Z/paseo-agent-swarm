import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useState } from "react";
import { Text, View } from "react-native";
import { messages } from "../i18n";
import { a11yState } from "./a11y";
import { Card } from "./layout";
import { Press } from "./Press";
import { radius, space, type, useKit } from "./theme";

/** `unknown`: nothing proves that it is done, and it is not its turn either. */
export type StepState = "done" | "current" | "later" | "attention" | "unknown";

/** A state has its own shape, so that it does not depend on the color. */
export function StepMark({ number, state }: { number: number; state: StepState }) {
  const { colors } = useKit(), current = state === "current";
  const tone = state === "done" ? colors.soft("good") : state === "attention" ? colors.soft("warning") : undefined;
  return <View style={{ width: 24, height: 24, flexShrink: 0, alignItems: "center", justifyContent: "center", borderRadius: state === "attention" ? radius.menuRow : radius.round, backgroundColor: current ? colors.primary.ground : tone?.ground ?? colors.fill }}>
    {tone ? <Icon name={state === "done" ? "Check" : "TriangleAlert"} size={14} color={tone.text} />
      : <Text style={{ ...type.smallStrong, color: current ? colors.primary.text : colors.muted }}>{number}</Text>}
  </View>;
}

/**
 * One step of a way with an order. The current step and one with an open request (`wants`) are open at first. A step that needs attention
 * cannot be folded, because its reasons must be seen. What was shown once stays mounted while the step is folded, so nothing that was typed or asked for gets lost.
 */
export function StepCard({ number, total, title, line, state, wants, children }: {
  number: number; total: number; title: string; /** What is there now. */ line: string; state: StepState; wants?: boolean; children: ReactNode;
}) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const at = `${state}:${!!wants}`, [choice, setChoice] = useState<{ open: boolean; at: string }>(), [seen, setSeen] = useState(false);
  const fixed = state === "attention", open = fixed || (choice?.at === at ? choice.open : state === "current" || !!wants);
  if (open && !seen) setSeen(true);
  const name = [t("createFlow.progress", { step: number, total }), title, t(`steps.state.${state}`), line].join(", ");
  const head = <>
    <StepMark number={number} state={state} />
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text style={{ ...type.strong, color: state === "later" || state === "unknown" ? colors.muted : colors.text }}>{title}</Text>
      <Text style={{ ...type.small, color: state === "attention" ? colors.warning : colors.muted }}>{line}</Text>
    </View>
  </>;
  const inside = { minHeight: 56, flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.md, paddingHorizontal: space.lg } as const;
  return <Card flush>
    {fixed ? <View accessible accessibilityRole="header" accessibilityLabel={name} style={inside}>{head}</View>
      : <Press accessibilityLabel={name} {...a11yState({ expanded: open })} onPress={() => setChoice({ open: !open, at })}
        style={({ hovered, pressed }) => [inside, { backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" }]}>
        {head}<Icon name={open ? "ChevronDown" : "ChevronRight"} size={16} color={colors.muted} />
      </Press>}
    {(open || seen) && <View style={open ? { gap: space.md, paddingHorizontal: space.lg, paddingBottom: space.lg } : { display: "none" }}>{children}</View>}
  </Card>;
}
