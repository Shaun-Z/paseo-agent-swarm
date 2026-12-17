import { useTranslation } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { foldDiff, lineDiff } from "../../shared/line-diff";
import { messages } from "../i18n";
import { radius, space, type, useKit } from "./theme";

const sign = { added: "+", removed: "\u2212", same: "" } as const;

/** What differs between two texts. The sign says it too, not only the ground, and the text keeps the colour that is readable on it. */
export function Diff({ before, after }: { before: string; after: string }) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const blocks = useMemo(() => foldDiff(lineDiff(before, after)), [before, after]), grounds = { added: colors.soft("good"), removed: colors.soft("danger") };
  return <View style={{ paddingVertical: space.sm, borderRadius: radius.control, backgroundColor: colors.sunken, overflow: "hidden" }}>
    {blocks.map((block, index) => {
      if (block.kind === "skip") return <Text key={index} style={{ ...type.small, paddingHorizontal: space.md, paddingVertical: space.xs, color: colors.muted }}>{t("steward.unchanged", { count: block.count })}</Text>;
      const tone = block.kind === "same" ? undefined : grounds[block.kind];
      return <View key={index} style={{ flexDirection: "row", gap: space.sm, paddingHorizontal: space.md, backgroundColor: tone?.ground }}>
        <Text style={{ ...type.mono, width: space.sm, color: tone ? colors.text : colors.muted }}>{sign[block.kind]}</Text>
        <Text selectable style={{ ...type.mono, flex: 1, minWidth: 0, color: tone ? colors.text : colors.muted }}>{block.text || " "}</Text>
      </View>;
    })}
  </View>;
}
