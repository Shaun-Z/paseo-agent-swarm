import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { researchProposalsRpc } from "../shared/research-rpc";
import type { HintPreferences } from "./GuidanceTip";
import { messages } from "./i18n";
import { EmptyState, Notice } from "./kit/layout";
import { space, type, useKit } from "./kit/theme";
import { ModelGuideConflicts, ModelGuideProposal } from "./ModelGuideProposal";

export function useSwarmProposals(workspaceId: string) {
  const list = useRpc(researchProposalsRpc);
  return useQuery({
    queryKey: ["research", "proposals", workspaceId], queryFn: () => list({ workspaceId }), refetchInterval: 5000,
  });
}

export function SwarmProposals({ preferences }: { preferences: HintPreferences }) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const { workspaceId } = preferences;
  const query = useSwarmProposals(workspaceId);
  if (query.isPending) return <Text style={{ ...type.body, color: colors.muted }}>{t("loading")}</Text>;
  if (query.isError) return <Notice tone="danger" text={t("proposals.readError")} />;
  const proposals = query.data.proposals.filter(record => record.kind === "model-guide");
  const conflicts = query.data.migrationConflicts ?? [];
  return <View style={{ gap: space.lg }}>
    {!proposals.length && !conflicts.length && <EmptyState title={t("proposals.empty")}
      text={(["emptyHow", "emptyGuide", "emptySpawn", "emptySteward"] as const).map(key => t(`proposals.${key}`)).join("\n\n")} />}
    <ModelGuideConflicts conflicts={conflicts} />
    {proposals.map(record => {
      if (record.kind === "model-guide") return <ModelGuideProposal key={record.id} record={record} workspaceId={workspaceId} refresh={() => { void query.refetch(); }} />;
      return null;
    })}
  </View>;
}
