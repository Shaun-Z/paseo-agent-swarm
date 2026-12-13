import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { KernelV03Connection } from "../kernel-client";
import { FRAME_MAX, serializeObject } from "../kernel-client/framing";
import { identifier } from "../kernel-client/handshake";
import type { ControlIndex, ControlStore, Enrolment } from "../shadow/control-store";
import type { SwitchReason } from "../../shared/kernel-rpc";
import { EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import type { HandbackRecord } from "./downgrade";
import type { FenceStore } from "./fence-store";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const number = z.int().min(0);

/** The reviewed row and the Operator that owns the transition. The fence scope pins the kernel home. */
export const enrolmentBinding = z.strictObject({
  version: z.literal(1), key: z.uuid(), digest,
  operatorId: z.string().refine(value => identifier(value, "op")),
});
const rowChange = z.strictObject({
  primaryFence: z.boolean().optional(),
  mode: z.enum(["off", "shadow"]).optional(),
  workspaceId: z.string().min(1).max(512).optional(),
  closeWindow: z.literal(true).optional(),
  /** The kernel's policy revision. A switch raises it, and the next baseline has to name the current one.
   * The user never approved that policy as the Shadow baseline, so the trust ends with the same write. */
  baseline: z.strictObject({ revision: number, trusted: z.literal(false) }).optional(),
});
/** One predeclared row write. Only the exact predecessor may publish the exact successor. */
export const rowWrite = z.strictObject({
  operationId: z.uuid(), change: rowChange, from: digest, to: digest, modeRevision: number,
});
export type RowChange = z.infer<typeof rowChange>;
export type RowWrite = z.infer<typeof rowWrite>;

/** Window and baseline bookkeeping stay outside: they change without changing who owns the Swarm. */
export function enrolmentDigest(installation: string, row: Readonly<Enrolment>) {
  return contentDigest(serializeObject({
    version: 1, installation, swarm_id: row.swarmId, node_id: row.nodeId, kernel_project_id: row.kernelProjectId,
    project_id: row.projectId, workspace_id: row.workspaceId, team_id: row.teamId, definition: row.definition,
    mode: row.mode, mode_revision: row.modeRevision, placement_revision: row.placementRevision,
    primary_fence: row.primaryFence === true, retired: row.retired === true,
  }, FRAME_MAX, true));
}

function changeRow(row: Readonly<Enrolment>, change: Readonly<RowChange>): Enrolment {
  const next = structuredClone(row) as Enrolment;
  next.modeRevision++;
  if (change.primaryFence === true) next.primaryFence = true;
  if (change.primaryFence === false) delete next.primaryFence;
  if (change.mode) next.mode = change.mode;
  if (change.workspaceId) {
    next.workspaceId = change.workspaceId;
    next.placementRevision++;
  }
  if (change.closeWindow) {
    delete next.window;
    delete next.pendingWindow;
  }
  if (change.baseline) {
    next.baselineRevision = change.baseline.revision;
    next.baselineTrusted = change.baseline.trusted;
  }
  return next;
}

export function planRowWrite(installation: string, row: Readonly<Enrolment>, change: RowChange) {
  const next = changeRow(row, change);
  const write: RowWrite = { operationId: randomUUID(), change, modeRevision: next.modeRevision,
    from: enrolmentDigest(installation, row), to: enrolmentDigest(installation, next) };
  return { write, next };
}

/** Publish one predeclared write. A write that already landed succeeds without another revision. */
export interface EnrolmentWriter {
  publish(key: string, write: Readonly<RowWrite>, actor?: string): Promise<void>;
}

export type SavedPlacement = {
  projectId: string; teamId: string; definition: string; workspaceId: string;
  /** Another live runtime binding already uses this Workspace. */
  claimed: boolean;
};
/** Read the saved definition and runtime binding. Throw when either cannot be verified. */
export interface PlacementReader {
  read(row: Readonly<Enrolment>): Promise<SavedPlacement>;
}
export type NativeMember = {
  memberId: string;
  /** A live settings update or a prompt reload still waits to reach this session. */
  pending: boolean;
  /** The session exists and runs the saved provider, model, mode and thinking. */
  matches: boolean;
  /** The member has no live session. The kernel would end such an imported member soon after the switch. */
  unbound?: boolean;
};
/** Read what the native side still has to finish. It never changes a session. */
export interface NativeReader {
  /** Run `work` while no native writer or message delivery of this Swarm can act. */
  exclusive<T>(row: Readonly<Enrolment>, work: () => Promise<T>): Promise<T>;
  /** Every bound member. Throw when they cannot be verified. */
  read(row: Readonly<Enrolment>): Promise<NativeMember[]>;
  /** The exact text of the saved definition file. Throw when it is missing or unreadable. */
  definition(row: Readonly<Enrolment>): Promise<string>;
  /** The highest number that a native message can have. Call it inside `exclusive`. Throw when it cannot be read. */
  lastSeq(row: Readonly<Enrolment>): Promise<number>;
  /** Monotonic milliseconds. */
  now(): number;
}
/** Compare the kernel's state with the native side of a hand-back. */
export interface HandbackMirror {
  /** Read-only, and run while the kernel is still in charge. Throw when the native side could not take the Swarm back. */
  check(fence: FenceStore, connection: KernelV03Connection, row: Readonly<Enrolment>): Promise<unknown>;
  /** Write the verified, consumed record to the native side. A repeat continues where an earlier attempt stopped. */
  apply(fence: FenceStore, row: Readonly<Enrolment>, record: HandbackRecord, policyDigest: string): Promise<unknown>;
  /** Read-only proof that `apply` finished for this record. Throw when the user has to act first. */
  verify(fence: FenceStore, record: HandbackRecord): Promise<boolean>;
}
/** Every reason on this host against a switch to the kernel. `kernel.check` and begin use the same one. */
export type SwitchReview = (index: Readonly<ControlIndex>, row: Readonly<Enrolment>) => Promise<readonly SwitchReason[]>;
export type EnrolmentPorts = { writer: EnrolmentWriter; placement: PlacementReader; native: NativeReader; mirror: HandbackMirror;
  review: SwitchReview };

/** Begin found something that the check did not show, or that nobody repaired. */
export class SwitchRefused extends EffectsBlocked {
  constructor(readonly reasons: readonly SwitchReason[]) {
    super(reasons[0]!.reason);
    this.message = `This Swarm cannot switch to the kernel now: ${reasons.map(item => item.reason).join(", ")}. Nothing was switched.`;
  }
}

export class NativeNotReady extends EffectsBlocked {
  constructor(reason: "update_pending" | "member_without_session" | "settings_changed", readonly members: readonly string[]) {
    super(reason);
    this.message = reason === "update_pending"
      ? `Wait until pending updates have reached these members, then try again: ${members.join(", ")}.`
      : reason === "member_without_session"
      ? `These members have no session. Start them with Apply or remove them, accept a new baseline, then try again: ${members.join(", ")}.`
      : `These members do not run their saved settings. Restore the settings or Apply them, then try again: ${members.join(", ")}.`;
  }
}

/** Call this inside `exclusive`. Drift is checked only once the row is protected. */
export async function assertNativeReady(native: NativeReader, row: Readonly<Enrolment>, checks: "pending" | "pending and settings") {
  let members: NativeMember[];
  try { members = await native.read(row); }
  catch { throw new EffectsBlocked("native_unverified"); }
  const pending = members.filter(member => member.pending);
  if (pending.length) throw new NativeNotReady("update_pending", pending.map(member => member.memberId));
  const unbound = checks === "pending" ? [] : members.filter(member => member.unbound);
  if (unbound.length) throw new NativeNotReady("member_without_session", unbound.map(member => member.memberId));
  const changed = checks === "pending" ? [] : members.filter(member => !member.matches);
  if (changed.length) throw new NativeNotReady("settings_changed", changed.map(member => member.memberId));
}

/** Resolve the Workspace recorded by the native side, or refuse when the row cannot be reconciled with it. */
export async function readMovedWorkspace(reader: PlacementReader, index: Readonly<ControlIndex>, row: Readonly<Enrolment>) {
  let saved: SavedPlacement;
  try { saved = await reader.read(row); }
  catch { throw new EffectsBlocked("placement_unverified"); }
  if (saved.projectId !== row.projectId || saved.teamId !== row.teamId || saved.definition !== row.definition) {
    throw new EffectsBlocked("placement_changed");
  }
  if (saved.workspaceId === row.workspaceId) return;
  if (saved.claimed || index.enrolments.some(other => other.key !== row.key && (!other.retired || other.primaryFence) &&
      other.workspaceId === saved.workspaceId)) throw new EffectsBlocked("placement_claimed");
  return saved.workspaceId;
}

/**
 * The row writer over the current control index. A lost revision is read again before the next attempt.
 * Nothing constructs this in production before activation.
 */
export function controlEnrolmentWriter(control: Pick<ControlStore, "refresh" | "update">,
  paseo: PluginHandlerContext["paseo"]): EnrolmentWriter {
  return {
    async publish(key, write, actor) {
      let failure: { revision: number; cause: unknown } | undefined;
      for (;;) {
        const snapshot = await control.refresh(paseo);
        if (snapshot.state !== "ready") throw new EffectsBlocked("control_unavailable");
        const { installation, revision, enrolments } = snapshot.index;
        const current = enrolments.find(row => row.key === key);
        const found = current && enrolmentDigest(installation, current);
        if (found === write.to) return;
        if (found !== write.from) throw new EffectsBlocked("fence_changed");
        // Only another writer's revision justifies a retry against the same predecessor.
        if (failure?.revision === revision) throw failure.cause;
        try {
          await control.update(paseo, revision, { id: write.operationId, action: "primary_fence", actor }, index => {
            const position = index.enrolments.findIndex(row => row.key === key);
            const row = index.enrolments[position];
            if (!row || index.installation !== installation || enrolmentDigest(installation, row) !== write.from) {
              throw new EffectsBlocked("fence_changed");
            }
            const next = changeRow(row, write.change);
            if (enrolmentDigest(installation, next) !== write.to) throw new EffectsBlocked("fence_changed");
            index.enrolments[position] = next;
          });
          return;
        } catch (cause) { failure = { revision, cause }; }
      }
    },
  };
}
