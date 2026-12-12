import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTeamSendMessageTool, registerConcurrencyHooks, setTeamConcurrency, withMessagingStopped } from "../../server/team-messenger";
import { ensureTeamStorage } from "../../server/team-environment";
import { applyResearch } from "../../server/research-team";
import { shadowRuntime, startShadowRuntime } from "../../server/shadow/runtime";
import { messageOutboxStore } from "../../server/generated-layer";
import { teamFeedFile } from "../../shared/team-storage";
import { MEMBER_LABEL } from "../../shared/research-team";
import { fakeKernel, nodeId, signedHello, suffix, swarmId, token } from "../kernel-client/fake-kernel";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";

vi.mock("node:crypto", async importOriginal => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});

type Fault = "off" | "unregistered" | "healthy" | "absent" | "slow" | "pending" | "refusing" | "version" | "overflow";

describe.skipIf(process.platform !== "linux")("native delivery with 0.2 shadow observations", () => {
  const cleanup: Array<() => void | Promise<void>> = [];
  const now = 1_800_000_000_000;
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(now); });
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
    vi.useRealTimers();
    vi.mocked(randomUUID).mockRestore();
    vi.unstubAllEnvs();
  });

  async function setup(fault: Fault, capped: boolean) {
    vi.setSystemTime(now);
    const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-shadow-fixture-")));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    vi.stubEnv("PASEO_HOME", home);
    const fixture = await createServerFixture();
    cleanup.push(fixture.cleanup);
    const team = teamFixture();
    const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, fixture.ctx);
    const notifications = vi.fn();
    if (capped) {
      cleanup.push(registerConcurrencyHooks({ addHook() {}, notifications: { send: notifications } } as never));
      await setTeamConcurrency({ workspaceId: applied.workspaceId, policy: { perProvider: { test: 1 } } }, fixture.ctx);
      fixture.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-b")!.status = "running";
    }
    const system = startShadowRuntime();
    cleanup.push(system);
    const { paseo } = fixture.ctx;
    const shadow = shadowRuntime(paseo)!;
    const scope = { projectId: fixture.projects[0].id, workspaceId: applied.workspaceId, teamId: team.id };
    const observerConnect = vi.spyOn(shadow.kernel, "observer");
    const projectRoot = fixture.root;
    const tool = createTeamSendMessageTool({ ...scope, projectRoot, paseo, projectName: "Demo", senderMemberId: "lead",
      senderAgentId: applied.orchestratorAgentId, ensureStorage: ensureTeamStorage });
    await shadow.control.refresh(paseo);
    const fake = await fakeKernel({
      discovery: { versions: ["0.1", "0.2"] }, listen: fault !== "absent",
      hello(frame, connection) {
        connection.reply({ id: frame.id, result: signedHello(frame.params as never, { version: fault === "version" ? "0.1" : "0.2" }) });
      },
      auth(frame, connection) {
        connection.reply({ id: frame.id, result: { principal: { kind: "observer", id: `obs_${suffix}`, operator: `op_${suffix}` }, scopes: [swarmId] } });
      },
      request(frame, connection) {
        if (fault === "pending" || fault === "overflow") return;
        const respond = () => {
          if (frame.method !== "shadow.submit") connection.reply({ id: frame.id, result: {} });
          else if (fault === "refusing") connection.reply({ id: frame.id, error: { code: "forbidden", message: "refused" } });
          else connection.reply({ id: frame.id, result: { results: (frame.params.observations as { observation_id: string }[])
            .map(row => ({ observation_id: row.observation_id, status: "recorded" })) } });
        };
        if (fault === "slow") setTimeout(respond, 500); else respond();
      },
    });
    if (fault !== "unregistered") {
      const index = await shadow.control.initialize(paseo);
      const generation = randomUUID(), key = randomUUID();
      const paths = shadow.control.paths;
      await writeFile(join(paths.kernel, "discovery.json"), JSON.stringify(fake.discovery), { mode: 0o600 });
      await writeFile(join(paths.credentials, `observer.${generation}`), `${token}\n`, { mode: 0o600 });
      await shadow.control.update(paseo, index.revision, { id: randomUUID(), action: "test" }, next => {
        next.credentials = { generation, nodeId, operator: `op_${suffix}`, observer: `obs_${suffix}` };
        next.enrolments.push({ ...scope, key, definition: ".agents/team.yaml", mode: fault === "off" ? "off" : "shadow", modeRevision: 1,
          placementRevision: 1, nodeId, kernelProjectId: `proj_${suffix}`, swarmId,
          baselineRevision: 1, baselineTrusted: true, window: { id: `win_${suffix}`, openedAt: now, controlRevision: 1 } });
      });
      if (fault === "overflow") {
        const offer = shadow.observer.attempt(scope, "feed")!;
        for (let n = 0; n < 130; n++) offer("outcome", "allow", { source: "available", rows: n });
        expect(shadow.observer.counters(key).swarm_queue_count).toBeGreaterThan(0);
      }
    }
    const nativeUuid = await vi.importActual<typeof import("node:crypto")>("node:crypto");
    vi.mocked(randomUUID).mockImplementation(() => new Error().stack?.includes("server/team-messenger.ts") ?
      "b54f9dee-e15d-4721-9d9c-f4f8ed946bbc" : nativeUuid.randomUUID());
    const agent = { id: applied.orchestratorAgentId, workspaceId: applied.workspaceId } as never;
    const createsBefore = fixture.creates.length;
    const result = await tool.execute({ toMemberId: "coder-a", threadId: "native-equivalence", summary: "Fixture summary", body: "Never in shadow" }, { agent } as never);
    const ledger = await readFile(join(projectRoot, teamFeedFile(team.id)), "utf8");
    const outbox = await messageOutboxStore(projectRoot, scope.projectId, scope.teamId, scope.workspaceId);
    const queue = outbox && await readFile(join(outbox.home, outbox.file), "utf8").catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (fault === "off" || fault === "unregistered") {
      expect(observerConnect).not.toHaveBeenCalled();
      expect(fake.received).toEqual([]);
      if (fault === "unregistered") expect(await readdir(home)).not.toContain("swarm-kernel");
    } else if (fault === "healthy") {
      const observations = () => fake.received.flatMap(peer => peer.frames).filter(frame => frame.method === "shadow.submit")
        .flatMap(frame => frame.params.observations as { operation: string; stage: string; attempt_id: string }[]);
      const operation = capped ? "capped_send" : "direct_send";
      await vi.waitFor(() => expect(observations().some(item => item.operation === operation && item.stage === "outcome")).toBe(true), { timeout: 5_000 });
      const stages = observations().filter(item => item.operation === operation);
      expect(stages.map(item => item.stage)).toEqual(capped ? ["submit", "enqueue", "outcome"] : ["submit", "handoff", "outcome"]);
      expect(new Set(stages.map(item => item.attempt_id)).size).toBe(1);
      expect(JSON.stringify(observations())).not.toContain("Never in shadow");
      expect(JSON.stringify(observations())).not.toContain("Fixture summary");
    }
    // Dispose this fixture before starting another daemon in the same process.
    await system();
    if (capped) {
      cleanup.at(-2)!();
      // Removing the hooks stops the timer, but not a drain that already started. It still writes below PASEO_HOME.
      await withMessagingStopped({ ...scope, root: await realpath(projectRoot) }, async () => {});
    }
    vi.mocked(randomUUID).mockRestore();
    return { result, ledger, queue, sends: fixture.sends, creates: fixture.creates.slice(createsBefore), notifications: notifications.mock.calls };
  }

  it.each([false, true])("preserves direct or capped delivery under observer faults (capped %s)", async capped => {
    const off = await setup("off", capped);
    for (const fault of ["unregistered", "healthy", "absent", "slow", "pending", "refusing", "version", "overflow"] as const) {
      const result = await setup(fault, capped);
      expect(result, fault).toEqual(off);
    }
  }, 45_000);
});
