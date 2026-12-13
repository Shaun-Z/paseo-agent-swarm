import { lstat, readdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { ControlSlots } from "./control-slots";
import { ControlStore, type ControlSnapshot, type Enrolment } from "./control-store";
import { shadowPaths, type ShadowPaths } from "./paths";
import { missing, privateRead } from "./private-files";

type Api = PluginHandlerContext["paseo"];
/** Any one of the saved identities is enough: a protected definition stays protected under another Workspace or Team ID. */
export type NativeTarget = { projectId: string; workspaceId?: string; teamId?: string; definition?: string };

/** For actions that the kernel does not carry out yet. */
export const HAND_BACK_FIRST = "To do this, hand the swarm back to Paseo first.";

export class NativeFenced extends Error {
  constructor(readonly reason: "primary_fence" | "control_unavailable") {
    super(reason === "primary_fence"
      ? "This swarm is managed by the swarm kernel or is switching to it. Nothing was changed."
      : "The kernel control records cannot be read, so this swarm may be managed by the swarm kernel. Nothing was changed.");
  }
}

const sameId = (left: string, right: string | undefined) => right !== undefined && left.toLowerCase() === right.toLowerCase();

export function protectedEnrolment(rows: readonly Enrolment[], target: NativeTarget) {
  return rows.find(row => row.primaryFence && row.projectId === target.projectId &&
    (row.workspaceId === target.workspaceId || row.definition === target.definition || sameId(row.teamId, target.teamId)));
}

/** Records that only a switch creates. The flag is written before the fence directory, so look for both. */
async function switchStarted(paths: ShadowPaths) {
  const fenced = await readdir(paths.control).then(names => names.some(name => name.startsWith("fence-")), error => !missing(error));
  return fenced || await new ControlSlots(paths.control).mentions("primaryFence") ||
    await privateRead(paths.index, 2 * 1024 * 1024).then(bytes => bytes.includes("primaryFence"), () => false);
}

async function witness(paths: ShadowPaths, paseo: Api): Promise<ControlSnapshot> {
  // A separate read-only store never changes the Shadow runtime's snapshot. Another writer may be between
  // the index and its watermark, so allow it to finish.
  const store = new ControlStore(paths);
  for (let attempt = 0; ; attempt++) {
    const snapshot = await store.refresh(paseo, { readOnly: true });
    if (snapshot.state !== "unavailable" || attempt === 2) return snapshot;
    await delay(20);
  }
}

/** Why a native change must be refused, or undefined when the native path owns the Swarm. */
export async function nativeFence(paseo: Api, target: NativeTarget): Promise<NativeFenced | undefined> {
  const paths = shadowPaths(process.env.PASEO_HOME);
  if (!paths) return;
  // A host that never set up the kernel has neither path: no inventory request and no directory scan.
  const present = (path: string) => lstat(path).then(() => true, error => !missing(error));
  if (!await present(paths.marker) && !await present(paths.control)) return;
  const snapshot = await witness(paths, paseo);
  if (snapshot.state === "ready") {
    return protectedEnrolment(snapshot.index.enrolments, target) && new NativeFenced("primary_fence");
  }
  // Off and Shadow keep working with unreadable control records until a switch has been started on this host.
  return await switchStarted(paths) ? new NativeFenced("control_unavailable") : undefined;
}

/**
 * Every native writer calls this under the Project write lock, before its first write, archive, create or reload.
 * `tests/shadow/native-writers.test.ts` fails for a new RPC, hook or agent tool that is not classified there.
 */
export async function assertNativeOwned(paseo: Api, target: NativeTarget) {
  const fenced = await nativeFence(paseo, target);
  if (!fenced) return;
  if (fenced.reason === "primary_fence") fenced.message += ` ${HAND_BACK_FIRST}`;
  throw fenced;
}
