import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { downgradeCommands, type DowngradeChoice } from "../../server/primary/downgrade-commands";

const exec = promisify(execFile);

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "downgrade-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  // A user's path can hold anything that a shell would read.
  const directory = join(root, "a fence; $HOME 'quoted'");
  await mkdir(directory, { mode: 0o700 });
  const binary = join(root, "kernel 'binary'");
  await writeFile(binary, `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg" >> "${join(root, "seen")}"; done\n`, { mode: 0o700 });
  const record = { mode: "kernel_primary", phase: "stable", revisions: { mode: 3 } };
  const fence = { directory, scope: { swarmId: "swarm_fixture" }, inspect: async () => record } as never;
  const commands = (choice?: DowngradeChoice) => downgradeCommands(fence, { kernelHome: join(root, "home"), binary }, choice);
  const run = async (command: string) => {
    await rm(join(root, "seen"), { force: true });
    expect((await exec("/bin/sh", ["-c", command])).stdout).toBe("");
    return (await readFile(join(root, "seen"), "utf8")).trimEnd().split("\n");
  };
  return { root, directory: join(directory, "downgrade"), record, commands, run };
}

it("gives commands that a shell passes on unchanged, with the operation ID on disk first", async () => {
  const x = await fixture();
  const commands = await x.commands({ nativeMode: "shadow" });
  const { id } = JSON.parse(await readFile(join(x.directory, "operation.json"), "utf8"));
  expect(commands).toMatchObject({ operationId: `downgrade:${id}`, nativeMode: "shadow", attempt: 1 });
  expect((await stat(x.directory)).mode & 0o777).toBe(0o700);
  const home = ["--home", join(x.root, "home")], request = join(x.directory, `request-${id}-1.json`);
  expect(await x.run(commands.prepare)).toEqual([...home, "swarm", "downgrade", "prepare", "--swarm", "swarm_fixture", "--native-mode", "shadow",
    "--operation-id", `downgrade:${id}`, "--out", request]);
  expect(await x.run(commands.downgrade)).toEqual([...home, "swarm", "downgrade", "--request", request, "--receipt", join(x.directory, `receipt-${id}-1.json`)]);
  expect(await x.run(commands.status)).toEqual([...home, "status"]);
});

it("shows the same commands again, and only a new attempt gets new files for the same operation", async () => {
  const x = await fixture();
  const first = await x.commands();
  expect(first.nativeMode).toBe("off");
  expect(await x.commands()).toEqual(first);
  const second = await x.commands({ prepareAgain: true });
  expect(second).toMatchObject({ operationId: first.operationId, attempt: 2 });
  expect(second.prepare).toContain("-2.json");
  expect(await x.commands({ nativeMode: "off" })).toEqual(second);
});

it.each<[string, (x: Awaited<ReturnType<typeof fixture>>) => unknown, DowngradeChoice]>([
  ["another native mode", () => {}, { nativeMode: "shadow" }],
  ["a later switch to the kernel", x => { x.record.revisions.mode = 5; }, { prepareAgain: true }],
  ["a damaged file", x => writeFile(join(x.directory, "operation.json"), "{", { mode: 0o600 }), {}],
])("starts a new operation for %s", async (_label, change, choice) => {
  const x = await fixture();
  const first = await x.commands();
  await change(x);
  const next = await x.commands(choice);
  expect(next.operationId).not.toBe(first.operationId);
  expect(next.attempt).toBe(1);
});

it("gives no commands for a Swarm that the kernel does not serve", async () => {
  const x = await fixture();
  x.record.mode = "shadow";
  await expect(x.commands()).rejects.toMatchObject({ reason: "fence_changed" });
  // A switch that this host has not finished can have committed.
  x.record.phase = "awaiting_receipt";
  await expect(x.commands()).resolves.toMatchObject({ attempt: 1 });
});
