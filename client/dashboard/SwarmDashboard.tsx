import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useTabState, useTranslation } from "@getpaseo/plugin/client";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { z } from "zod";
import { deriveConstellation } from "../../shared/constellation";
import { buildMemberVisuals } from "../../shared/member-identity";
import { membersInNeed } from "../../shared/needs-you";
import type { researchReadRpc } from "../../shared/research-rpc";
import { countExchange, latestMessages, type OverviewRange, OverviewRangeSchema, overviewWindow, summarizeOverview } from "../../shared/team-overview";
import { messages } from "../i18n";
import { InfoTipHost, useDismissInfoTipOnScroll } from "../InfoTipHost";
import { KernelPanelLink } from "../KernelNotice";
import { Button, MenuIconButton, Segmented } from "../kit/controls";
import { Dialog } from "../kit/Dialog";
import { Card, Notice, Row, Section } from "../kit/layout";
import { KitProvider, space, type, useKit } from "../kit/theme";
import { useProviderIcons } from "../MemberAvatar";
import { useBackupMoves } from "../MemberBackups";
import { type MapPlaces, MemberConstellation } from "../MemberConstellation";
import { DEFAULT_FEED_STATE, FeedTabStateSchema, type OverviewFeedFilter, TeamFeedPanel, useTeamFeedMessages } from "../TeamFeedPanel";
import { useOverviewSubagents } from "../useOverviewSubagents";
import { teamHistorySources, useTeamHistory } from "../useTeamHistory";
import { MemberCards } from "./MemberCards";
import { MemberDetails, type MemberView } from "./MemberDetails";
import { MessageList } from "./MessageList";
import { NeedsYou } from "./NeedsYou";

type State = RpcOutput<typeof researchReadRpc>;
type Team = NonNullable<State["team"]>;
const DashboardTabStateSchema = FeedTabStateSchema.extend({ section: z.enum(["overview", "feed"]).catch("overview") });
type DashboardTabState = z.infer<typeof DashboardTabStateSchema>;
const DEFAULT_DASHBOARD_TAB_STATE: DashboardTabState = { ...DEFAULT_FEED_STATE, section: "overview" };
const MESSAGES_WIDTH = 360;

export type SwarmDashboardProps = Pick<PluginWorkspacePanelProps, "theme" | "layout" | "navigation" | "tab"> & {
  workspaceId: string; data: State; openConfiguration?(): void; openShadow?(): void;
};

/** One swarm: who needs the user, what the members do, and what they write to each other. */
export function SwarmDashboard(props: SwarmDashboardProps) {
  const { team } = props.data;
  if (!team) return null;
  return <KitProvider colors={props.theme.colors} compact={props.layout.compact}><InfoTipHost><Dashboard {...props} definition={team} /></InfoTipHost></KitProvider>;
}

