import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { shellQuote } from "./kernel-approval";
import type { ShadowPaths } from "./paths";
import { privateDirectory, privateRead, privateWrite, removed } from "./private-files";

const MAX_PENDING = 64;
const MAX_SPENT = 1_000;
const APPROVAL_TTL_MS = 5 * 60_000;
const VIEW_TTL_MS = 15 * 60_000;
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex");

type BoundAction<T> = {
  payload: T;
  commitment: string;
  operationId: string;
  expiresAt: number;
  indexRevision: number;
  installation: string;
  receipt: string;
};

export class ApprovalStore<T> {
  #pending = new Map<string, BoundAction<T>>();
  #views = new Map<string, { scope: string; generation: string; expiresAt: number }>();

  constructor(private readonly paths: ShadowPaths, private readonly now = Date.now) {}

  prepare(payload: T, commitment: string, installation: string, indexRevision: number) {
    this.#pruneMemory();
    if (this.#pending.size >= MAX_PENDING) throw new Error("Too many kernel approvals are pending.");
    if (!/^[a-f0-9]{64}$/.test(commitment)) throw new Error("The approval commitment is invalid.");
    const operationId = randomUUID();
    const expiresAt = this.now() + APPROVAL_TTL_MS;
    const copy = structuredClone(payload);
    const receipt = JSON.stringify({ operationId, digest: fingerprint(JSON.stringify([
      this.paths.home, this.paths.kernel, copy, commitment, installation, indexRevision, expiresAt, operationId,
    ])) });
    this.#pending.set(operationId, { payload: copy, commitment, operationId, expiresAt, indexRevision, installation, receipt });
    const destination = join(this.paths.approvals, `${operationId}.json`);
    return { operationId, expiresAt, command: `(umask 077; set -C; printf '%s\\n' ${shellQuote(receipt)} > ${shellQuote(destination)})` };
  }

  /** Whether the user ran the command. This uses nothing up, and `consume` checks everything again. */
  async given(operationId: string) {
    const action = this.#pending.get(operationId);
    return !!action && await privateRead(join(this.paths.approvals, `${operationId}.json`), 4096).catch(() => "") === `${action.receipt}\n`;
  }

  /** Give up an action before it was used. Whatever its command writes is worth nothing afterwards. False if its file may still be there. */
  async withdraw(operationId: string) {
    this.#pending.delete(operationId);
    return removed(join(this.paths.approvals, `${operationId}.json`));
  }

  async consume(operationId: string, continuation: string, installation: string, indexRevision: number) {
    this.#pruneMemory();
    const action = this.#pending.get(operationId);
    if (!action || action.installation !== installation || action.indexRevision !== indexRevision ||
        !/^[a-f0-9]{64}$/.test(continuation) || !timingSafeEqual(Buffer.from(action.commitment), Buffer.from(fingerprint(continuation)))) {
      throw new Error("The host approval is invalid or expired.");
    }
    await privateDirectory(this.paths.approvals);
    await privateDirectory(this.paths.spent);
    const path = join(this.paths.approvals, `${action.operationId}.json`);
    if (await privateRead(path, 4096).catch(() => "") !== `${action.receipt}\n` || action.expiresAt <= this.now()) {
      throw new Error("The host approval file is invalid or missing.");
    }
    await this.#pruneDisk();
    await privateWrite(join(this.paths.spent, `${action.operationId}.json`),
      JSON.stringify({ usedAt: this.now(), expiresAt: action.expiresAt }), false).catch(() => {
      throw new Error("The host approval could not be spent.");
    });
    this.#pending.delete(operationId);
    await unlink(path).catch(() => {});
    return action;
  }

  grantView(continuation: string, scope: string, generation: string) {
    this.#pruneMemory();
    if (this.#views.size >= MAX_PENDING) throw new Error("Too many kernel diagnostics views are open.");
    const expiresAt = this.now() + VIEW_TTL_MS;
    this.#views.set(fingerprint(continuation), { scope, generation, expiresAt });
    return expiresAt;
  }

  requireView(continuation: string, scope: string, generation: string) {
    this.#pruneMemory();
    const view = this.#views.get(fingerprint(continuation));
    if (!view || view.scope !== scope || view.generation !== generation) throw new Error("A current host approval is required for this view.");
  }

  #pruneMemory() {
    const now = this.now();
    for (const [id, value] of this.#pending) if (value.expiresAt <= now) this.#pending.delete(id);
    for (const [id, value] of this.#views) if (value.expiresAt <= now) this.#views.delete(id);
  }

  async #pruneDisk() {
    const now = this.now();
    const records = await Promise.all((await readdir(this.paths.spent)).filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).map(async name => {
      const path = join(this.paths.spent, name);
      const { usedAt, expiresAt } = JSON.parse(await privateRead(path, 1024));
      if (!Number.isSafeInteger(usedAt) || !Number.isSafeInteger(expiresAt)) throw new Error("An approval spent record is invalid.");
      return { path, usedAt, expiresAt };
    }));
    records.sort((a, b) => b.usedAt - a.usedAt);
    let retained = 0;
    for (const record of records) {
      if (record.expiresAt <= now && (record.usedAt <= now - RETENTION_MS || retained >= MAX_SPENT - 1)) {
        await unlink(record.path);
      } else retained++;
    }
    if (retained >= MAX_SPENT) throw new Error("The kernel approval history is full.");
  }
}
