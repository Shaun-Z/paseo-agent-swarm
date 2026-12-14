import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import contribute from "../../index.server";
import { KernelClient } from "../../server/kernel-client";
import { DriverLoop } from "../../server/primary/driver-loop";
import { PrimaryRuntime, primarySettings } from "../../server/primary/runtime";
import { ControlStore } from "../../server/shadow/control-store";
import { shadowPaths } from "../../server/shadow/paths";
import { MEMBER_LABEL } from "../../shared/research-team";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";
import { nodeId, suffix, swarmId } from "../kernel-client/fake-kernel";

/** What the plugin read and started, by path and by program. */
const host = vi.hoisted(() => ({ read: [] as string[], started: [] as string[] }));
vi.mock("../../server/shadow/private-files", async original => {
  const real = await original<typeof import("../../server/shadow/private-files")>();
  return { ...real, privateRead: (path: string, ...rest: [number]) => { host.read.push(path); return real.privateRead(path, ...rest); } };
});
vi.mock("node:child_process", async original => {
  const real = await original<typeof import("node:child_process")>();
  const watched = <T extends (...args: never[]) => unknown>(work: T) => new Proxy(work, {
    apply(target, self, args) { host.started.push(String(args[0])); return Reflect.apply(target, self, args); },
  });
  return { ...real, spawn: watched(real.spawn), execFile: watched(real.execFile) };
});

/** The hosts on which every Swarm is still on Paseo. */
const hosts = ["no kernel settings", "settings, no control records", "settings, no enrolled Swarm", "a Swarm in Shadow"] as const;
type Host = typeof hosts[number];
type Handler = (input: never, context: never) => unknown;

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/** The plugin before it could switch: nothing looked for switched Swarms, and nobody asked for the kernel's side. */
function beforeActivation() {
  for (const name of ["wake", "called"] as const) vi.spyOn(PrimaryRuntime.prototype, name).mockImplementation(() => {});
  for (const name of ["switched", "stopWhileSwitching", "unsavedMessages", "opened"] as const) {
    vi.spyOn(PrimaryRuntime.prototype, name).mockImplementation((async () => undefined) as never);
  }
  vi.spyOn(PrimaryRuntime.prototype, "stopPending").mockResolvedValue(false);
}

