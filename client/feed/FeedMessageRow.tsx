import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useTranslation } from "@getpaseo/plugin/client";
import { copyText, Icon, Markdown, useToast } from "@getpaseo/plugin/client/ui";
import { memo, type ReactNode, useRef } from "react";
import { Text, View, type ViewStyle } from "react-native";
import { withAlpha } from "../../shared/color";
import type { MemberVisual } from "../../shared/member-identity";
import type { FeedMessage, FeedThread } from "../../shared/team-feed";
import { USER_PARTICIPANT } from "../../shared/team-history";
import { messages } from "../i18n";
import { a11yState } from "../kit/a11y";
import { Badge, Button, MenuButton, useNameTip } from "../kit/controls";
import type { MenuEntry } from "../kit/MenuLayer";
import { Press } from "../kit/Press";
import { hairline, radius, space, type, useKit } from "../kit/theme";
import { MemberAvatar } from "../MemberAvatar";
import { deliveryOf, shortTime, timeOf } from "./format";
import { AVATAR } from "./StickyAvatarRail";

/** What every row of a list shares. */
export type FeedRowContext = {
  byId: ReadonlyMap<string, FeedMessage>; canCite?: (message: FeedMessage) => boolean;
  nameOf(id: string): string; visualOf(id: string): MemberVisual; activeIds: ReadonlySet<string>;
  /** The list is wide enough for a compact message in one line. */ wide?: boolean;
  inThreadView?: boolean; navigation?: PluginWorkspacePanelProps["navigation"];
  onToggleExpand(id: string): void; onJumpToMessage(id: string): void; onOpenThread?(threadId: string): void;
};
type RowProps = {
  message: FeedMessage; threadAnchor?: FeedThread; context: FeedRowContext;
  density: "compact" | "normal"; align?: "left" | "right"; /** Not the first of a group, so its sender is known. */ grouped?: boolean;
  /** The group has an avatar for all of its messages. */ inGroup?: boolean; expanded: boolean; highlighted: boolean;
};

const under = { position: "absolute", top: 0, bottom: 0, left: 0, right: 0, zIndex: 0 } as const;
const line = { flexDirection: "row", alignItems: "center", minWidth: 0 } as const;

/** One message of the Feed. The press area lies below the content, so that a quote, a link or an action is a control of its own. */
export const FeedMessageRow = memo(function FeedMessageRow(props: RowProps) {
  return props.density === "compact" && !props.expanded ? <CompactLine {...props} /> : <Bubble {...props} />;
});

function useMessage({ message, threadAnchor, context }: RowProps) {
  const { t } = useTranslation(messages), { nameOf, byId, canCite, activeIds } = context;
  const delivery = deliveryOf(message), normal = delivery?.state === "delivered", sender = nameOf(message.from);
  const target = message.replyToId ? byId.get(message.replyToId) : undefined;
  return {
    t, sender, target, blocker: message.tags.includes("blocker"), archived: !activeIds.has(message.agentId),
    cites: !!message.replyToId && (!target || !canCite || canCite(target)),
    recipient: !message.to ? undefined : message.to === USER_PARTICIPANT ? t("research.feed.replyToUser") : t("research.feed.toMember", { name: nameOf(message.to) }),
    accepted: normal ? t("concurrency.delivered") : undefined,
    /** A state that the reader must not miss. */
    trouble: delivery && !normal ? { label: t(`concurrency.${delivery.state}`), tone: delivery.tone } : undefined,
    name: [message.to ? t("overview.fromTo", { from: sender, to: nameOf(message.to) }) : sender, message.summary, ...(delivery && !normal ? [t(`concurrency.${delivery.state}`)] : []), ...message.tags.map(tag => t(`research.feed.tags.${tag}`)), shortTime(message.timestamp)].join(", "),
    anchor: !context.inThreadView && context.onOpenThread ? threadAnchor : undefined,
  };
}

