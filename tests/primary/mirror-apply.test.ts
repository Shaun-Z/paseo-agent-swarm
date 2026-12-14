import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { contentDigest } from "../../server/primary/content-bundles";
import type { HandbackRecord } from "../../server/primary/downgrade";
import type { FenceStore } from "../../server/primary/fence-store";
import { archivedByMirror, readMirrorRecord } from "../../server/primary/mirror-record";
import type { Enrolment } from "../../server/shadow/control-store";
import { everything, expectResult, file, lastOriginSeq, nativeSide, saveCutover, source, stopped, stoppedRecord, stops } from "./mirror-fixture";

const row = { projectId: "project", workspaceId: "workspace", teamId: "team", definition: file } as Enrolment;
const handback_digest = contentDigest("hand-back");
const committedAt = "2026-12-01T00:00:00.000Z";

async function setup(published = source) {
  const root = await mkdtemp(join(tmpdir(), "mirror-apply-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "fence-fixture");
  await mkdir(directory, { mode: 0o700 });
  const fence = { root, directory, scope: { swarmId: "swarm" } } as unknown as FenceStore;
  await saveCutover(fence, published);
  const side = nativeSide();
  const record = { format: 1, consumed: null, handback_digest, handback: { header: { last_origin_seq: lastOriginSeq, committed_at_ms: Date.parse(committedAt) }, ...stoppedRecord() } } as unknown as HandbackRecord;
  return { ...side, fence, record, apply: () => side.open().apply(fence, row, record, contentDigest(published)),
    verify: () => side.open().verify(fence, record) };
}

describe("native mirror", () => {
  it("ends the members, switches spawning off and keeps what nobody can tell visible", async () => {
    const x = await setup();
    await expect(x.verify()).resolves.toBe(false);
    await expect(x.apply()).resolves.toMatchObject({ done: true, lost: [], definition: { spawningStopped: true },
      sessions: { mayStillRun: [{ memberId: "two", replayKey: "lost", candidates: ["agent-hint"] }] } });
    expect(x.log).toEqual(everything);
    expectResult(x);
    expect([...x.native.ended.values()]).toMatchObject([{ memberId: "one", agentId: "agent-one", at: committedAt }, { memberId: "two", agentId: "agent-two", at: committedAt }]);
    await expect(x.verify()).resolves.toBe(true);
  });

  it("records the messages that this hand-back ended or left uncertain, and no others", async () => {
    const x = await setup();
    const delivery = (origin_seq: number, before: string, after: string) => ({ message_id: { origin_seq }, from_member_id: "lead", to_member_id: "one", state: { before, after } });
    x.record.handback.deliveries = [delivery(1, "handed_off", "handed_off"), delivery(2, "queued", "abandoned"), delivery(3, "uncertain", "uncertain"),
      delivery(4, "expired", "expired"), delivery(5, "queued", "handed_off")] as never;
    await x.apply();
    expect((await readMirrorRecord(x.fence, handback_digest))?.messages).toEqual([{ seq: 2, from: "lead", to: "one", uncertain: false }, { seq: 3, from: "lead", to: "one", uncertain: true }]);
  });

  it("switches spawning off again if somebody switched it on by hand while the kernel already had it off", async () => {
    const x = await setup(stopped);
    expect(x.native.text).toBe(source);
    await expect(x.apply()).resolves.toMatchObject({ done: true, definition: { changes: ["spawnPolicy.autoApprove"], spawningStopped: true } });
    expectResult(x);
  });

  it.each(stops)(
    "gives the same result after a stop at %s (step %d, reached the native side: %s)", async (name, at, after) => {
      const x = await setup();
      Object.assign(x.crash, { at, after });
      const archive = name.startsWith("archive");
      const first = x.apply();
      // The fixture's archive error looks like a lost reply, so only an archive that did not happen stops the hand-back.
      if (archive && after) await first;
      else await expect(first).rejects.toThrow(archive ? "Archive them in Paseo" : "fixture crash");
      if (!archive || !after) await expect(x.verify()).resolves.toBe(false);
      x.crash.at = Infinity;
      const result = await x.apply();
      expectResult(x);
      expect(result.done).toBe(true);
      // Nothing is archived twice.
      const archives = x.log.filter(item => item.startsWith("archive"));
      expect([...archives].sort()).toEqual(everything.filter(item => item.startsWith("archive")).sort());
      const length = x.log.length;
      await expect(x.apply()).resolves.toEqual(result);
      expect(x.log).toHaveLength(length);
    });

  it("names a session that cannot be archived, changes nothing else and continues once the user archived it", async () => {
    const x = await setup();
    const { archive } = x.writer;
    x.writer.archive = async agentId => { if (agentId === "agent-two") throw new Error("busy"); return archive(agentId); };
    await expect(x.apply()).rejects.toMatchObject({ reason: "sessions_not_archived", members: [{ memberId: "two", agentId: "agent-two" }],
      message: expect.stringContaining("two (agent-two)") });
    expect(x.native).toMatchObject({ text: source, receipts: ["one", "two"], runtime: ["lead", "one", "two"] });
    x.native.sessions.set("agent-two", { state: "archived" });
    await x.apply();
    expectResult(x);
  });

  it("saves the decision before the first archive, and a repeat keeps it although the native side changed", async () => {
    const x = await setup();
    const { archive } = x.writer;
    const atArchive: unknown[] = [];
    x.writer.archive = async agentId => { atArchive.push(await readMirrorRecord(x.fence, handback_digest)); return archive(agentId); };
    x.crash.at = 1;
    await expect(x.apply()).rejects.toMatchObject({ reason: "sessions_not_archived" });
    const saved = (await readMirrorRecord(x.fence, handback_digest))!;
    expect(saved).toMatchObject({ done: false,
      sessions: { archive: [{ agentId: "agent-one" }, { agentId: "agent-left" }, { agentId: "agent-two" }] } });
    expect(atArchive[0]).toEqual(saved);

    // A new decision would no longer find the member `two`.
    x.native.receipts = ["one"];
    x.native.runtime = ["lead", "one"];
    x.crash.at = Infinity;
    await expect(x.apply()).resolves.toMatchObject({ done: true, sessions: saved.sessions });
    expectResult(x);
  });

  it("compares again when the user edits the file between the decision and the write", async () => {
    const x = await setup();
    const { removeMembers } = x.writer;
    x.writer.removeMembers = async (...args) => {
      await removeMembers(...args);
      x.native.text = x.native.text.replace("model: big", "model: mine");
    };
    await x.apply();
    expect(x.native.text).toBe(stopped.replace("model: big", "model: mine"));

    const y = await setup();
    const original = y.writer.removeMembers;
    y.writer.removeMembers = async (...args) => { await original(...args); y.native.text = "roles: ["; };
    await expect(y.apply()).rejects.toMatchObject({ reason: "definition_unreadable" });
    expect(y.native.text).toBe("roles: [");
    y.writer.removeMembers = original;
    y.native.text = source;
    await y.apply();
    expectResult(y);
    expect(y.log.filter(item => item.startsWith("archive"))).toHaveLength(3);
  });

  it.each([["in the same attempt", false], ["after a crash", true]] as const)(
    "compares an edited file with the Roles of the first decision, %s", async (_name, crash) => {
      const x = await setup();
      x.record.handback.policy.roles.push({ role_id: "role-one", grants: [] } as never);
      const { removeMembers } = x.writer;
      x.writer.removeMembers = async (...args) => {
        await removeMembers(...args);
        // The receipts are used up now, and the user edits the file before it is written.
        x.native.generatedRoles = [];
        x.native.text = x.native.text.replace("model: big", "model: mine");
        if (crash) {
          x.writer.removeMembers = removeMembers;
          throw new Error("fixture crash");
        }
      };
      if (crash) {
        await expect(x.apply()).rejects.toThrow("fixture crash");
        await expect(x.verify()).resolves.toBe(false);
      }
      await expect(x.apply()).resolves.toMatchObject({ done: true, lost: [], generatedRoles: ["role-one", "role-two"] });
      expect(x.native.text).toBe(stopped.replace("model: big", "model: mine"));
      expect(x.native.receipts).toEqual([]);
    });

  it("never writes the file again after the result is saved, even if the user returns to the old value", async () => {
    const x = await setup();
    await x.apply();
    x.native.text = source;
    await x.apply();
    expect(x.native.text).toBe(source);
    await expect(x.verify()).resolves.toBe(true);
  });

  it("refuses a conflict before the first change", async () => {
    const x = await setup();
    x.record.handback.policy.concurrency.per_provider = { claude: 1 };
    x.native.text = `${source}concurrency:\n  perProvider: { claude: 5 }\n`;
    await expect(x.apply()).rejects.toMatchObject({ reason: "definition_conflict", fields: ["concurrency"] });
    expect(x.log).toEqual([]);
    await expect(readMirrorRecord(x.fence, handback_digest)).resolves.toBeUndefined();
  });

  it("checks the labels again directly before an archive", async () => {
    const x = await setup();
    x.crash.at = 1;
    await expect(x.apply()).rejects.toMatchObject({ reason: "sessions_not_archived" });
    x.crash.at = Infinity;
    x.native.sessions.set("agent-one", { state: "live", teamId: "other", memberId: "one" });
    await expect(x.apply()).resolves.toMatchObject({ done: true, sessions: { mislabelled: [{ memberId: "one", agentId: "agent-one" }] } });
    expect(x.log).not.toContain("archive agent-one");
  });

  it("proves an unbound session for journal retention only once the hand-back is done", async () => {
    const x = await setup();
    const proved = (key: string, agentId: string) => archivedByMirror(x.fence, key, agentId);
    x.crash.at = 5;
    await expect(x.apply()).rejects.toThrow("fixture crash");
    await expect(proved("failed", "agent-left")).resolves.toBe(false);
    x.crash.at = Infinity;
    await x.apply();
    await expect(proved("failed", "agent-left")).resolves.toBe(true);
    await expect(proved("failed", "agent-other")).resolves.toBe(false);
    await expect(proved("lost", "agent-hint")).resolves.toBe(false);
    await writeFile(join(x.fence.directory, `native-mirror-${handback_digest.slice(7)}.json`), "{}");
    await expect(proved("failed", "agent-left")).resolves.toBe(false);
    await expect(x.apply()).rejects.toMatchObject({ reason: "mirror_record_damaged" });
  });
});
