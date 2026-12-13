import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { exclusive } from "../research-team";
import { shellQuote } from "../shadow/kernel-approval";
import { missing, privateDirectory, privateRead, privateWrite } from "../shadow/private-files";
import { EffectsBlocked } from "./attachment";
import type { FenceStore } from "./fence-store";

const saved = z.strictObject({
  format: z.literal(1), modeRevision: z.int().min(0), id: z.uuid(), nativeMode: z.enum(["off", "shadow"]), attempt: z.int().min(1).max(999),
});
type Saved = z.infer<typeof saved>;

export type DowngradeCommands = {
  operationId: string; nativeMode: "off" | "shadow"; attempt: number;
  /** In this order. The kernel has to be stopped before `prepare`, and `status` shows its process ID. */
  status: string; prepare: string; downgrade: string;
};
export type DowngradeChoice = { nativeMode?: "off" | "shadow"; prepareAgain?: boolean };

/**
 * The terminal commands that give a Swarm back while its kernel cannot run. The plugin starts none of them and believes none
 * of their files: the kernel's record decides afterwards. `prepare` refuses an existing file, and a request gets stale with
 * every connection of a Driver. So each new attempt gets its own file, for the same operation.
 */
export async function downgradeCommands(fence: Pick<FenceStore, "directory" | "inspect" | "scope">, { kernelHome, binary }: { kernelHome: string; binary?: string },
  { nativeMode, prepareAgain }: DowngradeChoice = {}): Promise<DowngradeCommands> {
  const directory = join(fence.directory, "downgrade"), path = join(directory, "operation.json");
  return exclusive(path, async () => {
    const { mode, phase, revisions } = await fence.inspect();
    // While a switch is open, the kernel can already be in charge. `prepare` refuses if it is not.
    if (phase === "stable" && mode !== "kernel_primary") throw new EffectsBlocked("fence_changed");
    await privateDirectory(directory, true);
    const before = await privateRead(path, 4096).then(text => saved.parse(JSON.parse(text))).catch(error => {
      // The kernel keeps the operation. Without this file, a new one only needs a new request.
      if (missing(error) || error instanceof SyntaxError || error instanceof z.ZodError) return undefined;
      throw error;
    });
    // Another native mode is another operation, because the kernel compares the whole request.
    const same = before?.modeRevision === revisions.mode && (!nativeMode || nativeMode === before.nativeMode) ? before : undefined;
    const next: Saved = same ? { ...same, attempt: same.attempt + (prepareAgain ? 1 : 0) }
      : { format: 1, modeRevision: revisions.mode, id: randomUUID(), nativeMode: nativeMode ?? "off", attempt: 1 };
    // The ID is on disk before anybody can use it.
    if (!same || prepareAgain) await privateWrite(path, JSON.stringify(saved.parse(next)), true);
    const operationId = `downgrade:${next.id}`;
    const request = shellQuote(join(directory, `request-${next.id}-${next.attempt}.json`));
    const receipt = shellQuote(join(directory, `receipt-${next.id}-${next.attempt}.json`));
    const kernel = `${shellQuote(binary ?? "swarm-kernel")} --home ${shellQuote(kernelHome)}`;
    return { operationId, nativeMode: next.nativeMode, attempt: next.attempt, status: `${kernel} status`,
      // Both print their result for people on the terminal, and a JSON object for programs on stdout. The kernel keeps the record.
      prepare: `${kernel} swarm downgrade prepare --swarm ${shellQuote(fence.scope.swarmId)} --native-mode ${next.nativeMode}` +
        ` --operation-id ${shellQuote(operationId)} --out ${request} > /dev/null`,
      downgrade: `${kernel} swarm downgrade --request ${request} --receipt ${receipt} > /dev/null` };
  });
}
