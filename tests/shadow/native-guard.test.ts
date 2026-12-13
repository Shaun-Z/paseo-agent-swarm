import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { applyResearch, confirmLiveSync, readResearch, readResearchRuntime, reloadAfterTurn, resetResearchMember, withProjectWriteLock } from "../../server/research-team";
import { ControlStore, type Enrolment } from "../../server/shadow/control-store";
import { nativeFence, NativeFenced } from "../../server/shadow/native-guard";
import { openMessageOutbox } from "../../server/provider-queue";
import { prepareShadow } from "../../server/shadow/operator";
import { shadowPaths } from "../../server/shadow/paths";
import { shadowRuntime, startShadowRuntime } from "../../server/shadow/runtime";
import { ensureTeamStorage, teamSessionEnvironment } from "../../server/team-environment";
import { KERNEL_MESSAGING_PROMPT } from "../../server/kernel-messages";
import { KernelClientError } from "../../server/kernel-client";
import { EffectsBlocked } from "../../server/primary/attachment";
import type { SwitchedSwarm } from "../../server/primary/switched";
import { saveKernelFeed } from "../../server/kernel-feed";
import { createTeamSendMessageTool, drainTeamQueue, readTeamFeed, registerConcurrencyHooks, withMessagingStopped } from "../../server/team-messenger";
import { deleteTeam, reconnectTeam, restoreTeam } from "../../server/team-directory";
import { serializeTeamConfig } from "../../server/team-config";
import { runtimeFile, type ResearchTeam } from "../../shared/research-team";
import { DRAFTER_LABEL } from "../../shared/swarm-draft";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";
import { nodeId, suffix, swarmId } from "../kernel-client/fake-kernel";

async function tree(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
    const path = join(entry.parentPath, entry.name);
    return [relative(root, path), await readFile(path, "utf8")] as const;
  })).then(files => files.sort(([a], [b]) => a.localeCompare(b))));
}

