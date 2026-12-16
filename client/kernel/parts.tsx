import { useTranslation } from "@getpaseo/plugin/client";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import type { SwitchReason } from "../../shared/kernel-rpc";
import { en } from "../../shared/messages";
import { messages } from "../i18n";
import { reasonText, reasonValues, resultText } from "../kernel-texts";
import { a11yState } from "../kit/a11y";
import { Button } from "../kit/controls";
import { Press } from "../kit/Press";
import { space, type, useKit } from "../kit/theme";

const reasons = en.kernelPanel.reason;
/** A long list says how many more there are. */
const shownMessages = 50;
export const time = (at: number) => new Date(at).toLocaleString();
export const numbers = (seqs: readonly number[]) => seqs.map(seq => `#${seq}`).join(", ");
export const useTexts = () => useTranslation(messages);
export type Translate = ReturnType<typeof useTexts>["t"];
export type OpenAgent = ((agentId: string) => void) | undefined;

/** Plain text of a card or a dialog. `alert` is for something that has just happened. */
export function Line({ children, tone, alert, strong, small }: { children: ReactNode; tone?: "muted" | "warning" | "danger"; alert?: boolean; strong?: boolean; small?: boolean }) {
  const { colors } = useKit();
  return <Text selectable accessibilityRole={alert ? "alert" : undefined} style={{ ...(strong ? type.strong : small ? type.small : type.body), color: tone ? colors[tone] : colors.text }}>{children}</Text>;
}

/** A button and, below it, what it does. */
export function Act({ label, hint, kind, icon, disabled, onPress }: { label: string; hint?: string; kind?: "primary" | "secondary"; icon?: string; disabled?: boolean; onPress(): void }) {
  return <View style={{ alignItems: "flex-start", gap: space.xs }}>
    <Button kind={kind ?? "secondary"} icon={icon} label={label} disabled={disabled} onPress={onPress} />
    {!!hint && <Line small tone="muted">{hint}</Line>}
  </View>;
}

/** Every reason has its text and its code. The code can be selected, for a search or a report. */
export function Reason({ code, reason, fields, result }: { code: string; reason?: SwitchReason; fields?: readonly string[]; result?: "kernel" | "native" }) {
  const { t } = useTexts();
  const text = result ? resultText(code, result, reasons) : reasonText(code, reasons, !!reason || !!fields?.length);
  const limits = reason?.limits?.map(({ setting, value, limit }) => {
    const name = setting === "generated" || setting === "depth" || setting === "others" ? t(`kernelPanel.limit.${setting}`) : t("kernelPanel.limit.spawn", { name: setting });
    return `${name}: ${value} > ${limit}`;
  }).join(", ") ?? "";
  const role = reason?.role ? t(`kernelPanel.role.${reason.role}`) : `${t("kernelPanel.role.operator")} / ${t("kernelPanel.role.driver")}`;
  return <View style={{ gap: space.line }}>
    <Line>{t(`kernelPanel.reason.${text}`, { ...reasonValues(reason ?? {}), fields: fields?.join(", ") ?? "", limits, role })}</Line>
    <Line small tone="muted">{t("kernelPanel.code", { code })}</Line>
  </View>;
}

export function MessageLines({ items }: { items: readonly { seq: number; from: string; to: string; summary?: string }[] }) {
  const { t } = useTexts();
  return <View style={{ gap: space.xs }}>
    {items.slice(0, shownMessages).map(({ seq, from, to, summary }) => <Line key={seq} tone="muted">{t("kernelPanel.last.message", { seq, from, to, summary: summary ?? "–" })}</Line>)}
    {items.length > shownMessages && <Line tone="muted">{t("kernelPanel.last.more", { count: items.length - shownMessages })}</Line>}
  </View>;
}

export function SessionLink({ member, agentId, onOpenAgent }: { member?: string; agentId?: string; onOpenAgent: OpenAgent }) {
  const { t } = useTexts(), { colors, compact } = useKit(), name = member ?? agentId ?? t("kernelStop.unnamed");
  return agentId && onOpenAgent ? <Press accessibilityRole="link" accessibilityLabel={t("kernelPanel.button.session", { member: name })} {...a11yState({})} onPress={() => onOpenAgent(agentId)}
    style={({ hovered }) => ({ alignSelf: "flex-start", minHeight: compact ? 44 : 24, minWidth: compact ? 44 : 0, justifyContent: "center", opacity: hovered ? 0.8 : 1 })}>
    <Text style={{ ...type.body, color: colors.text, textDecorationLine: "underline" }}>{name}</Text>
  </Press> : <Line>{name}</Line>;
}
