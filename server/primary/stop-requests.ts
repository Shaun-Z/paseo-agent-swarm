import { randomUUID } from "node:crypto";
import { rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { missing, privateDirectory, privateRead, privateWrite, syncDirectory } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import type { FenceStore } from "./fence-store";

const id = z.string().min(1).max(128);
const request = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("stop_all") }),
  z.strictObject({ scope: z.literal("remove"), memberId: id }),
  z.strictObject({ scope: z.literal("one"), memberId: id,
    /** The kernel's session of the caller. A new session of the same member is another request. */
    actor: z.strictObject({ session_id: id, epoch: z.int().min(0) }) }),
]);
const saved = z.strictObject({ format: z.literal(1), request, operationId: z.string().min(1).max(128) });

/** Who ends which member. One open kernel operation exists for each of these. */
export type SavedRequest = z.infer<typeof request>;
export type SavedStop = z.infer<typeof saved>;

const limit = 16 * 1024;
/** Operations whose record could not be written, by path. They last as long as this process. */
const unsaved = new Map<string, SavedStop>();

/**
 * Keeps the operation ID of a stop until the kernel's answer is known. The file is written before the first request, so a
 * second click, a second window and a restarted plugin all repeat the same operation.
 */
export class StopRequests {
  constructor(private readonly fence: Pick<FenceStore, "directory">) {}

  #path(value: SavedRequest) {
    return join(this.fence.directory, `stop-request-${contentDigest(JSON.stringify(request.parse(value))).slice(7)}.json`);
  }

  async read(value: SavedRequest): Promise<SavedStop | undefined> {
    let text: string;
    try { text = await privateRead(this.#path(value), limit); }
    catch (error) {
      if (missing(error)) return;
      throw error;
    }
    try {
      const found = saved.parse(JSON.parse(text));
      if (JSON.stringify(found.request) === JSON.stringify(request.parse(value))) return found;
    } catch { /* Reported below. */ }
    // A guess could start a second operation, or show the answer of another one.
    throw new EffectsBlocked("stop_request_damaged");
  }

  /**
   * The open operation for this request, or a new one. `first` is false if an earlier attempt may have reached the kernel.
   * `settled` names operations whose answer is known, in case their record could not be removed.
   *
   * A stop that the user asks for never fails because of this file: ending members twice changes nothing, so a damaged record is
   * set aside and an ID that cannot be written stays in memory. An agent's request is refused instead.
   */
  async open(value: SavedRequest, settled: ReadonlySet<string> = new Set()): Promise<SavedStop & { first: boolean }> {
    const next: SavedStop = { format: 1, request: request.parse(value), operationId: `stop:${randomUUID()}` };
    const path = this.#path(value);
    try {
      for (;;) {
        const earlier = unsaved.get(path) ?? await this.read(value);
        if (earlier && !settled.has(earlier.operationId)) return { ...earlier, first: false };
        if (earlier) break;
        await privateDirectory(this.fence.directory);
        try {
          await privateWrite(path, JSON.stringify(next), false);
          return { ...next, first: true };
        } catch (error) {
          // Another window was first. Use its operation, unless that one has just ended.
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
    } catch (error) {
      if (value.scope === "one") throw error instanceof EffectsBlocked ? error : new EffectsBlocked("stop_request_unsaved");
      if (error instanceof EffectsBlocked) {
        const aside = await rename(path, `${path}.${randomUUID()}.damaged`).then(() => true, () => false);
        if (aside) return this.open(value, settled);
      }
    }
    unsaved.set(path, next);
    return { ...next, first: true };
  }

  /**
   * Only after the kernel's answer is known, or if nothing was ever sent. A newer operation stays. Another process can replace the
   * record between the read and the removal. That only loses an ID, so a later click could start a second, harmless operation.
   */
  async close(stop: SavedStop) {
    const path = this.#path(stop.request);
    if (unsaved.get(path)?.operationId === stop.operationId) unsaved.delete(path);
    if ((await this.read(stop.request))?.operationId !== stop.operationId) return;
    await unlink(path).catch(error => { if (!missing(error)) throw error; });
    await syncDirectory(this.fence.directory);
  }
}
