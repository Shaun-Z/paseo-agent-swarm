import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Linking, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { z } from "zod";
import { applySelectionOverride, diffLaunch, type MemberProposalV2ViewSchema, type MemberSelectionEdits } from "../shared/member-proposal-v2";
import { researchMemberApprovalRpc, researchMemberSelectionPreviewRpc, researchMemberSelectionRpc } from "../shared/research-rpc";
import { generatedLimit, requiresGeneratedAcknowledgement } from "../shared/generated-profiles";
import { canonical, type Member } from "../shared/research-team";
import type { SwarmGrant } from "../shared/swarm-grants";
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

function SelectionCheckbox({ label, checked, disabled, colors, onPress }: {
  label: string; checked: boolean; disabled?: boolean; colors: Colors; onPress(): void;
}) {
  return <Pressable accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked, disabled }}
    disabled={disabled} onPress={onPress} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
    <View style={{ width: 18, height: 18, borderRadius: 5, borderWidth: 1,
      borderColor: checked ? colors.accent : colors.border, backgroundColor: checked ? colors.accent : colors.surface0 }} />
    <Text style={{ color: disabled ? colors.foregroundMuted : colors.foreground, flexShrink: 1 }}>{label}</Text>
  </Pressable>;
}

function RoleEdits({ role, changes, colors, onChange }: {
  role: ViewRecord["proposal"]["roles"][number]; changes?: NonNullable<MemberSelectionEdits["roleOverrides"]>[string];
  colors: Colors; onChange(changes: NonNullable<MemberSelectionEdits["roleOverrides"]>[string]): void;
}) {
  const { t } = useTranslation(messages);
  const [expanded, setExpanded] = useState(false);
  const grants = changes?.grants ?? role.grants;
  const inputStyle = { color: colors.foreground, borderColor: colors.border, borderWidth: 1, borderRadius: 6, padding: 8 };
  return <View style={{ gap: 6 }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)}>
      <Text style={{ color: colors.accent }}>{t("memberProposal.editRole", { role: changes?.name ?? role.name })}</Text>
    </Pressable>
    {expanded && <>
      <TextInput accessibilityLabel={t("memberProposal.roleName")} placeholder={t("memberProposal.roleName")}
        placeholderTextColor={colors.foregroundMuted} style={inputStyle} value={changes?.name ?? role.name}
        onChangeText={name => onChange({ ...changes, name })} />
      <TextInput accessibilityLabel={t("memberProposal.rolePrompt")} multiline style={[inputStyle, { minHeight: 88 }]}
        value={changes?.promptBody ?? role.promptBody} onChangeText={promptBody => onChange({ ...changes, promptBody })} />
      {grants.map((grant, index) => {
        const scoped = grant.capability === "files.read" || grant.capability === "files.write" ||
          grant.capability === "team.message" || grant.capability === "web.fetch" || grant.capability === "paseo.read";
        return <View key={`${grant.capability}:${index}`} style={{ gap: 4 }}>
          <Text style={{ color: colors.foreground }}>{grant.capability}</Text>
          {scoped && <TextInput style={inputStyle} autoCapitalize="none" autoCorrect={false}
            accessibilityLabel={t("memberProposal.scope", { capability: grant.capability })}
            placeholder={t("memberProposal.scopeHint")} placeholderTextColor={colors.foregroundMuted}
            value={Array.isArray(grant.scope) ? grant.scope.join(",") : grant.scope ?? ""}
            onChangeText={value => {
              const scope = value === "*" && grant.capability === "team.message" ? "*" : value === "" ? undefined : value.split(",");
              onChange({ ...changes, grants: grants.map((item, i) => i === index ? { ...grant, scope } as SwarmGrant : item) });
            }} />}
          <Pressable accessibilityRole="button" accessibilityLabel={t("memberProposal.removeGrant", { capability: grant.capability })}
            onPress={() => onChange({ ...changes, grants: grants.filter((_, i) => i !== index) })}>
            <Text style={{ color: colors.accent }}>{t("memberProposal.removeGrant", { capability: grant.capability })}</Text>
          </Pressable>
        </View>;
      })}
      <Pressable accessibilityRole="button" onPress={() => onChange({})}>
        <Text style={{ color: colors.accent }}>{t("memberProposal.resetRole")}</Text>
      </Pressable>
    </>}
  </View>;
}

