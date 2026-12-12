import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { planRowWrite, type RowChange } from "../../server/primary/enrolment";
import { ControlStore, type ControlIndex, type Enrolment } from "../../server/shadow/control-store";
import { nativeFence } from "../../server/shadow/native-guard";
import { shadowPaths } from "../../server/shadow/paths";
import { privateRead } from "../../server/shadow/private-files";
import { hold } from "../fixtures/async";
import type { WorkerReply, WorkerRequest } from "../fixtures/control-worker";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, link: vi.fn(fs.link), mkdir: vi.fn(fs.mkdir), open: vi.fn(fs.open), readdir: vi.fn(fs.readdir),
    rename: vi.fn(fs.rename), unlink: vi.fn(fs.unlink) };
});

const list = vi.fn(async () => ({ projects: [] }));
const paseo = { projects: { list }, workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } } as unknown as
  PluginHandlerContext["paseo"];
const changed = "The kernel control revision changed.";
const row = (number: number): Enrolment => {
  const id = String(number).padStart(26, "0");
  return { key: randomUUID(), projectId: `p${number}`, workspaceId: `w${number}`, teamId: `t${number}`, definition: `${number}.yaml`,
    placementRevision: 0, mode: "shadow", modeRevision: 1, nodeId: `node_${id}`, kernelProjectId: `proj_${id}`, swarmId: `swarm_${id}`,
    baselineRevision: 0, baselineTrusted: false };
};

