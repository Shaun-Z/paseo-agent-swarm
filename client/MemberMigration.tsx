import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import type { MemberMigrationRequest, MigrationPreview } from "../shared/member-migration";
import { canonical, type Member } from "../shared/research-team";
import { researchMigrationCancelRpc, researchMigrationConfirmRpc, researchMigrationPreviewRpc, researchMigrationTargetsRpc } from "../shared/research-rpc";
import { grantLine } from "./editor/grant-line";
import { messages } from "./i18n";
import { Button } from "./kit/controls";
import { Dialog } from "./kit/Dialog";
import { Card, Notice, Section } from "./kit/layout";
import { CardText, CheckRow, ChoiceRow, FieldRow } from "./kit/rows";
import { space, type, useKit } from "./kit/theme";
import { SettingsLine } from "./MemberSettings";

/** The button, the notice about an interrupted move, and the dialog with the steps in their order: choose, name, check, confirm. */
export function MemberMigration({ workspaceId, sourceOrchestrator, specMembers, generatedMembers, disabled, onMoved, onOpenAgent }: {
  workspaceId: string; sourceOrchestrator: string; specMembers: Member[]; generatedMembers: Member[];
  disabled: boolean; onMoved(): Promise<void>; onOpenAgent?: (agentId: string) => void;
}) {
  const { t } = useTranslation(messages), { colors } = useKit(), small = { ...type.small, color: colors.muted };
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
  // The answer tells about an interrupted move. The host locks the Project for it, so it is read only when the members are shown, when the dialog opens and after a move.
  const options = useQuery({ queryKey: ["research", "migration-targets", workspaceId], queryFn: () => targets({ workspaceId }), retry: false, refetchInterval: false, refetchOnWindowFocus: false, refetchOnReconnect: false });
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
  const pending = options.data?.pending?.[0];
  const busy = review.isPending || move.isPending || cancelled.isPending;
  const blocked = busy || disabled || !!pending;
  const previewResult = pending?.preview ?? review.data?.preview;
  const currentReview = review.data && canonical(review.data.request) === canonical(input) ? review.data : undefined;
  const canReview = !blocked && members.length > 0 && (target.kind === "existing" || (!!target.name.trim() && !!target.workspace.trim()));
  const field = (label: string, value: string, update: (value: string) => void) => <FieldRow plain stacked label={label} value={value} disabled={blocked} onChange={update} />;
  const updateRole = (id: string, changes: NonNullable<MemberMigrationRequest["roles"]>[string]) =>
    setRoleEdits(previous => new Map(previous).set(id, { ...previous.get(id), ...changes }));
  const lead = (title: string) => <CardText><Text style={{ ...type.strong, color: colors.text }}>{title}</Text></CardText>;
  const error = options.error ?? review.error ?? move.error ?? cancelled.error;
  const show = () => { setOpen(true); void options.refetch({ cancelRefetch: false }); };

  return <>
    {pending && !open && <Notice tone="warning" text={t("migration.resumeNote")} action={<Button label={t("migration.continue")} disabled={disabled} onPress={show} />} />}
    <View style={{ flexDirection: "row" }}><Button label={t("migration.start")} icon="ArrowRight" disabled={disabled} onPress={show} /></View>
    {disabled && <Text style={small}>{t("migration.saveDraft")}</Text>}
    <Dialog long title={t("migration.start")} open={open} onClose={() => setOpen(false)} cancel={t(move.data ? "editor.close" : "review.cancel")} cancelDisabled={busy}
      second={!pending ? { label: t("migration.preview"), disabled: !canReview, busy: review.isPending || undefined, onPress: () => review.mutate() }
        : pending.canCancel ? { label: t("migration.cancelLegacy"), disabled: busy || disabled, busy: cancelled.isPending || undefined, onPress: () => {
          const { workspaceId, migrationId, previewHash } = pending.request;
          move.reset();
          cancelled.mutate({ workspaceId, migrationId, previewHash });
        } } : undefined}
      action={pending ? { label: t("migration.resume"), disabled: busy || disabled, busy: move.isPending || undefined, onPress: () => move.mutate(pending.request) }
        : { label: t("migration.confirm"), disabled: blocked || !currentReview?.preview.previewHash, busy: move.isPending || undefined, onPress: () => {
          if (currentReview?.preview.previewHash) move.mutate({ ...currentReview.request, migrationId: currentReview.preview.migrationId, previewHash: currentReview.preview.previewHash });
        } }}
      lastIs={review.data} last={<Section title={pending ? t("promotion.stepPreview") : `3. ${t("promotion.stepPreview")}`}>
        {!pending && review.data && !currentReview && <Notice inCard standing tone="warning" text={t("migration.changedSince")} />}
        {previewResult ? <MigrationDiff result={previewResult} /> : <Card><Text style={{ ...type.body, color: colors.muted }}>{t("promotion.noPreview")}</Text></Card>}
      </Section>}
      note={(!!error || move.data) && <View style={{ gap: space.sm }}>
        {move.data && <>
          <Notice inCard tone="info" text={t("migration.completed", { workspace: move.data.target.workspace })} />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>{move.data.archives.map(row => <Button key={row.agentId} icon="MessageSquare" disabled={!onOpenAgent}
            label={t("migration.archivedSession", { member: row.memberId })} onPress={() => onOpenAgent?.(row.agentId)} />)}</View>
        </>}
        {!!error && <Notice inCard tone="danger" text={String(error)} />}
      </View>}>
      {pending ? <Notice inCard standing tone="warning" text={t("migration.resumeNote")} /> : <>
        <Section title={`1. ${t("migration.members")}`}><Card rows>
          {available.map(member => {
            const checked = selected.includes(member.id);
            return <CheckRow key={member.id} label={member.name ?? member.id} detail={member.roleId} checked={checked} disabled={blocked} onPress={() =>
              setSelected(previous => checked ? previous.filter(id => id !== member.id) : [...previous, member.id])} />;
          })}
        </Card></Section>
        <Section title={`2. ${t("migration.stepTarget")}`}>
          <Card rows>
            {lead(t("migration.target"))}
            {(options.data?.targets ?? []).map(row => <ChoiceRow key={row.teamId} label={`${row.workspace} (${row.teamId})`} disabled={blocked}
              checked={target.kind === "existing" && target.teamId === row.teamId} onPress={() => setTarget({ kind: "existing", teamId: row.teamId })} />)}
            <ChoiceRow label={t("migration.newSwarm")} disabled={blocked} checked={target.kind === "new"} onPress={() => setTarget({ kind: "new", name: "", workspace: "" })} />
            {target.kind === "new" && field(t("migration.swarmName"), target.name, name => setTarget({ ...target, name }))}
            {target.kind === "new" && field(t("migration.workspace"), target.workspace, workspace => setTarget({ ...target, workspace }))}
          </Card>
          {target.kind === "new" && members.length > 0 && <Card rows>
            {lead(t("migration.targetLead"))}
            {members.map((member, index) => {
              const id = member.targetMemberId ?? member.memberId;
              const checked = (target.orchestratorMemberId ?? members[0]?.targetMemberId ?? members[0]?.memberId) === id;
              return <ChoiceRow key={member.memberId} label={id} checked={checked} disabled={blocked}
                onPress={() => setTarget({ ...target, orchestratorMemberId: index === 0 ? undefined : id })} />;
            })}
          </Card>}
          {movingLead && <Card rows>
            {lead(t("migration.sourceLead"))}
            {specMembers.filter(member => !selected.includes(member.id)).map(member => <ChoiceRow key={member.id} label={member.name ?? member.id}
              checked={replacement === member.id} disabled={blocked} onPress={() => setReplacement(member.id)} />)}
          </Card>}
          {chosen.length > 0 && <Card rows>
            {chosen.map(member => <View key={member.id}>{field(t("migration.renameMember", { member: member.id }), renames.get(member.id) ?? member.id,
              value => setRenames(previous => new Map(previous).set(member.id, value)))}</View>)}
            {roleIds.map(roleId => <View key={roleId}>
              {field(t("migration.renameRole", { role: roleId }), roleEdits.get(roleId)?.targetRoleId ?? roleId,
                value => updateRole(roleId, { targetRoleId: value.trim() || undefined }))}
              <RecipientChoices roleId={roleId} preview={review.data?.preview} selected={roleEdits.get(roleId)?.messageRecipients}
                disabled={blocked} onChange={messageRecipients => updateRole(roleId, { messageRecipients })} />
            </View>)}
          </Card>}
        </Section>
      </>}
      {!!pending?.legacyPromptConflicts?.length && <View style={{ gap: space.xs }}>
        <Notice inCard tone="warning" text={t(pending.canCancel ? "migration.legacyCancelNote" : "migration.legacyRestoreNote")} />
        {pending.legacyPromptConflicts.map(path => <Text key={path} selectable style={small}>{path}</Text>)}
      </View>}
    </Dialog>
  </>;
}

