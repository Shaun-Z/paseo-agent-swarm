import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { researchCreateDraftListRpc } from "../shared/create-draft";
import { messages } from "./i18n";

export const CREATE_DRAFTS_KEY = ["research", "create-drafts"] as const;
export function useCreateDraftList() {
  const list = useRpc(researchCreateDraftListRpc);
  // Every row observes this same lightweight host-wide query, never a per-row RPC.
  return useQuery({ queryKey: CREATE_DRAFTS_KEY, queryFn: () => list({}), staleTime: 5000, refetchInterval: 5000, retry: false });
}
export function CreateDraftBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const { t } = useTranslation(messages);
  const drafts = useCreateDraftList();
  if (!drafts.data?.drafts?.some(draft => "workspaceId" in draft.target && draft.target.workspaceId === workspaceId)) return null;
  // WorkspaceRowBadge has no press handler; the Agent swarms screen supplies Resume actions.
  return <WorkspaceRowBadge icon="Pencil" label={t("createDraft.badge")} tone="warning" accessibilityLabel={t("createDraft.badgeHint")} />;
}
