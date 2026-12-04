import { mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

declare global {
  var paseoTestHomeSetup: { inheritedHome: string | undefined } | undefined;
}

globalThis.paseoTestHomeSetup = { inheritedHome: process.env.PASEO_HOME };
const testHome = mkdtempSync(join(realpathSync(tmpdir()), "paseo-vitest-"));
process.env.PASEO_HOME = testHome;

// Keep late worker callbacks pointed at scratch space until the worker exits.
afterAll(() => rm(testHome, { recursive: true, force: true }));
