import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { StopRequests, type SavedRequest } from "../../server/primary/stop-requests";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "stop-requests-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "fence-fixture");
  await mkdir(directory, { mode: 0o700 });
  return { directory, requests: new StopRequests({ directory }), restarted: () => new StopRequests({ directory }) };
}
const stopAll: SavedRequest = { scope: "stop_all" };

it("repeats one operation for a second click, another window and a restarted plugin", async () => {
  const { directory, requests, restarted } = await setup();
  const opened = await Promise.all([requests.open(stopAll), restarted().open(stopAll), requests.open(stopAll)]);
  expect(new Set(opened.map(item => item.operationId)).size).toBe(1);
  expect(opened.filter(item => item.first)).toHaveLength(1);
  await expect(restarted().open(stopAll)).resolves.toEqual({ ...opened[0], first: false });
  expect(await readdir(directory)).toHaveLength(1);
});

it("keeps requests for different members and callers apart", async () => {
  const { requests } = await setup();
  const all: SavedRequest[] = [stopAll, { scope: "remove", memberId: "a" }, { scope: "remove", memberId: "b" },
    { scope: "one", memberId: "a", actor: { session_id: "sess_lead", epoch: 1 } },
    { scope: "one", memberId: "a", actor: { session_id: "sess_lead", epoch: 2 } }];
  const opened = [];
  for (const item of all) opened.push((await requests.open(item)).operationId);
  expect(new Set(opened).size).toBe(all.length);
});

it("starts a new operation only after the earlier one was closed, and never closes a newer one", async () => {
  const { requests } = await setup();
  const first = await requests.open(stopAll);
  await requests.close(first);
  await expect(requests.read(stopAll)).resolves.toBeUndefined();
  const second = await requests.open(stopAll);
  expect(second).toMatchObject({ first: true });
  expect(second.operationId).not.toBe(first.operationId);
  await requests.close(first);
  await expect(requests.read(stopAll)).resolves.toMatchObject({ operationId: second.operationId });
});

const requestsOf = { "Stop All": stopAll, Remove: { scope: "remove", memberId: "a" },
  "the agent tool": { scope: "one", memberId: "a", actor: { session_id: "sess_lead", epoch: 1 } } } satisfies Record<string, SavedRequest>;
const damaged = ["{}", "not JSON", JSON.stringify({ format: 1, request: { scope: "remove", memberId: "other" }, operationId: "stop:other" })];

it.each(["Stop All", "Remove"] as const)("sets a damaged record aside, so that it cannot block %s", async name => {
  for (const text of damaged) {
    const { directory, requests } = await setup();
    const earlier = await requests.open(requestsOf[name]);
    const [file] = await readdir(directory);
    await writeFile(join(directory, file!), text);
    const next = await requests.open(requestsOf[name]);
    expect(next.first).toBe(true);
    expect(next.operationId).not.toBe(earlier.operationId);
    expect((await readdir(directory)).sort()).toEqual([file, expect.stringMatching(/\.damaged$/)]);
    await expect(requests.open(requestsOf[name])).resolves.toEqual({ ...next, first: false });
  }
});

it.each(["Stop All", "Remove"] as const)("keeps the operation of %s in memory if it cannot be written", async name => {
  const { directory, requests, restarted } = await setup();
  await chmod(directory, 0o500);
  onTestFinished(() => chmod(directory, 0o700));
  const first = await requests.open(requestsOf[name]);
  expect(first.first).toBe(true);
  await expect(restarted().open(requestsOf[name])).resolves.toEqual({ ...first, first: false });
  await requests.close(first);
  expect((await requests.open(requestsOf[name])).operationId).not.toBe(first.operationId);
  expect(await readdir(directory)).toEqual([]);
});

it("refuses an agent's request whose record is damaged or cannot be written", async () => {
  const { directory, requests } = await setup();
  const one = requestsOf["the agent tool"];
  await requests.open(one);
  const [file] = await readdir(directory);
  for (const text of damaged) {
    await writeFile(join(directory, file!), text);
    await expect(requests.open(one)).rejects.toMatchObject({ reason: "stop_request_damaged" });
  }
  await rm(join(directory, file!));
  await chmod(directory, 0o500);
  onTestFinished(() => chmod(directory, 0o700));
  await expect(requests.open(one)).rejects.toMatchObject({ reason: "stop_request_unsaved" });
});
