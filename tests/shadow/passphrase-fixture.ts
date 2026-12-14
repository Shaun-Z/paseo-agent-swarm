import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { applyResearch } from "../../server/research-team";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { cancelShadowApproval, confirmComparison, consumeShadow, prepareShadow, recoverShadow, shadowDiagnostics, shadowState } from "../../server/shadow/operator";
import { digest } from "../../server/shadow/policy";
import { shadowRuntime, startShadowRuntime } from "../../server/shadow/runtime";
import type { RpcInput } from "@getpaseo/plugin";
import type { kernelConfirmRpc } from "../../shared/kernel-rpc";
import type { ShadowAction } from "../../shared/shadow-rpc";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";
import { fakeKernel, signedHello, suffix, swarmId, token } from "../kernel-client/fake-kernel";

export const workspaceId = "wks";
const gated = /^(swarm\.register|policy\.commit|shadow\.window\.(open|close))$/;
export const gateMethods = ["swarm.register", "policy.commit", "shadow.window.open", "shadow.window.close"];

/** One saved Swarm with the plugin's Operator actions. The kernel and its credentials come from the caller. */
export async function shadowFixture(root = tmpdir(), timeLimitMs = 10_000) {
  // Short, because the kernel accepts a socket path of at most 103 bytes.
  const home = await realpath(await mkdtemp(join(root, "s-")));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv("PASEO_HOME", home);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const fixture = await createServerFixture();
  onTestFinished(() => fixture.cleanup());
  let stop = startShadowRuntime();
  onTestFinished(() => stop());
  const context = fixture.ctx, { paseo } = context;
  await applyResearch({ workspaceId, team: teamFixture(), bindings: {} }, context);
  await shadowRuntime(paseo)!.control.initialize(paseo);
  const { paths } = shadowRuntime(paseo)!.control;

  const state = () => shadowState({ workspaceId }, context);
  async function act(action: ShadowAction) {
    const continuation = createHash("sha256").update(randomUUID()).digest("hex");
    const { operationId, command } = await prepareShadow({ action, commitment: createHash("sha256").update(continuation).digest("hex") }, context);
    await writeFile(join(paths.approvals, `${operationId}.json`), `${command.match(/'(\{"operationId".*?\})'/)![1]}\n`, { flag: "wx", mode: 0o600 });
    return { ...await consumeShadow({ operationId, continuation }, context), continuation, operationId };
  }
  async function credentials(operatorToken: string, observerToken: string) {
    await writeFile(join(paths.credentials, "operator.staged"), `${operatorToken}\n`, { mode: 0o600 });
    await writeFile(join(paths.credentials, "observer.staged"), `${observerToken}\n`, { mode: 0o600 });
    await act({ action: "credentials" });
  }
  const seconds = Math.round(timeLimitMs / 1000);
  const lane = (approval: Awaited<ReturnType<typeof state>>["approval"]) =>
    approval ? ` Operator lane: ${approval.state}${"method" in approval ? ` (${approval.method})` : ""}.` : "";
  /** The approval that the panel shows now. */
  const waiting = async (method: string) => {
    try {
      return await vi.waitFor(async () => {
        const { approval } = await state();
        if (approval?.state !== "waiting" || approval.method !== method) throw new Error(`No approval waits for ${method}: ${JSON.stringify(approval)}`);
        return approval;
      }, { timeout: timeLimitMs, interval: 50 });
    } catch (error) {
      const current = await state().catch(() => undefined), approval = current?.approval;
      throw new Error(`No approval waits for ${method} after ${seconds} s: ${JSON.stringify(approval)}.${lane(approval)}`, { cause: error });
    }
  };
  const settled = async (expected: object) => {
    try {
      await vi.waitFor(async () => expect(await state()).toMatchObject(expected), { timeout: timeLimitMs, interval: 50 });
    } catch (error) {
      const current = await state().catch(() => undefined);
      throw new Error(`The Shadow state did not reach ${JSON.stringify(expected)} within ${seconds} s: ${JSON.stringify(current)}.${lane(current?.approval)}`, { cause: error });
    }
  };
  return { fixture, context, paseo, paths, home, act, credentials, state, waiting, settled,
    row: () => {
      const snapshot = shadowRuntime(paseo)!.control.snapshot();
      return snapshot.state === "ready" ? snapshot.index.enrolments[0] : undefined;
    },
    recover: () => recoverShadow(shadowRuntime(paseo)!, paseo),
    confirm: (continuation: string, accept: RpcInput<typeof kernelConfirmRpc>["accept"] = []) => confirmComparison({ workspaceId, continuation, accept }, context),
    cancel: (id: string) => cancelShadowApproval({ workspaceId, id }, context),
    diagnostics: (continuation: string) => shadowDiagnostics({ workspaceId, continuation }, context),
    async restart() {
      await stop();
      stop = startShadowRuntime();
      await shadowRuntime(paseo)!.control.refresh(paseo);
    } };
}

