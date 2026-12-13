import { readdir } from "node:fs/promises";
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { sessionsWithBackgroundWork } from "../../server/session-sync";
import { ApprovalEnded, interruptedApproval, requestApproval } from "../../server/shadow/kernel-approval";
import { digest } from "../../server/shadow/policy";
import { applyResearch } from "../../server/research-team";
import { teamFixture } from "../fixtures/research";
import { gatedKernel, shadowFixture, workspaceId } from "./passphrase-fixture";

it("writes 0600 format-1 request files with exact digest parity and rejects mismatched receipts or symlinks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vd26a-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const params = { swarm_id: "swm_1", operation_id: "op_1", extra: "v" };
  const approval = await requestApproval(
    { directory: dir, kernelHome: "/tmp/k home", binary: "/bin/swarm-kernel" },
    { operator: "op_alice", kind: "operation", method: "policy.commit", params },
    1_000_000,
  );
  expect(approval.command).toContain("operator approve --request ");
  expect(approval.command).toContain("--ttl-seconds 300");
  expect(approval.command).not.toContain("--receipt");

  const reqPath = /--request '([^']+)'/.exec(approval.command)![1]!;
  const st = await lstat(reqPath);
  expect(st.mode & 0o777).toBe(0o600);

  const raw = await readFile(reqPath, "utf8");
  const parsed = JSON.parse(raw) as { format: number; operator: string; kind: string; method: string; params: Record<string, unknown>; receipt: string };
  expect(parsed).toMatchObject({ format: 1, operator: "op_alice", kind: "operation", method: "policy.commit", params });
  expect(typeof parsed.receipt).toBe("string");
  expect(raw).toBe(serializeObject({ format: 1, operator: "op_alice", kind: "operation", method: "policy.commit", params, receipt: parsed.receipt }, 64 * 1024, true));

  const expectedDigest = digest(serializeObject({ method: "policy.commit", params }, FRAME_MAX, true));
  await expect(approval.granted()).resolves.toBe(false);

  // Mismatched operationId -> ApprovalEnded('failed')
  await writeFile(parsed.receipt, JSON.stringify({ operationId: "op_other", digest: expectedDigest, grantId: "g1" }), { mode: 0o600 });
  await expect(approval.granted()).rejects.toMatchObject({ name: "Error", reason: "failed" });
  // Mismatched digest -> ApprovalEnded('failed')
  await writeFile(parsed.receipt, JSON.stringify({ operationId: "op_1", digest: "sha256:" + "0".repeat(64), grantId: "g1" }), { mode: 0o600 });
  await expect(approval.granted()).rejects.toBeInstanceOf(ApprovalEnded);
  // Exact match -> true
  await writeFile(parsed.receipt, JSON.stringify({ operationId: "op_1", digest: expectedDigest, grantId: "g1" }), { mode: 0o600 });
  await expect(approval.granted()).resolves.toBe(true);

  // Symlink at receipt path is refused by privateRead
  const target = join(dir, "symlink-target.json");
  await writeFile(target, JSON.stringify({ operationId: "op_1", digest: expectedDigest, grantId: "g1" }));
  await rm(parsed.receipt);
  await symlink(target, parsed.receipt);
  await expect(approval.granted()).rejects.toMatchObject({ reason: "failed" });

  // interruptedApproval matches only the exact operation_id
  await expect(interruptedApproval(dir, "op_other")).resolves.toBeUndefined();
  const hit = await interruptedApproval(dir, "op_1");
  expect(hit).toBeDefined();
  await hit!.discard();
  await expect(interruptedApproval(dir, "op_1")).resolves.toBeUndefined();
});

it("distinguishes providers that report backgroundWork from those that omit it", async () => {
  const paseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({
          agent: id === "agt_claude"
            ? { id, provider: "claude", title: "Lead", backgroundWork: { count: 2 } }
            : { id, provider: "codex", title: "Coder" },
        }),
      }),
    },
  };
  const result = await sessionsWithBackgroundWork(paseo as never, [
    { id: "lead", agentId: "agt_claude" },
    { id: "coder", agentId: "agt_codex" },
  ]);
  expect(result).toEqual([
    { memberId: "lead", agentId: "agt_claude", provider: "claude", backgroundWork: 2 },
    { memberId: "coder", agentId: "agt_codex", provider: "codex" },
  ]);
});

vi.setConfig({ testTimeout: 30_000 });
const shadowMode = { action: "mode", workspaceId, mode: "shadow", host: "mixed", membersSandboxed: false } as const;
const enrolAct = { action: "enrol", workspaceId } as const;

it("does not send after approval if the saved Swarm changed during the wait", async () => {
  const x = await shadowFixture();
  const kernel = await gatedKernel(x, false);
  await x.act(enrolAct);
  await x.act(shadowMode);
  kernel.control.passphrase = true;
  kernel.requests.length = 0;

  await x.act({ action: "apply", workspaceId });
  const { command } = await x.waiting("policy.commit");
  const team = teamFixture();
  await applyResearch({ workspaceId, team: { ...team, roles: [...team.roles, { id: "auditor", name: "Auditor", promptFiles: [] }] }, bindings: {} }, x.context);
  await kernel.approve(command);
  await x.settled({ baseline: false, approval: { state: "failed" } });
  await vi.waitFor(() => expect(x.row()!.pendingBaseline).toBeUndefined(), { timeout: 10_000 });
  expect(kernel.requests.filter(({ method }) => method === "policy.commit")).toHaveLength(1);
});

it("recovers a committed baseline even with a leftover request file, and keeps pending if no request file and old revision", async () => {
  const x = await shadowFixture();
  const kernel = await gatedKernel(x, false);
  await x.act(enrolAct);
  await x.act(shadowMode);
  kernel.control.passphrase = true;

  // Case A: request file left after lost commit reply, kernel already has new baseline -> take over, do not clear.
  await x.act({ action: "apply", workspaceId });
  const { command } = await x.waiting("policy.commit");
  const reqPath = /--request '([^']+)'/.exec(command)![1]!;
  const reqBytes = await readFile(reqPath, "utf8");
  kernel.control.loseAnswer = "policy.commit";
  await kernel.approve(command);
  await vi.waitFor(() => expect(kernel.requests.filter(r => r.method === "policy.commit")).toHaveLength(2), { timeout: 5_000 });
  await x.restart();
  await writeFile(reqPath, reqBytes, { mode: 0o600 });
  expect((await readdir(x.paths.approvals)).some(n => n.startsWith("request-"))).toBe(true);
  await expect(x.recover()).rejects.toMatchObject({ code: "forbidden" });
  expect(x.row()).toMatchObject({ baselineTrusted: true, baselineRevision: 1, pendingBaseline: undefined });

  // Case B: no request file and kernel still has old revision (1) -> baseline stays pending.
  const team = teamFixture();
  await applyResearch({ workspaceId, team: { ...team, roles: [...team.roles, { id: "auditor", name: "Auditor", promptFiles: [] }] }, bindings: {} }, x.context);
  await x.act({ action: "apply", workspaceId });
  await x.waiting("policy.commit");
  await x.restart();
  for (const name of await readdir(x.paths.approvals)) {
    if (name.startsWith("request-") || name.startsWith("receipt-")) await rm(join(x.paths.approvals, name));
  }
  await x.recover();
  expect(x.row()!.pendingBaseline).toBeDefined();
  expect(x.row()!.baselineRevision).toBe(1);
});
