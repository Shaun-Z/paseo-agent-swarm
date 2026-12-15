import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { withAlpha } from "../../shared/color";
import { hairline, space, type, useKit } from "../kit/theme";

/** The part of the editor that does not scroll. The actions stand beside the title, and `children` is the way through the editor. */
export function EditorHeader({ title, subtitle, actions, children }: { title: string; subtitle?: string; actions?: ReactNode; children: ReactNode }) {
  const { colors, compact } = useKit();
  return <View style={{ gap: space.md, paddingHorizontal: compact ? space.lg : space.xl, paddingVertical: space.md, borderBottomWidth: hairline, borderColor: withAlpha(colors.text, 0.12) }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <View style={{ flex: 1, minWidth: 0, gap: space.line }}>
        <Text accessibilityRole="header" style={{ ...type.page, color: colors.text }}>{title}</Text>
        {!!subtitle && <Text accessibilityLiveRegion="polite" style={{ ...type.small, color: colors.muted }}>{subtitle}</Text>}
      </View>
      {actions}
    </View>
    {children}
  </View>;
}
