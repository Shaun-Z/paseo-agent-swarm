import { useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { messages } from "./i18n";
import { Button } from "./kit/controls";
import { radius, space, type, useKit } from "./kit/theme";

/** The form of a command. Its placeholders have to be replaced first, so there is nothing to copy. */
export function CommandForm({ command }: { command: string }) {
  const { colors } = useKit();
  return <View style={{ alignSelf: "stretch", padding: space.md, borderRadius: radius.control, backgroundColor: colors.fill }}>
    <Text selectable style={{ ...type.body, fontFamily: "monospace", color: colors.text }}>{command.split(/(<[^>]+>)/).map((part, index) => index % 2 ? <Text key={index} style={{ fontStyle: "italic", color: colors.muted }}>{part}</Text> : part)}</Text>
  </View>;
}

/** A command that the user has to run. Long paths wrap, so nothing is cut off on a narrow screen. */
export function CommandBox({ command }: { command: string }) {
  const { t } = useTranslation(messages), { colors } = useKit();
  // Another command in the same place has not been copied yet.
  const [copied, setCopied] = useState<{ command: string; ok: boolean }>();
  const result = copied?.command === command ? copied : undefined;
  return <View style={{ alignSelf: "stretch", alignItems: "flex-start", gap: space.sm, padding: space.md, borderRadius: radius.control, backgroundColor: colors.fill }}>
    <Text selectable style={{ ...type.body, alignSelf: "stretch", flexShrink: 1, fontFamily: "monospace", color: colors.text }}>{command}</Text>
    <Button icon={result?.ok ? "Check" : "Copy"} label={t(result?.ok ? "kernelPanel.command.copied" : "kernelPanel.command.copy")}
      onPress={() => void copyText(command).then(() => setCopied({ command, ok: true }), () => setCopied({ command, ok: false }))} />
    {result && !result.ok && <Text accessibilityRole="alert" style={{ ...type.small, color: colors.danger }}>{t("kernelPanel.command.copyFailed")}</Text>}
  </View>;
}
