import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyResearch, exportResearch, loadResearch, readResearch, resetResearchMember } from "../../server/research-team";
import { consumeShadow, prepareShadow, recoverShadow, shadowDiagnostics, shadowStages, shadowState } from "../../server/shadow/operator";
import { policyProjection } from "../../server/shadow/policy";
import { shadowRuntime, startShadowRuntime } from "../../server/shadow/runtime";
import { shadowReport, shadowStagesRpc, type ShadowAction } from "../../shared/shadow-rpc";
import { MEMBER_LABEL } from "../../shared/research-team";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";
import { fakeKernel, nodeId, signedHello, suffix, swarmId, token } from "../kernel-client/fake-kernel";

it("accepts the kernel comparator version spelling and rejects control characters", () => {
  const version = shadowReport.shape.window.shape.comparator_version;
  expect(version.parse("kernel-0.2.0/1")).toBe("kernel-0.2.0/1");
  expect(version.safeParse("kernel\u0000/1").success).toBe(false);
  expect(version.safeParse("kernel-0.2.0/1\n").success).toBe(false);
  expect(version.safeParse("x".repeat(65)).success).toBe(false);
});

it("applies the wire grammar to capture IDs and the comparison code cap", () => {
  const capture = shadowReport.shape.window.shape.captures.element;
  expect(capture.shape.run_id.parse("run / + a")).toBe("run / + a");
  expect(capture.shape.run_id.safeParse("run\t").success).toBe(false);
  const codes = shadowReport.shape.rows.element.shape.counts.shape.by_code;
  expect(codes.safeParse({ facts_missing: 1 }).success).toBe(true);
  expect(codes.safeParse({ "Facts-Missing": 1 }).success).toBe(false);
  expect(codes.safeParse(Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`code_${i}`, 1]))).success).toBe(false);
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

  it.each(["open committed", "open absent", "close committed", "close absent"] as const)(
    "reconciles a lost receipt by operation ID without a second mutation (%s)", async scenario => {
      const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-shadow-receipt-")));
      cleanup.push(() => rm(home, { recursive: true, force: true }));
      vi.stubEnv("PASEO_HOME", home);
      const fixture = await createServerFixture();
      cleanup.push(fixture.cleanup);
      cleanup.push(startShadowRuntime());
      const context = fixture.ctx, paseo = context.paseo;
      const runtime = shadowRuntime(paseo)!;
      const team = teamFixture();
      const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, context);
      const index = await runtime.control.initialize(paseo);
      const close = scenario.startsWith("close"), committed = scenario.endsWith("committed");
      const generation = randomUUID(), key = randomUUID();
      const windowId = `win_${suffix}`, observer = `obs_${suffix}`, openedAt = Date.now();
      const scope = { project_ref: fixture.projects[0]!.id, workspace_ref: "wks" };
      const initialWindow = { window_id: windowId, opened_at: openedAt, state: "open", policy_revision: 1, mode_revision: 1,
        control_revision: 1, baseline_trusted: true, control_rollback: false, comparator_version: "kernel-0.2.0/1",
        trust: { host: "mixed", members_sandboxed: false, operator_approved_baseline: true },
        captures: [], captures_truncated: false, observer, open_operation_id: "original open", scope };
      let remote: Record<string, unknown> | undefined = close ? initialWindow : undefined;
      const mutations: string[] = [];
      const fake = await fakeKernel({
        discovery: { versions: ["0.1", "0.2"] },
        hello(frame, peer) { peer.reply({ id: frame.id, result: signedHello(frame.params as never, { version: "0.2" }) }); },
        auth(frame, peer) { peer.reply({ id: frame.id, result: { principal: { kind: "operator", id: `op_${suffix}` }, scopes: [swarmId] } }); },
        request(frame, peer) {
          if (frame.method === "shadow.windows") {
            peer.reply({ id: frame.id, result: { windows: remote ? [remote] : [] } });
            return;
          }
          const { operation_id } = frame.params;
          const operation = close ? "shadow.window.close" : "shadow.window.open";
          expect(frame.method).toBe(operation);
          mutations.push(operation);
          if (!close) expect(frame.params.scope).toEqual(scope);
          if (committed) remote = close
            ? { ...initialWindow, state: "closed", closed_at: openedAt + 1, close_operation_id: operation_id }
            : { ...initialWindow, control_revision: frame.params.control_revision, open_operation_id: operation_id };
          peer.socket.destroy();
        },
      });
      await writeFile(join(runtime.control.paths.kernel, "discovery.json"), JSON.stringify(fake.discovery), { mode: 0o600 });
      await writeFile(join(runtime.control.paths.credentials, `operator.${generation}`), token, { mode: 0o600 });
      await runtime.control.update(paseo, index.revision, { id: key, action: "test" }, next => {
        next.credentials = { generation, nodeId, operator: `op_${suffix}`, observer };
        next.enrolments.push({ key, projectId: scope.project_ref, workspaceId: scope.workspace_ref, teamId: team.id,
          definition: applied.file.replace(`${fixture.root}/`, ""), mode: close ? "shadow" : "off", modeRevision: 1,
          placementRevision: 0, nodeId, kernelProjectId: `proj_${suffix}`, swarmId, baselineRevision: 1, baselineTrusted: true,
          baselineDigest: policyProjection(team).policyDigest, ...(close && { window: { id: windowId, openedAt, controlRevision: 1 } }) });
      });
      const continuation = "f".repeat(64);
      const approval = await prepareShadow({ action: { action: "mode", workspaceId: "wks", mode: close ? "off" : "shadow",
        host: "mixed", membersSandboxed: false }, commitment: createHash("sha256").update(continuation).digest("hex") }, context);
      await writeFile(join(runtime.control.paths.approvals, `${approval.operationId}.json`),
        `${approval.command.match(/'(\{"operationId".*?\})'/)![1]}\n`, { flag: "wx", mode: 0o600 });
      await expect(consumeShadow({ operationId: approval.operationId, continuation }, context)).resolves.toMatchObject({ outcome: "complete" });
      expect(runtime.control.enrolment(key)?.pendingWindow).toMatchObject({ operationId: approval.operationId, open: !close });
      await recoverShadow(runtime, paseo);
      expect(runtime.control.enrolment(key)?.pendingWindow).toBeUndefined();
      expect(runtime.control.enrolment(key)?.window?.id).toBe(committed !== close ? windowId : undefined);
      expect(mutations).toEqual([close ? "shadow.window.close" : "shadow.window.open"]);
    }, 25_000);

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
    team.concurrency = { perProvider: { test: 1 } };
    team.members.find(member => member.id === "coder-b")!.backup = { launch: { provider: "test", model: "alternative" } } as never;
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
    let unexpectedStageData = false;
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
          expect(frame.params.scope).toEqual({ project_ref: fixture.projects[0]!.id, workspace_ref: "wks" });
          result = { window_id: `win_${suffix}`, opened_at: Date.now() };
          window = { ...result, state: "open", policy_revision: 1, mode_revision: 1, control_revision: frame.params.control_revision,
            baseline_trusted: true, control_rollback: false, comparator_version: "kernel-0.2.0/1", trust: frame.params.trust, captures: [],
            captures_truncated: false, observer: frame.params.observer, open_operation_id: frame.params.operation_id, scope: frame.params.scope };
        }
        if (frame.method === "shadow.windows") result = { windows: window ? [window] : [] };
        if (frame.method === "shadow.report") result = { window, rows: [], gaps: [], gaps_truncated: false };
        if (frame.method === "shadow.stages") {
          const { attempt_id, operation, stage, classification, code, cursor } = frame.params;
          expect({ attempt_id, operation, stage, classification, code, cursor }).toEqual({ attempt_id: "test / attempt", operation: "drain",
            stage: "drain", classification: "incomplete", code: "facts_missing", cursor: "page_1" });
          result = { stages: [{ window_id: `win_${suffix}`, observation_id: "stage ref", attempt_id, operation, stage,
            observed_at: 10, recorded_at: 12, policy_revision: 1, native: { outcome: "allow" }, kernel: { outcome: "unavailable" },
            classification: { kind: "incomplete", missing: ["facts_missing"] }, comparator_version: "kernel-0.2.0/1",
            fact_high_water: 3, capture: { run_id: "capture / run", ordinal: 4 }, observer: `obs_${suffix}`,
            ...(unexpectedStageData && { data: { unexpected: true } }) }], next_cursor: "page_2" };
        }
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
    fixture.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!.status = "running";
    fixture.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!.status = "initializing";
    const status = await readResearch({ workspaceId: "wks" }, context);
    expect(status.concurrencyStatus?.providers).toEqual([
      { provider: "other", running: 0, queued: 0 }, { provider: "test", running: 1, queued: 0 },
    ]);
    type Evidence = { operation?: string; fact?: string; data: unknown; capture: { ordinal: number } };
    const observations = () => kernel.received.flatMap(peer => peer.frames).filter(frame => frame.method === "shadow.submit")
      .flatMap(frame => frame.params.observations as Evidence[]);
    await vi.waitFor(() => expect(observations().some(row => row.operation === "status")).toBe(true), { timeout: 5000 });
    const statusStage = observations().find(row => row.operation === "status")!;
    expect(statusStage.data).toMatchObject({ project_ref: fixture.projects[0]!.id, workspace_ref: "wks", provider_counts: [
      { provider: "other", running: 0, queued: 0 }, { provider: "test", running: 1, queued: 0, cap: 1 },
    ] });
    expect(observations().filter(row => row.fact === "occupancy" && row.capture.ordinal < statusStage.capture.ordinal).map(row => row.data))
      .toEqual(expect.arrayContaining([expect.objectContaining({ member_id: "lead", state: "running" }),
        expect.objectContaining({ member_id: "coder-a", state: "initializing" })]));
    // The kernel does not know the backup launch, so the provider counts of this status cannot be compared.
    const runtimePath = join(fixture.root, ".agents/.runtime/paseo-agent-swarm", `${team.id}.json`), savedRuntime = await readFile(runtimePath, "utf8");
    const onBackup = JSON.parse(savedRuntime) as { members: { id: string; onBackup?: object }[] };
    onBackup.members.find(member => member.id === "coder-b")!.onBackup = { since: new Date().toISOString() };
    await writeFile(runtimePath, JSON.stringify(onBackup));
    await readResearch({ workspaceId: "wks" }, context);
    await vi.waitFor(() => expect(observations().filter(row => row.operation === "status")).toHaveLength(2), { timeout: 5000 });
    const { data: backupStatus } = observations().filter(row => row.operation === "status")[1]!;
    expect(backupStatus).toMatchObject({ unavailable: ["member_on_backup", "provider_counts"] });
    expect(backupStatus).not.toHaveProperty("provider_counts");
    // Reset starts the backup again, and Shadow hears of the provider that really runs.
    const { agentId: resetId } = await resetResearchMember({ workspaceId: "wks", memberId: "coder-b" }, context);
    await vi.waitFor(() => expect(observations().filter(row => row.fact === "session_bound").map(row => row.data))
      .toContainEqual(expect.objectContaining({ member_id: "coder-b", agent_ref: resetId, provider: "test" })), { timeout: 5000 });
    await writeFile(runtimePath, savedRuntime);
    fixture.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!.status = "idle";
    fixture.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!.status = "idle";
    const view = await approve({ action: "diagnostics", workspaceId: "wks" }, 7);
    const grant = { workspaceId: "wks", continuation: view.input.continuation };
    const stageQuery = shadowStagesRpc.input.parse({ ...grant, windowId: `win_${suffix}`, operation: "drain", stage: "drain",
      classification: "incomplete", attempt_id: "test / attempt", code: "facts_missing", cursor: "page_1" });
    await expect(shadowDiagnostics(grant, context)).rejects.toThrow("approval");
    await expect(shadowStages(stageQuery, context)).rejects.toThrow("approval");
    const approved = await view.execute();
    expect(approved.viewExpiresAt! - Date.now()).toBeLessThanOrEqual(900_000);
    await expect(shadowDiagnostics({ ...grant, workspaceId: "unrelated" }, context)).rejects.toThrow("approval");
    const diagnostics = await shadowDiagnostics(grant, context);
    await expect(shadowStages(stageQuery, context)).resolves.toMatchObject({ stages: [{ attempt_id: "test / attempt" }], next_cursor: "page_2" });
    unexpectedStageData = true;
    await expect(shadowStages(stageQuery, context)).rejects.toThrow("data");
    expect(diagnostics.report?.window.baseline_trusted).toBe(true);
    expect(JSON.stringify(diagnostics)).not.toContain(token);
    expect(JSON.stringify(diagnostics)).not.toContain(observerToken);
    operatorToken = Buffer.alloc(32, 0x77).toString("base64url");
    await writeFile(operatorFile, `${operatorToken}\n`, { mode: 0o600 });
    await (await approve({ action: "credentials" }, 10)).execute();
    await expect(shadowDiagnostics(grant, context)).rejects.toThrow("approval");
    await expect(shadowStages(stageQuery, context)).rejects.toThrow("approval");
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
