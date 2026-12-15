import type { RpcOutput } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { researchReadRpc } from "../../shared/research-rpc";
import { buildMemberVisuals, hueScheme, MEMBER_HUES } from "../../shared/member-identity";
import { canonical, launchFromProfile } from "../../shared/research-team";
import { Crown } from "../dashboard/MemberDetails";
import { messages } from "../i18n";
import { Badge, Button, MenuIconButton } from "../kit/controls";
import { Dialog } from "../kit/Dialog";
import { Card, Notice, Section } from "../kit/layout";
import type { MenuEntry } from "../kit/Menu";
import { Press } from "../kit/Press";
import { CardText, Field, FieldRow, MenuRow } from "../kit/rows";
import { space, type, useKit } from "../kit/theme";
import { MemberAvatar } from "../MemberAvatar";
import { type BackupIssue, MemberBackupEditor } from "../MemberBackupEditor";
import { launchInUse } from "../MemberBackups";
import { MemberLaunchEditor } from "../MemberLaunchEditor";
import { CurrentMemberSettings, SettingsLine } from "../MemberSettings";
import { addEditorMember, createEditorRoleForMember, removeEditorMember, type TeamEditorDraft, updateEditorMember } from "../team-editor-draft";

type Data = RpcOutput<typeof researchReadRpc>;
type Row = TeamEditorDraft["members"][number];
type Props = {
  draft: TeamEditorDraft; data: Data; guided: boolean; busy: boolean; providerIcons: ReadonlyMap<string, string | undefined>;
  change(edit: (current: TeamEditorDraft) => TeamEditorDraft): void;
  open: number | null; onOpen(rowKey: number | null): void;
  /** What is missing or wrong, for the members that the user has left. */
  issues(member: Row): readonly string[]; /** Brings a member that was just opened into view. */ reveal(view: View | null): void; backupIssues(index: number): readonly BackupIssue[];
  reset: { disabled: boolean; run(memberId: string): void };
  openAgent?(agentId: string): void;
};

const nameOf = (member: Row) => member.name?.trim() || member.id;

export function MembersSection(props: Props) {
  const { draft, data, change, guided, open, onOpen, providerIcons } = props;
  const { t } = useTranslation(messages), { colors } = useKit();
  const [question, setQuestion] = useState<{ kind: "reset" | "remove"; rowKey: number } | null>(null), [newRole, setNewRole] = useState<{ rowKey: number; name: string } | null>(null);
  const visuals = buildMemberVisuals({ members: draft.members, orchestratorMemberId: draft.orchestratorMemberId, colors: colors.raw, providerIcons });
  const orchestrator = draft.members.find(member => member.rowKey === draft.orchestratorRowKey), asked = question && draft.members.find(member => member.rowKey === question.rowKey);
  const name = asked ? nameOf(asked) : "", close = () => setQuestion(null);

  // Closed members that follow each other share a card. An open one stands between them as its own part of the page.
  const parts: ReactNode[] = [];
  let closed: ReactNode[] = [];
  const flush = () => { if (closed.length) parts.push(<Card key={`closed-${parts.length}`} rows>{closed}</Card>); closed = []; };
  draft.members.forEach((member, index) => {
    const visual = visuals.get(member.id, nameOf(member));
    if (member.rowKey !== open) { closed.push(<ClosedMember key={member.rowKey} {...props} member={member} visual={visual} />); return; }
    flush();
    parts.push(<OpenMember key={member.rowKey} {...props} member={member} index={index} visual={visual} askNewRole={() => setNewRole({ rowKey: member.rowKey, name: "" })} ask={kind => setQuestion({ kind, rowKey: member.rowKey })} />);
  });
  flush();

  return <>
    <Section title={t("research.members")} count={draft.members.length}>
      <View style={{ gap: space.lg }}>
        {draft.members.length > 0 ? <Card rows><MenuRow label={t("orchestrator")} value={orchestrator && nameOf(orchestrator)} placeholder={t("editor.noOrchestrator")} entries={draft.members.map(member => ({
          id: String(member.rowKey), label: nameOf(member), checked: member === orchestrator, ...(nameOf(member) !== member.id && { detail: member.id }),
          onPress: () => change(current => {
            const now = current.members.find(({ rowKey }) => rowKey === member.rowKey);
            return now ? { ...current, orchestratorRowKey: now.rowKey, orchestratorMemberId: now.id } : current;
          }),
        }))} /></Card> : <Card><Text style={{ ...type.body, color: colors.muted }}>{t("research.ui.emptyMembers")}</Text></Card>}
        {parts}
        <View style={{ flexDirection: "row" }}><Button label={t("research.addMember")} icon="Plus" onPress={() => { onOpen(draft.nextRowKey); change(current => addEditorMember(current, guided)); }} /></View>
      </View>
    </Section>
    <Dialog title={question?.kind === "reset" ? t("editor.resetTitle", { name }) : t("editor.removeTitle", { name })} open={!!asked} onClose={close} cancel={t("review.cancel")} action={asked && question ? {
      kind: "danger", label: t(question.kind === "reset" ? "research.resetMember" : "editor.remove"), disabled: question.kind === "reset" && props.reset.disabled,
      onPress: () => {
        close();
        if (question.kind === "reset") props.reset.run(asked.id);
        else { onOpen(null); change(current => removeEditorMember(current, asked.rowKey)); }
      },
    } : undefined}>
      <Text style={{ ...type.body, color: colors.text }}>{question?.kind === "reset" ? t("editor.resetBody") : t(asked?.saved ? "editor.removeBody" : "editor.removeDraft", { name })}</Text>
    </Dialog>
    <Dialog title={t("createFlow.newRole")} open={!!newRole} onClose={() => setNewRole(null)} cancel={t("review.cancel")} action={{ label: t("createFlow.assignRole"), disabled: props.busy || !newRole?.name.trim(), onPress: () => {
      if (newRole) change(current => createEditorRoleForMember(current, newRole.rowKey, newRole.name));
      setNewRole(null);
    } }}>
      <Text style={{ ...type.body, color: colors.text }}>{t("createFlow.roleName")}</Text>
      <Field label={t("createFlow.roleName")} value={newRole?.name ?? ""} onChange={name => setNewRole(current => current && { ...current, name })} />
    </Dialog>
  </>;
}

