import { join } from "node:path";
import { z } from "zod";
import { shadowOperations } from "../../shared/shadow-rpc";
import type { Enrolment } from "./control-store";
import type { ShadowPaths } from "./paths";
import { missing, privateRead, privateWrite } from "./private-files";

const operations = z.array(z.enum(shadowOperations)).max(shadowOperations.length);
const confirmation = z.strictObject({
  format: z.literal(1), windowId: z.string(), baselineDigest: z.string(), confirmedAt: z.int().min(0), operator: z.string(),
  /** From the report that the server read itself when the user confirmed. */
  differences: operations, unpaired: operations,
  /** The user's written waiver, one operation at a time. */
  accepted: operations,
});
export type Confirmation = z.infer<typeof confirmation>;

const fileOf = (paths: ShadowPaths, key: string) => join(paths.control, `comparison-${key}.json`);

export async function saveConfirmation(paths: ShadowPaths, key: string, value: Confirmation) {
  await privateWrite(fileOf(paths, key), JSON.stringify(confirmation.parse(value)), true);
}

/** The confirmation for exactly this window and baseline. An older one no longer counts. */
export async function readConfirmation(paths: ShadowPaths, { key, window, baselineDigest }: Readonly<Enrolment>): Promise<Confirmation | undefined> {
  let text: string;
  try { text = await privateRead(fileOf(paths, key), 16 * 1024); }
  catch (error) {
    if (missing(error)) return;
    throw error;
  }
  const found = confirmation.parse(JSON.parse(text));
  return window && found.windowId === window.id && found.baselineDigest === baselineDigest ? found : undefined;
}
