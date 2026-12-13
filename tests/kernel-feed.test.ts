import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readKernelFeed, saveKernelFeed } from "../server/kernel-feed";
import type { StructuredFeedMessage } from "../shared/team-feed";
import { teamKernelFeedFile } from "../shared/team-storage";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function project() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kernel-feed-")));
  roots.push(root);
  const path = join(root, teamKernelFeedFile("team"));
  return { root, path, read: (limit = 100, before?: number) => readKernelFeed(root, "team", limit, before),
    save: (...messages: StructuredFeedMessage[]) => saveKernelFeed(root, "team", messages) };
}
const message = (seq: number, deliveryStatus: StructuredFeedMessage["deliveryStatus"] = "delivered"): StructuredFeedMessage => ({
  seq, deliveryId: `dlv_${seq}`, threadId: "t", fromMemberId: "a", fromAgentId: "agent-a", toMemberId: "b", toAgentId: "agent-b",
  summary: `m${seq}`, body: "Body", timestamp: seq, deliveryStatus });

describe("the kernel's messages in the Project", () => {
  it("creates nothing without messages", async () => {
    const x = await project();
    expect(await x.read()).toEqual({ messages: [], older: 0 });
    await x.save();
    await expect(stat(x.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("takes the newer state, keeps a message that the kernel has deleted, and repeats nothing", async () => {
    const x = await project();
    await x.save(message(8, "uncertain"), message(7));
    await x.save(message(8, "failed"), message(9));
    await x.save(message(8, "failed"), message(9));
    expect(await x.read()).toEqual({ messages: [message(7), message(8, "failed"), message(9)], older: 0 });
    expect((await readFile(x.path, "utf8")).trimEnd().split("\n")).toHaveLength(3);
    expect((await stat(x.path)).mode & 0o077).toBe(0);
  });

  it("gives out one page, and the messages before a number", async () => {
    const x = await project();
    await x.save(...[1, 2, 3, 4, 5].map(seq => message(seq)));
    expect(await x.read(2)).toEqual({ messages: [message(4), message(5)], older: 3 });
    expect(await x.read(2, 4)).toEqual({ messages: [message(2), message(3)], older: 1 });
    expect(await x.read(2, 1)).toEqual({ messages: [], older: 0 });
  });

  it("skips a damaged line, and sees a change of the file", async () => {
    const x = await project();
    await x.save(message(1));
    expect((await x.read()).messages).toHaveLength(1);
    await appendFile(x.path, `{"seq":2\n${JSON.stringify(message(3))}\n`);
    expect((await x.read()).messages).toEqual([message(1), message(3)]);
  });

  it("follows no link out of the Project", async () => {
    const x = await project();
    const outside = join(await realpath(await mkdtemp(join(tmpdir(), "kernel-feed-out-"))), "file");
    roots.push(dirname(outside));
    await writeFile(outside, `${JSON.stringify(message(1))}\n`);
    await mkdir(dirname(x.path), { recursive: true });
    await symlink(outside, x.path);
    await expect(x.read()).rejects.toThrow();
    await expect(x.save(message(2))).rejects.toThrow();
    expect(await readFile(outside, "utf8")).toBe(`${JSON.stringify(message(1))}\n`);
  });
});
