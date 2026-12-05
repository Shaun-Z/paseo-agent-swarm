import { useTranslation } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { messages } from "./i18n";
import { useSwarmProposals } from "./SwarmProposals";
import { TeamAction, type TeamColors } from "./TeamControls";

export function ProposalNextStep({ workspaceId, projectId, teamId, colors }: {
  workspaceId: string; projectId: string; teamId: string; colors: TeamColors;
}) {
  const { t } = useTranslation(messages);
  const cache = useQueryClient();
  const preferenceKey = ["swarm-guidance", "proposal-next-step", projectId, teamId];
  const { data: dismissed } = useQuery({
    queryKey: preferenceKey, queryFn: () => false, initialData: false, enabled: false, gcTime: Infinity,
  });
  const proposals = useSwarmProposals(workspaceId, { hint: true, enabled: !dismissed });
  const examplePrompt = t("guidance.examplePrompt");
  const copy = useMutation({ mutationFn: () => copyText(examplePrompt) });
  if (dismissed || !proposals.isSuccess || proposals.data.proposals.some(proposal => proposal.kind === "members")) return null;
  return <View style={{ gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, backgroundColor: colors.surface1 }}>
    <Text accessibilityLabel={t("guidance.nextProposal")} style={{ color: colors.foregroundMuted }}>
      {t("guidance.nextProposal")}
    </Text>
    <Text selectable accessibilityLabel={examplePrompt} style={{ color: colors.foreground }}>{examplePrompt}</Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      <TeamAction colors={colors} label={t("guidance.copyPrompt")} icon="Copy" disabled={copy.isPending} onPress={() => copy.mutate()} />
      <TeamAction colors={colors} label={t("guidance.dismiss")} icon="X" onPress={() => cache.setQueryData(preferenceKey, true)} />
    </View>
    {copy.isSuccess && <Text accessibilityLiveRegion="polite" style={{ color: colors.statusSuccess }}>{t("guidance.copied")}</Text>}
    {copy.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{t("guidance.copyError")}</Text>}
  </View>;
}
