// Fence directories are host-local and must never be shared between devices,
// including through a Project checkout hosted on a different device. A change
// in boot ID proves the previous finalizer stopped only under this invariant.
// Release fails closed without Linux procfs. Wiring on other platforms requires
// an equivalent host identity and quiescence mechanism.
import { createHash, randomUUID } from "node:crypto";
import { readFile, readlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { missing, privateRead, privateWrite, syncDirectory } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import type { EffectMarker } from "./effect-gate";

export const releaseReceipt = z.strictObject({ operationId: z.string().min(1).max(512) });
export const finalizerName = /^release-owner-([0-9a-f-]{36})-[1-9][0-9]*\.json$/;
export const processRecord = z.strictObject({
  boot: z.uuid(),
  namespace: z.string().regex(/^pid:\[[0-9]+\]$/),
  pid: z.int().positive(),
  started: z.string().regex(/^[0-9]+$/),
});
export type ProcessIdentity = z.infer<typeof processRecord>;
const finalizer = z.strictObject({
  journalId: z.uuid(),
  workerGeneration: z.int().positive(),
  markerDigest: z.string().regex(/^[0-9a-f]{64}$/),
  attempt: z.uuid(),
  instance: z.uuid(),
  ...processRecord.shape,
});
const instance = randomUUID();
const active = new Set<string>();

async function readRecord(path: string, limit: number) {
  return privateRead(path, limit).catch(error => {
    if (missing(error)) return undefined;
    throw new Error(`Cannot read effect release evidence at ${path}`, { cause: error });
  });
}

function parseRecord<T>(schema: z.ZodType<T>, path: string, bytes: string) {
  try { return schema.parse(JSON.parse(bytes)); }
  catch (error) { throw new Error(`Invalid effect release evidence at ${path}`, { cause: error }); }
}

export async function hasReleaseReceipt(directory: string, marker: EffectMarker) {
  const path = join(directory, `released-${marker.journalId}.json`);
  const bytes = await readRecord(path, 4096);
  if (bytes === undefined) return false;
  if (parseRecord(releaseReceipt, path, bytes).operationId !== marker.operationId) {
    throw new Error(`Effect release receipt does not match the pending journal at ${path}`);
  }
  return true;
}

async function processStart(pid: number) {
  const stat = await readFile(`/proc/${pid}/stat`, "utf8");
  // The comm field can contain spaces and parentheses. Field 22 follows it.
  const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  if (!started || !/^[0-9]+$/.test(started)) throw new Error("Cannot identify the release finalizer process.");
  return started;
}

export async function processIdentity() {
  const [boot, namespace, started, procSelf] = await Promise.all([
    readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    readlink("/proc/self/ns/pid"),
    processStart(process.pid),
    readlink("/proc/self"),
  ]);
  if (procSelf !== String(process.pid)) throw new Error("Procfs does not match the release finalizer's PID namespace.");
  return { boot: boot.trim(), namespace, pid: process.pid, started };
}

/** Whether this is the plugin's own process, or the daemon that started it. Nobody should end that one alone. */
export async function ownProcess({ boot, namespace, pid }: ProcessIdentity) {
  const current = await processIdentity();
  return boot === current.boot && namespace === current.namespace && (pid === current.pid || pid === process.ppid);
}

async function stopped(previous: z.infer<typeof finalizer>, current: ProcessIdentity) {
  // Another module instance in this process may still own the release.
  return processEnded(previous, current, previous.instance === instance && !active.has(previous.attempt));
}

/** Only a proof counts. A process of another PID namespace cannot be looked up. */
export async function processEnded(previous: ProcessIdentity, current: ProcessIdentity, ifSame = false) {
  if (previous.boot !== current.boot) return true;
  if (previous.namespace !== current.namespace) return false;
  if (previous.pid === current.pid && previous.started === current.started) return ifSame;
  try { return await processStart(previous.pid) !== previous.started; }
  catch (error) {
    if (!missing(error)) throw error;
    try { process.kill(previous.pid, 0); }
    catch (probe) {
      if ((probe as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw probe;
    }
    return false;
  }
}

export type ReleaseOwner = { path: string; finalizer: z.infer<typeof finalizer> };

export type ReleaseTarget = ReleaseOwner | { path: string; journalId: string; finalizer?: never };

export class ReleaseBlocked extends EffectsBlocked {
  constructor(readonly owner: ReleaseTarget) {
    super(owner.finalizer ? "release_pending" : "release_owner_unknown");
  }
}

export type ApprovedRelease = {
  expected: ReleaseTarget;
  underHostExclusion: (owner: ReleaseTarget, finish: () => Promise<boolean>) => Promise<boolean>;
};

export function sameReleaseOwner(left: ReleaseTarget, right: ReleaseTarget) {
  return left.path === right.path && (left.finalizer && right.finalizer
    ? JSON.stringify(left.finalizer) === JSON.stringify(right.finalizer)
    : !left.finalizer && !right.finalizer && left.journalId === right.journalId);
}

const markerHash = (value: EffectMarker) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const claimPath = (directory: string, journalId: string, slot: number) =>
  join(directory, `release-owner-${journalId}-${slot}.json`);

async function readOwner(path: string, expected: EffectMarker, markerDigest: string) {
  const bytes = await readRecord(path, 4096);
  if (bytes === undefined) return;
  const owner = parseRecord(finalizer, path, bytes);
  if (owner.journalId !== expected.journalId || owner.markerDigest !== markerDigest) {
    throw new Error(`Effect release owner does not match the marker at ${path}`);
  }
  return { path, finalizer: owner };
}

async function releaseClaims(directory: string, expected: EffectMarker) {
  const digest = markerHash(expected);
  let previous: ReleaseOwner | undefined;
  for (let slot = 1; ; slot++) {
    const path = claimPath(directory, expected.journalId, slot);
    const owner = await readOwner(path, expected, digest);
    if (!owner) return { previous, path, digest };
    previous = owner;
  }
}

async function unidentifiedOwner(directory: string, expected: EffectMarker): Promise<ReleaseTarget | undefined> {
  if (await hasReleaseReceipt(directory, expected)) {
    return { path: join(directory, `released-${expected.journalId}.json`), journalId: expected.journalId };
  }
}

export async function releaseRecoveryTarget(directory: string, expected: EffectMarker) {
  return (await releaseClaims(directory, expected)).previous ?? await unidentifiedOwner(directory, expected);
}

export async function assertReleaseQuiesced(directory: string, expected: EffectMarker) {
  const { previous } = await releaseClaims(directory, expected);
  if (previous && !await processIdentity().then(identity => stopped(previous.finalizer, identity)).catch(() => false)) {
    throw new ReleaseBlocked(previous);
  }
}

/** Claim each takeover exclusively. Only that finalizer may unlink the fixed marker path. */
export async function finishEffectRelease(directory: string, expected: EffectMarker, workerGeneration: number,
  pending: () => Promise<EffectMarker | undefined>, approval?: ApprovedRelease) {
  const { previous, path, digest } = await releaseClaims(directory, expected);
  const owner = finalizer.parse({
    journalId: expected.journalId, workerGeneration, markerDigest: digest,
    attempt: randomUUID(), instance, ...await processIdentity(),
  });
  const finish = async () => {
    active.add(owner.attempt);
    try {
      try { await privateWrite(path, JSON.stringify(owner), false); }
      catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
        const winner = await readOwner(path, expected, digest);
        if (winner) throw new ReleaseBlocked(winner);
        return false;
      }
      const current = await pending();
      if (!current || markerHash(current) !== digest) return false;
      const receipt = join(directory, `released-${expected.journalId}.json`);
      if (!await hasReleaseReceipt(directory, expected)) {
        await privateWrite(receipt, JSON.stringify({ operationId: expected.operationId }), false);
      } else {
        // A previous publication could have failed after linking but before sync.
        await syncDirectory(directory);
      }
      // This marker is the reservation. Nobody can replace it while this
      // finalizer can still unlink it: every other owner must prove we stopped.
      await unlink(join(directory, "pending-effect.json"));
      await syncDirectory(directory);
      return true;
    } finally {
      active.delete(owner.attempt);
    }
  };

  const unknown = previous ? undefined : await unidentifiedOwner(directory, expected);
  if (approval) {
    const target = previous ?? unknown;
    if (!target || !sameReleaseOwner(target, approval.expected)) return false;
    return approval.underHostExclusion(target, finish);
  }
  if (unknown) throw new ReleaseBlocked(unknown);
  // The latest create-only claim supersedes its predecessors. A later append
  // racing this proof still wins or fails at the exclusive create of this slot.
  if (previous && !await stopped(previous.finalizer, owner).catch(() => false)) throw new ReleaseBlocked(previous);
  return finish();
}