function CompactLine(props: RowProps) {
  const { message, highlighted, context } = props, { colors, compact } = useKit(), { wide } = context;
  const { t, sender, recipient, target, cites, archived, trouble, name, anchor } = useMessage(props), visual = context.visualOf(message.from);
  const states = <>
    {trouble && <Badge {...trouble} />}
    {/* A narrow row needs its width for the text. The other tags are in its name, and to be seen when it is open. */}
    {message.tags.filter(tag => wide || tag === "blocker").map(tag => <Badge key={tag} dot={false} label={t(`research.feed.tags.${tag}`)} tone={tag === "blocker" ? "danger" : "neutral"} />)}
  </>;
  const rest = <>
    {message.fileCount > 0 && <Text style={{ ...type.small, color: colors.muted }}>{t("research.feed.fileCount", { count: message.fileCount })}</Text>}
    {archived && <Text style={{ ...type.small, color: colors.muted }}>{t("research.history.archived")}</Text>}
  </>;
  const text = <Text numberOfLines={1} style={{ ...type.body, flex: 1, minWidth: 0, color: colors.text }}>{message.summary}</Text>;
  const small = compact ? 36 : 28;
  const quote = cites && <QuoteMark words={wide ? target ? context.nameOf(target.from) : "?" : undefined} size={small} onPress={target && (() => context.onJumpToMessage(target.id))}
    name={target ? t("research.feed.citeTooltip", { sender: context.nameOf(target.from) }) : t("research.feed.citeMissing")} />;
  const thread = anchor && <Press accessibilityLabel={threadName(t, anchor)} onPress={() => context.onOpenThread!(anchor.id)}
    style={({ hovered, pressed }) => ({ ...line, zIndex: 2, flexShrink: 0, minHeight: small, minWidth: small, justifyContent: "center", gap: space.xs, paddingHorizontal: space.sm, borderRadius: radius.menuRow, backgroundColor: pressed ? colors.fillPress : hovered ? colors.fillHover : colors.fill })}>
    <Icon name="MessageSquare" size={14} color={anchor.hasBlocker ? colors.danger : colors.muted} />
    <Text style={{ ...type.smallStrong, color: anchor.hasBlocker ? colors.danger : colors.text }}>{anchor.hasBlocker ? `${anchor.hiddenCount} · ${t("research.feed.tags.blocker")}` : anchor.hiddenCount}</Text>
  </Press>;
  const who = <>
    <Text style={{ ...type.small, flexShrink: 0, color: colors.muted, fontVariant: ["tabular-nums"] }}>{shortTime(message.timestamp)}</Text>
    <MemberAvatar visual={visual} size={20} showOrchestratorRing={false} />
    <View style={{ ...line, gap: space.xs, flexShrink: 1 }}>
      <Text numberOfLines={1} style={{ ...type.smallStrong, flexShrink: 1, color: colors.text }}>{sender}</Text>
      {visual.isOrchestrator && <Icon name="Crown" size={12} color={colors.muted} />}
      {recipient && <Text numberOfLines={1} style={{ ...type.small, flexShrink: 2, color: colors.muted }}>{recipient}</Text>}
    </View>
  </>;
  return <View style={{ position: "relative", minWidth: 0, borderBottomWidth: hairline, borderColor: withAlpha(colors.text, 0.1), backgroundColor: highlighted ? withAlpha(colors.raw.accent, 0.03) : "transparent" }}>
    <OpenPress name={name} expanded={false} onPress={() => context.onToggleExpand(message.id)} style={{ borderRadius: 0 }} />
    {wide ? <View pointerEvents="box-none" style={{ ...line, zIndex: 1, gap: space.sm, minHeight: 36, paddingHorizontal: space.lg, paddingVertical: space.xs }}>
      <Through style={{ flexShrink: 1, maxWidth: "45%" }}>{who}</Through>{quote}<Through style={{ flex: 1, minWidth: 80 }}>{text}</Through><Through>{states}{rest}</Through>{thread}
    </View> : <View pointerEvents="box-none" style={{ zIndex: 1, gap: space.line, paddingHorizontal: space.lg, paddingVertical: space.sm }}>
      <View pointerEvents="box-none" style={{ ...line, gap: space.sm }}><Through style={{ flex: 1, minWidth: 0 }}>{who}</Through>{quote}{thread}</View>
      <View pointerEvents="box-none" style={{ ...line, gap: space.sm }}><Through style={{ flex: 1, minWidth: 80 }}>{text}</Through><Through>{states}</Through></View>
      {(message.fileCount > 0 || archived) && <Through>{rest}</Through>}
    </View>}
    {highlighted && <Ring style={{ borderRadius: 0 }} />}
  </View>;
}
function QuoteMark({ words, name, size, onPress }: { words?: string; name: string; size: number; onPress?(): void }) {
  const { colors } = useKit(), ref = useRef<View>(null), tip = useNameTip(name, ref);
  return <Press ref={ref} accessibilityLabel={name} {...a11yState({ disabled: !onPress })} disabled={!onPress} onPress={() => { tip.close(); onPress?.(); }} onHover={tip.onHover} onFocusVisible={tip.onFocusVisible}
    style={({ hovered, pressed }) => ({ ...line, zIndex: 2, flexShrink: 0, maxWidth: 160, minHeight: size, minWidth: size, justifyContent: "center", gap: space.xs, paddingHorizontal: space.sm, borderRadius: radius.menuRow, backgroundColor: pressed ? colors.fillPress : hovered ? colors.fillHover : colors.fill })}>
    <Icon name="CornerUpLeft" size={14} color={colors.muted} />
    {words && <Text numberOfLines={1} style={{ ...type.small, flexShrink: 1, color: colors.muted }}>{words}</Text>}
  </Press>;
}
/** Content that lets a press through to the area below it. */
const Through = ({ children, style }: { children: ReactNode; style?: ViewStyle }) => <View pointerEvents="none" style={[line, { gap: space.sm, flexShrink: 0 }, style]}>{children}</View>;
function Ring({ style }: { style: ViewStyle }) {
  return <View pointerEvents="none" testID="feed-highlight" style={[under, { zIndex: 3, borderWidth: 2, borderColor: useKit().colors.raw.accent }, style]} />;
}
function OpenPress({ name, expanded, onPress, style }: { name: string; expanded: boolean; onPress(): void; style: ViewStyle }) {
  const { colors } = useKit();
  return <Press accessibilityLabel={name} {...a11yState({ expanded })} onPress={onPress}
    style={({ hovered, pressed }) => [under, { backgroundColor: pressed ? colors.fillHover : hovered ? withAlpha(colors.text, 0.03) : "transparent" }, style]}>{null}</Press>;
}
const threadName = (t: ReturnType<typeof useMessage>["t"], thread: FeedThread) => [t("research.feed.openThread"), t("research.feed.threadCount", { count: thread.hiddenCount }),
  ...(thread.hasBlocker ? [t("research.feed.tags.blocker")] : []), timeOf(thread.lastTimestamp)].filter(Boolean).join(", ");

