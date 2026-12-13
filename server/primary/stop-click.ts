import { randomUUID } from "node:crypto";
import { rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { missing, privateDirectory, privateRead, privateWrite, syncDirectory } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import type { FenceStore } from "./fence-store";

const id = z.string().min(1).max(512);
const revision = z.int().min(0);
const target = z.strictObject({ receiptKey: id, memberId: id, agentIds: z.array(id) });
const click = z.strictObject({
  format: z.literal(1), clickId: z.uuid(),
  /** A member approved after this is not part of the click, also if the list is made much later. */
  savedAt: z.iso.datetime(),
  /** What the click waits for. `modeRevision` is the kernel's while Paseo serves the Swarm: before the switch, or after the hand-back. */
  waitsFor: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("switch"), operationId: id.optional(), modeRevision: revision }),
    z.strictObject({ kind: z.literal("handback"), handbackId: id, modeRevision: revision }),
  ]),
  /** Saved before the first session is archived, and never extended. A later member is not part of this click. */
  targets: z.array(target).optional(),
});
export type StopClick = z.infer<typeof click>;
export type StopTarget = z.infer<typeof target>;

const limit = 1024 * 1024;
/** Clicks that could not be written, by path. They last as long as this process. */
const unsaved = new Map<string, StopClick>();
/** Finished clicks whose file could not be removed. Running one again could end later members. */
const finished = new Set<string>();

/** A Stop All that has to wait until Paseo serves the Swarm again. One file for each Swarm, beside its fence. */
export class StopClicks {
  constructor(private readonly fence: Pick<FenceStore, "directory">, private readonly log: (line: string) => void) {}

  get #path() { return join(this.fence.directory, "stop-click.json"); }

  /** With `readOnly`, a damaged file stays where it is. The next start of a switch sets it aside. */
  async read({ readOnly = false } = {}): Promise<StopClick | undefined> {
    const kept = unsaved.get(this.#path);
    if (kept) return kept;
    let text: string;
    try { text = await privateRead(this.#path, limit); }
    catch (error) {
      if (missing(error)) return;
      throw error;
    }
    try {
      const found = click.parse(JSON.parse(text));
      return finished.has(found.clickId) ? undefined : found;
    }
    catch {
      if (readOnly) return;
      // Nobody can tell which sessions it meant. A guess could end later members, and leaving it would block spawning for good.
      await rename(this.#path, `${this.#path}.${randomUUID()}.damaged`);
      this.log("A saved Stop All is damaged and was set aside. Click Stop All again.");
    }
  }

  /** A repeated click for the same switch is the same click. One for another switch replaces it. `saved` is false if only this process knows it. */
  async save(waitsFor: StopClick["waitsFor"]) {
    const earlier = await this.read().catch(() => undefined);
    if (earlier && !earlier.targets && JSON.stringify(earlier.waitsFor) === JSON.stringify(click.shape.waitsFor.parse(waitsFor))) {
      return { click: earlier, saved: !unsaved.has(this.#path) };
    }
    const value = click.parse({ format: 1, clickId: randomUUID(), savedAt: new Date().toISOString(), waitsFor });
    return { click: value, saved: await this.#write(value) };
  }

  /** Call this before anything is archived. The first list stays. */
  async saveTargets(current: StopClick, targets: StopTarget[]): Promise<StopClick> {
    if (current.targets) return current;
    const next = click.parse({ ...current, targets });
    const inMemory = unsaved.has(this.#path);
    // With an old file on disk, a crash after the first archive would build a new list, and that could name later members.
    if (!await this.#write(next) && !inMemory) {
      unsaved.delete(this.#path);
      throw new EffectsBlocked("stop_request_unsaved");
    }
    return next;
  }

  async #write(value: StopClick) {
    try {
      await privateDirectory(this.fence.directory);
      await privateWrite(this.#path, JSON.stringify(value), true);
      unsaved.delete(this.#path);
      return true;
    } catch (error) {
      unsaved.set(this.#path, value);
      this.log(`A Stop All could not be saved (${(error as NodeJS.ErrnoException).code ?? "unknown"}) and is kept in memory.`);
      return false;
    }
  }

  /** Never throws. The click does not run again in this process, even if its file stays. */
  async remove(done: StopClick) {
    finished.add(done.clickId);
    if (unsaved.get(this.#path)?.clickId === done.clickId) unsaved.delete(this.#path);
    try {
      if (click.safeParse(JSON.parse(await privateRead(this.#path, limit))).data?.clickId !== done.clickId) return;
      await unlink(this.#path);
      await syncDirectory(this.fence.directory);
    } catch (error) {
      if (!missing(error)) this.log(`A finished Stop All could not be removed (${(error as NodeJS.ErrnoException).code ?? "unknown"}).`);
    }
  }
}
