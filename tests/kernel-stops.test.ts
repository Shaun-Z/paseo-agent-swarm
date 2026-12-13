import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError } from "../server/kernel-client";
import { GENERATED_LABEL } from "../server/generated-layer";
import { EffectsBlocked } from "../server/primary/attachment";
import type { SwitchedSwarm } from "../server/primary/switched";
import { applyResearch } from "../server/research-team";
import { ControlStore } from "../server/shadow/control-store";
import { shadowPaths } from "../server/shadow/paths";
import { createSpawnMemberTool, createTerminateMemberTool, removeGeneratedMember, stopGenerated } from "../server/swarm-spawn";
import { MEMBER_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";
import { nodeId, suffix, swarmId } from "./kernel-client/fake-kernel";

async function tree(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
    const path = join(entry.parentPath, entry.name);
    return [relative(root, path), await readFile(path, "utf8")] as const;
  })).then(files => files.sort(([a], [b]) => a.localeCompare(b))));
}

describe.skipIf(process.platform !== "linux")("Remove, terminate and Stop All of a swarm under kernel control", { timeout: 30_000 }, () => {
  async function setup() {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-kernel-stops-")));
    vi.stubEnv("PASEO_HOME", home);
    const f = await createServerFixture();
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await f.cleanup();
      await rm(home, { recursive: true, force: true });
    });
    f.setProvidersSnapshot({ entries: [
      { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }, { id: "ask" }], models: [{ id: "m", label: "M", isSelectable: true,
        thinkingOptions: [{ id: "high", label: "High" }] }, { id: "alternative", label: "Alternative", isSelectable: true }] },
      { provider: "other", enabled: true, status: "ready", modes: [], models: [{ id: "m", label: "M", isSelectable: true }] },
      { provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }] },
    ] });
    const team = teamFixture();
    team.roles[0]!.grants = [{ capability: "swarm.spawn" }, { capability: "team.message", scope: "*" }];
    const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    const session = (memberId: string) => f.agents.find(agent => agent.labels[MEMBER_LABEL] === memberId)!;
    const swarm = {
      stop: vi.fn(async (_request: object): Promise<object> => ({ terminated: [{ member_id: "helper", generation: 1, reason: "stop_all" }], running: [] })),
      terminate: vi.fn(async (..._ids: string[]): Promise<object[]> => [{ member_id: "helper" }]),
    };
    const kernel = { switched: vi.fn(async () => swarm as never as SwitchedSwarm | undefined) };
    const call = (create: typeof createTerminateMemberTool | typeof createSpawnMemberTool, memberId: string, input: object, agentId = session(memberId).id) =>
      create({ projectRoot: f.root, workspaceId: "wks", teamId: team.id, senderMemberId: memberId, senderAgentId: session(memberId).id,
        paseo: f.ctx.paseo, kernel } as never).execute(input as never, { agent: { id: agentId, workspaceId: "wks" } } as never);
    const spawned = await call(createSpawnMemberTool, "lead", { memberId: "helper",
      role: { id: "helper-role", name: "Helper", promptBody: "Help.", grants: [] }, launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" } });
    if (spawned.isError) throw new Error(spawned.text);
    const store = new ControlStore(shadowPaths(home)!);
    await store.initialize(f.ctx.paseo);
    const protect = async () => {
      const snapshot = await store.refresh(f.ctx.paseo);
      if (snapshot.state !== "ready") throw new Error("Fixture control unavailable.");
      await store.update(f.ctx.paseo, snapshot.index.revision, { id: randomUUID(), action: "test" }, index => {
        index.enrolments.push({ key: randomUUID(), projectId: "prj_1", workspaceId: "wks", teamId: team.id, definition: relative(f.root, applied.file),
          placementRevision: 1, mode: "shadow", modeRevision: 1, nodeId, kernelProjectId: `proj_${suffix}`, swarmId, baselineRevision: 1,
          baselineTrusted: true, primaryFence: true });
      });
    };
    const effects = async () => structuredClone({ files: await tree(f.root), home: await tree(home), agents: f.agents, sends: f.sends, reloads: f.reloads });
    return { f, swarm, kernel, session, protect, effects,
      stop: () => stopGenerated({ workspaceId: "wks" }, f.ctx, kernel),
      remove: (memberId = "helper") => removeGeneratedMember({ workspaceId: "wks", memberId }, f.ctx, kernel),
      end: (by = "lead", memberId = "helper", agentId?: string) => call(createTerminateMemberTool, by, { memberId }, agentId) };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  it.each([
    ["Stop All", (x: Setup) => x.stop(), { terminated: ["helper"], failed: [] }],
    ["Remove", (x: Setup) => x.remove(), { memberId: "helper" }],
    ["the agent tool", (x: Setup) => x.end(), { structuredContent: { status: "terminated", memberId: "helper" } }],
  ] as const)("%s stays native for a swarm that is not protected", async (_name, run, result) => {
    const x = await setup();
    const answer = await run(x);
    expect(answer).toMatchObject(result);
    expect(answer).not.toHaveProperty("kernel");
    expect(x.session("helper").archivedAt).toBeTruthy();
    expect(x.kernel.switched).not.toHaveBeenCalled();
  });

  it("ends members only in the kernel, and lists sessions that are not archived yet", async () => {
    const x = await setup();
    await x.protect();
    const before = await x.effects();
    const agentId = x.session("helper").id;
    const running = [{ memberId: "helper", agentId, replayKey: "key", intentId: "int", state: "pending" }];
    x.swarm.stop.mockResolvedValue({ terminated: [{ member_id: "helper" }], running });
    const kernel = { state: "stopped", sessions: [{ memberId: "helper", agentId }] };
    await expect(x.stop()).resolves.toEqual({ terminated: ["helper"], failed: [], kernel });
    await expect(x.remove()).resolves.toEqual({ memberId: "helper", kernel });
    expect(x.swarm.stop.mock.calls).toEqual([[{ scope: "stop_all" }], [{ scope: "remove", memberId: "helper" }]]);
    expect((await x.end()).structuredContent).toEqual({ status: "terminated", memberId: "helper" });
    expect(x.swarm.terminate).toHaveBeenCalledExactlyOnceWith("lead", x.session("lead").id, "helper");
    expect(await x.effects()).toEqual(before);

    // The user archived the session by hand, so nothing is left to do.
    x.session("helper").archivedAt = "now";
    await expect(x.stop()).resolves.toMatchObject({ kernel: { state: "stopped", sessions: [] } });
  });

  it.each([["outcome_unknown", "unknown"], ["kernel_unavailable", "unavailable"]] as const)(
    "lists the sessions and never falls back to Paseo after %s", async (reason, state) => {
      const x = await setup();
      await x.protect();
      const before = await x.effects();
      x.swarm.stop.mockRejectedValue(new EffectsBlocked(reason));
      const kernel = { state, sessions: [{ memberId: "helper", agentId: x.session("helper").id }] };
      await expect(x.stop()).resolves.toEqual({ terminated: [], failed: [], kernel });
      await expect(x.remove()).resolves.toEqual({ memberId: "helper", kernel });
      expect(await x.effects()).toEqual(before);
    });

  it("lists the sessions when the host's records cannot find the kernel", async () => {
    const x = await setup();
    await x.protect();
    const before = await x.effects();
    x.kernel.switched.mockRejectedValue(new Error("fixture"));
    await expect(x.stop()).resolves.toMatchObject({ terminated: [], kernel: { state: "unavailable", sessions: [{ memberId: "helper" }] } });
    expect(await x.end()).toMatchObject({ isError: true, text: expect.stringMatching(/managed by the swarm kernel.*Nothing was changed/) });
    expect(await x.effects()).toEqual(before);
  });

  it("says so when Paseo cannot list the sessions", async () => {
    const x = await setup();
    await x.protect();
    x.swarm.stop.mockRejectedValue(new EffectsBlocked("outcome_unknown"));
    const paseo = { ...x.f.ctx.paseo, agents: { ...x.f.ctx.paseo.agents, list: async () => { throw new Error("fixture"); } } };
    await expect(stopGenerated({ workspaceId: "wks" }, { ...x.f.ctx, paseo } as never, x.kernel)).resolves.toEqual(
      { terminated: [], failed: [], kernel: { state: "unknown", sessions: [], unlisted: true } });
  });

  it("does not list a promoted session, whose member is configured now", async () => {
    const x = await setup();
    await x.protect();
    x.session("coder-a").labels[GENERATED_LABEL] = "promoted";
    x.swarm.stop.mockRejectedValue(new EffectsBlocked("kernel_unavailable"));
    expect((await x.stop()).kernel?.sessions.map(item => item.memberId)).toEqual(["helper"]);
  });

  it("makes every native check of the calling agent before it asks the kernel", async () => {
    const x = await setup();
    await x.protect();
    const before = await x.effects();
    for (const [by, memberId, agentId] of [["lead", "lead"], ["lead", "coder-a"], ["lead", "stranger"], ["coder-a", "helper"], ["helper", "helper"],
      ["lead", "helper", x.session("coder-a").id]] as const) {
      expect(await x.end(by, memberId, agentId), `${by} ends ${memberId}`).toMatchObject({ isError: true });
    }
    expect(x.swarm.terminate).not.toHaveBeenCalled();
    expect(await x.effects()).toEqual(before);
  });

  it("answers an agent with switch_in_progress while a switch is open", async () => {
    const x = await setup();
    await x.protect();
    const before = await x.effects();
    x.kernel.switched.mockResolvedValue(undefined);
    expect(await x.end()).toMatchObject({ isError: true, text: expect.stringContaining("switch_in_progress") });
    await expect(x.stop()).rejects.toMatchObject({ reason: "primary_fence" });
    await expect(x.remove()).rejects.toMatchObject({ reason: "primary_fence" });
    expect(await x.effects()).toEqual(before);
  });

  it.each([
    [new KernelClientError("conflict", "x", { reason: "transition_in_progress" }), /switch_in_progress/],
    [new KernelClientError("forbidden", "x", { reason: "not_ancestor" }), /Only the Orchestrator or an ancestor/],
    [new EffectsBlocked("sender_changed"), /does not know this session.*Nothing was ended/],
    [new EffectsBlocked("kernel_unavailable"), /cannot be reached.*Nothing was ended/],
    [new EffectsBlocked("stop_request_damaged"), /cannot save this request, so it was not sent/],
    [new Error("fixture"), /may have ended or not/],
    [new EffectsBlocked("outcome_unknown"), /may have ended or not.*again with the same member/],
  ])("explains %s to the agent and changes nothing", async (error, text) => {
    const x = await setup();
    await x.protect();
    const before = await x.effects();
    x.swarm.terminate.mockRejectedValue(error);
    expect(await x.end()).toMatchObject({ isError: true, text: expect.stringMatching(text) });
    expect(await x.effects()).toEqual(before);
  });

  it("calls a member that has already ended already terminated", async () => {
    const x = await setup();
    await x.protect();
    x.swarm.terminate.mockRejectedValue(new KernelClientError("not_found", "x"));
    expect((await x.end()).structuredContent).toEqual({ status: "already terminated", memberId: "helper" });
  });
});
