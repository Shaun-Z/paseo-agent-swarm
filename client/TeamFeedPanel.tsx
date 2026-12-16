import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Animated, Platform, ScrollView, Text, View } from "react-native";
import { z } from "zod";
import { withAlpha } from "../shared/color";
import { groupFeedRows } from "../shared/feed-layout";
import { buildMemberVisuals } from "../shared/member-identity";
import { researchFeedRpc, type researchReadRpc } from "../shared/research-rpc";
import { namesDefinition } from "../shared/swarm-paths";
import { buildTeamFeedView, mergeTeamMessages, type FeedMessage, type FeedThread } from "../shared/team-feed";
import { inOverviewWindow, isDirectedMessage, OverviewRangeSchema, type OverviewRange, type overviewWindow } from "../shared/team-overview";
import { USER_PARTICIPANT } from "../shared/team-history";
import { FeedMessageRow, type FeedRowContext } from "./feed/FeedMessageRow";
import { FeedNotices } from "./feed/FeedNotices";
import { FeedThreads, ThreadHeader } from "./feed/FeedThreads";
import { type ActiveFilter, FeedToolbar } from "./feed/FeedToolbar";
import { dayLabel } from "./feed/format";
import { StickyAvatarRail } from "./feed/StickyAvatarRail";
import { messages } from "./i18n";
import { Button } from "./kit/controls";
import { EmptyState, Notice } from "./kit/layout";
import { Press } from "./kit/Press";
import { hairline, radius, space, type, useKit } from "./kit/theme";
import { useProviderIcons } from "./MemberAvatar";
import type { TeamHistorySource, useTeamHistory } from "./useTeamHistory";
import { bindFeedJump, feedArrivalId, matchesFeedJump, observeFeedArrivals, type FeedArrivals, type FeedJump, type FeedLayoutGeneration } from "./team-feed-state";

export const FeedTabStateSchema = z.object({
  mode: z.enum(["channel", "threads", "all"]).catch("channel"),
  density: z.enum(["compact", "normal"]).catch("normal"),
  showOrchestratorReplies: z.boolean().catch(true),
  showAllReplies: z.boolean().catch(false),
  showEvents: z.boolean().catch(false),
  timeRange: OverviewRangeSchema.default("24h").catch("24h"),
});

export type FeedTabState = z.infer<typeof FeedTabStateSchema>;
export type OverviewFeedFilter = { timeRange: OverviewRange } & (
  | { kind: "pair"; from: string; to: string }
  | { kind: "member"; memberId: string }
);

export const DEFAULT_FEED_STATE: FeedTabState = {
  mode: "channel",
  density: "normal",
  showOrchestratorReplies: true,
  showAllReplies: false,
  showEvents: false,
  timeRange: "24h",
};

type FeedTeam = NonNullable<RpcOutput<typeof researchReadRpc>["team"]>;

