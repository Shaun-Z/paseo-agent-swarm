import type { QueryClient } from "@tanstack/react-query";

export const PROJECT_TEAMS_KEY = ["workspace-agents", "projects"] as const;
export const CREATE_DRAFTS_KEY = ["research", "create-drafts"] as const;
export const TEAM_QUERY_KEYS = [PROJECT_TEAMS_KEY, ["research"], ["workspace-agents"], ["dashboard"]] as const;

const headerListeners = new Set<() => void>();

export function subscribeTeamChanges(listener: () => void): () => void {
  headerListeners.add(listener);
  return () => { headerListeners.delete(listener); };
}

export async function invalidateTeamQueries(cache: Pick<QueryClient, "invalidateQueries">): Promise<void> {
  for (const listener of headerListeners) listener();
  // Mark the project list explicitly. The broader Workspace prefix also matches it,
  // so only the broader invalidation needs to refetch active queries.
  await Promise.all(TEAM_QUERY_KEYS.map(queryKey => cache.invalidateQueries({
    queryKey,
    ...(queryKey === PROJECT_TEAMS_KEY ? { refetchType: "none" } : {}),
  })));
}
