import { useComposers, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { RpcOutput } from "@getpaseo/plugin";
import { researchLiveSyncRpc, type LiveUpdate, type researchReadRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import { invalidateTeamQueries } from "./team-cache";

const WAIT_MS = 15_000;
/** Settled without trying because another mount is already pushing the same update. */
export const LIVE_SYNC_BUSY = "busy";
/** The push did not run or the session does not show the target yet; the update stays pending. */
export const LIVE_SYNC_UNCONFIRMED = "unavailable";

// One attempt per agent and target configuration across every mounted panel and dashboard.
const inFlight = new Set<string>();
export const liveUpdateKey = (update: Pick<LiveUpdate, "agentId" | "fingerprint">) => `${update.agentId}:${update.fingerprint}`;

/**
 * Changes a running member's model, mode and thinking in its own conversation, the same way the composer
 * controls do, then asks the server to record it once the session shows the target. Options are applied
 * by the server during Apply. Renders nothing.
 */
export function LiveSettingsSync({ workspaceId, update, onSettled }: {
  workspaceId: string; update: LiveUpdate; onSettled(memberId: string, error?: string): void;
}) {
  const composer = useComposers({ agentId: update.agentId }).find(entry => entry.context === "agent");
  const confirm = useRpc(researchLiveSyncRpc);
  const key = liveUpdateKey(update);
  const state = useRef<"waiting" | "running" | "done">("waiting");
  const owns = useRef(false);
  const settled = useRef(onSettled);
  settled.current = onSettled;
  const finish = (error?: string) => {
    state.current = "done";
    if (owns.current) { inFlight.delete(key); owns.current = false; }
    settled.current(update.memberId, error);
  };
  useEffect(() => {
    if (inFlight.has(key)) { finish(LIVE_SYNC_BUSY); return; }
    inFlight.add(key);
    owns.current = true;
    state.current = "waiting";
    const timer = setTimeout(() => { if (state.current === "waiting") finish(LIVE_SYNC_UNCONFIRMED); }, WAIT_MS);
    return () => {
      clearTimeout(timer);
      // A push already sent keeps its claim until it settles; an unstarted one releases it.
      if (state.current === "waiting" && owns.current) { inFlight.delete(key); owns.current = false; state.current = "done"; }
    };
  }, []);
  useEffect(() => {
    if (!composer || state.current !== "waiting" || !owns.current) return;
    state.current = "running";
    const { model, modeId, thinkingOptionId } = update.settings;
    void (async () => {
      // Thinking options belong to a model, so the model changes first.
      if (model !== undefined) await composer.setModel(model);
      if (modeId !== undefined) await composer.setMode(modeId);
      if (thinkingOptionId !== undefined) await composer.setThinking(thinkingOptionId);
      const { synced } = await confirm({ workspaceId, memberId: update.memberId, agentId: update.agentId, fingerprint: update.fingerprint });
      return synced;
    })().then(synced => finish(synced ? undefined : LIVE_SYNC_UNCONFIRMED), error => finish(error instanceof Error ? error.message : String(error)));
  }, [composer]);
  return null;
}

/**
 * The updates from a read that succeeded after this mount. A reopened panel first shows its cached read, and a
 * failed refetch keeps that old data, so either could list an update the server has already dropped.
 */
export function currentLiveUpdates({ data, isFetchedAfterMount, isSuccess }: {
  data?: RpcOutput<typeof researchReadRpc>; isFetchedAfterMount: boolean; isSuccess: boolean;
}): LiveUpdate[] {
  return isFetchedAfterMount && isSuccess ? data?.members.flatMap(member => member.liveUpdate ? [member.liveUpdate] : []) ?? [] : [];
}

/**
 * Retries the model, mode and thinking updates that the server still records as unconfirmed. Each update is
 * tried at most once per mount, so a failure waits for the next time the panel or dashboard opens.
 * `exclude` holds updates this mount is already pushing right after Apply.
 */
export function PendingLiveSync({ workspaceId, updates, exclude }: {
  workspaceId: string; updates: readonly LiveUpdate[]; exclude?: ReadonlySet<string>;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const cache = useQueryClient();
  const seen = useRef(new Set<string>());
  const [active, setActive] = useState<LiveUpdate[]>([]);
  const signature = updates.map(liveUpdateKey).join(",");
  const excluded = [...exclude ?? []].join(",");
  useEffect(() => {
    const fresh: LiveUpdate[] = [];
    for (const update of updates) {
      const key = liveUpdateKey(update);
      if (seen.current.has(key)) continue;
      seen.current.add(key);
      if (!exclude?.has(key) && !inFlight.has(key)) fresh.push(update);
    }
    if (fresh.length) setActive(current => [...current, ...fresh]);
  }, [signature, excluded]);
  const settle = (update: LiveUpdate) => (memberId: string, error?: string) => {
    setActive(current => current.filter(entry => entry !== update));
    if (error === LIVE_SYNC_BUSY) return;
    if (error) toast.show(error === LIVE_SYNC_UNCONFIRMED ? t("research.liveSync.unavailable", { member: memberId }) : t("research.liveSync.failed", { member: memberId, error }));
    void invalidateTeamQueries(cache);
  };
  return <>{active.map(update => <LiveSettingsSync key={liveUpdateKey(update)} workspaceId={workspaceId} update={update} onSettled={settle(update)} />)}</>;
}
