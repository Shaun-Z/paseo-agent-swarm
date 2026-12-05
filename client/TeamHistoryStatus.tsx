import type { RpcOutput } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Pressable, Text } from "react-native";
import type { researchReadRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import type { TeamColors } from "./TeamControls";
import type { useTeamHistory } from "./useTeamHistory";

export function TeamHistoryStatus({ history, data, colors, fontSize }: {
  history: ReturnType<typeof useTeamHistory>;
  data: Pick<RpcOutput<typeof researchReadRpc>, "team" | "generatedMembers">;
  colors: TeamColors;
  fontSize?: number;
}) {
  const { t } = useTranslation(messages);
  const members = [...(data.team?.members ?? []), ...(data.generatedMembers ?? [])];
  const nameOf = (id: string) => members.find(member => member.id === id)?.name ?? id;
  const unavailableNames = [...new Set(history.unavailable.map(({ memberId }) => nameOf(memberId)))].join(", ");
  return <>
    {history.unavailable.length > 0 && <Text style={{ color: colors.foregroundMuted, fontSize }}>
      {t("research.history.unavailable", { count: history.unavailable.length, members: unavailableNames })}
    </Text>}
    {history.liveErrors.map(({ agentId, memberId, error }) => <Text key={agentId} style={{ color: colors.statusDanger, fontSize }}>
      {nameOf(memberId)}: {error}
    </Text>)}
    {history.liveErrors.length > 0 && <Pressable accessibilityRole="button" onPress={history.retry}>
      <Text style={{ color: colors.accent, fontSize }}>{t("research.retryMessages")}</Text>
    </Pressable>}
  </>;
}
