import { useTranslation } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { messages } from "../i18n";
import { Button } from "../kit/controls";
import { space } from "../kit/theme";

/** Save and Undo of a section that does not wait for Apply. They are there only while something in it changed. */
export function LimitActions({ save, disabled, busy, onSave, onUndo }: { save: string; disabled: boolean; busy: boolean; onSave(): void; onUndo(): void }) {
  const { t } = useTranslation(messages);
  return <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm }}>
    <Button kind="plain" label={t("limits.undo")} accessibilityLabel={`${t("limits.undo")}: ${save}`} disabled={busy} onPress={onUndo} />
    <Button label={save} disabled={disabled} busy={busy || undefined} onPress={onSave} />
  </View>;
}