/** A protocol 0.2 kernel that follows the grant rules of SPEC §12.4 once its Operator has a passphrase. */
export async function gatedKernel(x: Awaited<ReturnType<typeof shadowFixture>>, passphrase: boolean) {
  const grants = new Set<string>();
  // By method too, as the kernel does: a baseline and its window share one operation ID.
  const stored = new Map<string, Record<string, unknown>>();
  const requests: { method: string; params: Record<string, unknown>; refused: boolean }[] = [];
  const control = { passphrase, readable: false, loseAnswer: "", drop: () => {}, report: {} as Record<string, unknown> };
  const observerToken = Buffer.alloc(32, 0x44).toString("base64url");
  let window: Record<string, unknown> | undefined;
  let committed: Record<string, unknown> | undefined;
  const requestDigest = (method: string, params: Record<string, unknown>) => digest(serializeObject({ method, params }, FRAME_MAX, true));
  const execute = (method: string, params: Record<string, unknown>): Record<string, unknown> => {
    switch (method) {
      case "swarm.register": return { swarm_id: swarmId, project_id: `proj_${suffix}`, created: true };
      case "policy.commit": {
        const policy_digest = digest(serializeObject(params.policy as Record<string, unknown>, FRAME_MAX, true));
        committed = { revision: Number(params.expected_revision) + 1, digest: params.digest, policy_digest };
        return { revision: committed.revision, policy_digest };
      }
      case "policy.get": return committed!;
      case "shadow.window.open": {
        const opened = { window_id: `win_${suffix}`, opened_at: Date.now() };
        window = { ...opened, state: "open", policy_revision: params.policy_revision, mode_revision: params.mode_revision,
          control_revision: params.control_revision, baseline_trusted: true, control_rollback: false, comparator_version: "kernel-0.2.0/1",
          trust: params.trust, captures: [], captures_truncated: false, observer: params.observer, open_operation_id: params.operation_id, scope: params.scope };
        return opened;
      }
      case "shadow.window.close":
        window = { ...window, state: "closed", closed_at: Date.now(), close_operation_id: params.operation_id };
        return {};
      case "shadow.windows": return { windows: window ? [window] : [] };
      case "shadow.report": return { window, rows: [], gaps: [], gaps_truncated: false, ...control.report };
      case "shadow.submit": return { results: (params.observations as { observation_id: string }[]).map(row => ({ observation_id: row.observation_id, status: "recorded" })) };
      default: return {};
    }
  };
  const peer = await fakeKernel({
    discovery: { versions: ["0.1", "0.2"] },
    hello(frame, connection) { connection.reply({ id: frame.id, result: signedHello(frame.params as never, { version: "0.2" }) }); },
    auth(frame, connection) {
      connection.reply({ id: frame.id, result: { principal: connection.frames[0]!.params.role === "operator" ? { kind: "operator", id: `op_${suffix}` }
        : { kind: "observer", id: `obs_${suffix}`, operator: `op_${suffix}` }, scopes: [swarmId] } });
    },
    request(frame, connection) {
      const { method, params } = frame;
      control.drop = () => connection.socket.destroy();
      const write = gated.test(method), read = /^shadow\.(windows|report|stages)$/.test(method);
      const operation = `${method} ${params.operation_id}`;
      const before = write ? stored.get(operation) : undefined;
      // A grant is used up by the attempt.
      const refused = control.passphrase && ((write && !before && !grants.delete(requestDigest(method, params))) || (read && !control.readable));
      if (write || read) requests.push({ method, params, refused });
      if (refused) return connection.reply({ id: frame.id, error: { code: "forbidden", message: "Fixture refusal" } });
      if (method === "policy.get" && !committed) return connection.reply({ id: frame.id, error: { code: "not_found", message: "No policy" } });
      const result = before ?? execute(method, params);
      if (write) stored.set(operation, result);
      if (control.loseAnswer === method) {
        control.loseAnswer = "";
        return connection.socket.destroy();
      }
      connection.reply({ id: frame.id, result });
    },
  });
  await writeFile(join(x.paths.kernel, "discovery.json"), JSON.stringify(peer.discovery), { mode: 0o600 });
  const binary = join(x.home, "fake-kernel");
  await writeFile(binary, "fixture", { mode: 0o700 });
  await x.act({ action: "configure", path: binary });
  await x.credentials(token, observerToken);
  /** What `operator approve` does, by default for exactly the request in the file. */
  async function approve(command: string, receipt: Record<string, unknown> = {}, grant = true) {
    const file = JSON.parse(await readFile(command.match(/--request '([^']+)'/)![1]!, "utf8"));
    const approved = requestDigest(file.method, file.params);
    if (file.kind === "read") control.readable = grant;
    else if (grant) grants.add(approved);
    await writeFile(file.receipt, `${JSON.stringify({ operationId: file.params.operation_id, digest: approved, grantId: "grt_1", ...receipt })}\n`,
      { flag: "wx", mode: 0o600 });
    return file;
  }
  return { control, requests, approve, grants, window: () => window };
}
