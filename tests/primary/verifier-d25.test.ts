import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError, type KernelV03Params } from "../../server/kernel-client";
import { terminateThroughKernel, stopThroughKernel } from "../../server/kernel-stops";
import { EffectsBlocked } from "../../server/primary/attachment";
import { contentDigest } from "../../server/primary/content-bundles";
import { saveDefinitionCopy } from "../../server/primary/definition-copies";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore, type FencePlan, type FenceRevisions } from "../../server/primary/fence-store";
import { hostClock, settlementManifestDigest } from "../../server/primary/settlement";
import { StopClicks, type StopClick } from "../../server/primary/stop-click";
import { StopRequests } from "../../server/primary/stop-requests";
import { stopDuringSwitch } from "../../server/primary/switch-stop";
import { SwitchedSwarm, type SwitchedSwarms } from "../../server/primary/switched";
import { PrimaryTransition, transitionCommitPlanDigest } from "../../server/primary/transition";
import { applyResearch } from "../../server/research-team";
import { ControlStore } from "../../server/shadow/control-store";
import { shadowPaths } from "../../server/shadow/paths";
import { createSpawnMemberTool, runSavedStop } from "../../server/swarm-spawn";
import { MEMBER_LABEL, TEAM_LABEL } from "../../shared/research-team";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";
import { nodeId, suffix, swarmId } from "../kernel-client/fake-kernel";
import { defaultSpawnPolicy, enrolmentFixture, fixtureDefinition } from "./enrolment-fixture";

const digest = contentDigest("verifier-d25");
const emptyManifest = settlementManifestDigest([]);
const placement = { project_ref: "project", workspace_ref: "workspace" };
const operationId = "op_" + suffix;
const transitionId = "trn_" + suffix;

