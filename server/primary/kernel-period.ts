import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { StructuredFeedMessage } from "../../shared/team-feed";
import type { KernelV03Connection, KernelV03Result } from "../kernel-client";
import { missing, privateDirectory, privateRead, privateWrite } from "../shadow/private-files";
import { saveKernelFeed } from "../kernel-feed";
import { sessionBindingKey } from "./attachment";
import type { FenceStore } from "./fence-store";
import { readEveryMessage } from "./switched";

type Directory = Pick<FenceStore, "directory">;
const limit = 256 * 1024;
const seq = z.int().min(0);

function file<T extends object>(name: string, shape: z.ZodType<T>) {
  const path = (fence: Directory) => join(fence.directory, name);
  return {
    read: (fence: Directory): Promise<T | undefined> => privateRead(path(fence), limit).then(text => shape.parse(JSON.parse(text))).catch(() => undefined),
    async write(fence: Directory, value: T) {
      await privateDirectory(fence.directory);
      await privateWrite(path(fence), JSON.stringify(shape.parse(value)), true);
    },
    remove: (fence: Directory) => unlink(path(fence)).catch(error => { if (!missing(error)) throw error; }),
  };
}

const period = file("kernel-period.json", z.strictObject({ format: z.literal(1), modeRevision: seq, driverId: z.string().min(1).max(64).optional(),
  sessions: z.array(z.string().min(1).max(256)).max(1024), lastNativeSeq: seq.optional() }));
/** The numbers that the kernel gave out, until their messages are saved in the Project. */
const unsaved = file("kernel-messages.json", z.strictObject({ format: z.literal(1), first: seq, last: seq }));

/**
 * Remember which Driver owns the sessions of this switch. The kernel tells nobody, and it gives their messages to no other
 * Driver. Without the record, a hand-back only waits longer, so nothing here may hold up the switch.
 */
export async function startKernelPeriod(fence: Directory, driverId: string | undefined, lastNativeSeq: number | undefined,
  { mode_revision, sessions }: Pick<KernelV03Result<"swarm.mode.commit">, "mode_revision" | "sessions">) {
  await period.write(fence, { format: 1, modeRevision: mode_revision, ...(driverId && { driverId }), ...(lastNativeSeq !== undefined && { lastNativeSeq }),
    sessions: sessions.map(item => sessionBindingKey(item.session)) }).catch(() => {});
}

/** Whether certainly every session belongs to another Driver than this one, so that waiting for their messages is useless. */
export async function ownedByAnother(fence: Directory, driverId: string, modeRevision: number,
  sessions: readonly { session_id: string; epoch: number }[]) {
  const saved = await period.read(fence);
  return !!saved?.driverId && saved.modeRevision === modeRevision && saved.driverId !== driverId && sessions.length > 0 &&
    sessions.every(session => saved.sessions.includes(sessionBindingKey(session)));
}

/** Call this before the hand-back finishes, with the number of the kernel's last message. */
export async function endKernelPeriod(fence: Directory, last: number) {
  const [current, before] = [await period.read(fence), await unsaved.read(fence)];
  const first = Math.min((current?.lastNativeSeq ?? 0) + 1, before?.first ?? Infinity);
  if (last >= first) await unsaved.write(fence, { format: 1, first, last });
}

/** The numbers of the messages that are still only in the kernel. */
export async function unsavedMessages(fence: Directory) {
  const found = await unsaved.read(fence);
  return found && { first: found.first, last: found.last };
}

/** Copy the kernel's messages into the Project, then call `note`. The kernel keeps them, so all of it can be repeated at any time. */
export async function saveKernelMessages(fence: Directory, connection: KernelV03Connection, swarmId: string, root: string, teamId: string,
  agents: ReadonlyMap<string, string>, note?: (messages: readonly StructuredFeedMessage[]) => Promise<unknown>) {
  const messages = await readEveryMessage(connection, swarmId, agents);
  await saveKernelFeed(root, teamId, messages);
  await note?.(messages);
  await unsaved.remove(fence);
}