function Dashboard({ workspaceId, data, definition, theme, layout, navigation, tab: panelTab, openConfiguration, openShadow }: SwarmDashboardProps & { definition: Team }) {
  const { t } = useTranslation(messages);
  const { colors, compact } = useKit(), closeLayers = useDismissInfoTipOnScroll(), openKernel = useContext(KernelPanelLink);
  const [tabState, setTabState] = useTabState(panelTab, DashboardTabStateSchema, DEFAULT_DASHBOARD_TAB_STATE);
  const { section, timeRange: range } = tabState;
  const [contentWidth, setContentWidth] = useState(0);
  const [opened, openMember] = useState<string | null>(null);
  const [selected, selectMember] = useState<string | null>(null);
  const [mapOpen, setMapOpen] = useState(false);
  const places = useRef<MapPlaces | undefined>(undefined);
  const [feedFilter, setFeedFilter] = useState<OverviewFeedFilter | null>(null);
  const kernel = !!data.kernel, moves = useBackupMoves(workspaceId, kernel);

  const historySources = useMemo(() => teamHistorySources(data.identities, data.members), [data.identities, data.members]);
  const history = useTeamHistory(historySources);
  const source = useTeamFeedMessages(workspaceId, data.team, historySources, history.pages);
  const providerIcons = useProviderIcons();
  const team = useMemo(() => ({ ...definition, members: [...definition.members, ...(data.generatedMembers ?? [])] }), [definition, data.generatedMembers]);
  const all = useMemo(() => source.merged?.orderedMessages ?? [], [source.merged]);
  // Refresh the rolling window with the existing ledger poll, even when its messages are unchanged.
  const now = useMemo(() => Date.now(), [range, source.merged, source.updatedAt]);
  const window = useMemo(() => overviewWindow(range, now), [range, now]);
  const filterRange = feedFilter?.timeRange ?? "all";
  const filterWindow = useMemo(() => overviewWindow(filterRange, now), [filterRange, now]);
  const subagents = useOverviewSubagents(historySources, history.pages, window);
  const { edges, recent, hasOlderMessages } = useMemo(() => summarizeOverview(all, window), [all, window]);
  const latest = useMemo(() => latestMessages(all), [all]);
  const exchange = useMemo(() => countExchange(all, window, new Set(team.members.map(member => member.id))), [all, window, team]);
  const states = useMemo(() => new Map(data.members.map(member => [member.id, member])), [data.members]);
  const spawned = useMemo(() => new Set(data.generatedMembers?.map(member => member.id)), [data.generatedMembers]);
  const graph = useMemo(() => deriveConstellation(team.members.map(({ id }) => ({ id, generated: spawned.has(id), spawnParentMemberId: states.get(id)?.spawnParentMemberId })), edges), [team, spawned, states, edges]);
  useEffect(() => {
    if (selected && !graph.neighbours.has(selected)) selectMember(null);
    if (opened && !graph.neighbours.has(opened)) openMember(null);
  }, [selected, opened, graph.key]);
  const requests = useMemo(() => {
    const activeIds = new Set(data.members.flatMap(member => member.agentId ? [member.agentId] : []));
    return new Map(history.pages.filter(page => activeIds.has(page.recipient)).map(page => {
      const entries = page.entries as { item?: { type?: string; text?: string; agentMessage?: { event?: string; text?: string } } }[];
      const last = [...entries].reverse().find(entry => entry.item?.type === "user_message" || entry.item?.agentMessage?.event === "message");
      return [page.recipient, last?.item?.text ?? last?.item?.agentMessage?.text ?? ""];
    }));
  }, [history.pages, data.members]);

  const nameOf = (id: string, fallback?: string) => team.members.find(member => member.id === id)?.name
    ?? fallback ?? (id.startsWith("$agent:") ? t("research.history.externalAgent") : id);
  const visuals = buildMemberVisuals({
    members: team.members.map(member => ({ ...member, provider: states.get(member.id)?.sessionSettings?.provider ?? member.launchSnapshot.provider })),
    orchestratorMemberId: team.orchestratorMemberId, colors: theme.colors, providerIcons,
  });
  const views = team.members.map((member): MemberView => {
    const state = states.get(member.id), parent = graph.satelliteParents.get(member.id), orchestrator = member.id === team.orchestratorMemberId, name = nameOf(member.id);
    return {
      member, name, state, orchestrator, spawned: spawned.has(member.id), visual: visuals.get(member.id, name), status: state?.error ? "error" : state?.status ?? "missing",
      role: orchestrator ? t("orchestrator") : team.roles.find(role => role.id === member.roleId)?.name ?? member.roleId,
      parent: parent && nameOf(parent), request: state?.agentId ? requests.get(state.agentId) : undefined, subagents: subagents.get(member.id), latest: latest.get(member.id)?.summary,
    };
  });
  // The rows, the sentence in the header and the marks on the map all come from this list.
  const inNeed = membersInNeed(team.members, states, id => moves.newsOf(id, states.get(id)?.agentId));
  const working = data.members.filter(member => member.status === "running" || member.status === "initializing").length;
  const leadAgent = states.get(team.orchestratorMemberId)?.agentId;

  const setRange = (timeRange: OverviewRange) => setTabState({ ...tabState, timeRange });
  const setSection = (next: "overview" | "feed") => {
    if (next === "feed") setFeedFilter(null);
    setTabState({ ...tabState, section: next });
  };
  const openFeed = (filter: OverviewFeedFilter) => {
    setMapOpen(false);
    openMember(null);
    setFeedFilter(filter);
    setTabState({ ...tabState, section: "feed", mode: "all" });
  };
  const openChat = navigation && ((agentId: string) => {
    setMapOpen(false);
    openMember(null);
    navigation.openAgent({ agentId });
  });
  const actionsOf = (view: MemberView) => {
    const agentId = view.state?.agentId;
    return {
      chat: { label: t("research.constellation.openChat"), disabled: !agentId || !openChat, onPress: () => { if (agentId) openChat?.(agentId); } },
      messages: { label: t("research.constellation.viewMessages"), onPress: () => openFeed({ kind: "member", memberId: view.member.id, timeRange: range }) },
    };
  };

  const openLead = { label: t("research.ui.openCoordinator"), disabled: !leadAgent || !openChat, onPress: () => { if (leadAgent) openChat?.(leadAgent); } };
  // On a phone the feed needs the height, so the button moves into the menu there.
  const leadInMenu = compact && section === "feed" && !openLead.disabled;
  const menu = [
    ...(leadInMenu ? [{ id: "orchestrator", icon: "Crown", label: openLead.label, onPress: openLead.onPress }] : []),
    ...(openConfiguration ? [{ id: "settings", icon: "Settings", label: t("research.ui.openConfiguration"), onPress: openConfiguration }] : []),
    ...(openKernel ? [{ id: "kernel", icon: "Server", label: t("kernelPanel.title"), onPress: openKernel }] : []),
    ...(openShadow ? [{ id: "shadow", icon: "Activity", label: t("shadow.title"), onPress: openShadow }] : []),
  ];
  const header = <View style={{ gap: space.lg }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.md }}>
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 200, flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
        <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
          <Text accessibilityRole="header" numberOfLines={2} style={{ ...type.page, color: colors.text }}>{team.workspace}</Text>
          <Text style={{ ...type.body, color: colors.muted }}>
            {t("overview.working", { count: team.members.length, working })}
            {inNeed.length > 0 && <> · <Text style={{ ...type.strong, color: colors.warning }}>{t("overview.needYou", { count: inNeed.length })}</Text></>}
          </Text>
        </View>
        {compact && menu.length > 0 && <MenuIconButton label={t("screen.actionsFor", { name: team.workspace })} entries={menu} />}
      </View>
      {!leadInMenu && <View style={compact ? { width: "100%" } : undefined}><Button kind="primary" {...openLead} /></View>}
      {!compact && menu.length > 0 && <MenuIconButton label={t("screen.actionsFor", { name: team.workspace })} entries={menu} />}
    </View>
    <Segmented label={t("screen.views")} value={section} onChange={setSection} options={[{ value: "overview", label: t("research.ui.overview") }, { value: "feed", label: t("feedTitle") }]} />
  </View>;

  const padding = compact ? space.lg : space.xl;
  if (section === "feed") return <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.page }}>
    <View style={{ padding, paddingBottom: space.md }}>{header}</View>
    <View style={{ flex: 1, minHeight: 0 }}>
      <TeamFeedPanel workspaceId={workspaceId} theme={theme} layout={layout} navigation={navigation} data={data} history={history} team={team} source={source} filterWindow={filterWindow}
        feedState={tabState} onFeedStateChange={next => setTabState({ ...tabState, ...next })} overviewFilter={feedFilter} onClearOverviewFilter={() => setFeedFilter(null)}
        onClearOverviewRange={() => setFeedFilter(filter => filter && ({ ...filter, timeRange: "all" }))} openConfiguration={openConfiguration} />
    </View>
  </View>;

  const wide = contentWidth >= 1040, shown = views.find(view => view.member.id === opened), marked = views.find(view => view.member.id === selected);
  const unavailable = [...new Set(history.unavailable.map(({ memberId }) => nameOf(memberId)))].join(", ");
  const members = <Section title={t("research.members")} count={views.length}><MemberCards members={views} columns={contentWidth >= 600 ? 2 : 1} onOpen={openMember} /></Section>;
  const messageList = <MessageList messages={recent} now={now} range={range} setRange={setRange} hasOlder={hasOlderMessages} loading={history.loading || source.loading}
    nameOf={nameOf} visualOf={(id, name) => visuals.get(id, name)} onAll={() => setSection("feed")} onOpen={message => openFeed({ kind: "pair", from: message.from, to: message.to, timeRange: range })}>
    {history.unavailable.length > 0 && <Notice tone="info" text={t("research.history.unavailable", { count: history.unavailable.length, members: unavailable })} />}
    {history.liveErrors.map(({ agentId, memberId, error }, index) => <Notice key={agentId} tone="danger" text={`${nameOf(memberId)}: ${error}`}
      action={index === history.liveErrors.length - 1 && <Button label={t("research.retryMessages")} onPress={history.retry} />} />)}
  </MessageList>;
  const connections = <Section title={t("overview.connections")}><Card rows>
    <Row title={t("research.graph")} trailing={<Button label={t("overview.openMap")} onPress={() => setMapOpen(true)} />}
      detail={exchange.messages ? t("overview.between", { messages: t("research.messageCount", { count: exchange.messages }), members: t("research.ui.memberCount", { count: exchange.members }) })
        : t("research.noMessages")} />
  </Card></Section>;
  const mapActions = marked && actionsOf(marked), dialogActions = shown && actionsOf(shown);

  return <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.page }}>
    <ScrollView testID="constellation-overview-scroll" onScroll={closeLayers} scrollEventThrottle={100} contentContainerStyle={{ padding }}>
      <View onLayout={event => setContentWidth(Math.round(event.nativeEvent.layout.width))} style={{ gap: space.xl }}>
        {header}
        {data.bindingWarnings?.map(path => <Notice key={path} tone="warning" text={t("research.runtimeBindingWarning", { path })} />)}
        {data.errors.map(message => <Notice key={message} tone="danger" text={message} />)}
        {data.unreadableOutages && <Notice tone="warning" text={t("outage.unreadable", { path: data.unreadableOutages })} />}
        <NeedsYou workspaceId={workspaceId} rows={inNeed} states={states} moves={moves} kernel={kernel} nameOf={nameOf} visualOf={id => visuals.get(id, nameOf(id))} openChat={openChat} openSettings={openConfiguration} />
        {wide ? <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xl }}>
          <View style={{ flex: 1, minWidth: 0, gap: space.xl }}>{members}{connections}</View>
          <View style={{ width: MESSAGES_WIDTH, flexShrink: 0 }}>{messageList}</View>
        </View> : <>{members}{messageList}{connections}</>}
      </View>
    </ScrollView>
    <Dialog title={shown?.name ?? ""} open={!!shown} onClose={() => openMember(null)} cancel={t("overview.close")} second={dialogActions?.messages} action={dialogActions?.chat}>
      {shown && <View testID="member-dialog"><MemberDetails view={shown} kernel={kernel} moves={moves} /></View>}
    </Dialog>
    {mapOpen && <MemberConstellation graph={graph} nodes={views.map(({ member, name, visual, status }) => ({ id: member.id, name, visual, status }))} nativeSubagents={subagents} lead={team.orchestratorMemberId}
      needsYou={new Set(inNeed.map(row => row.member.id))} selected={selected} onSelect={selectMember} places={places} rangeWindow={window} now={now} onClose={() => setMapOpen(false)}
      rangeControls={<Segmented label={t("research.messageRange.label")} value={range} onChange={setRange} options={OverviewRangeSchema.options.map(value => ({ value, label: t(`research.messageRange.${value}`) }))} />}
      memberDetails={marked && mapActions && <>
        <MemberDetails view={marked} kernel={kernel} moves={moves} named />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, paddingTop: space.xs }}><Button kind="primary" {...mapActions.chat} /><Button {...mapActions.messages} /></View>
      </>} />}
  </View>;
}
