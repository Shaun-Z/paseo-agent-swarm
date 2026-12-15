import { useCreateDraft } from "./useCreateDraft";
import { SwarmDrafter } from "./SwarmDrafter";
import { currentLiveUpdates, LIVE_SYNC_BUSY, LiveSettingsSync, liveUpdateKey, PendingLiveSync } from "./LiveSettingsSync";
import { StewardPanel, useSteward } from "./StewardPanel";
import type { LiveUpdate } from "../shared/research-rpc";
import { researchDraftCancelRpc, researchDraftStatusRpc } from "../shared/swarm-draft";
import { MemberMigration } from "./MemberMigration";
import { MemberPromotion } from "./MemberPromotion";
import { AutomaticContinue } from "./AutomaticContinue";
import { ConcurrencyControls } from "./ConcurrencyControls";
import { SpawnControls } from "./SpawnControls";
import { KernelStopNotice } from "./KernelStopNotice";
import { RolePermissionSummary, RolePermissions, SharedRolePermissionWarning } from "./RolePermissions";
import { deriveConstellation } from "../shared/constellation";
import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc, useTabState, useTranslation } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { z } from "zod";
import { researchApplyRpc, researchGeneratedRemoveRpc, researchReadRpc, researchResetRpc } from "../shared/research-rpc";
import { buildMemberVisuals } from "../shared/member-identity";
import { memberStatusLabel, memberStatusTone } from "../shared/member-status";
import { canonical, launchFromProfile, PackageResearchTeamSchema, ResearchIdSchema, ResearchTeamSchema, type ResearchTeam } from "../shared/research-team";
import { rolesWithSpawnGrant, SwarmGrantsSchema } from "../shared/swarm-grants";
import { swarmPackageDirectory } from "../shared/swarm-paths";
import { messages } from "./i18n";
import { KernelNotice } from "./KernelNotice";
import { MemberOutages } from "./MemberOutages";
import { OverviewRangeSchema, overviewWindow, summarizeOverview, type OverviewRange } from "../shared/team-overview";
import { MemberAvatar, MemberColorPicker, useProviderIcons } from "./MemberAvatar";
import { DEFAULT_FEED_STATE, FeedTabStateSchema, TeamFeedPanel, useTeamFeedMessages, type OverviewFeedFilter } from "./TeamFeedPanel";
import { teamHistorySources, useTeamHistory } from "./useTeamHistory";
import { TeamHistoryStatus } from "./TeamHistoryStatus";
import { BackupControl, launchInUse, MemberBackups } from "./MemberBackups";
import { CurrentMemberSettings, SettingsLine } from "./MemberSettings";
import { MemberConstellation } from "./MemberConstellation";
import { useOverviewSubagents } from "./useOverviewSubagents";
import { subagentKey } from "../shared/subagents";
import { TeamConfigTransfer } from "./TeamConfigTransfer";
import { PromptFilePicker } from "./PromptFilePicker";
import { GuidanceTip } from "./GuidanceTip";
import { SwarmProposals } from "./SwarmProposals";
import { TeamAction } from "./TeamControls";
import { InfoTip } from "./InfoTip";
import { useDismissInfoTipOnScroll } from "./InfoTipHost";
import { MemberLaunchEditor } from "./MemberLaunchEditor";
import { MemberBackupEditor } from "./MemberBackupEditor";
import { GitTeamImport } from "./GitTeamImport";
import { invalidateTeamQueries } from "./team-cache";
import { addEditorMember, addEditorRole, createEditorRoleForMember, fillTeamEditorDraft, updateEditorRolePrompt, updateEditorCommonPrompt, createTeamEditorDraft, removeEditorMember, removeEditorRole, renameEditorTeam, serializeTeamEditorDraft, updateEditorCommonPrompts, updateEditorMember, updateEditorRole, type TeamEditorDraft } from "./team-editor-draft";

import { CREATE_STEPS, createFlowIssues, type CreateStep } from "./team-create-flow";
import { addRoleGrants, defaultRoleGrants, membersWithChangedSwarmTools, serializeRoleGrants, unknownRoleRecipients } from "./role-permissions";

type Target = { workspaceId: string } | { projectId: string };
type Surface = Pick<PluginWorkspacePanelProps, "theme" | "layout" | "navigation">;
type State = RpcOutput<typeof researchReadRpc>;
type Applied = RpcOutput<typeof researchApplyRpc>;
function PromptFilesInput({ label, files, onChange, colors, target, packageDirectory }: { label: string; files: string[]; onChange(files: string[]): void; colors: Surface["theme"]["colors"]; target: Target; packageDirectory?: string }) {
  const { t } = useTranslation(messages);
  const [value, setValue] = useState(files.join(", "));
  const own = useRef(JSON.stringify(files));
  const key = JSON.stringify(files);
  useEffect(() => { if (key !== own.current) { own.current = key; setValue(files.join(", ")); } }, [key]);
  return <View style={{ gap: 6 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "500", flexShrink: 1 }}>{label}</Text>
      <InfoTip label={label} text={t(packageDirectory ? "swarmPackage.hint" : "research.promptHint")} colors={colors} />
    </View>
    <PromptFilePicker key={packageDirectory ?? ""} packageDirectory={packageDirectory} target={target} selected={files} onChange={onChange} colors={colors} input={<TextInput accessibilityLabel={label} value={value}
      onChangeText={text => { const next = text.split(/[,\n]/).map(path => path.trim()).filter(Boolean); own.current = JSON.stringify(next); setValue(text); onChange(next); }}
      style={{ flex: 1, minWidth: 0, borderWidth: 1, borderColor: colors.border, borderRadius: 9, padding: 10, fontSize: 13, color: colors.foreground, backgroundColor: colors.surface0 }} />} /></View>;

}
export function useResearch(target: Target) {
  const read = useRpc(researchReadRpc);
  const paseo = usePaseo();
  const query = useQuery({ queryKey: ["research", target], queryFn: () => read(target), refetchInterval: 5000 });
  useEffect(() => { let timer: ReturnType<typeof setTimeout> | undefined; const off = paseo.agents.subscribe(() => {
    if (!timer) timer = setTimeout(() => { timer = undefined; void query.refetch(); }, 1000);
  }); return () => { off(); if (timer) clearTimeout(timer); }; }, [paseo, JSON.stringify(target)]);
  return query;
}

const DashboardTabStateSchema = FeedTabStateSchema.extend({
  section: z.enum(["overview", "feed"]).catch("overview"),
});

type DashboardTabState = z.infer<typeof DashboardTabStateSchema>;

const DEFAULT_DASHBOARD_TAB_STATE: DashboardTabState = {
  ...DEFAULT_FEED_STATE,
  section: "overview",
};

