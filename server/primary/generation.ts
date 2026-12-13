import { lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { ControlSnapshot } from "../shadow/control-store";
import { missing, privateDirectory, privateRead, privateWrite, syncDirectory } from "../shadow/private-files";

const slot = /^([1-9][0-9]*)\.slot$/;
const temporary = /^(identity|[1-9][0-9]*\.slot)\.[0-9a-f-]{36}\.tmp$/;
const exists = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "EEXIST";
const record = (installation: string, number: number) => `${installation}\n${number}\n`;

function directories(root: string) {
  return [join(root, "worker-generations"), join(root, "worker-generation-witness")] as const;
}

/** Explicit provisioning step. Startup never recreates a missing namespace. */
export async function initializeWorkerGenerations(root: string, installation: string) {
  await privateDirectory(root);
  const namespace = directories(root);
  for (const path of namespace) {
    const found = await lstat(path).then(() => true, error => {
      if (missing(error)) return false;
      throw error;
    });
    if (found) throw new Error("Worker generation provisioning refuses an existing namespace.");
  }
  for (const path of namespace) {
    await mkdir(path, { mode: 0o700 });
    await privateWrite(join(path, "identity"), record(installation, 0), false);
  }
  await syncDirectory(root);
}

/**
 * For the first switch on this host, and only while it has no fence. Repeats what a crash or another worker left half done.
 * A namespace that lost one side after it was used is not repaired.
 */
export async function provisionWorkerGenerations(root: string, installation: string) {
  await privateDirectory(root);
  const namespace = directories(root);
  const found = await Promise.all(namespace.map(path => readdir(path).catch(error => {
    if (missing(error)) return undefined;
    throw error;
  })));
  if (found.some(names => names?.some(name => slot.test(name))) && found.some(names => !names?.includes("identity"))) {
    throw new Error("Worker generation records were lost.");
  }
  for (const path of namespace) {
    await mkdir(path, { mode: 0o700 }).catch(error => { if (!exists(error)) throw error; });
    await privateWrite(join(path, "identity"), record(installation, 0), false).catch(async error => {
      if (!exists(error) || await privateRead(join(path, "identity"), 512) !== record(installation, 0)) throw error;
    });
  }
  await syncDirectory(root);
}

async function slots(path: string, installation: string) {
  await privateDirectory(path);
  if (await privateRead(join(path, "identity"), 512) !== record(installation, 0)) throw new Error("Foreign generation namespace.");
  const numbers: number[] = [];
  for (const name of await readdir(path)) {
    if (name === "identity" || temporary.test(name)) continue;
    const match = slot.exec(name);
    const number = Number(match?.[1]);
    if (!Number.isSafeInteger(number) || await privateRead(join(path, name), 512) !== record(installation, number)) {
      throw new Error("Invalid generation slot.");
    }
    numbers.push(number);
  }
  return numbers.sort((left, right) => left - right);
}

/** A startup allocation, retained across every reconnect by this worker. */
export class WorkerGeneration {
  private constructor(readonly installation: string, readonly number: number) {}

  static async start(root: string, control: ControlSnapshot, minimum = 0): Promise<WorkerGeneration | undefined> {
    if (control.state === "off") return;
    if (control.state !== "ready") throw new Error("Worker generation is blocked by unavailable provisioning records.");
    const { installation } = control.index;
    const [reservations, witnessed] = directories(root);
    try {
      await privateDirectory(root);
      for (let attempt = 0; attempt < 64; attempt++) {
        // Read witnesses first. A later reservation can precede another worker's witness.
        const prior = await slots(witnessed, installation);
        const reserved = await slots(reservations, installation);
        if (reserved.some((number, index) => number !== index + 1) || (prior.at(-1) ?? 0) > reserved.length) {
          throw new Error("Worker generation slots were lost or rolled back.");
        }
        const number = reserved.length + 1;
        // Kernel authority can establish a higher floor than our local witnesses.
        if (number < minimum) throw new Error("Worker generation is below the required authority floor.");
        const name = `${number}.slot`;
        try {
          await privateWrite(join(reservations, name), record(installation, number), false);
        } catch (error) {
          if (exists(error)) continue;
          throw error;
        }
        await privateWrite(join(witnessed, name), record(installation, number), false);
        return Object.freeze(new WorkerGeneration(installation, number));
      }
      throw new Error("Worker generation allocation remained contended.");
    } catch (cause) {
      throw new Error(`Worker generation is blocked under ${root}.`, { cause });
    }
  }
}
