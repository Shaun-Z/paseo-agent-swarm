import { randomUUID } from "node:crypto";
import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isObject } from "../kernel-client/errors";
import { FRAME_MAX, serializeObject } from "../kernel-client/framing";
import { digest } from "./policy";
import { missing, privateRead, privateWrite } from "./private-files";

/** The kernel reads no larger request file (SPEC §12.4). */
const requestLimit = 64 * 1024;
export const approvalWaitMs = 5 * 60_000;
const pollMs = 1_000;
/** No grant lives longer, so an older file is of no use. */
const keepMs = 15 * 60_000;
const leftover = /^(?:request|receipt)-[a-f0-9-]{36}\.json(?:\.[a-f0-9-]{36}\.tmp)?$/;

export const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** The kernel did not carry out the request. With `stopped`, the plugin ended while it waited. */
export class ApprovalEnded extends Error {
  constructor(readonly reason: "expired" | "cancelled" | "too_large" | "failed" | "stopped", options?: ErrorOptions) {
    super(reason === "too_large" ? "The request is too large for an approval file." : "The request was not approved.", options);
  }
}

export type ApprovalPlace = { directory: string; kernelHome: string; binary?: string };
export type KernelRequest = { operator: string; kind: "operation" | "read"; method: string; params: Record<string, unknown> };
export type KernelApproval = {
  command: string; expiresAt: number;
  /** Whether the command wrote its receipt. A receipt of another request throws. */
  granted(): Promise<boolean>;
  discard(): Promise<void>;
};

async function prune(directory: string, before: number) {
  for (const name of await readdir(directory)) {
    const path = join(directory, name);
    if (!leftover.test(name)) continue;
    const info = await lstat(path).catch(() => undefined);
    if (info && info.mtimeMs < before) await unlink(path).catch(() => {});
  }
}

/**
 * Write the request that the plugin will send into a file that `operator approve` reads. The command verifies the passphrase
 * and stores a grant for exactly this request in the kernel. The receipt only says when to send. It proves nothing.
 */
export async function requestApproval({ directory, kernelHome, binary }: ApprovalPlace, { operator, kind, method, params }: KernelRequest,
  now = Date.now()): Promise<KernelApproval> {
  const id = randomUUID();
  const request = join(directory, `request-${id}.json`), receipt = join(directory, `receipt-${id}.json`);
  const expected = digest(serializeObject({ method, params }, FRAME_MAX, true));
  let body: string;
  try { body = serializeObject({ format: 1, operator, kind, method, params, receipt }, requestLimit, true); }
  catch (error) { throw new ApprovalEnded("too_large", { cause: error }); }
  await prune(directory, now - keepMs);
  await privateWrite(request, body, false);
  const lifetime = kind === "read" ? keepMs : approvalWaitMs;
  return {
    command: `${shellQuote(binary ?? "swarm-kernel")} --home ${shellQuote(kernelHome)} operator approve --request ${shellQuote(request)}` +
      ` --ttl-seconds ${lifetime / 1_000}`,
    expiresAt: now + lifetime,
    async granted() {
      let found: unknown;
      try { found = JSON.parse(await privateRead(receipt, 4096)); }
      catch (error) {
        // The command creates the file before it fills it.
        if (missing(error) || error instanceof SyntaxError) return false;
        throw new ApprovalEnded("failed", { cause: error });
      }
      if (!isObject(found) || found.digest !== expected || (kind === "operation" && found.operationId !== params.operation_id)) {
        throw new ApprovalEnded("failed");
      }
      return true;
    },
    async discard() {
      await Promise.all([request, receipt].map(path => unlink(path).catch(() => {})));
    },
  };
}

/**
 * The request file of an operation whose approval a stop or a crash interrupted. The file exists only between the kernel's
 * refusal and the second attempt, so the kernel did not carry out that operation.
 */
export async function interruptedApproval(directory: string, operationId: string) {
  for (const name of await readdir(directory)) {
    if (!/^request-[a-f0-9-]{36}\.json$/.test(name)) continue;
    const path = join(directory, name);
    const found: unknown = await privateRead(path, requestLimit).then(JSON.parse).catch(() => undefined);
    if (!isObject(found) || found.kind !== "operation" || !isObject(found.params) || found.params.operation_id !== operationId) continue;
    const receipt = join(directory, name.replace("request-", "receipt-"));
    return { discard: async () => { await Promise.all([path, receipt].map(file => unlink(file).catch(() => {}))); } };
  }
}

/** Wait for the human. `cancel` and `stop` end the wait early. */
export async function approvalGiven(approval: KernelApproval, cancel: AbortSignal, stop: AbortSignal) {
  const signal = AbortSignal.any([cancel, stop]);
  while (!signal.aborted) {
    if (await approval.granted()) return;
    if (Date.now() >= approval.expiresAt) throw new ApprovalEnded("expired");
    await delay(pollMs, undefined, { signal }).catch(() => {});
  }
  throw new ApprovalEnded(stop.aborted ? "stopped" : "cancelled");
}
