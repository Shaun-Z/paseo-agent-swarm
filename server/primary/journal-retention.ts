import { createHash } from "node:crypto";
import { readdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { KernelV03Connection } from "../kernel-client";
import { privateDirectory, privateRead, privateWrite, syncDirectory, missing } from "../shadow/private-files";
import { finalizerName, releaseReceipt } from "./effect-release";
import type { EffectGate, EffectMarker } from "./effect-gate";
import type { FenceStore } from "./fence-store";
import { endedWithoutBind, readCompletionReceipt } from "./intent-executor";
import { readDelivery } from "./message-executor";
import { archivedByMirror } from "./mirror-record";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const indexes = /^settled-effects-([0-9a-f]{64})\.json$/;
const keys = z.array(digest).min(1).max(256).refine(values =>
  values.every((value, index) => index === 0 || values[index - 1] < value));
const releaseName = /^released-([0-9a-f-]{36})\.json$/;
const outcomeName = /^effect-([0-9a-f]{64})\.json$/;

const indexDirectory = (directory: string) => join(dirname(directory), `settled-effects-${basename(directory)}`);
const indexVersion = "settled-effects-v1";
const recordLimit = 64;

async function publish(path: string, bytes: string) {
  await privateWrite(path, bytes, false).catch(async error => {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST" || await privateRead(path, bytes.length) !== bytes) throw error;
    // The writer that won the link may not have synced the directory yet.
    await syncDirectory(dirname(path));
  });
}

function indexError(path: string, cause: unknown) {
  return new Error(`Cannot verify compacted effect evidence at ${path}`, { cause });
}

async function indexReady(directory: string) {
  const path = join(directory, indexVersion);
  try {
    if (await privateRead(path, 1) !== "1") throw new Error("Unknown index version.");
  } catch (error) {
    if (missing(error)) return false;
    throw indexError(path, error);
  }
  const index = indexDirectory(directory);
  await privateDirectory(index).catch(error => { throw indexError(index, error); });
  return true;
}

export async function initializeCompactedIndex(directory: string, legacyNames: readonly string[] = []) {
  if (await indexReady(directory)) return;
  const index = indexDirectory(directory);
  await privateDirectory(index, true).catch(error => { throw indexError(index, error); });
  // Older snapshots used immutable, content-addressed pages. Leave them intact
  // and publish readiness only after every one of their keys is durable.
  for (const name of legacyNames) {
    if (!name.startsWith("settled-effects-") || name.endsWith(".tmp") || name === indexVersion) continue;
    const path = join(directory, name);
    try {
      const bytes = await privateRead(path, 16 * 1024 + 2048);
      if (indexes.exec(name)?.[1] !== hash(bytes)) throw new Error("Invalid page digest.");
      for (const key of keys.parse(JSON.parse(bytes))) await writeKey(directory, key);
    } catch (error) { throw indexError(path, error); }
  }
  await syncDirectory(dirname(directory));
  await publish(join(directory, indexVersion), "1");
}

async function writeKey(directory: string, key: string) {
  const path = join(indexDirectory(directory), key);
  await publish(path, key).catch(error => { throw indexError(path, error); });
}

async function hasKey(directory: string, key: string) {
  const path = join(indexDirectory(directory), key);
  try {
    if (await privateRead(path, recordLimit) !== key) throw new Error("Invalid tombstone.");
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw indexError(path, error);
  }
}

/** One exact, fixed-size record, independent of the number of prior operations. */
export async function hasCompactedOperation(fence: FenceStore, operationId: string) {
  if (!await indexReady(fence.directory)) {
    throw new Error(`Compacted effect index requires initialization at ${join(fence.directory, indexVersion)}.`);
  }
  return hasKey(fence.directory, hash(operationId));
}

/** After a hand-back the native side owns an unbound session, and the kernel no longer reports its cleanup. */
async function settledNatively(fence: FenceStore, key: string, marker: EffectMarker) {
  const saved = await readCompletionReceipt(join(fence.directory, `intent-completion-${key}.json`)).catch(() => undefined);
  return saved?.completion.method === "session.bind" && saved.intent.replay_key === marker.requestKey &&
    archivedByMirror(fence, marker.requestKey, saved.completion.params.binding.agent_id);
}

async function verifiedSettled(connection: KernelV03Connection, marker: EffectMarker, outcome: string) {
  // A record without its message has only the proof of a kernel operation, which is checked below.
  if (marker.kind === "delivery" && marker.message) {
    // An uncertain message keeps its record.
    return ["handed_off", "failed", "expired", "pruned"].includes(await readDelivery(connection, marker) ?? "");
  }
  if (marker.kind === "intent") {
    const seen = new Set<string>();
    let settled = false;
    let cleaned = false;
    let cursor: string | undefined;
    for (let page = 0; page < 32; page++) {
      const result = await connection.request("intent.list", { swarm_id: marker.swarmId, limit: 200, ...(cursor && { cursor }) });
      cleaned ||= result.intents.some(item => item.kind === "cleanup" && item.state === "done" &&
        item.swarm_id === marker.swarmId && item.replay_key === marker.requestKey);
      const intent = result.intents.find(item => item.intent_id === marker.claimId);
      if (intent) {
        if (intent.swarm_id !== marker.swarmId || intent.replay_key !== marker.requestKey ||
            intent.lease_epoch < marker.leaseEpoch ||
            (intent.state !== "done" && intent.state !== "failed" && intent.state !== "cancelled")) return false;
        const binds = intent.kind === "create" || intent.kind === "reset" || intent.kind === "rebind";
        // The cleanup of a superseded or expired intent also settles an earlier attempt whose outcome is unknown.
        if (intent.outcome_unknown && !endedWithoutBind(intent)) return false;
        // This attempt started a session that the kernel never bound. Its receipt is the only record of the agent ID,
        // so keep it until the cleanup of that session is done.
        if (!binds || intent.state === "done" || (outcome !== "accepted" && !intent.outcome_unknown)) return true;
        settled = true;
      }
      if (settled && cleaned) return true;
      cursor = result.next_cursor;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    if (settled) return false;
  }
  const proof = marker.kernelOperation;
  if (!proof || marker.principalId !== connection.session.principal.id) return false;
  const result = await connection.request("operation.lookup", { method: proof.method, operation_id: marker.operationId });
  return result.status === "committed" && result.params_digest === proof.paramsDigest;
}

export class JournalRetention {
  constructor(private readonly gate: EffectGate, private readonly retain = 64) {
    if (!Number.isInteger(retain) || retain < 0 || retain > 1024) throw new Error("Invalid effect journal tail.");
  }

  /** Never collect based on age alone. A failed or absent receipt retains the full record. */
  async compact(fence: FenceStore, connection: KernelV03Connection) {
    if (connection.signal.aborted || connection.session.version !== "0.3" ||
        connection.kernelHome !== fence.scope.kernelHome || connection.session.nodeId !== fence.scope.nodeId ||
        (connection.session.principal.kind !== "driver" && connection.session.principal.kind !== "operator")) {
      throw new Error("Journal compaction requires a pinned kernel connection.");
    }

    return this.gate.withSwarms([fence.scope.swarmId], async () => {
      fence.controlRevision();
      await privateDirectory(fence.directory);
      const initial = await readdir(fence.directory);
      await initializeCompactedIndex(fence.directory, initial);
      const outcomes: { name: string; key: string; marker: EffectMarker; outcome: string }[] = [];
      for (const name of initial) {
        const key = outcomeName.exec(name)?.[1];
        if (!key) continue;
        try {
          const { marker, result } = await this.gate.readOutcome(fence, name);
          outcomes.push({ name, key, marker, outcome: result.outcome });
        } catch (error) { if (!missing(error)) throw error; }
      }
      outcomes.sort((left, right) => right.marker.startedAt - left.marker.startedAt ||
        (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
      const eligible: { name: string; key: string; marker: EffectMarker }[] = [];
      for (const entry of outcomes.slice(this.retain)) {
        if ((await this.gate.pending(fence))?.operationId === entry.marker.operationId) continue;
        if (!await hasKey(fence.directory, entry.key)) {
          try {
            const released = releaseReceipt.parse(JSON.parse(await privateRead(join(fence.directory, `released-${entry.marker.journalId}.json`), 4096)));
            if (released.operationId !== entry.marker.operationId ||
                !(entry.marker.kind === "intent" && await settledNatively(fence, entry.key, entry.marker)) &&
                !await verifiedSettled(connection, entry.marker, entry.outcome)) continue;
          } catch (error) { if (missing(error)) continue; throw error; }
        }
        eligible.push(entry);
      }
      for (const entry of eligible) await writeKey(fence.directory, entry.key);
      const remove = (name: string) => unlink(join(fence.directory, name)).catch(error => {
        if (!missing(error)) throw error;
      });
      // Make any observed marker removal durable before discarding its proof.
      // A marker still present at this barrier waits for the next compaction.
      const pendingAtBarrier = await this.gate.pending(fence);
      if (eligible.length || initial.some(name => releaseName.test(name))) await syncDirectory(fence.directory);
      let removedOutcomes = 0;
      for (const entry of eligible) {
        fence.controlRevision();
        if (pendingAtBarrier?.operationId === entry.marker.operationId ||
            (await this.gate.pending(fence))?.operationId === entry.marker.operationId) continue;
        await remove(entry.name);
        await remove(`intent-completion-${entry.key}.json`);
        removedOutcomes++;
      }
      const owners = new Map<string, string[]>();
      for (const name of initial) {
        const journalId = finalizerName.exec(name)?.[1];
        if (!journalId) continue;
        const records = owners.get(journalId) ?? [];
        records.push(name);
        owners.set(journalId, records);
      }
      let removedReleases = 0;
      for (const name of initial) {
        const journalId = releaseName.exec(name)?.[1];
        if (!journalId || pendingAtBarrier?.journalId === journalId ||
            (await this.gate.pending(fence))?.journalId === journalId) continue;
        try {
          const entry = releaseReceipt.parse(JSON.parse(await privateRead(join(fence.directory, name), 4096)));
          if (await hasKey(fence.directory, hash(entry.operationId))) {
            for (const owner of owners.get(journalId) ?? []) await remove(owner);
            await remove(name);
            removedReleases++;
          }
        } catch (error) { if (!missing(error)) throw error; }
      }
      if (removedOutcomes || removedReleases) await syncDirectory(fence.directory);
      return { removedOutcomes, removedReleases };
    });
  }
}
