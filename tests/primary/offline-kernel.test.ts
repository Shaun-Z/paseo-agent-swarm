import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { kernelCommand } from "../../server/primary/offline-kernel";
import { shadowPaths } from "../../server/shadow/paths";
import { createServerFixture } from "../fixtures/team-server";

/** A script in place of the kernel. It runs for real, with the checks and limits of the plugin. */
async function fixture(body: string) {
  const f = await createServerFixture();
  onTestFinished(f.cleanup);
  const home = await realpath(await mkdtemp(join(tmpdir(), "offline-kernel-")));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const paths = { ...shadowPaths(home)!, kernel: join(home, "kernel home") };
  for (const path of [paths.plugin, paths.control, paths.kernel]) await mkdir(path, { recursive: true, mode: 0o700 });
  const path = join(home, "swarm-kernel"), script = `#!/bin/sh\n${body}\n`;
  await writeFile(path, script, { mode: 0o700 });
  const sha256 = createHash("sha256").update(script).digest("hex");
  const stop = new AbortController();
  const run = (args: string[], options: { limitMs?: number; maximumBytes?: number; sha256?: string } = {}) =>
    kernelCommand(paths, f.ctx.paseo, { path, sha256: options.sha256 ?? sha256 })(args,
      { signal: stop.signal, limitMs: options.limitMs ?? 10_000, maximumBytes: options.maximumBytes ?? 1_000 });
  const pid = async () => Number(await vi.waitFor(async () => {
    const text = await readFile(join(paths.kernel, "pid"), "utf8");
    if (!text.endsWith("\n")) throw new Error("The process has not started.");
    return text;
  }, { timeout: 10_000 }));
  const alive = (id: number) => { try { process.kill(id, 0); return true; } catch { return false; } };
  return { home, paths, path, run, stop, pid, alive };
}
/** Write the process ID into the kernel home, then become a process that does not end. */
const hang = 'echo $$ > "$2/pid.new"; mv "$2/pid.new" "$2/pid"; exec sleep 600';

describe.skipIf(process.platform !== "linux")("a command of the kernel binary", { timeout: 30_000 }, () => {
  it("gets its arguments as they are, no input and no environment of the plugin", async () => {
    vi.stubEnv("KERNEL_TEST_SECRET", "secret");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const x = await fixture(`printf '%s\\n' "$@"; printf 'input:%s\\n' "$(cat)"; /usr/bin/env; echo problem >&2; exit 1`);
    const result = await x.run(["swarm", "show", "--swarm", "a b; $(touch /tmp/never) 'c'"]);
    const lines = result.stdout.toString().trimEnd().split("\n");
    expect(lines.slice(0, 7)).toEqual(["--home", x.paths.kernel, "swarm", "show", "--swarm", "a b; $(touch /tmp/never) 'c'", "input:"]);
    expect(lines.slice(7).map(line => line.split("=")[0]).filter(name => !["PWD", "_", "SHLVL", "OLDPWD"].includes(name!))).toEqual(["PATH"]);
    expect(result).toMatchObject({ status: 1, stderr: "problem\n" });
    expect(result).not.toHaveProperty("ended");
  });

  it("is gone after its time limit", async () => {
    const x = await fixture(hang);
    const running = x.run(["swarm", "show"], { limitMs: 2_000 });
    const pid = await x.pid();
    await expect(running).resolves.toMatchObject({ ended: "time_limit", status: null });
    expect(x.alive(pid)).toBe(false);
  });

  it("is gone before the plugin's stop returns, and no new one starts", async () => {
    const x = await fixture(hang);
    const running = x.run(["swarm", "receipt", "consume"]);
    const pid = await x.pid();
    expect(x.alive(pid)).toBe(true);
    x.stop.abort();
    await expect(running).resolves.toMatchObject({ ended: "stopped" });
    expect(x.alive(pid)).toBe(false);
    await rm(join(x.paths.kernel, "pid"));
    await expect(x.run(["swarm", "show"])).resolves.toMatchObject({ ended: "stopped" });
    await expect(readFile(join(x.paths.kernel, "pid"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("may print exactly its limit and nothing more", async () => {
    const x = await fixture("printf '%s' \"$3\"; head -c 100000 /dev/zero >&2");
    const full = await x.run(["x".repeat(1_000)]);
    expect([full.status, full.stdout.length, full.ended]).toEqual([0, 1_000, undefined]);
    // The rest of a long message is read and dropped.
    expect(full.stderr).toHaveLength(4_096);
    await expect(x.run(["x".repeat(1_001)])).resolves.toMatchObject({ ended: "too_large" });
  });

  it("does not start if the binary is not the configured one", async () => {
    const x = await fixture(hang);
    await expect(x.run(["swarm", "show"], { sha256: "0".repeat(64) })).rejects.toThrow("does not match the configured SHA-256");
    await expect(readFile(join(x.paths.kernel, "pid"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails alone if the plugin has no file descriptor left, and works again afterwards", async () => {
    const x = await fixture("exit 0");
    const sha256 = createHash("sha256").update(await readFile(x.path)).digest("hex");
    const script = `import { runnerImport } from "vite";
      const { module } = await runnerImport(${JSON.stringify(fileURLToPath(new URL("./spawn-limit-process.ts", import.meta.url)))}, { configFile: false, logLevel: "error" });
      console.log(JSON.stringify(await module.runWithoutDescriptors(${JSON.stringify([x.paths, { path: x.path, sha256 }])})));`;
    const { stdout } = await promisify(execFile)("sh", ["-c", 'ulimit -n 256; exec "$0" --input-type=module --eval "$1"', process.execPath, script],
      { cwd: fileURLToPath(new URL("../..", import.meta.url)) });
    expect(JSON.parse(stdout)).toEqual({ first: 0, failure: "spawn /proc/self/fd/3 EMFILE", left: [0, 0], again: 0 });
  });
});
