import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { saveKernelFeed } from "../../server/kernel-feed";
import { contentDigest } from "../../server/primary/content-bundles";
import type { FenceStore } from "../../server/primary/fence-store";
import { lastMirrorRecord, saveMirrorRecord, type MirrorRecord } from "../../server/primary/mirror-record";
import { describeLastRun } from "../../server/primary/panel";
import type { LastRun } from "../../shared/kernel-rpc";
import { createServerFixture } from "../fixtures/team-server";

it("reads a finished hand-back record again only after a change, keeps no failed or unfinished read, and takes later summaries from the Feed", async () => {
  const directory = join(await realpath(await mkdtemp(join(tmpdir(), "panel-"))), "fence-fixture");
  onTestFinished(() => rm(join(directory, ".."), { recursive: true, force: true }));
  await mkdir(directory, { mode: 0o700 });
  const f = await createServerFixture();
  onTestFinished(() => f.cleanup());
  const fence = { directory } as FenceStore, digest = contentDigest("hand-back");
  const path = join(directory, `native-mirror-${digest.slice(7)}.json`);
  const record: MirrorRecord = { format: 1, handbackDigest: digest, done: false, lost: [], messages: [{ seq: 4, from: "lead", to: "dev", uncertain: false }],
    definition: { file: "team.yaml", before: digest, after: digest, text: "", changes: [], spawningStopped: true, unpublishedApply: false, aliasesWrittenOut: false },
    sessions: { archive: [], runtimeRemovals: [], receipts: [], mayStillRun: [], unexplained: [], inUse: [], mislabelled: [], withoutReceipt: [] } };
  const last: LastRun = { to: "native", at: 5, state: "returned", messages: [] };
  const show = () => describeLastRun(fence, last, { projectId: "prj_1", teamId: "team" }, f.ctx.paseo);

  await saveMirrorRecord(fence, record);
  expect(await show()).toEqual(last);
  await writeFile(path, "damaged");
  expect(await show()).toEqual(last);
  await saveMirrorRecord(fence, { ...record, done: true });
  expect(await show()).toMatchObject({ details: { spawningStopped: true }, messages: [{ seq: 4, outcome: "not_sent" }] });
  // The same object, so nothing was read or parsed again.
  expect(await lastMirrorRecord(fence)).toBe(await lastMirrorRecord(fence));

  await saveKernelFeed(await realpath(f.root), "team", [{ seq: 4, deliveryId: "d4", fromMemberId: "lead", fromAgentId: "a1", toMemberId: "dev", toAgentId: "a2",
    summary: "Saved later", body: "Body", timestamp: 1 }]);
  expect(await show()).toMatchObject({ messages: [{ seq: 4, summary: "Saved later" }] });
  await writeFile(path, "damaged afterwards");
  expect(await show()).toEqual(last);
});