async function tree(root: string) {
  const entries = (await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
  const files = await Promise.all(entries.map(async entry => [relative(root, join(entry.parentPath, entry.name)), await readFile(join(entry.parentPath, entry.name), "utf8")] as const));
  return Object.fromEntries(files.sort(([a], [b]) => a.localeCompare(b)));
}
/** File names without the parts that differ in every run. */
const names = (files: Record<string, string>) => Object.keys(files).map(name => name.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>").replace(/\b[0-9a-f]{24,}\b/g, "<hash>")).sort();
const settled = () => new Promise(resolve => setTimeout(resolve, 60));

async function setup(kind: Host, options: { home?: string } = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-never-switched-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  const models = [{ id: "m", label: "M", isSelectable: true, thinkingOptions: [{ id: "high", label: "High" }] }];
  f.setProvidersSnapshot({ entries: [{ provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }, { id: "ask" }], models },
    { provider: "other", enabled: true, status: "ready", modes: [{ id: "auto" }], models },
    { provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }] }] });
  const { paseo } = f.ctx, paths = shadowPaths(home)!;
  let looks = 0;
  const list = paseo.projects.list.bind(paseo.projects);
  paseo.projects.list = (async () => { looks++; return list(); }) as never;

  const secrets = join(home, "operator-files");
  const values = kind === "no kernel settings" ? {} : { kernelHome: options.home ?? paths.kernel, binaryPath: join(secrets, "swarm-kernel"), binarySha256: "0".repeat(64),
    operatorTokenPath: join(secrets, "operator.token"), driverTokenPath: join(secrets, "driver.token") };
  if (values.kernelHome) {
    await mkdir(secrets, { mode: 0o700 });
    for (const path of [values.binaryPath!, values.operatorTokenPath!, values.driverTokenPath!]) await writeFile(path, "fixture", { mode: 0o600 });
  }
  const settings = vi.fn(async (): Promise<unknown> => ({ status: "ready", revision: "1", values }));
  const start = () => {
    const rpcs = new Map<string, { input: { parse(value: unknown): unknown }; output: { parse(value: unknown): unknown }; handler: Handler }>(), hooks = new Map<string, Handler>();
    const stop = contribute({
      handle: (rpc: { name: string; input: never; output: never }, handler: Handler) => { rpcs.set(rpc.name, { input: rpc.input, output: rpc.output, handler }); },
      addHook: (name: string, handler: Handler) => { hooks.set(name, handler); },
      registerSettings: (definition: unknown) => ({ read: definition === primarySettings ? settings : async () => ({ status: "ready", values: {} }) }),
    } as unknown as PluginServerContext) as () => Promise<void>;
    return { rpcs, hooks, stop };
  };
  let plugin = start();
  onTestFinished(async () => {
    await plugin.stop();
    await f.cleanup();
    await rm(home, { recursive: true, force: true });
  });
  const call = async (name: string, input: object = {}) => {
    const rpc = plugin.rpcs.get(name)!;
    return await rpc.handler(rpc.input.parse(name === "kernel.check-settings" || name === "team.projects" ? input : { workspaceId: "wks", ...input }) as never, f.ctx as never) as Record<string, never>;
  };
  /** The tools that Paseo gives this session when it opens. */
  const open = async (agentId: string) => {
    const agent = f.agents.find(item => item.id === agentId)!;
    const request = { agentId, workspaceId: "wks", cwd: f.root, provider: agent.provider, purpose: "interactive", reason: "resume",
      title: agentId, background: false, labels: agent.labels, metadata: {}, tools: [], mcpServers: {}, env: {} };
    const opened = await plugin.hooks.get("agent.open.before")!({ request } as never, f.ctx as never) as { tools: AgentToolDefinition[] } | undefined;
    return new Map((opened?.tools ?? []).map(tool => [tool.name, async (input: unknown) =>
      await tool.execute(input as never, { ...f.ctx, agent: { id: agentId, workspaceId: "wks" } } as never) as { isError?: boolean; text?: string }]));
  };
  const team = teamFixture();
  team.roles[0]!.grants = [{ capability: "swarm.spawn" }, { capability: "team.message", scope: "*" }, { capability: "swarm.propose" }];
  const applied = await call("research.apply", { team, bindings: {} });
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;

  const store = new ControlStore(paths);
  if (kind === "settings, no enrolled Swarm" || kind === "a Swarm in Shadow") {
    const index = await store.initialize(paseo);
    if (kind === "a Swarm in Shadow") await store.update(paseo, index.revision, { id: randomUUID(), action: "test" }, draft => {
      draft.enrolments.push({ key: randomUUID(), projectId: "prj_1", workspaceId: "wks", teamId: team.id, definition: relative(f.root, String(applied.file)),
        placementRevision: 1, mode: "shadow", modeRevision: 1, nodeId, kernelProjectId: `proj_${suffix}`, swarmId, baselineRevision: 1, baselineTrusted: true });
    });
  }
  return { f, home, paths, values, team, lead, call, open, settings, looks: () => looks,
    restart: async () => { await plugin.stop(); plugin = start(); }, stop: () => plugin.stop(), rpcs: () => plugin.rpcs,
    hook: async (name: string, input: object) => { await plugin.hooks.get(name)!(input as never, f.ctx as never); } };
}

