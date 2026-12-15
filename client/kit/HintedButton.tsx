import { View } from "react-native";
import { InfoTip } from "../InfoTip";
import { Button } from "./controls";
import { space, useKit } from "./theme";

/** A secondary button with its explanation beside it, for an action that costs something or cannot be taken back. */
export function HintedButton({ label, subject, hint, icon, disabled, onPress }: {
  label: string; /** Whom or what the button acts on, for a screen reader. */ subject: string; hint: string; icon?: string; disabled?: boolean; onPress(): void;
}) {
  const { colors } = useKit();
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, maxWidth: "100%" }}>
    <Button label={label} accessibilityLabel={`${label}: ${subject}`} icon={icon} disabled={disabled} onPress={onPress} />
    <InfoTip label={label} text={hint} colors={colors.raw} />
  </View>;
}
