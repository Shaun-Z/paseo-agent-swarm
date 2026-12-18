import { setTimeout as sleep } from "node:timers/promises";

/** Looks that a timer or a Paseo hook started, so that no caller waits for them. */
const running = new Set<Promise<unknown>>();

/** Remember this work until it has ended. Returns it unchanged. */
export function inBackground<T>(work: Promise<T>): Promise<T> {
  const ended = () => { running.delete(work); };
  running.add(work);
  void work.then(ended, ended);
  return work;
}

/**
 * Wait for the background work that is still running, after its timers were stopped. Paseo ends the plugin process 2 s after it asked for
 * the stop, so the default is shorter. False: some work is still running after this time.
 */
export async function backgroundEnded(limitMs = 1_500): Promise<boolean> {
  const done = new AbortController();
  const limit = sleep(limitMs, "late" as const, { signal: done.signal }).catch(() => "late" as const);
  try {
    // Ending work can start other work, for example the next look at a member.
    while (running.size) if (await Promise.race([Promise.allSettled([...running]), limit]) === "late") return false;
    return true;
  } finally { done.abort(); }
}
