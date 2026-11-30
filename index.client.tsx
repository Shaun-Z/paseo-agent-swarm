import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AgentDashboard } from "./client/AgentDashboard";
import { messages } from "./client/i18n";
import { TeamFeedPanel } from "./client/TeamFeedPanel";
import { TeamPanel } from "./client/TeamPanel";
import { SCREEN_ID, TeamScreen, TeamSidebarItem } from "./client/TeamScreen";

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "agent-dashboard",
    title: messages.message("dashboardTitle"),
    icon: "Network",
    locations: ["workspace", "explorer"],
    Component: props => (
      <AgentDashboard
        {...props}
        openConfiguration={() => client.openPanel("team", { workspaceId: props.workspaceId })}
        openFeed={() => client.openPanel("team-feed", { workspaceId: props.workspaceId, location: "explorer" })}
      />
    ),
  });
  client.addWorkspacePanel({
    id: "team-feed",
    title: messages.message("feedTitle"),
    icon: "MessagesSquare",
    locations: ["explorer", "workspace"],
    Component: props => (
      <TeamFeedPanel
        {...props}
        openConfiguration={() => client.openPanel("team", { workspaceId: props.workspaceId })}
        openDashboard={() => client.openPanel("agent-dashboard", { workspaceId: props.workspaceId })}
      />
    ),
  });
  client.addWorkspacePanel({ id: "team", title: messages.message("panelTitle"), icon: "Users", locations: ["workspace"], Component: props => <TeamPanel {...props} openDashboard={() => client.openPanel("agent-dashboard", { workspaceId: props.workspaceId })} /> });
  client.addScreen({ id: SCREEN_ID, title: messages.message("commandTitle"), Component: (props) => <TeamScreen {...props} openTeamPanel={(workspaceId) => client.openPanel("team", { workspaceId })} /> });
  client.addSidebarHeaderItem({ id: "team", title: messages.message("commandTitle"), Component: TeamSidebarItem });
  client.addCommandCenterItem({
    id: "team",
    title: messages.message("commandTitle"),
    icon: "Users",
    keywords: ["team", "agents", "orchestrator", "팀", "에이전트", "チーム", "エージェント", "团队", "智能体"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("team");
    },
  });
  client.addCommandCenterItem({
    id: "team-feed",
    title: messages.message("feedTitle"),
    icon: "MessagesSquare",
    keywords: ["feed", "chat", "messages", "threads", "cite", "피드", "스레드", "대화", "フィード", "スレッド", "消息流", "群聊", "线程"],
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("team-feed", { location: "explorer" });
    },
  });
  return () => {};
}