function RecipientChoices({ roleId, preview, selected, disabled, onChange }: {
  roleId: string; preview?: MigrationPreview; selected?: string[]; disabled: boolean; onChange(ids: string[]): void;
}) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const role = preview?.roles.find(row => row.sourceRoleId === roleId);
  if (!role || (!role.allowedRecipients.length && !role.missingRecipients.length)) return null;
  const current = selected ?? role.allowedRecipients;
  return <View>
    <CardText><Text style={{ ...type.small, color: colors.muted }}>{t("migration.recipients")}</Text></CardText>
    {role.allowedRecipients.map(id => <CheckRow key={id} label={id} checked={current.includes(id)} disabled={disabled}
      onPress={() => onChange(current.includes(id) ? current.filter(other => other !== id) : [...current, id])} />)}
    {role.missingRecipients.length > 0 && <CardText><View style={{ flexDirection: "row" }}><Button label={t("migration.dropMissing")} icon="Check" disabled={disabled}
      onPress={() => onChange(current.filter(id => role.allowedRecipients.includes(id)))} /></View></CardText>}
  </View>;
}

function MigrationDiff({ result }: { result: MigrationPreview }) {
  const { t } = useTranslation(messages), { colors } = useKit(), small = { ...type.small, color: colors.muted }, body = { ...type.body, color: colors.text };
  const rest = [
    ...(result.sourceMembersRemoved.length ? [t("migration.removeMembers", { members: result.sourceMembersRemoved.join(", ") })] : []),
    ...(result.sourceRolesRemoved.length ? [t("migration.removeRoles", { roles: result.sourceRolesRemoved.join(", ") })] : []),
    ...result.sourceScopeChanges.map(change => t("migration.sourceScopes", { role: change.roleId, members: change.recipientsRemoved.join(", ") })),
    ...result.archives.map(row => t("migration.archive", { member: row.memberId, agent: row.agentId })),
  ];
  return <Card rows>
    {result.conflicts.length > 0 && <CardText>{result.conflicts.map((conflict, index) => <Notice key={index} inCard tone="danger" text={conflict} />)}</CardText>}
    {(result.target || result.orchestratorMemberId) && <CardText>
      {result.target && <Text selectable style={body}>{t("migration.targetFile", { file: result.target.file })}</Text>}
      {result.orchestratorMemberId && <Text style={small}>{t("migration.previewLead", { member: result.orchestratorMemberId })}</Text>}
    </CardText>}
    {result.items.map(item => <CardText key={item.sourceMemberId}>
      <Text style={body}>{t("migration.memberDiff", { from: item.sourceMemberId, to: item.member.id, role: item.member.roleId })}</Text>
      <SettingsLine settings={item.member.launchSnapshot} saved colors={colors.raw} style={small} />
    </CardText>)}
    {result.roles.map(item => <CardText key={item.sourceRoleId}>
      <Text style={body}>{item.role.name} ({item.role.id})</Text>
      {item.promptPaths.map(path => <Text key={path} selectable style={small}>{path}</Text>)}
      {item.role.grants?.map((grant, index) => <Text key={index} style={small}>{grantLine(grant)}</Text>)}
    </CardText>)}
    {rest.length > 0 && <CardText>{rest.map((line, index) => <Text key={index} selectable style={small}>{line}</Text>)}</CardText>}
  </Card>;
}
