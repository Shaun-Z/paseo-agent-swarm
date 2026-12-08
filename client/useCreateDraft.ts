import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { researchCreateDraftClearRpc, researchCreateDraftReadRpc, researchCreateDraftWriteRpc, type CreateDraftState, type CreateTarget } from "../shared/create-draft";
import { CREATE_DRAFTS_KEY } from "./team-cache";

// The plugin's QueryClient is host-scoped. Keep ordering across editor unmount/remount.
const queues = new WeakMap<QueryClient, Map<string, Promise<unknown>>>();
export function useCreateDraft(target: CreateTarget, enabled: boolean, state: CreateDraftState | null) {
  const cache = useQueryClient();
  const read = useRpc(researchCreateDraftReadRpc), write = useRpc(researchCreateDraftWriteRpc), remove = useRpc(researchCreateDraftClearRpc);
  const key = JSON.stringify(target);
  const queue = queues.get(cache) ?? new Map<string, Promise<unknown>>();
  queues.set(cache, queue);
  const [error, setError] = useState(false);
  const suppressed = useRef(false), last = useRef<string | undefined>(undefined), latest = useRef(state);
  latest.current = state;
  const enqueue = <T,>(work: () => Promise<T>) => {
    const next = (queue.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    queue.set(key, next);
    const finish = () => { if (queue.get(key) === next) queue.delete(key); };
    void next.then(finish, finish);
    return next;
  };
  const query = useQuery({ queryKey: ["research", "create-draft", target], enabled,
    queryFn: async () => { await queue.get(key)?.catch(() => {}); return read(target); }, retry: false, staleTime: 0, refetchOnMount: "always",
  });
  const save = (snapshot: CreateDraftState | null) => {
    if (!snapshot || suppressed.current) return;
    const json = JSON.stringify(snapshot);
    if (json === last.current) return;
    last.current = json;
    void enqueue(() => write({ ...target, state: snapshot })).then(() => {
      setError(false); void cache.invalidateQueries({ queryKey: CREATE_DRAFTS_KEY });
    }, () => { last.current = undefined; setError(true); });
  };
  useEffect(() => { save(state); }, [state?.draft, state?.step, state?.pendingDrafter]);
  useEffect(() => () => { save(latest.current); }, [key, cache]);
  return { query, error,
    activate: () => { suppressed.current = false; last.current = undefined; },
    applied: () => {
      // Apply already cleared the server record under its Project lock. Never await a second RPC.
      suppressed.current = true; latest.current = null;
      cache.setQueryData(["research", "create-draft", target], { state: null });
      void cache.invalidateQueries({ queryKey: CREATE_DRAFTS_KEY });
    },
    clear: async () => {
      suppressed.current = true; latest.current = null;
      await enqueue(() => remove(target));
      cache.setQueryData(["research", "create-draft", target], { state: null });
      void cache.invalidateQueries({ queryKey: CREATE_DRAFTS_KEY });
    },
  };
}
