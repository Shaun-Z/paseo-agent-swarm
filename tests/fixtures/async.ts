/** Deterministic concurrency helpers: no sleeps, only deferred promises and event-loop flushes. */
export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Let already-queued I/O and promise continuations run, without waiting on wall-clock time. */
export async function flush(rounds = 25) {
  for (let round = 0; round < rounds; round++) await new Promise<void>(resolve => setImmediate(resolve));
}

/** Observe whether a promise already settled while still being able to await it later. */
export function track<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: unknown } = { done: false };
  const tracked = promise.then(
    value => { state.done = true; state.value = value; return value; },
    error => { state.done = true; state.error = error; throw error; },
  );
  tracked.catch(() => {});
  return { state, promise: tracked };
}

/**
 * A controllable cancellation point: the code under test calls `markReached()` when it
 * arrives and then awaits `wait`; the test waits for `reached` before starting contenders.
 */
export type Hold = { wait: Promise<void>; release: () => void; reached: Promise<void>; markReached: () => void };
export function hold(): Hold {
  let release!: () => void, markReached!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { markReached = resolve; });
  return { wait, release, reached, markReached };
}
