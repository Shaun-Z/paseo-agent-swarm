import { SpawnProposal } from "./SpawnControls";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { researchProposalsRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import { ModelGuideConflicts, ModelGuideProposal } from "./ModelGuideProposal";
import type { HintPreferences } from "./GuidanceTip";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];

export function useSwarmProposals(workspaceId: string) {
  const list = useRpc(researchProposalsRpc);
  return useQuery({
    queryKey: ["research", "proposals", workspaceId], queryFn: () => list({ workspaceId }), refetchInterval: 5000,
  });
}

export function SwarmProposals({ preferences, colors }: { preferences: HintPreferences; colors: Colors }) {
  const { t } = useTranslation(messages);
  const { workspaceId } = preferences;
  const query = useSwarmProposals(workspaceId);
  if (query.isPending) return <Text style={{ color: colors.foregroundMuted }}>{t("loading")}</Text>;
  if (query.isError) return <Text style={{ color: colors.statusDanger }}>{t("proposals.readError")}</Text>;
  const proposals = query.data.proposals.filter(record => record.kind === "spawn" || record.kind === "model-guide");
  const conflicts = query.data.migrationConflicts ?? [];
  return <View style={{ gap: 12 }}>
    {!proposals.length && !conflicts.length && <View style={{ gap: 8 }}>
      <Text style={{ color: colors.foreground }}>{t("proposals.empty")}</Text>
      <Text style={{ color: colors.foregroundMuted }}>{t("proposals.emptyHow")}</Text>
      {(["emptySpawn", "emptyGuide"] as const).map(key => <View key={key} style={{ flexDirection: "row", gap: 8, paddingLeft: 4 }}>
        <View style={{ width: 4, height: 4, borderRadius: 2, marginTop: 8, backgroundColor: colors.foregroundMuted }} />
        <Text style={{ flex: 1, color: colors.foregroundMuted }}>{t(`proposals.${key}`)}</Text>
      </View>)}
      <Text style={{ color: colors.foregroundMuted }}>{t("proposals.emptySteward")}</Text>
    </View>}
    <ModelGuideConflicts conflicts={conflicts} colors={colors} />
    {proposals.map(record => {
      if (record.kind === "spawn") return <SpawnProposal key={record.id} record={record} workspaceId={workspaceId} colors={colors} />;
      if (record.kind === "model-guide") return <ModelGuideProposal key={record.id} record={record} workspaceId={workspaceId} colors={colors} refresh={() => { void query.refetch(); }} />;
      return null;
    })}
  </View>;
}
