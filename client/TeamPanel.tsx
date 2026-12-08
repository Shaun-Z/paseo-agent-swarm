import type { PluginScreenProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import type { researchApplyRpc } from "../shared/research-rpc";
import { ResearchTeamEditor } from "./ResearchTeam";
import { InfoTipHost } from "./InfoTipHost";

type EditorProps = Pick<PluginScreenProps, "theme" | "layout" | "navigation"> & {
  target: { workspaceId: string } | { projectId: string };
  onApplied?(result: RpcOutput<typeof researchApplyRpc>): void;
  openDashboard?(): void;
};
export function TeamPanel({ workspaceId, ...props }: PluginWorkspacePanelProps & { openDashboard?(): void }) {
  return <InfoTipHost><TeamEditor {...props} target={{ workspaceId }} /></InfoTipHost>;
}
export function TeamEditor(props: EditorProps) {
  return <ResearchTeamEditor key={JSON.stringify(props.target)} {...props} />;
}
