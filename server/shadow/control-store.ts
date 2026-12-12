import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { z } from "zod";
import { shadowScope } from "../../shared/shadow-rpc";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { identifier } from "../kernel-client/handshake";
import { ControlSlots, hash, indexLimit, RevisionTaken, revisionRecord, type Head, type RevisionRecord } from "./control-slots";
import { createControlDirectories, validateHomes, type ShadowPaths } from "./paths";
import { missing, privateDirectory, privateRead, privateWrite } from "./private-files";

type Api = PluginHandlerContext["paseo"];
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const ref = z.string().min(1).max(512);
const kernelId = (prefix: string) => z.string().refine(value => identifier(value, prefix));
// Replaces the index file once the revision slots are the authority. Builds that still write the file refuse it.
const converted = `${JSON.stringify({ format: 2, revisions: "revisions" })}\n`;

const enrolmentSchema = z.strictObject({
  key: z.uuid(), projectId: ref, workspaceId: ref, teamId: ref, definition: ref,
  placementRevision: revision, mode: z.enum(["off", "shadow"]), modeRevision: revision,
  nodeId: kernelId("node"), kernelProjectId: kernelId("proj"), swarmId: kernelId("swarm"),
  baselineRevision: revision, baselineTrusted: z.boolean(),
  trust: z.strictObject({ host: z.enum(["isolated", "sandboxed", "mixed", "unknown"]), membersSandboxed: z.boolean() }).optional(),
  baselineDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
  appliedSourceDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
  baselineIssue: z.literal("baseline_expired").optional(),
  window: z.strictObject({ id: kernelId("win"), openedAt: revision, controlRevision: revision }).optional(),
  pendingWindow: z.strictObject({ operationId: z.uuid(), open: z.boolean(), controlRevision: revision, observedFrom: revision.optional(),
    scope: shadowScope.optional() }).optional(),
  pendingBaseline: z.strictObject({ operationId: z.uuid(), policyDigest: z.string(), sourceDigest: z.string(),
    appliedSourceDigest: z.string().optional(), observedFrom: revision }).optional(),
  // Set before closing native admission and retained until verified hand-back.
  primaryFence: z.literal(true).optional(),
  retired: z.boolean().optional(),
});

const indexSchema = z.strictObject({
  format: z.literal(1), installation: z.uuid(), revision, operationId: z.uuid(), changedAt: revision,
  action: z.string().max(64), actor: kernelId("op").optional(),
  binary: z.strictObject({ path: z.string().max(4096), sha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }).optional(),
  credentials: z.strictObject({ generation: z.uuid(), nodeId: kernelId("node"), operator: kernelId("op"), observer: kernelId("obs") }).optional(),
  enrolments: z.array(enrolmentSchema).max(1024),
}).superRefine(({ enrolments }, context) => {
  const keys = new Set<string>();
  const swarms = new Set<string>();
  const placements = new Set<string>();
  for (const item of enrolments) {
    const workspace = JSON.stringify([item.projectId, item.workspaceId]);
    if (keys.has(item.key) || swarms.has(item.swarmId) || (!item.retired && placements.has(workspace))) {
      context.addIssue({ code: "custom", message: "The kernel control index has conflicting enrolments." });
      return;
    }
    keys.add(item.key);
    swarms.add(item.swarmId);
    if (!item.retired) placements.add(workspace);
  }
});

export type ControlIndex = z.infer<typeof indexSchema>;
export type Enrolment = z.infer<typeof enrolmentSchema>;
/** The kernel refuses Shadow evidence for a Swarm it owns, so a protected row is no longer shadowed. */
export const isShadowed = (row: Readonly<Enrolment> | undefined) => row?.mode === "shadow" && !row.primaryFence;
export type NativeScope = { projectId: string; workspaceId: string; teamId?: string };
export type ControlSnapshot = { state: "off" | "unavailable" } | { state: "ready"; index: ControlIndex };

