import type { RpcOutput } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import type { teamProjectsRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import { hint } from "./kit/a11y";
import { Badge, Button, MenuIconButton } from "./kit/controls";
import { Card } from "./kit/layout";
import type { MenuEntry } from "./kit/Menu";
import { Press } from "./kit/Press";
import { shortenMiddle } from "./kit/text";
import { space, type, useKit } from "./kit/theme";

export type ProjectEntry = RpcOutput<typeof teamProjectsRpc>[number];
export type SwarmEntry = ProjectEntry["teams"][number];

/** The card is one button. Its name starts with `opens`, which says where it leads. Its "..." button lies beside that button, not inside it. */
export function SwarmCard({ project, team, activity, menu, opens, onOpen, onReconnect, reconnectDisabled, width }: {
  project: ProjectEntry; team: SwarmEntry; activity: { working: number; awaiting: number; idle: number };
  menu: readonly MenuEntry[]; opens: string; onOpen(): void; onReconnect(): void; reconnectDisabled: boolean; width: number;
}) {
  const { t } = useTranslation(messages);
  const { colors } = useKit(), name = team.orchestratorWorkspace;
  // The path gives way before the name of the project. A small letter needs about 6.2 px; the rest is padding and the "..." button.
  const room = Math.floor((Math.max(width, 340) - 68) / 6.2) - project.name.length - 3;
  const size = `${t("research.ui.memberCount", { count: team.members })} · ${t("research.ui.roleCount", { count: team.roles })}`;
  const states = !team.workspaceId ? [{ tone: "warning" as const, label: t("screen.workspaceMissing") }] : [
    ...(activity.awaiting ? [{ tone: "warning" as const, label: t("screen.awaiting", { count: activity.awaiting }) }] : []),
    ...(activity.working ? [{ tone: "good" as const, label: t("screen.working", { count: activity.working }) }] : []),
    ...(!activity.awaiting && !activity.working && activity.idle ? [{ tone: "neutral" as const, label: t("screen.idle", { count: activity.idle }) }] : []),
  ];
  const content = <>
    <View style={{ gap: space.line, marginRight: 36 }}>
      <Text style={{ ...type.card, color: colors.text }}>{name}</Text>
      <Text numberOfLines={1} style={{ ...type.small, color: colors.muted }}>{project.name} · {shortenMiddle(project.root, Math.max(16, room))}</Text>
    </View>
    {!!team.goal && <Text numberOfLines={2} style={{ ...type.body, color: colors.muted }}>{team.goal}</Text>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: space.sm, marginTop: "auto", paddingTop: space.xs }}>
      <Text style={{ ...type.small, color: colors.muted }}>{size}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs, minHeight: 24 }}>{states.map(state => <Badge key={state.label} {...state} />)}</View>
    </View>
  </>;
  const inside = { flexGrow: 1, gap: space.md, padding: space.lg } as const;
  return <Card flush grow>
    {team.workspaceId ? <Press {...hint(`${opens} · ${project.root}`)} accessibilityLabel={`${opens}: ${[name, project.name, size, ...states.map(state => state.label)].join(", ")}`} onPress={onOpen}
      style={({ hovered, pressed }) => [inside, { backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" }]}>{content}</Press>
      : <View {...hint(project.root)} style={inside}>
        {content}
        <View style={{ flexDirection: "row" }}><Button label={t("screen.reconnect")} accessibilityLabel={`${t("screen.reconnect")}: ${name}`} disabled={reconnectDisabled} onPress={onReconnect} /></View>
      </View>}
    <View style={{ position: "absolute", top: space.sm, right: space.sm }}><MenuIconButton label={t("screen.actionsFor", { name })} entries={menu} /></View>
  </Card>;
}
