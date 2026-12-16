import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { messages } from "../i18n";
import { Button, MenuIconButton } from "../kit/controls";
import { Dialog } from "../kit/Dialog";
import { Card, Notice, Section } from "../kit/layout";
import { Press } from "../kit/Press";
import { FieldRow } from "../kit/rows";
import { space, type, useKit } from "../kit/theme";
import { RolePermissions, usePermissionSummary } from "../RolePermissions";
import { addEditorRole, removeEditorRole, type TeamEditorDraft, updateEditorRole, updateEditorRolePrompt } from "../team-editor-draft";
import { PromptDraft, PromptFiles } from "./PromptFiles";

type RoleRow = TeamEditorDraft["roles"][number];
type Props = {
  draft: TeamEditorDraft; guided: boolean; change(edit: (current: TeamEditorDraft) => TeamEditorDraft): void;
  open: number | null; onOpen(rowKey: number | null): void;
  /** What is missing or wrong, for the Roles that the user has left. */ issues(role: RoleRow, index: number): readonly string[];
  /** Brings a Role that was just opened into view. */ reveal(view: View | null): void;
  orchestratorRole?: RoleRow; /** All members that a Role can write to, also generated ones. */ memberIds: readonly string[]; memberNames: ReadonlyMap<string, string>;
  target: { workspaceId: string } | { projectId: string }; packageDirectory?: string;
};
const nameOf = (entry: { id: string; name?: string }) => entry.name?.trim() || entry.id;

export function RolesSection(props: Props) {
  const { draft, change, open, onOpen } = props, { t } = useTranslation(messages), { colors } = useKit();
  const [removing, setRemoving] = useState<number | null>(null);
  const asked = draft.roles.find(({ rowKey }) => rowKey === removing), users = draft.members.filter(member => member.roleRowKey === removing), close = () => setRemoving(null);
  // Closed Roles that follow each other share a card, as members do.
  const parts: ReactNode[] = [];
  let closed: ReactNode[] = [];
  const flush = () => { if (closed.length) parts.push(<Card key={`closed-${parts.length}`} rows>{closed}</Card>); closed = []; };
  draft.roles.forEach((role, index) => {
    if (role.rowKey !== open) { closed.push(<ClosedRole key={role.rowKey} {...props} role={role} index={index} />); return; }
    flush();
    parts.push(<OpenRole key={role.rowKey} {...props} role={role} index={index} onRemove={() => setRemoving(role.rowKey)} />);
  });
  flush();
  return <>
    <Section title={t("research.roles")} count={draft.roles.length}>
      <View style={{ gap: space.lg }}>
        {draft.roles.length ? parts : <Card><Text style={{ ...type.body, color: colors.muted }}>{t("research.ui.emptyRoles")}</Text></Card>}
        <View style={{ flexDirection: "row" }}><Button label={t("review.addRole")} icon="Plus" onPress={() => { onOpen(draft.nextRowKey); change(addEditorRole); }} /></View>
      </View>
    </Section>
    <Dialog title={t("editor.removeRoleTitle", { name: asked ? nameOf(asked) : "" })} open={!!asked} onClose={close} cancel={t("review.cancel")} action={asked && { kind: "danger", label: t("editor.removeRole"), onPress: () => {
      close(); onOpen(null); change(current => removeEditorRole(current, asked.rowKey));
    } }}>
      <Text style={{ ...type.body, color: colors.text }}>{users.length ? t("editor.removeRoleUsed", { members: users.map(nameOf).join(", ") }) : t("editor.removeRoleUnused")}</Text>
    </Dialog>
  </>;
}

function ClosedRole({ role, index, orchestratorRole, issues, onOpen }: Props & { role: RoleRow; index: number }) {
  const { t } = useTranslation(messages), { colors } = useKit(), summary = usePermissionSummary(), problems = issues(role, index);
  const lines = [role.promptFiles.join(", ") || t("editor.noPromptFiles"), summary(role.grants, role === orchestratorRole)];
  return <Press accessibilityLabel={[nameOf(role), ...lines, ...problems].join(", ")} aria-expanded={false} onPress={() => onOpen(role.rowKey)}
    style={({ hovered, pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" })}>
    <View style={{ flex: 1, minWidth: 0, gap: space.line }}>
      <Text style={{ ...type.strong, color: colors.text }}>{nameOf(role)}</Text>
      {lines.map((line, at) => <Text key={at} style={{ ...type.small, color: colors.muted }}>{line}</Text>)}
      {problems.map(text => <Text key={text} style={{ ...type.small, color: colors.danger }}>{text}</Text>)}
    </View>
    <Icon name="ChevronRight" size={16} color={colors.muted} />
  </Press>;
}

function OpenRole({ draft, guided, change, role, index, orchestratorRole, issues, memberIds, memberNames, target, packageDirectory, reveal, onOpen, onRemove }: Props & { role: RoleRow; index: number; onRemove(): void }) {
  const { t } = useTranslation(messages), { colors } = useKit(), name = nameOf(role), problems = issues(role, index);
  const update = (updates: Parameters<typeof updateEditorRole>[2]) => change(current => updateEditorRole(current, role.rowKey, updates));
  const isOrchestratorRole = role === orchestratorRole, users = draft.members.filter(member => member.roleRowKey === role.rowKey);
  // Who else a change of the permissions concerns.
  const shared = (isOrchestratorRole ? users.filter(member => member.rowKey !== draft.orchestratorRowKey) : users.length > 1 ? users : []).map(nameOf);
  const line = useRef<View>(null);
  useEffect(() => { reveal(line.current); }, []);
  return <View style={{ gap: space.lg }}>
    <View ref={line} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.xs }}>
      <Text accessibilityRole="header" style={{ ...type.card, flex: 1, minWidth: 0, color: colors.text }}>{name}</Text>
      <MenuIconButton label={t("editor.more", { name })} entries={[{ id: "remove", label: t("editor.removeRole"), icon: "Trash2", danger: true, onPress: onRemove }]} />
      <Button label={t("editor.done")} accessibilityLabel={`${t("editor.done")}: ${name}`} onPress={() => onOpen(null)} />
    </View>
    {problems.length > 0 && <Card>{problems.map(text => <Notice key={text} inCard tone="danger" text={text} />)}</Card>}
    <Card rows>
      <FieldRow label={t("role.name")} value={role.name} onChange={name => update({ name })} />
      <FieldRow plain label={t("research.roleId")} value={role.id} onChange={id => update({ id })} />
    </Card>
    {guided && role.promptText !== undefined ? <PromptDraft title={t("editor.promptFiles")} pathLabel={t("drafter.rolePath")} textLabel={t("drafter.roleText")} path={role.promptPath ?? ""} text={role.promptText}
      onPath={path => change(current => updateEditorRolePrompt(current, role.rowKey, { path }))} onText={text => change(current => updateEditorRolePrompt(current, role.rowKey, { text }))} />
      : <PromptFiles title={t("editor.promptFiles")} label={t("research.rolePrompts")} files={role.promptFiles} target={target} packageDirectory={packageDirectory} onChange={promptFiles => update({ promptFiles })} />}
    <RolePermissions grants={role.grants} isOrchestratorRole={isOrchestratorRole} sharedRoleMembers={shared} memberIds={memberIds} memberNames={memberNames} onChange={grants => update({ grants })} />
  </View>;
}
