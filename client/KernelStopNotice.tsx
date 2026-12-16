import { useTranslation } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import { messages } from "./i18n";
import type { KernelStop } from "../shared/research-rpc";
import { space, type } from "./kit/theme";

const texts = {
  stopped: "kernelStop.stopped", unknown: "kernelStop.unknown", unavailable: "kernelStop.unavailable",
  switching: "kernelStop.switching", switch_cancelled: "kernelStop.switchCancelled",
  after_switch: "kernelStop.afterSwitch", after_handback: "kernelStop.afterHandback",
} as const;
const endTexts = { switch: "kernelStop.endsWithSwitch", handback: "kernelStop.endsWithHandback" } as const;
/** The user's request has been carried out. Every other state needs attention. */
const settled = new Set<KernelStop["state"]>(["stopped", "switch_cancelled"]);

/** What became of Remove or Stop All when the kernel is involved, with a link to each session that may still run. */
export function KernelStopNotice({ stop, colors, onOpenAgent }: {
  stop?: KernelStop; colors: Record<"foreground" | "foregroundMuted" | "statusWarning" | "accent", string>; onOpenAgent?: (agentId: string) => void;
}) {
  const { t } = useTranslation(messages);
  if (!stop) return null;
  const { state, sessions, sessionsEnd, unsaved, unlisted } = stop;
  return <View style={{ gap: space.xs }}>
    <Text accessibilityRole="alert" style={{ ...type.body, color: settled.has(state) ? colors.foreground : colors.statusWarning }}>{[t(texts[state]),
      ...(sessionsEnd ? [t(endTexts[sessionsEnd])] : []), ...(unsaved ? [t("kernelStop.unsaved")] : [])].join(" ")}</Text>
    {unlisted && <Text style={{ ...type.body, color: colors.statusWarning }}>{t("kernelStop.unlisted")}</Text>}
    {sessions.length > 0 && <Text style={{ ...type.body, color: colors.foregroundMuted }}>{t("kernelStop.sessions")}</Text>}
    {sessions.map(({ memberId, agentId }, index) => {
      const name = memberId ?? agentId ?? t("kernelStop.unnamed");
      return agentId && onOpenAgent
        ? <Pressable key={agentId} accessibilityRole="link" accessibilityLabel={t("kernelStop.open", { member: name })} onPress={() => onOpenAgent(agentId)} hitSlop={space.md} style={{ minHeight: 24, justifyContent: "center" }}>
          <Text style={{ ...type.body, color: colors.accent }}>{name}</Text>
        </Pressable>
        : <Text key={agentId ?? index} style={{ ...type.body, color: colors.foreground }}>{name}</Text>;
    })}
  </View>;
}
