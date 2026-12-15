// Bundles the runner into a temporary folder first, because the plugin's sources import each other without file endings.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { rolldown } from "rolldown";

const folder = mkdtempSync(join(tmpdir(), "ui-bench-run-"));
process.env.UI_BENCH_ROOT = resolve(import.meta.dirname, "../..");
try {
  const build = await rolldown({ input: join(import.meta.dirname, "run.ts"), platform: "node", external: ["rolldown"] });
  await build.write({ file: join(folder, "run.mjs"), format: "esm", paths: { rolldown: import.meta.resolve("rolldown") } });
  await build.close();
  await import(pathToFileURL(join(folder, "run.mjs")).href);
} finally { rmSync(folder, { recursive: true, force: true }); }
