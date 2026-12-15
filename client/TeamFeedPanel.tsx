import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Animated, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { z } from "zod";
import { withAlpha } from "../shared/color";
import { groupFeedRows, STICKY_AVATAR_BOTTOM_INSET } from "../shared/feed-layout";
import { buildMemberVisuals } from "../shared/member-identity";
import { researchFeedRpc, type researchReadRpc } from "../shared/research-rpc";
import { buildTeamFeedView, mergeTeamMessages, type FeedMessage, type FeedThread } from "../shared/team-feed";
import { inOverviewWindow, isDirectedMessage, OverviewRangeSchema, type OverviewRange, type overviewWindow } from "../shared/team-overview";
import { USER_PARTICIPANT } from "../shared/team-history";
import { FeedMessageRow, formatShortTime } from "./FeedMessageRow";
import { messages } from "./i18n";
import { KernelNotice } from "./KernelNotice";
import { StickyAvatarRail, useProviderIcons } from "./MemberAvatar";
import type { TeamHistorySource, useTeamHistory } from "./useTeamHistory";
import { TeamHistoryStatus } from "./TeamHistoryStatus";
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
  theme,
  layout,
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
}: Pick<PluginWorkspacePanelProps, "workspaceId" | "theme" | "layout" | "navigation"> & {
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
  const { t } = useTranslation(messages);
  const c = theme.colors;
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
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [visibleCount, setVisibleCount] = useState(40);
  const [unreadCount, setUnreadCount] = useState(0);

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
    colors: c,
    providerIcons,
  }), [team?.members, team?.orchestratorMemberId, c, liveProviders, providerIcons]);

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

  if (!team || !feed) {
    return (
      <View style={{ flex: 1, backgroundColor: c.surface0, padding: layout.compact ? 16 : 24, gap: 12 }}>
        <Text style={{ color: c.foreground, fontSize: 16, fontWeight: "700" }}>{t("feedTitle")}</Text>
        {(data?.errors ?? []).map(err => (
          <Text key={err} style={{ color: c.statusDanger, fontSize: 12 }}>{err}</Text>
        ))}
        <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>{t("research.feed.noTeam")}</Text>
        {openConfiguration ? (
          <Pressable
            accessibilityRole="button"
            onPress={openConfiguration}
            style={{ alignSelf: "flex-start", paddingHorizontal: 12, paddingVertical: 8, borderRadius: 7, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}
          >
            <Text style={{ color: c.accent, fontSize: 12, fontWeight: "600" }}>{t("research.create")}</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  const wide = panelWidth >= 840;
  const activeThread = activeThreadId ? feed.threadById.get(activeThreadId) ?? null : null;
  const showThreadOnly = !wide && activeThread !== null;
  const showSplitDrawer = wide && activeThread !== null && tabState.mode !== "threads";

  const renderMessageList = (
    items: { message: FeedMessage; threadAnchor?: FeedThread }[],
    options: { isThreadList: boolean; showEarlier: boolean },
  ) => {
    const scrollerRef = options.isThreadList ? threadScrollRef : scrollRef;
    const activeScrollY = options.isThreadList ? threadScrollYRef.current : mainScrollYRef.current;
    const activeViewportHeight = options.isThreadList ? threadViewportHeight : mainViewportHeight;
    const activeGroupLayouts = options.isThreadList ? threadGroupLayouts : mainGroupLayouts;
    const compact = tabState.density === "compact";
    const avatarSize = compact ? 22 : 26;
    const groups = groupFeedRows(items, dayKeyOf);

    return (
      <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
        <ScrollView
          ref={scrollerRef}
          style={{ flex: 1, minHeight: 0 }}
          contentContainerStyle={{ paddingTop: 6, paddingBottom: 12, paddingHorizontal: 0 }}
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={(_, h) => {
            if (generation !== activeGeneration.current) return;
            if (!options.isThreadList) {
              const changed = Math.abs(h - contentHeightRef.current) > 1;
              contentHeightRef.current = h;
              if (changed && stickToBottomRef.current && !pendingJumpRef.current) {
                scrollerRef.current?.scrollToEnd({ animated: false });
                mainScrollYRef.current.setValue(Math.max(0, h - viewportHeightRef.current));
              }
            }
          }}
          onLayout={event => {
            if (generation !== activeGeneration.current) return;
            const height = event.nativeEvent.layout.height;
            if (options.isThreadList) {
              setThreadViewportHeight(current => (current === height ? current : height));
            } else {
              viewportHeightRef.current = height;
              setMainViewportHeight(current => (current === height ? current : height));
            }
          }}
          onScroll={event => {
            if (generation !== activeGeneration.current) return;
            const { layoutMeasurement, contentOffset, contentSize } = event.nativeEvent;
            activeScrollY.setValue(contentOffset.y);
            if (options.isThreadList) return;
            const atBottom = layoutMeasurement.height + contentOffset.y >= contentSize.height - 48;
            stickToBottomRef.current = atBottom;
            if (atBottom) setUnreadCount(0);
          }}
          scrollEventThrottle={16}
        >
          <Fragment key={viewKey}>
          {options.showEarlier && hiddenEarlierCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                stickToBottomRef.current = false;
                setVisibleCount(count => count + 30);
              }}
              style={{
                alignSelf: "center",
                paddingHorizontal: 12,
                paddingVertical: 6,
                marginVertical: 4,
                borderRadius: 14,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: c.surface1,
              }}
            >
              <Text style={{ color: c.accent, fontSize: 11, fontWeight: "600" }}>
                {t("research.feed.loadEarlier", { count: Math.min(30, hiddenEarlierCount) })}
              </Text>
            </Pressable>
          ) : null}

          {!groups.length ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 12, textAlign: "center", paddingVertical: 24 }}>
              {t((history.loading || source.loading) && !feed.allItems.length ? "research.history.loading" : "research.feed.feedEmpty")}
            </Text>
          ) : null}

          {groups.map(group => {
            const dayDivider = group.showDay ? (
              <View
                style={{
                  alignSelf: "center",
                  paddingHorizontal: 10,
                  paddingVertical: compact ? 2 : 3,
                  borderRadius: 12,
                  backgroundColor: withAlpha(c.surface2, 0.85),
                  marginVertical: compact ? 5 : 8,
                }}
              >
                <Text style={{ color: c.foregroundMuted, fontSize: 10, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{group.day}</Text>
              </View>
            ) : null;

            if (compact) {
              return (
                <Fragment key={group.id}>
                  {dayDivider}
                  {group.items.map(entry => (
                    <View
                      key={entry.message.id}
                      onLayout={event => handleRowLayout(entry.message.id, event.nativeEvent.layout.y, options.isThreadList)}
                      style={{ minWidth: 0 }}
                    >
                      <FeedMessageRow
                        message={entry.message}
                        threadAnchor={entry.threadAnchor}
                        byId={feed.byId}
                        canCite={overviewFilter ? matchesFilter : undefined}
                        nameOf={nameOf}
                        visualOf={id => visuals.get(id, nameOf(id))}
                        activeIds={activeIds}
                        density="compact"
                        align="left"
                        grouped={false}
                        isLastInGroup
                        showAvatar={false}
                        inGroup={false}
                        expanded={expandedIds.has(entry.message.id)}
                        highlighted={highlightedId === entry.message.id}
                        inThreadView={options.isThreadList}
                        colors={c}
                        navigation={navigation}
                        onToggleExpand={toggleExpand}
                        onJumpToMessage={jumpToMessage}
                        onOpenThread={id => {
                          setActiveThreadId(id);
                          threadOffsetsRef.current.clear();
                        }}
                      />
                    </View>
                  ))}
                </Fragment>
              );
            }

            if (group.align === "right") {
              const entry = group.items[0]!;
              return (
                <Fragment key={group.id}>
                  {dayDivider}
                  <View
                    onLayout={event => handleRowLayout(entry.message.id, event.nativeEvent.layout.y, options.isThreadList)}
                    style={{ minWidth: 0 }}
                  >
                    <FeedMessageRow
                      message={entry.message}
                      threadAnchor={entry.threadAnchor}
                      byId={feed.byId}
                      canCite={overviewFilter ? matchesFilter : undefined}
                      nameOf={nameOf}
                      visualOf={id => visuals.get(id, nameOf(id))}
                      activeIds={activeIds}
                      density={tabState.density}
                      align="right"
                      grouped={false}
                      isLastInGroup
                      showAvatar
                      expanded={expandedIds.has(entry.message.id)}
                      highlighted={highlightedId === entry.message.id}
                      inThreadView={options.isThreadList}
                      colors={c}
                      navigation={navigation}
                      onToggleExpand={toggleExpand}
                      onJumpToMessage={jumpToMessage}
                      onOpenThread={id => {
                        setActiveThreadId(id);
                        threadOffsetsRef.current.clear();
                      }}
                    />
                  </View>
                </Fragment>
              );
            }

            const singleExpanded = group.items.length === 1 && expandedIds.has(group.items[0]!.message.id);
            const singleMessageId = group.items[0]!.message.id;
            const groupRect = activeGroupLayouts[group.id] ?? { y: 0, height: 0 };

            return (
              <Fragment key={group.id}>
                {dayDivider}
                <View
                  onLayout={event => {
                    const { y, height } = event.nativeEvent.layout;
                    handleGroupLayout(
                      group.id,
                      group.items.map(item => item.message.id),
                      y,
                      height,
                      options.isThreadList,
                    );
                  }}
                  style={{
                    position: "relative",
                    flexDirection: "row",
                    alignItems: "stretch",
                    paddingHorizontal: 10,
                    marginTop: compact ? 6 : 9,
                    minWidth: 0,
                  }}
                >
                  {singleExpanded ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: true }}
                      accessibilityLabel={t("research.feed.collapse")}
                      onPress={() => toggleExpand(singleMessageId)}
                      style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, zIndex: 0 }}
                    />
                  ) : null}

                  <StickyAvatarRail
                    visual={visuals.get(group.senderId, nameOf(group.senderId))}
                    size={avatarSize}
                    scrollY={activeScrollY}
                    viewportHeight={activeViewportHeight}
                    groupTop={groupRect.y}
                    groupHeight={groupRect.height}
                    bottomInset={STICKY_AVATAR_BOTTOM_INSET}
                    pointerEvents={singleExpanded ? "none" : undefined}
                  />

                  <View style={{ position: "relative", zIndex: 1, flex: 1, minWidth: 0, gap: 2 }}>
                    {group.items.map(entry => (
                      <View
                        key={entry.message.id}
                        onLayout={event => handleGroupItemLayout(group.id, entry.message.id, event.nativeEvent.layout.y, options.isThreadList)}
                        style={{ minWidth: 0 }}
                      >
                        <FeedMessageRow
                          message={entry.message}
                          threadAnchor={entry.threadAnchor}
                          byId={feed.byId}
                          canCite={overviewFilter ? matchesFilter : undefined}
                          nameOf={nameOf}
                          visualOf={id => visuals.get(id, nameOf(id))}
                          activeIds={activeIds}
                          density={tabState.density}
                          align="left"
                          grouped={entry.grouped}
                          isLastInGroup={entry.isLastInGroup}
                          showAvatar={false}
                          inGroup
                          expanded={expandedIds.has(entry.message.id)}
                          highlighted={highlightedId === entry.message.id}
                          inThreadView={options.isThreadList}
                          colors={c}
                          navigation={navigation}
                          onToggleExpand={toggleExpand}
                          onJumpToMessage={jumpToMessage}
                          onOpenThread={id => {
                            setActiveThreadId(id);
                            threadOffsetsRef.current.clear();
                          }}
                        />
                      </View>
                    ))}
                  </View>
                </View>
              </Fragment>
            );
          })}
          </Fragment>
        </ScrollView>

        {!options.isThreadList && unreadCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            onPress={jumpToBottom}
            style={{
              position: "absolute",
              bottom: 12,
              alignSelf: "center",
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderRadius: 16,
              backgroundColor: c.accent,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
            }}
          >
            <Icon name="ArrowDown" size={12} color={c.accentForeground} />
            <Text style={{ color: c.accentForeground, fontSize: 11, fontWeight: "700" }}>
              {t("research.feed.jumpToLatest", { count: unreadCount })}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

  const renderThreadView = (thread: FeedThread) => {
    const threadMessages = thread.messageIds
      .map(id => feed.byId.get(id))
      .filter((m): m is FeedMessage => !!m && (!overviewFilter || matchesFilter(m)))
      .map(message => ({ message }));
    return (
      <View style={{ flex: 1, minHeight: 0, minWidth: 0, backgroundColor: c.surface0 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderBottomWidth: 1,
            borderColor: c.border,
            backgroundColor: c.surface1,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("research.feed.backToChannel")}
            onPress={() => setActiveThreadId(null)}
            style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 4, paddingRight: 6 }}
          >
            <Icon name="ArrowLeft" size={14} color={c.accent} />
            <Text style={{ color: c.accent, fontSize: 12, fontWeight: "600" }}>{t("research.feed.backToChannel")}</Text>
          </Pressable>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 12, fontWeight: "700" }}>
            {thread.title}
          </Text>
          <Text style={{ color: c.foregroundMuted, fontSize: 10 }}>
            {t("research.feed.threadMessages", { count: threadMessages.length })}
          </Text>
        </View>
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

    return (
      <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ padding: 10, gap: 8 }}>
        {!filteredThreads.length ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 12, textAlign: "center", paddingVertical: 24 }}>
            {t((history.loading || source.loading) && !feed.allItems.length ? "research.history.loading" : "research.feed.threadEmpty")}
          </Text>
        ) : null}
        {[...filteredThreads].reverse().map(thread => (
          <Pressable
            key={thread.id}
            accessibilityRole="button"
            onPress={() => {
              setActiveThreadId(thread.id);
              threadOffsetsRef.current.clear();
            }}
            style={({ pressed }) => ({
              borderWidth: 1,
              borderColor: thread.hasBlocker ? c.statusDanger : c.border,
              borderRadius: 8,
              padding: 10,
              gap: 5,
              backgroundColor: pressed ? c.surface2 : c.surface1,
              minWidth: 0,
            })}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon name="MessagesSquare" size={13} color={thread.hasBlocker ? c.statusDanger : c.accent} />
              <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 12.5, fontWeight: "700" }}>
                {thread.title}
              </Text>
              <Text style={{ color: c.foregroundMuted, fontSize: 10 }}>{formatShortTime(thread.lastTimestamp)}</Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
              <Text style={{ color: c.accent, fontSize: 11, fontWeight: "600" }}>
                {t("research.feed.threadMessages", { count: thread.messageIds.length })}
              </Text>
              {thread.participants.map(id => {
                const pv = visuals.get(id, nameOf(id));
                return (
                  <View key={id} style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: pv.badgeBg }}>
                    <Text style={{ color: pv.nameColor, fontSize: 10, fontWeight: "600" }}>{nameOf(id)}</Text>
                  </View>
                );
              })}
            </View>
          </Pressable>
        ))}
      </ScrollView>
    );
  };

  const chip = (label: string, selected: boolean, onPress: () => void, key = label, accessibilityLabel?: string) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={{
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: selected ? c.accent : c.border,
        backgroundColor: selected ? withAlpha(c.accent, 0.14) : c.surface0,
      }}
    >
      <Text style={{ color: selected ? c.accent : c.foregroundMuted, fontSize: 11, fontWeight: selected ? "700" : "500" }}>
        {label}
      </Text>
    </Pressable>
  );

  const wideToolbar = panelWidth >= 720 || (panelWidth === 0 && !layout.compact);

  const modePills = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
      {(["channel", "threads", "all"] as const).map(mode => {
        const selected = tabState.mode === mode && !showThreadOnly;
        const label = mode === "channel"
          ? t("research.feed.modeChannel")
          : mode === "threads"
            ? `${t("research.feed.modeThreads")} (${feed.threads.length})`
            : `${t("research.feed.modeAll")} (${overviewFilter ? feed.allItems.filter(matchesFilter).length : feed.allItems.length})`;
        return (
          <Pressable
            key={mode}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            onPress={() => {
              setActiveThreadId(null);
              setTabState({ ...tabState, mode });
            }}
            style={{
              height: 26,
              justifyContent: "center",
              paddingHorizontal: 9,
              borderRadius: 6,
              backgroundColor: selected ? c.accent : c.surface1,
            }}
          >
            <Text style={{ color: selected ? c.accentForeground : c.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );

  const memberPills = orderedMembers.length > 0 || overviewFilter ? (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      {directionFilter ? (() => {
        const fromVisual = visuals.get(directionFilter.from, nameOf(directionFilter.from));
        const toVisual = visuals.get(directionFilter.to, nameOf(directionFilter.to));
        return (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("research.history.clear")}
            onPress={() => onClearOverviewFilter()}
            style={{
              height: 24,
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 8,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: fromVisual.avatarBg,
              backgroundColor: fromVisual.badgeBg,
            }}
          >
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: fromVisual.avatarBg }} />
            <Text style={{ color: fromVisual.nameColor, fontSize: 11, fontWeight: "700" }}>
              {nameOf(directionFilter.from)}
            </Text>
            <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>→</Text>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: toVisual.avatarBg }} />
            <Text style={{ color: toVisual.nameColor, fontSize: 11, fontWeight: "700" }}>
              {nameOf(directionFilter.to)}
            </Text>
            <Icon name="X" size={10} color={fromVisual.nameColor} />
          </Pressable>
        );
      })() : null}
      {overviewFilter && filterWindow && chip(
        `${t(`research.messageRange.${overviewFilter.timeRange}`)} ×`,
        true,
        onClearOverviewRange,
        "overview-range",
        t("research.messageRange.clear", { range: t(`research.messageRange.${overviewFilter.timeRange}`) }),
      )}
      {orderedMembers.map(member => {
        const mv = visuals.get(member.id, member.name ?? member.id);
        const active = (overviewMember ?? memberFilter) === member.id && !directionFilter;
        return (
          <Pressable
            key={member.id}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => {
              onClearOverviewFilter();
              setMemberFilter(active ? null : member.id);
            }}
            style={{
              height: 24,
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 7,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: active ? mv.avatarBg : c.border,
              backgroundColor: active ? mv.badgeBg : c.surface1,
            }}
          >
            <View style={{ width: 9, height: 9, borderRadius: 4.5, backgroundColor: mv.avatarBg }} />
            {mv.isOrchestrator ? <Icon name="Crown" size={10} color={mv.nameColor} /> : null}
            <Text style={{ color: active ? mv.nameColor : c.foregroundMuted, fontSize: 11, fontWeight: active ? "700" : "500" }}>
              {member.name ?? member.id}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  ) : null;

  const actionButtons = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
      <Pressable
        accessibilityRole="button"
        onPress={() => setTabState({ ...tabState, density: tabState.density === "compact" ? "normal" : "compact" })}
        style={{ height: 26, justifyContent: "center", paddingHorizontal: 8, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}
      >
        <Text style={{ color: c.foregroundMuted, fontSize: 10.5, fontWeight: "600" }}>
          {t(tabState.density === "compact" ? "research.feed.densityCompact" : "research.feed.densityNormal")}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("research.ui.filters")}
        accessibilityState={{ selected: filtersOpen }}
        onPress={() => setFiltersOpen(value => !value)}
        style={{ width: 26, height: 26, alignItems: "center", justifyContent: "center", borderRadius: 6, borderWidth: 1, borderColor: filtersOpen ? c.accent : c.border, backgroundColor: filtersOpen ? withAlpha(c.accent, 0.12) : c.surface1 }}
      >
        <Icon name="SlidersHorizontal" size={13} color={filtersOpen ? c.accent : c.foregroundMuted} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("research.feed.jumpBottom")}
        onPress={jumpToBottom}
        style={{ width: 26, height: 26, alignItems: "center", justifyContent: "center", borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}
      >
        <Icon name="ArrowDown" size={12} color={c.foregroundMuted} />
      </Pressable>
    </View>
  );

  return (
    <View onLayout={event => setPanelWidth(Math.round(event.nativeEvent.layout.width))} style={{ flex: 1, minHeight: 0, backgroundColor: c.surface0 }}>
      <View style={{ paddingHorizontal: 12, paddingVertical: 6, gap: 6, borderBottomWidth: 1, borderColor: c.border }}>
        {wideToolbar ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {modePills}
            {memberPills ? (
              <>
                <View style={{ width: 1, height: 16, backgroundColor: c.border }} />
                <View style={{ flex: 1, minWidth: 0 }}>{memberPills}</View>
              </>
            ) : (
              <View style={{ flex: 1 }} />
            )}
            {actionButtons}
          </View>
        ) : (
          <>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
              {modePills}
              <View style={{ marginLeft: "auto" }}>{actionButtons}</View>
            </View>
            {memberPills}
          </>
        )}

        {filtersOpen ? (
          <View style={{ gap: 7, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, borderWidth: 1, borderColor: c.border, borderRadius: 6, paddingHorizontal: 8, backgroundColor: c.surface0 }}>
              <Icon name="Search" size={12} color={c.foregroundMuted} />
              <TextInput
                accessibilityLabel={t("research.feed.searchPlaceholder")}
                placeholder={t("research.feed.searchPlaceholder")}
                placeholderTextColor={c.foregroundMuted}
                value={search}
                onChangeText={setSearch}
                autoCapitalize="none"
                autoCorrect={false}
                style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 12, paddingVertical: 6 }}
              />
              {search ? (
                <Pressable accessibilityRole="button" onPress={() => setSearch("")}>
                  <Icon name="X" size={12} color={c.foregroundMuted} />
                </Pressable>
              ) : null}
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
              {chip(t("research.feed.showOrchestratorReplies"), tabState.showOrchestratorReplies, () => setTabState({ ...tabState, showOrchestratorReplies: !tabState.showOrchestratorReplies }))}
              {chip(t("research.feed.showAllReplies"), tabState.showAllReplies, () => setTabState({ ...tabState, showAllReplies: !tabState.showAllReplies }))}
              {chip(t("research.feed.showEvents"), tabState.showEvents, () => setTabState({ ...tabState, showEvents: !tabState.showEvents }))}
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
              {chip(t("research.feed.allParticipants"), memberFilter === null && !overviewFilter, () => { onClearOverviewFilter(); setMemberFilter(null); }, "all-members")}
              {team.members.map(m => {
                const mv = visuals.get(m.id, m.name ?? m.id);
                const selected = (overviewMember ?? memberFilter) === m.id && !directionFilter;
                return (
                  <Pressable
                    key={m.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => {
                      onClearOverviewFilter();
                      setMemberFilter(selected ? null : m.id);
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: selected ? mv.avatarBg : c.border,
                      backgroundColor: selected ? mv.badgeBg : c.surface0,
                    }}
                  >
                    <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: mv.avatarBg }} />
                    {mv.isOrchestrator ? <Icon name="Crown" size={10} color={mv.nameColor} /> : null}
                    <Text style={{ color: selected ? mv.nameColor : c.foregroundMuted, fontSize: 11, fontWeight: selected ? "700" : "500" }}>
                      {m.name ?? m.id}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        <KernelNotice kernel={source.kernel} color={c.statusWarning} fontSize={11} />
        {(data.errors ?? []).map(err => (
          <Text key={err} style={{ color: c.statusDanger, fontSize: 11 }}>{err}</Text>
        ))}

        <TeamHistoryStatus history={history} data={data} colors={c} fontSize={11} />
      </View>

      <View style={{ flex: 1, minHeight: 0, flexDirection: showSplitDrawer ? "row" : "column" }}>
        {showThreadOnly ? renderThreadView(activeThread!) : (
          <>
            <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
              {tabState.mode === "threads"
                ? renderThreadsIndex()
                : renderMessageList(visibleItems, { isThreadList: false, showEarlier: true })}
            </View>
            {showSplitDrawer ? (
              <View style={{ width: Math.min(380, Math.floor(panelWidth * 0.45)), minHeight: 0, borderLeftWidth: 1, borderColor: c.border }}>
                {renderThreadView(activeThread!)}
              </View>
            ) : null}
          </>
        )}
      </View>
    </View>
  );
}
