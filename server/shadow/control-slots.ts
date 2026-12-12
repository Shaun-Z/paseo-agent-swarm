import { createHash } from "node:crypto";
import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { missing, privateDirectory, privateRead, privateWrite } from "./private-files";

const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const full = z.strictObject({ installation: z.uuid(), revision, previous: sha256.nullable() });
/** What stays at the path of an older revision, so that a late exclusive create still fails there. */
export const revisionRecord = z.strictObject({ installation: z.uuid(), revision, sha256 });
export type RevisionRecord = z.infer<typeof revisionRecord>;
/** `only` means that no successor exists yet. */
export type Head = RevisionRecord & { bytes: string; witnessed: boolean; only: boolean };
type Slot = RevisionRecord & { previous?: string | null; bytes?: string };

export const indexLimit = 2 * 1024 * 1024;
export const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const same = (left: RevisionRecord, right: RevisionRecord) =>
  left.installation === right.installation && left.revision === right.revision && left.sha256 === right.sha256;

export class RevisionTaken extends Error {
  constructor() { super("The kernel control revision changed."); }
}

/**
 * One create-only file per control revision. Creating `<N>.slot` with the whole index commits revision N, so two
 * processes cannot both publish it. `<N>.witness` then confirms it, and only a witnessed revision gets a successor.
 * Older slots shrink to a digest but keep their names.
 */
export class ControlSlots {
  readonly directory: string;

  constructor(control: string) { this.directory = join(control, "revisions"); }

  /** The newest revision, or undefined before the conversion from a single index file. */
  async head(): Promise<Head | undefined> {
    for (let attempt = 0; ; attempt++) {
      // Another process may publish and shrink slots while this one reads. Damage looks the same every time.
      try { return await this.#head(); }
      catch (error) { if (attempt === 4) throw error; }
    }
  }

  /** Commit the revision. Throws `RevisionTaken` when any process already created it, even if it was shrunk since. */
  async reserve(installation: string, number: number, previous: string | null, bytes: string) {
    await privateWrite(this.#slot(number), `${JSON.stringify({ installation, revision: number, previous })}\n${bytes}`, false)
      .catch(error => { throw error.code === "EEXIST" ? new RevisionTaken() : error; });
  }

  /** Every process that witnesses a revision writes the same record, so a late one changes nothing. */
  async witness({ installation, revision: number, sha256: digest }: RevisionRecord) {
    const record = { installation, revision: number, sha256: digest };
    await privateWrite(this.#witness(number), JSON.stringify(record), false).catch(async error => {
      if (error.code !== "EEXIST") throw error;
      const found = await this.#readWitness(number).catch(async cause => {
        // A newer revision may have replaced this witness since. It could only follow a witnessed one.
        if (missing(cause) && (await this.#names()).witnesses.some(value => value > number)) return record;
        throw cause;
      });
      if (!same(found, record)) throw error;
    });
  }

  /** Shrink every slot below a witnessed revision, oldest first, so an interrupted run leaves no gap behind it. */
  async shrink(witnessed: number) {
    const { slots, witnesses } = await this.#names();
    const older: Slot[] = [];
    for (const number of slots.filter(value => value < witnessed).reverse()) {
      const slot = await this.#read(number);
      if (slot.bytes === undefined) break;
      older.unshift(slot);
    }
    for (const { installation, revision: number, sha256: digest } of older) {
      await privateWrite(this.#slot(number), `${JSON.stringify({ installation, revision: number, sha256: digest })}\n`, true);
    }
    for (const number of witnesses) if (number < witnessed) {
      await unlink(this.#witness(number)).catch(error => { if (!missing(error)) throw error; });
    }
  }

  /** Whether readable slot text contains a word. It also works when the index itself does not parse. */
  async mentions(word: string) {
    let slots: number[];
    try { ({ slots } = this.#numbers(await readdir(this.directory).catch(error => { if (missing(error)) return []; throw error; }))); }
    catch { return true; }
    for (const number of slots.slice(-2)) {
      if (await privateRead(this.#slot(number), indexLimit + 1024).then(text => text.includes(word), () => false)) return true;
    }
    return false;
  }

  #slot(number: number) { return join(this.directory, `${number}.slot`); }
  #witness(number: number) { return join(this.directory, `${number}.witness`); }

  async #names() {
    const names = await privateDirectory(this.directory).then(() => readdir(this.directory), error => {
      if (missing(error)) return [];
      throw error;
    });
    return this.#numbers(names);
  }

  #numbers(names: readonly string[]) {
    const numbers = (suffix: string) => names.flatMap(name => {
      const match = /^(0|[1-9]\d{0,15})\.([a-z]+)$/.exec(name);
      return match?.[2] === suffix ? [Number(match[1])] : [];
    }).sort((left, right) => left - right);
    return { slots: numbers("slot"), witnesses: numbers("witness") };
  }

  async #head(): Promise<Head | undefined> {
    const { slots, witnesses } = await this.#names();
    const number = slots.at(-1);
    if (number === undefined) {
      if (witnesses.length) throw new Error("The kernel control revisions are missing.");
      return;
    }
    if (number - slots[0]! !== slots.length - 1) throw new Error("A kernel control revision is missing.");
    const head = await this.#read(number);
    const before = slots.length > 1 ? await this.#read(number - 1) : undefined;
    if (head.bytes === undefined || (before && (before.installation !== head.installation || before.sha256 !== head.previous))) {
      throw new Error("The newest kernel control revision is damaged.");
    }
    // A slot is witnessed before its successor exists and before it shrinks. Only a crash right after creating the
    // newest slot leaves it without a witness.
    const witnessed = witnesses.at(-1);
    const expected = witnessed === number ? head : before?.bytes === undefined ? undefined : before;
    if (witnessed === undefined ? slots.length > 1 : !expected || witnessed !== expected.revision ||
        !same(await this.#readWitness(witnessed), expected)) {
      throw new Error("The kernel control witness was rolled back or replaced.");
    }
    return { installation: head.installation, revision: number, sha256: head.sha256, bytes: head.bytes, witnessed: witnessed === number, only: !before };
  }

  async #readWitness(number: number) {
    const record = revisionRecord.parse(JSON.parse(await privateRead(this.#witness(number), 1024)));
    if (record.revision !== number) throw new Error("A kernel control witness has the wrong revision.");
    return record;
  }

  async #read(number: number): Promise<Slot> {
    const text = await privateRead(this.#slot(number), indexLimit + 1024);
    const end = text.indexOf("\n");
    const header = JSON.parse(text.slice(0, end)), bytes = text.slice(end + 1);
    const slot = bytes ? { ...full.parse(header), bytes, sha256: hash(bytes) } : revisionRecord.parse(header);
    if (end < 0 || slot.revision !== number) throw new Error("A kernel control revision is damaged.");
    return slot;
  }
}
