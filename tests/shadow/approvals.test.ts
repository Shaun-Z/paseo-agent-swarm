import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApprovalStore } from "../../server/shadow/approvals";
import { createControlDirectories, shadowPaths, type ShadowPaths } from "../../server/shadow/paths";
import { shadowConsumeRpc, shadowPrepareRpc } from "../../shared/shadow-rpc";

describe.skipIf(process.platform !== "linux")("host-local Operator approvals", () => {
  let paths: ShadowPaths;
  let now: number;
  let approvals: ApprovalStore<{ action: string; workspaceId: string }>;
  const secret = "a".repeat(64);
  const commitment = createHash("sha256").update(secret).digest("hex");
  const installation = "installation";
  const action = { action: "mode", workspaceId: "workspace" };

  beforeEach(async () => {
    paths = shadowPaths(await mkdtemp(join(tmpdir(), "shadow-approvals-")))!;
    await createControlDirectories(paths);
    now = 1_000_000;
    approvals = new ApprovalStore(paths, () => now);
  });
  afterEach(async () => { await rm(paths.home, { recursive: true, force: true }); });

  const prepare = () => approvals.prepare(action, commitment, installation, 4);
  async function approve(pending: ReturnType<typeof prepare>) {
    const receipt = pending.command.match(/'(\{"operationId".*?\})'/)?.[1];
    expect(receipt).toBeDefined();
    const path = join(paths.approvals, `${pending.operationId}.json`);
    await writeFile(path, `${receipt}\n`, { flag: "wx", mode: 0o600 });
    return path;
  }

  it("uses no approval that was given up, even if its command runs afterwards", async () => {
    const pending = prepare();
    expect(await approvals.withdraw(pending.operationId)).toBe(true);
    await approve(pending);
    expect(await approvals.given(pending.operationId)).toBe(false);
    await expect(approvals.consume(pending.operationId, secret, installation, 4)).rejects.toThrow("invalid or expired");
  });

  it("treats direct generic RPC inputs as untrusted even with claimed human origin", async () => {
    const pending = prepare();
    expect(pending.command).not.toContain(secret);
    expect(shadowPrepareRpc.input.safeParse({ action, commitment, isHuman: true }).success).toBe(false);
    expect(shadowConsumeRpc.input.safeParse({ operationId: pending.operationId, continuation: secret, origin: "human" }).success).toBe(false);
    await expect(approvals.consume(pending.operationId, secret, installation, 4)).rejects.toThrow("missing");
    await approve(pending);
    await expect(approvals.consume(pending.operationId, "b".repeat(64), installation, 4)).rejects.toThrow("invalid");
    await expect(approvals.consume(pending.operationId, secret, "other daemon", 4)).rejects.toThrow("invalid");
    await expect(approvals.consume(pending.operationId, secret, installation, 5)).rejects.toThrow("invalid");
    expect(await readdir(paths.spent)).toEqual([]);
  });

  it("spends once before an action runs, including concurrent and interrupted consumption", async () => {
    const pending = prepare();
    const file = await approve(pending);
    const receipt = await readFile(file);
    const attempts = await Promise.allSettled([0, 1].map(() => approvals.consume(pending.operationId, secret, installation, 4)));
    expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(await readdir(paths.spent)).toEqual([`${pending.operationId}.json`]);
    // An action that dies after consumption cannot replay the receipt it spent.
    await writeFile(file, receipt, { flag: "wx", mode: 0o600 });
    await expect(approvals.consume(pending.operationId, secret, installation, 4)).rejects.toThrow("invalid");
  });

  it("refuses symlinked approval files and expires an approved diagnostic continuation", async () => {
    const pending = prepare();
    await symlink(paths.index, join(paths.approvals, `${pending.operationId}.json`));
    await expect(approvals.consume(pending.operationId, secret, installation, 4)).rejects.toThrow("missing");
    const expiresAt = approvals.grantView(secret, "workspace", "generation");
    expect(expiresAt - now).toBe(900_000);
    expect(() => approvals.requireView(secret, "other", "generation")).toThrow();
    expect(() => approvals.requireView(secret, "workspace", "rotated")).toThrow();
    now = expiresAt;
    expect(() => approvals.requireView(secret, "workspace", "generation")).toThrow();
  });
});