function Bubble(props: RowProps) {
  const { message, context, expanded, highlighted, align = "left", grouped, inGroup } = props, { colors, compact } = useKit(), toast = useToast();
  const { t, sender, recipient, target, cites, blocker, archived, accepted, trouble, name, anchor } = useMessage(props);
  const right = align === "right", visual = context.visualOf(message.from), { navigation } = context, toggle = () => context.onToggleExpand(message.id);
  const copy = async () => {
    try { await copyText(message.body); toast.show(t("research.feed.copied"), { variant: "success" }); } catch (error) { toast.error(String(error)); }
  };
  const soft = withAlpha(colors.raw.accent, colors.dark ? 0.2 : 0.12), lit = withAlpha(colors.raw.accent, 0.03), action = (label: string, onPress: () => void, icon?: string) => <Button kind="plain" label={label} icon={icon} onPress={onPress} />;
  const avatar = !inGroup && <View pointerEvents="none" style={{ zIndex: 1, flexShrink: 0, alignSelf: "flex-end" }}><MemberAvatar visual={visual} size={AVATAR} showOrchestratorRing={false} /></View>;
  return <View style={{ position: "relative", flexDirection: "row", justifyContent: right ? "flex-end" : "flex-start", gap: space.sm, minWidth: 0, ...(!inGroup && { paddingHorizontal: compact ? space.lg : space.xl, marginTop: space.md }) }}>
    {/* The room beside an open message closes it too. For the keyboard and a screen reader the message itself is the control. */}
    {expanded && <Press accessible={false} aria-hidden tabIndex={-1} onPress={toggle} style={() => under}>{null}</Press>}
    {!right && avatar}
    <View style={{ position: "relative", zIndex: 1, flexShrink: 1, minWidth: 0, maxWidth: right ? "88%" : 760, ...(expanded && !right && { flexGrow: 1 }), borderRadius: radius.card, borderWidth: blocker ? 1 : hairline,
      borderColor: blocker ? colors.danger : withAlpha(colors.text, 0.1), backgroundColor: right ? soft : highlighted ? lit : colors.card, gap: space.xs, paddingVertical: space.sm, paddingHorizontal: space.md }}>
      <OpenPress name={name} expanded={expanded} onPress={toggle} style={{ borderRadius: radius.card }} />
      {(!grouped || expanded) && <View pointerEvents="none" style={{ ...line, zIndex: 1, flexWrap: "wrap", columnGap: space.xs }}>
        <View style={{ ...line, gap: space.xs, flexShrink: 1 }}>
          <Text style={{ ...type.smallStrong, flexShrink: 1, color: colors.text }}>{sender}</Text>
          {visual.isOrchestrator && <Icon name="Crown" size={12} color={colors.muted} />}
        </View>
        {recipient && <Text style={{ ...type.small, color: colors.muted }}>{recipient}</Text>}
      </View>}
      {cites && <Quote target={target} inferred={message.citeConfidence === "inferred"} context={context} onPress={() => context.onJumpToMessage(message.replyToId!)} />}
      {expanded ? <View style={{ zIndex: 2, minWidth: 0, gap: space.sm }}>
        {accepted && <Text style={{ ...type.small, color: colors.muted }}>{accepted}</Text>}
        <Markdown>{message.body}</Markdown>
        {!!message.details && <Text selectable style={{ ...type.small, color: colors.muted }}>{message.details}</Text>}
        <View style={{ flexDirection: "row", flexWrap: "wrap", marginHorizontal: -space.sm }}>
          {!context.inThreadView && message.threadId && context.onOpenThread && action(t("research.feed.openThread"), () => context.onOpenThread!(message.threadId!))}
          {action(t("research.feed.copy"), () => { void copy(); }, "Copy")}
          {navigation && <OpenChat message={message} context={context} open={agentId => navigation.openAgent({ agentId })} />}
        </View>
      </View> : <View pointerEvents="none" style={{ zIndex: 1, minWidth: 0 }}><Text style={{ ...type.body, color: colors.text }}>{message.summary}</Text></View>}
      <View pointerEvents="none" style={{ ...line, zIndex: 1, flexWrap: "wrap", columnGap: space.sm, rowGap: space.xs }}>
        {trouble && <Badge {...trouble} />}
        {message.tags.map(tag => <Badge key={tag} dot={false} label={t(`research.feed.tags.${tag}`)} tone={tag === "blocker" ? "danger" : "neutral"} />)}
        {message.fileCount > 0 && <Text style={{ ...type.small, color: colors.muted }}>{t("research.feed.fileCount", { count: message.fileCount })}</Text>}
        {archived && <Text style={{ ...type.small, color: colors.muted }}>{t("research.history.archived")}</Text>}
        <View style={{ ...line, gap: space.xs, marginLeft: "auto" }}>
          <Text style={{ ...type.small, color: colors.muted, fontVariant: ["tabular-nums"] }}>{[message.shortId, shortTime(message.timestamp)].filter(Boolean).join(" · ")}</Text>
          {(expanded || message.truncated) && <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={14} color={colors.muted} />}
        </View>
      </View>
      {anchor && <Press accessibilityLabel={threadName(t, anchor)} onPress={() => context.onOpenThread!(anchor.id)}
        style={({ hovered, pressed }) => ({ ...line, zIndex: 2, flexWrap: "wrap", alignContent: "center", columnGap: space.sm, minHeight: compact ? 44 : 36, marginHorizontal: -space.xs, paddingHorizontal: space.xs, borderRadius: radius.menuRow, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" })}>
        <Avatars ids={anchor.participants} visualOf={context.visualOf} />
        <Text style={{ ...type.smallStrong, color: colors.accent }}>{t("research.feed.threadCount", { count: anchor.hiddenCount })}</Text>
        {anchor.hasBlocker && <Badge dot={false} tone="danger" label={t("research.feed.tags.blocker")} />}
        <Text style={{ ...type.small, flexGrow: 1, flexShrink: 1, color: colors.muted }}>{timeOf(anchor.lastTimestamp)}</Text>
        <Icon name="ChevronRight" size={16} color={colors.muted} />
      </Press>}
      {highlighted && <Ring style={{ borderRadius: radius.card }} />}
    </View>
    {right && avatar}
  </View>;
}

/** Opens the chat of the sender or of the recipient. It asks which one only when they are two. */
function OpenChat({ message, context, open }: { message: FeedMessage; context: FeedRowContext; open(agentId: string): void }) {
  const { t } = useTranslation(messages), sender = message.fromAgentId, recipient = message.toAgentId ?? message.agentId, label = t("research.constellation.openChat");
  if (!sender || sender === recipient) return <Button kind="plain" label={label} onPress={() => open(recipient)} />;
  const entry = (id: string, member: string, agentId: string, detail: string): MenuEntry => ({ id, label: context.nameOf(member), detail, leading: <MemberAvatar visual={context.visualOf(member)} size={20} showOrchestratorRing={false} />, onPress: () => open(agentId) });
  return <MenuButton kind="plain" label={label} entries={[
    entry("sender", message.from, sender, t("research.history.from")), entry("recipient", message.toAgentId && message.to ? message.to : message.memberId, recipient, t("research.history.to")),
  ]} />;
}

export function Avatars({ ids, visualOf, size = 20 }: { ids: readonly string[]; visualOf(id: string): MemberVisual; size?: number }) {
  return <View style={{ ...line, flexShrink: 0, gap: space.line }}>{ids.slice(0, 3).map(id => <MemberAvatar key={id} visual={visualOf(id)} size={size} showOrchestratorRing={false} />)}</View>;
}

function Quote({ target, inferred, context, onPress }: { target?: FeedMessage; inferred: boolean; context: FeedRowContext; onPress(): void }) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const block: ViewStyle = { zIndex: 2, minWidth: 0, paddingVertical: space.xs, paddingHorizontal: space.sm, borderLeftWidth: 3, borderLeftColor: target ? context.visualOf(target.from).citeBar : colors.muted, borderRadius: space.xs };
  if (!target) return <View pointerEvents="none" style={[block, { backgroundColor: colors.fill }]}><Text style={{ ...type.small, color: colors.muted }}>{t("research.feed.citeMissing")}</Text></View>;
  const sender = context.nameOf(target.from);
  return <Press accessibilityLabel={t("research.feed.citeTooltip", { sender })} onPress={onPress} style={({ hovered, pressed }) => [block, { backgroundColor: pressed ? colors.fillHover : hovered ? withAlpha(colors.text, 0.08) : colors.fill }]}>
    <View style={{ ...line, gap: space.xs }}>
      <Text numberOfLines={1} style={{ ...type.smallStrong, flexShrink: 1, color: colors.text }}>{sender}</Text>
      {target.shortId && <Text style={{ ...type.small, flexShrink: 0, color: colors.muted }}>{target.shortId}</Text>}
      {inferred && <Text style={{ ...type.small, flexShrink: 0, color: colors.muted }}>· {t("research.feed.inferredCite")}</Text>}
    </View>
    <Text numberOfLines={1} style={{ ...type.small, color: colors.muted }}>{target.summary}</Text>
  </Press>;
}
