import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { contentDigest } from "../../server/primary/content-bundles";
import { approvedDefinition, publishedDefinition, publishedDefinitions, saveDefinitionCopy } from "../../server/primary/definition-copies";
import type { FenceStore } from "../../server/primary/fence-store";

const file = ".agents/swarms/fixture.yaml";
const cutover = (operationId: string) => ({ kind: "cutover" as const, operationId });
const publish = (replayKey: string) => ({ kind: "publish" as const, replayKey });

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "definition-copies-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "fence-fixture");
  await mkdir(directory, { mode: 0o700 });
  const fence = { root, directory } as FenceStore;
  const done = new Set<string>();
  return { root, directory, fence, done, published: () => publishedDefinition(fence, key => done.has(key)),
    save: (revision: number, origin: ReturnType<typeof cutover> | ReturnType<typeof publish>, text: string) =>
      saveDefinitionCopy(fence, { revision, file, origin }, text) };
}

it("keeps the exact text under its digest, owner-only, and repeats without another record", async () => {
  const x = await setup();
  await expect(x.published()).resolves.toBeUndefined();
  const text = "version: 2 \r\n# exact bytes é\n\n";
  for (let attempt = 0; attempt < 2; attempt++) expect(await x.save(3, cutover("first"), text)).toBe(contentDigest(text));
  await expect(x.published()).resolves.toEqual({ digest: contentDigest(text), file, text });
  await expect(approvedDefinition(x.fence, contentDigest(text))).resolves.toBe(text);
  await expect(approvedDefinition(x.fence, contentDigest("other"))).resolves.toBeUndefined();
  const [name, ...rest] = await readdir(x.directory);
  expect(rest).toEqual([]);
  expect((await stat(join(x.directory, name!))).mode & 0o777).toBe(0o600);
});

it("returns the last copy that was really published", async () => {
  const x = await setup();
  await x.save(3, cutover("first"), "cutover");
  await x.save(4, publish("one"), "one");
  await x.save(5, publish("two"), "two");
  const text = async () => (await x.published())!.text;
  expect(await text()).toBe("cutover");
  x.done.add("one");
  expect(await text()).toBe("one");
  x.done.add("two");
  expect(await text()).toBe("two");
  const all = async () => (await publishedDefinitions(x.fence, key => x.done.has(key))).map(copy => copy.text);
  expect(await all()).toEqual(["two", "one", "cutover"]);
  // A later period in the kernel starts from its own cutover.
  await x.save(9, cutover("second"), "again");
  expect(await text()).toBe("again");
  expect(await all()).toEqual(["again"]);
});

it("refuses a damaged or lost copy instead of using an older one", async () => {
  const x = await setup();
  const digest = await x.save(3, cutover("first"), "cutover");
  const [name] = await readdir(x.directory);
  const bundle = join(x.root, "intent-bundles", `definition-${digest.slice(7)}.json`);
  const damaged = { reason: "definition_copy_damaged" };
  await writeFile(bundle, JSON.stringify("changed"));
  await expect(x.published()).rejects.toMatchObject(damaged);
  await rm(bundle);
  await expect(x.published()).rejects.toMatchObject(damaged);
  await x.save(3, cutover("first"), "cutover");
  await expect(x.published()).resolves.toMatchObject({ text: "cutover" });
  await x.save(3, cutover("other"), "conflicting");
  await expect(x.published()).rejects.toMatchObject(damaged);
  await writeFile(join(x.directory, name!), "{}");
  await expect(x.published()).rejects.toMatchObject(damaged);
});
