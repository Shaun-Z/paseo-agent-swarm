import type { HintId } from "../shared/research-rpc";
import { InfoTip } from "./InfoTip";
import type { TeamColors } from "./TeamControls";

export type HintPreferences = {
  workspaceId: string;
  dismissedHints?: HintId[];
};

/** The hints that the user has not dismissed in an earlier version. */
export const guidanceText = (preferences: HintPreferences, hints: { id: HintId; text: string }[]) =>
  hints.filter(hint => !preferences.dismissedHints?.includes(hint.id)).map(hint => hint.text).join("\n\n");

export function GuidanceTip({ preferences, hints, colors, label }: {
  preferences: HintPreferences; hints: { id: HintId; text: string }[]; colors: TeamColors; label: string;
}) {
  const text = guidanceText(preferences, hints);
  return text ? <InfoTip label={label} text={text} colors={colors} /> : null;
}