export function MemberProposalReview({ record, workspaceId, cwd, colors, refresh }: {
  record: ViewRecord; workspaceId: string; cwd: string; colors: Colors; refresh(): void;
}) {
  const { t } = useTranslation(messages);
  const select = useRpc(researchMemberSelectionRpc);
  const preview = useRpc(researchMemberSelectionPreviewRpc);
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
  const [draftSequence, setDraftSequence] = useState<number | null>(record.selection?.sequence ?? null);
  const [editDrafts, setEditDrafts] = useState(() => new Map<string, MemberSelectionEdits>(
    record.selection?.edits ? [[record.selection.compositionId, record.selection.edits]] : [],
  ));
  const choice = proposal.compositions.find(entry => entry.id === selected);
  const edits = editDrafts.get(selected) ?? {};
  const retained = choice?.members.filter(member => !edits.removedMemberIds?.includes(member.id)) ?? [];
  const selectionInput = () => ({
    workspaceId, proposalId: record.id, compositionId: selected, edits,
    expectedSequence: draftSequence,
    overrides: Object.fromEntries(retained.map(member => [
      member.id, diffLaunch(member.launchSnapshot, drafts.get(`${selected}:${member.id}`) ?? member.launchSnapshot),
    ]).filter(([, override]) => Object.keys(override).length)),
  });
  const estimatePreview = useMutation({ mutationFn: async () => {
    const input = selectionInput();
    return { key: canonical(input), estimate: await preview(input) };
  } });
  const mutation = useMutation({
    mutationFn: () => select(selectionInput()),
    onSuccess: selection => {
      setDraftSequence(selection.sequence);
      setEditDrafts(previous => new Map(previous).set(selection.compositionId, selection.edits ?? {}));
      const savedChoice = proposal.compositions.find(item => item.id === selection.compositionId);
      setDrafts(previous => new Map([...previous, ...(savedChoice?.members.map(member => [
        `${savedChoice.id}:${member.id}`, applySelectionOverride(member.launchSnapshot, selection.overrides[member.id]),
      ] as const) ?? [])]));
      refresh();
    },
  });
  const currentPreview = estimatePreview.data?.key === canonical(selectionInput()) ? estimatePreview.data.estimate : undefined;
  const [confirmation, setConfirmation] = useState<{ sequence: number; selectionHash: string; label: string; acknowledgements: Record<string, true> } | null>(null);
  const approval = useMutation({
    mutationFn: ({ sequence, selectionHash, acknowledgements }: NonNullable<typeof confirmation>) => approve({ workspaceId, proposalId: record.id, sequence, selectionHash, acknowledgements }),
    onSuccess: async () => { setConfirmation(null); await invalidateTeamQueries(cache); },
    onSettled: refresh,
  });
  const receipt = mutation.data ?? record.selection;
  const approvalDone = record.approval === "approved" || approval.isSuccess;
  const hasLocalChanges = canonical(edits) !== canonical(receipt?.edits ?? {}) || retained.some(member =>
    canonical(drafts.get(`${selected}:${member.id}`) ?? member.launchSnapshot) !==
    canonical(applySelectionOverride(member.launchSnapshot, receipt?.overrides[member.id])));
  const selectedLaunch = (member: NonNullable<typeof choice>["members"][number]) =>
    drafts.get(`${choice?.id}:${member.id}`) ?? member.launchSnapshot;
  const acknowledgementMembers = retained.filter(member => requiresGeneratedAcknowledgement(selectedLaunch(member).provider));
  const blocked = retained.some(member => generatedLimit(selectedLaunch(member).provider) === "unsupported");
  const canApprove = !blocked && !approvalDone && !approval.isPending && !mutation.isPending && (record.status === "valid" || !!receipt?.edits) &&
    !!receipt?.proposalHash && !!record.selectionHash && receipt.sequence === draftSequence && receipt.sequence === record.selection?.sequence && receipt.compositionId === choice?.id && !hasLocalChanges;
  const canConfirm = canApprove && confirmation?.sequence === receipt?.sequence && confirmation?.selectionHash === record.selectionHash &&
    acknowledgementMembers.every(member => confirmation?.acknowledgements[member.id] === true);
  const status = record.status === "valid" ? "proposals.valid" : record.status === "stale" ? "proposals.stale" : "proposals.unavailable";
  const saveDisabled = mutation.isPending || record.status === "unavailable" || !retained.length || retained.some(member => !(drafts.get(`${selected}:${member.id}`) ?? member.launchSnapshot).model);
  const setEdits = (next: MemberSelectionEdits) => {
    setConfirmation(null);
    setEditDrafts(previous => new Map(previous).set(selected, next));
    estimatePreview.reset();
  };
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
    {proposal.roles.filter(role => !receipt?.edits?.removedRoleIds?.includes(role.id)).map(role =>
      <ProposedRole key={role.id} role={{ ...role, ...receipt?.edits?.roleOverrides?.[role.id] }} colors={colors} />)}
    <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 10 }}>
      {proposal.compositions.map(entry => {
        const edited = receipt?.compositionId === entry.id;
        const estimate = (edited ? record.selectionEstimate : undefined) ?? record.estimates.find(item => item.id === entry.id);
        return <View key={entry.id} style={{ width: 245, gap: 6, padding: 10, borderWidth: 1, borderRadius: 8, borderColor: entry.id === selected ? colors.accent : colors.border }}>
          <Pressable accessibilityRole="radio" accessibilityState={{ checked: selected === entry.id }} onPress={() => { setConfirmation(null); setSelected(entry.id); mutation.reset(); }}>
            <Text style={{ color: selected === entry.id ? colors.accent : colors.foreground, fontWeight: "600" }}>{entry.label} · {t(`memberProposal.${entry.tier}`)}</Text>
          </Pressable>
          {entry.id === proposal.recommendedCompositionId && <Text style={{ color: colors.accent }}>{t("memberProposal.recommended")}</Text>}
          {estimate && <Text style={{ color: colors.foregroundMuted }}>{t(estimate.missingMemberIds.length ? "memberProposal.partialCost" : "memberProposal.relativeCost", { cost: estimate.knownSum })}</Text>}
          <Text selectable style={{ color: colors.foreground }}>{entry.rationale}</Text>
          {entry.members.filter(member => !edited || !receipt?.edits?.removedMemberIds?.includes(member.id)).map(member => {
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
      {choice.members.map(member => {
        const included = retained.some(candidate => candidate.id === member.id);
        return <View key={`${choice.id}:${member.id}`} style={{ gap: 6 }}>
          <SelectionCheckbox colors={colors} checked={included} disabled={included && retained.length === 1}
            label={t("memberProposal.keepMember", { member: member.name ?? member.id })}
            onPress={() => {
              const removedMemberIds = edits.removedMemberIds ?? [];
              const removedRoleIds = (edits.removedRoleIds ?? []).filter(id => included || id !== member.roleId);
              setEdits({ ...edits, removedRoleIds, removedMemberIds: included ? [...removedMemberIds, member.id] : removedMemberIds.filter(id => id !== member.id) });
            }} />
          {included && <>
            <Text style={{ color: colors.statusWarning }}>{t(limitKeys[generatedLimit(selectedLaunch(member).provider)])}</Text>
            <MemberLaunchEditor cwd={cwd} colors={colors} catalogOnly value={selectedLaunch(member)}
              onChange={value => { setConfirmation(null); estimatePreview.reset(); setDrafts(previous => new Map(previous).set(`${choice.id}:${member.id}`, value)); }} />
          </>}
        </View>;
      })}
      {proposal.roles.map(role => {
        const included = !edits.removedRoleIds?.includes(role.id);
        const required = retained.some(member => member.roleId === role.id);
        return <View key={`${choice.id}:${role.id}`} style={{ gap: 6 }}>
          <SelectionCheckbox colors={colors} checked={included} disabled={required}
            label={t("memberProposal.keepRole", { role: role.name })}
            onPress={() => {
              const removedRoleIds = edits.removedRoleIds ?? [];
              const roleOverrides = { ...edits.roleOverrides };
              if (included) delete roleOverrides[role.id];
              setEdits({ ...edits, roleOverrides, removedRoleIds: included ? [...removedRoleIds, role.id] : removedRoleIds.filter(id => id !== role.id) });
            }} />
          {included && <RoleEdits role={role} changes={edits.roleOverrides?.[role.id]} colors={colors}
            onChange={changes => setEdits({ ...edits, roleOverrides: { ...edits.roleOverrides, [role.id]: changes } })} />}
        </View>;
      })}
      <Pressable accessibilityRole="button" disabled={saveDisabled || estimatePreview.isPending} onPress={() => estimatePreview.mutate()}>
        <Text style={{ color: saveDisabled ? colors.foregroundMuted : colors.accent }}>{t("memberProposal.previewEdits")}</Text>
      </Pressable>
      {currentPreview && <Text style={{ color: colors.foregroundMuted }}>
        {t(currentPreview.missingMemberIds.length ? "memberProposal.partialCost" : "memberProposal.relativeCost", { cost: currentPreview.knownSum })}
      </Text>}
      {estimatePreview.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{t("memberProposal.previewError")}</Text>}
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
      {retained.some(member => selectedLaunch(member).provider === "claude") &&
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