export function useTeamFeedMessages(
  workspaceId: string,
  team: FeedTeam | null,
  historySources: readonly TeamHistorySource[],
  pages: ReturnType<typeof useTeamHistory>["pages"],
) {
  const { t } = useTranslation(messages);
  const paseo = usePaseo();
  const readFeed = useRpc(researchFeedRpc);
  const teamId = team?.id;
  const orchestratorMemberId = team?.orchestratorMemberId;

  const ledger = useQuery({
    queryKey: ["research-feed", workspaceId],
    queryFn: () => readFeed({ workspaceId }),
    enabled: !!teamId,
    refetchInterval: 5000,
  });

  useEffect(() => {
    if (!teamId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = paseo.agents.subscribe(() => {
      if (!timer) timer = setTimeout(() => { timer = undefined; void ledger.refetch(); }, 900);
    });
    return () => { off(); if (timer) clearTimeout(timer); };
  }, [paseo, teamId, workspaceId, ledger.refetch]);

  const ledgerData = ledger.data?.teamId === teamId ? ledger.data : undefined;
  const identities = useMemo(() => new Map(historySources.map(({ agentId, memberId }) => [agentId, memberId])), [historySources]);
  const merged = useMemo(() => {
    if (!orchestratorMemberId) return null;
    return mergeTeamMessages({
      pages,
      structured: ledgerData?.messages ?? [],
      events: ledgerData?.events?.map(event => {
        const summary = event.kind === "generated-member-refused"
          ? [t("spawn.refused", { member: event.memberId }), ...event.reasons.map(reason => t(`spawn.${reason}Reason`))].join(" · ")
          : event.kind === "member-unavailable" ? t("outage.cannotWork", { member: event.memberId, reason: t(`outage.reason.${event.reason}`) })
          : event.kind === "member-continued" ? t(event.unconfirmed ? "outage.continuedUnconfirmed" : "outage.continued",
            { member: event.memberId, attempt: event.attempt, reason: t(`outage.reason.${event.reason}`) })
          : event.kind === "member-available" ? t("outage.worksAgain", { member: event.memberId })
          : event.kind === "member-moved" ? [t(event.to === "primary" ? "backup.returned" : event.automatic ? "backup.movedAutomatic" : "backup.moved", { member: event.memberId }),
            ...(event.reason ? [t(`outage.reason.${event.reason}`)] : []),
            ...(event.percentLeft !== undefined ? [t("backup.quotaLeft", { percent: event.percentLeft }) + (event.window ? ` (${event.window})` : "")] : []), ...(event.unhandled ? [t("backup.unhandled", { count: event.unhandled })] : [])].join(" · ")
          : event.kind === "backup-not-used" ? event.changed ? t("backup.notUsedChanged", { member: event.memberId }) : event.reason
            ? t("backup.notUsed", { member: event.memberId, reason: t(`outage.reason.${event.reason}`) })
            : t("backup.notUsedLow", { member: event.memberId, percent: event.percentLeft ?? 0 })
          : t(event.kind === "generated-member-ended" ? "spawn.ended" : event.kind === "generated-member-terminated" ? "spawn.terminated"
            : event.kind === "generated-member-restored" ? "spawn.restored" : "spawn.spawned", { member: event.memberId });
        return {
          id: event.eventId, kind: "event",
          // Nobody knows who ended a member under the kernel, so that entry names only the member.
          from: event.kind === "generated-member-ended" || event.kind === "member-unavailable" || event.kind === "member-available" || event.kind === "member-continued" || event.kind === "member-moved" || event.kind === "backup-not-used" ? event.memberId : event.byMemberId ?? USER_PARTICIPANT,
          agentId: event.agentId, memberId: event.memberId, timestamp: Date.parse(event.at), sequence: 0,
          summary, body: summary, truncated: false, tags: [], fileCount: 0, structured: true,
        };
      }),
      identities,
      orchestratorMemberId,
    });
  }, [orchestratorMemberId, pages, ledgerData?.messages, ledgerData?.events, identities, t]);

  return { merged, kernel: ledgerData?.kernel, loading: ledger.isLoading, updatedAt: Math.max(ledger.dataUpdatedAt, ledger.errorUpdatedAt) };
}

function dayKeyOf(timestamp: number | null): string {
  if (timestamp === null) return "";
  const d = new Date(timestamp);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function TeamFeedPanel({
  workspaceId,
  navigation,
  data,
  history,
  team,
  source,
  filterWindow,
  feedState,
  onFeedStateChange,
  overviewFilter,
  onClearOverviewFilter,
  onClearOverviewRange,
  openConfiguration,
}: Pick<PluginWorkspacePanelProps, "workspaceId" | "navigation"> & {
  data: RpcOutput<typeof researchReadRpc>;
  history: ReturnType<typeof useTeamHistory>;
  team: FeedTeam;
  source: ReturnType<typeof useTeamFeedMessages>;
  filterWindow: ReturnType<typeof overviewWindow>;
  feedState: FeedTabState;
  onFeedStateChange: (next: FeedTabState) => void;
  overviewFilter: OverviewFeedFilter | null;
  onClearOverviewFilter: () => void;
  onClearOverviewRange: () => void;
  openConfiguration?(): void;
}) {
  const { t, locale } = useTranslation(messages);
  const { colors, compact } = useKit();
  const tabState = feedState;
  const setTabState = onFeedStateChange;
  const directionFilter = overviewFilter?.kind === "pair" ? overviewFilter : null;
  const overviewMember = overviewFilter?.kind === "member" ? overviewFilter.memberId : null;

  const activeIds = useMemo(
    () => new Set(data.members.flatMap(member => (member.agentId ? [member.agentId] : []))),
    [data.members],
  );

  const [panelWidth, setPanelWidth] = useState(0);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(new Set());
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [memberFilter, setMemberFilter] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(40);
  const [unreadCount, setUnreadCount] = useState(0);
  const [atEnd, setAtEnd] = useState(true);

  const scrollRef = useRef<ScrollView>(null);
  const threadScrollRef = useRef<ScrollView>(null);
  const mainScrollYRef = useRef(new Animated.Value(0));
  const threadScrollYRef = useRef(new Animated.Value(0));
  const [mainViewportHeight, setMainViewportHeight] = useState(0);
  const [threadViewportHeight, setThreadViewportHeight] = useState(0);
  const offsetsRef = useRef<Map<string, number>>(new Map());
  const threadOffsetsRef = useRef<Map<string, number>>(new Map());
  const mainGroupRectsRef = useRef<Map<string, { y: number; height: number }>>(new Map());
  const threadGroupRectsRef = useRef<Map<string, { y: number; height: number }>>(new Map());
  const mainItemOffsetRef = useRef<Map<string, { groupId: string; y: number }>>(new Map());
  const threadItemOffsetRef = useRef<Map<string, { groupId: string; y: number }>>(new Map());
  const [mainGroupLayouts, setMainGroupLayouts] = useState<Record<string, { y: number; height: number }>>({});
  const [threadGroupLayouts, setThreadGroupLayouts] = useState<Record<string, { y: number; height: number }>>({});
  const stickToBottomRef = useRef(true);
  const arrivalsRef = useRef<FeedArrivals | undefined>(undefined);
  const pendingJumpRef = useRef<FeedJump | null>(null);
  const jumpTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const viewportHeightRef = useRef(0);
  const contentHeightRef = useRef(0);
  const scrollOffsetRef = useRef(0);
  // Only for the button that leads to the end. Whether the list stays there is decided by `stickToBottomRef`.
  const showEnd = () => setAtEnd(stickToBottomRef.current || viewportHeightRef.current + scrollOffsetRef.current >= contentHeightRef.current - 48);

  const feed = useMemo(() => {
    if (!team || !source.merged) return null;
    return buildTeamFeedView(source.merged, team.orchestratorMemberId, {
      showOrchestratorReplies: tabState.showOrchestratorReplies,
      showAllReplies: tabState.showAllReplies,
      showEvents: tabState.showEvents,
    });
  }, [source.merged, team?.orchestratorMemberId, tabState.showOrchestratorReplies, tabState.showAllReplies, tabState.showEvents]);

  const memberNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of team?.members ?? []) map.set(member.id, member.name ?? member.id);
    map.set(USER_PARTICIPANT, t("research.history.user"));
    return map;
  }, [team?.members, t]);

  const nameOf = (id: string) => {
    if (memberNames.has(id)) return memberNames.get(id)!;
    if (id.startsWith("$agent:")) return t("research.history.externalAgent");
    return id;
  };

  const providerIcons = useProviderIcons();
  const liveProviders = useMemo(() => {
    const map = new Map<string, string>();
    for (const state of data?.members ?? []) {
      if (state.sessionSettings?.provider) map.set(state.id, state.sessionSettings.provider);
    }
    return map;
  }, [data?.members]);

  const visuals = useMemo(() => buildMemberVisuals({
    members: (team?.members ?? []).map(member => ({
      ...member,
      provider: liveProviders.get(member.id) ?? member.launchSnapshot.provider,
    })),
    orchestratorMemberId: team?.orchestratorMemberId ?? "",
    colors: colors.raw,
    providerIcons,
  }), [team?.members, team?.orchestratorMemberId, colors, liveProviders, providerIcons]);

  const orderedMembers = useMemo(() => {
    if (!team) return [];
    const lead = team.members.find(member => member.id === team.orchestratorMemberId);
    const others = team.members.filter(member => member.id !== team.orchestratorMemberId);
    return lead ? [lead, ...others] : others;
  }, [team]);

  const normalizedQuery = search.trim().toLowerCase();
  const matchesFilter = (msg: FeedMessage) => {
    if (overviewFilter && (!isDirectedMessage(msg) || !inOverviewWindow(msg.timestamp, filterWindow))) return false;
    if (directionFilter && (msg.from !== directionFilter.from || msg.to !== directionFilter.to)) return false;
    if (overviewMember && msg.from !== overviewMember && msg.to !== overviewMember) return false;
    if (memberFilter && msg.from !== memberFilter && msg.to !== memberFilter && msg.memberId !== memberFilter) return false;
    if (!normalizedQuery) return true;
    return [msg.shortId ?? "", msg.summary, msg.body, nameOf(msg.from), msg.to ? nameOf(msg.to) : "", msg.threadId ?? ""]
      .join("\n")
      .toLowerCase()
      .includes(normalizedQuery);
  };

  const rawItems = useMemo(() => {
    if (!feed) return [];
    const base = tabState.mode === "channel"
      ? feed.mainItems
      : feed.allItems.map(message => ({ message, threadAnchor: undefined }));
    return base.filter(entry => matchesFilter(entry.message));
  }, [feed, tabState.mode, overviewFilter, filterWindow, memberFilter, normalizedQuery]);

  const visibleItems = useMemo(() => {
    if (rawItems.length <= visibleCount) return rawItems;
    return rawItems.slice(rawItems.length - visibleCount);
  }, [rawItems, visibleCount]);

  const hiddenEarlierCount = Math.max(0, rawItems.length - visibleItems.length);
  const feedScope = JSON.stringify([workspaceId, team?.id]);
  const viewKeyFor = (mode: FeedTabState["mode"], thread: string | null) => JSON.stringify([
    feedScope, mode, thread, panelWidth >= 840, tabState.density, tabState.showOrchestratorReplies,
    tabState.showAllReplies, tabState.showEvents, normalizedQuery, memberFilter, directionFilter?.from, directionFilter?.to,
    overviewMember, overviewFilter?.timeRange,
  ]);
  const viewKey = viewKeyFor(tabState.mode, activeThreadId);
  const generation = useMemo<FeedLayoutGeneration>(() => ({ key: viewKey }), [viewKey]);
  const activeGeneration = useRef<FeedLayoutGeneration | null>(null);

  useLayoutEffect(() => {
    activeGeneration.current = generation;
    pendingJumpRef.current = bindFeedJump(pendingJumpRef.current, generation);
    offsetsRef.current.clear();
    threadOffsetsRef.current.clear();
    mainGroupRectsRef.current.clear();
    threadGroupRectsRef.current.clear();
    mainItemOffsetRef.current.clear();
    threadItemOffsetRef.current.clear();
    setMainGroupLayouts({});
    setThreadGroupLayouts({});
    return () => {
      activeGeneration.current = null;
      if (jumpTimerRef.current) clearTimeout(jumpTimerRef.current);
    };
  }, [generation]);

  useEffect(() => {
    const previous = arrivalsRef.current;
    const { next, appended } = observeFeedArrivals(previous, feedScope, (feed?.orderedMessages ?? []).map(feedArrivalId), new Set(rawItems.map(entry => feedArrivalId(entry.message))));
    arrivalsRef.current = next;
    if (previous?.scope !== feedScope || stickToBottomRef.current) setUnreadCount(0);
    else if (appended > 0) setUnreadCount(count => count + appended);
  }, [feed, feedScope, rawItems]);

  useEffect(() => () => { if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current); }, []);
  useEffect(() => {
    setActiveThreadId(null);
    setUnreadCount(0);
    setVisibleCount(40);
    mainScrollYRef.current.setValue(0);
    threadScrollYRef.current.setValue(0);
    contentHeightRef.current = 0;
    stickToBottomRef.current = true;
  }, [workspaceId]);

  useEffect(() => {
    if (!overviewFilter) return;
    setMemberFilter(null);
    setActiveThreadId(null);
  }, [overviewMember, directionFilter?.from, directionFilter?.to]);

  useEffect(() => {
    threadScrollYRef.current.setValue(0);
  }, [activeThreadId]);

  const flashHighlight = (id: string) => {
    setHighlightedId(id);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => setHighlightedId(current => (current === id ? null : current)), 2400);
  };

  const scrollToOffset = (targetScroll: ScrollView | null, y: number, thread: boolean) => {
    if (!thread) stickToBottomRef.current = false;
    targetScroll?.scrollTo({ y: Math.max(0, y - 16), animated: true });
  };

  const jumpToMessage = (targetId: string) => {
    if (!feed) return;
    const targetMsg = feed.byId.get(targetId);
    if (!targetMsg || (overviewFilter && !matchesFilter(targetMsg))) return;
    if (jumpTimerRef.current) clearTimeout(jumpTimerRef.current);
    pendingJumpRef.current = null;
    const queueJump = (thread: boolean, destination = viewKey) => {
      pendingJumpRef.current = { id: targetId, viewKey: destination, thread, generation: destination === viewKey ? generation : null };
    };

    const wide = panelWidth >= 840;
    const inActiveThread = activeThreadId && feed.threadById.get(activeThreadId)?.messageIds.includes(targetId);
    if (inActiveThread) {
      const y = threadOffsetsRef.current.get(targetId);
      if (y !== undefined) {
        scrollToOffset(threadScrollRef.current, y, true);
        flashHighlight(targetId);
      } else {
        queueJump(true);
      }
      return;
    }

    const idxInRaw = rawItems.findIndex(entry => entry.message.id === targetId);
    if (idxInRaw >= 0 && tabState.mode !== "threads" && (!activeThreadId || wide)) {
      const needed = rawItems.length - idxInRaw;
      if (needed > visibleCount) {
        queueJump(false);
        setVisibleCount(needed + 10);
        return;
      }
      const y = offsetsRef.current.get(targetId);
      if (y !== undefined) {
        scrollToOffset(scrollRef.current, y, false);
        flashHighlight(targetId);
      } else {
        queueJump(false);
      }
      return;
    }

    // Target is hidden inside a collapsed thread or different mode.
    if (targetMsg.threadId && feed.threadById.has(targetMsg.threadId)) {
      queueJump(true, viewKeyFor(tabState.mode, targetMsg.threadId));
      setActiveThreadId(targetMsg.threadId);
      return;
    }

    if (!feed.allItems.includes(targetMsg) || !matchesFilter(targetMsg)) return;
    queueJump(false, viewKeyFor("all", null));
    setActiveThreadId(null);
    setTabState({ ...tabState, mode: "all" });
  };

  const jumpToBottom = () => {
    if (jumpTimerRef.current) clearTimeout(jumpTimerRef.current);
    pendingJumpRef.current = null;
    stickToBottomRef.current = true;
    setUnreadCount(0);
    scrollRef.current?.scrollToEnd({ animated: true });
  };

  const toggleExpand = (id: string) => {
    setExpandedIds(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const commitMessageOffset = (id: string, absoluteY: number, isThreadList: boolean) => {
    if (generation !== activeGeneration.current) return;
    const map = isThreadList ? threadOffsetsRef.current : offsetsRef.current;
    map.set(id, absoluteY);
    if (matchesFeedJump(pendingJumpRef.current, id, isThreadList, generation, activeGeneration.current)) {
      pendingJumpRef.current = null;
      jumpTimerRef.current = setTimeout(() => {
        if (generation !== activeGeneration.current) return;
        const targetScroll = isThreadList ? threadScrollRef.current : scrollRef.current;
        scrollToOffset(targetScroll, absoluteY, isThreadList);
        flashHighlight(id);
      }, 20);
    }
  };

  const handleRowLayout = (id: string, y: number, isThreadList: boolean) => {
    commitMessageOffset(id, y, isThreadList);
  };

  const handleGroupLayout = (
    groupId: string,
    itemIds: readonly string[],
    y: number,
    height: number,
    isThreadList: boolean,
  ) => {
    if (generation !== activeGeneration.current) return;
    const rectMap = isThreadList ? threadGroupRectsRef.current : mainGroupRectsRef.current;
    rectMap.set(groupId, { y, height });
    const itemMap = isThreadList ? threadItemOffsetRef.current : mainItemOffsetRef.current;
    for (const id of itemIds) {
      const entry = itemMap.get(id);
      if (entry && entry.groupId === groupId) {
        commitMessageOffset(id, y + entry.y, isThreadList);
      }
    }
    if (Platform.OS !== "web") {
      const setter = isThreadList ? setThreadGroupLayouts : setMainGroupLayouts;
      setter(prev => {
        const existing = prev[groupId];
        if (existing && existing.y === y && existing.height === height) return prev;
        return { ...prev, [groupId]: { y, height } };
      });
    }
  };

  const handleGroupItemLayout = (groupId: string, messageId: string, y: number, isThreadList: boolean) => {
    if (generation !== activeGeneration.current) return;
    const itemMap = isThreadList ? threadItemOffsetRef.current : mainItemOffsetRef.current;
    itemMap.set(messageId, { groupId, y });
    const rect = (isThreadList ? threadGroupRectsRef.current : mainGroupRectsRef.current).get(groupId);
    if (rect) {
      commitMessageOffset(messageId, rect.y + y, isThreadList);
    }
  };

  const openThread = (id: string) => {
    setActiveThreadId(id);
    threadOffsetsRef.current.clear();
  };
  // The rows get the same functions as long as what they show is the same, so that opening one message does not draw all others again.
  const latest = useRef({ matchesFilter, nameOf, toggleExpand, jumpToMessage, openThread });
  latest.current = { matchesFilter, nameOf, toggleExpand, jumpToMessage, openThread };
  const roomy = panelWidth >= 600;
  const rowContexts = useMemo(() => {
    const context = (inThreadView: boolean): FeedRowContext => ({
      byId: feed?.byId ?? new Map(), canCite: overviewFilter ? message => latest.current.matchesFilter(message) : undefined,
      nameOf: id => latest.current.nameOf(id), visualOf: id => visuals.get(id, latest.current.nameOf(id)), activeIds, navigation, wide: roomy && !inThreadView, inThreadView,
      onToggleExpand: id => latest.current.toggleExpand(id), onJumpToMessage: id => latest.current.jumpToMessage(id), onOpenThread: id => latest.current.openThread(id),
    });
    return { list: context(false), thread: context(true) };
  }, [feed, visuals, memberNames, activeIds, navigation, roomy, overviewFilter, filterWindow, memberFilter, normalizedQuery]);

  const broken = !team && namesDefinition(data.errors);
  if (!team || !feed) return <View style={{ padding: compact ? space.lg : space.xl, gap: space.sm }}>
    {data.errors.map(error => <Notice key={error} tone="danger" text={error} />)}
    <EmptyState title={t(broken ? "overview.brokenFile" : "feedTitle")} text={t(broken ? "overview.brokenFileHint" : "research.feed.noTeam")}
      action={openConfiguration && <Button kind="primary" label={broken ? t("research.ui.openConfiguration") : t("research.setup.createConfiguration")} onPress={openConfiguration} />} />
  </View>;

  const wide = panelWidth >= 840;
  const activeThread = activeThreadId ? feed.threadById.get(activeThreadId) ?? null : null;
  const showThreadOnly = !wide && activeThread !== null;
  const filtered = !!normalizedQuery || memberFilter !== null || overviewFilter !== null;
  const clearFilters = () => {
    setSearch("");
    setMemberFilter(null);
    onClearOverviewFilter();
  };
  /** Says why there is nothing: it loads, the filters hide it, the View menu hides it, or there is none. */
  const emptyState = (none: string) => {
    const loading = (history.loading || source.loading) && !feed.allItems.length;
    const hidden = !loading && !filtered && !feed.allItems.length && feed.orderedMessages.length > 0;
    return <View accessibilityLiveRegion="polite" style={{ alignItems: "center", gap: space.md, paddingVertical: space.xxl, paddingHorizontal: space.lg }}>
      <Text style={{ ...type.body, color: colors.muted, textAlign: "center" }}>{loading ? t("research.history.loading") : filtered ? t("research.feed.feedEmpty") : hidden ? t("research.feed.hiddenByView") : none}</Text>
      {!loading && filtered && <Button label={t("research.feed.clearFilters")} onPress={clearFilters} />}
    </View>;
  };

  const renderMessageList = (
    items: { message: FeedMessage; threadAnchor?: FeedThread }[],
    options: { isThreadList: boolean; showEarlier: boolean },
  ) => {
    const { isThreadList } = options;
    const scrollerRef = isThreadList ? threadScrollRef : scrollRef;
    const activeScrollY = isThreadList ? threadScrollYRef.current : mainScrollYRef.current;
    const activeGroupLayouts = isThreadList ? threadGroupLayouts : mainGroupLayouts;
    const context = isThreadList ? rowContexts.thread : rowContexts.list;
    const row = ({ message, threadAnchor }: { message: FeedMessage; threadAnchor?: FeedThread }, extra?: Pick<Parameters<typeof FeedMessageRow>[0], "align" | "grouped" | "inGroup">) => (
      <FeedMessageRow message={message} threadAnchor={threadAnchor} context={context} density={tabState.density}
        expanded={expandedIds.has(message.id)} highlighted={highlightedId === message.id} {...extra} />
    );
    const alone = (entry: { message: FeedMessage; threadAnchor?: FeedThread }, align: "left" | "right") => (
      <View key={entry.message.id} onLayout={event => handleRowLayout(entry.message.id, event.nativeEvent.layout.y, isThreadList)} style={{ minWidth: 0 }}>
        {row(entry, { align })}
      </View>
    );
    const groups = groupFeedRows(items, dayKeyOf), today = new Date();
    const news = unreadCount > 0 ? t("research.feed.jumpToLatest", { count: unreadCount }) : undefined;

    return (
      <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
        <ScrollView
          ref={scrollerRef}
          style={{ flex: 1, minHeight: 0 }}
          contentContainerStyle={{ paddingBottom: space.lg }}
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={(_, h) => {
            if (generation !== activeGeneration.current) return;
            if (!isThreadList) {
              const changed = Math.abs(h - contentHeightRef.current) > 1;
              contentHeightRef.current = h;
              if (changed && stickToBottomRef.current && !pendingJumpRef.current) {
                scrollerRef.current?.scrollToEnd({ animated: false });
                mainScrollYRef.current.setValue(Math.max(0, h - viewportHeightRef.current));
              }
              showEnd();
            }
          }}
          onLayout={event => {
            if (generation !== activeGeneration.current) return;
            const height = event.nativeEvent.layout.height;
            if (isThreadList) {
              setThreadViewportHeight(current => (current === height ? current : height));
            } else {
              viewportHeightRef.current = height;
              setMainViewportHeight(current => (current === height ? current : height));
              showEnd();
            }
          }}
          onScroll={event => {
            if (generation !== activeGeneration.current) return;
            const { layoutMeasurement, contentOffset, contentSize } = event.nativeEvent;
            activeScrollY.setValue(contentOffset.y);
            if (isThreadList) return;
            const atBottom = layoutMeasurement.height + contentOffset.y >= contentSize.height - 48;
            stickToBottomRef.current = atBottom;
            scrollOffsetRef.current = contentOffset.y;
            setAtEnd(atBottom);
            if (atBottom) setUnreadCount(0);
          }}
          scrollEventThrottle={16}
        >
          <Fragment key={viewKey}>
          {options.showEarlier && hiddenEarlierCount > 0 ? (
            <View style={{ alignItems: "center" }}><Button kind="plain" label={t("research.feed.loadEarlier", { count: Math.min(30, hiddenEarlierCount) })} onPress={() => {
              stickToBottomRef.current = false;
              setVisibleCount(count => count + 30);
            }} /></View>
          ) : null}

          {!groups.length && emptyState(t("research.feed.noMessages"))}

          {groups.map(group => {
            const day = group.showDay && <Text accessibilityRole="header" style={{ ...type.smallStrong, color: colors.muted, textAlign: "center", paddingTop: space.md, paddingBottom: tabState.density === "compact" ? space.xs : 0 }}>
              {dayLabel(group.day, today, { today: t("research.feed.today"), yesterday: t("research.feed.yesterday") }, locale)}
            </Text>;
            if (tabState.density === "compact") return <Fragment key={group.id}>{day}{group.items.map(entry => alone(entry, group.align))}</Fragment>;
            if (group.align === "right") return <Fragment key={group.id}>{day}{alone(group.items[0]!, "right")}</Fragment>;

            const singleExpanded = group.items.length === 1 && expandedIds.has(group.items[0]!.message.id);
            const groupRect = activeGroupLayouts[group.id] ?? { y: 0, height: 0 };
            return (
              <Fragment key={group.id}>
                {day}
                <View
                  onLayout={event => {
                    const { y, height } = event.nativeEvent.layout;
                    handleGroupLayout(group.id, group.items.map(item => item.message.id), y, height, isThreadList);
                  }}
                  style={{ position: "relative", flexDirection: "row", alignItems: "stretch", paddingHorizontal: compact ? space.lg : space.xl, marginTop: space.md, minWidth: 0 }}
                >
                  <StickyAvatarRail visual={visuals.get(group.senderId, nameOf(group.senderId))} scrollY={activeScrollY}
                    viewportHeight={isThreadList ? threadViewportHeight : mainViewportHeight} groupTop={groupRect.y} groupHeight={groupRect.height} pointerEvents={singleExpanded ? "none" : undefined} />
                  <View style={{ position: "relative", flex: 1, minWidth: 0, gap: space.xs }}>
                    {group.items.map(entry => (
                      <View key={entry.message.id} onLayout={event => handleGroupItemLayout(group.id, entry.message.id, event.nativeEvent.layout.y, isThreadList)} style={{ minWidth: 0 }}>
                        {row(entry, { grouped: entry.grouped, inGroup: true })}
                      </View>
                    ))}
                  </View>
                </View>
              </Fragment>
            );
          })}
          </Fragment>
        </ScrollView>

        {!isThreadList && items.length > 0 && (!atEnd || news) && <Press accessibilityLabel={news ?? t("research.feed.jumpBottom")} onPress={jumpToBottom}
          style={({ hovered, pressed }) => ({ position: "absolute", right: compact ? space.lg : space.xl, bottom: space.lg, minWidth: 44, height: 44, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm,
            paddingHorizontal: news ? space.lg : 0, borderRadius: radius.round, borderWidth: hairline, borderColor: withAlpha(colors.text, 0.16), backgroundColor: news ? colors.primary.ground : hovered || pressed ? colors.raw.surface2 : colors.raw.surface0,
            boxShadow: `0px 4px 12px ${withAlpha(colors.dark ? colors.raw.surface0 : colors.text, colors.dark ? 0.6 : 0.16)}` })}>
          {news && <Text style={{ ...type.strong, color: colors.primary.text }}>{news}</Text>}
          <Icon name="ArrowDown" size={18} color={news ? colors.primary.text : colors.text} />
        </Press>}
      </View>
    );
  };

  const renderThreadView = (thread: FeedThread) => {
    const threadMessages = thread.messageIds
      .map(id => feed.byId.get(id))
      .filter((m): m is FeedMessage => !!m && (!overviewFilter || matchesFilter(m)))
      .map(message => ({ message }));
    return (
      <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
        <ThreadHeader title={thread.title} count={threadMessages.length} beside={wide} onClose={() => setActiveThreadId(null)} />
        {renderMessageList(threadMessages, { isThreadList: true, showEarlier: false })}
      </View>
    );
  };

  const renderThreadsIndex = () => {
    const filteredThreads = feed.threads.filter(thread => {
      if (memberFilter && !thread.participants.includes(memberFilter)) return false;
      if (overviewFilter && !thread.messageIds.some(id => {
        const message = feed.byId.get(id);
        return message && matchesFilter(message);
      })) return false;
      if (!normalizedQuery) return true;
      return thread.title.toLowerCase().includes(normalizedQuery)
        || thread.id.toLowerCase().includes(normalizedQuery)
        || thread.messageIds.some(id => {
          const msg = feed.byId.get(id);
          return msg ? `${msg.summary}\n${msg.body}`.toLowerCase().includes(normalizedQuery) : false;
        });
    });
    return <FeedThreads threads={[...filteredThreads].reverse()} selected={activeThreadId} nameOf={nameOf} visualOf={id => visuals.get(id, nameOf(id))} onOpen={openThread} empty={emptyState(t("research.feed.threadEmpty"))} />;
  };

  const range = overviewFilter && filterWindow ? t(`research.messageRange.${overviewFilter.timeRange}`) : undefined;
  const pair = directionFilter && t("overview.fromTo", { from: nameOf(directionFilter.from), to: nameOf(directionFilter.to) });
  const active: ActiveFilter[] = [
    ...(pair ? [{ id: "pair", label: pair, name: t("research.feed.clearFilter", { filter: pair }), clear: onClearOverviewFilter }] : []),
    ...(range ? [{ id: "range", label: t("research.feed.lastRange", { range }), name: t("research.messageRange.clear", { range }), clear: onClearOverviewRange }] : []),
  ];

  return (
    <View onLayout={event => setPanelWidth(Math.round(event.nativeEvent.layout.width))} style={{ flex: 1, minHeight: 0 }}>
      <FeedToolbar state={tabState} setState={setTabState} mode={showThreadOnly ? undefined : tabState.mode} setMode={mode => { setActiveThreadId(null); setTabState({ ...tabState, mode }); }}
        threads={feed.threads.length} all={overviewFilter ? feed.allItems.filter(matchesFilter).length : feed.allItems.length} search={search} setSearch={setSearch}
        members={orderedMembers.map(({ id, name }) => ({ id, name: name ?? id, visual: visuals.get(id, name ?? id) }))} member={overviewMember ?? (directionFilter ? null : memberFilter)}
        setMember={id => { onClearOverviewFilter(); setMemberFilter(id); }} active={active} wide={panelWidth >= 720 || (panelWidth === 0 && !compact)} />
      <View style={{ flex: 1, minHeight: 0 }}>
        <FeedNotices kernel={source.kernel} errors={data.errors} history={history} nameOf={nameOf} />
        <View style={{ flex: 1, minHeight: 0, flexDirection: wide ? "row" : "column" }}>
          {showThreadOnly ? renderThreadView(activeThread!) : <>
            <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
              {tabState.mode === "threads"
                ? renderThreadsIndex()
                : renderMessageList(visibleItems, { isThreadList: false, showEarlier: true })}
            </View>
            {wide && activeThread && <View style={{ width: Math.min(420, Math.floor(panelWidth * 0.45)), minHeight: 0, borderLeftWidth: hairline, borderColor: withAlpha(colors.text, 0.1) }}>
              {renderThreadView(activeThread)}
            </View>}
          </>}
        </View>
      </View>
    </View>
  );
}
