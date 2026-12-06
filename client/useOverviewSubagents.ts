import { useMemo, useState } from "react";
import {
  applySubagentUpdate, mergeSubagents, subagentEventIdentity, subagentKey, subagentsFromTimeline, type ProviderSubagent,
} from "../shared/subagents";
import type { HistoryPage } from "../shared/team-history";
import { inOverviewWindow, type overviewWindow } from "../shared/team-overview";
import type { TeamHistorySource } from "./useTeamHistory";
import { useProviderSubagentEvents } from "./useProviderSubagentEvents";

type OverviewSubagent = Omit<ProviderSubagent, "status"> & { status: ProviderSubagent["status"] | "finished" };
export type OverviewSubagentGroup = { recent: OverviewSubagent[]; dots: OverviewSubagent[]; count: number };

const NATIVE_DOT_LIMIT = 6;
const NATIVE_LIST_LIMIT = 20;
const byLatest = (a: OverviewSubagent, b: OverviewSubagent) =>
  (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.id.localeCompare(b.id);

export function useOverviewSubagents(
  sources: readonly TeamHistorySource[],
  pages: readonly HistoryPage[],
  window: ReturnType<typeof overviewWindow>,
) {
  const parents = useMemo(() => new Map(sources.map(source => [source.agentId, source])), [sources]);
  const [live, setLive] = useState<{ entries: Record<string, ProviderSubagent>; removed: ReadonlySet<string> }>(
    () => ({ entries: {}, removed: new Set() }),
  );
  useProviderSubagentEvents(payload => {
    const event = subagentEventIdentity(payload);
    if (!event || !parents.get(event.parentAgentId)?.live) return;
    setLive(current => {
      const entries = applySubagentUpdate(current.entries, payload);
      if (event.removed) {
        return current.removed.has(event.key) ? current : { entries, removed: new Set([...current.removed, event.key]) };
      }
      if (entries === current.entries) return current;
      if (!current.removed.has(event.key)) return { ...current, entries };
      const removed = new Set(current.removed);
      removed.delete(event.key);
      return { entries, removed };
    });
  });

  const bootstrap = useMemo(() => pages.flatMap(page => parents.has(page.recipient)
    ? subagentsFromTimeline(page.recipient, page.entries)
    : []), [pages, parents]);
  return useMemo(() => {
    const byMember = new Map<string, OverviewSubagent[]>();
    for (const agent of mergeSubagents(bootstrap, live.entries)) {
      const parent = parents.get(agent.parentAgentId);
      if (!parent || live.removed.has(subagentKey(agent.parentAgentId, agent.id))) continue;
      // An archived parent's last timeline row can still say running. Its final result is unknown.
      const status = !parent.live && agent.status === "running" ? "finished" : agent.status;
      const timestamp = Date.parse(agent.updatedAt);
      if (status !== "running" && !inOverviewWindow(Number.isFinite(timestamp) ? timestamp : null, window)) continue;
      const group = byMember.get(parent.memberId) ?? [];
      group.push({ ...agent, status });
      byMember.set(parent.memberId, group);
    }
    const groups = new Map<string, OverviewSubagentGroup>();
    for (const [memberId, agents] of byMember) {
      agents.sort(byLatest);
      const running = agents.filter(agent => agent.status === "running");
      const finished = agents.filter(agent => agent.status !== "running");
      groups.set(memberId, {
        recent: agents.slice(0, NATIVE_LIST_LIMIT),
        dots: [...running, ...finished].slice(0, NATIVE_DOT_LIMIT),
        count: agents.length,
      });
    }
    return groups;
  }, [parents, bootstrap, live, window]);
}
