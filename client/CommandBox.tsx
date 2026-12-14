import { useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { messages } from "./i18n";
import { Button, type Styles } from "./ui";

/** A command that the user has to run. Long paths wrap, so nothing is cut off on a narrow screen. */
export function CommandBox({ command, s }: { command: string; s: Styles }) {
  const { t } = useTranslation(messages);
  // Another command in the same place has not been copied yet.
  const [copied, setCopied] = useState<{ command: string; ok: boolean }>();
  const result = copied?.command === command ? copied : undefined;
  return <View style={s.commandBox}>
    <Text selectable style={s.command}>{command}</Text>
    <Button s={s} secondary label={t(result?.ok ? "kernelPanel.command.copied" : "kernelPanel.command.copy")}
      onPress={() => void copyText(command).then(() => setCopied({ command, ok: true }), () => setCopied({ command, ok: false }))} />
    {result && !result.ok && <Text accessibilityRole="alert" style={s.danger}>{t("kernelPanel.command.copyFailed")}</Text>}
  </View>;
}
