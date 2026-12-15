import { useTranslation } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { memberStatusLabel } from "../../shared/member-status";
import { messages } from "../i18n";
import { Card } from "../kit/layout";
import { Press } from "../kit/Press";
import { space, type, useKit } from "../kit/theme";
import { MemberAvatar } from "../MemberAvatar";
import { Crown, MemberMarks, MemberStatus, type MemberView } from "./MemberDetails";

/** In the order of the definition, always. A card never moves because a state changed. */
export function MemberCards({ members, columns, onOpen }: { members: readonly MemberView[]; columns: 1 | 2; onOpen(memberId: string): void }) {
  const rows = Array.from({ length: Math.ceil(members.length / columns) }, (_, index) => members.slice(index * columns, (index + 1) * columns));
  return <View style={{ gap: space.md }}>{rows.map(row => <View key={row[0]!.member.id} style={{ flexDirection: "row", gap: space.md }}>
    {row.map(view => <View key={view.member.id} style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}><MemberCard view={view} onOpen={() => onOpen(view.member.id)} /></View>)}
    {row.length < columns && <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }} />}
  </View>)}</View>;
}

function MemberCard({ view, onOpen }: { view: MemberView; onOpen(): void }) {
  const { t } = useTranslation(messages);
  const { colors } = useKit(), { member, name, state, status } = view, second = view.latest ?? view.role;
  const label = [name, ...(view.orchestrator ? [t("orchestrator")] : []), t(memberStatusLabel(status)), ...(state?.onBackup ? [t("overview.badgeBackup")] : []),
    ...(state?.pending ? [t("overview.badgePending")] : []), ...(view.spawned ? [t("overview.badgeSpawned")] : []), second].join(", ");
  return <Card flush grow>
    <Press testID={`member-card-${member.id}`} accessibilityLabel={label} onPress={onOpen}
      style={({ hovered, pressed }) => ({ flexGrow: 1, flexDirection: "row", alignItems: "center", gap: space.md, padding: space.md, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" })}>
      <MemberAvatar visual={view.visual} size={32} showOrchestratorRing={false} />
      <View style={{ flex: 1, minWidth: 0, gap: space.line }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <Text numberOfLines={2} style={{ ...type.strong, flexShrink: 1, color: colors.text }}>{name}</Text>
            {view.orchestrator && <Crown />}
          </View>
          <View style={{ flexShrink: 0 }}><MemberStatus status={status} /></View>
        </View>
        <Text numberOfLines={1} style={{ ...type.small, color: colors.muted }}>{second}</Text>
        {(state?.onBackup || state?.pending || view.spawned) && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs, paddingTop: space.xs }}><MemberMarks view={view} /></View>}
      </View>
    </Press>
  </Card>;
}
