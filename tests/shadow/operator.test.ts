import { createHash } from "node:crypto";
import { chmod, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyResearch, exportResearch, loadResearch } from "../../server/research-team";
import { consumeShadow, prepareShadow, shadowDiagnostics, shadowState } from "../../server/shadow/operator";
import { policyProjection } from "../../server/shadow/policy";
import { shadowRuntime, startShadowRuntime } from "../../server/shadow/runtime";
import { shadowReport, type ShadowAction } from "../../shared/shadow-rpc";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";
import { fakeKernel, signedHello, suffix, swarmId, token } from "../kernel-client/fake-kernel";

it("accepts the kernel comparator version spelling and rejects control characters", () => {
  const version = shadowReport.shape.window.shape.comparator_version;
  expect(version.parse("kernel-0.2.0/1")).toBe("kernel-0.2.0/1");
  expect(version.safeParse("kernel\u0000/1").success).toBe(false);
  expect(version.safeParse("kernel-0.2.0/1\n").success).toBe(false);
  expect(version.safeParse("x".repeat(65)).success).toBe(false);
});

describe.skipIf(process.platform !== "linux")("shadow Operator RPCs and fake protocol 0.2 kernel", () => {
  const cleanup: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("leaves the daemon home untouched when the descriptor guard is unavailable", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-shadow-unsupported-")));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    vi.stubEnv("PASEO_HOME", home);
    const fixture = await createServerFixture();
    cleanup.push(fixture.cleanup);
    cleanup.push(startShadowRuntime(undefined, { platform: "darwin", root: "/dev/fd", available: () => true }));
    const context = fixture.ctx;
    expect(await shadowState({ workspaceId: "wks" }, context)).toMatchObject({ mode: "off", supported: false });
    expect(() => prepareShadow({ action: { action: "configure", path: "/example/swarm-kernel" }, commitment: "a".repeat(64) }, context))
      .toThrow(expect.objectContaining({ code: "shadow_unsupported_platform" }));
    expect(await readdir(home)).toEqual([]);
  });

  it("authenticates a scoped Observer, commits only approved Apply and keeps credentials out of RPC results", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-shadow-operator-")));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    vi.stubEnv("PASEO_HOME", home);
    const fixture = await createServerFixture();
    cleanup.push(fixture.cleanup);
    cleanup.push(startShadowRuntime());
    const context = fixture.ctx;
    const paths = shadowRuntime(context.paseo)!.control.paths;
    const team = teamFixture();
    const candidate = policyProjection(team);
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, context);
    const receipt = (command: string) => `${command.match(/'(\{"operationId".*?\})'/)![1]}\n`;
    async function approve(action: ShadowAction, ordinal: number) {
      const continuation = ordinal.toString(16).padStart(64, "0");
      const commitment = createHash("sha256").update(continuation).digest("hex");
      const prepared = await prepareShadow({ action, commitment }, context);
      expect(JSON.stringify(prepared)).not.toContain(token);
      expect(JSON.stringify(prepared)).not.toContain(continuation);
      const input = { operationId: prepared.operationId, continuation };
      return { input, path: join(paths.approvals, `${prepared.operationId}.json`), command: prepared.command,
        execute: async () => {
          await writeFile(join(paths.approvals, `${prepared.operationId}.json`), receipt(prepared.command), { flag: "wx", mode: 0o600 });
          return consumeShadow(input, context);
        } };
    }

    const binary = join(home, "fake-kernel");
    await writeFile(binary, "fixture", { mode: 0o700 });
    const checkoutBinary = join(fixture.root, "fake-kernel");
    await writeFile(checkoutBinary, "fixture", { mode: 0o700 });
    await expect((await approve({ action: "configure", path: checkoutBinary }, 8)).execute()).rejects.toThrow("outside Project");
    await expect((await approve({ action: "configure", path: binary, sha256: "0".repeat(64) }, 9)).execute()).rejects.toThrow("SHA-256");
    const pin = createHash("sha256").update("fixture").digest("hex");
    const configure = await approve({ action: "configure", path: binary, sha256: pin }, 1);
    await expect(consumeShadow(configure.input, context)).rejects.toThrow("missing");
    await expect(configure.execute()).resolves.toEqual({ outcome: "complete" });
    await expect(consumeShadow(configure.input, context)).rejects.toThrow("invalid");
    const alias = join(fixture.root, "restricted-alias");
    await symlink(paths.control, alias);
    await expect(exportResearch({ workspaceId: "wks", path: join(alias, "future.yaml"), overwrite: false }, context)).rejects.toThrow("reserved");
    await expect(loadResearch({ workspaceId: "wks", path: join(alias, "index.json") }, context)).rejects.toThrow("reserved");

    const observerToken = Buffer.alloc(32, 0x44).toString("base64url");
    let operatorToken = token;
    let window: Record<string, unknown> | undefined;
    let resumeCommit: (() => void) | undefined;
    let announceCommit!: () => void;
    const commitStarted = new Promise<void>(resolve => { announceCommit = resolve; });
    const kernel = await fakeKernel({
      discovery: { versions: ["0.1", "0.2"] },
      hello(frame, connection) {
        expect(frame.params.versions).toEqual(["0.2"]);
        connection.reply({ id: frame.id, result: signedHello(frame.params as never, { version: "0.2" }) });
      },
      auth(frame, connection) {
        const role = connection.frames[0]!.params.role;
        expect(frame.params.token).toBe(role === "operator" ? operatorToken : observerToken);
        connection.reply({ id: frame.id, result: { principal: role === "operator" ? { kind: "operator", id: `op_${suffix}` } :
          { kind: "observer", id: `obs_${suffix}`, operator: `op_${suffix}` }, scopes: [swarmId] } });
      },
      request(frame, connection) {
        let result: Record<string, unknown> = {};
        if (frame.method === "swarm.register") result = { swarm_id: swarmId, project_id: `proj_${suffix}`, created: true };
        if (frame.method === "policy.commit") {
          expect(frame.params.policy).toEqual(JSON.parse(JSON.stringify(candidate.policy)));
          resumeCommit = () => connection.reply({ id: frame.id, result: { revision: 1, policy_digest: candidate.policyDigest } });
          announceCommit();
          return;
        }
        if (frame.method === "shadow.window.open") {
          result = { window_id: `win_${suffix}`, opened_at: Date.now() };
          window = { ...result, state: "open", policy_revision: 1, mode_revision: 1, control_revision: frame.params.control_revision,
            baseline_trusted: true, control_rollback: false, comparator_version: "kernel-0.2.0/1", trust: frame.params.trust, captures: [] };
        }
        if (frame.method === "shadow.windows") result = { windows: window ? [window] : [] };
        if (frame.method === "shadow.report") result = { window, rows: [] };
        if (frame.method === "shadow.submit") result = { results: (frame.params.observations as { observation_id: string }[])
          .map(row => ({ observation_id: row.observation_id, status: "recorded" })) };
        connection.reply({ id: frame.id, result });
      },
    });
    await writeFile(join(paths.kernel, "discovery.json"), JSON.stringify(kernel.discovery), { mode: 0o600 });
    const operatorFile = join(paths.credentials, "operator.staged");
    await writeFile(operatorFile, `${token}\n`, { mode: 0o644 });
    await writeFile(join(paths.credentials, "observer.staged"), `${observerToken}\n`, { mode: 0o600 });
    await expect((await approve({ action: "credentials" }, 2)).execute()).rejects.toThrow("missing or unsafe");
    expect(kernel.received).toHaveLength(0);
    await chmod(operatorFile, 0o600);
    await (await approve({ action: "credentials" }, 3)).execute();
    expect((await readdir(paths.credentials)).sort().map(name => name.split(".")[0])).toEqual(["observer", "operator"]);
    await (await approve({ action: "enrol", workspaceId: "wks" }, 4)).execute();
    const mode = await approve({ action: "mode", workspaceId: "wks", mode: "shadow", host: "mixed", membersSandboxed: false }, 5);
    await expect(shadowState({ workspaceId: "wks" }, context)).resolves.toMatchObject({ enrolled: true, mode: "off" });
    await mode.execute();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, context);
    expect(kernel.received.flatMap(peer => peer.frames).filter(frame => frame.method === "policy.commit")).toHaveLength(0);

    const staleMode = await approve({ action: "mode", workspaceId: "wks", mode: "off", host: "mixed", membersSandboxed: false }, 11);
    await expect((await approve({ action: "apply", workspaceId: "wks" }, 6)).execute()).resolves.toEqual({ outcome: "pending" });
    await commitStarted;
    const modeDuringCommit = expect(staleMode.execute()).rejects.toThrow("invalid or expired");
    expect(await shadowState({ workspaceId: "wks" }, context)).toMatchObject({ mode: "shadow", baseline: false });
    resumeCommit!();
    await modeDuringCommit;
    await vi.waitFor(async () => expect(await shadowState({ workspaceId: "wks" }, context)).toMatchObject({ baseline: true, window: true }), { timeout: 8_000 });
    const view = await approve({ action: "diagnostics", workspaceId: "wks" }, 7);
    const grant = { workspaceId: "wks", continuation: view.input.continuation };
    await expect(shadowDiagnostics(grant, context)).rejects.toThrow("approval");
    const approved = await view.execute();
    expect(approved.viewExpiresAt! - Date.now()).toBeLessThanOrEqual(900_000);
    await expect(shadowDiagnostics({ ...grant, workspaceId: "unrelated" }, context)).rejects.toThrow("approval");
    const diagnostics = await shadowDiagnostics(grant, context);
    expect(diagnostics.report?.window.baseline_trusted).toBe(true);
    expect(JSON.stringify(diagnostics)).not.toContain(token);
    expect(JSON.stringify(diagnostics)).not.toContain(observerToken);
    operatorToken = Buffer.alloc(32, 0x77).toString("base64url");
    await writeFile(operatorFile, `${operatorToken}\n`, { mode: 0o600 });
    await (await approve({ action: "credentials" }, 10)).execute();
    await expect(shadowDiagnostics(grant, context)).rejects.toThrow("approval");
    expect((await readdir(paths.credentials)).sort().map(name => name.split(".")[0])).toEqual(["observer", "operator"]);
    const expired = await approve({ action: "apply", workspaceId: "wks" }, 12);
    const snapshot = context.paseo.providers.snapshot;
    vi.spyOn(context.paseo.providers, "snapshot").mockImplementationOnce(async params => {
      const result = await snapshot(params);
      vi.setSystemTime(Date.now() + 6 * 60_000);
      return result;
    });
    await expect(expired.execute()).resolves.toEqual({ outcome: "pending" });
    await vi.waitFor(async () => expect(await shadowState({ workspaceId: "wks" }, context)).toMatchObject({ baseline: false, baselineExpired: true }), { timeout: 8_000 });
    expect(kernel.received.flatMap(peer => peer.frames).filter(frame => frame.method === "policy.commit")).toHaveLength(1);
  }, 25_000);
});