export function ResearchGraph({
  workspaceId,
  data,
  theme,
  layout,
  navigation,
  tab: panelTab,
  openConfiguration,
}: Surface & {
  workspaceId: string;
  data: State;
  tab: PluginWorkspacePanelProps["tab"];
  openConfiguration?(): void;
}) {
  const dismissTipOnScroll = useDismissInfoTipOnScroll();
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const [tabState, setTabState] = useTabState(panelTab, DashboardTabStateSchema, DEFAULT_DASHBOARD_TAB_STATE);
  const tab = tabState.section;
  const [contentWidth, setContentWidth] = useState(0);
  const [selected, selectMember] = useState<string | null>(null);
  const [scrollLocked, lockScroll] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [overviewFilter, setOverviewFilter] = useState<OverviewFeedFilter | null>(null);
  const setTab = (section: "overview" | "feed") => {
    if (section === "feed") setOverviewFilter(null);
    setTabState({ ...tabState, section });
  };
  const historySources = useMemo(() => teamHistorySources(data.identities, data.members), [data.identities, data.members]);
  const history = useTeamHistory(historySources);
  const source = useTeamFeedMessages(workspaceId, data.team, historySources, history.pages);
  const providerIcons = useProviderIcons();
  const team = useMemo(() => data.team && ({
    ...data.team,
    members: [...data.team.members, ...(data.generatedMembers ?? [])],
  }), [data.team, data.generatedMembers]);
  const range = tabState.timeRange;
  // Refresh the rolling window with the existing ledger poll, even when its messages are unchanged.
  const now = useMemo(() => Date.now(), [range, source.merged, source.updatedAt]);
  const window = useMemo(() => overviewWindow(range, now), [range, now]);
  const nativeSubagents = useOverviewSubagents(historySources, history.pages, window);
  const filterRange = overviewFilter?.timeRange ?? "all";
  const filterWindow = useMemo(() => overviewWindow(filterRange, now), [filterRange, now]);
  const { edges, recent, hasOlderMessages } = useMemo(
    () => summarizeOverview(source.merged?.orderedMessages ?? [], window),
    [source.merged, window],
  );
  const memberStates = useMemo(() => new Map(data.members.map(member => [member.id, member])), [data.members]);
  const graph = useMemo(() => {
    const generated = new Set(data.generatedMembers?.map(member => member.id));
    return deriveConstellation((team?.members ?? []).map(({ id }) => ({
      id, generated: generated.has(id), spawnParentMemberId: memberStates.get(id)?.spawnParentMemberId,
    })), edges);
  }, [team, data.generatedMembers, memberStates, edges]);
  useEffect(() => {
    if (selected && !graph.neighbours.has(selected)) selectMember(null);
  }, [selected, graph.key]);
  const requests = useMemo(() => {
    const activeIds = new Set(data.members.flatMap(member => member.agentId ? [member.agentId] : []));
    return new Map(history.pages.filter(page => activeIds.has(page.recipient)).map(page => {
      const entries = page.entries as { item?: { type?: string; text?: string; agentMessage?: { event?: string; text?: string } } }[];
      const latest = [...entries].reverse().find(entry => entry.item?.type === "user_message" || entry.item?.agentMessage?.event === "message");
      return [page.recipient, latest?.item?.text ?? latest?.item?.agentMessage?.text ?? ""];
    }));
  }, [history.pages, data.members]);
  if (!team) return null;
  const setRange = (timeRange: OverviewRange) => setTabState({ ...tabState, timeRange });
  const rangeLabel = (value: OverviewRange) => t(`research.messageRange.${value}`);
  const messagesLoading = history.loading || source.loading;
  const openFilteredFeed = (filter: OverviewFeedFilter) => {
    setExpanded(false);
    setOverviewFilter(filter);
    setTabState({ ...tabState, section: "feed", mode: "all" });
  };
  const memberName = (id: string, fallback?: string) => team.members.find(member => member.id === id)?.name
    ?? fallback ?? (id.startsWith("$agent:") ? t("research.history.externalAgent") : id);
  const lead = team.members.find(member => member.id === team.orchestratorMemberId)!;
  const visuals = buildMemberVisuals({
    members: team.members.map(member => ({
      ...member,
      provider: memberStates.get(member.id)?.sessionSettings?.provider ?? member.launchSnapshot.provider,
    })),
    orchestratorMemberId: team.orchestratorMemberId,
    colors: c,
    providerIcons,
  });
  const leadState = memberStates.get(lead.id);
  const working = data.members.filter(member => member.status === "running" || member.status === "initializing").length;
  const attention = data.members.filter(member => {
    const tone = memberStatusTone(member.status);
    return member.error || tone === "statusWarning" || tone === "statusDanger";
  }).length;
  const pending = data.members.filter(member => member.pending).length;
  const wide = contentWidth >= 1040;
  const selectedMember = team.members.find(member => member.id === selected);
  const selectedState = selectedMember && memberStates.get(selectedMember.id);
  const selectedStatus = selectedState?.error ? "error" : selectedState?.status ?? "missing";
  const selectedSettings = selectedState?.sessionSettings;
  const selectedAgent = selectedState?.agentId;
  const selectedRequest = selectedAgent ? requests.get(selectedAgent) : undefined;
  const selectedParent = selected ? graph.satelliteParents.get(selected) : undefined;
  const selectedSubagents = selected ? nativeSubagents.get(selected) : undefined;
  const graphNodes = team.members.map(member => ({
    id: member.id,
    name: memberName(member.id),
    visual: visuals.get(member.id, memberName(member.id)),
    status: memberStates.get(member.id)?.error ? "error" : memberStates.get(member.id)?.status ?? "missing",
  }));
  const rangeControls = <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
      <Text style={{ color: c.foregroundMuted, fontSize: 12, marginRight: 3 }}>{t("research.messageRange.label")}</Text>
      {OverviewRangeSchema.options.map(value => (
        <Pressable key={value} accessibilityRole="button" accessibilityState={{ selected: value === range }}
          onPress={() => setRange(value)}
          style={{ paddingHorizontal: 10, paddingVertical: 5, borderWidth: 1, borderRadius: 6, borderColor: value === range ? c.accent : c.border }}>
          <Text style={{ color: value === range ? c.accent : c.foregroundMuted, fontSize: 12 }}>{rangeLabel(value)}</Text>
        </Pressable>
      ))}
    </View>;
  const memberDetails = selectedMember && <View testID="constellation-info-card" style={{ gap: 7, borderWidth: 1, borderColor: c.border, borderRadius: 8, padding: 12, backgroundColor: c.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <MemberAvatar visual={visuals.get(selectedMember.id, memberName(selectedMember.id))} size={26} />
        <Text style={{ color: c.foreground, fontWeight: "700" }}>{memberName(selectedMember.id)}</Text>
        <Text style={{ color: c[memberStatusTone(selectedStatus) ?? "foregroundMuted"], fontSize: 12 }}>{t(memberStatusLabel(selectedStatus))}</Text>
      </View>
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
        {selectedMember.id === lead.id ? t("orchestrator") : team.roles.find(role => role.id === selectedMember.roleId)?.name ?? selectedMember.roleId}
      </Text>
      {selectedSettings
        ? <SettingsLine settings={selectedSettings} launchSnapshot={launchInUse(selectedMember, selectedState)} colors={c} />
        : <SettingsLine settings={selectedMember.launchSnapshot} saved colors={c} />}
      {selectedState && <BackupControl key={selectedMember.id} workspaceId={workspaceId} member={selectedMember} state={selectedState} kernel={!!data.kernel} colors={c} />}
      {selectedParent && <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
        {t("research.constellation.spawnedBy", { parent: memberName(selectedParent) })}
      </Text>}
      <Text style={{ color: c.foregroundMuted, fontWeight: "600", fontSize: 12 }}>{t("research.constellation.latestRequest")}</Text>
      <Text numberOfLines={3} style={{ color: c.foreground, fontSize: 12 }}>{selectedRequest || t("research.constellation.noRequest")}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Pressable accessibilityRole="button" disabled={!selectedAgent || !navigation} onPress={() => {
          if (!selectedAgent || !navigation) return;
          setExpanded(false);
          navigation.openAgent({ agentId: selectedAgent });
        }}
          style={{ paddingVertical: 6, paddingHorizontal: 8, borderRadius: 6, borderWidth: 1, borderColor: c.border, opacity: selectedAgent && navigation ? 1 : 0.55 }}>
          <Text style={{ color: c.accent, fontSize: 12, fontWeight: "600" }}>{t("research.constellation.openChat")}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={() => openFilteredFeed({ kind: "member", memberId: selectedMember.id, timeRange: range })}
          style={{ paddingVertical: 6, paddingHorizontal: 8, borderRadius: 6, borderWidth: 1, borderColor: c.border }}>
          <Text style={{ color: c.accent, fontSize: 12, fontWeight: "600" }}>{t("research.constellation.viewMessages")}</Text>
        </Pressable>
      </View>
      {selectedSubagents ? <View testID="constellation-native-list" style={{ gap: 6, paddingTop: 7, borderTopWidth: 1, borderColor: c.border }}>
        <Text style={{ color: c.foregroundMuted, fontWeight: "600", fontSize: 12 }}>{t("research.constellation.nativeSubagents")}</Text>
        {selectedSubagents.recent.map(agent => {
          const updated = new Date(agent.updatedAt);
          const date = Number.isFinite(updated.getTime())
            ? updated.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
            : t("research.history.noTime");
          const status = agent.status === "running" || agent.status === "finished"
            ? t(`research.constellation.${agent.status}`) : t(`research.history.${agent.status}`);
          return <View key={subagentKey(agent.parentAgentId, agent.id)} style={{ gap: 2 }}>
            <Text numberOfLines={2} style={{ color: c.foreground, fontSize: 12 }}>{agent.description?.trim() || agent.title?.trim() || t("subagent")}</Text>
            <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{status} · {date}</Text>
          </View>;
        })}
        {selectedSubagents.count > selectedSubagents.recent.length && <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>
          {t("research.constellation.subagentListMore", { count: selectedSubagents.count - selectedSubagents.recent.length })}
        </Text>}
      </View> : null}
    </View>;
  return <View style={{ flex: 1, minHeight: 0, backgroundColor: c.surface0 }}>
    <View style={{ paddingHorizontal: 14, paddingTop: 9, gap: 4, borderBottomWidth: 1, borderColor: c.border }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 10, rowGap: 4 }}>
        <View style={{ flex: 1, minWidth: 140, flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 6, rowGap: 2 }}>
          <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 14.5, fontWeight: "700" }}>{team.workspace}</Text>
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>· {t("research.ui.memberCount", { count: team.members.length })}</Text>
          {!!working && <Text style={{ color: c.accent, fontSize: 12 }}>· {t("research.ui.workingCount", { count: working })}</Text>}
          {!!attention && <Text style={{ color: c.statusWarning, fontSize: 12 }}>· {t("research.ui.attentionCount", { count: attention })}</Text>}
          {!!pending && <Text style={{ color: c.accent, fontSize: 12 }}>· {t("research.ui.pendingCount", { count: pending })}</Text>}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <Pressable accessibilityRole="button" disabled={!leadState?.agentId || !navigation} onPress={() => leadState?.agentId && navigation?.openAgent({ agentId: leadState.agentId })} style={{ paddingHorizontal: 8, paddingVertical: 4, opacity: leadState?.agentId && navigation ? 1 : 0.5 }}><Text style={{ color: c.accent, fontSize: 12, fontWeight: "600" }}>{t("research.ui.openCoordinator")}</Text></Pressable>
          {openConfiguration && <Pressable accessibilityRole="button" onPress={openConfiguration} style={{ borderWidth: 1, borderColor: c.border, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 4 }}><Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("research.ui.openConfiguration")}</Text></Pressable>}
        </View>
      </View>
      <View style={{ flexDirection: "row", gap: 18 }}>
        {(["overview", "feed"] as const).map(id => {
          const selected = tab === id;
          return <Pressable key={id} accessibilityRole="button" accessibilityState={{ selected }} onPress={() => setTab(id)}
            style={{ paddingTop: 3, paddingBottom: 7, borderBottomWidth: 2, borderColor: selected ? c.accent : "transparent" }}>
            <Text style={{ color: selected ? c.foreground : c.foregroundMuted, fontSize: 12.5, fontWeight: "600" }}>{t(id === "overview" ? "research.ui.overview" : "feedTitle")}</Text>
          </Pressable>;
        })}
      </View>
    </View>
    {tab === "feed" ? (
      <View style={{ flex: 1, minHeight: 0 }}>
        <TeamFeedPanel
          workspaceId={workspaceId}
          theme={theme}
          layout={layout}
          navigation={navigation}
          data={data}
          history={history}
          team={team}
          source={source}
          filterWindow={filterWindow}
          feedState={tabState}
          onFeedStateChange={next => setTabState({ ...tabState, ...next })}
          overviewFilter={overviewFilter}
          onClearOverviewFilter={() => setOverviewFilter(null)}
          onClearOverviewRange={() => setOverviewFilter(filter => filter && ({ ...filter, timeRange: "all" }))}
          openConfiguration={openConfiguration}
        />
      </View>
    ) : (
    <ScrollView onScroll={dismissTipOnScroll} testID="constellation-overview-scroll" scrollEnabled={!expanded && !scrollLocked} contentContainerStyle={{ padding: 16, gap: 12 }}>
    {data.bindingWarnings?.map(path => <Text key={path} style={{ color: c.statusWarning }}>{t("research.runtimeBindingWarning", { path })}</Text>)}
    {data.errors.map(message => <Text key={message} style={{ color: c.statusDanger }}>{message}</Text>)}
    <MemberOutages workspaceId={workspaceId} members={data.members} nameOf={memberName} unreadable={data.unreadableOutages} colors={c} />
    <MemberBackups workspaceId={workspaceId} members={team.members} states={memberStates} nameOf={memberName} kernel={!!data.kernel} colors={c} />
    {!expanded && rangeControls}
    <View onLayout={event => setContentWidth(Math.round(event.nativeEvent.layout.width))} style={{ width: "100%", minWidth: 0, flexDirection: wide ? "row" : "column", gap: 16, alignItems: "flex-start" }}>
    <View style={{ flex: wide ? 1 : undefined, width: wide ? undefined : "100%", minWidth: 0, maxWidth: "100%", overflow: "hidden", gap: 8 }}>
    <MemberConstellation key={`${workspaceId}:${team.id}`} graph={graph} nodes={graphNodes} nativeSubagents={nativeSubagents} lead={lead.id} selected={selected}
      onSelect={selectMember} onScrollLock={lockScroll} colors={c} rangeWindow={window} now={now}
      expanded={expanded} onExpandedChange={setExpanded} rangeControls={rangeControls} memberDetails={memberDetails} />
    {!expanded && memberDetails}
    </View>
    <View style={{ width: wide ? 340 : "100%", flexShrink: 0, borderWidth: 1, borderColor: c.border, borderRadius: 8, padding: 12, gap: 10, backgroundColor: c.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}><Text style={{ color: c.foreground, fontWeight: "600", flex: 1 }}>{t("research.ui.recent")}</Text><Pressable accessibilityRole="button" onPress={() => setTab("feed")}><Text style={{ color: c.accent, fontSize: 12 }}>{t("research.ui.viewHistory")}</Text></Pressable></View>
      {recent.map(event => {
        const from = memberName(event.from, event.fromName);
        const to = memberName(event.to);
        const fromVisual = visuals.get(event.from, from);
        const toVisual = visuals.get(event.to, to);
        return <Pressable key={event.id} accessibilityRole="button" onPress={() => openFilteredFeed({ kind: "pair", from: event.from, to: event.to, timeRange: range })} style={{ paddingVertical: 8, gap: 5, borderBottomWidth: 1, borderColor: c.border }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
            <MemberAvatar visual={fromVisual} size={22} />
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 4 }}>
              {fromVisual.isOrchestrator && <Icon name="Crown" size={10} color={fromVisual.nameColor} />}
              <Text numberOfLines={1} style={{ color: fromVisual.nameColor, fontSize: 12, fontWeight: "700", flexShrink: 1 }}>{from}</Text>
              <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>→</Text>
              <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: toVisual.avatarBg }} />
              <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "600", flexShrink: 1 }}>{to}</Text>
            </View>
            <Text style={{ color: c.foregroundMuted, fontSize: 10 }}>{event.timestamp === null ? "" : new Date(event.timestamp).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</Text>
          </View>
          <Text numberOfLines={2} style={{ color: c.foreground, fontSize: 12 }}>{event.summary}</Text>
        </Pressable>;
      })}
      {!messagesLoading && !recent.length && (hasOlderMessages
        ? <Pressable accessibilityRole="button" onPress={() => setRange("all")} style={{ alignSelf: "flex-start", paddingVertical: 4 }}>
          <Text style={{ color: c.accent, fontSize: 12 }}>{t("research.messageRange.empty", { range: rangeLabel(range) })}</Text>
        </Pressable>
        : <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("research.noMessages")}</Text>)}
    </View>
    </View>
    {messagesLoading && <Text style={{ color: c.foregroundMuted }}>{t("research.history.loading")}</Text>}
    <TeamHistoryStatus history={history} data={data} colors={c} />
    </ScrollView>
    )}
  </View>;
}

