import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { messageOutboxStore } from "../../server/generated-layer";
import { HandbackNumberMissing, readOfflineSavedRecord, saveOfflineRecord, type HandbackRecord } from "../../server/primary/downgrade";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore, maximumNativeSeq } from "../../server/primary/fence-store";
import { PrimaryTransition } from "../../server/primary/transition";
import { openMessageOutbox } from "../../server/provider-queue";
import { offlineFixtures } from "../kernel-client/wire-v03-fixtures";
import { enrolmentFixture } from "./enrolment-fixture";
import { nativeMessaging } from "./native-fixture";

describe("P3-36 plugin edge & security cases", () => {
  it("stops the switch when the outbox file is corrupt JSON or fails schema validation", async () => {
    const x = await nativeMessaging();
    expect(await x.send("one")).toBe(true);
    const scope = { root: x.f.root, projectId: "prj_1", workspaceId: "wks", teamId: x.team.id };
    const outbox = await openMessageOutbox(scope, true);
    await outbox.save();
    const store = await messageOutboxStore(scope.root, scope.projectId, scope.teamId, scope.workspaceId, true);
    expect(store).not.toBeNull();
    const outboxFile = join(store!.home, store!.file);

    await writeFile(outboxFile, "{truncated-outbox", "utf8");
    await expect(x.last()).rejects.toThrow();

    await writeFile(outboxFile, JSON.stringify([{ unexpected: true }]), "utf8");
    await expect(x.last()).rejects.toThrow();
  });

  it("writes kernel-handback on a new line when feed.jsonl lacks a trailing newline and avoids duplicates", async () => {
    const x = await nativeMessaging();
    expect(await x.send("one")).toBe(true);
    const withNewline = await readFile(x.file, "utf8");
    const withoutNewline = withNewline.replace(/\n$/, "");
    await writeFile(x.file, withoutNewline, "utf8");
    await expect(x.last()).resolves.toBe(1);

    await x.writer.continueNumbers(x.row, 9);
    await x.writer.continueNumbers(x.row, 9);
    const raw = await readFile(x.file, "utf8");
    expect(raw.slice(withoutNewline.length)).toBe('\n{"seq":9,"status":"kernel-handback"}\n');
    await expect(x.last()).resolves.toBe(9);
    expect(await x.feed()).toEqual([[1, "one", undefined]]);
  });

  it("accepts exact 2^40 in PrimaryTransition.lastNativeSeq and rejects 2^40 + 1", async () => {
    const root = await mkdtemp(join(tmpdir(), "p336-boundary-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const { swarm_id, node_id } = offlineFixtures.record.handback.header;
    const scope = { installation: randomUUID(), kernelHome: root, projectRef: "prj_1", nodeId: node_id, swarmId: swarm_id };
    const enrolment = enrolmentFixture(scope, { mode: "off" });
    const fence = new FenceStore(root, scope, enrolment.control);
    const planner = new PrimaryTransition(fence, new EffectGate(), () => true, enrolment.ports);

    enrolment.ports.native.lastSeq.mockResolvedValue(maximumNativeSeq);
    await expect(planner.lastNativeSeq()).resolves.toBe(maximumNativeSeq);

    enrolment.ports.native.lastSeq.mockResolvedValue(maximumNativeSeq + 1);
    await expect(planner.lastNativeSeq()).rejects.toMatchObject({ reason: "message_numbers_exhausted" });
  });

  it("surfaces HandbackNumberMissing when an offline saved record lacks last_origin_seq", async () => {
    const root = await mkdtemp(join(tmpdir(), "p336-offline-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const kernelHome = join(root, "kernel");
    await mkdir(kernelHome, { mode: 0o700 });
    const record = structuredClone(offlineFixtures.record) as unknown as HandbackRecord;
    const { header } = record.handback;
    const scope = { installation: randomUUID(), kernelHome, projectRef: "fixture", nodeId: header.node_id, swarmId: header.swarm_id };
    const enrolment = enrolmentFixture(scope);
    const fence = new FenceStore(root, scope, enrolment.control);
    await fence.initialize("kernel_primary", { control: 1, mode: 1, driver: 1, worker: 1, placement: 1, policy: 1, lineage: 1 });
    await saveOfflineRecord(fence, record);

    const files = (await readdir(fence.directory)).filter(name => name.startsWith("offline-record-"));
    expect(files).toHaveLength(1);
    const savedPath = join(fence.directory, files[0]!);
    const parsed = JSON.parse(await readFile(savedPath, "utf8")) as Record<string, any>;
    delete parsed.handback.header.last_origin_seq;
    await writeFile(savedPath, JSON.stringify(parsed), "utf8");

    await expect(readOfflineSavedRecord(fence, {
      handbackId: header.handback_id,
      handbackDigest: record.handback_digest,
    })).rejects.toBeInstanceOf(HandbackNumberMissing);
  });
});
