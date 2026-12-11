import { useComposers, useRpc } from "@getpaseo/plugin/client";
import { useEffect, useRef } from "react";
import { researchLiveSyncRpc, type LiveUpdate } from "../shared/research-rpc";

type JsonOptions = Parameters<ReturnType<typeof useComposers>[number]["setOptions"]>[0];
const WAIT_MS = 15_000;

/**
 * Changes a running member's model, mode, thinking and options in its own conversation, the same way
 * the composer controls do, then records the session as in sync. Renders nothing.
 */
export function LiveSettingsSync({ workspaceId, update, onSettled }: {
  workspaceId: string; update: LiveUpdate; onSettled(memberId: string, error?: string): void;
}) {
  const composer = useComposers({ agentId: update.agentId }).find(entry => entry.context === "agent");
  const confirm = useRpc(researchLiveSyncRpc);
  const started = useRef(false);
  useEffect(() => {
    if (!composer || started.current) return;
    started.current = true;
    const { model, modeId, thinkingOptionId, options } = update.settings;
    void (async () => {
      // Thinking options belong to a model, so the model changes first.
      if (model !== undefined) await composer.setModel(model);
      if (modeId !== undefined) await composer.setMode(modeId);
      if (thinkingOptionId !== undefined) await composer.setThinking(thinkingOptionId);
      if (options) await composer.setOptions(options as JsonOptions);
      await confirm({ workspaceId, memberId: update.memberId, agentId: update.agentId, fingerprint: update.fingerprint });
    })().then(() => onSettled(update.memberId), error => onSettled(update.memberId, error instanceof Error ? error.message : String(error)));
  }, [composer]);
  useEffect(() => {
    const timer = setTimeout(() => {
      if (started.current) return;
      started.current = true;
      onSettled(update.memberId, "unavailable");
    }, WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  return null;
}
