import { createHash } from "node:crypto";
import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { KernelV03Connection } from "../kernel-client";
import { privateDirectory, privateRead, privateWrite, syncDirectory, missing } from "../shadow/private-files";
import type { EffectGate, EffectMarker } from "./effect-gate";
import type { FenceStore } from "./fence-store";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const indexes = /^settled-effects-([0-9a-f]{64})\.json$/;
const keys = z.array(digest).min(1).max(256).refine(values =>
  values.every((value, index) => index === 0 || values[index - 1] < value));
const release = z.strictObject({ operationId: z.string().min(1).max(512) });
const releaseName = /^released-([0-9a-f-]{36})\.json$/;
const outcomeName = /^effect-([0-9a-f]{64})\.json$/;

/** Exact tombstones carry durable replay evidence without retaining full effect records. */
async function readCompacted(fence: FenceStore, names?: readonly string[]) {
  const compacted = new Set<string>();
  for (const name of names ?? await readdir(fence.directory)) {
    if (!name.startsWith("settled-effects-") || name.endsWith(".tmp")) continue;
    const expected = indexes.exec(name)?.[1];
    const bytes = await privateRead(join(fence.directory, name), 16 * 1024 + 2048);
    if (expected !== hash(bytes)) throw new Error("A compacted effect index is corrupt.");
    for (const key of keys.parse(JSON.parse(bytes))) compacted.add(key);
  }
  return compacted;
}

export async function hasCompactedOperation(fence: FenceStore, operationId: string) {
  return (await readCompacted(fence)).has(hash(operationId));
}

async function verifiedSettled(connection: KernelV03Connection, marker: EffectMarker) {
  if (marker.kind === "intent") {
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 32; page++) {
      const result = await connection.request("intent.list", { swarm_id: marker.swarmId, limit: 200, ...(cursor && { cursor }) });
      const intent = result.intents.find(item => item.intent_id === marker.claimId);
      if (intent) {
        return intent.swarm_id === marker.swarmId && intent.replay_key === marker.requestKey &&
          intent.lease_epoch >= marker.leaseEpoch && !intent.outcome_unknown &&
          (intent.state === "done" || intent.state === "failed" || intent.state === "cancelled");
      }
      cursor = result.next_cursor;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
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
      const compacted = await readCompacted(fence, initial);
      const outcomes: { name: string; key: string; marker: EffectMarker }[] = [];
      for (const name of initial) {
        const key = outcomeName.exec(name)?.[1];
        if (!key) continue;
        try {
          outcomes.push({ name, key, marker: (await this.gate.readOutcome(fence, name)).marker });
        } catch (error) { if (!missing(error)) throw error; }
      }
      outcomes.sort((left, right) => right.marker.startedAt - left.marker.startedAt ||
        (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
      const eligible: { name: string; key: string; marker: EffectMarker }[] = [];
      for (const entry of outcomes.slice(this.retain)) {
        if ((await this.gate.pending(fence))?.operationId === entry.marker.operationId) continue;
        if (!compacted.has(entry.key)) {
          try {
            const released = release.parse(JSON.parse(await privateRead(join(fence.directory, `released-${entry.marker.journalId}.json`), 4096)));
            if (released.operationId !== entry.marker.operationId || !await verifiedSettled(connection, entry.marker)) continue;
          } catch (error) { if (missing(error)) continue; throw error; }
        }
        eligible.push(entry);
      }
      for (let start = 0; start < eligible.length; start += 256) {
        const bucket = eligible.slice(start, start + 256).map(item => item.key).sort();
        const bytes = JSON.stringify(keys.parse(bucket));
        const path = join(fence.directory, `settled-effects-${hash(bytes)}.json`);
        await privateWrite(path, bytes, false).catch(async error => {
          if ((error as NodeJS.ErrnoException)?.code !== "EEXIST" || await privateRead(path, 16 * 1024 + 2048) !== bytes) throw error;
        });
        for (const key of bucket) compacted.add(key);
      }
      const remove = (name: string) => unlink(join(fence.directory, name)).catch(error => {
        if (!missing(error)) throw error;
      });
      let removedOutcomes = 0;
      for (const entry of eligible) {
        fence.controlRevision();
        if ((await this.gate.pending(fence))?.operationId === entry.marker.operationId) continue;
        await remove(entry.name);
        await remove(`intent-completion-${entry.key}.json`);
        removedOutcomes++;
      }
      let removedReleases = 0;
      for (const name of initial) {
        const journalId = releaseName.exec(name)?.[1];
        if (!journalId || (await this.gate.pending(fence))?.journalId === journalId) continue;
        try {
          const entry = release.parse(JSON.parse(await privateRead(join(fence.directory, name), 4096)));
          if (compacted.has(hash(entry.operationId))) {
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
