import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import type { MemberVisual } from "../../shared/member-identity";
import type { FeedThread } from "../../shared/team-feed";
import { messages } from "../i18n";
import { a11yState } from "../kit/a11y";
import { Badge, Button, IconButton } from "../kit/controls";
import { Card } from "../kit/layout";
import { Press } from "../kit/Press";
import { space, type, useKit } from "../kit/theme";
import { Avatars } from "./FeedMessageRow";
import { timeOf } from "./format";

/** All threads as rows of one card. `empty` stands there instead when there is none. */
export function FeedThreads({ threads, selected, nameOf, visualOf, onOpen, empty }: {
  threads: readonly FeedThread[]; selected: string | null; nameOf(id: string): string; visualOf(id: string): MemberVisual; onOpen(id: string): void; empty: ReactNode;
}) {
  const { t } = useTranslation(messages), { colors, compact } = useKit();
  return <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ paddingHorizontal: compact ? space.lg : space.xl, paddingBottom: space.xl }}>
    {threads.length ? <Card rows>{threads.map(thread => {
      const count = t("research.feed.threadMessages", { count: thread.messageIds.length }), names = thread.participants.map(nameOf).join(", "), time = timeOf(thread.lastTimestamp), blocker = t("research.feed.tags.blocker");
      return <Press key={thread.id} accessibilityLabel={[thread.title, ...(thread.hasBlocker ? [blocker] : []), count, names, time].filter(Boolean).join(", ")} {...a11yState({ selected: thread.id === selected })} onPress={() => onOpen(thread.id)}
        style={({ hovered, pressed }) => ({ minHeight: 48, flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.md, paddingHorizontal: space.lg, backgroundColor: pressed ? colors.fillHover : hovered || thread.id === selected ? colors.fill : "transparent" })}>
        {!compact && <View style={{ width: 64 }}><Avatars ids={thread.participants} visualOf={visualOf} /></View>}
        <View style={{ flex: 1, minWidth: 0, gap: space.line }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
            <Text style={{ ...type.strong, flex: 1, minWidth: 0, color: colors.text }}>{thread.title}</Text>
            <Text style={{ ...type.small, flexShrink: 0, color: colors.muted }}>{time}</Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            {compact && <Avatars ids={thread.participants} visualOf={visualOf} />}
            <Text style={{ ...type.small, flex: 1, minWidth: 0, color: colors.muted }}>{count} · {names}</Text>
            {thread.hasBlocker && <Badge dot={false} tone="danger" label={blocker} />}
          </View>
        </View>
        <Icon name="ChevronRight" size={16} color={colors.muted} />
      </Press>;
    })}</Card> : empty}
  </ScrollView>;
}

/** The name of the thread above its messages, and the way out of it. */
export function ThreadHeader({ title, count, beside, onClose }: { title: string; count: number; /** The thread stands beside the list, not in its place. */ beside: boolean; onClose(): void }) {
  const { t } = useTranslation(messages), { colors, compact } = useKit();
  const words = <View style={{ flexShrink: 1, flexGrow: 1, minWidth: 0 }}>
    <Text accessibilityRole="header" style={{ ...type.strong, color: colors.text }}>{title}</Text>
    <Text style={{ ...type.small, color: colors.muted }}>{t("research.feed.threadMessages", { count })}</Text>
  </View>;
  return beside ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.lg, paddingRight: space.sm, paddingBottom: space.sm }}>
    {words}<IconButton icon="X" label={t("research.feed.closeThread")} onPress={onClose} />
  </View> : <View style={{ gap: space.xs, paddingHorizontal: compact ? space.lg : space.xl, paddingBottom: space.sm }}>
    <View style={{ flexDirection: "row", marginLeft: -space.sm }}><Button kind="plain" icon="ArrowLeft" label={t("research.feed.backToChannel")} onPress={onClose} /></View>
    {words}
  </View>;
}
