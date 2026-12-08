import { SpawnProposal } from "./SpawnControls";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { researchProposalsRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import { ModelGuideConflicts, ModelGuideProposal } from "./ModelGuideProposal";
import { GuidanceTip, type HintPreferences } from "./GuidanceTip";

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
    {!proposals.length && !conflicts.length && <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
      <Text style={{ color: colors.foreground }}>{t("proposals.empty")}</Text>
      <GuidanceTip preferences={preferences} colors={colors}
        label={t("proposals.title")} hints={[{ id: "proposals-empty", text: t("guidance.proposalsEmpty") }]} />
    </View>}
    <ModelGuideConflicts conflicts={conflicts} colors={colors} />
    {proposals.map(record => {
      if (record.kind === "spawn") return <SpawnProposal key={record.id} record={record} workspaceId={workspaceId} colors={colors} />;
      if (record.kind === "model-guide") return <ModelGuideProposal key={record.id} record={record} workspaceId={workspaceId} colors={colors} refresh={() => { void query.refetch(); }} />;
      return null;
    })}
  </View>;
}
