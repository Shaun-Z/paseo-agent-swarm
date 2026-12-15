import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef } from "react";
import { Text, View } from "react-native";
import type { MemberVisual } from "../../shared/member-identity";
import type { FeedMessage } from "../../shared/team-feed";
import { OverviewRangeSchema, type OverviewRange } from "../../shared/team-overview";
import { messages } from "../i18n";
import { Button, MenuButton } from "../kit/controls";
import { Card, Section } from "../kit/layout";
import { Press } from "../kit/Press";
import { space, type, useKit } from "../kit/theme";
import { MemberAvatar } from "../MemberAvatar";

type Directed = FeedMessage & { to: string };
const clock = { hour: "2-digit", minute: "2-digit" } as const;
const timeOf = (timestamp: number | null, now: number) => {
  if (timestamp === null) return "";
  const date = new Date(timestamp);
  return date.toDateString() === new Date(now).toDateString() ? date.toLocaleTimeString([], clock) : date.toLocaleString([], { month: "short", day: "numeric", ...clock });
};

const SHOWN = 5;
/** The height of a message row. Its summary mostly needs two lines on a phone and one elsewhere. */
const rowHeight = (compact: boolean) => 2 * space.md + type.strong.lineHeight + space.line + type.body.lineHeight * (compact ? 2 : 1);

/** While the first history loads, the card keeps the room of its messages, so that what lies below does not move under a finger. */
export function MessageList({ messages: recent, now, range, setRange, hasOlder, loading, nameOf, visualOf, onOpen, onAll, children }: {
  messages: readonly Directed[]; now: number; range: OverviewRange; setRange(range: OverviewRange): void; hasOlder: boolean; loading: boolean;
  nameOf(memberId: string, fallback?: string): string; visualOf(memberId: string, name: string): MemberVisual;
  onOpen(message: Directed): void; onAll(): void;
  /** What is wrong with the history that the messages come from. */
  children?: React.ReactNode;
}) {
  const { t } = useTranslation(messages);
  const { colors, compact } = useKit(), rangeLabel = (value: OverviewRange) => t(`research.messageRange.${value}`);
  // A session that joins later loads its history too, but then nothing makes room again.
  const began = useRef(false), loaded = useRef(false);
  useEffect(() => { if (loading) began.current = true; else if (began.current) loaded.current = true; }, [loading]);
  return <View testID="swarm-messages"><Section title={t("overview.messages")} action={<MenuButton kind="plain" label={rangeLabel(range)} menuLabel={t("research.messageRange.label")} accessibilityLabel={`${t("research.messageRange.label")}: ${rangeLabel(range)}`}
    entries={OverviewRangeSchema.options.map(value => ({ id: value, label: rangeLabel(value), checked: value === range, onPress: () => setRange(value) }))} />}>
    {children}
    <Card rows>
      {recent.map(message => {
        const from = nameOf(message.from, message.fromName), title = t("overview.fromTo", { from, to: nameOf(message.to) }), time = timeOf(message.timestamp, now);
        return <Press key={message.id} accessibilityLabel={[title, message.summary, time].filter(Boolean).join(", ")} onPress={() => onOpen(message)}
          style={({ hovered, pressed }) => ({ minHeight: 48, flexDirection: "row", gap: space.md, paddingVertical: space.md, paddingHorizontal: space.lg, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" })}>
          <MemberAvatar visual={visualOf(message.from, from)} size={32} showOrchestratorRing={false} />
          <View style={{ flex: 1, minWidth: 0, gap: space.line }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
              <Text numberOfLines={2} style={{ ...type.strong, flex: 1, minWidth: 0, color: colors.text }}>{title}</Text>
              <Text style={{ ...type.small, flexShrink: 0, color: colors.muted }}>{time}</Text>
            </View>
            <Text numberOfLines={2} style={{ ...type.body, color: colors.text }}>{message.summary}</Text>
          </View>
        </Press>;
      })}
      {!recent.length && <View testID="messages-empty" style={{ minHeight: loading && !loaded.current ? SHOWN * rowHeight(compact) : 48, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, paddingVertical: space.sm, paddingHorizontal: space.lg }}>
        <Text style={{ ...type.body, flexGrow: 1, flexShrink: 1, color: colors.muted }}>{loading ? t("research.history.loading") : hasOlder ? t("research.messageRange.empty", { range: rangeLabel(range) }) : t("research.noMessages")}</Text>
        {!loading && hasOlder && <Button label={t("overview.showAll")} onPress={() => setRange("all")} />}
      </View>}
      <Press accessibilityLabel={t("overview.allMessages")} onPress={onAll}
        style={({ hovered, pressed }) => ({ minHeight: 48, flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm, paddingHorizontal: space.lg, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" })}>
        <Text style={{ ...type.strong, flex: 1, color: colors.accent }}>{t("overview.allMessages")}</Text>
        {loading && recent.length > 0 && <Text style={{ ...type.small, color: colors.muted }}>{t("research.history.loading")}</Text>}
        <Icon name="ChevronRight" size={16} color={colors.muted} />
      </Press>
    </Card>
  </Section></View>;
}
