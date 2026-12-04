import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Linking, Pressable, ScrollView, Text, View } from "react-native";
import type { z } from "zod";
import { applySelectionOverride, diffLaunch, type MemberProposalV2ViewSchema } from "../shared/member-proposal-v2";
import { researchMemberApprovalRpc, researchMemberSelectionRpc } from "../shared/research-rpc";
import { generatedLimit, requiresGeneratedAcknowledgement } from "../shared/generated-profiles";
import { canonical, type Member } from "../shared/research-team";
import { MemberLaunchEditor } from "./MemberLaunchEditor";
import { messages } from "./i18n";
import { invalidateTeamQueries } from "./team-cache";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];
type ViewRecord = z.infer<typeof MemberProposalV2ViewSchema>;
type Launch = Member["launchSnapshot"];
const limitKeys = {
  claude: "generatedMembers.limitClaude", opencode: "generatedMembers.limitOpencode",
  pi: "generatedMembers.limitPi", codex: "generatedMembers.limitCodex", agy: "generatedMembers.limitAgy", unsupported: "generatedMembers.limitUnsupported",
} as const;

function ProposedRole({ role, colors }: { role: ViewRecord["proposal"]["roles"][number]; colors: Colors }) {
  const { t } = useTranslation(messages);
  const [expanded, setExpanded] = useState(false);
  return <View style={{ gap: 4 }}>
    <Text style={{ color: colors.foreground }}>{role.name} ({role.id})</Text>
    {role.grants.map((grant, i) => <Text key={i} selectable style={{ color: colors.foregroundMuted }}>
      {grant.capability}{"scope" in grant && grant.scope ? ` · ${Array.isArray(grant.scope) ? grant.scope.join(", ") : grant.scope}` : ""}
    </Text>)}
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)}>
      <Text style={{ color: colors.accent }}>{t(expanded ? "proposals.hidePrompt" : "proposals.showPrompt")}</Text>
    </Pressable>
    {expanded && <Text selectable style={{ color: colors.foregroundMuted }}>{role.promptBody}</Text>}
  </View>;
}