async function temporary() {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "control-slots-")));
  onTestFinished(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

async function setup() {
  const home = await temporary();
  const paths = shadowPaths(home)!;
  const open = () => new ControlStore(paths);
  const store = open();
  await store.initialize(paseo);
  const revisions = join(paths.control, "revisions");
  const edit = (target: ControlStore, change: (index: ControlIndex) => void = () => {}, id: string = randomUUID()) => {
    const snapshot = target.snapshot();
    if (snapshot.state !== "ready") throw new Error("The fixture store is not ready.");
    return target.update(paseo, snapshot.index.revision, { id, action: "test" }, change);
  };
  const index = await edit(store, next => { next.enrolments.push(row(1), row(2)); });
  const load = async (target = open(), readOnly = false) => {
    const snapshot = await target.refresh(paseo, { readOnly });
    return snapshot.state === "ready" ? snapshot.index : snapshot.state;
  };
  /** Every finished control file. A crash may leave private temporary files, which no reader opens. */
  const files = async () => Object.fromEntries(await Promise.all((await fs.readdir(paths.control, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && !entry.name.endsWith(".tmp")).map(entry => join(entry.parentPath, entry.name)).sort()
    .map(async path => [path.slice(paths.control.length + 1), await fs.readFile(path, "utf8")] as const)));
  const slot = (number: number) => join(revisions, `${number}.slot`);
  const witness = (number: number) => join(revisions, `${number}.witness`);
  /** What the version before the revision slots wrote. */
  async function legacy() {
    const bytes = `${JSON.stringify(index)}\n`;
    await fs.rm(revisions, { recursive: true });
    await fs.writeFile(paths.index, bytes, { mode: 0o600 });
    await fs.writeFile(paths.highWater, JSON.stringify({ installation: index.installation, revision: index.revision,
      sha256: createHash("sha256").update(bytes).digest("hex") }), { mode: 0o600 });
    return bytes;
  }
  return { home, paths, store, open, edit, load, files, slot, witness, legacy, index };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Fail every change to the file system after the first `allowed` ones, as if the process had ended there. */
async function crashAfter(allowed: number, work: () => Promise<unknown>) {
  let count = 0;
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const stop = () => { if (count++ >= allowed) throw new Error("crash"); };
  const names = ["link", "mkdir", "rename", "unlink"] as const;
  for (const name of names) vi.mocked(fs[name]).mockImplementation((async (...args: never[]) => {
    stop();
    return (actual[name] as (...values: never[]) => unknown)(...args);
  }) as never);
  vi.mocked(fs.open).mockImplementation((async (...args: Parameters<typeof fs.open>) => {
    if (args[1] === "wx") stop();
    return actual.open(...args);
  }) as typeof fs.open);
  try { await work().catch(error => { if (error.message !== "crash") throw error; }); }
  finally {
    for (const name of names) vi.mocked(fs[name]).mockImplementation(actual[name] as never);
    vi.mocked(fs.open).mockImplementation(actual.open);
  }
  return count > allowed;
}

/** Hold the first link to a path. `before` holds it before the file exists, otherwise right after. */
async function holdLink(path: string, before: boolean) {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const gate = hold();
  let held = false;
  vi.mocked(fs.link).mockImplementation(async (from, to) => {
    const mine = !held && to === path;
    held ||= mine;
    if (!mine) return actual.link(from, to);
    if (!before) await actual.link(from, to);
    gate.markReached();
    await gate.wait;
    if (before) await actual.link(from, to);
  });
  onTestFinished(() => { vi.mocked(fs.link).mockImplementation(actual.link); });
  return gate;
}

describe.skipIf(process.platform !== "linux")("kernel control revisions", { timeout: 60_000 }, () => {
  it("keeps the newest revision in full, shrinks older ones and leaves no row data in the old index file", async () => {
    const x = await setup();
    const index = await x.edit(x.store);
    expect(index.revision).toBe(2);
    const files = await x.files();
    expect(Object.keys(files)).toEqual(["index.json", "revisions/0.slot", "revisions/1.slot", "revisions/2.slot", "revisions/2.witness"]);
    expect(JSON.parse(files["index.json"]!)).toEqual({ format: 2, revisions: "revisions" });
    expect(JSON.parse(files["revisions/1.slot"]!)).toEqual({ installation: index.installation, revision: 1, sha256: expect.any(String) });
    expect(await x.load()).toEqual(index);
    expect(await x.load(x.open(), true)).toEqual(index);
    expect(await x.files()).toEqual(files);
  });

  it("reads a private file that grows after the size check, up to the limit", async () => {
    const path = join(await temporary(), "file");
    await fs.writeFile(path, "a".repeat(100), { mode: 0o600 });
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const read = (size: number, limit: number) => {
      vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
        const handle = await actual.open(...args);
        const info = await handle.stat();
        info.size = size;
        return Object.assign(handle, { stat: async () => info });
      });
      return privateRead(path, limit);
    };
    for (const size of [0, 99, 100]) expect(await read(size, 100)).toBe("a".repeat(100));
    for (const size of [0, 99]) await expect(read(size, 99)).rejects.toThrow("too large");
    await expect(privateRead(path, 99)).rejects.toThrow("unsafe");
  });

  it("does nothing on a host that never set up the kernel", async () => {
    const home = await temporary();
    list.mockClear();
    vi.mocked(fs.readdir).mockClear();
    expect(await new ControlStore(shadowPaths(home)!).refresh(paseo)).toEqual({ state: "off" });
    vi.stubEnv("PASEO_HOME", home);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    expect(await nativeFence(paseo, { projectId: "p1", workspaceId: "w1" })).toBeUndefined();
    expect(list).not.toHaveBeenCalled();
    expect(fs.readdir).not.toHaveBeenCalled();
    expect(await fs.readdir(home)).toEqual([]);
  });

  it("reads the files of the previous version unchanged and converts them on the first write", async () => {
    const x = await setup();
    const bytes = await x.legacy();
    const before = await x.files();
    const store = x.open();
    expect(await x.load(store)).toEqual(x.index);
    expect(await x.load(x.open(), true)).toEqual(x.index);
    expect(await x.files()).toEqual(before);

    const next = await x.edit(store);
    expect(next).toMatchObject({ revision: x.index.revision + 1, enrolments: x.index.enrolments });
    const files = await x.files();
    expect(files["index.json"]).not.toContain("enrolments");
    expect(files["revisions/1.slot"]).not.toContain(bytes);
    expect(await x.load()).toEqual(next);
  });

  it.each([
    ["an index that its high-water mark does not match", async (x: Setup) => {
      await fs.writeFile(x.paths.index, (await fs.readFile(x.paths.index, "utf8")).replace("1.yaml", "9.yaml"));
    }],
    ["a missing high-water mark", (x: Setup) => fs.rm(x.paths.highWater)],
  ])("does not convert %s", async (_label, damage) => {
    const x = await setup();
    await x.legacy();
    await damage(x);
    const before = await x.files();
    const store = x.open();
    expect(await x.load(store)).toBe("unavailable");
    await expect(store.update(paseo, x.index.revision, { id: randomUUID(), action: "test" }, () => {})).rejects.toThrow();
    expect(await x.files()).toEqual(before);
  });

  it.each([["a converting", true], ["an ordinary", false]])("loses and repeats no revision after a crash at any step of %s update", async (_label, convert) => {
    let allowed = 0;
    const seen = new Set<number>();
    for (let crashed = true; crashed; allowed++) {
      const x = await setup();
      if (convert) await x.legacy();
      const store = x.open();
      await x.load(store);
      const id = randomUUID();
      crashed = await crashAfter(allowed, () => x.edit(store, next => { next.enrolments[0]!.baselineRevision = 7; }, id));

      // A read-only check sees the old or the new revision, or refuses. It never repairs anything.
      const before = await x.files();
      expect([x.index.revision, x.index.revision + 1, undefined]).toContain((await x.load(x.open(), true) as ControlIndex).revision);
      expect(await x.files()).toEqual(before);

      const recovered = x.open();
      const index = await x.load(recovered) as ControlIndex;
      const landed = index.revision === x.index.revision + 1;
      expect(index).toEqual(landed ? expect.objectContaining({ operationId: id }) : x.index);
      expect(index.enrolments[0]!.baselineRevision).toBe(landed ? 7 : 0);
      seen.add(index.revision);
      const next = await x.edit(recovered, draft => { draft.enrolments[1]!.baselineRevision = 8; });
      expect(next.revision).toBe(index.revision + 1);
      expect(next.enrolments.map(item => item.baselineRevision)).toEqual([landed ? 7 : 0, 8]);
      expect(await x.load()).toEqual(next);
      const names = Object.keys(await x.files()).filter(name => name.startsWith("revisions/"));
      expect(names).toEqual([...Array.from({ length: next.revision + (convert ? 0 : 1) }, (_, at) => `revisions/${at + (convert ? 1 : 0)}.slot`),
        `revisions/${next.revision}.witness`].sort());
    }
    expect(seen.size).toBe(2);
    expect(allowed).toBeGreaterThan(convert ? 12 : 6);
  });

  it("reports a failed witness write, refuses read-only checks and lets the next load finish it", async () => {
    const x = await setup();
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(fs.link).mockImplementation(async (from, to) => {
      if (to === x.witness(2)) throw new Error("fixture disk failure");
      return actual.link(from, to);
    });
    const id = randomUUID();
    await expect(x.edit(x.store, () => {}, id)).rejects.toThrow("fixture disk failure");
    vi.mocked(fs.link).mockImplementation(actual.link);
    const before = await x.files();
    expect(await x.load(x.open(), true)).toBe("unavailable");
    expect(await x.files()).toEqual(before);
    expect(await x.load()).toMatchObject({ revision: 2, operationId: id });
    expect(await x.load(x.open(), true)).toMatchObject({ revision: 2, operationId: id });
  });

  it("changes nothing when a paused publisher continues after newer revisions", async () => {
    const x = await setup();
    const gate = await holdLink(x.slot(2), false);
    const paused = x.edit(x.store);
    await gate.reached;
    const other = x.open();
    await x.load(other);
    await x.edit(other);
    const newest = await x.edit(other);
    const before = await x.files();
    gate.release();
    await expect(paused).resolves.toMatchObject({ revision: 2 });
    const { "revisions/2.witness": late, ...after } = await x.files();
    expect(after).toEqual(before);
    expect(JSON.parse(late!)).toMatchObject({ revision: 2 });
    for (const readOnly of [true, false]) expect(await x.load(x.open(), readOnly)).toEqual(newest);
    expect(await x.load(x.store)).toEqual(newest);
    await x.edit(x.store);
    expect(Object.keys(await x.files())).not.toContain("revisions/2.witness");
  });

  it.each([["succeeds when a newer revision removed", true], ["fails when nothing replaced", false]])("%s the witness it was about to compare", async (_label, newer) => {
    const x = await setup();
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const other = x.open();
    let raced = false;
    vi.mocked(fs.link).mockImplementation(async (from, to) => {
      if (raced || to !== x.witness(2)) return actual.link(from, to);
      raced = true;
      // The other process witnesses this revision first, so the link fails. Then the file goes away.
      await x.load(other);
      await actual.link(from, to).catch(async error => {
        if (newer) await x.edit(other); else await actual.unlink(x.witness(2));
        throw error;
      });
    });
    onTestFinished(() => { vi.mocked(fs.link).mockImplementation(actual.link); });
    const update = x.edit(x.store);
    if (newer) await expect(update).resolves.toMatchObject({ revision: 2 });
    else await expect(update).rejects.toMatchObject({ code: "ENOENT" });
    expect(raced).toBe(true);
    expect(await x.load(x.store)).toMatchObject({ revision: newer ? 3 : 2 });
  });

  it("refuses a late create at the path of a shrunk revision", async () => {
    const x = await setup();
    const gate = await holdLink(x.slot(2), true);
    const paused = x.edit(x.store, next => { next.enrolments.length = 0; });
    await gate.reached;
    const other = x.open();
    await x.load(other);
    await x.edit(other);
    const newest = await x.edit(other);
    const before = await x.files();
    expect(before["revisions/2.slot"]).not.toContain("enrolments");
    gate.release();
    await expect(paused).rejects.toThrow(changed);
    expect(await x.files()).toEqual(before);
    expect(await x.load(x.store)).toEqual(newest);
  });

  it("reads again when the slot it found was shrunk meanwhile", async () => {
    const x = await setup();
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let next: ControlIndex | undefined;
    vi.mocked(fs.readdir).mockImplementationOnce((async (...args: Parameters<typeof fs.readdir>) => {
      const names = await actual.readdir(...args);
      next = await x.edit(x.store);
      return names;
    }) as never);
    const index = await x.load(x.open(), true);
    expect(next).toMatchObject({ revision: 2 });
    expect(index).toEqual(next);
  });

  it.each([
    ["a missing slot", (x: Setup) => fs.rm(x.slot(1))],
    ["a missing newest slot", (x: Setup) => fs.rm(x.slot(2))],
    ["a damaged newest slot", async (x: Setup) => fs.writeFile(x.slot(2), (await fs.readFile(x.slot(2), "utf8")).slice(0, -10))],
    ["a replaced newest slot", async (x: Setup) => fs.writeFile(x.slot(2), (await fs.readFile(x.slot(2), "utf8")).replace("1.yaml", "9.yaml"))],
    ["a shrunk newest slot", (x: Setup) => fs.copyFile(x.slot(1), x.slot(2))],
    ["a missing witness", (x: Setup) => fs.rm(x.witness(2))],
    ["an older witness", (x: Setup) => fs.rename(x.witness(2), x.witness(1))],
    ["a witness without its slot", async (x: Setup) => fs.copyFile(x.witness(2), x.witness(3))],
    ["an index file written by an older build", (x: Setup) => fs.writeFile(x.paths.index, `${JSON.stringify(x.index)}\n`)],
    ["a missing index file", (x: Setup) => fs.rm(x.paths.index)],
    ["a missing revision directory", (x: Setup) => fs.rm(join(x.paths.control, "revisions"), { recursive: true })],
  ])("stays closed and writes nothing with %s", async (_label, damage) => {
    const x = await setup();
    await x.edit(x.store);
    await damage(x);
    const before = await x.files();
    for (const store of [x.store, x.open()]) {
      expect(await x.load(store, true)).toBe("unavailable");
      expect(await x.load(store)).toBe("unavailable");
      await expect(store.update(paseo, 2, { id: randomUUID(), action: "test" }, () => {})).rejects.toThrow();
    }
    await expect(x.open().initialize(paseo)).rejects.toThrow();
    expect(await x.files()).toEqual(before);
  });

  it.each([["witnessed", true], ["not yet witnessed", false]])("refuses native changes while the damaged newest slot is %s and shows the flag", async (_label, witnessed) => {
    const x = await setup();
    vi.stubEnv("PASEO_HOME", x.home);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const target = { projectId: "p1", workspaceId: "w1" };
    const damage = async (number: number) => fs.writeFile(x.slot(number), (await fs.readFile(x.slot(number), "utf8")).slice(0, -10));
    await x.edit(x.store, next => { next.enrolments[0]!.primaryFence = true; });
    if (!witnessed) await fs.rm(x.witness(2));
    await damage(2);
    expect(await nativeFence(paseo, target)).toMatchObject({ reason: "control_unavailable" });

    // Without the flag nobody has started a switch, so native messaging continues.
    const y = await setup();
    vi.stubEnv("PASEO_HOME", y.home);
    await fs.writeFile(y.slot(1), (await fs.readFile(y.slot(1), "utf8")).slice(0, -10));
    expect(await y.load()).toBe("unavailable");
    expect(await nativeFence(paseo, target)).toBeUndefined();
  });

  describe("with two operating system processes", () => {
    let output: string;
    let workers: ChildProcess[] = [];
    beforeAll(async () => {
      const { build } = await import("vite");
      output = await fs.mkdtemp(join(tmpdir(), "control-worker-"));
      await build({ configFile: false, logLevel: "error", build: { ssr: resolve("tests/fixtures/control-worker.ts"), outDir: output,
        emptyOutDir: false, rollupOptions: { output: { entryFileNames: "worker.mjs", codeSplitting: false } } }, ssr: { noExternal: true } });
      workers = [0, 1].map(() => fork(join(output, "worker.mjs"), [], { execArgv: [] }));
    }, 60_000);
    afterAll(async () => {
      for (const worker of workers) worker.kill();
      if (output) await fs.rm(output, { recursive: true, force: true });
    });

    const ask = (worker: ChildProcess, request: WorkerRequest) => new Promise<WorkerReply>((resolve, reject) => {
      const exited = () => reject(new Error("The worker exited."));
      worker.once("exit", exited);
      worker.once("message", reply => { worker.off("exit", exited); resolve(reply as WorkerReply); });
      worker.send(request);
    });

    /** Let both processes read the same revision, then let both publish the next one. */
    async function race(x: Setup, requests: [WorkerRequest, WorkerRequest]) {
      const go = join(x.home, `go-${randomUUID()}`);
      const gates = requests.map(() => ({ ready: join(x.home, `ready-${randomUUID()}`), go }));
      const replies = requests.map((request, at) => ask(workers[at]!, { ...request, gate: gates[at] }));
      await vi.waitFor(() => Promise.all(gates.map(gate => fs.lstat(gate.ready))), { timeout: 10_000, interval: 2 });
      await fs.writeFile(go, "");
      return Promise.all(replies);
    }

    it("lets exactly one of them publish each revision", async () => {
      const x = await setup();
      const keys = x.index.enrolments.map(item => item.key);
      const expected = [0, 0];
      const winners = new Set<number>();
      for (let round = 1; round <= 20; round++) {
        const replies = await race(x, [0, 1].map(at => ({ home: x.home, kind: "update", key: keys[at]!, expected: round, baseline: round })) as
          [WorkerRequest, WorkerRequest]);
        const winner = replies.findIndex(reply => reply.revision !== undefined);
        expect(replies[winner]).toEqual({ revision: round + 1 });
        expect(replies[1 - winner]).toEqual({ error: { message: changed } });
        winners.add(winner);
        expected[winner] = round;
        const index = await x.load() as ControlIndex;
        expect(index.revision).toBe(round + 1);
        expect(index.enrolments.map(item => item.baselineRevision)).toEqual(expected);
      }
      expect(winners.size).toBeGreaterThan(0);
    });

    const writes = (x: Setup, changes: [number, RowChange][]) => changes.map(([at, change]) => ({ home: x.home, kind: "write",
      key: x.index.enrolments[at]!.key, write: planRowWrite(x.index.installation, x.index.enrolments[at]!, change).write })) as
      [WorkerRequest, WorkerRequest];

    it("retries an edit of another row and keeps both", async () => {
      const x = await setup();
      expect(await race(x, writes(x, [[0, { primaryFence: true }], [1, { mode: "off" }]]))).toEqual([{}, {}]);
      const index = await x.load() as ControlIndex;
      expect(index.revision).toBe(3);
      expect(index.enrolments).toMatchObject([{ mode: "shadow", primaryFence: true }, { mode: "off" }]);
    });

    it("refuses the loser of two edits to the same row", async () => {
      const x = await setup();
      const replies = await race(x, writes(x, [[0, { primaryFence: true }], [0, { mode: "off" }]]));
      const loser = replies.findIndex(reply => reply.error);
      expect(replies[loser]).toMatchObject({ error: { reason: "fence_changed" } });
      expect(replies[1 - loser]).toEqual({});
      const index = await x.load() as ControlIndex;
      expect(index.revision).toBe(2);
      const { primaryFence, mode } = index.enrolments[0]!;
      expect([primaryFence, mode]).toEqual(loser === 0 ? [undefined, "off"] : [true, "shadow"]);
    });

    it("ends with one history when both convert the old files", async () => {
      for (let round = 0; round < 10; round++) {
        const x = await setup();
        await x.legacy();
        const replies = await Promise.all(x.index.enrolments.map(({ key }, at) =>
          ask(workers[at]!, { home: x.home, kind: "update", key, expected: 1, baseline: 5 })));
        expect(replies.filter(reply => reply.revision === 2)).toHaveLength(1);
        const index = await x.load() as ControlIndex;
        expect(index.revision).toBe(2);
        expect(index.enrolments.filter(item => item.baselineRevision === 5)).toHaveLength(1);
        expect(Object.keys(await x.files()).filter(name => name.endsWith(".slot"))).toEqual(["revisions/1.slot", "revisions/2.slot"]);
      }
    });
  });
});