describe("D2-5 specification verification", { timeout: 30_000 }, () => {
  it("never archives natively when a kernel stop returns outcome_unknown or kernel_unavailable", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "vd25-unanswered-")));
    vi.stubEnv("PASEO_HOME", home);
    const f = await createServerFixture();
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await f.cleanup();
      await rm(home, { recursive: true, force: true });
    });
    f.setProvidersSnapshot({ entries: [
      { provider: "test", enabled: true, status: "ready", modes: [{ id: "ask" }], models: [{ id: "m", label: "M", isSelectable: true }] },
      { provider: "other", enabled: true, status: "ready", modes: [], models: [{ id: "m", label: "M", isSelectable: true }] },
      { provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }] },
    ] });
    const team = teamFixture();
    team.roles[0]!.grants = [{ capability: "swarm.spawn" }, { capability: "team.message", scope: "*" }];
    const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    const leadAgent = f.agents.find(a => a.labels[MEMBER_LABEL] === "lead")!;
    const spawned = await createSpawnMemberTool({
      projectRoot: f.root, workspaceId: "wks", teamId: team.id, senderMemberId: "lead", senderAgentId: leadAgent.id, paseo: f.ctx.paseo,
    } as never).execute({
      memberId: "helper", role: { id: "r-helper", name: "Helper", promptBody: "Go.", grants: [] },
      launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" },
    } as never, { agent: { id: leadAgent.id, workspaceId: "wks" } } as never);
    if (spawned.isError) throw new Error(JSON.stringify(spawned));
    const gen = f.agents.find(a => a.labels[MEMBER_LABEL] === "helper")!;
    const paths = shadowPaths(home)!;
    const store = new ControlStore(paths);
    const index = await store.initialize(f.ctx.paseo);
    await store.update(f.ctx.paseo, index.revision, { id: randomUUID(), action: "fixture" }, next => {
      next.enrolments.push({
        key: randomUUID(), projectId: "prj_1", workspaceId: "wks", teamId: team.id,
        definition: relative(f.root, applied.file), placementRevision: 1, mode: "shadow",
        modeRevision: 2, nodeId, kernelProjectId: "proj_" + suffix, swarmId, baselineRevision: 0,
        baselineTrusted: true, primaryFence: true,
      });
    });
    const archiveSpy = vi.fn(async () => ({ archivedAt: new Date().toISOString() }));
    const origRef = f.ctx.paseo.agents.ref.bind(f.ctx.paseo.agents);
    f.ctx.paseo.agents.ref = (id => ({ ...origRef(id), archive: archiveSpy })) as typeof f.ctx.paseo.agents.ref;

    for (const [reason, expectedState] of [["outcome_unknown", "unknown"], ["kernel_unavailable", "unavailable"]] as const) {
      const kernel = {
        switched: async () => ({ stop: async () => { throw new EffectsBlocked(reason); } }),
        stopWhileSwitching: async () => undefined,
      } as unknown as SwitchedSwarms;
      const result = await stopThroughKernel(kernel, f.ctx.paseo, "wks", { scope: "stop_all" });
      expect(result).toMatchObject({ terminated: [], kernel: { state: expectedState, sessions: [{ agentId: gen.id, memberId: "helper" }] } });
      expect(archiveSpy).not.toHaveBeenCalled();
    }
  });

  it("refuses agent scope one with zero kernel sends when the local stop-request record is damaged", async () => {
    const directory = await mkdtemp(join(tmpdir(), "vd25-corrupt-req-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const requests = new StopRequests({ directory });
    const req = { scope: "one" as const, memberId: "helper", actor: { session_id: "ses_" + suffix, epoch: 1 } };
    const opened = await requests.open(req);
    const files = (await import("node:fs/promises").then(m => m.readdir(directory))).filter(n => n.startsWith("stop-request-"));
    expect(files).toHaveLength(1);
    await writeFile(join(directory, files[0]!), "{damaged", "utf8");

    const terminateSpy = vi.fn(async () => ({
      terminated: [{ member_id: "helper", generation: 1, reason: "terminated" as const }],
      intents: [], lineage_revision: 2, policy_revision: 1,
    }));
    const swarm = new SwitchedSwarm(swarmId, nodeId, {
      reader: async () => ({
        request: async () => ({
          record: { authority: "kernel", placement: { project_ref: "project" } },
          members: [
            { member_id: "lead", state: "active", session: { session_id: "ses_" + suffix, epoch: 1 } },
            { member_id: "helper", state: "active" },
          ],
          as_of: { mode_revision: 1, policy_revision: 1, lineage_revision: 1, placement_revision: 1, driver_epoch: 1, read_at_ms: 77 },
          providers: [],
        }),
      }) as never,
      send: vi.fn() as never,
      terminate: terminateSpy,
      fence: { directory } as FenceStore,
      bindings: async () => new Map([["lead", { agentId: "agent-lead", provider: "test" }]]),
    });
    await expect(terminateThroughKernel(swarm, "lead", "agent-lead", "helper")).rejects.toThrow("cannot save this request, so it was not sent");
    expect(terminateSpy).not.toHaveBeenCalled();

    const allReq = { scope: "stop_all" as const };
    await requests.open(allReq);
    const allFiles = (await import("node:fs/promises").then(m => m.readdir(directory))).filter(n => n.startsWith("stop-request-") && n !== files[0]);
    expect(allFiles).toHaveLength(1);
    await writeFile(join(directory, allFiles[0]!), "{damaged", "utf8");
    const recovered = await requests.open(allReq);
    expect(recovered.first).toBe(true);
    expect(recovered.operationId).not.toBe(opened.operationId);
  });

  it("re-reads swarm.mode.get after a lost abort reply and releases fence + returns native when kernel aborted", async () => {
    const directory = await mkdtemp(join(tmpdir(), "vd25-abort-loss-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const local = {
      phase: "begun", mode: "shadow", revision: 2, revisions: { mode: 4 },
      plan: { operationId: "cutover", target: "kernel_primary", expected: { mode: 4 } },
      binding: { operatorId: "op" },
    };
    const mode: { record: Record<string, unknown>; last_transition?: object } = {
      record: { authority: "native", mode_revision: 4, transition: { operation_id: "cutover" } },
    };
    let getCount = 0;
    const connection = {
      kernelHome: "/kernel",
      signal: new AbortController().signal,
      session: { version: "0.3", nodeId, principal: { kind: "operator", id: "op" } },
      request: vi.fn(async (method: string) => {
        if (method === "swarm.mode.get") {
          getCount++;
          return structuredClone(mode);
        }
        return {};
      }),
    };
    const planner = {
      abort: vi.fn(async () => {
        delete mode.record.transition;
        throw new KernelClientError("request_timeout", "lost abort reply");
      }),
      cancel: vi.fn(async () => {}),
      takeOver: vi.fn(async () => ({ phase: "stable" })),
    };
    const clicks = new StopClicks({ directory }, () => {});
    const fence = { directory, scope: { swarmId, nodeId, kernelHome: "/kernel" }, inspect: async () => structuredClone(local) };

    const out = await stopDuringSwitch({
      fence, planner, clicks, connect: async () => connection, log: () => {}, limitMs: 200,
    } as never, { scope: "stop_all" });

    expect(out).toEqual({ state: "native" });
    expect(getCount).toBe(2);
    expect(planner.abort).toHaveBeenCalledTimes(1);
    expect(planner.cancel).toHaveBeenCalledTimes(1);
    expect(await clicks.read()).toMatchObject({ waitsFor: { kind: "switch", modeRevision: 4 } });
  });

  it("keeps a post-click member alive across saveTargets crash recovery and rejects stale hand-back click", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "vd25-q1b-")));
    vi.stubEnv("PASEO_HOME", home);
    const f = await createServerFixture();
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await f.cleanup();
      await rm(home, { recursive: true, force: true });
    });
    f.setProvidersSnapshot({ entries: [
      { provider: "test", enabled: true, status: "ready", modes: [{ id: "ask" }], models: [{ id: "m", label: "M", isSelectable: true }] },
      { provider: "other", enabled: true, status: "ready", modes: [], models: [{ id: "m", label: "M", isSelectable: true }] },
      { provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }] },
    ] });
    const team = teamFixture();
    team.roles[0]!.grants = [{ capability: "swarm.spawn" }, { capability: "team.message", scope: "*" }];
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    const leadAgent = f.agents.find(a => a.labels[MEMBER_LABEL] === "lead")!;
    const spawn = async (memberId: string) => {
      const res = await createSpawnMemberTool({
        projectRoot: f.root, workspaceId: "wks", teamId: team.id, senderMemberId: "lead", senderAgentId: leadAgent.id, paseo: f.ctx.paseo,
      } as never).execute({
        memberId, role: { id: "r-" + memberId, name: memberId, promptBody: "Go.", grants: [] },
        launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" },
      } as never, { agent: { id: leadAgent.id, workspaceId: "wks" } } as never);
      if (res.isError) throw new Error(JSON.stringify(res));
    };

    await spawn("before-click");
    await new Promise(r => setTimeout(r, 15));
    const clickDir = join(home, "clicks");
    await mkdir(clickDir, { recursive: true });
    const clicks = new StopClicks({ directory: clickDir }, () => {});
    const { click } = await clicks.save({ kind: "handback", handbackId: "hbk_1", modeRevision: 6 });
    await new Promise(r => setTimeout(r, 15));
    await spawn("after-click");

    const first = await runSavedStop(f.ctx.paseo, "wks", clicks, click);
    expect(first.terminated).toEqual(["before-click"]);
    const saved = await new StopClicks({ directory: clickDir }, () => {}).read();
    expect(saved?.targets?.map(t => t.memberId)).toEqual(["before-click"]);

    const second = await runSavedStop(f.ctx.paseo, "wks", new StopClicks({ directory: clickDir }, () => {}), saved!);
    expect(second.terminated).toEqual([]);
    const afterAgent = f.agents.find(a => a.labels[MEMBER_LABEL] === "after-click")!;
    expect(afterAgent.archivedAt).toBeNull();

    const outdated = await stopDuringSwitch({
      fence: { directory: clickDir, scope: { swarmId, nodeId, kernelHome: "/kernel" }, inspect: async () => ({ phase: "awaiting_receipt", mode: "kernel_primary", plan: { operationId: "back", target: "shadow", expected: { mode: 5 } } }) },
      planner: { abort: vi.fn(), cancel: vi.fn(), takeOver: vi.fn() },
      clicks: new StopClicks({ directory: clickDir }, () => {}),
      connect: async () => ({
        kernelHome: "/kernel", signal: new AbortController().signal,
        session: { version: "0.3", nodeId, principal: { kind: "operator", id: "op" } },
        request: async () => ({ record: { authority: "native", mode_revision: 7 } }),
      }),
      log: () => {}, limitMs: 100,
    } as never, { scope: "stop_all" }, { ...click, waitsFor: { kind: "handback", handbackId: "hbk_other", modeRevision: 6 } } as StopClick);
    expect(outdated).toEqual({ state: "outdated" });
  });

  it("matchesReceipt allows higher policy/lineage revisions on cutover only when policy digest matches saved definition copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "vd25-receipt-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const installation = randomUUID();
    const policyDigest = contentDigest(fixtureDefinition);
    const deadline = Date.now() + 60_000;
    const state = {
      authority: "native" as "native" | "kernel",
      begun: false,
      mode_revision: 1, policy_revision: 1, lineage_revision: 1, placement_revision: 1, driver_epoch: 1,
      committedPolicy: 1, committedLineage: 1, kernelDigest: policyDigest,
    };
    const { fakeKernel: fk, signedHello: sh } = await import("../kernel-client/fake-kernel");
    const { wireFixtures } = await import("../kernel-client/wire-v03-fixtures");
    const { wireV03 } = await import("../../server/kernel-client/wire-v03");
    const { FRAME_MAX, serializeObject } = await import("../../server/kernel-client/framing");
    let commitParamsDigest = policyDigest;
    const peer = await fk({
      discovery: { versions: ["0.3"] },
      hello: (frame, conn) => conn.reply({ id: frame.id, result: sh(frame.params as never, { version: "0.3" }) }),
      request: (frame, conn) => {
        const { method } = frame;
        let result: Record<string, unknown> = {};
        if (method === "swarm.mode.get") {
          const rec = {
            ...structuredClone(wireFixtures["swarm.mode.get"][1].record),
            authority: state.authority, native_mode: "shadow",
            mode_revision: state.mode_revision, placement_revision: state.placement_revision,
            driver_epoch: state.driver_epoch, worker_generation: 0,
            ...(state.authority === "native" && state.begun && {
              transition: {
                transition_id: transitionId, operation_id: operationId,
                from: "native", to: "kernel", phase: "fencing_in", started_at_ms: 1, drain_deadline_ms: deadline,
              },
            }),
          };
          if (!state.begun || state.authority !== "native") delete (rec as Record<string, unknown>).transition;
          result = {
            ...structuredClone(wireFixtures["swarm.mode.get"][1]),
            record: rec,
            policy_revision: state.policy_revision, lineage_revision: state.lineage_revision,
            ...(state.authority === "kernel" && {
              last_transition: {
                phase: "committed", operation_id: operationId, transition_id: transitionId,
                from: "native", to: "kernel", started_at_ms: 1, drain_deadline_ms: 1, committed_at_ms: 2,
              },
            }),
          };
        } else if (method === "policy.get") {
          const basePolicy = structuredClone(wireFixtures["policy.get"][1]);
          result = { ...basePolicy, policy: { ...basePolicy.policy, spawn_policy: defaultSpawnPolicy }, digest: state.kernelDigest, revision: state.policy_revision };
        } else if (method === "swarm.mode.begin") {
          state.begun = true;
          result = { ...structuredClone(wireFixtures["swarm.mode.begin"][1]), transition_id: transitionId, phase: "fencing_in", drain_deadline_ms: deadline, manifest_digest: emptyManifest, manifest_count: 0 };
        } else if (method === "swarm.mode.settle") {
          result = { ...structuredClone(wireFixtures["swarm.mode.settle"][1]), recorded: 0, duplicates: 0, total: 0 };
        } else if (method === "swarm.mode.commit") {
          commitParamsDigest = contentDigest(serializeObject({ method: "swarm.mode.commit", params: frame.params }, FRAME_MAX, true));
          state.authority = "kernel";
          state.mode_revision = 2; state.driver_epoch = 2; state.placement_revision = 2;
          state.committedPolicy = state.policy_revision; state.committedLineage = state.lineage_revision;
          result = {
            ...structuredClone(wireFixtures["swarm.mode.commit"][1]),
            mode_revision: 2, policy_revision: state.committedPolicy, lineage_revision: state.committedLineage,
            driver_epoch: 2, sessions: [], settled: [],
          };
        } else if (method === "operation.lookup") {
          const lookupMethod = (frame.params as { method?: string }).method;
          if (lookupMethod === "swarm.mode.commit" && state.authority === "kernel") {
            result = {
              status: "committed",
              params_digest: commitParamsDigest,
              result: {
                ...structuredClone(wireFixtures["swarm.mode.commit"][1]),
                mode_revision: 2, policy_revision: state.committedPolicy, lineage_revision: state.committedLineage,
                driver_epoch: 2, sessions: [], settled: [],
              },
            };
          } else {
            result = { status: "absent" };
          }
        }
        const check = wireV03[method as keyof typeof wireV03]?.result.safeParse(result);
        if (check && !check.success) throw new Error(`Invalid ${method}: ${check.error.message}`);
        conn.reply({ id: frame.id, result });
      },
    });
    const scope = { installation, swarmId, nodeId, projectRef: "project", kernelHome: peer.home };
    const enrolment = enrolmentFixture(scope, { mode: "off" });
    const live = (): FenceRevisions => ({ control: enrolment.revision(), mode: 1, driver: 1, worker: 0, placement: 1, policy: 1, lineage: 1 });
    const fence = new FenceStore(root, scope, enrolment.control);
    const planner = new PrimaryTransition(fence, new EffectGate(), () => true, enrolment.ports);
    await fence.initialize("off", live());
    const conn = await peer.client({ versions: ["0.3"], role: "operator" }).openV03();
    const sample = hostClock().sample();
    const commitParams = { operation_id: operationId, bindings: [] };
    const plan: FencePlan = {
      operationId, target: "kernel_primary", expected: live(), approvalExpiresAt: sample.wallMs + 60_000,
      paramsDigest: transitionCommitPlanDigest(commitParams), policyDigest, lineageDigest: digest, differencesDigest: digest, lastNativeSeq: 7,
    };
    const blocking = await planner.plan(conn, 1, plan, { closedAt: sample.wallMs, deadline: sample.wallMs + 60_000 });
    const beginParams: KernelV03Params<"swarm.mode.begin"> = {
      swarm_id: swarmId, operation_id: operationId, expected_mode_revision: 1, expected_policy_revision: 1,
      expected_lineage_revision: 1, expected_placement_revision: 1, expected_driver_epoch: 1, drain_timeout_ms: 60_000,
      host: { control_revision: 1, worker_ref: "f", barrier: { closed_at_ms: sample.wallMs, workers_quiesced: true } },
      to: "kernel", manifest_count: 0, manifest_digest: emptyManifest, drivers: [], import: [],
      parentless_generated: [], placement, confirmed_differences: [], resulting_policy_digest: policyDigest, last_native_seq: 7,
    };
    const begun = await planner.begin(conn, blocking.revision, beginParams);
    const settled = await planner.settleNative(conn, blocking.revision, begun, sample, [], { lookup: async () => ({ state: "unknown" }), execute: async () => ({ state: "unknown" }) }, () => true, digest);
    await saveDefinitionCopy(fence, { revision: 1, file: ".agents/swarms/fixture.yaml", origin: { kind: "cutover", operationId } }, fixtureDefinition);
    const committed = await planner.commit(conn, settled.revision, { ...commitParams, transition_id: transitionId });
    if (committed.state !== "reconciling") throw new Error(`Expected reconciling, got ${JSON.stringify(committed)}`);

    // 1) Higher policy_revision + lineage_revision (e.g. Stop All before finish) with SAME saved definition copy digest: succeeds.
    state.policy_revision = 2; state.lineage_revision = 2;
    await expect(planner.recover(conn)).resolves.toMatchObject({ state: "reconciling" });

    // 2) Changed policy.get digest (does not match saved definition copy): refused with policy_changed.
    state.kernelDigest = "sha256:" + "f".repeat(64);
    await expect(planner.recover(conn)).resolves.toMatchObject({ state: "blocked", reason: "policy_changed" });

    // 3) Lower policy_revision than committed (even when >= expected.policy): refused with conflict.
    state.kernelDigest = policyDigest;
    state.policy_revision = 0;
    await expect(planner.recover(conn)).resolves.toMatchObject({ state: "blocked", reason: "conflict" });

    // 4) Take-over without a saved receipt checks policy.get digest against saved definition copy,
    // and records committed policy_revision = 2 (> expected.policy = 1) so dropping to 1 is still refused as conflict.
    const root2 = await mkdtemp(join(tmpdir(), "vd25-takeover-"));
    onTestFinished(() => rm(root2, { recursive: true, force: true }));
    state.authority = "native"; state.begun = false;
    state.mode_revision = 1; state.policy_revision = 1; state.lineage_revision = 1; state.placement_revision = 1; state.driver_epoch = 1;
    state.kernelDigest = policyDigest;
    const scope2 = { installation, swarmId, nodeId, projectRef: "project", kernelHome: peer.home };
    const enrolment2 = enrolmentFixture(scope2, { mode: "off" });
    const fence2 = new FenceStore(root2, scope2, enrolment2.control);
    const planner2 = new PrimaryTransition(fence2, new EffectGate(), () => true, enrolment2.ports);
    await fence2.initialize("off", { control: 1, mode: 1, driver: 1, worker: 0, placement: 1, policy: 1, lineage: 1 });
    const b2 = await planner2.plan(conn, 1, plan, { closedAt: sample.wallMs, deadline: sample.wallMs + 60_000 });
    const beg2 = await planner2.begin(conn, b2.revision, beginParams);
    const set2 = await planner2.settleNative(conn, b2.revision, beg2, sample, [], { lookup: async () => ({ state: "unknown" }), execute: async () => ({ state: "unknown" }) }, () => true, digest);
    await saveDefinitionCopy(fence2, { revision: 1, file: ".agents/swarms/fixture.yaml", origin: { kind: "cutover", operationId } }, fixtureDefinition);
    const aw2 = await fence2.advance(set2.revision, {
      phase: "awaiting_receipt",
      commitRequest: { transitionId, paramsDigest: contentDigest(serializeObject({ method: "swarm.mode.commit", params: { ...commitParams, transition_id: transitionId } }, FRAME_MAX, true)) },
    });
    state.authority = "kernel"; state.mode_revision = 2; state.driver_epoch = 2; state.placement_revision = 2;
    state.committedPolicy = 2; state.policy_revision = 2; state.committedLineage = 1;
    state.kernelDigest = "sha256:" + "e".repeat(64);
    await expect(fence2.adoptCommitted(aw2.revision, conn)).rejects.toMatchObject({ reason: "policy_changed" });
    state.kernelDigest = policyDigest;
    await expect(fence2.adoptCommitted(aw2.revision, conn)).resolves.toMatchObject({ phase: "reconciling" });
    state.policy_revision = 1;
    await expect(planner2.recover(conn)).resolves.toMatchObject({ state: "blocked", reason: "conflict" });
  });
});