export function MemberProposalReview({ record, workspaceId, cwd, colors, refresh }: {
  record: ViewRecord; workspaceId: string; cwd: string; colors: Colors; refresh(): void;
}) {
  const { t } = useTranslation(messages);
  const select = useRpc(researchMemberSelectionRpc);
  const approve = useRpc(researchMemberApprovalRpc);
  const cache = useQueryClient();
  const { proposal } = record;
  const [selected, setSelected] = useState(() => record.selection?.compositionId ?? proposal.recommendedCompositionId);
  const [drafts, setDrafts] = useState<Map<string, Launch>>(() => {
    const choice = proposal.compositions.find(entry => entry.id === record.selection?.compositionId);
    return new Map(choice?.members.map(member => [
      `${choice.id}:${member.id}`, applySelectionOverride(member.launchSnapshot, record.selection?.overrides[member.id]),
    ]));
  });
  const mutation = useMutation({
    mutationFn: () => {
      if (!choice) throw new Error("Composition not found.");
      const overrides = Object.fromEntries(choice.members.map(member => [
        member.id, diffLaunch(member.launchSnapshot, drafts.get(`${choice.id}:${member.id}`) ?? member.launchSnapshot),
      ]));
      return select({ workspaceId, proposalId: record.id, compositionId: choice.id, overrides });
    },
    onSuccess: refresh,
  });
  const choice = proposal.compositions.find(entry => entry.id === selected);
  const [confirmation, setConfirmation] = useState<{ sequence: number; selectionHash: string; label: string; acknowledgements: Record<string, true> } | null>(null);
  const approval = useMutation({
    mutationFn: ({ sequence, selectionHash, acknowledgements }: NonNullable<typeof confirmation>) => approve({ workspaceId, proposalId: record.id, sequence, selectionHash, acknowledgements }),
    onSuccess: async () => { setConfirmation(null); await invalidateTeamQueries(cache); },
    onSettled: refresh,
  });
  const receipt = record.selection;
  const approvalDone = record.approval === "approved" || approval.isSuccess;
  const hasLocalChanges = choice?.members.some(member =>
    canonical(drafts.get(`${choice.id}:${member.id}`) ?? member.launchSnapshot) !==
    canonical(applySelectionOverride(member.launchSnapshot, receipt?.overrides[member.id])));
  const selectedLaunch = (member: NonNullable<typeof choice>["members"][number]) =>
    drafts.get(`${choice?.id}:${member.id}`) ?? member.launchSnapshot;
  const acknowledgementMembers = choice?.members.filter(member => requiresGeneratedAcknowledgement(selectedLaunch(member).provider)) ?? [];
  const blocked = choice?.members.some(member => generatedLimit(selectedLaunch(member).provider) === "unsupported");
  const canApprove = !blocked && !approvalDone && !approval.isPending && !mutation.isPending && record.status === "valid" &&
    !!receipt?.proposalHash && !!record.selectionHash && receipt.compositionId === choice?.id && !hasLocalChanges;
  const canConfirm = canApprove && confirmation?.sequence === receipt?.sequence && confirmation?.selectionHash === record.selectionHash &&
    acknowledgementMembers.every(member => confirmation?.acknowledgements[member.id] === true);
  const status = record.status === "valid" ? "proposals.valid" : record.status === "stale" ? "proposals.stale" : "proposals.unavailable";
  const saveDisabled = mutation.isPending || record.status !== "valid" || !choice || choice.members.some(member => !(drafts.get(`${choice.id}:${member.id}`) ?? member.launchSnapshot).model);
  return <View style={{ gap: 10, borderWidth: 1, borderRadius: 10, borderColor: colors.border, padding: 12 }}>
    <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "600" }}>{proposal.title}</Text>
    <Text style={{ color: record.status === "valid" ? colors.statusSuccess : colors.statusWarning }}>{t(status)}</Text>
    {[...new Set(record.issues.map(issue => issue.path))].map(path => <Text key={path} selectable style={{ color: colors.foregroundMuted }}>{path}</Text>)}
    <Text selectable style={{ color: colors.foreground }}>{proposal.rationale}</Text>
    {!!proposal.recommendationRationale && <Text selectable style={{ color: colors.foregroundMuted }}>{proposal.recommendationRationale}</Text>}
    {proposal.references?.map((reference, i) => <View key={i}>
      {reference.url ? <Pressable accessibilityRole="link" onPress={() => { if (reference.url) void Linking.openURL(reference.url).catch(() => {}); }}>
        <Text style={{ color: colors.accent }}>{reference.title}</Text>
      </Pressable> : <Text style={{ color: colors.foreground }}>{reference.title}</Text>}
      {reference.note && <Text selectable style={{ color: colors.foregroundMuted }}>{reference.note}</Text>}
    </View>)}
    {proposal.roles.map(role => <ProposedRole key={role.id} role={role} colors={colors} />)}
    <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 10 }}>
      {proposal.compositions.map(entry => {
        const estimate = record.estimates.find(item => item.id === entry.id);
        return <View key={entry.id} style={{ width: 245, gap: 6, padding: 10, borderWidth: 1, borderRadius: 8, borderColor: entry.id === selected ? colors.accent : colors.border }}>
          <Pressable accessibilityRole="radio" accessibilityState={{ checked: selected === entry.id }} onPress={() => { setConfirmation(null); setSelected(entry.id); mutation.reset(); }}>
            <Text style={{ color: selected === entry.id ? colors.accent : colors.foreground, fontWeight: "600" }}>{entry.label} · {t(`memberProposal.${entry.tier}`)}</Text>
          </Pressable>
          {entry.id === proposal.recommendedCompositionId && <Text style={{ color: colors.accent }}>{t("memberProposal.recommended")}</Text>}
          {estimate && <Text style={{ color: colors.foregroundMuted }}>{t(estimate.missingMemberIds.length ? "memberProposal.partialCost" : "memberProposal.relativeCost", { cost: estimate.knownSum })}</Text>}
          <Text selectable style={{ color: colors.foreground }}>{entry.rationale}</Text>
          {entry.members.map(member => {
            const settings = applySelectionOverride(member.launchSnapshot, receipt?.compositionId === entry.id ? receipt.overrides[member.id] : undefined);
            const limit = record.memberLimits?.find(item => item.compositionId === entry.id && item.memberId === member.id)?.limit ?? generatedLimit(settings.provider);
            return <View key={member.id}>
              <Text selectable style={{ color: colors.foregroundMuted }}>{[member.name ?? member.id, `${settings.provider}/${settings.model}`, settings.thinkingOptionId, settings.modeId].filter(Boolean).join(" · ")}</Text>
              <Text style={{ color: colors.statusWarning }}>{t(limitKeys[limit])}</Text>
            </View>;
          })}
          {estimate?.knowledge.map(ref => <Text key={ref.reference} selectable style={{ color: ref.status === "current" ? colors.foregroundMuted : colors.statusWarning }}>
            {ref.reference} · {t(`memberProposal.${ref.status}`)}
          </Text>)}
        </View>;
      })}
    </ScrollView>
    {choice && !approvalDone && <View style={{ gap: 10 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{t("memberProposal.fineTune", { label: choice.label })}</Text>
      {choice.members.map(member => <View key={`${choice.id}:${member.id}`} style={{ gap: 6 }}>
        <Text style={{ color: colors.foreground }}>{member.name ?? member.id}</Text>
        <Text style={{ color: colors.statusWarning }}>{t(limitKeys[generatedLimit(selectedLaunch(member).provider)])}</Text>
        <MemberLaunchEditor cwd={cwd} colors={colors} catalogOnly value={drafts.get(`${choice.id}:${member.id}`) ?? member.launchSnapshot}
          onChange={value => { setConfirmation(null); setDrafts(previous => new Map(previous).set(`${choice.id}:${member.id}`, value)); }} />
      </View>)}
    </View>}
    {mutation.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{t("memberProposal.saveError")}</Text>}
    {(mutation.data ?? record.selection)?.compositionId === selected && <Text style={{ color: colors.statusSuccess }}>{t("memberProposal.saved")}</Text>}
    {!approvalDone && <Pressable accessibilityRole="button" accessibilityState={{ disabled: saveDisabled || approval.isPending }} disabled={saveDisabled || approval.isPending} onPress={() => { setConfirmation(null); mutation.mutate(); }}
      style={{ alignSelf: "flex-start", padding: 9, borderWidth: 1, borderColor: colors.border, borderRadius: 8 }}>
      <Text style={{ color: saveDisabled ? colors.foregroundMuted : colors.accent }}>{t("memberProposal.save")}</Text>
    </Pressable>}
    {approvalDone && <Text style={{ color: colors.statusSuccess }}>{t("generatedMembers.approved")}</Text>}
    {!!approval.data?.reopenFailed?.length && <Text style={{ color: colors.statusWarning }}>
      {t("generatedMembers.reopen", { members: approval.data.reopenFailed.join(", ") })}
    </Text>}
    {!approvalDone && receipt && <View style={{ gap: 8 }}>
      {choice?.members.some(member => selectedLaunch(member).provider === "claude") &&
        <Text style={{ color: colors.statusWarning }}>{t("generatedMembers.bestEffort")}</Text>}
      {record.approval === "failed" && <Text style={{ color: colors.statusDanger }}>{t("generatedMembers.failed")}</Text>}
      {confirmation ? <View style={{ gap: 8 }}>
        <Text style={{ color: colors.foreground }}>{t("generatedMembers.confirmApproval", { label: confirmation.label })}</Text>
        {acknowledgementMembers.map(member => {
          const checked = confirmation.acknowledgements[member.id] === true;
          const label = `${member.name ?? member.id} · ${t(limitKeys[generatedLimit(selectedLaunch(member).provider)])}`;
          return <Pressable key={member.id} accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked, disabled: approval.isPending }}
            disabled={approval.isPending} style={{ flexDirection: "row", alignItems: "center", gap: 8 }} onPress={() => {
              const acknowledgements = { ...confirmation.acknowledgements };
              if (checked) delete acknowledgements[member.id];
              else acknowledgements[member.id] = true;
              setConfirmation({ ...confirmation, acknowledgements });
            }}>
            <View style={{ width: 18, height: 18, flexShrink: 0, borderRadius: 5, borderWidth: 1,
              borderColor: checked ? colors.accent : colors.border, backgroundColor: checked ? colors.accent : colors.surface0 }} />
            <Text style={{ color: colors.foreground, flexShrink: 1 }}>{label}</Text>
          </Pressable>;
        })}
        <Pressable accessibilityRole="button" accessibilityState={{ disabled: !canConfirm }} disabled={!canConfirm} onPress={() => approval.mutate(confirmation)}>
          <Text style={{ color: canConfirm ? colors.accent : colors.foregroundMuted }}>{t("generatedMembers.approve")}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" disabled={approval.isPending} onPress={() => setConfirmation(null)}>
          <Text style={{ color: colors.foregroundMuted }}>{t("review.cancel")}</Text>
        </Pressable>
      </View> : <Pressable accessibilityRole="button" accessibilityState={{ disabled: !canApprove }} disabled={!canApprove}
        onPress={() => setConfirmation({ sequence: receipt.sequence, selectionHash: record.selectionHash!, label: choice!.label, acknowledgements: {} })}>
        <Text style={{ color: canApprove ? colors.accent : colors.foregroundMuted }}>{t("generatedMembers.reviewApproval")}</Text>
      </Pressable>}
      {approval.error && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>
        {t("generatedMembers.approvalError")} {String(approval.error)}
      </Text>}
    </View>}
  </View>;
}
