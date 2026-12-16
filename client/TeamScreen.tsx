import { useCreateDraftList } from "./CreateDraftBadge";
import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { researchCreateDraftDiscardRpc } from "../shared/create-draft";
import { activityCounts, filterForest, forestActivityCounts, type ActivityFilter, type AgentForest, type AgentNode } from "../shared/agent-tree";
import { DASHBOARD_DENSITIES } from "../shared/dashboard-density";
import { messages } from "./i18n";
import { teamDeletePreviewRpc, teamDeleteRpc, teamProjectsRpc, teamReconnectRpc, teamRestoreRpc } from "../shared/research-rpc";
import { AgentDashboardView, DEFAULT_STATE, useDashboardData, type DashboardState } from "./AgentDashboard";
import { TeamEditor } from "./TeamPanel";
import { CREATE_DRAFTS_KEY, invalidateTeamQueries, PROJECT_TEAMS_KEY } from "./team-cache";
import { InfoTipHost } from "./InfoTipHost";
import { Button, MenuButton, Segmented, Toggle } from "./kit/controls";
import { Dialog } from "./kit/Dialog";
import { Card, Disclosure, EmptyState, Notice, Page, Row, Section, SwitchRow } from "./kit/layout";
import type { MenuEntry } from "./kit/Menu";
import { shortenMiddle } from "./kit/text";
import { KitProvider, space, type, useKit } from "./kit/theme";
import { type ProjectEntry, SwarmCard, type SwarmEntry } from "./SwarmCard";

export const SCREEN_ID = "team";

/** Every project and its teams, refetched when the host's projects change. */
function useProjectTeams() {
  const list = useRpc(teamProjectsRpc);
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  useEffect(() => paseo.projects.subscribe(() => void queryClient.invalidateQueries({ queryKey: PROJECT_TEAMS_KEY })), [paseo, queryClient]);
  return useQuery({ queryKey: PROJECT_TEAMS_KEY, queryFn: () => list({}) });
}

export function TeamSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const { t } = useTranslation(messages);
  return <SidebarRow icon="Users" label={t("commandTitle")} active={currentScreen?.screenId === SCREEN_ID} onPress={() => openScreen({ screenId: SCREEN_ID })} />;
}

