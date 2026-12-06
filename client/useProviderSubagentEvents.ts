import { usePaseo } from "@getpaseo/plugin/client";
import { useEffect, useRef } from "react";

type Paseo = ReturnType<typeof usePaseo>;
type Stream = { listeners: Set<(payload: unknown) => void>; release(): void };
const streams = new WeakMap<Paseo, Stream>();

/** Views on the same host share the provider subagent event subscription. */
export function useProviderSubagentEvents(onUpdate: (payload: unknown) => void) {
  const paseo = usePaseo();
  const latest = useRef(onUpdate);
  latest.current = onUpdate;
  useEffect(() => {
    const listener = (payload: unknown) => latest.current(payload);
    let stream = streams.get(paseo);
    if (!stream) {
      const events = paseo.observeEvents?.(["agent.provider_subagents.update"]);
      if (!events) return;
      const listeners = new Set([listener]);
      events.subscribe({
        snapshot() {},
        update(message) {
          if (message.type === "agent.provider_subagents.update") {
            for (const listener of listeners) listener(message.payload);
          }
        },
      });
      stream = { listeners, release: () => { void events.release(); } };
      streams.set(paseo, stream);
    }
    const { listeners, release } = stream;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        streams.delete(paseo);
        release();
      }
    };
  }, [paseo]);
}
