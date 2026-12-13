import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { StopClicks, type StopClick } from "../../server/primary/stop-click";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "stop-click-"));
  onTestFinished(async () => { await chmod(directory, 0o700); rmSync(directory, { recursive: true, force: true }); });
  const lines: string[] = [];
  return { directory, lines, open: () => new StopClicks({ directory }, line => lines.push(line)), files: () => readdirSync(directory) };
}
const handback: StopClick["waitsFor"] = { kind: "handback", handbackId: "hnd_1", modeRevision: 2 };
const targets = [{ receiptKey: "key", memberId: "helper", agentIds: ["agent"] }];

it("keeps one click for one switch, and replaces it for another one", async () => {
  const x = fixture();
  await expect(x.open().read()).resolves.toBeUndefined();
  const first = await x.open().save(handback);
  expect(first.saved).toBe(true);
  await expect(x.open().save({ ...handback })).resolves.toEqual(first);
  const other = await x.open().save({ kind: "switch", modeRevision: 2, operationId: "op" });
  expect(other.click.clickId).not.toBe(first.click.clickId);
  await expect(x.open().read()).resolves.toEqual(other.click);
  // Removing the replaced one leaves the new one.
  await x.open().remove(first.click);
  await expect(x.open().read()).resolves.toEqual(other.click);
  await x.open().remove(other.click);
  expect(x.files()).toEqual([]);
});

it("never extends the list of sessions, and a click after it is a new one", async () => {
  const x = fixture();
  const { click } = await x.open().save(handback);
  const chosen = await x.open().saveTargets(click, targets);
  await expect(x.open().saveTargets(chosen, [])).resolves.toEqual(chosen);
  await expect(x.open().read()).resolves.toEqual({ ...click, targets });
  expect((await x.open().save(handback)).click.clickId).not.toBe(click.clickId);
});

it("sets a damaged click aside and says so", async () => {
  const x = fixture();
  await writeFile(join(x.directory, "stop-click.json"), "{", { mode: 0o600 });
  await expect(x.open().read()).resolves.toBeUndefined();
  expect(x.files()).toEqual([expect.stringMatching(/\.damaged$/)]);
  expect(x.lines).toEqual([expect.stringContaining("damaged")]);
});

it.skipIf(process.geteuid?.() === 0)("keeps a click in memory when it cannot be written", async () => {
  const x = fixture();
  await chmod(x.directory, 0o500);
  const { click, saved } = await x.open().save(handback);
  expect(saved).toBe(false);
  await expect(x.open().read()).resolves.toEqual(click);
  await expect(x.open().saveTargets(click, targets)).resolves.toEqual({ ...click, targets });
  await x.open().remove(click);
  await expect(x.open().read()).resolves.toBeUndefined();
});

it.skipIf(process.geteuid?.() === 0)("refuses a list that a crash would lose while the click itself is on disk", async () => {
  const x = fixture();
  const { click } = await x.open().save(handback);
  await chmod(x.directory, 0o500);
  await expect(x.open().saveTargets(click, targets)).rejects.toMatchObject({ reason: "stop_request_unsaved" });
  await expect(x.open().read()).resolves.toEqual(click);
  // A finished click does not run again, even if its file stays.
  await x.open().remove(click);
  expect(x.files()).toEqual(["stop-click.json"]);
  await expect(x.open().read()).resolves.toBeUndefined();
});
