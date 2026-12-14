import type { ExpiredMessage } from "./switched";

const lookMs = 60_000;
/** The status does not count a message that is on its way, so look from time to time also without a queued one. */
const anywayMs = 10 * lookMs;

/**
 * Finds the messages of one Swarm that expired in the kernel. Nothing else tells the host: the kernel's events can be lost.
 * Only a message that was queued can expire, so an idle Swarm costs almost nothing.
 */
export class ExpiryWatch {
  readonly #done = new Set<string>();
  #queued = true;
  #last = -Infinity;

  /** `note` returns false if it has to be asked again. */
  constructor(private readonly expired: () => Promise<readonly ExpiredMessage[]>, private readonly note: (messages: readonly ExpiredMessage[]) => Promise<boolean>) {}

  async look(queued: number, now: number) {
    this.#queued ||= queued > 0;
    if (Math.abs(now - this.#last) < (this.#queued ? lookMs : anywayMs)) return;
    this.#last = now;
    const found = (await this.expired()).filter(message => !this.#done.has(message.deliveryId));
    if (found.length && !await this.note(found)) return;
    for (const { deliveryId } of found) this.#done.add(deliveryId);
    this.#queued = queued > 0;
  }
}