export function ResearchTeamEditor({ target, onBack, onApplied, openDashboard, ...surface }: Surface & { target: Target; onBack?(): void; onApplied?(result: Applied): void; openDashboard?(): void }) {
  const dismissTipOnScroll = useDismissInfoTipOnScroll();
  const { t } = useTranslation(messages);
  const toast = useToast();
  const paseo = usePaseo();
  const c = surface.theme.colors;
  const query = useResearch(target);
  const providerIcons = useProviderIcons();
  const apply = useRpc(researchApplyRpc);
  const cancelDrafter = useRpc(researchDraftCancelRpc);
  const draftStatus = useRpc(researchDraftStatusRpc);
  const [drafterBusy, setDrafterBusy] = useState(false);
  const [pendingDrafter, setPendingDrafter] = useState<string | null>(null);
  const [drafterRevision, setDrafterRevision] = useState<number | undefined>(undefined);
  const reset = useRpc(researchResetRpc);
  const removeGenerated = useRpc(researchGeneratedRemoveRpc);
  const cache = useQueryClient();
  const [draft, setDraft] = useState<TeamEditorDraft | null>(null);
  const [profilePicker, setProfilePicker] = useState<number | null>(null);
  const [resetRow, setResetRow] = useState<number | null>(null);
  const [removeId, setRemoveId] = useState<string | null>(null);
  const [savedFingerprint, setSavedFingerprint] = useState<string | null>(null);
  const [liveQueue, setLiveQueueState] = useState<{ workspaceId: string; updates: LiveUpdate[] } | null>(null);
  // Updates this mount pushed right after Apply; the mount retry never repeats them.
  const [pushedKeys, setPushedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const setLiveQueue = (queue: { workspaceId: string; updates: LiveUpdate[] }) => {
    setPushedKeys(current => new Set([...current, ...queue.updates.map(liveUpdateKey)]));
    setLiveQueueState(queue);
  };
  const stewardState = useSteward("workspaceId" in target ? target.workspaceId : undefined);
  const stewardApplied = (result: Applied) => {
    toast.show(t("steward.applied"));
    if (result.liveUpdates?.length) setLiveQueue({ workspaceId: result.workspaceId, updates: result.liveUpdates });
    for (const handoff of result.handoffs ?? []) toast.show(t("research.liveSync.handoff", { member: handoff.memberId }));
    for (const member of result.reloadFailures ?? []) toast.show(t("research.liveSync.reloadFailed", { member }));
    for (const failure of result.optionFailures ?? []) toast.show(t("research.liveSync.optionsRejected", { member: failure.memberId, error: failure.error }));
    // The editor must not keep the pre-change draft, or a later Apply would revert the Steward's change.
    setDraft(null); setSavedFingerprint(null);
  };
  const settleLive = (memberId: string, error?: string) => {
    if (error && error !== LIVE_SYNC_BUSY) toast.show(error === "unavailable" ? t("research.liveSync.unavailable", { member: memberId }) : t("research.liveSync.failed", { member: memberId, error }));
    setLiveQueueState(current => {
      const updates = current?.updates.filter(update => update.memberId !== memberId) ?? [];
      return current && updates.length ? { ...current, updates } : null;
    });
    void invalidateTeamQueries(cache);
  };
  const draftFingerprint = useMemo(() => {
    if (!draft) return null;
    const { team, bindings } = serializeTeamEditorDraft(draft);
    return canonical({ team, bindings });
  }, [draft]);
  const saved = savedFingerprint !== null && savedFingerprint === draftFingerprint;
  const setSaved = (value: boolean) => setSavedFingerprint(value ? draftFingerprint : null);
  const [section, setSection] = useState<"team" | "roles" | "members" | "steward" | "proposals">("team");
  const [openRole, setOpenRole] = useState<number | null>(null);
  const [openMember, setOpenMember] = useState<number | null>(null);
  const [createFlow, setCreateFlow] = useState(false);
  const [createStep, setCreateStep] = useState<CreateStep>("team");
  const [newRoleFor, setNewRoleFor] = useState<number | null>(null);
  const [newRoleName, setNewRoleName] = useState("");
  const [transferring, setTransferring] = useState(false);
  const data = query.data;
  const persisted = useCreateDraft(target, !!data, createFlow && draft && !draft.hasSavedDefinition ? { draft, step: createStep, pendingDrafter, ...(drafterRevision ? { drafterRevision } : {}) } : null);
  const restoredCreate = useRef(false);
  useEffect(() => {
    if (restoredCreate.current || persisted.query.isFetching || persisted.query.status !== "success") return;
    restoredCreate.current = true;
    const state = persisted.query.data?.state;
    if (!data?.team && state) {
      setDraft(state.draft); setCreateFlow(true); setCreateStep(state.step); setPendingDrafter(state.pendingDrafter); setDrafterRevision(state.drafterRevision);
    }
  }, [persisted.query.status, persisted.query.isFetching, persisted.query.data, data?.team]);
  const catalog = useQuery({ queryKey: ["research-launch-providers", data?.project.root], queryFn: () => paseo.providers.snapshot({ cwd: data!.project.root }), enabled: createFlow && !draft?.hasSavedDefinition && !!data?.project.root, retry: false });
  useEffect(() => {
    if (!createFlow || !data?.project.root) return;
    return paseo.providers.subscribe(() => { void cache.invalidateQueries({ queryKey: ["research-launch-providers", data.project.root] }); });
  }, [createFlow, data?.project.root, paseo, cache]);
  const restoreDraft = useQuery({ queryKey: ["research", "draft", target, undefined], queryFn: () => draftStatus(target), enabled: !!data && !data.team && !draft && persisted.query.status === "success" && !persisted.query.data?.state, retry: false });
  useEffect(() => {
    const restored = restoreDraft.data;
    if (draft || !data || data.team || !restored?.agentId) return;
    const empty = createTeamEditorDraft({ version: 2, id: "research-team", workspace: data.workspace ?? "research", goal: restored.goal ?? "", commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "" }, {}, false);
    setCreateFlow(true); setDraft(restored.draft ? fillTeamEditorDraft(empty, restored.draft) : empty); setDrafterRevision(restored.draft ? restored.revision : undefined);
    setPendingDrafter(restored.pending ? restored.agentId : null);
  }, [restoreDraft.data, draft, data]);
  const remove = useMutation({
    mutationFn: (memberId: string) => {
      if (!("workspaceId" in target)) throw new Error("A Workspace is required.");
      return removeGenerated({ workspaceId: target.workspaceId, memberId });
    },
    onSuccess: async () => { setRemoveId(null); await invalidateTeamQueries(cache); },
  });
  useEffect(() => {
    if (!data?.team || draft?.hasSavedDefinition) return;
    setCreateFlow(false); setPendingDrafter(null);
    setDraft(createTeamEditorDraft(data.team, data.bindings, true, data.teamIdEditable === true));
  }, [data, draft]);
  const changeDraft = (edit: (current: TeamEditorDraft) => TeamEditorDraft) => setDraft(current => current && edit(current));
  const save = useMutation({ mutationFn: async (submitted: TeamEditorDraft) => {
    // While creating, the drafting session stays on as the swarm's Steward.
    const stewardAgentId = !submitted.hasSavedDefinition && pendingDrafter ? pendingDrafter : undefined;
    if (stewardAgentId) await cache.cancelQueries({ queryKey: ["research", "draft", target] });
    const serialized = serializeTeamEditorDraft(submitted);
    if ("workspaceId" in target && data?.team && data.workspace && submitted.workspace === data.team.workspace) {
      serialized.team = { ...serialized.team, workspace: data.workspace };
    }
    const reloadToolMembers = data?.team
      ? membersWithChangedSwarmTools(data.team, serialized.team, new Set(data.members.filter(member => member.agentId).map(member => member.id)))
      : [];
    const result = await apply({ ...target, ...serialized,
      ...(!submitted.hasSavedDefinition ? { storageOriginId: submitted.storageOriginId } : {}),
      ...(stewardAgentId ? { stewardAgentId } : {}),
    });
    return { ...result, reloadToolMembers };
  }, onSuccess: async (result, submitted) => {
    persisted.applied();
    if (!submitted.hasSavedDefinition) setPendingDrafter(null);
    const appliedWorkspace = result.workspace ?? data?.workspace ?? submitted.workspace;
    const savedIds = new Map(submitted.members.map(member => [member.rowKey, member.id]));
    changeDraft(current => ({ ...current, workspace: current.workspace === submitted.workspace ? appliedWorkspace : current.workspace, hasSavedDefinition: true, teamIdEditable: false, members: current.members.map(member => savedIds.get(member.rowKey) === member.id ? { ...member, saved: true } : member) }));
    void invalidateTeamQueries(cache);
    if (result.liveUpdates?.length) setLiveQueue({ workspaceId: result.workspaceId, updates: result.liveUpdates });
    for (const handoff of result.handoffs ?? []) toast.show(t("research.liveSync.handoff", { member: handoff.memberId }));
    for (const member of result.reloadFailures ?? []) toast.show(t("research.liveSync.reloadFailed", { member }));
    for (const failure of result.optionFailures ?? []) toast.show(t("research.liveSync.optionsRejected", { member: failure.memberId, error: failure.error }));
    const { team: savedTeam, bindings: savedBindings } = serializeTeamEditorDraft(submitted);
    setSavedFingerprint(canonical({ team: { ...savedTeam, workspace: appliedWorkspace }, bindings: savedBindings }));
    if (onApplied) {
      for (const role of result.emptyPromptRoles ?? []) toast.show(t("research.emptyRolePrompts", { role }));
      for (const warning of result.warnings ?? []) toast.show(t(`applyWarnings.${warning}`));
      onApplied(result);
    }
  } });
  const restart = useMutation({ mutationFn: (memberId: string) => reset({ workspaceId: "workspaceId" in target ? target.workspaceId : save.data!.workspaceId, memberId }), onSuccess: () => { setResetRow(null); void invalidateTeamQueries(cache); } });
  const discard = () => {
    setDraft(null); setOpenRole(null); setOpenMember(null); setProfilePicker(null); setResetRow(null);
    cache.setQueryData(["research", "draft", target, undefined], { status: "idle" });
    setSection("team"); setCreateFlow(false); setCreateStep("team"); setNewRoleFor(null); setNewRoleName("");
    save.reset(); restart.reset();
  };
  const cancelCreation = useMutation({ mutationFn: async () => {
    if (pendingDrafter || persisted.query.isError) {
      await cache.cancelQueries({ queryKey: ["research", "draft", target] });
      const result = await cancelDrafter({ ...target, ...(pendingDrafter ? { agentId: pendingDrafter } : {}) });
      for (const warning of result.warnings) toast.show(warning);
      setPendingDrafter(null);
    }
    await persisted.clear();
    discard();
  } });
  const reload = useMutation({ mutationFn: async () => {
    const result = await query.refetch();
    if (result.error) throw result.error;
    if (result.data?.errors.length && !result.data.team) throw new Error(result.data.errors.join("\n"));
    return result.data;
  }, onSuccess: async fresh => { await persisted.clear(); discard(); setDraft(fresh?.team ? createTeamEditorDraft(fresh.team, fresh.bindings, true, fresh.teamIdEditable === true) : null); } });
  const loadDraft = async (result: { team: unknown }) => {
    if ("workspaceId" in target) await reload.mutateAsync();
    else { await persisted.clear(); discard(); reload.reset(); setDraft(createTeamEditorDraft(ResearchTeamSchema.parse(result.team), {}, false)); }
  };
  const importDraft = async (result: { team: unknown }) => {
    await reload.mutateAsync();
    if ("projectId" in target) setDraft(createTeamEditorDraft(ResearchTeamSchema.parse(result.team), {}, false));
  };
  const card = { borderWidth: 1, borderColor: c.border, borderRadius: 12, padding: 18, gap: 14, backgroundColor: c.surface1 };
  const input = { borderWidth: 1, borderColor: c.border, borderRadius: 9, padding: 10, fontSize: 13, color: c.foreground, backgroundColor: c.surface0 };
  const button = (label: string, action: () => void, disabled = false, icon = "Plus", iconOnly = false, primary = false, danger = false) => <TeamAction label={label} onPress={action} disabled={disabled} icon={icon} iconOnly={iconOnly} primary={primary} danger={danger} colors={c} />;
  const infoLabel = (label: string, text: string) => <View style={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
    <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "500", flexShrink: 1 }}>{label}</Text>
    <InfoTip label={label} text={text} colors={c} />
  </View>;
  const field = (label: string, value: string, change: (value: string) => void, editable = true, help?: string) => <View style={{ gap: 6 }}>
    {help ? infoLabel(label, help) : <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "500" }}>{label}</Text>}
    <TextInput accessibilityLabel={label} editable={editable} value={value} onChangeText={change} style={input} />
  </View>;
  if (!data) return <Text style={{ color: query.error ? c.statusDanger : c.foregroundMuted }}>{query.error ? String(query.error) : t("loading")}</Text>;
  if (!draft) {
    if (data.team || persisted.query.isPending || persisted.query.isFetching) return <Text style={{ color: c.foregroundMuted }}>{t("loading")}</Text>;
    return <ScrollView onScroll={dismissTipOnScroll} style={{ flex: 1, backgroundColor: c.surface0 }} contentContainerStyle={{ padding: surface.layout.compact ? 16 : 28, gap: 20 }}>
      <View style={{ width: "100%", maxWidth: 620, alignSelf: "center", gap: 18, paddingTop: 30 }}>
        <View style={{ width: 48, height: 48, borderRadius: 14, backgroundColor: c.surface2, alignItems: "center", justifyContent: "center" }}><Icon name="Users" size={24} color={c.accent} /></View>
        <View style={{ gap: 6 }}><Text style={{ color: c.foreground, fontSize: 24, fontWeight: "600" }}>{t("research.create")}</Text><Text selectable numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12 }}>{data.project.root}</Text></View>
        {data.bindingWarnings?.map(path => <Text key={path} style={{ color: c.statusWarning }}>{t("research.runtimeBindingWarning", { path })}</Text>)}
    {data.errors.map(error => <Text key={error} style={{ color: c.statusDanger }}>{error}</Text>)}
        {persisted.query.isError && <View style={{ gap: 8 }}><Text style={{ color: c.statusWarning }}>{t("createDraft.restoreError")}</Text><Text selectable style={{ color: c.foregroundMuted }}>{String(persisted.query.error)}</Text>{button(t("createDraft.cancelSaved"), () => cancelCreation.mutate(), cancelCreation.isPending, "X")}{button(t("createDraft.retry"), () => { void persisted.query.refetch(); }, false, "RotateCw")}</View>}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          {button(t("research.setup.createConfiguration"), () => {
            discard(); persisted.activate(); reload.reset(); setCreateFlow(true);
            setDraft(createTeamEditorDraft({ version: 2, id: "research-team", workspace: data.workspace ?? "research", goal: "", commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "" }, {}, false));
          }, reload.isPending || transferring || persisted.query.isError, "Plus", false, true)}
          <InfoTip label={t("research.setup.createConfiguration")} text={t("research.setup.createHint")} colors={c} />
          <TeamConfigTransfer target={target} hasFile={!!data.file} fileName={data.file ?? "team.yaml"} disabled={reload.isPending || transferring || persisted.query.isError} theme={surface.theme} onLoaded={loadDraft} onBusyChange={setTransferring} />
        <GitTeamImport target={target} theme={surface.theme} disabled={reload.isPending || transferring || persisted.query.isError} onBusyChange={setTransferring} onImported={importDraft} />
        </View>
        {(reload.error || cancelCreation.error) && <Text style={{ color: c.statusDanger }}>{String(reload.error ?? cancelCreation.error)}</Text>}
        {onBack && button(t("review.cancel"), onBack, false, "ArrowLeft", true)}
      </View>
    </ScrollView>;
  }
  const packageDirectory = data.file ? swarmPackageDirectory(data.file) : undefined;
  const parsed = (packageDirectory ? PackageResearchTeamSchema : ResearchTeamSchema).safeParse(serializeTeamEditorDraft(draft).team);
  const needsLaunchSettings = draft.members.some(member => !member.launchSnapshot.provider || !member.launchSnapshot.model);
  const duplicateRoleId = parsed.error?.issues.some(issue => issue.path[0] === "roles" && issue.path[2] === "id" && issue.message === "duplicate id");
  const teamIdEditable = !save.isPending && !save.isSuccess && (data.team ? data.teamIdEditable === true : draft.teamIdEditable);
  const storageErrors = (field: string, roleIndex?: number) => parsed.error?.issues.flatMap(issue => {
    if (issue.code !== "custom" || issue.path[0] !== field || (roleIndex !== undefined && issue.path[1] !== roleIndex)) return [];
    if (issue.params?.kind === "outsideSwarmPackage") return [<Text key={issue.path.join(".")} style={{ color: c.statusDanger, fontSize: 12 }}>{t("swarmPackage.outside")}</Text>];
    if (issue.params?.kind !== "foreignTeamStorage") return [];
    return [<Text key={issue.path.join(".")} style={{ color: c.statusDanger, fontSize: 12 }}>{t("research.ui.foreignTeamStorage", {
      file: issue.params.file, owner: issue.params.owner, directory: issue.params.directory,
    })}</Text>];
  });
  const proposalWorkspace = "workspaceId" in target && data.team ? target.workspaceId : undefined;
  const hintPreferences = proposalWorkspace && data.team ? {
    workspaceId: proposalWorkspace, dismissedHints: data.dismissedHints,
  } : undefined;
  const tabs = proposalWorkspace ? (["team", "roles", "members", "steward", "proposals"] as const) : (["team", "roles", "members"] as const);
  const guided = createFlow && !draft.hasSavedDefinition;
  const visibleSection = guided ? createStep : (section === "proposals" || section === "steward") && !proposalWorkspace ? "team" : section;
  const reviewSection = visibleSection === "proposals" || visibleSection === "steward";
  const orchestrator = draft.members.find(member => member.rowKey === draft.orchestratorRowKey);
  const orchestratorRole = draft.roles.find(role => role.rowKey === orchestrator?.roleRowKey);
  const sharedOrchestratorRoleMembers = draft.members.filter(member => orchestratorRole &&
    member.roleRowKey === orchestratorRole.rowKey && member.rowKey !== orchestrator?.rowKey)
    .map(member => member.name?.trim() || member.id);
  const memberIds = [...new Set([...draft.members, ...(data.generatedMembers ?? [])].flatMap(member => {
    const id = ResearchIdSchema.safeParse(member.id);
    return id.success ? [id.data] : [];
  }))];
  const hasUnknownRecipients = draft.roles.some(role => unknownRoleRecipients(role.grants, memberIds).length);
  const draftSpawningRoles = rolesWithSpawnGrant(draft.roles);
  const pendingSpawnRole = draftSpawningRoles.find(role => role === orchestratorRole) ?? draftSpawningRoles[0];
  const orchestratorCannotMessage = orchestratorRole?.grants !== undefined &&
    !orchestratorRole.grants.some(grant => grant.capability === "team.message");
  const stepIssues = guided ? createFlowIssues(draft, !!packageDirectory, catalog.status === "success" ? catalog.data : undefined) : [];
  const busy = save.isPending || restart.isPending || reload.isPending || transferring || cancelCreation.isPending || drafterBusy;
  const activeGeneratedMembers = data.generatedMembers?.filter(member =>
    data.members.some(state => state.id === member.id && state.agentId !== null)) ?? [];
  const draftVisuals = buildMemberVisuals({ members: draft.members, orchestratorMemberId: draft.orchestratorMemberId, colors: c, providerIcons });
  return <View style={{ flex: 1, backgroundColor: c.surface0 }}>
    {"workspaceId" in target && <PendingLiveSync workspaceId={target.workspaceId} updates={currentLiveUpdates(query)} exclude={pushedKeys} />}
    {liveQueue?.updates.map(update => <LiveSettingsSync key={`${update.agentId}:${update.fingerprint}`} workspaceId={liveQueue.workspaceId} update={update} onSettled={settleLive} />)}
    <View style={{ paddingHorizontal: surface.layout.compact ? 12 : 20, paddingTop: 14, paddingBottom: 12, gap: 14, borderBottomWidth: 1, borderColor: c.border }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <Text style={{ color: c.foreground, fontSize: 20, fontWeight: "600", flex: 1, minWidth: 140 }}>{t(data.team ? "research.ui.configuration" : "research.create")}</Text>
        {openDashboard && data.team && button(t("research.ui.openDashboard"), openDashboard, false, "Network", true)}
        {!reviewSection && <>
        <TeamConfigTransfer target={target} hasFile={!!data.file} fileName={data.file ?? "team.yaml"} disabled={save.isPending || restart.isPending || reload.isPending || transferring || drafterBusy || !!pendingDrafter} theme={surface.theme} onLoaded={loadDraft} onBusyChange={setTransferring} />
        <GitTeamImport target={target} workspaceName={draft.workspace} theme={surface.theme} disabled={save.isPending || restart.isPending || reload.isPending || transferring || drafterBusy || !!pendingDrafter} onBusyChange={setTransferring} onImported={importDraft} />
        {button(t("research.ui.reloadFile"), () => reload.mutate(), save.isPending || restart.isPending || reload.isPending || transferring || drafterBusy || !!pendingDrafter, "RotateCw", true)}
        {button(t("review.cancel"), () => cancelCreation.mutate(), save.isPending || restart.isPending || reload.isPending || transferring || cancelCreation.isPending || drafterBusy, "X", true)}
        {button(t("review.apply"), () => { setSaved(false); save.mutate(draft); }, !parsed.success || hasUnknownRecipients || busy || (guided && (createStep !== "review" || stepIssues.length > 0)), "Check", false, true)}
        {guided && createStep === "review" && <InfoTip label={t("review.apply")} text={t("createFlow.reviewHint")} colors={c} />}
        {save.error && <Text selectable style={{ color: c.statusDanger, flexBasis: "100%" }}>{String(save.error)}</Text>}
        </>}
      </View>
      {save.isSuccess && save.data.reloadToolMembers.length > 0 && <Text accessibilityRole="alert" style={{ color: c.foregroundMuted }}>
        {t("permissions.reloadSwarmTools", { members: save.data.reloadToolMembers.join(", ") })}
      </Text>}
      {data.team && data.workspace && data.team.workspace !== data.workspace && !(save.isSuccess && draft.workspace === data.workspace) && <Text style={{ color: c.statusWarning }}>{t("research.workspaceRenamed", { old: data.team.workspace, new: data.workspace })}</Text>}
      {data.titleConflicts?.map((pair, index) => <Text key={index} style={{ color: c.statusWarning }}>{t("research.workspaceTitleConflict", pair)}</Text>)}
      {guided ? <View style={{ gap: 6 }}>
        <Text style={{ color: c.foregroundMuted }}>{t("createFlow.progress", { step: CREATE_STEPS.indexOf(createStep) + 1, total: CREATE_STEPS.length })}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>{CREATE_STEPS.map(step => <Text key={step} accessibilityState={{ selected: createStep === step }} style={{ color: createStep === step ? c.foreground : c.foregroundMuted, fontWeight: createStep === step ? "700" : "400" }}>{t(`createFlow.steps.${step}`)}</Text>)}</View>
      </View> : <View style={{ flexDirection: "row", flexWrap: "wrap", alignSelf: "flex-start", padding: 3, gap: 3, borderRadius: 10, backgroundColor: c.surface1 }}>{tabs.map(id => <Pressable key={id} accessibilityRole="button" accessibilityState={{ selected: visibleSection === id }} onPress={() => setSection(id)} style={{ flexDirection: "row", alignItems: "center", gap: 7, paddingVertical: 7, paddingHorizontal: 12, borderRadius: 7, backgroundColor: visibleSection === id ? c.surface2 : "transparent" }}><Text style={{ color: visibleSection === id ? c.foreground : c.foregroundMuted, fontSize: 12, fontWeight: "600" }}>{t(id === "team" ? "research.ui.general" : id === "roles" ? "research.roles" : id === "members" ? "research.members" : id === "steward" ? "steward.tab" : "proposals.title")}</Text>{(id === "roles" || id === "members") && <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{id === "roles" ? draft.roles.length : draft.members.length}</Text>}{id === "steward" && stewardState.data?.change && <View accessibilityLabel={t("steward.pending")} style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: c.accent }} />}</Pressable>)}</View>}
    </View>
    <ScrollView onScroll={dismissTipOnScroll} contentContainerStyle={{ padding: surface.layout.compact ? 12 : 20, gap: 14, width: "100%", maxWidth: 980, alignSelf: "center" }}>
    {data.bindingWarnings?.map(path => <Text key={path} style={{ color: c.statusWarning }}>{t("research.runtimeBindingWarning", { path })}</Text>)}
    {data.errors.map(error => <Text key={error} style={{ color: c.statusDanger }}>{error}</Text>)}
    <KernelNotice kernel={data.kernel} color={c.statusWarning} />
    {visibleSection === "proposals" && hintPreferences && <SwarmProposals preferences={hintPreferences} colors={c} />}
    {visibleSection === "steward" && proposalWorkspace && <StewardPanel workspaceId={proposalWorkspace} cwd={data.project.root} colors={c}
      onOpenAgent={surface.navigation ? agentId => surface.navigation?.openAgent({ agentId }) : undefined} onApplied={stewardApplied} />}
    {visibleSection === "team" && <View style={card}>
      {field(t("research.teamId"), draft.id, id => changeDraft(current => packageDirectory
        ? renameEditorTeam({ ...current, teamIdEditable }, id, true)
        : renameEditorTeam({ ...current, teamIdEditable }, id)), teamIdEditable)}
      {field(t("role.workspace"), draft.workspace, workspace => setDraft({ ...draft, workspace }), !data.workspace && !data.team)}
      <View style={{ gap: 6 }}>
        {infoLabel(t("research.goal"), t("research.goalHint"))}
        <TextInput accessibilityLabel={t("research.goal")} value={draft.goal} onChangeText={goal => setDraft({ ...draft, goal })} multiline style={[input, { minHeight: 80, textAlignVertical: "top" }]} />
      </View>
      {guided && <SwarmDrafter initialAgentId={pendingDrafter ?? undefined} target={target} goal={draft.goal} cwd={data.project.root} colors={c} onPending={setPendingDrafter} onBusyChange={setDrafterBusy}
        onOpenAgent={surface.navigation ? agentId => surface.navigation?.openAgent({ agentId }) : undefined}
        loadedRevision={drafterRevision}
        onResult={(proposed, goal, revision) => { setDrafterRevision(revision); changeDraft(current => fillTeamEditorDraft({ ...current, goal: current.goal || goal }, proposed)); }} />}
      {guided && draft.commonPromptText !== undefined ? <>
        {field(t("drafter.commonPath"), draft.commonPromptPath ?? "", path => changeDraft(current => updateEditorCommonPrompt(current, { path })), true, t("research.promptHint"))}
        <Text style={{ color: c.foregroundMuted }}>{t("drafter.commonText")}</Text>
        <TextInput accessibilityLabel={t("drafter.commonText")} multiline value={draft.commonPromptText} onChangeText={text => changeDraft(current => updateEditorCommonPrompt(current, { text }))} style={input} />
      </> : <PromptFilesInput packageDirectory={packageDirectory} target={target} label={t("research.commonPrompts")} files={draft.commonPromptFiles} colors={c} onChange={files => changeDraft(current => updateEditorCommonPrompts(current, files))} />}
      {storageErrors("commonPromptFiles")}
      {!!draft.recordFiles?.length && <View style={{ gap: 6 }}>
        {infoLabel(t("research.git.record"), t("research.git.recordsHint"))}
        <Text selectable style={{ color: c.foreground, fontSize: 12 }}>{draft.recordFiles.join("\n")}</Text>
      </View>}
      {storageErrors("recordFiles")}
      {data.file && <View style={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
        <Text selectable style={{ color: c.foregroundMuted, fontSize: 11, flexShrink: 1 }}>{t("research.ui.teamDefinition")}: {data.file}</Text>
        <InfoTip label={t("research.ui.teamDefinition")} text={t("research.ui.fileHint")} colors={c} />
      </View>}
    </View>}
    {visibleSection === "team" && hintPreferences && <SpawnControls key={proposalWorkspace} preferences={hintPreferences}
      onOpenAgent={surface.navigation ? agentId => surface.navigation?.openAgent({ agentId }) : undefined}
      saved={data.team?.spawnPolicy} rateStatus={data.spawnRateStatus} roles={data.team?.roles ?? []}
      pendingSpawnRole={pendingSpawnRole && (pendingSpawnRole.name || pendingSpawnRole.id)}
      beforeAllowSpawn={sharedOrchestratorRoleMembers.length > 0 ? <View style={{ gap: 4 }}>
        <Text style={{ color: c.statusWarning }}>
          {t("permissions.sharedRoleSpawnWarning", { members: sharedOrchestratorRoleMembers.join(", ") })}
        </Text>
        {orchestratorRole?.grants === undefined && <SharedRolePermissionWarning members={sharedOrchestratorRoleMembers} colors={c} />}
      </View> : undefined}
      onAllowSpawn={orchestratorRole && !busy ? () => {
        changeDraft(current => {
          const role = current.roles.find(role => role.rowKey === orchestratorRole.rowKey);
          return role ? updateEditorRole(current, role.rowKey, {
            grants: addRoleGrants(role.grants ?? defaultRoleGrants(true), ["swarm.spawn"]),
          }) : current;
        });
      } : undefined}
      hasMembers={!!data.generatedMembers?.length} colors={c} />}
    {visibleSection === "team" && proposalWorkspace && data.team && <ConcurrencyControls key={`concurrency:${proposalWorkspace}`}
      workspaceId={proposalWorkspace} saved={data.team.concurrency} status={data.concurrencyStatus} colors={c} />}
    {visibleSection === "team" && proposalWorkspace && data.team && data.automaticContinue !== undefined &&
      <AutomaticContinue key={`continue:${proposalWorkspace}`} workspaceId={proposalWorkspace} saved={data.automaticContinue} colors={c} />}
    {visibleSection === "roles" && <>
    {!draft.roles.length && <View style={{ ...card, alignItems: "center", paddingVertical: 30 }}><Icon name="Layers" size={24} color={c.foregroundMuted} /><Text style={{ color: c.foregroundMuted, fontSize: 13 }}>{t("research.ui.emptyRoles")}</Text></View>}
    {draft.roles.map((role, index) => {
      const assignedMembers = draft.members.filter(member => member.roleRowKey === role.rowKey);
      const sharedMembers = role === orchestratorRole ? sharedOrchestratorRoleMembers : assignedMembers.length > 1
        ? assignedMembers.map(member => member.name?.trim() || member.id) : [];
      return <View key={role.rowKey} style={card}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: openRole === role.rowKey }} onPress={() => setOpenRole(openRole === role.rowKey ? null : role.rowKey)} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={{ color: c.foreground, fontWeight: "600" }}>{role.name || role.id}</Text>
          <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12 }}>{role.promptFiles.join(", ") || t("research.rolePrompts")}</Text>
          <RolePermissionSummary grants={role.grants} isOrchestratorRole={role === orchestratorRole} colors={c} />
        </View><Text style={{ color: c.foregroundMuted }}>{openRole === role.rowKey ? "▾" : "▸"}</Text>
      </Pressable>
      {openRole === role.rowKey && <View style={{ gap: 10, paddingTop: 6 }}>
      {field(t("research.roleId"), role.id, id => changeDraft(current => updateEditorRole(current, role.rowKey, { id })))}
      {field(t("role.name"), role.name, name => changeDraft(current => updateEditorRole(current, role.rowKey, { name })))}
      {guided && role.promptText !== undefined ? <>
        {field(t("drafter.rolePath"), role.promptPath ?? "", path => changeDraft(current => updateEditorRolePrompt(current, role.rowKey, { path })), true, t("research.promptHint"))}
        <Text style={{ color: c.foregroundMuted }}>{t("drafter.roleText")}</Text>
        <TextInput accessibilityLabel={t("drafter.roleText")} multiline value={role.promptText} onChangeText={text => changeDraft(current => updateEditorRolePrompt(current, role.rowKey, { text }))} style={input} />
      </> : <PromptFilesInput packageDirectory={packageDirectory} target={target} label={t("research.rolePrompts")} files={role.promptFiles} colors={c} onChange={promptFiles => changeDraft(current => updateEditorRole(current, role.rowKey, { promptFiles }))} />}
      <RolePermissions grants={role.grants} isOrchestratorRole={role === orchestratorRole}
        sharedRoleMembers={sharedMembers} memberIds={memberIds} colors={c}
        onChange={grants => changeDraft(current => updateEditorRole(current, role.rowKey, { grants }))} />
      {button(t("role.remove"), () => { setOpenRole(null); changeDraft(current => removeEditorRole(current, role.rowKey)); }, false, "Trash2", true, false, true)}
      </View>}
      {!guided && role.grants && !SwarmGrantsSchema.safeParse(serializeRoleGrants(role.grants)).success &&
        <Text style={{ color: c.statusDanger }}>{t("createFlow.issues.roleGrants", { name: role.name || role.id })}</Text>}
      {!guided && unknownRoleRecipients(role.grants, memberIds).map(recipient =>
        <Text key={recipient} style={{ color: c.statusDanger }}>{t("createFlow.issues.roleRecipients", { name: role.name || role.id, recipient })}</Text>)}
      {storageErrors("roles", index)}
    </View>;
    })}
    {button(t("review.addRole"), () => { setOpenRole(draft.nextRowKey); changeDraft(addEditorRole); })}
    </>}
    {visibleSection === "members" && <>
    {!draft.members.length && <View style={{ ...card, alignItems: "center", paddingVertical: 30 }}><Icon name="Users" size={24} color={c.foregroundMuted} /><Text style={{ color: c.foregroundMuted, fontSize: 13 }}>{t("research.ui.emptyMembers")}</Text></View>}
    {draft.members.map((member, memberIndex) => {
      const mv = draftVisuals.get(member.id, member.name ?? member.id);
      const savedMember = data.team?.members.find(saved => saved.id === member.id), savedLaunch = savedMember?.launchSnapshot;
      const memberState = data.members.find(state => state.id === member.id);
      const autoVisual = buildMemberVisuals({
        members: draft.members.map(entry => {
          if (entry.rowKey !== member.rowKey) return entry;
          const { color: _omitted, ...rest } = entry;
          return rest;
        }),
        orchestratorMemberId: draft.orchestratorMemberId,
        colors: c,
        providerIcons,
      }).get(member.id, member.name ?? member.id);
      const hueLabel = member.color ? t(`research.colors.${member.color}`) : t("research.colors.auto");
      return <View key={member.rowKey} style={{ ...card, borderLeftWidth: mv.isOrchestrator ? 4.5 : 3.5, borderLeftColor: mv.avatarBg }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: openMember === member.rowKey }} onPress={() => { setOpenMember(openMember === member.rowKey ? null : member.rowKey); setProfilePicker(null); }} style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <MemberAvatar visual={mv} size={32} />
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
            {mv.isOrchestrator && <Icon name="Crown" size={12} color={mv.nameColor} />}
            <Text style={{ color: mv.nameColor, fontWeight: "700" }}>{member.name ?? member.id}</Text>
            {mv.isOrchestrator && <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 4, backgroundColor: mv.badgeBg }}><Text style={{ color: mv.nameColor, fontSize: 10, fontWeight: "700" }}>{t("orchestrator")}</Text></View>}
          </View>
          <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12 }}>{draft.roles.find(role => role.rowKey === member.roleRowKey)?.name} · {member.launchSnapshot.provider} / {member.launchSnapshot.model || t("research.selectProfile")}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 7, paddingVertical: 3, borderRadius: 10, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0 }}>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: mv.avatarBg }} />
          <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{hueLabel}</Text>
        </View>
        <Text style={{ color: c.foregroundMuted }}>{openMember === member.rowKey ? "▾" : "▸"}</Text>
      </Pressable>
      {openMember === member.rowKey && <View style={{ gap: 10, paddingTop: 6 }}>
      {field(t("research.memberId"), member.id, id => changeDraft(current => updateEditorMember(current, member.rowKey, { id })), !member.saved)}
      {field(t("research.memberName"), member.name ?? member.id, name => changeDraft(current => updateEditorMember(current, member.rowKey, { name })))}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>{draft.roles.map(role => <Pressable key={role.rowKey} accessibilityRole="button" accessibilityState={{ selected: member.roleRowKey === role.rowKey }} onPress={() => changeDraft(current => updateEditorMember(current, member.rowKey, { roleId: role.id, roleRowKey: role.rowKey }))} style={{ paddingHorizontal: 11, paddingVertical: 7, borderRadius: 16, backgroundColor: member.roleRowKey === role.rowKey ? c.surface2 : c.surface0, borderWidth: 1, borderColor: member.roleRowKey === role.rowKey ? c.accent : c.border }}><Text style={{ color: member.roleRowKey === role.rowKey ? c.accent : c.foregroundMuted, fontSize: 12 }}>{role.name || role.id}</Text></Pressable>)}</View>
      {guided && button(t("createFlow.newRole"), () => { setNewRoleFor(member.rowKey); setNewRoleName(""); }, busy, "Plus")}
      {guided && newRoleFor === member.rowKey && <View style={{ gap: 6 }}>
        {field(t("createFlow.roleName"), newRoleName, setNewRoleName)}
        {button(t("createFlow.assignRole"), () => {
          changeDraft(current => createEditorRoleForMember(current, member.rowKey, newRoleName));
          setNewRoleFor(null); setNewRoleName("");
        }, busy || !newRoleName.trim(), "Check")}
        {button(t("review.cancel"), () => setNewRoleFor(null), busy, "X")}
      </View>}
      <View style={{ gap: 6 }}>
        {infoLabel(t("research.memberColor"), t("research.memberColorHint"))}
        <MemberColorPicker
          value={member.color}
          autoVisual={autoVisual}
          colors={c}
          onChange={color => changeDraft(current => updateEditorMember(current, member.rowKey, { color }))}
        />
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <Pressable accessibilityRole="button" accessibilityLabel={t("research.selectProfile")} accessibilityState={{ expanded: profilePicker === member.rowKey }} onPress={() => setProfilePicker(profilePicker === member.rowKey ? null : member.rowKey)} style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, borderWidth: 1, borderColor: c.border, borderRadius: 9, padding: 10, backgroundColor: c.surface0 }}><Icon name="Settings2" size={15} color={c.foregroundMuted} /><Text style={{ flex: 1, color: c.foreground, fontSize: 13 }}>{data.profiles.find(profile => profile.id === member.profileBinding)?.name ?? t("research.selectProfile")}</Text><Icon name={profilePicker === member.rowKey ? "ChevronUp" : "ChevronDown"} size={14} color={c.foregroundMuted} /></Pressable>
        <InfoTip label={t("research.selectProfile")} text={t("research.launch.profileHint")} colors={c} />
      </View>
      {profilePicker === member.rowKey && <View style={{ gap: 2, borderWidth: 1, borderColor: c.border, borderRadius: 9, padding: 4, backgroundColor: c.surface0 }}><Pressable accessibilityRole="button" onPress={() => { changeDraft(current => updateEditorMember(current, member.rowKey, { profileBinding: "" })); setProfilePicker(null); }} style={{ padding: 10 }}><Text style={{ color: c.foregroundMuted, fontSize: 13 }}>{t("research.launch.manual")}</Text></Pressable>{!data.profiles.length && <Text style={{ color: c.foregroundMuted }}>{t("research.noProfiles")}</Text>}{data.profiles.map(profile => <Pressable key={profile.id} accessibilityRole="button" onPress={() => { changeDraft(current => updateEditorMember(current, member.rowKey, { profileBinding: profile.id, launchSnapshot: launchFromProfile(profile) })); setProfilePicker(null); }} style={{ flexDirection: "row", alignItems: "center", gap: 8, padding: 10, borderRadius: 6, backgroundColor: member.profileBinding === profile.id ? c.surface2 : "transparent" }}><View style={{ flex: 1, gap: 3 }}><Text style={{ color: c.foreground, fontSize: 13 }}>{profile.name}</Text><Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{profile.provider}/{profile.model ?? "—"}</Text></View>{member.profileBinding === profile.id && <Icon name="Check" size={14} color={c.accent} />}</Pressable>)}</View>}
      {data.profiles.some(profile => profile.id === member.profileBinding && canonical(launchFromProfile(profile)) !== canonical(member.launchSnapshot)) && <Text style={{ color: c.accent, fontSize: 11 }}>{t("research.launch.customized")}</Text>}
      <MemberLaunchEditor key={member.rowKey} value={member.launchSnapshot} cwd={data.project.root} colors={c}
        description={t("research.launch.sessionHint")} onChange={launchSnapshot => changeDraft(current => updateEditorMember(current, member.rowKey, { launchSnapshot }))} />
      <MemberBackupEditor value={member.backup} primary={member.launchSnapshot} cwd={data.project.root} colors={c} disabled={busy} notApplied={memberState?.conditionsNotApplied}
        issues={parsed.error?.issues.flatMap(issue => issue.path[0] === "members" && issue.path[1] === memberIndex && issue.path[2] === "backup"
          ? [{ path: issue.path.slice(3), params: "params" in issue ? issue.params as Record<string, unknown> | undefined : undefined }] : []) ?? []}
        onChange={backup => changeDraft(current => updateEditorMember(current, member.rowKey, { backup }))} />
      {savedLaunch && <SettingsLine settings={savedLaunch} saved colors={c} />}
      <CurrentMemberSettings state={memberState} launchSnapshot={savedMember && launchInUse(savedMember, memberState)} colors={c} />
      {(() => { const state = data.members.find(m => m.id === member.id); return <>
        {state?.pending && <Text style={{ color: c.statusWarning, fontSize: 11 }}>{t("research.ui.pending")}</Text>}
        {state?.error && <Text style={{ color: c.statusDanger, fontSize: 12 }}>{state.error}</Text>}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, borderTopWidth: 1, borderColor: c.border, paddingTop: 8 }}>
          <TeamAction label={t("research.coordinator")} icon="Crown" iconOnly selected={draft.orchestratorRowKey === member.rowKey} colors={c} onPress={() => changeDraft(current => ({ ...current, orchestratorRowKey: member.rowKey, orchestratorMemberId: member.id }))} />
          {state?.agentId && surface.navigation && button(t("research.history.openConversation"), () => surface.navigation?.openAgent({ agentId: state.agentId! }), false, "MessageSquare", true)}
          {state && button(t("research.resetMember"), () => setResetRow(member.rowKey), restart.isPending || transferring, "RotateCcw", true)}
          <View style={{ flex: 1 }} />
          {button(t("role.remove"), () => { setOpenMember(null); changeDraft(current => removeEditorMember(current, member.rowKey)); }, false, "Trash2", true, false, true)}
        </View>
      </>; })()}
      {resetRow === member.rowKey && <View style={{ gap: 6 }}><Text style={{ color: c.foreground }}>{t("research.resetHint")}</Text>{button(t("current.restartConfirm"), () => restart.mutate(member.id), restart.isPending || transferring, "RotateCcw", false, false, true)}{button(t("review.cancel"), () => setResetRow(null), false, "X", true)}</View>}
      </View>}
    </View>;
    })}
    {"workspaceId" in target && data.team && <MemberMigration workspaceId={target.workspaceId}
      sourceOrchestrator={data.team.orchestratorMemberId} specMembers={data.team.members}
      generatedMembers={data.generatedMembers ?? []} colors={c}
      disabled={save.isPending || transferring || remove.isPending || canonical(serializeTeamEditorDraft(draft).team) !== canonical(data.team)}
      onOpenAgent={surface.navigation ? agentId => surface.navigation?.openAgent({ agentId }) : undefined}
      onMoved={async () => {
        await invalidateTeamQueries(cache);
        await reload.mutateAsync();
        setSection("members");
      }} />}
    {button(t("research.addMember"), () => { setOpenMember(draft.nextRowKey); changeDraft(current => addEditorMember(current, guided)); })}
    {!!data.generatedMembers?.length && <View style={card}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
        <Text style={{ color: c.foreground, fontWeight: "600" }}>{t("generatedMembers.title")}</Text>
        {hintPreferences && activeGeneratedMembers.length > 0 &&
          <GuidanceTip preferences={hintPreferences} colors={c}
            label={t("generatedMembers.title")} hints={[{ id: "promote", text: t("guidance.promote") }]} />}
      </View>
      {"workspaceId" in target && data.team && <MemberPromotion workspaceId={target.workspaceId} colors={c}
        members={activeGeneratedMembers}
        disabled={save.isPending || transferring || remove.isPending || canonical(serializeTeamEditorDraft(draft).team) !== canonical(data.team)}
        onPromoted={async () => {
          await invalidateTeamQueries(cache);
          await reload.mutateAsync();
          setSection("members");
        }} />}
      {data.generatedMembers.map(member => <View key={member.id} style={{ gap: 6 }}>
        <Text style={{ color: c.foreground }}>{member.name ?? member.id} · {member.roleId}</Text>
        <SettingsLine settings={member.launchSnapshot} saved colors={c} />
        <CurrentMemberSettings state={data.members.find(state => state.id === member.id)} launchSnapshot={member.launchSnapshot} colors={c} />
        {removeId === member.id ? <>
          <Text style={{ color: c.statusWarning }}>{t("generatedMembers.confirmRemoval", { member: member.name ?? member.id })}</Text>
          {button(t("generatedMembers.remove"), () => remove.mutate(member.id), remove.isPending, "Trash2", false, false, true)}
          {button(t("review.cancel"), () => setRemoveId(null), remove.isPending, "X", true)}
        </> : button(t("generatedMembers.remove"), () => { remove.reset(); setRemoveId(member.id); }, remove.isPending, "Trash2", false, false, true)}
      </View>)}
      <KernelStopNotice stop={remove.data?.kernel} colors={c} onOpenAgent={surface.navigation ? agentId => surface.navigation?.openAgent({ agentId }) : undefined} />
      {remove.error && <Text accessibilityRole="alert" style={{ color: c.statusDanger }}>{t("generatedMembers.removeError")} {String(remove.error)}</Text>}
    </View>}
    </>}
    {(!guided || createStep === "review") && draft.roles.filter(role => !role.promptFiles.length).map(role => <Text key={role.rowKey} style={{ color: c.statusWarning }}>{t("research.emptyRolePrompts", { role: role.name || role.id })}</Text>)}
    {orchestratorCannotMessage && (visibleSection === "roles" || visibleSection === "review") &&
      <Text style={{ color: c.statusWarning }}>{t("permissions.orchestratorCannotMessage")}</Text>}
    {guided && createStep === "review" && <View style={card}>
      <Text selectable style={{ color: c.foreground }}>{draft.workspace} · {draft.id}</Text>
      {!!draft.goal && <Text selectable style={{ color: c.foreground }}>{draft.goal}</Text>}
      {!!draft.draftRationale && <View style={{ gap: 4 }}><Text style={{ color: c.foregroundMuted }}>{t("drafter.rationale")}</Text><Text selectable style={{ color: c.foreground }}>{draft.draftRationale}</Text></View>}
      {draft.roles.map(role => <Text key={role.rowKey} style={{ color: c.foregroundMuted }}>{role.name || role.id} · {role.id}{role.promptFiles.length ? ` · ${role.promptFiles.join(", ")}` : ""}</Text>)}
      {!!draft.commonPromptFiles.length && <Text style={{ color: c.foregroundMuted }}>{t("research.commonPrompts")} · {draft.commonPromptFiles.join(", ")}</Text>}
      {draft.members.map(member => <View key={member.rowKey} style={{ gap: 4 }}>
        <Text style={{ color: c.foreground }}>{member.name || member.id} · {member.roleId}{member.id === draft.orchestratorMemberId ? ` · ${t("orchestrator")}` : ""}</Text>
        <SettingsLine settings={member.launchSnapshot} saved colors={c} />
      </View>)}
      {!draft.commonPromptFiles.length && <Text style={{ color: c.statusWarning }}>{t("createFlow.noCommonPrompts")}</Text>}
    </View>}
    {!!data.team && persisted.query.isError && <View style={{ gap: 4 }}><Text style={{ color: c.statusWarning }}>{t("createDraft.restoreError")}</Text><Text selectable style={{ color: c.foregroundMuted }}>{String(persisted.query.error)}</Text></View>}
    {guided && persisted.error && <Text style={{ color: c.statusWarning }}>{t("createDraft.saveError")}</Text>}
    {guided && (createStep === "members" || createStep === "review") && catalog.status === "error" && <Text style={{ color: c.statusWarning }}>{t("drafter.catalogWarning")}</Text>}
    {guided && stepIssues.filter(issue => createStep === "review" || issue.step === createStep).map((issue, index) =>
      <Text key={`${issue.kind}:${index}`} style={{ color: c.statusDanger }}>
        {issue.kind === "roleRecipients"
          ? t("createFlow.issues.roleRecipients", { name: issue.name, recipient: issue.recipient })
          : t(`createFlow.issues.${issue.kind}`, { name: issue.name })}
      </Text>)}
    {guided && <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
      {createStep !== "team" && button(t("createFlow.back"), () => setCreateStep(CREATE_STEPS[CREATE_STEPS.indexOf(createStep) - 1]!), busy, "ArrowLeft")}
      {createStep !== "review" && button(t("createFlow.next"), () => setCreateStep(CREATE_STEPS[CREATE_STEPS.indexOf(createStep) + 1]!), busy || !!pendingDrafter, "ArrowRight")}
    </View>}
    {duplicateRoleId && <Text style={{ color: c.statusDanger, fontSize: 12 }}>{t("research.ui.duplicateRoleId")}</Text>}
    {!guided && !parsed.success && <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t(needsLaunchSettings ? "research.ui.chooseProfiles" : "research.ui.requiredSettings")}</Text>}
    {save.isPending && <Text style={{ color: c.foregroundMuted }}>{t("research.applying")}</Text>}
    {saved && <Text style={{ color: c.statusSuccess }}>{t("research.saved")}</Text>}
    {save.isSuccess && save.data.warnings?.map(warning => <Text accessibilityRole="alert" key={warning} style={{ color: c.statusWarning }}>{t(`applyWarnings.${warning}`)}</Text>)}
    {save.isSuccess && !!save.data.staleSessionsArchived?.length && <Text accessibilityRole="alert" style={{ color: c.foregroundMuted }}>
      {t("research.ui.staleSessionsArchived", { ids: save.data.staleSessionsArchived.join(", ") })}
    </Text>}
    {(restart.error || reload.error || cancelCreation.error) && <Text style={{ color: c.statusDanger }}>{String(restart.error ?? reload.error ?? cancelCreation.error)}</Text>}
    </ScrollView>
  </View>;
}
