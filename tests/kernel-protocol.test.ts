import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { check, copyOf, digest, lockOf, protocolDir, pushBoth, readLock, sync } from "../scripts/kernel";

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "init.defaultBranch=main",
  "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const made: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "kernel-protocol-")); made.push(dir); return dir; };
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A small protocol folder. */
function protocol(dir: string, text = "{}\n") {
  mkdirSync(join(dir, "protocol", "schema"), { recursive: true });
  mkdirSync(join(dir, "protocol", "vectors", "a"), { recursive: true });
  writeFileSync(join(dir, "protocol", "SPEC.md"), "# Spec\n");
  writeFileSync(join(dir, "protocol", "schema", "common.json"), text);
  writeFileSync(join(dir, "protocol", "vectors", "a", "one.json"), "[1]\n");
}
/** A kernel checkout with one commit and a bare remote. */
function kernel() {
  const src = temp(), remote = temp();
  git(remote, "init", "-q", "--bare");
  git(src, "init", "-q"); protocol(src); git(src, "add", "."); git(src, "commit", "-qm", "kernel");
  git(src, "remote", "add", "origin", remote);
  return { src, remote };
}
/** A plugin checkout with the synced copy committed, and a bare remote. */
function plugin(src: string) {
  const root = temp(), remote = temp();
  git(remote, "init", "-q", "--bare");
  git(root, "init", "-q"); mkdirSync(join(root, "kernel-protocol"));
  sync({ src, plugin: root });
  git(root, "add", "."); git(root, "commit", "-qm", "plugin");
  git(root, "remote", "add", "origin", remote);
  return { root, remote };
}
const branches = (bare: string) => git(bare, "for-each-ref", "--format=%(refname)");

describe("the pinned copy of the kernel protocol", () => {
  it("matches its lock", () => {
    expect(check()).toEqual([]);
    const lock = readLock();
    expect(lock).toMatchObject({ repository: "https://github.com/Shaun-Z/swarm-kernel", path: "protocol" });
    expect(lock.files).toBe(digest(copyOf()).files);
  });

  it("computes the same tree ID as Git, so the kernel repository can prove the copy byte for byte", () => {
    const { src } = kernel();
    chmodSync(join(src, "protocol", "SPEC.md"), 0o755);
    writeFileSync(join(src, "protocol", "schema", "b-c.json"), "[]\n");
    mkdirSync(join(src, "protocol", "schema.d"));
    writeFileSync(join(src, "protocol", "schema.d", "x"), "x");
    git(src, "add", "."); git(src, "commit", "-qm", "more");
    expect(digest(join(src, "protocol")).tree).toBe(git(src, "rev-parse", "HEAD:protocol"));
  });

  it.each<[string, (dir: string) => void]>([
    ["a changed byte", dir => writeFileSync(join(dir, "schema", "common.json"), "{ }\n")],
    ["a new file", dir => writeFileSync(join(dir, "extra.json"), "{}\n")],
    ["a missing file", dir => rmSync(join(dir, "SPEC.md"))],
    ["a file that became executable", dir => chmodSync(join(dir, "SPEC.md"), 0o755)],
  ])("notices %s", (_what, change) => {
    const root = temp(), copy = join(root, "kernel-protocol", "protocol");
    cpSync(copyOf(), copy, { recursive: true });
    cpSync(lockOf(), lockOf(root));
    expect(check(root)).toEqual([]);
    change(copy);
    expect(check(root)).not.toEqual([]);
  });

  it("refuses a link inside the copy", () => {
    const { src } = kernel();
    symlinkSync("SPEC.md", join(src, "protocol", "link.md"));
    expect(() => digest(join(src, "protocol"))).toThrow(/neither a file nor a directory/);
  });

  it("is read from the kernel checkout when SWARM_KERNEL_SRC is set", () => {
    expect(protocolDir({})).toBe(copyOf());
    expect(protocolDir({ SWARM_KERNEL_SRC: "/work/swarm-kernel" })).toBe(join("/work/swarm-kernel", "protocol"));
  });
});

describe("sync", () => {
  it("copies exactly the committed protocol files and records commit and tree", () => {
    const { src } = kernel(), root = temp();
    writeFileSync(join(src, ".gitignore"), "*.tmp\n"); git(src, "add", "."); git(src, "commit", "-qm", "ignore");
    writeFileSync(join(src, "protocol", "scratch.tmp"), "not part of it");
    const lock = sync({ src, plugin: root });
    expect(lock).toEqual({ repository: "https://github.com/Shaun-Z/swarm-kernel", commit: git(src, "rev-parse", "HEAD"), path: "protocol",
      tree: git(src, "rev-parse", "HEAD:protocol"), sha256: expect.stringMatching(/^[0-9a-f]{64}$/), files: 3 });
    expect(readFileSync(join(copyOf(root), "schema", "common.json"), "utf8")).toBe("{}\n");
    expect(JSON.parse(readFileSync(lockOf(root), "utf8"))).toEqual(lock);
    expect(check(root)).toEqual([]);
  });

  it("replaces the old copy, so a file the kernel deleted goes", () => {
    const { src } = kernel(), root = temp();
    sync({ src, plugin: root });
    rmSync(join(src, "protocol", "SPEC.md")); git(src, "commit", "-qam", "drop");
    expect(sync({ src, plugin: root }).files).toBe(2);
  });

  it.each<[string, (src: string) => void]>([
    ["a changed file", src => writeFileSync(join(src, "protocol", "SPEC.md"), "changed\n")],
    ["a new file", src => writeFileSync(join(src, "protocol", "new.json"), "{}\n")],
  ])("refuses %s in the kernel checkout unless asked, and marks the lock then", (_what, change) => {
    const { src } = kernel(), root = temp();
    change(src);
    expect(() => sync({ src, plugin: root })).toThrow(/uncommitted protocol files/);
    expect(sync({ src, plugin: root, allowDirty: true })).toMatchObject({ dirty: true });
  });

  it("refuses a folder that is not a kernel checkout", () => {
    expect(() => sync({ src: temp(), plugin: temp() })).toThrow(/no protocol\/ folder/);
    const outer = temp(); git(outer, "init", "-q"); protocol(join(outer, "kernel"));
    expect(() => sync({ src: join(outer, "kernel"), plugin: temp() })).toThrow(/not the top of a Git checkout/);
  });
});

