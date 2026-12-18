import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalEnded, approvalGiven, requestApproval, type KernelApproval } from "../../server/shadow/kernel-approval";
import { suffix, swarmId } from "../kernel-client/fake-kernel";

const sha256 = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const operator = `op_${suffix}`;

describe.skipIf(process.platform === "win32")("request files for the kernel's passphrase approval", () => {
  let directory: string;
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "kernel-approval-")); });
  afterEach(async () => {
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  });

  const ask = (params: Record<string, unknown>, method = "shadow.window.close", now?: number) =>
    requestApproval({ directory, kernelHome: "/host/it's home", binary: "/opt/swarm-kernel" }, { operator, kind: "operation", method, params }, now);
  const requestOf = ({ command }: KernelApproval) => command.match(/--request '([^']+)'/)![1]!;
  const receiptOf = async (approval: KernelApproval) => JSON.parse(await readFile(requestOf(approval), "utf8")).receipt as string;
  const answer = async (approval: KernelApproval, receipt: unknown) =>
    writeFile(await receiptOf(approval), `${JSON.stringify(receipt)}\n`, { mode: 0o600 });

  it("writes exactly the request that the plugin sends, for the owner only", async () => {
    const params = { window_id: `win_${suffix}`, reason: "shadow_disabled", operation_id: "op-1" };
    const approval = await ask(params);
    const path = requestOf(approval);
    expect(approval.command).toBe(`'/opt/swarm-kernel' --home '/host/it'\\''s home' operator approve --request '${path}' --ttl-seconds 300`);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ format: 1, operator, kind: "operation", method: "shadow.window.close", params,
      receipt: path.replace("/request-", "/receipt-") });
    expect(await approval.granted()).toBe(false);
    await approval.discard();
    expect(await readdir(directory)).toEqual([]);
  });

  // The canonical texts are those of the kernel's own tests (crates/proto/src/canonical.rs in the swarm-kernel repository).
  it.each([
    ["driver.attach", { swarm_id: "swarm_x", operation_id: "op-1" },
      '{"method":"driver.attach","params":{"operation_id":"op-1","swarm_id":"swarm_x"}}'],
    ["x", { "\u{fb01}": 1, "\u{1f600}": 2, operation_id: "op-1" },
      '{"method":"x","params":{"operation_id":"op-1","\u{1f600}":2,"\u{fb01}":1}}'],
    ["x", { operation_id: "op-1", text: "a\"\\\u{8}\u{c}\n\r\t\u{1}\u{1f}/é" },
      '{"method":"x","params":{"operation_id":"op-1","text":"a\\"\\\\\\b\\f\\n\\r\\t\\u0001\\u001f/é"}}'],
  ])("computes the digest of the kernel's canonical form (%s)", async (method, params, text) => {
    const approval = await ask(params, method);
    await answer(approval, { operationId: "op-1", digest: sha256(text), grantId: "grt_1" });
    expect(await approval.granted()).toBe(true);
  });

  it("refuses the receipt of another request and waits while the file is incomplete", async () => {
    const params = { operation_id: "op-1" }, digest = sha256('{"method":"x","params":{"operation_id":"op-1"}}');
    const approval = await ask(params, "x");
    await writeFile(await receiptOf(approval), '{"operationId":"op', { mode: 0o600 });
    expect(await approval.granted()).toBe(false);
    for (const receipt of [{ operationId: "op-2", digest }, { operationId: "op-1", digest: sha256("other") }, []]) {
      await answer(approval, receipt);
      await expect(approval.granted()).rejects.toMatchObject({ reason: "failed" });
    }
    await answer(approval, { operationId: "op-1", digest });
    expect(await approval.granted()).toBe(true);
  });

  it("asks for a read with its longer lifetime", async () => {
    const approval = await requestApproval({ directory, kernelHome: "/home" },
      { operator, kind: "read", method: "shadow.windows", params: { swarm_id: swarmId } }, 1_000);
    expect(approval.command).toMatch(/^'swarm-kernel' .* --ttl-seconds 900$/);
    expect(approval.expiresAt).toBe(901_000);
  });

  it("refuses a request that the kernel's command would not read", async () => {
    await expect(ask({ operation_id: "op-1", text: "x".repeat(65_536) })).rejects.toMatchObject({ reason: "too_large" });
    expect(await readdir(directory)).toEqual([]);
  });

  it("removes only its own old files", async () => {
    const id = randomUUID();
    const old = [`request-${id}.json`, `receipt-${id}.json`, `request-${id}.json.${id}.tmp`, `${id}.json`, "note.txt"];
    for (const name of old) {
      await writeFile(join(directory, name), "");
      await utimes(join(directory, name), 1_000, 1_000);
    }
    const recent = await ask({ operation_id: "op-1" });
    await ask({ operation_id: "op-2" });
    const names = await readdir(directory);
    expect(names.filter(name => name.includes(id)).sort()).toEqual([`${id}.json`]);
    expect(names).toContain("note.txt");
    await expect(stat(requestOf(recent))).resolves.toBeDefined();
  });

  it("ends the wait at its limit, on cancel and when the plugin stops", async () => {
    const never = new AbortController().signal;
    const wait = async (end: (cancel: AbortController, stop: AbortController) => void, now?: number) => {
      const cancel = new AbortController(), stop = new AbortController();
      const ended = approvalGiven(await ask({ operation_id: "op-1" }, "x", now), cancel.signal, stop.signal);
      end(cancel, stop);
      return ended.then(() => "approved", error => error instanceof ApprovalEnded ? error.reason : error);
    };
    expect(await wait(() => {}, Date.now() - 5 * 60_000)).toBe("expired");
    expect(await wait(cancel => cancel.abort())).toBe("cancelled");
    expect(await wait((_, stop) => stop.abort())).toBe("stopped");
    const approval = await ask({ operation_id: "op-1" }, "x");
    const given = approvalGiven(approval, never, never);
    await answer(approval, { operationId: "op-1", digest: sha256('{"method":"x","params":{"operation_id":"op-1"}}') });
    await expect(given).resolves.toBeUndefined();
  });
});
