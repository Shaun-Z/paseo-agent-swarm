import { Children, type ReactNode } from "react";
import { View } from "react-native";
import { CommandBox } from "../CommandBox";
import { Line, time, useTexts } from "../kernel/parts";
import { Button } from "../kit/controls";
import { withAlpha } from "../../shared/color";
import { hairline, space, useKit } from "../kit/theme";

/** A request that waits for its command on the host. It stands where it was asked for. The user leaves the app for the command, so it is no dialog. */
export type Pending = { operationId: string; expiresAt: number; command: string; detail?: string; continuation: string };

export function HostApproval({ pending, busy, onDone, onCancel }: { pending: Pending; busy: boolean; onDone(): void; onCancel(): void }) {
  const { t } = useTexts();
  return <View style={{ gap: space.sm }}>
    <Line strong>{t("shadow.approval")}</Line>
    <Line>{t("shadow.approvalHelp", { button: t("shadow.confirm") })}</Line>
    {!!pending.detail && <Line tone="muted">{pending.detail}</Line>}
    <CommandBox command={pending.command} />
    <Line small tone="muted">{t("kernelPanel.facts.until", { time: time(pending.expiresAt) })}</Line>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      <Button kind="primary" label={t("shadow.confirm")} disabled={busy} onPress={onDone} />
      <Button label={t("shadow.cancel")} disabled={busy} onPress={onCancel} />
    </View>
  </View>;
}

/** Rows of a step or of another block with a padding of its own. They reach from edge to edge, with a line above and below. */
export function Inset({ children }: { children: ReactNode }) {
  const line = { height: hairline, backgroundColor: withAlpha(useKit().colors.text, 0.1) };
  return <View style={{ marginHorizontal: -space.lg }}>
    <View style={line} />
    {Children.toArray(children).map((child, index) => <View key={index}>{child}<View style={line} /></View>)}
  </View>;
}
