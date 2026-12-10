import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hasCompactedOperation, initializeCompactedIndex } from "../../server/primary/journal-retention";
import type { FenceStore } from "../../server/primary/fence-store";
import { privateDirectory, privateRead, privateWrite, syncDirectory } from "../../server/shadow/private-files";

vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  readdir: vi.fn(() => { throw new Error("Unexpected journal scan."); }),
}));
vi.mock("../../server/shadow/private-files", () => ({
  missing: (error: NodeJS.ErrnoException) => error?.code === "ENOENT",
  privateDirectory: vi.fn(async () => {}),
  privateRead: vi.fn(),
  privateWrite: vi.fn(),
  syncDirectory: vi.fn(async () => {}),
}));

const directory = "/protected/swarm";
const fence = { directory } as FenceStore;
const version = join(directory, "settled-effects-v1");
const index = "/protected/settled-effects-swarm";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const absent = () => Object.assign(new Error("No record."), { code: "ENOENT" });

describe("compacted effect index", () => {
  const records = new Map<string, string>();
  beforeEach(() => {
    records.clear();
    vi.clearAllMocks();
    vi.mocked(privateRead).mockImplementation(async (path, limit) => {
      const bytes = records.get(path);
      if (bytes === undefined) throw absent();
      if (bytes.length > limit) throw new Error("Oversized record.");
      return bytes;
    });
    vi.mocked(privateWrite).mockImplementation(async (path, bytes) => {
      if (records.has(path)) throw Object.assign(new Error("Already published."), { code: "EEXIST" });
      records.set(path, bytes);
    });
  });

  it("reads only one fixed-size key record per hit or miss with 100,000 compacted keys", async () => {
    records.set(version, "1");
    for (let item = 0; item < 100_000; item++) {
      const hash = sha(`operation-${item}`);
      records.set(join(index, hash), hash);
    }
    for (const [id, result] of [["operation-99999", true], ["absent-operation", false]] as const) {
      vi.mocked(privateRead).mockClear();
      vi.mocked(privateDirectory).mockClear();
      await expect(hasCompactedOperation(fence, id)).resolves.toBe(result);
      expect(privateRead).toHaveBeenCalledTimes(2);
      expect(privateRead).toHaveBeenNthCalledWith(1, version, 1);
      expect(privateRead).toHaveBeenNthCalledWith(2, join(index, sha(id)), 64);
      expect(privateDirectory).toHaveBeenCalledExactlyOnceWith(index);
    }
    expect(readdir).not.toHaveBeenCalled();
  });

  it("fails closed and names the corrupt or oversized key record", async () => {
    const path = join(index, sha("invalid"));
    records.set(version, "1");
    for (const bad of [sha("another"), "x".repeat(65)]) {
      records.set(path, bad);
      await expect(hasCompactedOperation(fence, "invalid")).rejects.toThrow(path);
    }
    records.delete(version);
    await expect(hasCompactedOperation(fence, "invalid")).rejects.toThrow(version);
  });

  it("retries interrupted legacy migration without dropping old records or publishing readiness early", async () => {
    const key = sha("legacy-key");
    const bytes = JSON.stringify([key]);
    const name = `settled-effects-${sha(bytes)}.json`;
    const oldPath = join(directory, name);
    records.set(oldPath, "[]");
    await expect(initializeCompactedIndex(directory, [name])).rejects.toThrow(oldPath);
    expect(records.has(version)).toBe(false);
    records.set(oldPath, bytes);
    vi.mocked(privateWrite).mockImplementationOnce(async (path, contents) => {
      records.set(path, contents);
      throw new Error("interrupted before sync");
    });
    await expect(initializeCompactedIndex(directory, [name])).rejects.toThrow(oldPath);
    await expect(hasCompactedOperation(fence, "legacy-key")).rejects.toThrow(version);
    await initializeCompactedIndex(directory, [name]);
    expect(records.get(oldPath)).toBe(bytes);
    expect(syncDirectory).toHaveBeenCalledWith(index);
    await expect(hasCompactedOperation(fence, "legacy-key")).resolves.toBe(true);
  });
});