function freeze(value: unknown) {
  if (value !== null && typeof value === "object") {
    for (const member of Object.values(value)) freeze(member);
    Object.freeze(value);
  }
}

export class ControlStore {
  #snapshot: ControlSnapshot = { state: "off" };
  #workspaceMoves = new Map<string, { workspaceId: string; write: Promise<void> }>();
  #last?: RevisionRecord;
  readonly #slots: ControlSlots;
  #pending: Promise<unknown> = Promise.resolve();

  constructor(readonly paths: ShadowPaths, private readonly protect?: () => Promise<void>) {
    this.#slots = new ControlSlots(paths.control);
  }

  snapshot(): ControlSnapshot { return this.#snapshot; }

  enrolment(key: string) {
    return this.#snapshot.state === "ready" ? this.#snapshot.index.enrolments.find(row => row.key === key) : undefined;
  }

  enrolled(scope: NativeScope): Enrolment | undefined {
    if (this.#snapshot.state !== "ready") return;
    return this.#snapshot.index.enrolments.find(item => !item.retired && item.projectId === scope.projectId &&
      (this.#workspaceMoves.get(item.key)?.workspaceId ?? item.workspaceId) === scope.workspaceId && (scope.teamId === undefined || item.teamId === scope.teamId));
  }

  nativePlacement(record: Enrolment) {
    const workspaceId = this.#workspaceMoves.get(record.key)?.workspaceId;
    return workspaceId ? { ...record, workspaceId } : record;
  }

  moving(key: string, workspaceId: string, write: Promise<void>) {
    this.#workspaceMoves.set(key, { workspaceId, write });
    void write.finally(() => {
      if (this.#workspaceMoves.get(key)?.write === write) this.#workspaceMoves.delete(key);
    }).catch(() => {});
  }

  refresh(paseo: Api, { readOnly = false } = {}) {
    return this.#serial(async () => {
      try { return await this.#load(paseo, readOnly); }
      catch { return this.#snapshot = { state: "unavailable" } as const; }
    });
  }

  initialize(paseo: Api) {
    return this.#serial(async () => {
      const snapshot = await this.#load(paseo).catch(cause => {
        throw new Error("The existing kernel control installation is unavailable.", { cause });
      });
      if (snapshot.state === "ready") return snapshot.index;
      await validateHomes(this.paths, paseo);
      await createControlDirectories(this.paths, this.protect);
      const index: ControlIndex = { format: 1, installation: randomUUID(), revision: 0, operationId: randomUUID(),
        action: "initialize", changedAt: Date.now(), enrolments: [] };
      // An interrupted first provisioning stays unavailable until explicitly repaired on the host.
      await privateWrite(this.paths.marker, `${index.installation}\n`, false);
      await mkdir(this.#slots.directory, { mode: 0o700 });
      await this.#commit(index, null);
      await privateWrite(this.paths.index, converted, false);
      return index;
    });
  }

  update(paseo: Api, expected: number, operation: { id: string; action: string; actor?: string },
    edit: (index: ControlIndex) => void): Promise<ControlIndex> {
    return this.#serial(async () => {
      const snapshot = await this.#load(paseo);
      if (snapshot.state !== "ready" || snapshot.index.revision !== expected) throw new RevisionTaken();
      await this.#convert();
      const next = structuredClone(snapshot.index);
      edit(next);
      next.revision++;
      next.operationId = operation.id;
      next.action = operation.action;
      next.changedAt = Date.now();
      next.actor = operation.actor;
      const index = indexSchema.parse(next);
      await this.#commit(index, this.#last!.sha256);
      // The new revision is already published. The next write retries an interrupted cleanup.
      await this.#slots.shrink(index.revision).catch(() => {});
      return index;
    });
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#pending.then(work, work);
    this.#pending = next;
    return next;
  }

  async #load(paseo: Api, readOnly = false): Promise<ControlSnapshot> {
    const marker = await privateRead(this.paths.marker, 128).catch(async error => {
      if (missing(error) && !this.#last) return null;
      await this.protect?.();
      throw error;
    });
    if (marker === null) {
      const exists = await privateRead(this.paths.index, indexLimit).then(() => true, error => {
        if (missing(error)) return false;
        throw error;
      });
      if (exists) throw new Error("The kernel control provisioning marker is missing.");
      return this.#snapshot = { state: "off" };
    }
    await this.protect?.();
    await validateHomes(this.paths, paseo);
    await privateDirectory(this.paths.control);
    const { slot, bytes } = await this.#read();
    const index = indexSchema.parse(JSON.parse(bytes));
    const sha256 = hash(bytes);
    const durable = slot ? this.#floor(slot, index) : revisionRecord.parse(JSON.parse(await privateRead(this.paths.highWater, 1024)));
    if (marker !== `${index.installation}\n` || [durable, this.#last].some(last => last && (index.installation !== last.installation ||
      index.revision < last.revision || (index.revision === last.revision && sha256 !== last.sha256)))) {
      throw new Error("The kernel control index was rolled back or replaced.");
    }
    if (index.revision > durable.revision) {
      if (readOnly) throw new Error("The kernel control revision is not yet witnessed.");
      const record = { installation: index.installation, revision: index.revision, sha256 };
      if (slot) await this.#slots.witness(record);
      else await privateWrite(this.paths.highWater, JSON.stringify(record), true);
    }
    this.#publish(index, sha256);
    return this.#snapshot;
  }

  async #read() {
    for (let attempt = 0; ; attempt++) {
      const slot = await this.#slots.head();
      const file = await privateRead(this.paths.index, indexLimit);
      // A conversion that stopped halfway leaves the index file beside its only slot. Any other content is a second history.
      if (file === converted ? slot : !slot || (slot.only && hash(file) === slot.sha256)) return { slot, bytes: slot?.bytes ?? file };
      // Another process may have converted the file between the two reads.
      if (attempt === 2) throw new Error("The kernel control index was changed outside its revisions.");
    }
  }

  /** An unwitnessed slot counts as one revision above the floor, so a loader that may write finishes it. */
  #floor({ installation, revision: number, sha256, witnessed }: Head, index: ControlIndex): RevisionRecord {
    if (index.installation !== installation || index.revision !== number) throw new Error("A kernel control revision is damaged.");
    return { installation, revision: witnessed ? number : number - 1, sha256 };
  }

  /** Publish one revision. A crash after the slot leaves it for the next loader to witness. */
  async #commit(index: ControlIndex, previous: string | null) {
    const bytes = `${JSON.stringify(index)}\n`;
    if (Buffer.byteLength(bytes) > indexLimit) throw new Error("The kernel control index is full.");
    const record = { installation: index.installation, revision: index.revision, sha256: hash(bytes) };
    await this.#slots.reserve(record.installation, record.revision, previous, bytes);
    await this.#slots.witness(record);
    this.#publish(index, record.sha256);
  }

  /** Move a verified single index file into the first slot. Every step can be repeated by any process. */
  async #convert() {
    const file = await privateRead(this.paths.index, indexLimit);
    if (file === converted) return;
    const last = this.#last!;
    if (hash(file) !== last.sha256) throw new RevisionTaken();
    await privateDirectory(this.#slots.directory, true);
    await this.#slots.reserve(last.installation, last.revision, null, file).catch(error => {
      if (!(error instanceof RevisionTaken)) throw error;
    });
    const head = await this.#slots.head();
    if (head?.revision !== last.revision || head.sha256 !== last.sha256) throw new RevisionTaken();
    await this.#slots.witness(last);
    await privateWrite(this.paths.index, converted, true);
  }

  #publish(index: ControlIndex, sha256: string) {
    this.#last = { installation: index.installation, revision: index.revision, sha256 };
    freeze(index);
    this.#snapshot = { state: "ready", index };
  }
}