/** A working day of a Swarm, one call after another. Every step is far enough from the last one to look again. */
async function use(kind: Host) {
  const x = await setup(kind);
  await x.restart();
  const real = Date.now;
  let ahead = 0;
  vi.spyOn(Date, "now").mockImplementation(() => real() + ahead);
  const timers: (number | undefined)[] = [], setTimer = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms?: number, ...rest: unknown[]) => { timers.push(ms); return setTimer(work, ms, ...rest as []); }) as never);
  const lines = vi.spyOn(console, "info").mockImplementation(() => {});
  const loop = vi.spyOn(DriverLoop.prototype, "start"), connection = vi.spyOn(KernelClient.prototype, "openV03");
  host.read.length = host.started.length = 0;
  const cost: Record<string, [looks: number, reads: number]> = {};
  const step = async (name: string, work: () => Promise<{ isError?: boolean; text?: string } | unknown>) => {
    ahead += 60_000;
    const from = x.looks(), read = host.read.length;
    const answer = await work() as { isError?: boolean; text?: string } | undefined;
    if (answer?.isError) throw new Error(`${name}: ${answer.text}`);
    await settled();
    cost[name] = [x.looks() - from, host.read.length - read];
  };
  let tools = new Map<string, (input: unknown) => Promise<unknown>>();
  await step("first call", () => x.call("team.projects"));
  await step("read", () => x.call("research.read"));
  await step("feed", () => x.call("research.feed"));
  await step("session opens", async () => { tools = await x.open(x.lead.id); });
  await step("message", () => tools.get("team_send_message")!({ toMemberId: "coder-a", threadId: "thread", summary: "Hello", body: "Hello." }));
  await step("turn ends", () => x.hook("agent.turn.after", { agentId: x.lead.id, workspaceId: "wks", agent: x.lead, outcome: "completed", timeline: [] }));
  await step("apply", () => x.call("research.apply", { team: { ...x.team, goal: "Another goal" }, bindings: {} }));
  await step("spawn", () => tools.get("swarm_spawn_member")!({ memberId: "helper", role: { id: "helper-role", name: "Helper", promptBody: "Help.", grants: [] },
    launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" } }));
  await step("terminate", () => tools.get("swarm_terminate_member")!({ memberId: "helper" }));
  await step("stop all", () => x.call("research.generated.stop-all"));
  await step("archive", () => x.hook("agent.archive.after", { agentId: x.lead.id, workspaceId: "wks", agent: x.lead }));
  vi.mocked(Date.now).mockRestore();
  vi.mocked(globalThis.setTimeout).mockRestore();
  const files = { project: names(await tree(x.f.root)), home: names(await tree(x.home)) };
  return { x, cost, files, timers: [...new Set(timers)].filter(ms => ms !== 60).sort(), lines: lines.mock.calls, loops: loop.mock.calls.length,
    connections: connection.mock.calls.length, read: [...host.read], started: [...host.started], settings: x.settings.mock.calls.length,
    sent: x.f.sends.map(({ text }) => text).length, agents: x.f.agents.map(({ labels, archivedAt }) => [labels[MEMBER_LABEL], archivedAt]) };
}

describe.skipIf(process.platform !== "linux")("a Swarm that was never switched", { timeout: 60_000 }, () => {
  it.each(hosts)("behaves as before on a host with %s", async kind => {
    beforeActivation();
    const before = await use(kind);
    vi.restoreAllMocks();
    const now = await use(kind);
    expect(now.loops).toBe(0);
    expect(now.connections).toBe(0);
    expect(now.timers).toEqual(before.timers);
    expect(now.files).toEqual(before.files);
    expect(now.lines).toEqual(before.lines);
    expect(now.started).toEqual(before.started);
    expect([now.sent, now.agents]).toEqual([before.sent, before.agents]);
    expect(now.read.filter(path => path.includes("operator-files"))).toEqual([]);
  });

  it("costs a look at the host's records, and no more for a Swarm in Shadow than on a host without one", async () => {
    beforeActivation();
    const none = await use("settings, no enrolled Swarm"), shadow = await use("a Swarm in Shadow"), before = { none: none.cost, shadow: shadow.cost };
    vi.restoreAllMocks();
    const now = { none: await use("settings, no enrolled Swarm"), shadow: await use("a Swarm in Shadow") };
    /** Each look asks Paseo once for its Projects and Workspaces. Waking and looking for the kernel's side are one look each. */
    const extra = { "first call": 1, read: 2, feed: 2, "session opens": 1, message: 0, "turn ends": 1, apply: 0, spawn: 1, terminate: 0, "stop all": 0, archive: 0 };
    const more = (after: Record<string, [number, number]>, earlier: Record<string, [number, number]>) =>
      Object.fromEntries(Object.entries(after).map(([name, [looks]]) => [name, looks - earlier[name]![0]]));
    expect(more(now.none.cost, before.none)).toEqual(extra);
    expect(more(now.shadow.cost, before.shadow)).toEqual(extra);
    // Without a fence there is nothing to find, so even the settings stay unread.
    expect(now.shadow.settings).toBe(0);
  });

  it("works on Paseo while the kernel settings cannot be read", async () => {
    const x = await setup("a Swarm in Shadow");
    x.settings.mockRejectedValue(new Error("The fixture settings are damaged."));
    const tools = await x.open(x.lead.id);
    for (const [name, input] of [["team_send_message", { toMemberId: "coder-a", threadId: "thread", summary: "Hello", body: "Hello." }],
      ["swarm_spawn_member", { memberId: "helper", role: { id: "helper-role", name: "Helper", promptBody: "Help.", grants: [] }, launchSnapshot: { provider: "claude", model: "sonnet", modeId: "default" } }],
      ["swarm_terminate_member", { memberId: "helper" }]] as const) {
      const answer = await tools.get(name)!(input);
      expect(answer.isError, `${name}: ${answer.text}`).toBeFalsy();
    }
    await expect(x.call("research.generated.stop-all")).resolves.toEqual({ terminated: [], failed: [] });
    await expect(x.call("research.feed")).resolves.toBeDefined();
  });
});

describe.skipIf(process.platform !== "linux")("the panel of a Swarm that was never switched", { timeout: 60_000 }, () => {
  const secret = (path: string) => path.includes("operator-files");

  it.each(hosts)("is drawn without a token, a connection or a process on a host with %s", async kind => {
    const x = await setup(kind), open = vi.spyOn(KernelClient.prototype, "openV03"), loop = vi.spyOn(DriverLoop.prototype, "start");
    const files = await tree(x.home);
    host.read.length = host.started.length = 0;
    const missing = kind === "no kernel settings" ? ["kernelHome", "binaryPath", "binarySha256", "operatorTokenPath", "driverTokenPath"] : [];
    const state = x.rpcs().get("kernel.state")!.output.parse(await x.call("kernel.state"));
    expect(state).toMatchObject({ charge: "paseo", enrolled: kind === "a Swarm in Shadow", missing: expect.toSatisfy((list: string[]) => [...list].sort().join() === [...missing].sort().join()) });
    // The form for the settings reads no more, until the user saves values.
    await x.call("kernel.check-settings");
    await x.call("kernel.held");
    expect(host.read.filter(secret)).toEqual([]);
    expect(host.started).toEqual([]);
    expect(open).not.toHaveBeenCalled();
    expect(loop).not.toHaveBeenCalled();
    expect(await tree(x.home)).toEqual(files);
  });

  it("refuses every action on the server, and changes nothing", async () => {
    const x = await setup("a Swarm in Shadow"), files = await tree(x.home);
    const decision = { id: "message:1:d", state: "0".repeat(64), choice: "settled", continuation: "a".repeat(64) };
    expect(await x.call("kernel.start", { to: "native" })).toMatchObject({ state: "refused" });
    expect(await x.call("kernel.start", { to: "kernel", digest: `sha256:${"0".repeat(64)}`, confirmed: [], endBackgroundWork: true })).toEqual({ state: "changed" });
    expect(await x.call("kernel.reload", { agentId: x.lead.id })).toEqual({ state: "not_waiting" });
    expect(await x.call("kernel.decide", decision)).toEqual({ state: "changed" });
    expect(await x.call("kernel.withdraw", decision)).toEqual({ state: "kept" });
    for (const action of ["continue", "cancel", "commands", "prepare_again"]) {
      await x.call("kernel.run", { action });
      await settled();
    }
    expect(await tree(x.home)).toEqual(files);
  });

  it("makes many open panels share what they read from the host", async () => {
    const x = await setup("a Swarm in Shadow");
    const from = x.looks();
    await x.call("kernel.state");
    const alone = x.looks() - from;
    await Promise.all(Array.from({ length: 30 }, () => x.call("kernel.state")));
    // The first look has begun when the others ask, so they share the one after it.
    expect(x.looks() - from).toBeLessThanOrEqual(2 * alone + 1);
  });
});

/** Switching is the user's decision. A new tool has to be added here by hand. */
it.skipIf(process.platform !== "linux")("gives members and the Steward no tool that switches", async () => {
  const x = await setup("a Swarm in Shadow");
  const member = x.f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!;
  const { agentId } = await x.call("research.steward.start", { launch: { provider: "test", model: "m" } });
  const listed = async (id: string) => [...(await x.open(id)).keys()].sort();
  expect(await listed(x.lead.id)).toEqual(["swarm_model_guide", "swarm_propose_model_guide", "swarm_spawn_member", "swarm_terminate_member", "team_send_message"]);
  expect(await listed(member.id)).toEqual(["team_send_message"]);
  expect(await listed(agentId!)).toEqual(["swarm_propose_change", "swarm_steward_context", "swarm_submit_draft"]);
}, 30_000);
