import { closeSync, openSync } from "node:fs";
import { getEventListeners } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { kernelCommand } from "../../server/primary/offline-kernel";

/** Runs in its own process, because it uses up every file descriptor of it. */
export async function runWithoutDescriptors([paths, binary]: [Parameters<typeof kernelCommand>[0], Parameters<typeof kernelCommand>[2]]) {
  const paseo = { projects: { list: async () => ({ projects: [] }) }, workspaces: { list: async () => ({ entries: [] }) } };
  const run = kernelCommand(paths, paseo as never, binary);
  const options = { signal: new AbortController().signal, limitMs: 60_000, maximumBytes: 1_000 };
  // Only the time limit of a command. Other timers of this process come and go.
  const limits = new Set<unknown>(), { setTimeout: start, clearTimeout: clear } = globalThis;
  globalThis.setTimeout = ((work: () => void, ms?: number) => {
    const timer = start(work, ms);
    if (ms === options.limitMs) limits.add(timer);
    return timer;
  }) as typeof setTimeout;
  globalThis.clearTimeout = timer => { limits.delete(timer); clear(timer); };
  const first = await run(["first"], options), held: number[] = [];
  try { for (;;) held.push(openSync("/dev/null", "r")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EMFILE") throw error; }
  // One for the executable. Nothing is left for the pipes.
  closeSync(held.pop()!);
  const failure = await run(["second"], options).then(() => "started", error => `${error.syscall} ${error.code}`);
  const left = [limits.size, getEventListeners(options.signal, "abort").length];
  for (const descriptor of held) closeSync(descriptor);
  // An error event without a listener would end this process here.
  await sleep(50);
  return { first: first.status, failure, left, again: (await run(["third"], options)).status };
}
