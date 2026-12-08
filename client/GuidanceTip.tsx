import type { HintId } from "../shared/research-rpc";
import { InfoTip } from "./InfoTip";
import type { TeamColors } from "./TeamControls";

export type HintPreferences = {
  workspaceId: string;
  dismissedHints?: HintId[];
};

export function GuidanceTip({ preferences, hints, colors, label }: {
  preferences: HintPreferences; hints: { id: HintId; text: string }[]; colors: TeamColors; label: string;
}) {
  const text = hints.filter(hint => !preferences.dismissedHints?.includes(hint.id)).map(hint => hint.text).join("\n\n");
  return text ? <InfoTip label={label} text={text} colors={colors} /> : null;
}
