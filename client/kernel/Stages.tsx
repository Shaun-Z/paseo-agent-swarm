import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { KernelState, OpenRun } from "../../shared/kernel-rpc";
import { space, type, useKit } from "../kit/theme";
import { useTexts } from "./parts";

type Step = NonNullable<OpenRun["step"]>;
const ways = {
  kernel: ["checking", "closing", "approving", "moving", "finishing"], native: ["checking", "approving", "draining", "moving", "finishing"], terminal: ["reading", "finishing"],
} as const satisfies Record<string, readonly Step[]>;
type Way = keyof typeof ways;
type Stage = (typeof ways)[Way][number];

/**
 * Which stages this run has. None if its state does not tell: while it is cancelled, after a restart in the middle, and for the end of a hand-back
 * whose beginning this panel has not seen, because one from the terminal ends in the same stage.
 */
export function stagesOf(run: OpenRun, charge: KernelState["charge"], seen: ReadonlySet<Step> = new Set()): { way: Way; at: Step } | undefined {
  if (!run.running || run.step === "cancelling") return;
  if (!run.step) return run.committed || charge === "closed" ? undefined : { way: run.to, at: "checking" };
  if (run.step === "reading") return { way: "terminal", at: "reading" };
  if (run.to === "native" && run.step === "finishing") return seen.has("reading") ? { way: "terminal", at: "finishing" } : seen.has("moving") ? { way: "native", at: "finishing" } : undefined;
  return (ways[run.to] as readonly Step[]).includes(run.step) ? { way: run.to, at: run.step } : undefined;
}

/** The stages of a running switch or hand-back, with the one that it is in. */
export function Stages({ run, charge }: { run: OpenRun; charge: KernelState["charge"] }) {
  const { t } = useTexts(), { colors } = useKit(), [seen, setSeen] = useState<ReadonlySet<Step>>(new Set());
  useEffect(() => { if (run.step) setSeen(before => new Set([...before, run.step!])); }, [run.step]);
  const shown = stagesOf(run, charge, seen);
  if (!shown) return null;
  const stages: readonly Stage[] = ways[shown.way], at = stages.findIndex(stage => stage === shown.at);
  return <View accessibilityRole="list" accessibilityLabel={t("kernelPanel.stage.title")} style={{ gap: space.sm }}>
    {stages.map((stage, index) => {
      // A switch asks for the approval only if the kernel wants one, so its place in the order proves nothing.
      const state = index === at ? "now" : index > at ? "later" : stage === "approving" && shown.way === "kernel" ? "passed" : "done";
      const name = t(`kernelPanel.stage.${stage === "moving" && shown.way === "native" ? "movingBack" : stage}`), word = t(`kernelPanel.stageState.${state}`);
      return <View key={stage} accessible accessibilityLabel={`${name}, ${word}`} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Icon name={state === "done" ? "Check" : state === "now" ? "ArrowRight" : state === "passed" ? "Minus" : "Circle"} size={16} color={state === "done" ? colors.good : state === "now" ? colors.text : colors.muted} />
        <Text style={{ ...(state === "now" ? type.strong : type.body), flexShrink: 1, color: state === "now" ? colors.text : colors.muted }}>{name}</Text>
        {(state === "now" || state === "passed") && <Text style={{ ...type.small, flexShrink: 1, color: colors.muted }}>{word}</Text>}
      </View>;
    })}
  </View>;
}
