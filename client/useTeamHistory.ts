import { usePaseo, useTranslation } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState } from "react";
import type { HistoryPage } from "../shared/team-history";
import { HistoryPageError, readHistoryPages, type HistoryCache } from "../shared/history-pages";
import { messages } from "./i18n";

export type TeamHistorySource = { agentId: string; memberId: string; live: boolean };
type HistoryFailure = { message: string; live: boolean };

export function teamHistorySources(identities: Record<string, string>, members: readonly {
  id: string; agentId: string | null; staleSessionIds?: readonly string[];
}[]): TeamHistorySource[] {
  const sources = new Map(Object.entries(identities).map(([agentId, memberId]) =>
    [agentId, { agentId, memberId, live: false }]));
  for (const member of members) {
    for (const agentId of [member.agentId, ...(member.staleSessionIds ?? [])]) {
      if (agentId) sources.set(agentId, { agentId, memberId: member.id, live: true });
    }
  }
  return [...sources.values()].sort((a, b) => a.agentId.localeCompare(b.agentId));
}

/** Archived sessions are fetched once; current sessions also receive live updates. */
export function useTeamHistory(sources: readonly TeamHistorySource[]) {
  const paseo = usePaseo();
  const { t } = useTranslation(messages);
  const cacheRef = useRef<Map<string, HistoryPage & HistoryCache>>(new Map());
  const settledArchives = useRef(new Set<string>());
  const [pages, setPages] = useState<HistoryPage[]>([]);
  const [errors, setErrors] = useState<Record<string, HistoryFailure>>({});
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const signature = JSON.stringify(sources);
  useEffect(() => {
    let active = true;
    const cleanups: (() => void)[] = [];
    const sourceIds = new Set(sources.map(source => source.agentId));
    for (const { agentId, live } of sources) {
      if (live) settledArchives.current.delete(agentId);
    }
    for (const id of [...cacheRef.current.keys()]) {
      if (!sourceIds.has(id) && !settledArchives.current.has(id)) cacheRef.current.delete(id);
    }
    const content = new Map<string, HistoryPage & HistoryCache>();
    for (const { agentId } of sources) {
      const cached = cacheRef.current.get(agentId);
      if (cached) content.set(agentId, cached);
    }
    const pending = sources.filter(({ agentId }) => !settledArchives.current.has(agentId));
    let remaining = pending.filter(({ agentId }) => !content.has(agentId)).length;
    setPages([...content.values()]);
    setErrors(prev => {
      const next: Record<string, HistoryFailure> = {};
      for (const [id, err] of Object.entries(prev)) {
        if (sourceIds.has(id) || settledArchives.current.has(id)) next[id] = err;
      }
      return next;
    });
    setLoading(remaining > 0);
    for (const { agentId, live } of pending) {
      const handle = paseo.agents.ref(agentId);
      let running = false, again = false, replacement = false, first = !content.has(agentId);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const fail = (error: unknown) => {
        if (!active) return;
        if (!live) settledArchives.current.add(agentId);
        setErrors(value => ({ ...value, [agentId]: { message: String(error), live } }));
      };
      const load = async () => {
        if (!active) return;
        if (running) { again = true; return; }
        running = true;
        try {
          if (replacement) {
            content.delete(agentId);
            cacheRef.current.delete(agentId);
            replacement = false;
          }
          const next = await readHistoryPages(async options => {
            const page = await handle.timeline.refetch(options);
            if (page.agentId && page.agentId !== agentId) throw new HistoryPageError("Timeline belongs to a different session");
            return page;
          }, content.get(agentId), () => active);
          if (active) {
            if (!live) settledArchives.current.add(agentId);
            const entry = { recipient: agentId, ...next };
            content.set(agentId, entry);
            cacheRef.current.set(agentId, entry);
            setErrors(value => { const updated = { ...value }; delete updated[agentId]; return updated; });
            setPages([...content.values()]);
          }
        } catch (error) { if (error instanceof HistoryPageError) { replacement = true; fail(t("research.timelineError")); } else fail(error); }
        finally {
          running = false;
          if (first) { first = false; remaining--; if (active) setLoading(remaining > 0); }
          if (again && active) { again = false; void load(); }
        }
      };
      if (live) {
        const off = handle.timeline.subscribe(event => {
          if (!active || event.agentId !== agentId) return;
          if (event.event.type === "error") { fail(event.event.error); return; }
          if (event.event.type === "replacement") replacement = true;
          if (!timer) timer = setTimeout(() => { timer = undefined; void load(); }, 300);
        });
        void off.ready.then(load).catch(error => { fail(error); void load(); });
        cleanups.push(() => { off(); if (timer) clearTimeout(timer); });
      } else void load();
    }
    return () => { active = false; cleanups.forEach(fn => fn()); };
  }, [paseo, signature, retry]);
  const failed = sources.flatMap(source => {
    const error = errors[source.agentId];
    return error?.live === source.live ? [{ ...source, error: error.message }] : [];
  });
  return {
    pages, loading,
    liveErrors: failed.filter(source => source.live),
    unavailable: failed.filter(source => !source.live).map(({ agentId, memberId }) => ({ agentId, memberId })),
    retry: () => setRetry(value => value + 1),
  };
}
