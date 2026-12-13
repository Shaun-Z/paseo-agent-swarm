import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { KernelClientError } from "../server/kernel-client";
import { GENERATED_LABEL } from "../server/generated-layer";
import { EffectsBlocked } from "../server/primary/attachment";
import { PrimaryUnavailable } from "../server/primary/runtime";
import { StopClicks } from "../server/primary/stop-click";
import type { SwitchedSwarm, SwitchStopAnswer } from "../server/primary/switched";
import { applyResearch } from "../server/research-team";
import { ControlStore } from "../server/shadow/control-store";
import { shadowPaths } from "../server/shadow/paths";
import { createSpawnMemberTool, createTerminateMemberTool, removeGeneratedMember, runSavedStop, setSpawnPolicy, stopGenerated } from "../server/swarm-spawn";
import { MEMBER_LABEL } from "../shared/research-team";
import { SpawnPolicySchema } from "../shared/spawn-policy";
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
    const kernel = { switched: vi.fn(async () => swarm as never as SwitchedSwarm | undefined),
      stopWhileSwitching: vi.fn(async (..._args: unknown[]): Promise<SwitchStopAnswer | undefined> => undefined), stopPending: vi.fn(async () => false), unsavedMessages: async () => undefined, opened: vi.fn(async () => {}) };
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
    const spawn = (memberId: string) => call(createSpawnMemberTool, "lead", { memberId,
      role: { id: `${memberId}-role`, name: "Helper", promptBody: "Help.", grants: [] }, launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" } });
    return { f, swarm, kernel, session, protect, effects, spawn, definition: applied.file,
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
    // Paseo serves the Swarm by the runtime's record, but the native path checks again and refuses.
    await expect(x.stop()).rejects.toMatchObject({ reason: "primary_fence" });
    await expect(x.remove()).rejects.toMatchObject({ reason: "primary_fence" });
    expect(await x.effects()).toEqual(before);
  });

  const helper = (x: Setup) => ({ memberId: "helper", agentId: x.session("helper").id });
  it.each([
    [{ state: "after_switch", unsaved: true }, { terminated: [], failed: [] }, { state: "after_switch", unsaved: true }],
    [{ state: "after_handback" }, { terminated: [], failed: [] }, { state: "after_handback" }],
    [{ state: "switch_cancelled", terminated: ["other"], failed: ["helper"] }, { terminated: ["other"], failed: ["helper"] }, { state: "switch_cancelled" }],
    [{ state: "stopped", result: { terminated: [{ member_id: "helper" }] }, sessionsEnd: "switch" }, { terminated: ["helper"], failed: [] },
      { state: "stopped", sessionsEnd: "switch" }],
  ] as const)("answers Stop All during a switch with $state and the sessions", async (answer, result, kernel) => {
    const x = await setup();
    await x.protect();
    const before = await x.effects();
    x.kernel.switched.mockResolvedValue(undefined);
    x.kernel.stopWhileSwitching.mockResolvedValue(answer as never);
    await expect(x.stop()).resolves.toEqual({ ...result, kernel: { ...kernel, sessions: [helper(x)] } });
    expect(await x.effects()).toEqual(before);
  });

  it("names the session when a member cannot be removed during a switch", async () => {
    const x = await setup();
    await x.protect();
    x.kernel.switched.mockResolvedValue(undefined);
    x.kernel.stopWhileSwitching.mockResolvedValue({ state: "switching" });
    await expect(x.remove()).resolves.toEqual({ memberId: "helper", kernel: { state: "switching", sessions: [helper(x)] } });
    x.kernel.stopWhileSwitching.mockRejectedValue(new PrimaryUnavailable("kernel_unavailable"));
    await expect(x.remove()).resolves.toEqual({ memberId: "helper", kernel: { state: "unavailable", sessions: [helper(x)] } });
  });

  it.each(["handback_unfinished", "switch_in_progress", "not_kernel_primary"])("continues in the open hand-back after %s", async reason => {
    const x = await setup();
    await x.protect();
    x.swarm.stop.mockRejectedValue(new EffectsBlocked(reason));
    x.kernel.stopWhileSwitching.mockResolvedValue({ state: "after_handback" });
    await expect(x.stop()).resolves.toMatchObject({ terminated: [], kernel: { state: "after_handback" } });
    expect(x.kernel.stopWhileSwitching).toHaveBeenCalledExactlyOnceWith(x.f.ctx.paseo, { projectId: "prj_1", workspaceId: "wks" }, { scope: "stop_all" });
  });

  async function saved() {
    const x = await setup();
    const directory = await realpath(await mkdtemp(join(tmpdir(), "paseo-stop-click-")));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const clicks = new StopClicks({ directory }, () => {});
    const { click } = await clicks.save({ kind: "handback", handbackId: "hnd_1", modeRevision: 2 });
    const run = async (paseo = x.f.ctx.paseo) => runSavedStop(paseo, "wks", clicks, (await clicks.read())!);
    const policy = async () => /autoApprove: (\w+)/.exec(await readFile(resolve(x.f.root, x.definition), "utf8"))?.[1];
    return { ...x, directory, clicks, click, run, policy };
  }

  it("runs a saved Stop All in Paseo: spawning off first, then the saved sessions", async () => {
    const x = await saved();
    const agentId = x.session("helper").id;
    await expect(x.run()).resolves.toEqual({ terminated: ["helper"], failed: [] });
    expect(x.session("helper").archivedAt).toBeTruthy();
    expect(await x.policy()).toBe("false");
    expect((await x.clicks.read())?.targets).toMatchObject([{ memberId: "helper", agentIds: [agentId] }]);
    // A crash came before the click was removed. The repeat ends nothing more, and spawning may be on again.
    await setSpawnPolicy({ workspaceId: "wks", policy: SpawnPolicySchema.parse({ autoApprove: true }) }, x.f.ctx);
    expect(await x.spawn("later")).not.toHaveProperty("isError");
    await expect(x.run()).resolves.toEqual({ terminated: [], failed: [] });
    expect(x.session("later").archivedAt).toBeFalsy();
    expect(await x.policy()).toBe("true");
  });

  it("leaves out members that started after the click, when nothing refused the spawn meanwhile", async () => {
    const x = await saved();
    // As while the kernel home is missing from the settings: `stopPending` finds no click.
    expect(await x.spawn("later")).not.toHaveProperty("isError");
    await expect(x.run()).resolves.toEqual({ terminated: ["helper"], failed: [] });
    expect((await x.clicks.read())?.targets?.map(item => item.memberId)).toEqual(["helper"]);
    expect(x.session("later").archivedAt).toBeFalsy();
  });

  it.skipIf(process.geteuid?.() === 0)("lets a second Stop All end the members when the list of the first cannot be written", async () => {
    const x = await saved();
    await chmod(x.directory, 0o500);
    try {
      await expect(x.run()).rejects.toMatchObject({ reason: "stop_request_unsaved" });
      expect(x.session("helper").archivedAt).toBeFalsy();
      await expect(x.stop()).resolves.toEqual({ terminated: ["helper"], failed: [] });
      expect(x.session("helper").archivedAt).toBeTruthy();
    } finally { await chmod(x.directory, 0o700); }
    // The click is still saved and has nothing left to end.
    await expect(x.run()).resolves.toEqual({ terminated: [], failed: [] });
  });

  it("archives nothing when the list of sessions cannot be read, and keeps the click", async () => {
    const x = await saved();
    const paseo = { ...x.f.ctx.paseo, agents: { ...x.f.ctx.paseo.agents, list: async () => { throw new Error("fixture"); } } };
    await expect(x.run(paseo as never)).rejects.toThrow("fixture");
    expect(await x.clicks.read()).toEqual(x.click);
    expect(x.session("helper").archivedAt).toBeFalsy();
  });

  it("leaves a member alone that has a newer session than the saved list", async () => {
    const x = await saved();
    const key = x.session("helper").labels[GENERATED_LABEL]!;
    await x.clicks.saveTargets(x.click, [{ receiptKey: key, memberId: "helper", agentIds: ["an-ended-session"] }]);
    await expect(x.run()).resolves.toEqual({ terminated: [], failed: [] });
    expect(x.session("helper").archivedAt).toBeFalsy();
  });

  it("does not run while the swarm is protected", async () => {
    const x = await saved();
    await x.protect();
    const before = await x.effects();
    await expect(x.run()).rejects.toMatchObject({ reason: "primary_fence" });
    expect(await x.effects()).toEqual(before);
  });

  it("refuses spawns and spawn settings while a saved Stop All has not chosen its sessions", async () => {
    const x = await setup();
    x.kernel.stopPending.mockResolvedValue(true);
    const before = await x.effects();
    const text = /Stop All of this swarm is still waiting.*Nothing was changed/;
    expect(await x.spawn("later")).toMatchObject({ isError: true, text: expect.stringMatching(text) });
    await expect(setSpawnPolicy({ workspaceId: "wks", policy: SpawnPolicySchema.parse({}) }, x.f.ctx, x.kernel)).rejects.toThrow(text);
    expect(await x.effects()).toEqual(before);
    // Ending members is still possible.
    await expect(x.stop()).resolves.toEqual({ terminated: ["helper"], failed: [] });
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
