import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { MemberMigrationRequest, MigrationPreview } from "../shared/member-migration";
import { canonical, type Member } from "../shared/research-team";
import { researchMigrationCancelRpc, researchMigrationConfirmRpc, researchMigrationPreviewRpc, researchMigrationTargetsRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import { SettingsLine } from "./MemberSettings";
import { TeamAction, type TeamColors } from "./TeamControls";

function Choice({ label, checked, disabled, change, colors }: {
  label: string; checked: boolean; disabled?: boolean; change(): void; colors: TeamColors;
}) {
  return <Pressable accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked, disabled }}
    disabled={disabled} onPress={change} style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
    <View style={{ height: 16, width: 16, borderRadius: 4, borderWidth: 1,
      borderColor: checked ? colors.accent : colors.border, backgroundColor: checked ? colors.accent : colors.surface0 }} />
    <Text style={{ color: colors.foreground, flexShrink: 1 }}>{label}</Text>
  </Pressable>;
}

export function MemberMigration({ workspaceId, sourceOrchestrator, specMembers, generatedMembers, colors, disabled, onMoved, onOpenAgent }: {
  workspaceId: string; sourceOrchestrator: string; specMembers: Member[]; generatedMembers: Member[];
  colors: TeamColors; disabled: boolean; onMoved(): Promise<void>; onOpenAgent?: (agentId: string) => void;
}) {
  const { t } = useTranslation(messages);
  const targets = useRpc(researchMigrationTargetsRpc);
  const preview = useRpc(researchMigrationPreviewRpc);
  const confirm = useRpc(researchMigrationConfirmRpc);
  const cancelLegacy = useRpc(researchMigrationCancelRpc);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [target, setTarget] = useState<MemberMigrationRequest["target"]>({ kind: "new", name: "", workspace: "" });
  const [replacement, setReplacement] = useState<string>();
  const [renames, setRenames] = useState(new Map<string, string>());
  const [roleEdits, setRoleEdits] = useState(new Map<string, NonNullable<MemberMigrationRequest["roles"]>[string]>());
  const available = [...specMembers, ...generatedMembers];
  const chosen = selected.flatMap(id => available.find(member => member.id === id) ?? []);
  const roleIds = [...new Set(chosen.map(member => member.roleId))];
  const members = chosen.map(member => ({ memberId: member.id, targetMemberId: renames.get(member.id)?.trim() || undefined }));
  const movingLead = selected.includes(sourceOrchestrator);
  const input: MemberMigrationRequest = { workspaceId, target, members,
    roles: Object.fromEntries(roleIds.flatMap(id => roleEdits.has(id) ? [[id, roleEdits.get(id)!]] : [])),
    ...(movingLead && replacement ? { sourceOrchestratorMemberId: replacement } : {}) };
  const options = useQuery({ queryKey: ["research", "migration-targets", workspaceId], queryFn: () => targets({ workspaceId }), enabled: open });
  const review = useMutation({ mutationFn: async () => ({ request: input, preview: await preview(input) }) });
  const move = useMutation({
    mutationFn: confirm,
    onSuccess: async () => {
      setSelected([]);
      setRenames(new Map());
      setRoleEdits(new Map());
      setReplacement(undefined);
      review.reset();
      await onMoved();
      await options.refetch();
    },
    onError: () => { void options.refetch(); },
  });
  const cancelled = useMutation({
    mutationFn: cancelLegacy,
    onSuccess: async () => { review.reset(); move.reset(); await options.refetch(); },
  });
  const pending = options.data?.pending[0];
  const busy = review.isPending || move.isPending || cancelled.isPending;
  const blocked = busy || disabled || !!pending;
  const previewResult = pending?.preview ?? review.data?.preview;
  const currentReview = review.data && canonical(review.data.request) === canonical(input) ? review.data : undefined;
  const canReview = !blocked && members.length > 0 && (target.kind === "existing" || (!!target.name.trim() && !!target.workspace.trim()));
  const inputStyle = { color: colors.foreground, borderColor: colors.border, borderWidth: 1, borderRadius: 6, padding: 8 };
  const field = (label: string, value: string, update: (value: string) => void) =>
    <View style={{ gap: 3 }}><Text style={{ color: colors.foregroundMuted }}>{label}</Text>
      <TextInput accessibilityLabel={label} editable={!blocked} value={value} onChangeText={update}
        autoCapitalize="none" autoCorrect={false} style={inputStyle} /></View>;
  const updateRole = (id: string, changes: NonNullable<MemberMigrationRequest["roles"]>[string]) =>
    setRoleEdits(previous => new Map(previous).set(id, { ...previous.get(id), ...changes }));

  if (!open) return <TeamAction label={t("migration.start")} icon="ArrowRight" colors={colors} disabled={disabled} onPress={() => setOpen(true)} />;
  return <View style={{ gap: 10, padding: 12, borderWidth: 1, borderColor: colors.border, borderRadius: 8 }}>
    {pending ? <Text style={{ color: colors.statusWarning }}>{t("migration.resumeNote")}</Text> : <>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{t("migration.target")}</Text>
      {(options.data?.targets ?? []).map(row => <Choice key={row.teamId} label={`${row.workspace} (${row.teamId})`}
        colors={colors} disabled={blocked} checked={target.kind === "existing" && target.teamId === row.teamId}
        change={() => setTarget({ kind: "existing", teamId: row.teamId })} />)}
      <Choice label={t("migration.newSwarm")} colors={colors} disabled={blocked} checked={target.kind === "new"}
        change={() => setTarget({ kind: "new", name: "", workspace: "" })} />
      {target.kind === "new" && <>
        {field(t("migration.swarmName"), target.name, name => setTarget({ ...target, name }))}
        {field(t("migration.workspace"), target.workspace, workspace => setTarget({ ...target, workspace }))}
        <Text style={{ color: colors.foreground }}>{t("migration.targetLead")}</Text>
        {members.map((member, index) => {
          const id = member.targetMemberId ?? member.memberId;
          const checked = (target.orchestratorMemberId ?? members[0]?.targetMemberId ?? members[0]?.memberId) === id;
          return <Choice key={member.memberId} label={id} checked={checked} colors={colors} disabled={blocked}
            change={() => setTarget({ ...target, orchestratorMemberId: index === 0 ? undefined : id })} />;
        })}
      </>}
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{t("migration.members")}</Text>
      {available.map(member => {
        const checked = selected.includes(member.id);
        return <View key={member.id} style={{ gap: 4 }}>
          <Choice label={member.name ?? member.id} checked={checked} colors={colors} disabled={blocked} change={() =>
            setSelected(previous => checked ? previous.filter(id => id !== member.id) : [...previous, member.id])} />
          {checked && field(t("migration.renameMember", { member: member.id }), renames.get(member.id) ?? member.id,
            value => setRenames(previous => new Map(previous).set(member.id, value)))}
        </View>;
      })}
      {movingLead && <>
        <Text style={{ color: colors.foreground }}>{t("migration.sourceLead")}</Text>
        {specMembers.filter(member => !selected.includes(member.id)).map(member => <Choice key={member.id}
          label={member.name ?? member.id} checked={replacement === member.id} disabled={blocked} colors={colors}
          change={() => setReplacement(member.id)} />)}
      </>}
      {roleIds.map(roleId => <View key={roleId} style={{ gap: 5 }}>
        {field(t("migration.renameRole", { role: roleId }), roleEdits.get(roleId)?.targetRoleId ?? roleId,
          value => updateRole(roleId, { targetRoleId: value.trim() || undefined }))}
        <RecipientChoices roleId={roleId} preview={review.data?.preview} selected={roleEdits.get(roleId)?.messageRecipients}
          colors={colors} disabled={blocked} onChange={messageRecipients => updateRole(roleId, { messageRecipients })} />
      </View>)}
      <TeamAction label={t("migration.preview")} icon="FileText" colors={colors} disabled={!canReview} onPress={() => review.mutate()} />
    </>}
    {!!pending?.legacyPromptConflicts?.length && <View style={{ gap: 4 }}>
      <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>
        {t(pending.canCancel ? "migration.legacyCancelNote" : "migration.legacyRestoreNote")}
      </Text>
      {pending.legacyPromptConflicts.map(path => <Text key={path} selectable style={{ color: colors.foregroundMuted }}>{path}</Text>)}
    </View>}
    {previewResult && <MigrationDiff result={previewResult} colors={colors} />}
    {pending ? <TeamAction label={t("migration.resume")} icon="RotateCcw" colors={colors} disabled={busy || disabled}
      onPress={() => move.mutate(pending.request)} /> : currentReview?.preview.previewHash &&
      <TeamAction label={t("migration.confirm")} icon="ArrowRight" colors={colors} disabled={blocked}
        onPress={() => move.mutate({ ...currentReview.request, migrationId: currentReview.preview.migrationId, previewHash: currentReview.preview.previewHash! })} />}
    {pending?.canCancel && <TeamAction label={t("migration.cancelLegacy")} icon="X" colors={colors} disabled={busy || disabled}
      onPress={() => {
        const { workspaceId, migrationId, previewHash } = pending.request;
        move.reset();
        cancelled.mutate({ workspaceId, migrationId, previewHash });
      }} />}
    {move.data && <View style={{ gap: 5 }}>
      <Text style={{ color: colors.statusSuccess }}>{t("migration.completed", { workspace: move.data.target.workspace })}</Text>
      {move.data.archives.map(row => <TeamAction key={row.agentId} colors={colors} icon="MessageSquare" disabled={!onOpenAgent}
        label={t("migration.archivedSession", { member: row.memberId })} onPress={() => onOpenAgent?.(row.agentId)} />)}
    </View>}
    {(options.error ?? review.error ?? move.error ?? cancelled.error) && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>
      {String(options.error ?? review.error ?? move.error ?? cancelled.error)}
    </Text>}
    <TeamAction label={t("review.cancel")} icon="X" colors={colors} disabled={busy} onPress={() => setOpen(false)} />
  </View>;
}

