import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import contribute from "../../index.server";
import { projectMigrationStore } from "../../server/generated-layer";
import { fetchGitSnapshot, readGitSnapshot } from "../../server/git-source";
import { PrimaryRuntime } from "../../server/primary/runtime";
import { ControlStore, type Enrolment } from "../../server/shadow/control-store";
import { shadowPaths } from "../../server/shadow/paths";
import { serializeTeamConfig } from "../../server/team-config";
import { MEMBER_LABEL, type ResearchTeam } from "../../shared/research-team";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";
import { nodeId, suffix, swarmId } from "../kernel-client/fake-kernel";

vi.mock("../../server/git-source", async original => ({ ...await original<typeof import("../../server/git-source")>(), fetchGitSnapshot: vi.fn() }));
const exec = promisify(execFile);

/**
 * Registered entry points that need no guard. A new RPC, hook or agent tool fails the completeness test until it
 * is either added here with a reason or given a refusal case below.
 */
const READ_ONLY = "only reads the swarm";
const DRAFT = "changes an unsaved draft, never a saved swarm or a member";
const STEWARD = "changes the Steward or its pending proposal; approval is guarded";
const SHADOW = "changes only Shadow records; it refuses a protected row itself (native-guard.test.ts)";
const unguardedRpcs: Record<string, string> = {
  "research.read": READ_ONLY,
  "research.feed": READ_ONLY,
  "research.proposals": READ_ONLY,
  "research.browse-host": READ_ONLY,
  "research.prompt-files": READ_ONLY,
  "research.git.fetch": READ_ONLY,
  "research.git.compare": READ_ONLY,
  "research.member-migration.targets": READ_ONLY,
  "research.member-migration.preview": READ_ONLY,
  "research.generated-member.promotion-preview": READ_ONLY,
  "team.projects": READ_ONLY,
  "team.delete-preview": READ_ONLY,
  "research.create-draft.read": DRAFT,
  "research.create-draft.write": DRAFT,
  "research.create-draft.clear": DRAFT,
  "research.create-draft.discard": DRAFT,
  "research.create-draft.list": DRAFT,
  "research.draft.context": DRAFT,
  "research.draft.start": DRAFT,
  "research.draft.status": DRAFT,
  "research.draft.cancel": DRAFT,
  "research.steward.read": STEWARD,
  "research.steward.start": STEWARD,
  "research.steward.stop": STEWARD,
  "research.steward.change.edit": STEWARD,
  "research.steward.change.discard": STEWARD,
  "research.live-sync": "records a setting that the session already has; it creates nothing",
  "research.member.release": "changes only the plugin's own record of a stopped member, never a definition or a session; a protected swarm is refused",
  "research.backup.move": "answers a protected swarm with a refusal instead of an error; see the case below",
  "research.backup.quota": "only reads Paseo's usage list for the backup editor, never a definition, a swarm file or a session",
  "research.continue.set": "changes only the plugin's own switch on this host, never a definition or a session; every \"continue\" checks the fence itself (member-continue.test.ts, session-continue.test.ts)",
  "research.hint.dismiss": "changes only display preferences",
  "research.model-guide.review": "changes the Project model guide, not a swarm",
  "research.export": "copies the saved definition to another file and refuses active swarm paths",
  "research.member-migration.cancel": "marks an unpublished legacy record; it changes no definition or session",
  "shadow.state": READ_ONLY,
  "kernel.check": READ_ONLY,
  "kernel.state": READ_ONLY,
  "kernel.check-settings": READ_ONLY,
  "kernel.held": READ_ONLY,
  "kernel.start": "the run protects the Swarm itself",
  "kernel.run": "it continues or cancels an open run",
  "kernel.reload": "it only marks a reload for the Driver loop",
  "kernel.decide": "it changes the kernel's records or the effect journal, never a definition or a session",
  "kernel.withdraw": "it only removes the request file of an approval, never a definition or a session",
  "kernel.confirm-comparison": SHADOW,
  "shadow.operator.prepare": SHADOW,
  "shadow.operator.consume": SHADOW,
  "shadow.operator.cancel": SHADOW,
  "shadow.operator.diagnostics": READ_ONLY,
  "shadow.operator.stages": READ_ONLY,
};
const unguardedTools: Record<string, string> = {
  swarm_steward_context: READ_ONLY,
  swarm_submit_draft: DRAFT,
  swarm_propose_change: STEWARD,
};
/** Reads that a protected swarm refuses, because the kernel cannot decide about their grants yet. */
const guardedReads = ["swarm_model_guide"];
const hooksReviewed: Record<string, string> = {
  "agent.open.before": "adds env and tools to a session that is opening; each tool is classified above",
  "agent.turn.after": "runs the guarded delayed reload and outbox (native-guard.test.ts)",
  "agent.archive.after": "runs the guarded outbox (native-guard.test.ts)",
};

