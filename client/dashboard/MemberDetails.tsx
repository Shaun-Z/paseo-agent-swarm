import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { MemberVisual } from "../../shared/member-identity";
import { memberStatusLabel } from "../../shared/member-status";
import type { Member } from "../../shared/research-team";
import { subagentKey } from "../../shared/subagents";
import { messages } from "../i18n";
import { Badge } from "../kit/controls";
import { space, type Tone, type, useKit } from "../kit/theme";
import { MemberAvatar } from "../MemberAvatar";
import { BackupControl, type BackupMoves, launchInUse } from "../MemberBackups";
import { SettingsLine } from "../MemberSettings";
import type { OverviewSubagentGroup } from "../useOverviewSubagents";
import type { MemberState } from "./NeedsYou";

/** One member as the cards, the dialog and the map show it. */
export type MemberView = {
  member: Member; name: string; visual: MemberVisual; state?: MemberState; status: string; role: string; orchestrator: boolean; spawned: boolean;
  /** The member that spawned this one. */
  parent?: string; request?: string; subagents?: OverviewSubagentGroup;
  /** The newest swarm message to this member in the loaded history. */
  latest?: string;
};

const tones: Record<string, Tone> = { running: "good", error: "danger", attention: "warning", question: "warning", unavailable: "warning", missing: "warning" };
export function MemberStatus({ status }: { status: string }) {
  const { t } = useTranslation(messages);
  return <Badge label={t(memberStatusLabel(status))} tone={tones[status] ?? "neutral"} />;
}
/** What is true now and not always, beside the state. */
export function MemberMarks({ view: { state, spawned } }: { view: MemberView }) {
  const { t } = useTranslation(messages);
  return <>
    {state?.onBackup && <Badge label={t("overview.badgeBackup")} />}
    {state?.pending && <Badge label={t("overview.badgePending")} />}
    {spawned && <Badge label={t("overview.badgeSpawned")} />}
  </>;
}
export function Crown() {
  const { colors } = useKit();
  return <View style={{ flexShrink: 0 }}><Icon name="Crown" size={14} color={colors.muted} /></View>;
}

/** All that is known about one member. The dialog has the name in its title; the map shows it here. */
export function MemberDetails({ view, kernel, moves, named }: { view: MemberView; kernel: boolean; moves: BackupMoves; named?: boolean }) {
  const { t } = useTranslation(messages);
  const { colors } = useKit(), { member, name, state, subagents } = view;
  const line = { ...type.small, color: colors.muted };
  const settings = state?.sessionSettings;
  return <View style={{ gap: space.md }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
      <MemberAvatar visual={view.visual} size={32} showOrchestratorRing={false} />
      <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
        {named && <Text style={{ ...type.card, color: colors.text }}>{name}</Text>}
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}><MemberStatus status={view.status} /><MemberMarks view={view} /></View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>{view.orchestrator && <Crown />}<Text style={{ ...line, flexShrink: 1 }}>{view.role}</Text></View>
      </View>
    </View>
    {state?.error && <Text selectable style={{ ...type.small, color: colors.danger }}>{state.error}</Text>}
    {settings ? <SettingsLine settings={settings} launchSnapshot={launchInUse(member, state)} colors={colors.raw} style={line} />
      : <SettingsLine settings={member.launchSnapshot} saved colors={colors.raw} style={line} />}
    {state && <BackupControl member={member} name={name} state={state} kernel={kernel} moves={moves} />}
    {view.parent !== undefined && <Text style={line}>{t("research.constellation.spawnedBy", { parent: view.parent })}</Text>}
    <View style={{ gap: space.line }}>
      <Text style={{ ...type.smallStrong, color: colors.muted }}>{t("research.constellation.latestRequest")}</Text>
      <Text numberOfLines={3} style={{ ...type.body, color: view.request ? colors.text : colors.muted }}>{view.request || t("research.constellation.noRequest")}</Text>
    </View>
    {subagents && <View testID="constellation-native-list" style={{ gap: space.sm }}>
      <Text style={{ ...type.smallStrong, color: colors.muted }}>{t("research.constellation.nativeSubagents")}</Text>
      {subagents.recent.map(agent => {
        const updated = new Date(agent.updatedAt);
        const date = Number.isFinite(updated.getTime()) ? updated.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : t("research.history.noTime");
        const status = agent.status === "running" || agent.status === "finished" ? t(`research.constellation.${agent.status}`) : t(`research.history.${agent.status}`);
        return <View key={subagentKey(agent.parentAgentId, agent.id)} style={{ gap: space.line }}>
          <Text numberOfLines={2} style={{ ...type.body, color: colors.text }}>{agent.description?.trim() || agent.title?.trim() || t("subagent")}</Text>
          <Text style={line}>{status} · {date}</Text>
        </View>;
      })}
      {subagents.count > subagents.recent.length && <Text style={line}>{t("research.constellation.subagentListMore", { count: subagents.count - subagents.recent.length })}</Text>}
    </View>}
  </View>;
}