describe.skipIf(process.platform !== "linux")("native changes to a swarm under kernel control", { timeout: 20_000 }, () => {
  async function setup(team = teamFixture()) {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-native-guard-")));
    vi.stubEnv("PASEO_HOME", home);
    const f = await createServerFixture();
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await f.cleanup();
      await rm(home, { recursive: true, force: true });
    });
    const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    const file = relative(f.root, applied.file);
    const paths = shadowPaths(home)!;
    const { paseo } = f.ctx;
    const store = new ControlStore(paths);
    await store.initialize(paseo);
    const edit = async (change: (rows: Enrolment[]) => void) => {
      const snapshot = await store.refresh(paseo);
      if (snapshot.state !== "ready") throw new Error("Fixture control unavailable.");
      await store.update(paseo, snapshot.index.revision, { id: randomUUID(), action: "test" }, index => change(index.enrolments));
    };
    await edit(rows => { rows.push({ key: randomUUID(), projectId: "prj_1", workspaceId: "wks", teamId: team.id, definition: file,
      placementRevision: 1, mode: "shadow", modeRevision: 1, nodeId, kernelProjectId: `proj_${suffix}`, swarmId,
      baselineRevision: 1, baselineTrusted: true }); });
    const protect = (on = true) => edit(([row]) => { if (on) row!.primaryFence = true; else delete row!.primaryFence; });
    const effects = async () => structuredClone({ files: await tree(f.root), workspaces: f.workspaces, agents: f.agents, sends: f.sends,
      creates: f.creates, options: f.optionCalls, archives: f.workspaceArchives, reloads: f.reloads });
    return { f, home, team, file, paths, edit, protect, effects, agentId: applied.orchestratorAgentId };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;
  const changed = (team: ResearchTeam): ResearchTeam => ({ ...team, goal: "Another goal", members: team.members.map(member =>
    member.id === "coder-a" ? { ...member, launchSnapshot: { ...member.launchSnapshot, model: "alternative", featureValues: {} } } : member) });
  const entries: [string, (x: Setup) => Promise<unknown>][] = [
    ["Apply", x => applyResearch({ workspaceId: "wks", team: changed(x.team), bindings: {} }, x.f.ctx)],
    ["Reset", x => resetResearchMember({ workspaceId: "wks", memberId: "lead" }, x.f.ctx)],
    ["Reconnect", x => {
      x.f.addWorkspace({ id: "other", title: "elsewhere" });
      return reconnectTeam({ projectId: "prj_1", file: x.file, workspaceId: "other" }, x.f.ctx);
    }],
    ["Restore", x => restoreTeam({ projectId: "prj_1", file: x.file }, x.f.ctx)],
    ["Destroy", x => deleteTeam({ projectId: "prj_1", file: x.file, keepRecords: false, archiveWorkspace: true }, x.f.ctx)],
  ];

  it.each(entries)("refuses %s before its first native effect", async (_label, run) => {
    const x = await setup();
    await x.protect();
    x.f.addWorkspace({ id: "unrelated", title: "unrelated" });
    const before = await x.effects();
    await expect(run(x)).rejects.toMatchObject({ reason: "primary_fence" });
    const after = await x.effects();
    expect({ ...after, workspaces: after.workspaces.filter(item => item.id !== "other") }).toEqual(before);
  });

  it.each(entries)("keeps %s working for an enrolled swarm that native messaging owns", async (_label, run) => {
    const x = await setup();
    await expect(run(x)).resolves.toBeDefined();
    // The same change is allowed again after a verified hand-back clears the flag.
    const y = await setup();
    await y.protect();
    await y.protect(false);
    await expect(run(y)).resolves.toBeDefined();
  });

  it.each([
    ["Workspace ID", { workspaceId: "archived" }],
    ["Workspace ID and Team ID", { workspaceId: "archived", teamId: "renamed" }],
    ["Workspace ID and definition", { workspaceId: "archived", definition: ".agents/swarms/elsewhere.yaml" }],
  ] satisfies [string, Partial<Enrolment>][])("still protects a swarm enrolled under another %s", async (_label, patch) => {
    const x = await setup();
    await x.edit(([row]) => { Object.assign(row!, patch, { primaryFence: true }); });
    const before = await x.effects();
    await expect(restoreTeam({ projectId: "prj_1", file: x.file }, x.f.ctx)).rejects.toMatchObject({ reason: "primary_fence" });
    expect(await x.effects()).toEqual(before);
  });

  const otherFile = ".agents/swarms/other.yaml";
  const otherTeam = (): ResearchTeam => ({ ...teamFixture(), id: "other", workspace: "other" });
  it.each([
    ["Destroy", true, (x: Setup) => deleteTeam({ projectId: "prj_1", file: otherFile, archiveWorkspace: true }, x.f.ctx)],
    ["Restore", true, (x: Setup) => restoreTeam({ projectId: "prj_1", file: otherFile }, x.f.ctx)],
    ["a Project-level Apply with prompts", false, (x: Setup) => applyResearch({ projectId: "prj_1", bindings: {},
      team: { ...otherTeam(), commonPromptFiles: ["prompts/new.md"] }, promptWrites: [{ path: "prompts/new.md", text: "new" }] }, x.f.ctx)],
  ] satisfies [string, boolean, (x: Setup) => Promise<unknown>][])(
    "refuses %s of an unprotected swarm that matches a protected Workspace by title", async (_label, saved, run) => {
      const x = await setup();
      // The protected swarm lost its binding and its Workspace was renamed, so only the title decides who owns it.
      await writeFile(join(x.f.root, runtimeFile(x.team.id)), "{");
      x.f.workspaces.find(item => item.id === "wks")!.title = "other";
      if (saved) await writeFile(join(x.f.root, otherFile), serializeTeamConfig(otherFile, otherTeam()));
      await x.protect();
      const before = await x.effects();
      await expect(run(x)).rejects.toMatchObject({ reason: "primary_fence" });
      expect(await x.effects()).toEqual(before);

      // Without the flag the same call does reach this Workspace.
      await x.protect(false);
      await run(x);
      expect(x.f.workspaceArchives.includes("wks") || x.f.creates.slice(before.creates.length).some(item => item.workspaceId === "wks")).toBe(true);
    });

  it("does not rename the Steward's temporary Workspace to the title of a protected, unbound swarm", async () => {
    const x = await setup();
    await writeFile(join(x.f.root, runtimeFile(x.team.id)), "{");
    x.f.workspaces.find(item => item.id === "wks")!.title = "moved";
    const draft = Object.assign(x.f.addWorkspace({ id: "draft", title: "Swarm drafter" }), { metadata: { [DRAFTER_LABEL]: "project:prj_1" } });
    const steward = x.f.addAgent({ id: "steward", workspaceId: "draft", labels: { [DRAFTER_LABEL]: "project:prj_1" } });
    const apply = () => applyResearch({ projectId: "prj_1", team: { ...otherTeam(), workspace: x.team.workspace }, bindings: {}, stewardAgentId: steward.id }, x.f.ctx);
    await x.protect();
    const before = await x.effects();
    await expect(apply()).rejects.toMatchObject({ reason: "primary_fence" });
    expect(await x.effects()).toEqual(before);
    // Without the flag the same call does reach the rename. Apply then refuses the different Team ID.
    await x.protect(false);
    await expect(apply()).rejects.toThrow();
    expect(draft.title).toBe(x.team.workspace);
  });

  it("still destroys that unprotected swarm when its Workspace is kept", async () => {
    const x = await setup();
    await writeFile(join(x.f.root, runtimeFile(x.team.id)), "{");
    x.f.workspaces.find(item => item.id === "wks")!.title = "other";
    await writeFile(join(x.f.root, otherFile), serializeTeamConfig(otherFile, otherTeam()));
    await x.protect();
    await expect(deleteTeam({ projectId: "prj_1", file: otherFile, archiveWorkspace: false }, x.f.ctx)).resolves.toMatchObject({ files: [otherFile] });
    expect(x.f.workspaceArchives).toEqual([]);
  });

  it("leaves another Project and an unrelated swarm of the same Project alone", async () => {
    const x = await setup();
    await x.edit(([row]) => { Object.assign(row!, { projectId: "prj_2", primaryFence: true }); });
    await expect(applyResearch({ workspaceId: "wks", team: changed(x.team), bindings: {} }, x.f.ctx)).resolves.toBeDefined();
    const y = await setup();
    await y.edit(([row]) => { Object.assign(row!, { workspaceId: "archived", teamId: "other", definition: ".agents/swarms/other.yaml", primaryFence: true }); });
    await expect(applyResearch({ workspaceId: "wks", team: changed(y.team), bindings: {} }, y.f.ctx)).resolves.toBeDefined();
  });

  it("keeps a reload queued before the fence pending, and runs it after the hand-back", async () => {
    const x = await setup();
    const agent = x.f.agents.find(item => item.id === x.agentId)!;
    agent.status = "running";
    await writeFile(join(x.f.root, "prompts/anchor.md"), "updated instructions");
    await applyResearch({ workspaceId: "wks", team: x.team, bindings: {} }, x.f.ctx);
    agent.status = "idle";
    const pending = async () => (await readResearchRuntime(x.f.root, x.team.id))!.members.find(item => item.agentId === agent.id)!.reloadPending;
    expect(await pending()).toBe(true);
    await x.protect();
    await reloadAfterTurn(agent, x.f.ctx.paseo);
    expect(x.f.reloads).toEqual([]);
    expect(await pending()).toBe(true);
    await x.protect(false);
    await reloadAfterTurn(agent, x.f.ctx.paseo);
    expect(x.f.reloads).toEqual([agent.id]);
    expect(await pending()).toBeUndefined();
  });

  it("stops offering a live settings update, but still records one that a client already applied", async () => {
    const x = await setup();
    const { liveUpdates } = await applyResearch({ workspaceId: "wks", team: changed(x.team), bindings: {} }, x.f.ctx);
    const [update] = liveUpdates!;
    const offered = async () => (await readResearch({ workspaceId: "wks" }, x.f.ctx)).members.flatMap(member => member.liveUpdate ? [member.liveUpdate] : []);
    expect(await offered()).toEqual([update]);
    await x.protect();
    expect(await offered()).toEqual([]);
    const input = { workspaceId: "wks", memberId: update!.memberId, agentId: update!.agentId, fingerprint: update!.fingerprint };
    await expect(confirmLiveSync(input, x.f.ctx)).resolves.toEqual({ synced: false });
    x.f.agents.find(item => item.id === update!.agentId)!.model = "alternative";
    await expect(confirmLiveSync(input, x.f.ctx)).resolves.toEqual({ synced: true });
    await x.protect(false);
    expect(await offered()).toEqual([]);
  });

  it("refuses unreadable control records only after a switch was started on this host", async () => {
    const x = await setup();
    const apply = () => applyResearch({ workspaceId: "wks", team: x.team, bindings: {} }, x.f.ctx);
    const index = await readFile(x.paths.index, "utf8");
    await writeFile(x.paths.index, index.slice(0, -10), { mode: 0o600 });
    await expect(apply()).resolves.toBeDefined();

    await mkdir(join(x.paths.control, "fence-fixture"), { mode: 0o700 });
    await expect(apply()).rejects.toMatchObject({ reason: "control_unavailable" });
    await rm(join(x.paths.control, "fence-fixture"), { recursive: true });

    // The flag is written before the fence directory exists.
    await writeFile(x.paths.index, index, { mode: 0o600 });
    await x.protect();
    await writeFile(x.paths.index, (await readFile(x.paths.index, "utf8")).slice(0, -10), { mode: 0o600 });
    await expect(apply()).rejects.toBeInstanceOf(NativeFenced);
  });

  it("keeps the marker when a new turn starts while the delayed reload waits for the Project lock", async () => {
    const x = await setup();
    const agent = x.f.agents.find(item => item.id === x.agentId)!;
    agent.status = "running";
    await writeFile(join(x.f.root, "prompts/anchor.md"), "updated instructions");
    await applyResearch({ workspaceId: "wks", team: x.team, bindings: {} }, x.f.ctx);
    const pending = async () => (await readResearchRuntime(x.f.root, x.team.id))!.members.find(item => item.agentId === agent.id)!.reloadPending;
    agent.status = "idle";
    let release!: () => void, locked!: () => void;
    const held = new Promise<void>(resolve => { locked = resolve; });
    const writer = withProjectWriteLock(x.f.root, () => new Promise<void>(resolve => { release = resolve; locked(); }));
    await held;
    const listed = x.f.hold("workspaceRefresh");
    const reload = reloadAfterTurn(agent, x.f.ctx.paseo);
    await listed.reached;
    // The first status check has passed. The next turn starts before this reload owns the lock.
    agent.status = "running";
    listed.release();
    release();
    await Promise.all([writer, reload]);
    expect(x.f.reloads).toEqual([]);
    expect(await pending()).toBe(true);
    agent.status = "idle";
    await reloadAfterTurn(agent, x.f.ctx.paseo);
    expect(x.f.reloads).toEqual([agent.id]);
    expect(await pending()).toBeUndefined();
  });

  it("makes no host request on a host without kernel control records", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-native-guard-")));
    vi.stubEnv("PASEO_HOME", home);
    onTestFinished(async () => { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); });
    const paseo = new Proxy({}, { get: (_target, key) => { throw new Error(`Unexpected host request: ${String(key)}`); } });
    await expect(nativeFence(paseo as never, { projectId: "prj_1", workspaceId: "wks" })).resolves.toBeUndefined();
    expect(await readdir(home)).toEqual([]);
  });

  it("refuses the Shadow Operator's mode, baseline and second enrolment, and stops the observer", async () => {
    const x = await setup();
    onTestFinished(startShadowRuntime());
    const { paseo } = x.f.ctx;
    const shadow = shadowRuntime(paseo)!;
    await shadow.control.refresh(paseo);
    const scope = { projectId: "prj_1", workspaceId: "wks", teamId: x.team.id };
    const prepare = (action: Parameters<typeof prepareShadow>[0]["action"]) => prepareShadow({ action, commitment: "a".repeat(64) }, x.f.ctx);
    expect(shadow.observer.active(scope)).toBe(true);
    await expect(prepare({ action: "mode", workspaceId: "wks", mode: "off", host: "mixed", membersSandboxed: false })).resolves.toBeDefined();

    await x.protect();
    await shadow.control.refresh(paseo);
    expect(shadow.observer.active(scope)).toBe(false);
    expect(shadow.observer.attempt(scope, "feed")).toBeUndefined();
    const refused = { reason: "primary_fence" };
    await expect(prepare({ action: "mode", workspaceId: "wks", mode: "off", host: "mixed", membersSandboxed: false })).rejects.toMatchObject(refused);
    await expect(prepare({ action: "apply", workspaceId: "wks" })).rejects.toMatchObject(refused);
    await expect(prepare({ action: "enrol", workspaceId: "wks" })).rejects.toMatchObject(refused);
    // The same definition cannot be enrolled a second time through another Workspace either.
    await x.edit(([row]) => { row!.workspaceId = "archived"; });
    await expect(prepare({ action: "enrol", workspaceId: "wks" })).rejects.toMatchObject(refused);
  });

  /** A swarm whose provider limit holds a message back while its lead is running. */
  async function queued() {
    const x = await setup({ ...teamFixture(), concurrency: { perProvider: { test: 1 }, expiryMinutes: 1 } });
    const scope = { root: x.f.root, projectId: "prj_1", workspaceId: "wks", teamId: x.team.id };
    const stop = registerConcurrencyHooks({ addHook: () => () => {} } as never);
    onTestFinished(async () => {
      stop();
      // A drain that already started still writes below PASEO_HOME.
      await withMessagingStopped(scope, async () => {});
    });
    const lead = x.f.agents.find(item => item.id === x.agentId)!;
    const tool = createTeamSendMessageTool({ projectRoot: x.f.root, projectId: "prj_1", projectName: "Demo", workspaceId: "wks",
      teamId: x.team.id, teamFile: x.file, senderMemberId: "lead", senderAgentId: lead.id, paseo: x.f.ctx.paseo, ensureStorage: ensureTeamStorage });
    const send = () => tool.execute({ toMemberId: "coder-a", threadId: "wait", summary: "Wait", body: "Wait for a slot." },
      { agent: { id: lead.id, workspaceId: "wks" } } as never);
    lead.status = "running";
    expect((await send()).structuredContent).toMatchObject({ deliveryStatus: "queued" });
    // The plugin's own timer also drains. Keep the slot busy until the test frees it.
    const free = () => { lead.status = "idle"; };
    return { ...x, send, free, drain: () => drainTeamQueue(scope, x.f.ctx.paseo), items: async () => (await openMessageOutbox(scope)).items };
  }

  it("neither sends nor expires queued messages while protected, refuses new ones, and drains after a hand-back", async () => {
    const x = await queued();
    await x.protect();
    x.free();
    const [items, before] = [await x.items(), await x.effects()];
    expect(await x.drain()).toBe("fenced");
    expect(await x.send()).toMatchObject({ isError: true, text: expect.stringMatching(
      /managed by the swarm kernel.*This message was not sent\. Send it again later with team_send_message\. Do not use send_agent_prompt instead\.$/) });
    const clock = vi.spyOn(Date, "now").mockReturnValue(items[0]!.expiresAt + 60_000);
    try { expect(await x.drain()).toBe("fenced"); }
    finally { clock.mockRestore(); }
    expect(await x.items()).toEqual(items);
    expect(await x.effects()).toEqual(before);

    await x.protect(false);
    await x.drain();
    expect(x.f.sends).toMatchObject([{ text: expect.stringContaining("Wait for a slot.") }]);
    expect((await x.items())[0]).toMatchObject({ status: "delivered" });
  });

  it("expires an overdue message only after the hand-back", async () => {
    const x = await queued();
    await x.protect();
    x.free();
    const late = (await x.items())[0]!.expiresAt + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(late);
    onTestFinished(() => clock.mockRestore());
    await x.drain();
    expect((await x.items())[0]).toMatchObject({ status: "queued" });
    await x.protect(false);
    await x.drain();
    expect((await x.items())[0]).toMatchObject({ status: "expired", expiryReason: "timeout" });
    expect(x.f.sends).toEqual([]);
  });

  it("stops a drain that started before another worker protected the swarm", async () => {
    const x = await queued();
    const listed = x.f.hold("agentsList");
    x.free();
    const draining = x.drain();
    await listed.reached;
    await x.protect();
    listed.release();
    await draining;
    expect(x.f.sends).toEqual([]);
    expect((await x.items())[0]).toMatchObject({ status: "queued" });
  });

  describe("while the kernel delivers", () => {
    const own = { seq: 7, deliveryId: "dlv_fixture", threadId: "kernel", fromMemberId: "lead", fromAgentId: "a", toMemberId: "coder-a", toAgentId: "b",
      summary: "From the kernel", body: "Body", timestamp: 1, deliveryStatus: "queued" as const };
    async function switched() {
      const x = await queued();
      const swarm = {
        send: vi.fn(async (_message: object) => ({ seq: 8, toAgentId: "agent-coder" })),
        feed: vi.fn(async (): Promise<object> => ({ live: true, confirmedAt: 5, messages: [own] })),
        status: vi.fn(async (): Promise<object> => ({ as_of: { read_at_ms: 5 }, providers: [{ provider: "test", occupied: 1, queued: 2, dispatching: 1, uncertain: 0 }] })),
      };
      const kernel = { switched: vi.fn(async () => swarm as never as SwitchedSwarm | undefined), stopWhileSwitching: async () => undefined,
        stopPending: async () => false, unsavedMessages: vi.fn(async (): Promise<{ first: number; last: number } | undefined> => undefined), opened: vi.fn(async (..._args: unknown[]) => {}) };
      const lead = x.f.agents.find(item => item.id === x.agentId)!;
      const tool = (patch: object = {}) => createTeamSendMessageTool({ projectRoot: x.f.root, projectId: "prj_1", projectName: "Demo", workspaceId: "wks",
        teamId: x.team.id, teamFile: x.file, senderMemberId: "lead", senderAgentId: lead.id, paseo: x.f.ctx.paseo, kernel,
        ensureStorage: ensureTeamStorage, ...patch });
      const input = { toMemberId: "coder-a", threadId: "wait", summary: "Hello", body: "Hello." };
      const send = (patch: object = {}, scope: object = {}, agentId = lead.id) =>
        tool(scope).execute({ ...input, ...patch } as never, { agent: { id: agentId, workspaceId: "wks" } } as never);
      const open = async () => {
        const opened = await teamSessionEnvironment({ request: { agentId: lead.id, workspaceId: "wks", cwd: x.f.root, provider: lead.provider,
          purpose: "interactive", reason: "resume", title: "lead", background: false, labels: lead.labels, metadata: {}, tools: [], mcpServers: {},
          env: {} } } as never, x.f.ctx as never, kernel);
        return { prompt: (opened as { appendSystemPrompt: string[] }).appendSystemPrompt, request: opened };
      };
      // Opened before the switch, with the closure that its session keeps.
      const before = { tool: tool(), open: await open() };
      await x.protect();
      return { ...x, swarm, kernel, lead, send, open, before, input };
    }

    it("sends only through the kernel, also from a session that opened before the switch", async () => {
      const x = await switched();
      const effects = await x.effects();
      const result = await x.before.tool.execute({ ...x.input, replyTo: "#3", summary: "Two\tparts" } as never,
        { agent: { id: x.lead.id, workspaceId: "wks" } } as never);
      expect(result).toMatchObject({ structuredContent: { seq: 8, messageId: "#8", replyTo: "#3", deliveryStatus: "queued" } });
      expect(x.swarm.send).toHaveBeenCalledExactlyOnceWith({ senderMemberId: "lead", senderAgentId: x.lead.id, toMemberId: "coder-a",
        thread_id: "wait", summary: "Two parts", body: "Hello.", replyToSeq: 3, key: expect.any(String) });
      expect(await x.effects()).toEqual(effects);
    });

    it("still makes every native check of the sender first", async () => {
      const x = await switched();
      const other = x.f.agents.find(item => item.labels["paseo-agent-team.member"] === "coder-a")!;
      expect(await x.send({}, {}, other.id)).toMatchObject({ isError: true });
      expect(await x.send({}, { senderMemberId: "coder-a" })).toMatchObject({ isError: true });
      expect(await x.send({ toMemberId: "stranger" })).toMatchObject({ isError: true });
      expect(await x.send({ toMemberId: "lead" })).toMatchObject({ isError: true });
      expect(x.swarm.send).not.toHaveBeenCalled();
    });

    it.each([
      [new KernelClientError("forbidden", "x"), /requires a team\.message grant.*was not sent/],
      [new KernelClientError("conflict", "x", { reason: "transition_in_progress" }), /is switching.*was not sent/],
      [new KernelClientError("busy", "x"), /Too many messages.*was not sent/],
      [new KernelClientError("kernel_unavailable", "x"), /cannot be reached.*was not sent/],
      [new EffectsBlocked("sender_changed"), /does not know this session.*was not sent/],
      [new EffectsBlocked("outcome_unknown"), /may have it or not\. Do not send it again/],
    ])("explains %s and never falls back to Paseo", async (error, text) => {
      const x = await switched();
      const effects = await x.effects();
      x.swarm.send.mockRejectedValueOnce(error);
      expect(await x.send()).toMatchObject({ isError: true, text: expect.stringMatching(text) });
      expect(await x.effects()).toEqual(effects);
    });

    it("refuses when the kernel's side cannot be found", async () => {
      const x = await switched();
      const effects = await x.effects();
      const refused = { isError: true, text: expect.stringMatching(/was not sent.*Do not use send_agent_prompt instead/) };
      x.kernel.switched.mockResolvedValueOnce(undefined);
      expect(await x.send()).toMatchObject(refused);
      x.kernel.switched.mockRejectedValueOnce(new Error("fixture"));
      expect(await x.send()).toMatchObject(refused);
      expect(await x.effects()).toEqual(effects);
    });

    it("shows the kernel's messages and counts, and says when it does not answer", async () => {
      const x = await switched();
      const effects = await x.effects();
      const feed = () => readTeamFeed({ workspaceId: "wks" }, x.f.ctx, x.kernel);
      const read = () => readResearch({ workspaceId: "wks" }, x.f.ctx, x.kernel);
      expect(await feed()).toMatchObject({ kernel: { state: "connected", confirmedAt: 5 }, messages: [{ summary: "Wait" }, own] });
      expect(await read()).toMatchObject({ kernel: { state: "connected" }, concurrencyStatus: { available: true, providers: [{ provider: "test", running: 1, queued: 2 }] } });

      x.swarm.feed.mockResolvedValue({ live: false, confirmedAt: 5, messages: [own] });
      x.swarm.status.mockRejectedValue(new Error("fixture outage"));
      expect(await feed()).toMatchObject({ kernel: { state: "unavailable", confirmedAt: 5 }, messages: { length: 2 } });
      expect(await read()).toMatchObject({ kernel: { state: "unavailable" }, concurrencyStatus: { available: false, providers: [] } });
      x.kernel.switched.mockRejectedValue(new Error("fixture"));
      expect(await feed()).toMatchObject({ kernel: { state: "unavailable" }, messages: [{ summary: "Wait" }] });
      expect(await x.effects()).toEqual(effects);
    });

    it("keeps the kernel's messages in the Feed after a hand-back, one page at a time", async () => {
      const x = await switched();
      const read = (before?: number) => readTeamFeed({ workspaceId: "wks", ...(before && { before }) }, x.f.ctx, x.kernel);
      const kept = Array.from({ length: 250 }, (_, index) => ({ ...own, seq: index + 7, deliveryId: `dlv_${index + 7}`, deliveryStatus: "delivered" as const }));
      await saveKernelFeed(x.f.root, x.team.id, kept);

      // The kernel's own answer is newer, also about a message that the file has.
      x.swarm.feed.mockResolvedValue({ live: true, messages: [{ ...own, seq: 256, deliveryId: "dlv_256", deliveryStatus: "failed" }] });
      const live = await read();
      expect(live.messages.filter(message => message.seq === 256)).toEqual([expect.objectContaining({ deliveryStatus: "failed" })]);
      expect(x.kernel.unsavedMessages).not.toHaveBeenCalled();

      await x.protect(false);
      x.kernel.switched.mockResolvedValue(undefined);
      x.kernel.unsavedMessages.mockResolvedValueOnce({ first: 257, last: 260 });
      const native = await read();
      expect(native).toMatchObject({ kernelHistory: { older: 50, unsaved: { first: 257, last: 260 } } });
      expect(native.kernel).toBeUndefined();
      expect(native.messages.map(message => message.seq)).toEqual([1, ...kept.slice(50).map(message => message.seq)]);
      expect(await read(57)).toEqual({ teamId: x.team.id, messages: kept.slice(0, 50), kernelHistory: { older: 0 } });
      x.kernel.unsavedMessages.mockRejectedValueOnce(new Error("fixture"));
      expect((await read()).kernelHistory).toEqual({ older: 50 });
    });

    it("tells a session that opens now to use only team_send_message, and drops that text after a hand-back", async () => {
      const x = await switched();
      const fallback = /Fall back to `send_agent_prompt`/;
      expect(x.before.open.prompt.join("\n")).toMatch(fallback);
      const { prompt, request } = await x.open();
      expect(prompt.at(-1)).toBe(KERNEL_MESSAGING_PROMPT);
      expect(prompt.join("\n")).not.toMatch(fallback);
      // The model guide tools refuse now, so nothing may ask for them.
      expect(x.before.open.prompt.join("\n")).toContain("swarm_propose_model_guide");
      expect(prompt.join("\n")).not.toContain("swarm_propose_model_guide");
      await x.protect(false);
      const again = await teamSessionEnvironment({ request } as never, x.f.ctx as never, x.kernel) as { appendSystemPrompt: string[] };
      expect(again.appendSystemPrompt).not.toContain(KERNEL_MESSAGING_PROMPT);
      // Only a session that got the new text needs no reload.
      expect(x.kernel.opened).toHaveBeenCalledExactlyOnceWith(expect.anything(), { projectId: "prj_1", workspaceId: "wks", teamId: x.team.id,
        definition: x.file }, x.lead.id);
    });

    it("opens a session also when the record for its reload cannot be written", async () => {
      const x = await switched();
      x.kernel.opened.mockRejectedValueOnce(new Error("disk full"));
      expect((await x.open()).prompt.at(-1)).toBe(KERNEL_MESSAGING_PROMPT);
    });
  });
});
