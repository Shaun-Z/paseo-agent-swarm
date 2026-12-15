import { CreateDraftBadge } from "./client/CreateDraftBadge";
import type { PluginButtonRegistration, PluginClientContext, PluginText } from "@getpaseo/plugin/client";
import { DeliveryTimeline, DeliveryTimelineSchema } from "./client/ConcurrencyControls";
import { AgentDashboard } from "./client/AgentDashboard";
import { messages } from "./client/i18n";
import { TeamHeaderIcon, TeamHeaderPopover } from "./client/TeamHeaderButton";
import { TeamPanel } from "./client/TeamPanel";
import { ProviderErrorsSettings } from "./client/ProviderErrorsSettings";
import { ShadowPanel } from "./client/ShadowPanel";
import { KernelPanel } from "./client/KernelPanel";
import { KernelPanelLink } from "./client/KernelNotice";
import { subscribeTeamChanges } from "./client/team-cache";
import { SCREEN_ID, TeamScreen, TeamSidebarItem } from "./client/TeamScreen";
import { teamProjectsRpc } from "./shared/research-rpc";

export default function contribute(client: PluginClientContext) {
  client.addWorkspaceRowBadgeItem?.({ id: "swarm-create-draft", title: messages.message("createDraft.badge"), icon: "Pencil", Component: CreateDraftBadge });
  client.addTimelineRenderer({ kind: "swarm-message-delivery", version: 1, schema: DeliveryTimelineSchema, Component: DeliveryTimeline });
  client.addWorkspacePanel({
    id: "agent-dashboard",
    title: messages.message("dashboardTitle"),
    icon: "Network",
    locations: ["workspace", "explorer"],
    Component: props => (
      <KernelPanelLink.Provider value={() => client.openPanel("swarm-kernel", { workspaceId: props.workspaceId })}>
        <AgentDashboard
          {...props}
          openConfiguration={() => client.openPanel("team", { workspaceId: props.workspaceId })}
          openShadow={() => client.openPanel("swarm-shadow", { workspaceId: props.workspaceId })}
        />
      </KernelPanelLink.Provider>
    ),
  });
  client.addWorkspacePanel({ id: "team", title: messages.message("panelTitle"), icon: "Users", locations: ["workspace"], Component: props => <KernelPanelLink.Provider value={() => client.openPanel("swarm-kernel", { workspaceId: props.workspaceId })}><TeamPanel {...props} openDashboard={() => client.openPanel("agent-dashboard", { workspaceId: props.workspaceId })} /></KernelPanelLink.Provider> });
  client.addWorkspacePanel({ id: "swarm-shadow", title: messages.message("shadow.title"), icon: "Activity", locations: ["workspace"],
    Component: props => <KernelPanelLink.Provider value={() => client.openPanel("swarm-kernel", { workspaceId: props.workspaceId })}><ShadowPanel {...props} /></KernelPanelLink.Provider> });
  client.addWorkspacePanel({ id: "swarm-kernel", title: messages.message("kernelPanel.title"), icon: "Server", locations: ["workspace"],
    Component: props => <KernelPanel {...props} openShadow={() => client.openPanel("swarm-shadow", { workspaceId: props.workspaceId })} /> });
  client.addScreen({ id: SCREEN_ID, title: messages.message("commandTitle"), Component: (props) => <TeamScreen {...props} openTeamPanel={(workspaceId) => client.openPanel("team", { workspaceId })} openPanel={(panel, workspaceId) => client.openPanel(panel, { workspaceId })} /> });
  client.addSettingsScreen({ id: "provider-errors", title: messages.message("providerErrors.title"), icon: "Plug", Component: ProviderErrorsSettings });
  client.addSidebarHeaderItem({ id: "team", title: messages.message("commandTitle"), Component: TeamSidebarItem });
  client.addCommandCenterItem({
    id: "team",
    title: messages.message("commandTitle"),
    icon: "Users",
    keywords: ["team", "agents", "orchestrator", "팀", "에이전트", "チーム", "エージェント", "团队", "智能体", "swarm", "스웜", "スウォーム", "蜂群", "集群"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("team");
    },
  });
  client.addCommandCenterItem({
    id: "agent-dashboard",
    title: messages.message("dashboardTitle"),
    icon: "Network",
    keywords: ["dashboard", "activity", "graph", "feed", "chat", "messages", "threads", "cite", "대시보드", "피드", "스레드", "대화", "ダッシュボード", "フィード", "スレッド", "仪表盘", "消息流", "群聊", "线程"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("agent-dashboard");
    },
  });

  const buttons = new Map<string, { reg: PluginButtonRegistration<PluginText>; label: string | undefined }>();
  let disposed = false;
  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;
  let queued = false;

  const syncHeaderButtons = async () => {
    if (disposed) return;
    if (inFlight) {
      queued = true;
      return;
    }
    inFlight = true;
    try {
      const projects = await client.rpc(teamProjectsRpc, {});
      if (disposed) return;
      const activeWorkspaceIds = new Set<string>();
      for (const project of projects) {
        for (const team of project.teams) {
          if (team.workspaceId) activeWorkspaceIds.add(team.workspaceId);
        }
      }
      for (const [workspaceId, entry] of [...buttons.entries()]) {
        if (!activeWorkspaceIds.has(workspaceId)) {
          entry.reg.remove();
          buttons.delete(workspaceId);
        }
      }
      for (const workspaceId of activeWorkspaceIds) {
        if (buttons.has(workspaceId)) continue;
        const entry: { reg: PluginButtonRegistration<PluginText>; label: string | undefined } = {
          reg: undefined!,
          label: undefined,
        };
        entry.reg = client.addHeaderButton({
          id: "team-members",
          workspaceId,
          button: {
            title: messages.message("research.header.title"),
            icon: props => (
              <TeamHeaderIcon
                {...props}
                client={client}
                onLabelChange={label => {
                  if (disposed || entry.label === label) return;
                  entry.label = label;
                  entry.reg.update({ label });
                }}
              />
            ),
            behavior: {
              kind: "popover",
              Content: props => <TeamHeaderPopover {...props} client={client} />,
            },
          },
        });
        buttons.set(workspaceId, entry);
      }
    } catch {
      // Keep current header registrations if the host RPC is temporarily unavailable.
    } finally {
      inFlight = false;
      if (queued && !disposed) {
        queued = false;
        void syncHeaderButtons();
      }
    }
  };

  const scheduleSync = () => {
    if (disposed || syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = undefined;
      void syncHeaderButtons();
    }, 600);
  };

  void syncHeaderButtons();
  const offs = [
    subscribeTeamChanges(() => { void syncHeaderButtons(); }),
    client.paseo.workspaces.subscribe(scheduleSync),
    client.paseo.projects.subscribe(scheduleSync),
    client.paseo.agents.subscribe(scheduleSync),
  ];

  return () => {
    disposed = true;
    if (syncTimer) clearTimeout(syncTimer);
    for (const off of offs) off();
    for (const entry of buttons.values()) entry.reg.remove();
    buttons.clear();
  };
}
