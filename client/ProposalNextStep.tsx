import { useTranslation } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { DismissibleHint, type HintPreferences } from "./DismissibleHint";
import { messages } from "./i18n";
import { useSwarmProposals } from "./SwarmProposals";
import { TeamAction, type TeamColors } from "./TeamControls";

export function ProposalNextStep({ preferences, colors }: {
  preferences: HintPreferences; colors: TeamColors;
}) {
  const { t } = useTranslation(messages);
  const hintId = "proposal-next-step";
  const dismissed = preferences.dismissedHints?.includes(hintId);
  const proposals = useSwarmProposals(preferences.workspaceId, { hint: true, enabled: !dismissed });
  const examplePrompt = t("guidance.examplePrompt");
  const copy = useMutation({ mutationFn: () => copyText(examplePrompt) });
  if (dismissed || !proposals.isSuccess || proposals.data.proposals.some(proposal => proposal.kind === "members")) return null;
  return <View style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, backgroundColor: colors.surface1 }}>
    <DismissibleHint preferences={preferences} hintId={hintId} colors={colors}>
      <View style={{ gap: 6 }}>
        <Text accessibilityLabel={t("guidance.nextProposal")} style={{ color: colors.foregroundMuted }}>{t("guidance.nextProposal")}</Text>
        <Text selectable accessibilityLabel={examplePrompt} style={{ color: colors.foreground }}>{examplePrompt}</Text>
        <TeamAction colors={colors} label={t("guidance.copyPrompt")} icon="Copy" disabled={copy.isPending} onPress={() => copy.mutate()} />
        {copy.isSuccess && <Text accessibilityLiveRegion="polite" style={{ color: colors.statusSuccess }}>{t("guidance.copied")}</Text>}
        {copy.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{t("guidance.copyError")}</Text>}
      </View>
    </DismissibleHint>
  </View>;
}