function RecipientChoices({ roleId, preview, selected, colors, disabled, onChange }: {
  roleId: string; preview?: MigrationPreview; selected?: string[]; colors: TeamColors; disabled: boolean;
  onChange(ids: string[]): void;
}) {
  const { t } = useTranslation(messages);
  const role = preview?.roles.find(row => row.sourceRoleId === roleId);
  if (!role || (!role.allowedRecipients.length && !role.missingRecipients.length)) return null;
  const current = selected ?? role.allowedRecipients;
  return <View style={{ gap: 4 }}>
    <Text style={{ color: colors.foreground }}>{t("migration.recipients")}</Text>
    {role.allowedRecipients.map(id => <Choice key={id} label={id} checked={current.includes(id)} disabled={disabled} colors={colors}
      change={() => onChange(current.includes(id) ? current.filter(other => other !== id) : [...current, id])} />)}
    {role.missingRecipients.length > 0 && <TeamAction colors={colors} label={t("migration.dropMissing")} icon="Check" disabled={disabled}
      onPress={() => onChange(current.filter(id => role.allowedRecipients.includes(id)))} />}
  </View>;
}

function MigrationDiff({ result, colors }: { result: MigrationPreview; colors: TeamColors }) {
  const { t } = useTranslation(messages);
  return <View style={{ gap: 6 }}>
    {result.target && <Text style={{ color: colors.foreground }}>{t("migration.targetFile", { file: result.target.file })}</Text>}
    {result.orchestratorMemberId && <Text style={{ color: colors.foregroundMuted }}>
      {t("migration.previewLead", { member: result.orchestratorMemberId })}
    </Text>}
    {result.items.map(item => <View key={item.sourceMemberId} style={{ gap: 4 }}>
      <Text style={{ color: colors.foreground }}>{t("migration.memberDiff", { from: item.sourceMemberId, to: item.member.id, role: item.member.roleId })}</Text>
      <SettingsLine settings={item.member.launchSnapshot} saved colors={colors} />
    </View>)}
    {result.roles.map(item => <View key={item.sourceRoleId} style={{ gap: 4 }}>
      <Text style={{ color: colors.foreground }}>{item.role.name} ({item.role.id})</Text>
      {item.promptPaths.map(path => <Text key={path} selectable style={{ color: colors.foregroundMuted }}>{path}</Text>)}
      {item.role.grants?.map((grant, index) => <Text key={index} style={{ color: colors.foregroundMuted }}>
        {grant.capability}{"scope" in grant && grant.scope ? ` · ${Array.isArray(grant.scope) ? grant.scope.join(", ") : grant.scope}` : ""}
      </Text>)}
    </View>)}
    {!!result.sourceMembersRemoved.length && <Text style={{ color: colors.foregroundMuted }}>{t("migration.removeMembers", { members: result.sourceMembersRemoved.join(", ") })}</Text>}
    {!!result.sourceRolesRemoved.length && <Text style={{ color: colors.foregroundMuted }}>{t("migration.removeRoles", { roles: result.sourceRolesRemoved.join(", ") })}</Text>}
    {result.sourceScopeChanges.map(change => <Text key={change.roleId} style={{ color: colors.foregroundMuted }}>
      {t("migration.sourceScopes", { role: change.roleId, members: change.recipientsRemoved.join(", ") })}
    </Text>)}
    {result.archives.map(row => <Text key={row.agentId} style={{ color: colors.foregroundMuted }}>
      {t("migration.archive", { member: row.memberId, agent: row.agentId })}
    </Text>)}
    {result.conflicts.map((conflict, index) => <Text key={index} accessibilityRole="alert" style={{ color: colors.statusDanger }}>{conflict}</Text>)}
  </View>;
}
