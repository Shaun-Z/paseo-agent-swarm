import { SpawnProposal } from "./SpawnControls";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Linking, Pressable, Text, View } from "react-native";
import { researchProposalsRpc } from "../shared/research-rpc";
import type { SwarmProposal } from "../shared/swarm-proposal";
import { messages } from "./i18n";
import { ModelGuideConflicts, ModelGuideProposal } from "./ModelGuideProposal";
import { MemberProposalReview } from "./MemberProposalReview";
import { DismissibleHint, type HintPreferences } from "./DismissibleHint";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];

function ProposalRole({ role, colors }: { role: SwarmProposal["roles"][number]; colors: Colors }) {
  const { t } = useTranslation(messages);
  const [expanded, setExpanded] = useState(false);
  return <View style={{ gap: 5 }}>
    <Text style={{ color: colors.foreground }}>{role.name} ({role.id})</Text>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(!expanded)}>
      <Text style={{ color: colors.accent }}>{expanded ? t("proposals.hidePrompt") : t("proposals.showPrompt")}</Text>
    </Pressable>
    {expanded && <Text selectable style={{ color: colors.foregroundMuted }}>{role.promptBody}</Text>}
    {role.tools?.canSpawn && <Text style={{ color: colors.statusWarning }}>{t("proposals.spawnInfo")}</Text>}
  </View>;
}

export function useSwarmProposals(workspaceId: string, { enabled = true, hint = false } = {}) {
  const list = useRpc(researchProposalsRpc);
  return useQuery({
    queryKey: ["research", "proposals", workspaceId], queryFn: () => list({ workspaceId }), enabled,
    refetchInterval: query => {
      if (!hint) return 5000;
      return query.state.data?.proposals.some(record => record.kind === "members") ? false : 30_000;
    },
  });
}

export function SwarmProposals({ preferences, cwd, colors }: { preferences: HintPreferences; cwd: string; colors: Colors }) {
  const { t } = useTranslation(messages);
  const { workspaceId } = preferences;
  const query = useSwarmProposals(workspaceId);
  if (query.isPending) return <Text style={{ color: colors.foregroundMuted }}>{t("loading")}</Text>;
  if (query.isError) return <Text style={{ color: colors.statusDanger }}>{t("proposals.readError")}</Text>;
  const proposals = query.data.proposals;
  const conflicts = query.data.migrationConflicts ?? [];
  return <View style={{ gap: 12 }}>
    {!proposals.length && !conflicts.length && <View style={{ gap: 5 }}>
      <Text style={{ color: colors.foreground }}>{t("proposals.empty")}</Text>
      <DismissibleHint preferences={preferences} hintId="proposals-empty" colors={colors}>
        <Text style={{ color: colors.foregroundMuted }}>{t("guidance.proposalsEmpty")}</Text>
      </DismissibleHint>
    </View>}
    <ModelGuideConflicts conflicts={conflicts} colors={colors} />
    {proposals.map(record => {
      if (record.kind === "spawn") return <SpawnProposal key={record.id} record={record} workspaceId={workspaceId} colors={colors} />;
      if (record.kind === "model-guide") return <ModelGuideProposal key={record.id} record={record} workspaceId={workspaceId} colors={colors} refresh={() => { void query.refetch(); }} />;
      if (record.schemaVersion === 2) return <MemberProposalReview key={record.id} record={record} workspaceId={workspaceId} cwd={cwd} colors={colors} refresh={() => { void query.refetch(); }} />;
      const { id, proposal } = record;
      return <View key={id} style={{ gap: 10, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12 }}>
      <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "600" }}>{proposal.title}</Text>
      <Text style={{ color: colors.statusWarning }}>{t("memberProposal.legacy")}</Text>
      <Text selectable style={{ color: colors.foreground }}>{proposal.rationale}</Text>
      {proposal.references?.map((ref, index) => <View key={index} style={{ gap: 3 }}>
        {ref.url ? <Pressable accessibilityRole="link" onPress={() => { void Linking.openURL(ref.url!).catch(() => {}); }}>
          <Text style={{ color: colors.accent }}>{ref.title}</Text>
        </Pressable> : <Text style={{ color: colors.foreground }}>{ref.title}</Text>}
        {!!ref.note && <Text style={{ color: colors.foregroundMuted }}>{ref.note}</Text>}
      </View>)}
      {!!proposal.roles.length && <Text style={{ color: colors.foregroundMuted, fontWeight: "600" }}>{t("proposals.roles")}</Text>}
      {proposal.roles.map(role => <ProposalRole key={role.id} role={role} colors={colors} />)}
      {!!proposal.members.length && <Text style={{ color: colors.foregroundMuted, fontWeight: "600" }}>{t("proposals.members")}</Text>}
      {proposal.members.map(member => <View key={member.id} style={{ gap: 3 }}>
        <Text style={{ color: colors.foreground }}>{member.name ?? member.id} · {member.roleId}</Text>
        <Text selectable style={{ color: colors.foregroundMuted }}>{[
          `${member.launchSnapshot.provider}/${member.launchSnapshot.model}`,
          member.launchSnapshot.modeId, member.launchSnapshot.thinkingOptionId,
        ].filter(Boolean).join(" · ")}</Text>
        {member.launchSnapshot.featureValues && <Text selectable style={{ color: colors.foregroundMuted }}>{JSON.stringify(member.launchSnapshot.featureValues, null, 2)}</Text>}
      </View>)}
    </View>;
    })}
  </View>;
}
