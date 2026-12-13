import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Markdown, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import { isDarkColor, withAlpha } from "../shared/color";
import type { MemberVisual } from "../shared/member-identity";
import type { FeedTag } from "../shared/message-digest";
import type { FeedMessage, FeedThread } from "../shared/team-feed";
import { USER_PARTICIPANT } from "../shared/team-history";
import { messages } from "./i18n";
import { MemberAvatar } from "./MemberAvatar";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];
type Navigation = PluginWorkspacePanelProps["navigation"];

export type FeedDensity = "compact" | "normal";

export function formatShortTime(timestamp: number | null): string {
  if (timestamp === null) return "--:--";
  return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function tagStyle(tag: FeedTag, c: Colors): { fg: string; bg: string } {
  if (tag === "blocker") return { fg: c.statusDanger, bg: withAlpha(c.statusDanger, 0.14) };
  if (tag === "decision") return { fg: c.statusWarning, bg: withAlpha(c.statusWarning, 0.14) };
  if (tag === "report") return { fg: c.accent, bg: withAlpha(c.accent, 0.14) };
  return { fg: c.foregroundMuted, bg: c.surface2 };
}

export function FeedMessageRow({
  message,
  threadAnchor,
  byId,
  canCite,
  nameOf,
  visualOf,
  activeIds,
  density,
  align,
  grouped = false,
  isLastInGroup = true,
  showAvatar = true,
  inGroup = false,
  expanded,
  highlighted,
  inThreadView,
  colors: c,
  navigation,
  onToggleExpand,
  onJumpToMessage,
  onOpenThread,
  onLayout,
}: {
  message: FeedMessage;
  threadAnchor?: FeedThread;
  byId: ReadonlyMap<string, FeedMessage>;
  canCite?: (message: FeedMessage) => boolean;
  nameOf: (id: string) => string;
  visualOf: (id: string) => MemberVisual;
  activeIds: ReadonlySet<string>;
  density: FeedDensity;
  align: "left" | "right";
  grouped?: boolean;
  isLastInGroup?: boolean;
  showAvatar?: boolean;
  inGroup?: boolean;
  expanded: boolean;
  highlighted: boolean;
  inThreadView?: boolean;
  colors: Colors;
  navigation?: Navigation;
  onToggleExpand: (id: string) => void;
  onJumpToMessage: (id: string) => void;
  onOpenThread?: (threadId: string) => void;
  onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();

  const delivery = message.structured && ["queued", "delivered", "expired", "uncertain", "failed"].includes(message.status ?? "")
    ? t(`concurrency.${message.status as "queued" | "delivered" | "expired" | "uncertain" | "failed"}`) : undefined;
  const summary = delivery ? `${delivery} · ${message.summary}` : message.summary;
  const isBlocker = message.tags.includes("blocker");
  const isRight = align === "right";
  const senderVisual = visualOf(message.from);
  const senderLabel = nameOf(message.from);
  const recipientVisual = message.to ? visualOf(message.to) : null;
  const citeTarget = message.replyToId ? byId.get(message.replyToId) : undefined;
  const citeVisual = citeTarget ? visualOf(citeTarget.from) : null;
  const showCitation = message.replyToId && (!citeTarget || !canCite || canCite(citeTarget));
  const recipientLabel = message.to
    ? (message.to === USER_PARTICIPANT ? t("research.feed.replyToUser") : `@${nameOf(message.to)}`)
    : null;
  const archived = !activeIds.has(message.agentId);

  const dark = isDarkColor(c.surface0);
  const compact = density === "compact";
  const avatarSize = 26;

  let bubbleBg = senderVisual.bubbleBg;
  let bubbleBorder = senderVisual.bubbleBorder;
  let bubbleBorderWidth = 1;
  if (highlighted) {
    bubbleBg = withAlpha(c.accent, 0.26);
    bubbleBorder = c.accent;
    bubbleBorderWidth = 1.5;
  } else if (isBlocker) {
    bubbleBg = withAlpha(c.statusDanger, 0.12);
    bubbleBorder = withAlpha(c.statusDanger, 0.65);
  }

  const cornerStyle = isRight
    ? {
        borderRadius: 14,
        borderTopRightRadius: grouped ? 5 : 14,
        borderBottomRightRadius: isLastInGroup ? 4 : 14,
      }
    : {
        borderRadius: 14,
        borderTopLeftRadius: grouped ? 5 : 14,
        borderBottomLeftRadius: isLastInGroup ? 4 : 14,
      };

  const handleCopy = async () => {
    try {
      await copyText(message.body);
      toast.show(t("research.feed.copied"), { variant: "success" });
    } catch (error) {
      toast.error(String(error));
    }
  };

  const citeBox = showCitation ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("research.feed.citeTooltip", { sender: citeTarget ? nameOf(citeTarget.from) : "?" })}
      onPress={() => onJumpToMessage(message.replyToId!)}
      style={({ pressed }) => ({
        position: "relative",
        zIndex: 2,
        borderLeftWidth: 2.5,
        borderLeftColor: citeVisual?.citeBar ?? c.accent,
        backgroundColor: pressed ? withAlpha(citeVisual?.citeBar ?? c.accent, 0.22) : (citeVisual?.citeBg ?? withAlpha(c.accent, 0.12)),
        borderRadius: 6,
        paddingHorizontal: 7,
        paddingVertical: 4,
        gap: 1,
        minWidth: 0,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ fontSize: 10.5, fontWeight: "700", color: citeVisual?.nameColor ?? c.accent, flexShrink: 1 }}>
          {citeTarget ? nameOf(citeTarget.from) : t("research.feed.citeMissing")}
        </Text>
        {citeTarget?.shortId ? (
          <Text style={{ fontSize: 10, color: c.foregroundMuted, fontVariant: ["tabular-nums"] }}>
            {citeTarget.shortId}
          </Text>
        ) : null}
        {message.citeConfidence === "inferred" ? (
          <Text style={{ fontSize: 9, color: c.foregroundMuted, marginLeft: "auto" }}>
            {t("research.feed.inferredCite")}
          </Text>
        ) : null}
      </View>
      {citeTarget ? (
        <Text numberOfLines={1} style={{ fontSize: 11, color: c.foregroundMuted }}>
          {citeTarget.summary}
        </Text>
      ) : null}
    </Pressable>
  ) : null;

  const expandedBodyBlock = expanded ? (
    <>
      <View
        style={{
          position: "relative",
          zIndex: 2,
          backgroundColor: withAlpha(c.surface0, dark ? 0.55 : 0.78),
          borderWidth: 1,
          borderColor: withAlpha(c.border, 0.5),
          borderRadius: 8,
          paddingHorizontal: 9,
          paddingVertical: 7,
          gap: 6,
          minWidth: 0,
        }}
      >
        {delivery && <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{delivery}</Text>}
        <Markdown>{message.body}</Markdown>
        {message.details ? (
          <Text selectable style={{ color: c.foregroundMuted, fontSize: 11 }}>
            {message.details}
          </Text>
        ) : null}
      </View>
      <View pointerEvents="box-none" style={{ position: "relative", zIndex: 2, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
        {navigation && message.fromAgentId ? (
          <Pressable accessibilityRole="button" onPress={() => navigation.openAgent({ agentId: message.fromAgentId! })}>
            <Text style={{ color: c.accent, fontSize: 11 }}>{t("research.history.openSender")}</Text>
          </Pressable>
        ) : null}
        {navigation ? (
          <Pressable accessibilityRole="button" onPress={() => navigation.openAgent({ agentId: message.toAgentId ?? message.agentId })}>
            <Text style={{ color: c.accent, fontSize: 11 }}>{t("research.history.openConversation")}</Text>
          </Pressable>
        ) : null}
        {!inThreadView && message.threadId && onOpenThread ? (
          <Pressable accessibilityRole="button" onPress={() => onOpenThread(message.threadId!)}>
            <Text style={{ color: c.accent, fontSize: 11 }}>{t("research.feed.openThread")}</Text>
          </Pressable>
        ) : null}
        <Pressable accessibilityRole="button" onPress={() => { void handleCopy(); }} style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
          <Icon name="Copy" size={11} color={c.foregroundMuted} />
          <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{t("research.feed.copy")}</Text>
        </Pressable>
      </View>
    </>
  ) : null;

  const threadAnchorBar = !inThreadView && threadAnchor && onOpenThread ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("research.feed.openThread")}
      onPress={() => onOpenThread(threadAnchor.id)}
      style={({ pressed }) => ({
        position: "relative",
        zIndex: 2,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        borderTopWidth: 1,
        borderTopColor: withAlpha(c.border, 0.55),
        marginTop: 2,
        paddingTop: 5,
        opacity: pressed ? 0.7 : 1,
        minWidth: 0,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0 }}>
        {threadAnchor.participants.slice(0, 3).map(id => (
          <MemberAvatar key={id} visual={visualOf(id)} size={16} showOrchestratorRing={false} />
        ))}
      </View>
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 11 }}>
        <Text style={{ fontWeight: "700", color: threadAnchor.hasBlocker ? c.statusDanger : c.accent }}>
          {t("research.feed.threadCount", { count: threadAnchor.hiddenCount })}
        </Text>
        <Text style={{ color: c.foregroundMuted }}>
          {" · "}
          {formatShortTime(threadAnchor.lastTimestamp)}
        </Text>
      </Text>
      <Icon name="ChevronRight" size={13} color={c.foregroundMuted} />
    </Pressable>
  ) : null;

  if (compact) {
    const compactAccent = highlighted ? c.accent : isBlocker ? c.statusDanger : senderVisual.avatarBg;
    return (
      <View
        onLayout={onLayout}
        style={{
          position: "relative",
          minWidth: 0,
          borderLeftWidth: expanded ? 3 : 2.5,
          borderLeftColor: compactAccent,
          ...(expanded
            ? {
                marginVertical: 3,
                marginHorizontal: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: highlighted ? c.accent : isBlocker ? withAlpha(c.statusDanger, 0.65) : senderVisual.bubbleBorder,
                backgroundColor: bubbleBg,
                paddingBottom: 7,
              }
            : {
                borderBottomWidth: 1,
                borderBottomColor: withAlpha(c.border, 0.25),
                backgroundColor: highlighted
                  ? withAlpha(c.accent, 0.22)
                  : isBlocker
                    ? withAlpha(c.statusDanger, 0.08)
                    : "transparent",
              }),
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={t(expanded ? "research.feed.collapse" : "research.feed.expand")}
          onPress={() => onToggleExpand(message.id)}
          style={({ pressed }) => ({
            position: "absolute",
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
            zIndex: 0,
            backgroundColor: pressed ? withAlpha(senderVisual.avatarBg, dark ? 0.12 : 0.07) : "transparent",
            ...(expanded ? { borderRadius: 8 } : {}),
          })}
        />

        <View
          pointerEvents="box-none"
          style={{
            position: "relative",
            zIndex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 10,
            paddingVertical: 4,
            minHeight: 28,
            minWidth: 0,
          }}
        >
          <Text pointerEvents="none" style={{ fontSize: 10, color: c.foregroundMuted, fontVariant: ["tabular-nums"], flexShrink: 0 }}>
            {formatShortTime(message.timestamp)}
          </Text>

          <View pointerEvents="none" style={{ flexShrink: 0 }}>
            <MemberAvatar visual={senderVisual} size={18} showOrchestratorRing={false} />
          </View>

          <View pointerEvents="none" style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0 }}>
            {senderVisual.isOrchestrator ? <Icon name="Crown" size={10} color={senderVisual.nameColor} /> : null}
            <Text style={{ fontSize: 12, fontWeight: "700", color: senderVisual.nameColor }}>
              {senderLabel}
            </Text>
            {recipientLabel && recipientVisual ? (
              <>
                <Text style={{ fontSize: 10.5, color: c.foregroundMuted }}>→</Text>
                {message.to !== USER_PARTICIPANT ? (
                  <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: recipientVisual.avatarBg }} />
                ) : null}
                <Text style={{ fontSize: 11, color: c.foregroundMuted }}>{recipientLabel}</Text>
              </>
            ) : null}
          </View>

          {!expanded && showCitation ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("research.feed.citeTooltip", { sender: citeTarget ? nameOf(citeTarget.from) : "?" })}
              onPress={() => onJumpToMessage(message.replyToId!)}
              style={({ pressed }) => ({
                position: "relative",
                zIndex: 2,
                borderLeftWidth: 2,
                borderLeftColor: citeVisual?.citeBar ?? c.accent,
                backgroundColor: pressed ? withAlpha(citeVisual?.citeBar ?? c.accent, 0.22) : (citeVisual?.citeBg ?? withAlpha(c.accent, 0.12)),
                borderRadius: 4,
                paddingHorizontal: 5,
                paddingVertical: 1,
                flexShrink: 0,
              })}
            >
              <Text numberOfLines={1} style={{ fontSize: 10, fontWeight: "600", color: citeVisual?.nameColor ?? c.accent }}>
                ↩ {citeTarget ? nameOf(citeTarget.from) : "?"}
              </Text>
            </Pressable>
          ) : null}

          {!expanded ? (
            <View pointerEvents="none" style={{ flex: 1, minWidth: 40 }}>
              <Text numberOfLines={1} ellipsizeMode="tail" style={{ color: c.foreground, fontSize: 12.5 }}>
                {summary}
              </Text>
            </View>
          ) : (
            <View pointerEvents="none" style={{ flex: 1 }} />
          )}

          <View pointerEvents="box-none" style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
            {message.tags.map(tag => {
              const style = tagStyle(tag, c);
              return (
                <View key={tag} pointerEvents="none" style={{ paddingHorizontal: 4, paddingVertical: 1, borderRadius: 4, backgroundColor: style.bg }}>
                  <Text style={{ color: style.fg, fontSize: 9.5, fontWeight: "600" }}>{t(`research.feed.tags.${tag}`)}</Text>
                </View>
              );
            })}
            {message.fileCount > 0 ? (
              <Text pointerEvents="none" style={{ color: c.foregroundMuted, fontSize: 10 }}>
                {t("research.feed.fileCount", { count: message.fileCount })}
              </Text>
            ) : null}
            {archived ? (
              <Text pointerEvents="none" style={{ color: c.foregroundMuted, fontSize: 10 }}>{t("research.history.archived")}</Text>
            ) : null}
            {!expanded && !inThreadView && threadAnchor && onOpenThread ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("research.feed.openThread")}
                onPress={() => onOpenThread(threadAnchor.id)}
                style={({ pressed }) => ({
                  position: "relative",
                  zIndex: 2,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                  borderRadius: 4,
                  backgroundColor: withAlpha(threadAnchor.hasBlocker ? c.statusDanger : c.accent, pressed ? 0.24 : 0.14),
                })}
              >
                <Icon name="MessageSquare" size={10} color={threadAnchor.hasBlocker ? c.statusDanger : c.accent} />
                <Text style={{ fontSize: 10, fontWeight: "700", color: threadAnchor.hasBlocker ? c.statusDanger : c.accent }}>
                  {threadAnchor.hiddenCount}
                </Text>
              </Pressable>
            ) : null}
            {expanded ? (
              <Icon name="ChevronUp" size={11} color={c.foregroundMuted} />
            ) : message.truncated ? (
              <Icon name="ChevronDown" size={11} color={c.foregroundMuted} />
            ) : null}
          </View>
        </View>

        {expanded ? (
          <View pointerEvents="box-none" style={{ position: "relative", zIndex: 1, paddingHorizontal: 10, paddingTop: 4, gap: 6, minWidth: 0 }}>
            {citeBox}
            {expandedBodyBlock}
            {threadAnchorBar}
          </View>
        ) : null}
      </View>
    );
  }

  const avatarColumn = (
    <View
      pointerEvents={expanded ? "none" : "auto"}
      style={{
        position: "relative",
        zIndex: 1,
        width: avatarSize,
        marginRight: isRight ? 0 : 6,
        marginLeft: isRight ? 6 : 0,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "flex-end",
      }}
    >
      {isLastInGroup ? <MemberAvatar visual={senderVisual} size={avatarSize} /> : null}
    </View>
  );

  return (
    <View
      onLayout={onLayout}
      style={{
        position: "relative",
        flexDirection: "row",
        justifyContent: isRight ? "flex-end" : "flex-start",
        alignItems: "flex-end",
        paddingHorizontal: inGroup ? 0 : 10,
        marginTop: inGroup ? 0 : (grouped ? 2 : 9),
        minWidth: 0,
      }}
    >
      {expanded ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: true }}
          accessibilityLabel={t("research.feed.collapse")}
          onPress={() => onToggleExpand(message.id)}
          style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, zIndex: 0 }}
        />
      ) : null}

      {showAvatar && !isRight ? avatarColumn : null}

      <View
        style={{
          position: "relative",
          zIndex: 1,
          maxWidth: showAvatar ? "82%" : "86%",
          minWidth: 0,
          flexShrink: 1,
          backgroundColor: bubbleBg,
          borderColor: bubbleBorder,
          borderWidth: bubbleBorderWidth,
          paddingHorizontal: 11,
          paddingTop: 7,
          paddingBottom: 6,
          gap: 5,
          ...cornerStyle,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={t(expanded ? "research.feed.collapse" : "research.feed.expand")}
          onPress={() => onToggleExpand(message.id)}
          style={({ pressed }) => ({
            position: "absolute",
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
            zIndex: 0,
            backgroundColor: pressed ? withAlpha(senderVisual.avatarBg, dark ? 0.14 : 0.08) : "transparent",
            ...cornerStyle,
          })}
        />

        {!grouped || expanded ? (
          <View pointerEvents="none" style={{ position: "relative", zIndex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5, minWidth: 0 }}>
            {senderVisual.isOrchestrator ? (
              <Icon name="Crown" size={11} color={senderVisual.nameColor} />
            ) : null}
            <Text style={{ fontSize: 12, fontWeight: "700", color: senderVisual.nameColor }}>
              {senderLabel}
            </Text>
            {recipientLabel && recipientVisual ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Text style={{ fontSize: 11, color: c.foregroundMuted }}>→</Text>
                {message.to !== USER_PARTICIPANT ? (
                  <View
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: 3.5,
                      backgroundColor: recipientVisual.avatarBg,
                    }}
                  />
                ) : null}
                <Text style={{ fontSize: 11, color: c.foregroundMuted }}>{recipientLabel}</Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {citeBox}

        {!expanded ? (
          <View pointerEvents="none" style={{ position: "relative", zIndex: 1, minWidth: 0 }}>
            <Text style={{ color: c.foreground, fontSize: 13, lineHeight: 18.5 }}>
              {summary}
            </Text>
          </View>
        ) : expandedBodyBlock}

        <View pointerEvents="none" style={{ position: "relative", zIndex: 1, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, minWidth: 0 }}>
          {message.tags.map(tag => {
            const style = tagStyle(tag, c);
            return (
              <View key={tag} style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: style.bg }}>
                <Text style={{ color: style.fg, fontSize: 10, fontWeight: "600" }}>{t(`research.feed.tags.${tag}`)}</Text>
              </View>
            );
          })}
          {message.fileCount > 0 ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 10 }}>
              {t("research.feed.fileCount", { count: message.fileCount })}
            </Text>
          ) : null}
          {archived ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 10 }}>{t("research.history.archived")}</Text>
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginLeft: "auto" }}>
            {message.shortId ? (
              <Text style={{ color: c.foregroundMuted, fontSize: 10, fontVariant: ["tabular-nums"] }}>
                {message.shortId}
              </Text>
            ) : null}
            <Text style={{ color: c.foregroundMuted, fontSize: 10, fontVariant: ["tabular-nums"] }}>
              {formatShortTime(message.timestamp)}
            </Text>
            {expanded ? (
              <Icon name="ChevronUp" size={11} color={c.foregroundMuted} />
            ) : message.truncated ? (
              <Icon name="ChevronDown" size={11} color={c.foregroundMuted} />
            ) : null}
          </View>
        </View>

        {threadAnchorBar}
      </View>

      {showAvatar && isRight ? avatarColumn : null}
    </View>
  );
}
