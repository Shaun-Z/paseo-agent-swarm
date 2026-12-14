import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { keepSavedSessions, readKernelFeed, savedRecipients, saveKernelFeed, unknownSession } from "../server/kernel-feed";
import type { SwitchedSwarms } from "../server/primary/switched";
import { applyResearch } from "../server/research-team";
import { readTeamFeed } from "../server/team-messenger";
import { MEMBER_LABEL } from "../shared/research-team";
import type { StructuredFeedMessage } from "../shared/team-feed";
import { teamKernelFeedFile } from "../shared/team-storage";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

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

  describe("the sessions of an old message", () => {
    const sessions = ({ fromAgentId, toAgentId }: StructuredFeedMessage) => [fromAgentId, toAgentId];
    const now = (fromAgentId: string, toAgentId: string, state: StructuredFeedMessage["deliveryStatus"] = "delivered") =>
      ({ ...message(1, state), fromAgentId, toAgentId });

    it.each([
      ["a generated member that has ended", now("agent-a", unknownSession("b")), ["agent-a", "agent-b"]],
      ["a member ID that a new member uses again", now("agent-a", "agent-b-of-today"), ["agent-a", "agent-b"]],
      ["a configured member with a new session", now("agent-a-after-reset", "agent-b"), ["agent-a", "agent-b"]],
    ])("stay those of the copy for %s", async (_name, kernel, expected) => {
      const x = await project();
      await x.save(message(1, "uncertain"));
      const shown = await keepSavedSessions(x.root, "team", [kernel]);
      // Everything else is the kernel's newer state.
      expect(shown).toEqual([{ ...kernel, fromAgentId: expected[0], toAgentId: expected[1] }]);
      await x.save(kernel);
      expect((await x.read()).messages).toEqual(shown);
      expect((await savedRecipients(x.root, "team"))("dlv_1", "agent-b-of-today")).toBe("agent-b");
    });

    it("come from now if the copy has none, for each side alone", async () => {
      const x = await project();
      await x.save(now("agent-a", unknownSession("b")));
      expect((await keepSavedSessions(x.root, "team", [now("agent-a2", "agent-b2")])).map(sessions)).toEqual([["agent-a", "agent-b2"]]);
      expect((await savedRecipients(x.root, "team"))("dlv_1", "agent-b2")).toBe("agent-b2");
      // Another message of the same members is not in the copy.
      const other = { ...message(2), toAgentId: "agent-b2" };
      expect(await keepSavedSessions(x.root, "team", [other])).toEqual([other]);
      await x.save(now("agent-a2", "agent-b2"), other);
      expect((await x.read()).messages.map(sessions)).toEqual([["agent-a", "agent-b2"], ["agent-a", "agent-b2"]]);
    });

    it("are those of now where the copy is damaged", async () => {
      const x = await project();
      await x.save(message(1), message(2));
      const [first, second] = (await readFile(x.path, "utf8")).split("\n");
      await writeFile(x.path, `${first!.slice(0, 40)}\n${second}\n`);
      const fresh = [1, 2].map(seq => ({ ...message(seq), toAgentId: "agent-b2" }));
      expect((await keepSavedSessions(x.root, "team", fresh)).map(sessions)).toEqual([["agent-a", "agent-b2"], ["agent-a", "agent-b"]]);
      await rm(x.path);
      await mkdir(x.path);
      expect(await keepSavedSessions(x.root, "team", fresh)).toEqual(fresh);
    });

    it("are found in the whole copy when the Feed is read, not only in its last page", async () => {
      const f = await createServerFixture();
      try {
        const team = teamFixture();
        await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
        const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!.id;
        const all = Array.from({ length: 250 }, (_, index) => ({ ...message(index + 1), fromMemberId: "lead", fromAgentId: lead,
          toMemberId: "helper", toAgentId: "agent-helper" }));
        await saveKernelFeed(f.root, team.id, all);
        const live = all.map(item => ({ ...item, toAgentId: unknownSession("helper") }));
        const kernel = { switched: async () => ({ feed: async () => ({ messages: live, live: true, confirmedAt: 1 }) }) } as unknown as SwitchedSwarms;
        const feed = await readTeamFeed({ workspaceId: "wks" }, f.ctx, kernel);
        expect(feed.kernel).toMatchObject({ state: "connected" });
        expect(feed.messages).toEqual(all);
      } finally { await f.cleanup(); }
    });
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