/** Browse every project's agent swarms, open an existing swarm's panel, or create a new swarm. */
type TeamScreenProps = PluginScreenProps & { openTeamPanel?: (workspaceId: string) => void; openPanel?: (panel: "agent-dashboard" | "swarm-kernel", workspaceId: string) => void };
/** More projects than this without a swarm are folded. */
const SHOWN_EMPTY_PROJECTS = 5;
export function TeamScreen(props: TeamScreenProps) {
  return <KitProvider colors={props.theme.colors} compact={props.layout.compact}><InfoTipHost><TeamScreenContent {...props} /></InfoTipHost></KitProvider>;
}
function TeamScreenContent({ theme, layout, navigation, openTeamPanel, openPanel }: TeamScreenProps) {
  const { colors } = useKit();
  const { t } = useTranslation(messages);
  const projects = useProjectTeams();
  const drafts = useCreateDraftList();
  const [resumeWorkspaceId, setResumeWorkspaceId] = useState<string | null>(null);
  const [listWidth, setListWidth] = useState(0);
  const columns = layout.compact || listWidth < 720 ? 1 : listWidth < 1120 ? 2 : 3;
  const toast = useToast();
  const [projectId, setProjectId] = useState<string | null>(null);
  const [tab, setTab] = useState<"teams" | "agents">("teams");
  const [dashState, setDashState] = useState<DashboardState>(DEFAULT_STATE);
  const dashboard = useDashboardData(dashState.showClosed);
  const [closedByProject, setClosedByProject] = useState<Record<string, string[]>>({});
  const allAgents = useMemo(() => (dashboard.agents.data?.entries ?? []).map((entry) => entry.agent), [dashboard.agents.data]);
  const agentCounts = activityCounts(allAgents);
  const agentTotal = agentCounts.working + agentCounts.awaiting + agentCounts.idle;
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>("all");
  const [forestByProject, setForestByProject] = useState<Record<string, AgentForest>>({});
  const agentSections = useMemo(() => (projects.data ?? []).flatMap((project) => {
    const ids = project.workspaces.map((workspace) => workspace.id);
    const scope = new Set(ids);
    return allAgents.some((agent) => scope.has(agent.workspaceId ?? "") && (dashState.showClosed || !agent.archivedAt)) ? [{ project, ids }] : [];
  }), [projects.data, allAgents, dashState.showClosed]);
  const counts = forestActivityCounts(agentSections.flatMap(({ project }) => forestByProject[project.id] ?? []));
  // A section is shown unless its forest is known and has no tree matching the filter; hidden ones stay mounted so they keep reporting.
  const shownSections = agentSections.filter(({ project }) => {
    const forest = forestByProject[project.id];
    if (!forest) return activityFilter === "all";
    const filtered = filterForest(forest, activityFilter);
    return filtered.trees.length + filtered.solo.length > 0 || activityFilter === "all";
  });
  const hiddenSections = agentSections.filter((section) => !shownSections.includes(section));
  // Shown sections fill the columns, each into the lightest one; a section's weight comes from its reported (filtered) forest.
  const countNodes = (node: AgentNode): number => 1 + node.children.reduce((sum, child) => sum + countNodes(child), 0);
  // No more columns than projects to show, so one project has the full width.
  const sectionColumns: (typeof shownSections)[] = Array.from({ length: Math.max(1, Math.min(columns, shownSections.length)) }, () => []);
  const sectionWeights = sectionColumns.map(() => 0);
  for (const section of shownSections) {
    const forest = forestByProject[section.project.id];
    const filtered = forest ? filterForest(forest, activityFilter) : undefined;
    const lightest = sectionWeights.indexOf(Math.min(...sectionWeights));
    sectionColumns[lightest]!.push(section);
    sectionWeights[lightest]! += 3 + (filtered ? [...filtered.trees, ...filtered.solo].reduce((sum, node) => sum + countNodes(node), 0) : 0);
  }
  const closedIds = useMemo(() => [...new Set(Object.values(closedByProject).flat())], [closedByProject]);
  const queryClient = useQueryClient();
  const discardDraft = useRpc(researchCreateDraftDiscardRpc);
  const discardedDraft = useMutation({
    mutationFn: (target: { projectId: string; workspaceId: string }) => discardDraft(target),
    onError: () => toast.error(t("createDraft.discardError")),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: CREATE_DRAFTS_KEY }),
  });
  const remove = useRpc(teamDeleteRpc);
  const readDeletePreview = useRpc(teamDeletePreviewRpc);
  const reconnect = useRpc(teamReconnectRpc);
  const restore = useRpc(teamRestoreRpc);
  const [discarding, setDiscarding] = useState<{ projectId: string; workspaceId: string; projectName: string } | null>(null);
  const [allEmptyShown, setAllEmptyShown] = useState(false);
  const [confirming, setConfirming] = useState<{ projectId: string; file: string } | null>(null);
  const [keepRecords, setKeepRecords] = useState(true);
  const [archiveWorkspace, setArchiveWorkspace] = useState(false);
  const deletePreview = useQuery({
    queryKey: ["workspace-agents", "delete-preview", confirming],
    queryFn: () => readDeletePreview(confirming!),
    enabled: confirming !== null,
  });
  const [reconnecting, setReconnecting] = useState<{ projectId: string; file: string } | null>(null);
  const invalidateTeams = () => { void invalidateTeamQueries(queryClient); };
  const deleted = useMutation({
    mutationFn: (team: { projectId: string; file: string; keepRecords: boolean; archiveWorkspace: boolean }) => remove(team),
    onSuccess: (result) => {
      if (result.failures.length) toast.error(t("screen.deleteFailed", { failure: result.failures.join("; ") }));
      if (result.fileFailures.length) toast.error(t("screen.deleteFileFailed", { failure: result.fileFailures.join("; ") }));
      for (const workspace of result.workspaceResults) {
        if (workspace.status === "failed") toast.error(t("screen.deleteWorkspaceFailed", { workspace: workspace.title, reason: workspace.reason ?? "" }));
        if (workspace.status === "skipped") toast.show(t("screen.deleteWorkspaceSkipped", { workspace: workspace.title }));
      }
      setConfirming(null);
      invalidateTeams();
    },
    onError: (error) => toast.error(String(error)),
  });
  const reconnected = useMutation({
    mutationFn: (input: { projectId: string; file: string; workspaceId: string }) => reconnect(input),
    onSuccess: (result) => {
      if (!result.ok) {
        toast.error(result.errors.join("; "));
        return;
      }
      setReconnecting(null);
      invalidateTeams();
    },
    onError: (error) => toast.error(String(error)),
  });

  const openApplied = (result: RpcOutput<typeof teamRestoreRpc>) => {
    setProjectId(null);
    navigation?.openWorkspace({ workspaceId: result.workspaceId });
    openTeamPanel?.(result.workspaceId);
  };
  const restored = useMutation({
    mutationFn: (input: { projectId: string; file: string }) => restore(input),
    onSuccess: (result) => {
      setReconnecting(null);
      invalidateTeams();
      openApplied(result);
    },
    onError: (error) => toast.error(String(error)),
  });
  const reconnectBusy = reconnected.isPending || restored.isPending;

  if (projectId || resumeWorkspaceId) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        <View style={{ flexDirection: "row", padding: layout.compact ? space.md : space.xl, paddingBottom: 0 }}>
          <Button kind="plain" icon="ArrowLeft" label={t("screen.back")} onPress={() => { setProjectId(null); setResumeWorkspaceId(null); }} />
        </View>
        <TeamEditor
          theme={theme}
          layout={layout}
          navigation={navigation}
          target={resumeWorkspaceId ? { workspaceId: resumeWorkspaceId } : { projectId: projectId! }}
          onApplied={openApplied}
        />
      </View>
    );
  }

  const list = projects.data ?? [], small = { ...type.small, color: colors.muted }, body = { ...type.body, color: colors.text };
  const find = (target: { projectId: string; file: string } | null) => {
    const project = list.find(({ id }) => id === target?.projectId), team = project?.teams.find(({ file }) => file === target?.file);
    return project && team ? { project, team } : undefined;
  };
  const swarms = list.flatMap(project => project.teams.map(team => ({ project, team })));
  const swarmRows = Array.from({ length: Math.ceil(swarms.length / columns) }, (_, row) => swarms.slice(row * columns, (row + 1) * columns));
  const emptyProjects = list.filter(project => !project.teams.length);
  const foldEmpty = emptyProjects.length > SHOWN_EMPTY_PROJECTS && !allEmptyShown;
  const problems = list.filter(project => project.errors.length || project.bindingWarnings?.length || project.titleConflicts?.length);
  const measure = (event: { nativeEvent: { layout: { width: number } } }) => {
    const width = Math.round(event.nativeEvent.layout.width);
    setListWidth((current) => current === width ? current : width);
  };

  const startDelete = (project: ProjectEntry, team: SwarmEntry) => { setKeepRecords(true); setArchiveWorkspace(false); setConfirming({ projectId: project.id, file: team.file }); };
  const menuOf = (project: ProjectEntry, team: SwarmEntry): MenuEntry[] => {
    const id = team.workspaceId;
    return [
      ...(id ? [{ id: "settings", icon: "Settings", label: t("screen.openSettings"), onPress: () => openTeamPanel?.(id) }] : []),
      ...(id && openPanel ? [
        { id: "dashboard", icon: "Network", label: t("dashboardTitle"), onPress: () => openPanel("agent-dashboard", id) },
        { id: "kernel", icon: "Server", label: t("kernelPanel.title"), onPress: () => openPanel("swarm-kernel", id) },
      ] : []),
      { id: "delete", icon: "Trash2", label: t("screen.deleteYes"), danger: true, onPress: () => { if (!deleted.isPending) startDelete(project, team); } },
    ];
  };
  const newSwarm = !list.length ? null : list.length === 1
    ? <Button kind="primary" icon="Plus" label={t("screen.newTeam")} onPress={() => setProjectId(list[0]!.id)} />
    : <MenuButton kind="primary" icon="Plus" label={t("screen.newTeam")} menuLabel={t("screen.chooseProject")}
      entries={list.map(project => ({ id: project.id, label: project.name, detail: shortenMiddle(project.root), onPress: () => setProjectId(project.id) }))} />;

  // A project with an error may have a definition that could not be read, so the page does not say that there is none.
  const nothingYet = !!projects.data && !projects.isError && !swarms.length && !list.some(project => project.errors.length);
  const swarmView = () => <>
    {(drafts.isError || !!drafts.data?.warnings?.length || problems.length > 0) && <View style={{ gap: space.md }}>
      {drafts.isError && <Notice tone="danger" text={t("createDraft.listError")} />}
      {drafts.data?.warnings?.map(warning => {
        const name = list.find(project => project.id === warning.projectId)?.name ?? warning.projectId;
        return <Notice key={`${warning.projectId}:${warning.path}`} tone="warning" title={name} text={t("createDraft.recordWarning")} detail={`${warning.path}\n${warning.message}`} />;
      })}
      {problems.flatMap(project => [
        ...project.errors.map(error => <Notice key={`${project.id}:${error}`} tone="danger" title={project.name} text={error} />),
        ...(project.bindingWarnings ?? []).map(path => <Notice key={`${project.id}:${path}`} tone="warning" title={project.name} text={t("research.runtimeBindingWarning", { path })} />),
        ...(project.titleConflicts ?? []).map((pair, index) => <Notice key={`${project.id}:title:${index}`} tone="warning" title={project.name} text={t("research.workspaceTitleConflict", pair)} />),
      ])}
    </View>}
    {!!drafts.data?.drafts?.length && <Section title={t("createDraft.title")}><Card rows>
      {drafts.data.drafts.map(draft => <Row key={JSON.stringify(draft.target)} title={`${draft.projectName} · ${draft.workspace}`} detail={draft.teamId} trailing={<Button label={t("createDraft.resume")} onPress={() => {
        if ("workspaceId" in draft.target) {
          navigation?.openWorkspace({ workspaceId: draft.target.workspaceId });
          if (openTeamPanel) openTeamPanel(draft.target.workspaceId); else setResumeWorkspaceId(draft.target.workspaceId);
        } else setProjectId(draft.target.projectId);
      }} />} />)}
    </Card></Section>}
    {!!drafts.data?.staleDrafts?.length && <Section title={t("createDraft.staleTitle")}><Card rows>
      {drafts.data.staleDrafts.map(({ projectId, projectName, workspaceId, updatedAt }) => <Row key={`${projectId}:${workspaceId}`} title={`${projectName} · ${workspaceId}`} detail={t("createDraft.updatedAt", { date: new Date(updatedAt).toLocaleString() })}
        trailing={<Button label={t("createDraft.discard")} disabled={discardedDraft.isPending} onPress={() => setDiscarding({ projectId, workspaceId, projectName })} />} />)}
    </Card></Section>}
    {nothingYet && <EmptyState title={t(list.length ? "screen.noTeams" : "screen.noProjects")} text={t(list.length ? "screen.intro" : "screen.noProjectsHint")} action={newSwarm} />}
    {swarms.length > 0 && <View style={{ gap: space.md }} onLayout={measure}>
      {swarmRows.map((row, index) => <View key={index} style={{ flexDirection: "row", gap: space.md }}>
        {Array.from({ length: columns }, (_, column) => row[column]).map((swarm, column) => <View key={column} style={{ flex: 1, minWidth: 0 }}>
          {swarm && <SwarmCard {...swarm} width={(listWidth - (columns - 1) * space.md) / columns} activity={activityCounts(allAgents.filter(agent => agent.workspaceId === swarm.team.workspaceId))} menu={menuOf(swarm.project, swarm.team)}
            opens={t(openPanel ? "research.ui.openDashboard" : "screen.openSettings")} onOpen={() => { const id = swarm.team.workspaceId!; if (openPanel) openPanel("agent-dashboard", id); else openTeamPanel?.(id); }} reconnectDisabled={reconnectBusy} onReconnect={() => { restored.reset(); setReconnecting({ projectId: swarm.project.id, file: swarm.team.file }); }} />}
        </View>)}
      </View>)}
    </View>}
    {emptyProjects.length > 0 && <Section title={t("screen.emptyProjects")} count={emptyProjects.length}><Card rows>
      {(foldEmpty ? emptyProjects.slice(0, SHOWN_EMPTY_PROJECTS) : emptyProjects).map(project => <Row key={project.id} title={project.name} detail={project.root} selectable
        trailing={<Button label={t("screen.createSwarm")} accessibilityLabel={t("screen.createSwarmFor", { project: project.name })} onPress={() => setProjectId(project.id)} />} />)}
      {foldEmpty && <Row title={t("screen.showAll", { count: emptyProjects.length })} onPress={() => setAllEmptyShown(true)} />}
    </Card></Section>}
  </>;

  const renderSection = ({ project, ids }: { project: (typeof agentSections)[number]["project"]; ids: string[] }) => (
    <Card key={project.id} flush>
      <View style={{ padding: space.lg, paddingBottom: 0, gap: space.line }}>
        <Text style={{ ...type.card, color: colors.text }}>{project.name}</Text>
        <Text numberOfLines={1} ellipsizeMode="middle" style={small}>{project.root}</Text>
      </View>
      <AgentDashboardView
        data={dashboard}
        workspaceIds={ids}
        state={dashState}
        setState={setDashState}
        open={navigation ? (id: string) => navigation.openAgent({ agentId: id }) : undefined}
        embedded
        activityFilter={activityFilter}
        reportForest={(forest) => setForestByProject((current) => current[project.id] === forest ? current : { ...current, [project.id]: forest })}
        reportClosed={(closed) => setClosedByProject((current) => current[project.id]?.join("\n") === closed.join("\n") ? current : { ...current, [project.id]: closed })}
      />
    </Card>
  );
  const agentView = () => <>
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.md }}>
      <Segmented<ActivityFilter> label={t("screen.agentFilter")} value={activityFilter} onChange={setActivityFilter}
        options={(["all", "working", "awaiting", "idle"] as const).map(id => ({ value: id, label: t(id === "all" ? "screen.filterAll" : `screen.${id}`, { count: counts[id] }) }))} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, maxWidth: "100%", ...(!layout.compact && { marginLeft: "auto" }) }}>
        <MenuButton label={`${t("density.label")}: ${t(`density.${dashState.density}`)}`} menuLabel={t("density.label")}
          entries={DASHBOARD_DENSITIES.map(density => ({ id: density, label: t(`density.${density}`), checked: density === dashState.density, onPress: () => setDashState({ ...dashState, density }) }))} />
        <Toggle label={t("showClosed")} value={dashState.showClosed} onValueChange={showClosed => setDashState({ ...dashState, showClosed })} />
        {dashState.showClosed && dashState.dismissed.length > 0 && <Button kind="plain" label={t("restoreHidden", { count: dashState.dismissed.length })} onPress={() => setDashState({ ...dashState, dismissed: [] })} />}
        {dashState.showClosed && closedIds.length > 0 && <Button kind="plain" label={t("hideAllClosed", { count: closedIds.length })} onPress={() => setDashState({ ...dashState, dismissed: [...new Set([...dashState.dismissed, ...closedIds])] })} />}
      </View>
    </View>
    {agentSections.length > 0 && shownSections.length === 0 ? <Text style={small}>{t("screen.noMatchingAgents")}</Text> : null}
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.md }} onLayout={measure}>
      {sectionColumns.map((column, index) => (
        <View key={index} style={{ flex: 1, minWidth: 0, gap: space.md }}>
          {column.map(renderSection)}
        </View>
      ))}
    </View>
    {hiddenSections.length ? <View style={{ display: "none" }}>{hiddenSections.map(renderSection)}</View> : null}
  </>;

  const busyLine = (text: string) => <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}><ActivityIndicator color={colors.accent} /><Text style={small}>{text}</Text></View>;
  const paths = (path: string) => <Text key={path} selectable style={small}>{path}</Text>;
  // The file of a swarm is relative, and two projects can have swarms of the same name.
  const where = (project: ProjectEntry) => <View style={{ gap: space.line }}>
    <Text selectable style={{ ...type.strong, color: colors.text }}>{project.name}</Text>
    <Text selectable style={small}>{project.root}</Text>
  </View>;
  const lost = find(reconnecting), doomed = find(confirming);
  const occupiedWorkspaces = new Set(lost?.project.teams.map((team) => team.workspaceId).filter((id) => id != null));
  const reconnectWorkspaces = lost?.project.workspaces.filter((workspace) => !occupiedWorkspaces.has(workspace.id)) ?? [];
  return <>
    <Page title={t("screen.title")} subtitle={swarms.length ? t("screen.subtitle", { count: list.length - emptyProjects.length, swarms: t("screen.swarmCount", { count: swarms.length }) }) : undefined}
      action={tab === "teams" && nothingYet ? null : newSwarm}>
      <Segmented<typeof tab> label={t("screen.views")} value={tab} onChange={setTab} options={[{ value: "teams", label: t("screen.tabTeams") }, { value: "agents", label: t("screen.allAgents", { count: agentTotal }) }]} />
      {projects.isLoading ? <Text style={small}>{t("loading")}</Text> : null}
      {projects.error ? <Notice tone="danger" text={String(projects.error)} /> : null}
      {tab === "agents" ? agentView() : swarmView()}
    </Page>

    <Dialog title={t("screen.reconnectTitle", { name: lost?.team.orchestratorWorkspace ?? "" })} open={!!lost && !lost.team.workspaceId} onClose={() => setReconnecting(null)} cancel={t("review.cancel")} cancelDisabled={reconnectBusy}>
      {lost && <>
        {where(lost.project)}
        <Text style={body}>{t("screen.reconnectPick")}</Text>
        {!reconnectWorkspaces.length ? <Text style={small}>{t("screen.noWorkspaceToPick")}</Text> : null}
        <Card rows>
          {reconnectWorkspaces.map((workspace) => <Row key={workspace.id} title={workspace.title} disabled={reconnectBusy} onPress={() => reconnected.mutate({ projectId: lost.project.id, file: lost.team.file, workspaceId: workspace.id })} />)}
          <Row title={t("screen.startNewWorkspace")} disabled={reconnectBusy} onPress={() => restored.mutate({ projectId: lost.project.id, file: lost.team.file })} />
        </Card>
        {reconnectBusy ? busyLine(t(restored.isPending ? "result.applying" : "loading")) : null}
        {restored.error && restored.variables?.projectId === lost.project.id && restored.variables.file === lost.team.file ? <Notice inCard tone="danger" text={String(restored.error)} /> : null}
      </>}
    </Dialog>

    <Dialog title={t("screen.deleteTitle", { name: doomed?.team.orchestratorWorkspace ?? "" })} open={!!doomed} onClose={() => setConfirming(null)} cancel={t("review.cancel")} cancelDisabled={deleted.isPending}
      action={{ kind: "danger", label: t("screen.deleteNamed", { name: doomed?.team.orchestratorWorkspace ?? "" }), busy: deleted.isPending, disabled: deleted.isPending || deletePreview.isFetching || deletePreview.isError || !deletePreview.data,
        onPress: () => { if (confirming) deleted.mutate({ ...confirming, keepRecords, archiveWorkspace }); } }}>
      {confirming && <>
        {doomed && where(doomed.project)}
        <Text style={body}>{t("screen.deleteConfirm", { file: confirming.file })}</Text>
        {deletePreview.isFetching ? busyLine(t("loading")) : null}
        {deletePreview.error ? <Notice inCard tone="danger" text={String(deletePreview.error)} /> : null}
        {deletePreview.data ? <>
          <Text style={body}>{t("screen.deleteSessions", { count: deletePreview.data.sessions.count })}</Text>
          <Card rows>
            <SwitchRow label={t("screen.deleteKeepRecords")} hint={t(keepRecords ? "screen.deleteRecordsKept" : "screen.deleteRecordsRemoved")} value={keepRecords} onValueChange={setKeepRecords} disabled={deleted.isPending} />
            <SwitchRow label={t("screen.deleteArchiveWorkspace")} value={archiveWorkspace} onValueChange={setArchiveWorkspace} disabled={deleted.isPending || !deletePreview.data.workspaces.length}
              hint={[...deletePreview.data.workspaces.filter(workspace => workspace.available).map(workspace => workspace.title), t(archiveWorkspace ? "screen.deleteWorkspaceNoRollback" : "screen.deleteWorkspaceStays")].join("\n")} />
          </Card>
          {deletePreview.data.workspaces.map(workspace => !workspace.available
            ? <Notice key={workspace.id} inCard tone="info" text={t("screen.deleteWorkspaceSkipped", { workspace: workspace.title })} detail={workspace.reason} />
            : workspace.otherAgentCount > 0 ? <Notice key={workspace.id} inCard tone="danger" text={t("screen.deleteWorkspaceWarning", { workspace: workspace.title, count: workspace.otherAgentCount })} /> : null)}
          <Card rows>
            <Disclosure title={t("screen.deleteConfigs")} count={deletePreview.data.configPaths.length}>{deletePreview.data.configPaths.map(paths)}</Disclosure>
            {deletePreview.data.recordPaths.length > 0 && <Disclosure title={t("screen.deleteRecords")} count={deletePreview.data.recordPaths.length}>{deletePreview.data.recordPaths.map(paths)}</Disclosure>}
            {deletePreview.data.externalPaths.length > 0 && <Disclosure title={t("screen.deleteExternalFiles")} count={deletePreview.data.externalPaths.length}>{deletePreview.data.externalPaths.map(paths)}</Disclosure>}
            {!!deletePreview.data.remainingPackagePaths?.length && <Disclosure title={t("swarmPackage.remains")} count={deletePreview.data.remainingPackagePaths.length}>{deletePreview.data.remainingPackagePaths.map(paths)}</Disclosure>}
          </Card>
        </> : null}
      </>}
    </Dialog>

    <Dialog title={t("createDraft.discardTitle")} open={!!discarding} onClose={() => setDiscarding(null)} cancel={t("review.cancel")}
      action={{ kind: "danger", label: t("createDraft.discard"), disabled: discardedDraft.isPending, onPress: () => {
        if (discarding) discardedDraft.mutate({ projectId: discarding.projectId, workspaceId: discarding.workspaceId });
        setDiscarding(null);
      } }}>
      {discarding && <Text style={body}>{t("createDraft.discardBody", { project: discarding.projectName, workspace: discarding.workspaceId })}</Text>}
    </Dialog>
  </>;
}