describe("push-both", () => {
  const quiet = { log: () => {} };

  it("pushes the kernel first, then the plugin", () => {
    const kernelSide = kernel(), pluginSide = plugin(kernelSide.src), lines: string[] = [];
    pushBoth({ src: kernelSide.src, plugin: pluginSide.root, log: line => lines.push(line) });
    expect(branches(kernelSide.remote)).toBe("refs/heads/main");
    expect(branches(pluginSide.remote)).toBe("refs/heads/main");
    expect(lines.map(line => line.split(":")[0])).toEqual(["kernel", "plugin"]);
  });

  it("does not push the plugin when the locked kernel commit is not on the kernel's remote", () => {
    const kernelSide = kernel(), pluginSide = plugin(kernelSide.src);
    // The locked commit stays on a local branch; the branch that is pushed does not contain it.
    git(kernelSide.src, "checkout", "-q", "--orphan", "other"); git(kernelSide.src, "commit", "-qm", "unrelated");
    expect(() => pushBoth({ src: kernelSide.src, plugin: pluginSide.root, ...quiet })).toThrow(/not on the kernel's remote origin\. The plugin was not pushed/);
    expect(branches(kernelSide.remote)).toBe("refs/heads/other");
    expect(branches(pluginSide.remote)).toBe("");
  });

  it("pushes nothing when the kernel push fails", () => {
    const kernelSide = kernel(), pluginSide = plugin(kernelSide.src);
    git(kernelSide.src, "remote", "set-url", "origin", join(temp(), "missing"));
    expect(() => pushBoth({ src: kernelSide.src, plugin: pluginSide.root, ...quiet })).toThrow();
    expect(branches(pluginSide.remote)).toBe("");
  });

  it.each<[string, (sides: { src: string; root: string }) => void, RegExp]>([
    ["the kernel checkout lacks the locked commit", ({ root }) => { const lock = readLock(root); writeFileSync(lockOf(root), JSON.stringify({ ...lock, commit: "0".repeat(40) })); git(root, "commit", "-qam", "lock"); }, /does not have the locked commit/],
    ["the locked commit has another protocol tree", ({ src, root }) => { writeFileSync(join(src, "protocol", "SPEC.md"), "new\n"); git(src, "commit", "-qam", "k2"); writeFileSync(lockOf(root), JSON.stringify({ ...readLock(root), commit: git(src, "rev-parse", "HEAD").trim() })); git(root, "commit", "-qam", "lock"); }, /has protocol\/ [0-9a-f]{40}, but the lock records/],
    ["the locked commit has no protocol folder", ({ src, root }) => { git(src, "rm", "-rqf", "protocol"); writeFileSync(join(src, "README.md"), "k\n"); git(src, "add", "README.md"); git(src, "commit", "-qm", "k2"); writeFileSync(lockOf(root), JSON.stringify({ ...readLock(root), commit: git(src, "rev-parse", "HEAD").trim() })); git(root, "commit", "-qam", "lock"); }, /has protocol\/ \(missing\), but the lock records/],
    ["the copy differs from its lock", ({ root }) => { writeFileSync(join(copyOf(root), "SPEC.md"), "x\n"); git(root, "commit", "-qam", "copy"); }, /does not match its lock/],
    ["the copy is not committed", ({ src, root }) => { writeFileSync(join(src, "protocol", "SPEC.md"), "new\n"); git(src, "commit", "-qam", "k2"); sync({ src, plugin: root }); }, /Commit the protocol copy/],
    ["the lock came from uncommitted kernel files", ({ src, root }) => { writeFileSync(join(src, "protocol", "SPEC.md"), "new\n"); sync({ src, plugin: root, allowDirty: true }); git(root, "commit", "-qam", "dirty"); }, /uncommitted kernel files/],
  ])("refuses before any push when %s", (_what, change, message) => {
    const kernelSide = kernel(), pluginSide = plugin(kernelSide.src);
    change({ src: kernelSide.src, root: pluginSide.root });
    expect(() => pushBoth({ src: kernelSide.src, plugin: pluginSide.root, ...quiet })).toThrow(message);
    expect([branches(kernelSide.remote), branches(pluginSide.remote)]).toEqual(["", ""]);
  });

  it("changes no remote with --dry-run", () => {
    const kernelSide = kernel(), pluginSide = plugin(kernelSide.src);
    pushBoth({ src: kernelSide.src, plugin: pluginSide.root, dryRun: true, ...quiet });
    expect([branches(kernelSide.remote), branches(pluginSide.remote)]).toEqual(["", ""]);
  });
});
