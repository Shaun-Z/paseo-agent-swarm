import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { FenceStore } from "../../server/primary/fence-store";
import { finishImportedMembers, generatedSessions, saveGeneratedSession, saveImportedMembers } from "../../server/primary/generated-sessions";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "generated-sessions-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "fence-fixture");
  await mkdir(directory, { mode: 0o700 });
  return { directory, fence: { root, directory } as FenceStore };
}
const members = [{ memberId: "a", agentId: "agent-a" }, { memberId: "b" }, { memberId: "gone", agentId: "agent-gone" }];
const lineage = async () => [{ member_id: "a", generation: 3 }, { member_id: "b", generation: 1 }];

it("keeps the exact imported members with the generations that the kernel assigned", async () => {
  const { fence } = await setup();
  await saveImportedMembers(fence, "cutover", members);
  await saveImportedMembers(fence, "cutover", members);
  await expect(generatedSessions(fence)).resolves.toBeUndefined();
  await finishImportedMembers(fence, "cutover", 4, lineage);
  const expected = [{ memberId: "a", agentId: "agent-a", generation: 3 }, { memberId: "b", generation: 1 }, { memberId: "gone", agentId: "agent-gone" }];
  await expect(generatedSessions(fence)).resolves.toEqual(expected);
  // A repeat after a crash keeps the first complete list.
  await finishImportedMembers(fence, "cutover", 4, async () => []);
  await expect(generatedSessions(fence)).resolves.toEqual(expected);
});

it("adds members bound later and starts again at the next cutover", async () => {
  const { fence } = await setup();
  const spawned = { memberId: "a", agentId: "agent-new", generation: 4 };
  await expect(saveGeneratedSession(fence, spawned)).rejects.toMatchObject({ reason: "generated_list_missing" });
  const read = vi.fn(lineage);
  await saveImportedMembers(fence, "first", []);
  await finishImportedMembers(fence, "first", 4, read);
  expect(read).not.toHaveBeenCalled();
  for (let attempt = 0; attempt < 2; attempt++) await saveGeneratedSession(fence, spawned);
  await expect(generatedSessions(fence)).resolves.toEqual([spawned]);
  await saveImportedMembers(fence, "second", [{ memberId: "b" }]);
  await finishImportedMembers(fence, "second", 10, read);
  await expect(generatedSessions(fence)).resolves.toEqual([{ memberId: "b", generation: 1 }]);
});

it("refuses a damaged or missing list", async () => {
  const { directory, fence } = await setup();
  const damaged = { reason: "generated_list_damaged" };
  await expect(finishImportedMembers(fence, "cutover", 4, lineage)).rejects.toMatchObject(damaged);
  await saveImportedMembers(fence, "cutover", members);
  await finishImportedMembers(fence, "cutover", 4, lineage);
  const name = (await readdir(directory)).find(item => item.startsWith("generated-period-"))!;
  await writeFile(join(directory, name), "{}");
  await expect(generatedSessions(fence)).rejects.toMatchObject(damaged);
});