type Visual = ReturnType<ReturnType<typeof buildMemberVisuals>["get"]>;

function ClosedMember({ draft, data, member, visual, issues, onOpen }: Props & { member: Row; visual: Visual }) {
  const { t } = useTranslation(messages), { colors } = useKit(), state = data.members.find(({ id }) => id === member.id), problems = issues(member);
  const role = draft.roles.find(({ rowKey }) => rowKey === member.roleRowKey), { provider, model } = member.launchSnapshot;
  const second = `${role ? role.name || role.id : t("editor.noRole")} · ${provider && model ? `${provider} / ${model}` : t("editor.noLaunch")}`;
  return <Press accessibilityLabel={[nameOf(member), ...(visual.isOrchestrator ? [t("orchestrator")] : []), second, ...problems].join(", ")} aria-expanded={false} onPress={() => onOpen(member.rowKey)}
    style={({ hovered, pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" })}>
    <MemberAvatar visual={visual} size={32} showOrchestratorRing={false} />
    <View style={{ flex: 1, minWidth: 0, gap: space.line }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}><Text style={{ ...type.strong, flexShrink: 1, color: colors.text }}>{nameOf(member)}</Text>{visual.isOrchestrator && <Crown />}</View>
      <Text style={{ ...type.small, color: colors.muted }}>{second}</Text>
      {(state?.error || state?.pending) && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs, paddingTop: space.xs }}>
        {state.error && <Badge tone="danger" label={state.error} />}
        {state.pending && <Badge tone="warning" label={t("research.ui.pending")} />}
      </View>}
      {problems.map(text => <Text key={text} style={{ ...type.small, color: colors.danger }}>{text}</Text>)}
    </View>
    <Icon name="ChevronRight" size={16} color={colors.muted} />
  </Press>;
}

function OpenMember({ draft, data, guided, busy, providerIcons, change, member, index, visual, issues, backupIssues, reset, reveal, openAgent, onOpen, ask, askNewRole }: Props & {
  member: Row; index: number; visual: Visual; ask(kind: "reset" | "remove"): void; askNewRole(): void;
}) {
  const { t } = useTranslation(messages), { colors } = useKit(), name = nameOf(member), update = (updates: Parameters<typeof updateEditorMember>[2]) => change(current => updateEditorMember(current, member.rowKey, updates));
  const state = data.members.find(({ id }) => id === member.id), saved = data.team?.members.find(({ id }) => id === member.id), agentId = state?.agentId;
  const role = draft.roles.find(({ rowKey }) => rowKey === member.roleRowKey), profile = data.profiles.find(({ id }) => id === member.profileBinding), customized = !!profile && canonical(launchFromProfile(profile)) !== canonical(member.launchSnapshot);
  // What the member looks like without a color of its own, among all others.
  const automatic = buildMemberVisuals({ members: draft.members.map(entry => { if (entry !== member) return entry; const { color: _, ...rest } = entry; return rest; }), orchestratorMemberId: draft.orchestratorMemberId, colors: colors.raw, providerIcons }).get(member.id, name);
  const plain = { ...colors.raw, foregroundMuted: colors.muted, statusWarning: colors.warning }, problems = issues(member);
  const line = useRef<View>(null);
  useEffect(() => { reveal(line.current); }, []);
  const actions: MenuEntry[] = [
    ...(agentId && openAgent ? [{ id: "open", label: t("research.history.openConversation"), icon: "MessageSquare", onPress: () => openAgent(agentId) }] : []),
    ...(state ? [{ id: "reset", label: t("research.resetMember"), icon: "RotateCcw", ...(reset.disabled && { disabled: t("editor.busy") }), onPress: () => ask("reset") }] : []),
    { id: "remove", label: t("editor.remove"), icon: "Trash2", danger: true, onPress: () => ask("remove") },
  ];
  return <View style={{ gap: space.lg }}>
    <View ref={line} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.xs }}>
      <MemberAvatar visual={visual} size={32} showOrchestratorRing={false} />
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs }}><Text accessibilityRole="header" style={{ ...type.card, flexShrink: 1, color: colors.text }}>{name}</Text>{visual.isOrchestrator && <Crown />}</View>
      <MenuIconButton label={t("editor.more", { name })} entries={actions} />
      <Button label={t("editor.done")} accessibilityLabel={`${t("editor.done")}: ${name}`} onPress={() => onOpen(null)} />
    </View>
    {(problems.length > 0 || state?.error || state?.pending) && <Card>
      {state?.error && <Notice inCard tone="danger" text={state.error} />}
      {problems.map(text => <Notice key={text} inCard tone="danger" text={text} />)}
      {state?.pending && <Notice inCard tone="warning" text={t("research.ui.pending")} />}
    </Card>}
    <Card rows>
      <FieldRow label={t("editor.name")} value={member.name ?? member.id} onChange={name => update({ name })} />
      <FieldRow plain label={t("editor.memberId")} value={member.id} locked={member.saved ? t("editor.idLocked") : undefined} onChange={id => update({ id })} />
      <MenuRow label={t("editor.role")} value={role && (role.name || role.id)} placeholder={t("editor.chooseRole")} entries={[
        ...draft.roles.map(entry => ({ id: String(entry.rowKey), label: entry.name || entry.id, checked: entry === role, ...(entry.name && entry.name !== entry.id && { detail: entry.id }), onPress: () => update({ roleId: entry.id, roleRowKey: entry.rowKey }) })),
        ...(guided ? [{ id: "new", label: t("editor.newRole"), action: true, separated: true, ...(busy && { disabled: t("editor.busy") }), onPress: askNewRole }] : []),
      ]} />
      <MenuRow label={t("editor.color")} value={t(member.color ? `research.colors.${member.color}` : "research.colors.auto")} swatch={visual.avatarBg} entries={[
        { id: "auto", label: t("research.colors.auto"), swatch: automatic.avatarBg, checked: !member.color, onPress: () => update({ color: undefined }) },
        ...MEMBER_HUES.map(({ name }) => ({ id: name, label: t(`research.colors.${name}`), swatch: hueScheme(name, colors.dark).avatarBg, checked: member.color === name, onPress: () => update({ color: name }) })),
      ]} extra={{ note: { text: t("research.memberColorHint") } }} />
    </Card>
    <Section title={t("editor.runsOn")} tip={`${t("research.launch.sessionHint")}\n\n${t("research.launch.profileHint")}`}>
      <MemberLaunchEditor value={member.launchSnapshot} cwd={data.project.root} onChange={launchSnapshot => update({ launchSnapshot })}
        before={<MenuRow label={t("editor.profile")} value={profile?.name} placeholder={t("editor.none")} detail={customized ? t("research.launch.customized") : undefined} entries={[
          { id: "", label: t("editor.none"), checked: !profile, onPress: () => update({ profileBinding: "" }) },
          ...data.profiles.map(entry => ({ id: entry.id, label: entry.name, detail: `${entry.provider} / ${entry.model ?? "—"}`, checked: entry === profile, onPress: () => update({ profileBinding: entry.id, launchSnapshot: launchFromProfile(entry) }) })),
        ]} extra={{ ...(!data.profiles.length && { note: { text: t("research.noProfiles") } }) }} />}
        after={(saved || state?.sessionSettings) && <CardText>
          {saved && <SettingsLine settings={saved.launchSnapshot} saved colors={plain} style={{ ...type.small, color: colors.muted }} />}
          <CurrentMemberSettings state={state} launchSnapshot={saved && launchInUse(saved, state)} colors={plain} />
        </CardText>} />
    </Section>
    <MemberBackupEditor value={member.backup} primary={member.launchSnapshot} cwd={data.project.root} disabled={busy} notApplied={state?.conditionsNotApplied} issues={backupIssues(index)} onChange={backup => update({ backup })} />
  </View>;
}
