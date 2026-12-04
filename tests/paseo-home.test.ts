import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { expect, it } from "vitest";

it("uses a fresh temporary Paseo home instead of the inherited daemon home", async () => {
  const home = process.env.PASEO_HOME;
  expect(home).toBeDefined();
  expect(globalThis.paseoTestHomeSetup).toBeDefined();
  expect(home).not.toBe(globalThis.paseoTestHomeSetup?.inheritedHome);
  const absoluteHome = await realpath(home!);
  expect(dirname(absoluteHome)).toBe(await realpath(tmpdir()));
  expect(basename(absoluteHome)).toMatch(/^paseo-vitest-/);
});