const unusable = new Proxy({}, { get() { throw new Error("This call must not reach Paseo."); } });

async function tree(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
    const path = join(entry.parentPath, entry.name);
    return [relative(root, path), await readFile(path, "utf8")] as const;
  }));
  return Object.fromEntries(files.sort(([a], [b]) => a.localeCompare(b)));
}

type Rpc = { name: string; input: { parse(value: unknown): unknown } };
type Handler = (input: never, context: never) => unknown;
function registered() {
  const rpcs = new Map<string, { rpc: Rpc; handler: Handler }>();
  const hooks = new Map<string, Handler>();
  // No other method exists here, so a new kind of registration fails instead of going unnoticed.
  const stop = contribute({
    handle: (rpc: Rpc, handler: Handler) => { rpcs.set(rpc.name, { rpc, handler }); },
    addHook: (name: string, handler: Handler) => { hooks.set(name, handler); },
    registerSettings: () => ({ read: async () => ({ status: "ready", values: {} }) }),
  } as unknown as PluginServerContext) as () => Promise<void>;
  return { rpcs, hooks, stop };
}

describe.skipIf(process.platform !== "linux")("every native writer", { timeout: 30_000 }, () => {
  async function setup() {
    const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-native-writers-")));
    vi.stubEnv("PASEO_HOME", home);
    const f = await createServerFixture();
    const { rpcs, hooks, stop } = registered();
    onTestFinished(async () => {
      await stop();
      vi.unstubAllEnvs();
      await f.cleanup();
      await rm(home, { recursive: true, force: true });
    });
    const models = [{ id: "m", label: "M", isSelectable: true, thinkingOptions: [{ id: "high", label: "High" }] }, { id: "alternative", label: "Alternative", isSelectable: true }];
    f.setProvidersSnapshot({ entries: [
      { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }, { id: "ask" }], models },
      { provider: "other", enabled: true, status: "ready", modes: [{ id: "auto" }], models },
      { provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }] },
    ] });
    const { ctx } = f;
    const call = async (name: string, input: unknown) => {
      const { rpc, handler } = rpcs.get(name)!;
      return await handler(rpc.input.parse(input) as never, ctx as never) as Record<string, never>;
    };
    /** The tools that Paseo would give this session when it opens. */
    const tools = async (agentId: string) => {
      const agent = f.agents.find(item => item.id === agentId)!;
      const request = { agentId, workspaceId: "wks", cwd: f.root, provider: agent.provider, purpose: "interactive", reason: "resume",
        title: agentId, background: false, labels: agent.labels, metadata: {}, tools: [], mcpServers: {}, env: {} };
      const opened = await hooks.get("agent.open.before")!({ request } as never, ctx as never) as { tools: AgentToolDefinition[] };
      return new Map(opened.tools.map(tool => [tool.name, async (input: unknown) => {
        const result = await tool.execute(input as never, { agent: { id: agentId, workspaceId: "wks" }, cwd: f.root } as never);
        if (result.isError) throw new Error(result.text);
        return result;
      }]));
    };
    const team = teamFixture();
    team.roles[0]!.grants = [{ capability: "swarm.spawn" }, { capability: "team.message", scope: "*" }, { capability: "swarm.propose" }];
    const applied = await call("research.apply", { workspaceId: "wks", team, bindings: {} });
    const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
    const leadTools = await tools(lead.id);
    const spawn = (memberId: string) => leadTools.get("swarm_spawn_member")!({ memberId,
      role: { id: `${memberId}-role`, name: memberId, promptBody: "Help.", grants: [] },
      launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" } });
    await spawn("helper");

    const paths = shadowPaths(home)!;
    const store = new ControlStore(paths);
    await store.initialize(ctx.paseo);
    const edit = async (change: (rows: Enrolment[]) => void) => {
      const snapshot = await store.refresh(ctx.paseo);
      if (snapshot.state !== "ready") throw new Error("Fixture control unavailable.");
      await store.update(ctx.paseo, snapshot.index.revision, { id: randomUUID(), action: "test" }, index => change(index.enrolments));
    };
    /** Enrol a swarm, and protect it as the first step of a switch does. */
    const enrol = (primaryFence: boolean, patch: Partial<Enrolment> = {}) => edit(rows => {
      rows.splice(0, rows.length, { key: randomUUID(), projectId: "prj_1", workspaceId: "wks", teamId: team.id,
        definition: relative(f.root, String(applied.file)), placementRevision: 1, mode: "shadow", modeRevision: 1, nodeId,
        kernelProjectId: `proj_${suffix}`, swarmId, baselineRevision: 1, baselineTrusted: true,
        ...(primaryFence && { primaryFence }), ...patch });
    });
    const effects = async () => structuredClone({ project: await tree(f.root), home: await tree(home), workspaces: f.workspaces, agents: f.agents,
      sends: f.sends, creates: f.creates, options: f.optionCalls, archives: f.workspaceArchives, reloads: f.reloads });
    return { f, home, team, file: relative(f.root, String(applied.file)), rpcs, hooks, call, tools, leadTools, spawn, enrol, effects };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  const withGoal = (team: ResearchTeam): ResearchTeam => ({ ...team, goal: "Another goal" });
  const move = async (x: Setup, target: unknown, renamed: object = {}) => {
    const request = { workspaceId: "wks", target, members: [{ memberId: "coder-b" }], ...renamed };
    const preview = await x.call("research.member-migration.preview", request);
    expect(preview.conflicts).toEqual([]);
    const confirm = { ...request, migrationId: preview.migrationId, previewHash: preview.previewHash };
    return () => x.call("research.member-migration.confirm", confirm);
  };
  /** Each case prepares a valid request and returns the call that a protected swarm must refuse. */
  type Case = (x: Setup) => Promise<() => Promise<unknown>>;
  const guardedRpcs: Record<string, Case> = {
    "research.apply": async x => () => x.call("research.apply", { workspaceId: "wks", team: withGoal(x.team), bindings: {} }),
    "research.reset": async x => () => x.call("research.reset", { workspaceId: "wks", memberId: "coder-a" }),
    "research.load": async x => {
      const path = join(x.f.root, "incoming.yaml");
      await writeFile(path, serializeTeamConfig("incoming.yaml", withGoal(x.team)));
      return () => x.call("research.load", { workspaceId: "wks", path });
    },
    "research.git.import": async x => {
      const repo = await realpath(await mkdtemp(join(tmpdir(), "paseo-native-writers-git-")));
      onTestFinished(() => rm(repo, { recursive: true, force: true }));
      await exec("git", ["init", "-q", "--template=", repo]);
      await writeFile(join(repo, "team.yaml"), serializeTeamConfig("team.yaml", withGoal(x.team)));
      for (const path of [...x.team.commonPromptFiles, ...x.team.roles.flatMap(role => role.promptFiles)]) {
        await mkdir(dirname(join(repo, path)), { recursive: true });
        await writeFile(join(repo, path), `Repository: ${path}\n`);
      }
      await exec("git", ["-C", repo, "add", "."]);
      await exec("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
        "-c", `core.hooksPath=${join(repo, "no-hooks")}`, "commit", "-qm", "fixture"]);
      vi.mocked(fetchGitSnapshot).mockResolvedValue(await readGitSnapshot(join(repo, ".git"), "HEAD"));
      const { sourceId } = await x.call("research.git.fetch", { workspaceId: "wks", repository: "https://example.com/team.git", ref: "HEAD" });
      const plan = await x.call("research.git.compare", { workspaceId: "wks", sourceId, configFile: "team.yaml" });
      const selected = (plan.changes as { id: string; kind: string }[]).map(change => change.id);
      return () => x.call("research.git.import", { workspaceId: "wks", planId: plan.planId, selected });
    },
    "research.steward.change.approve": async x => {
      const { agentId } = await x.call("research.steward.start", { workspaceId: "wks", launch: { provider: "test", model: "m" } });
      const steward = await x.tools(agentId);
      await steward.get("swarm_propose_change")!({ summary: "Set a goal", definition: withGoal(x.team),
        files: [{ path: "prompts/anchor.md", text: "proposed instructions" }] });
      return () => x.call("research.steward.change.approve", { workspaceId: "wks", revision: 1 });
    },
    "research.spawn-policy.set": async x => () => x.call("research.spawn-policy.set", { workspaceId: "wks", policy: { autoApprove: false } }),
    "research.concurrency.set": async x => () => x.call("research.concurrency.set", { workspaceId: "wks", policy: { perProvider: { test: 1 } } }),
    "research.generated.stop-all": async x => () => x.call("research.generated.stop-all", { workspaceId: "wks" }),
    "research.generated-member.remove": async x => () => x.call("research.generated-member.remove", { workspaceId: "wks", memberId: "helper" }),
    "research.generated-member.promote": async x => {
      const request = { workspaceId: "wks", members: [{ memberId: "helper" }] };
      const { promotionId, previewHash } = await x.call("research.generated-member.promotion-preview", request);
      return () => x.call("research.generated-member.promote", { ...request, promotionId, previewHash });
    },
    "research.member-migration.confirm": x => move(x, { kind: "new", name: "target", workspace: "target-workspace" }),
    "team.reconnect": async x => {
      x.f.addWorkspace({ id: "elsewhere", title: "elsewhere" });
      return () => x.call("team.reconnect", { projectId: "prj_1", file: x.file, workspaceId: "elsewhere" });
    },
    "team.restore": async x => {
      // Restore starts this member again.
      x.f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-b")!.archivedAt = "now";
      return () => x.call("team.restore", { projectId: "prj_1", file: x.file });
    },
    "team.delete": async x => () => x.call("team.delete", { projectId: "prj_1", file: x.file, keepRecords: false, archiveWorkspace: true }),
  };
  const guardedTools: Record<string, Case> = {
    team_send_message: async x => () => x.leadTools.get("team_send_message")!({ toMemberId: "coder-a", threadId: "thread", summary: "Hello", body: "Hello." }),
    swarm_propose_model_guide: async x => () => x.leadTools.get("swarm_propose_model_guide")!({ upserts: [{ modelId: "m", vendor: "Vendor",
      displayName: "M", routes: [{ provider: "test", model: "m" }], strengths: ["coding"], weaknesses: ["long-context"],
      costTier: { value: 3, basis: "inferred" }, speedTier: { value: 3, basis: "inferred" },
      sources: [{ title: "Card", url: "https://example.com/card", publishedAt: "2026-11-01" }], verifiedAt: "2026-11-25" }] }),
    swarm_spawn_member: async x => () => x.spawn("second"),
    swarm_terminate_member: async x => () => x.leadTools.get("swarm_terminate_member")!({ memberId: "helper" }),
  };
  const cases = Object.entries({ ...guardedRpcs, ...guardedTools });

  it("is classified: a new RPC, hook or agent tool needs a refusal case or a reviewed reason", async () => {
    const x = await setup();
    const sorted = (...names: Iterable<string>[]) => names.flatMap(list => [...list]).sort();
    expect(sorted(x.rpcs.keys())).toEqual(sorted(Object.keys(guardedRpcs), Object.keys(unguardedRpcs)));
    expect(sorted(x.hooks.keys())).toEqual(sorted(Object.keys(hooksReviewed)));

    const { agentId } = await x.call("research.steward.start", { workspaceId: "wks", launch: { provider: "test", model: "m" } });
    const classified = sorted(Object.keys(guardedTools), guardedReads, Object.keys(unguardedTools));
    expect(sorted(x.leadTools.keys(), (await x.tools(agentId)).keys())).toEqual(classified);
    // A tool that only some sessions receive still appears in the sources.
    const server = join(__dirname, "../../server");
    const sources = (await readdir(server, { recursive: true })).filter(name => name.endsWith(".ts"));
    const defined = await Promise.all(sources.map(async name => (await readFile(join(server, name), "utf8")).split("defineAgentTool(").length - 1));
    expect(defined.reduce((sum, count) => sum + count, 0)).toBe(classified.length);
  });

  it("reports every call of an RPC, hook or agent tool, so that the delivery of switched Swarms can start", async () => {
    const x = await setup();
    const { agentId } = await x.call("research.steward.start", { workspaceId: "wks", launch: { provider: "test", model: "m" } });
    const entries: [string, (input: unknown) => unknown][] = [...[...x.leadTools, ...await x.tools(agentId)],
      ...[...x.rpcs].map(([name, { handler }]) => [name, (input: unknown) => handler(input as never, { paseo: unusable } as never)] as [string, (input: unknown) => unknown]),
      ...[...x.hooks].map(([name, handler]) => [name, (input: unknown) => handler(input as never, { paseo: unusable } as never)] as [string, (input: unknown) => unknown])];
    expect(entries.length).toBeGreaterThan(60);
    const called = vi.spyOn(PrimaryRuntime.prototype, "called"), silent: string[] = [];
    onTestFinished(() => called.mockRestore());
    for (const [name, call] of entries) {
      called.mockClear();
      // None of these calls can do its work. Only that it was made counts.
      await Promise.resolve().then(() => call({ request: { tools: [] }, agent: {} })).catch(() => {});
      if (!called.mock.calls.length) silent.push(name);
    }
    expect(silent).toEqual([]);
  });

  it("research.backup.move refuses a protected swarm and changes nothing", async () => {
    const x = await setup();
    const input = { workspaceId: "wks", memberId: "coder-a", to: "backup", agentId: x.f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!.id, launch: { provider: "other", model: "m" } };
    await x.enrol(true);
    const before = await x.effects();
    await expect(x.call("research.backup.move", input)).resolves.toEqual({ status: "refused", reason: "kernel" });
    expect(await x.effects()).toEqual(before);
    await x.enrol(false);
    await expect(x.call("research.backup.move", input)).rejects.toThrow("has no backup launch");
  });

  it.each(guardedReads)("%s answers again after the swarm is no longer protected", async name => {
    const x = await setup();
    await x.enrol(true);
    await expect(x.leadTools.get(name)!({})).rejects.toThrow(/managed by the swarm kernel.*hand the swarm back to Paseo first/);
    await x.enrol(false);
    await expect(x.leadTools.get(name)!({})).resolves.toBeDefined();
  });

  it("gives no agent tool the whole Feed, which only the app may read", async () => {
    const server = join(__dirname, "../../server");
    const uses = async (pattern: RegExp) => {
      const names = (await readdir(server, { recursive: true })).filter(name => name.endsWith(".ts"));
      const found = await Promise.all(names.map(async name => (await readFile(join(server, name), "utf8")).match(pattern)?.map(() => name) ?? []));
      return found.flat();
    };
    expect(await uses(/\breadTeamFeed\b/g)).toEqual(["team-messenger.ts"]);
    expect(await uses(/\.feed\(/g)).toEqual(["team-messenger.ts"]);
    expect(await uses(/request\("message\.list"/g)).toEqual(["primary/switched.ts"]);
    // The copy after a hand-back: one writer, and only the app's Feed and its kernel panel read it.
    expect(await uses(/\breadEveryMessage\(/g)).toEqual(expect.arrayContaining(["primary/kernel-period.ts", "primary/switched.ts"]));
    expect(await uses(/\breadEveryMessage\(/g)).toHaveLength(2);
    expect((await uses(/\breadKernelFeed\(/g)).sort()).toEqual(["kernel-feed.ts", "primary/panel.ts", "team-messenger.ts"]);
    // Only the decisions of the user read the uncertain ones.
    expect((await uses(/\buncertainKernelMessages\(/g)).sort()).toEqual(["kernel-feed.ts", "kernel-feed.ts", "primary/runtime.ts"]);
  });

  it.each(cases)("%s changes nothing while the swarm is protected", async (name, prepare) => {
    const x = await setup();
    const run = await prepare(x);
    await x.enrol(true);
    const before = await x.effects();
    // Remove and Stop All ask the kernel, which this host cannot reach, and say that nothing ended and what still runs.
    if (["research.generated.stop-all", "research.generated-member.remove"].includes(name)) {
      const running = expect.objectContaining({ memberId: "helper" });
      await expect(run()).resolves.toMatchObject({ kernel: { state: "unavailable", sessions: [running] } });
    }
    // Reset has its own kernel route, which refuses earlier when that route is not configured.
    else await expect(run()).rejects.toThrow(name === "research.reset" ? /kernel/i : /managed by the swarm kernel or is switching to it\. Nothing was changed\./);
    expect(await x.effects()).toEqual(before);
  });

  it.each(cases)("%s still works for an enrolled swarm that is not protected", async (_name, prepare) => {
    const x = await setup();
    const run = await prepare(x);
    await x.enrol(false);
    const before = await x.effects();
    await run();
    expect(await x.effects()).not.toEqual(before);
  });

  it("refuses a member move into a protected swarm", async () => {
    const x = await setup();
    x.f.addWorkspace({ id: "wks-2", title: "second" });
    const second = await x.call("research.apply", { workspaceId: "wks-2", team: { ...teamFixture(), id: "second", workspace: "second" }, bindings: {} });
    const run = await move(x, { kind: "existing", teamId: "second" }, { members: [{ memberId: "coder-b", targetMemberId: "coder-c" }],
      roles: { programmer: { targetRoleId: "moved" } } });
    await x.enrol(true, { workspaceId: "wks-2", teamId: "second", definition: relative(x.f.root, String(second.file)) });
    const before = await x.effects();
    await expect(run()).rejects.toThrow(/managed by the swarm kernel/);
    expect(await x.effects()).toEqual(before);
  });

  it("does not resume an interrupted member move while the source is protected", async () => {
    const x = await setup();
    const run = await guardedRpcs["research.member-migration.confirm"]!(x);
    await run();
    const store = (await projectMigrationStore(x.f.root, "prj_1", true))!;
    const markers = async () => (await readdir(join(store.home, store.dir))).filter(name => /\.(complete|source)$/.test(name));
    expect(await markers()).toHaveLength(2);
    for (const name of await markers()) await rm(join(store.home, store.dir, name));
    await x.enrol(true);
    const before = await x.effects();
    await expect(run()).rejects.toThrow(/managed by the swarm kernel/);
    expect(await x.effects()).toEqual(before);
    await x.enrol(false);
    await expect(run()).resolves.toBeDefined();
    expect(await markers()).toHaveLength(2);
  });
});
