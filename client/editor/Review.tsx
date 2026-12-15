import { useTranslation } from "@getpaseo/plugin/client";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { buildMemberVisuals } from "../../shared/member-identity";
import { Crown } from "../dashboard/MemberDetails";
import { messages } from "../i18n";
import { Button } from "../kit/controls";
import { Card, Notice, Row, Section } from "../kit/layout";
import { CardText } from "../kit/rows";
import { space, type, useKit } from "../kit/theme";
import { MemberAvatar } from "../MemberAvatar";
import { SettingsLine } from "../MemberSettings";
import type { CreateStep } from "../team-create-flow";
import type { TeamEditorDraft } from "../team-editor-draft";

/** What Apply will create, in the order of the steps. */
export function Review({ draft, providerIcons, disabled, onEdit }: { draft: TeamEditorDraft; providerIcons: ReadonlyMap<string, string | undefined>; disabled: boolean; onEdit(step: CreateStep): void }) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const visuals = buildMemberVisuals({ members: draft.members, orchestratorMemberId: draft.orchestratorMemberId, colors: colors.raw, providerIcons });
  const part = (title: string, step: CreateStep, children: ReactNode, count?: number) => <Section title={title} count={count} action={<Button kind="plain" label={t("editor.edit")} accessibilityLabel={`${t("editor.edit")}: ${title}`} disabled={disabled} onPress={() => onEdit(step)} />}>{children}</Section>;
  const body = { ...type.body, color: colors.text }, small = { ...type.small, color: colors.muted };
  return <>
    {part(t("editor.swarm"), "team", <Card rows>
      <Row selectable title={draft.workspace} detail={draft.id} />
      {!!draft.goal && <CardText><Text style={small}>{t("research.goal")}</Text><Text selectable style={body}>{draft.goal}</Text></CardText>}
      {!!draft.draftRationale && <CardText><Text style={small}>{t("drafter.rationale")}</Text><Text selectable style={body}>{draft.draftRationale}</Text></CardText>}
    </Card>)}
    {draft.members.length > 0 && part(t("research.members"), "members", <Card rows>{draft.members.map(member => {
      const name = member.name || member.id, role = draft.roles.find(({ rowKey }) => rowKey === member.roleRowKey), visual = visuals.get(member.id, name);
      return <View key={member.rowKey} style={{ flexDirection: "row", gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md }}>
        <MemberAvatar visual={visual} size={32} showOrchestratorRing={false} />
        <View style={{ flex: 1, minWidth: 0, gap: space.line }}>
          <View accessible accessibilityLabel={visual.isOrchestrator ? `${name}, ${t("orchestrator")}` : name} style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}><Text style={{ ...type.strong, flexShrink: 1, color: colors.text }}>{name}</Text>{visual.isOrchestrator && <Crown />}</View>
          <Text style={small}>{role ? role.name || role.id : member.roleId || t("editor.noRole")}</Text>
          {member.launchSnapshot.provider && member.launchSnapshot.model ? <SettingsLine settings={member.launchSnapshot} saved bare colors={colors.raw} style={small} /> : <Text style={small}>{t("editor.noLaunch")}</Text>}
        </View>
      </View>;
    })}</Card>, draft.members.length)}
    {draft.roles.length > 0 && part(t("research.roles"), "roles", <Card rows>{draft.roles.map(role => <Row key={role.rowKey} title={role.name || role.id} detail={[role.id, ...role.promptFiles].join(" · ")} />)}</Card>, draft.roles.length)}
    {part(t("research.ui.commonPromptFiles"), "team", <Card>{draft.commonPromptFiles.length ? <Text selectable style={body}>{draft.commonPromptFiles.join("\n")}</Text>
      : <Notice inCard standing tone="warning" text={t("createFlow.noCommonPrompts")} />}</Card>)}
  </>;
}
