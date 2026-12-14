// Opt-in end-to-end test for the v2 Swarm workflow against the development daemon.
// It only creates idle sessions through the plugin server handlers; it never sends
// a prompt to an agent, so it costs no inference.
//
//   PASEO_HOME="$HOME/.paseo-dev" PASEO_E2E=1 npx vitest run tests/swarm-daemon.e2e.test.ts
//
// Safety (D20): the default target is the development daemon on 127.0.0.1:6768.
// The run is refused if PASEO_URL targets port 6767, a non-loopback host, or if
// PASEO_HOME is unset or points at the production daemon home (~/.paseo).
//
// These tests share one throwaway Project and run in order:
// apply → idempotent re-apply → prompt edit + reset → spawn/terminate/Stop All → destroy.
import { createPaseoClient, type PaseoAgent, type PaseoAgentCreateOptions, type PaseoClient, type PaseoWorkspace } from "@getpaseo/client";
import type { AgentToolContext, PluginHandlerContext } from "@getpaseo/plugin/server";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { stringify } from "yaml";
import { generatedLimit } from "../shared/generated-profiles";
import { LABEL } from "../shared/cleanup";
import { CONFIG_LABEL, MEMBER_LABEL, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
import { SpawnProviderSchema, type SpawnPolicy } from "../shared/spawn-policy";
import { applyResearch, readResearch, resetResearchMember } from "../server/research-team";
import { removeGeneratedMember, createSpawnMemberTool, stopGenerated } from "../server/swarm-spawn";
import { deleteTeam, previewTeamDelete } from "../server/team-directory";
import type { KernelV03Params } from "../server/kernel-client";
import { FRAME_MAX, serializeObject } from "../server/kernel-client/framing";
import { contentDigest } from "../server/primary/content-bundles";
import { settlementManifestDigest } from "../server/primary/settlement";
import { createKernelHome, KernelHarness, resolveExecutable } from "./kernel-client/e2e-harness";
import { operatorPtySkipReason, runKernelPty } from "./kernel-client/operator-pty";

const ENABLED = process.env.PASEO_E2E === "1";
const TARGET_URL = process.env.PASEO_URL ?? "ws://127.0.0.1:6768/ws";
const PRODUCTION_PORT = "6767";
// Run only in a separately assigned dev-daemon slot, with PASEO_E2E=1,
// PASEO_ATK_041=1, SWARM_KERNEL_BIN set, and Vitest's -t ATK-041 filter.
// SWARM_KERNEL_TEST_ROOT=/dev/shm keeps a slow disk from delaying the fixture's kernel.
const ATK_041 = process.env.PASEO_ATK_041 === "1";
const kernelBinary = ATK_041 ? resolveExecutable(process.env.SWARM_KERNEL_BIN) : undefined;
const PRODUCTION_HOME = resolve(homedir(), ".paseo");
const EXPLICIT_HOME = (globalThis as { paseoTestHomeSetup?: { inheritedHome?: string } }).paseoTestHomeSetup?.inheritedHome;

function assertSafeLiveTarget(rawUrl: string) {
  let url: URL;
  try { url = new URL(rawUrl); }
  catch { throw new Error(`PASEO_URL is not a valid WebSocket URL: ${rawUrl}`); }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new Error(`PASEO_URL must use ws: or wss: (received ${url.protocol}).`);
  if (url.port === PRODUCTION_PORT) {
    throw new Error(`Refusing to run the live Swarm e2e against port ${PRODUCTION_PORT}: that is the production daemon. Use the development daemon on ws://127.0.0.1:6768/ws.`);
  }
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) {
    throw new Error(`Refusing to run the live Swarm e2e against non-loopback host ${url.hostname}. Use the development daemon on 127.0.0.1:6768.`);
  }
  // vitest's setup-paseo-home.ts replaces PASEO_HOME with a scratch directory for
  // plugin storage, so the caller's value is the only reliable daemon-home signal.
  // An unset PASEO_HOME resolves to ~/.paseo, which must never be used here.
  const declaredHome = EXPLICIT_HOME ?? join(homedir(), ".paseo");
  if (resolve(declaredHome) === PRODUCTION_HOME) {
    throw new Error(`Refusing to run the live Swarm e2e: PASEO_HOME (${declaredHome}) resolves to the production daemon home ${PRODUCTION_HOME}. Set PASEO_HOME to the development home, for example ${join(homedir(), ".paseo-dev")}.`);
  }
  if (process.env.PASEO_HOME && resolve(process.env.PASEO_HOME) === PRODUCTION_HOME) {
    throw new Error(`Refusing to run the live Swarm e2e when process PASEO_HOME points at the production daemon home ${PRODUCTION_HOME}.`);
  }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function until<T>(label: string, check: () => Promise<T | undefined | null | false>, timeoutMs = 60_000, intervalMs = 250): Promise<T> {
  return (async () => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await check();
      if (value) return value;
      await sleep(intervalMs);
    }
    throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}`);
  })();
}

async function listAllAgents(api: PaseoClient): Promise<PaseoAgent[]> {
  const agents: PaseoAgent[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.agents.list({ filter: { includeArchived: true, includeBackground: true }, page: { limit: 100, cursor } });
    agents.push(...page.entries.map(entry => entry.agent));
    cursor = page.pageInfo?.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
  } while (cursor);
  return agents;
}

async function refreshAgent(api: PaseoClient, agentId: string) {
  return (await api.agents.ref(agentId).refresh())?.agent;
}

async function waitIdle(api: PaseoClient, agentId: string) {
  return until(`agent ${agentId} to become idle`, async () => {
    const agent = await refreshAgent(api, agentId);
    if (agent?.status === "error") throw new Error(`Agent ${agentId} failed: ${agent.lastError ?? "provider error"}`);
    if (agent?.status === "closed") throw new Error(`Agent ${agentId} closed before becoming idle`);
    return agent?.status === "idle" ? agent : undefined;
  });
}

async function waitArchived(api: PaseoClient, agentId: string) {
  return until(`agent ${agentId} to be archived`, async () => {
    const agent = await refreshAgent(api, agentId);
    return agent?.archivedAt ? agent : undefined;
  });
}

type RecordedCreate = { workspaceId: string; options: PaseoAgentCreateOptions };

/** Record the create-time env/labels the plugin asks the daemon for (agent snapshots never expose env). */
function recordCreates(api: PaseoClient, creates: RecordedCreate[]) {
  const originalRef = api.workspaces.ref.bind(api.workspaces);
  api.workspaces.ref = ((workspace: string | PaseoWorkspace) => {
    const handle = originalRef(workspace);
    return new Proxy(handle, {
      get(target, property) {
        if (property === "agents") {
          return new Proxy(target.agents, {
            get(agents, method) {
              if (method === "create") {
                return async (options: PaseoAgentCreateOptions) => {
                  creates.push({ workspaceId: target.id, options });
                  return agents.create(options);
                };
              }
              const value = Reflect.get(agents, method, agents) as unknown;
              return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(agents) : value;
            },
          });
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }) as typeof api.workspaces.ref;
}

type GeneratedRecord = { intent: { members: { id: string }[] }; removed: string[]; file: string };
/** The project-side generated mirror is the retained record of spawns and terminations. */
async function generatedRecords(directory: string): Promise<GeneratedRecord[]> {
  if (!existsSync(directory)) return [];
  const files = await readdir(directory);
  const intents = files.filter(name => /^[\da-f-]{36}\.[1-9]\d*\.json$/.test(name));
  return Promise.all(intents.map(async file => {
    const key = file.slice(0, -5);
    const intent = JSON.parse(await readFile(join(directory, file), "utf8")) as GeneratedRecord["intent"];
    const statusFile = join(directory, `${key}.status.json`);
    const removed = existsSync(statusFile) ? (JSON.parse(await readFile(statusFile, "utf8")) as { removed?: string[] }).removed ?? [] : [];
    return { intent, removed, file };
  }));
}

async function chooseLaunch(api: PaseoClient): Promise<{ provider: string; model: string }> {
  const snapshot = await api.providers.waitForReady({ timeoutMs: 60_000 }).catch(() => api.providers.snapshot());
  const entries = snapshot.entries ?? [];
  const has = (provider: string, model: string) => entries.some(entry => entry.provider === provider && entry.enabled &&
    entry.status === "ready" && (entry.models ?? []).some(choice => choice.id === model && choice.isSelectable !== false));
  const supported = (provider: string) => generatedLimit(provider) !== "unsupported" && SpawnProviderSchema.safeParse(provider).success;
  // Cheap or free routes already present on the dev host. No prompts are sent, so the
  // choice exists to keep any accidental provider work minimal and to exercise a real adapter.
  for (const candidate of [
    { provider: "claude", model: "claude-haiku-5-5" },
    { provider: "claude", model: "claude-haiku-4-5" },
    { provider: "pi", model: "deepseek/deepseek-flash" },
  ]) {
    if (supported(candidate.provider) && has(candidate.provider, candidate.model)) return candidate;
  }
  for (const entry of entries) {
    if (!entry.enabled || entry.status !== "ready" || !supported(entry.provider)) continue;
    const model = (entry.models ?? []).find(choice => choice.isSelectable !== false);
    if (model) return { provider: entry.provider, model: model.id };
  }
  throw new Error("No enabled, ready provider with a selectable model is available for the live Swarm e2e.");
}

describe.skipIf(!ENABLED)("v2 Swarm daemon e2e (zero inference)", () => {
  let api: PaseoClient;
  let root = "";
  let realRoot = "";
  let workspaceId = "";
  let projectId = "";
  let team: ResearchTeam;
  const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const packageName = `swarm-e2e-${nonce}`;
  const packageDirectory = `.agents/swarms/${packageName}`;
  const definitionFile = `${packageDirectory}/swarm.yaml`;
  const stateFile = `.agents/paseo-agent-swarm/${teamId()}/PROJECT_STATE.md`;
  const runtimeFile = `.agents/.runtime/paseo-agent-swarm/${teamId()}.json`;
  const generatedDirectory = `.agents/paseo-agent-swarm/${teamId()}/generated`;
  const stateSentinel = `<!-- swarm-daemon-e2e sentinel ${nonce} -->`;
  const creates: RecordedCreate[] = [];
  let leadAgentId = "";
  let workerAgentId = "";

  function teamId() { return `e2e-${nonce}`; }
  const context = () => ({ paseo: api as unknown as PluginHandlerContext["paseo"] });
  const absolute = (path: string) => join(realRoot, path);

  beforeAll(async () => {
    assertSafeLiveTarget(TARGET_URL);
    if (ATK_041 && (!kernelBinary || operatorPtySkipReason)) {
      throw new Error(operatorPtySkipReason ?? "ATK-041 requires an executable SWARM_KERNEL_BIN.");
    }
    if (ATK_041 && (TARGET_URL !== "ws://127.0.0.1:6768/ws" ||
        !EXPLICIT_HOME || realpathSync(EXPLICIT_HOME) !== join(realpathSync(homedir()), ".paseo-dev"))) {
      throw new Error("ATK-041 requires the development daemon at ~/.paseo-dev on 127.0.0.1:6768.");
    }
    api = createPaseoClient({ url: TARGET_URL, reconnect: { enabled: false }, connectTimeoutMs: 10_000, clientId: `swarm-e2e-${nonce}` });
    await api.connect();
    root = await mkdtemp(join(realpathSync(tmpdir()), `paseo-swarm-e2e-${nonce}-`));
    realRoot = realpathSync(root);
    execFileSync("git", ["init", "-q", root]);

    const launch = await chooseLaunch(api);
    const provider = SpawnProviderSchema.parse(launch.provider);
    const spawnPolicy: SpawnPolicy = {
      autoApprove: true, maxGeneratedMembers: 2, maxDepth: 2, allowedProviders: [provider],
      rate: { windowMinutes: 60, maxSpawns: 2 },
    };
    team = {
      version: 2,
      id: teamId(),
      goal: "Live Swarm daemon e2e with no inference",
      workspace: `Swarm E2E ${nonce}`,
      commonPromptFiles: ["prompts/common.md"],
      orchestratorMemberId: "lead",
      spawnPolicy,
      roles: [
        { id: "lead", name: "Lead", promptFiles: ["prompts/lead.md"], grants: [{ capability: "swarm.spawn" }] },
        { id: "worker", name: "Worker", promptFiles: ["prompts/worker.md"] },
      ],
      members: [
        { id: "lead", roleId: "lead", launchSnapshot: { provider, model: launch.model } },
        { id: "worker", roleId: "worker", launchSnapshot: { provider, model: launch.model } },
      ],
    };
    await mkdir(absolute(`${packageDirectory}/prompts`), { recursive: true });
    for (const name of ["common", "lead", "worker"]) {
      await writeFile(absolute(`${packageDirectory}/prompts/${name}.md`), `# ${name}\n\nSynthetic prompt for the Swarm daemon e2e ${nonce}. Do not run inference.\n`);
    }
    await writeFile(absolute(definitionFile), stringify(team));
    const workspace = await api.workspaces.create({ title: team.workspace, source: { kind: "directory", path: root } });
    workspaceId = workspace.id;
    const refreshed = await workspace.refresh();
    if (!refreshed?.projectId) throw new Error("The temporary workspace has no Project id");
    projectId = refreshed.projectId;
    recordCreates(api, creates);
    const applied = await applyResearch({ workspaceId, team, bindings: {} }, context());
    leadAgentId = applied.orchestratorAgentId;
    const firstRead = await readResearch({ workspaceId }, context());
    if (firstRead.errors.length) throw new Error(firstRead.errors.join("\n"));
    const worker = firstRead.members.find(member => member.id === "worker");
    if (!worker?.agentId) throw new Error("Apply did not create the worker session");
    workerAgentId = worker.agentId;
    await Promise.all([waitIdle(api, leadAgentId), waitIdle(api, workerAgentId)]);
  }, 180_000);

  afterAll(async () => {
    const report: { remainingAgents?: string[]; workspaceErrors?: string[]; error?: string } = {};
    try {
      if (api && (workspaceId || root)) {
        const workspaces = (await api.workspaces.list().catch(() => null))?.entries ?? [];
        const workspaceIds = new Set(workspaces.filter(workspace =>
          workspace.id === workspaceId || (projectId && workspace.projectId === projectId) || (realRoot && workspace.projectRootPath === realRoot))
          .map(workspace => workspace.id));
        if (workspaceId) workspaceIds.add(workspaceId);
        for (let round = 0; round < 20; round++) {
          const active = (await listAllAgents(api)).filter(agent => !agent.archivedAt && workspaceIds.has(agent.workspaceId ?? ""));
          if (!active.length) break;
          await Promise.allSettled(active.map(agent => api.agents.ref(agent.id).archive()));
          await sleep(250);
        }
        const remaining = (await listAllAgents(api)).filter(agent => !agent.archivedAt && workspaceIds.has(agent.workspaceId ?? ""));
        report.remainingAgents = remaining.map(agent => agent.id);
        const errors: string[] = [];
        for (const id of workspaceIds) {
          const result = await api.workspaces.archive(id).catch(error => { errors.push(`${id}: ${String(error)}`); return null; });
          if (result?.error) errors.push(`${id}: ${result.error}`);
        }
        if (errors.length) report.workspaceErrors = errors;
      }
    } catch (error) {
      report.error = String(error);
    } finally {
      if (root) await rm(root, { recursive: true, force: true }).catch(() => {});
      if (api) await api.close().catch(() => {});
      console.log(`Swarm e2e cleanup: ${JSON.stringify(report)}`);
      if (report.remainingAgents?.length) throw new Error(`Cleanup left active agents in the temporary Project: ${report.remainingAgents.join(", ")}`);
    }
  }, 120_000);

  it("Apply creates labelled, idle member sessions with team env and state", async () => {
    const read = await readResearch({ workspaceId }, context());
    expect(read.errors).toEqual([]);
    expect(read.file).toBe(definitionFile);
    expect(read.members).toHaveLength(2);
    const lead = read.members.find(member => member.id === "lead")!;
    const worker = read.members.find(member => member.id === "worker")!;
    expect(lead.agentId).toBe(leadAgentId);
    expect(worker.agentId).toBe(workerAgentId);
    expect(lead.pending).toBe(false);
    expect(worker.pending).toBe(false);
    expect(lead.status).toBe("idle");
    expect(worker.status).toBe("idle");
    expect(read.identities[leadAgentId]).toBe("lead");
    expect(read.identities[workerAgentId]).toBe("worker");
    expect(existsSync(absolute(runtimeFile))).toBe(true);
    const runtime = JSON.parse(await readFile(absolute(runtimeFile), "utf8")) as { workspaceId: string; members: { id: string; agentId: string }[] };
    expect(runtime.workspaceId).toBe(workspaceId);
    expect(runtime.members.map(member => [member.id, member.agentId])).toEqual(expect.arrayContaining([["lead", leadAgentId], ["worker", workerAgentId]]));
    expect(existsSync(absolute(stateFile))).toBe(true);
    expect(await readFile(absolute(stateFile), "utf8")).toContain("# Project State");

    const created = creates.filter(call => call.options.labels?.[TEAM_LABEL] === team.id);
    expect(created).toHaveLength(2);
    const stateDirectory = join(realRoot, `.agents/paseo-agent-swarm/${team.id}`);
    for (const [memberId, agentId] of [["lead", leadAgentId], ["worker", workerAgentId]] as const) {
      const call = created.find(entry => entry.options.labels?.[MEMBER_LABEL] === memberId)!;
      expect(call.workspaceId).toBe(workspaceId);
      expect(call.options.labels).toMatchObject({ [TEAM_LABEL]: team.id, [MEMBER_LABEL]: memberId, role: memberId });
      expect(call.options.labels?.[CONFIG_LABEL]).toBeTruthy();
      expect(call.options.env?.["PASEO_TEAM_STATE_DIR"]).toBe(stateDirectory);
      expect(call.options.env?.["PASEO_TEAM_PROMPTS_DIR"]).toBe(join(stateDirectory, "prompts"));
      expect(call.options.config.provider).toBe(`${team.members.find(member => member.id === memberId)!.launchSnapshot.provider}/${team.members.find(member => member.id === memberId)!.launchSnapshot.model}`);
      expect(call.options.config.systemPrompt).toContain(`Your member ID: ${memberId}.`);
      const snapshot = await refreshAgent(api, agentId);
      expect(snapshot?.workspaceId).toBe(workspaceId);
      expect(snapshot?.labels[TEAM_LABEL]).toBe(team.id);
      expect(snapshot?.labels[MEMBER_LABEL]).toBe(memberId);
      expect(snapshot?.labels[CONFIG_LABEL]).toBeTruthy();
      if (memberId === "lead") expect(snapshot?.labels[LABEL]).toBe("orchestrator");
      else expect(snapshot?.labels[LABEL]).toBeUndefined();
      expect(snapshot?.provider).toBe(team.members.find(member => member.id === memberId)!.launchSnapshot.provider);
      expect(snapshot?.model).toBe(team.members.find(member => member.id === memberId)!.launchSnapshot.model);
    }
  }, 60_000);

  it("re-applying reuses the same sessions and preserves existing project state", async () => {
    const before = await readResearch({ workspaceId }, context());
    await writeFile(absolute(stateFile), `# Project State\n\n${stateSentinel}\n`);
    const reapplied = await applyResearch({ workspaceId, team, bindings: {} }, context());
    expect(reapplied.orchestratorAgentId).toBe(leadAgentId);
    expect(reapplied.staleSessionsArchived).toBeUndefined();
    const after = await readResearch({ workspaceId }, context());
    expect(after.errors).toEqual([]);
    expect(after.members.map(member => member.agentId)).toEqual(before.members.map(member => member.agentId));
    const live = (await listAllAgents(api)).filter(agent => !agent.archivedAt && agent.workspaceId === workspaceId &&
      agent.labels[TEAM_LABEL] === team.id && ["lead", "worker"].includes(agent.labels[MEMBER_LABEL] ?? ""));
    expect(live).toHaveLength(2);
    expect(await readFile(absolute(stateFile), "utf8")).toContain(stateSentinel);
  }, 120_000);

  it("a prompt edit marks the member pending; reset alone replaces that session without duplicates", async () => {
    const workerPrompt = absolute(`${packageDirectory}/prompts/worker.md`);
    const original = await readFile(workerPrompt, "utf8");
    await writeFile(workerPrompt, `${original}\nEdited for the pending check ${nonce}.\n`);
    const edited = await readResearch({ workspaceId }, context());
    expect(edited.members.find(member => member.id === "worker")?.pending).toBe(true);
    expect(edited.members.find(member => member.id === "lead")?.pending).toBe(false);

    const oldWorker = workerAgentId;
    const reset = await resetResearchMember({ workspaceId, memberId: "worker" }, context());
    expect(reset.agentId).not.toBe(oldWorker);
    await waitArchived(api, oldWorker);
    await waitIdle(api, reset.agentId);
    const afterReset = await readResearch({ workspaceId }, context());
    expect(afterReset.members.find(member => member.id === "worker")?.agentId).toBe(reset.agentId);
    expect(afterReset.members.find(member => member.id === "worker")?.pending).toBe(false);
    expect(afterReset.members.find(member => member.id === "lead")?.agentId).toBe(leadAgentId);

    // TASK-049 regression: the next Apply must not fail with "Multiple sessions".
    const reapplied = await applyResearch({ workspaceId, team, bindings: {} }, context());
    expect(reapplied.orchestratorAgentId).toBe(leadAgentId);
    const afterApply = await readResearch({ workspaceId }, context());
    expect(afterApply.members.find(member => member.id === "worker")?.agentId).toBe(reset.agentId);
    const liveWorker = (await listAllAgents(api)).filter(agent => !agent.archivedAt && agent.workspaceId === workspaceId &&
      agent.labels[TEAM_LABEL] === team.id && agent.labels[MEMBER_LABEL] === "worker");
    expect(liveWorker).toHaveLength(1);
    expect(liveWorker[0]!.id).toBe(reset.agentId);
    workerAgentId = reset.agentId;
  }, 120_000);

  async function requestSpawn(suffix: string) {
    const scope = {
      projectRoot: realRoot, workspaceId, teamId: team.id, senderMemberId: "lead", senderAgentId: leadAgentId,
      paseo: api as unknown as AgentToolContext["paseo"],
    };
    const input = {
      memberId: `generated-${suffix}`,
      name: `Generated ${suffix}`,
      role: { id: `generated-role-${suffix}`, name: `Generated ${suffix}`, promptBody: `Synthetic generated Role ${suffix} for ${nonce}. Do nothing.`, grants: [] },
      launchSnapshot: { provider: team.members[0]!.launchSnapshot.provider, model: team.members[0]!.launchSnapshot.model },
    };
    const result = await createSpawnMemberTool(scope).execute(input, {
      agent: { id: leadAgentId, workspaceId } as AgentToolContext["agent"],
      paseo: api as unknown as AgentToolContext["paseo"],
      signal: new AbortController().signal,
    });
    const outcome = result.structuredContent as { status: string; memberId: string; agentId: string } | undefined;
    if (!outcome || (result.isError && outcome.status !== "refused")) throw new Error(result.text ?? "spawn failed");
    return outcome;
  }

  it.skipIf(!ATK_041)(
    "ATK-041 blocks parentless import and binds a real generated session to the approved lineage", async () => {
      if (!kernelBinary) throw new Error("ATK-041 requires SWARM_KERNEL_BIN.");
      const generated = await requestSpawn("import");
      expect(generated.status).toBe("spawned");
      await waitIdle(api, generated.agentId);
      const read = await readResearch({ workspaceId }, context());
      expect(read.errors).toEqual([]);
      expect(read.generatedMembers).toEqual(expect.arrayContaining([expect.objectContaining({ id: generated.memberId })]));

      // Only this disposable kernel fixture changes authority. The dev-daemon plugin stays native.
      const home = await createKernelHome("paseo-atk-041-");
      const kernel = new KernelHarness(kernelBinary, home);
      onTestFinished(() => kernel.dispose(), 15_000);
      await kernel.prepare();
      const operatorCredential = await kernel.createOperator();
      const driverCredential = await kernel.createDriver(operatorCredential);
      await kernel.start();
      const operator = await kernel.client("operator", operatorCredential.token, { versions: ["0.3"] }).openV03();
      const placement = { project_ref: projectId, workspace_ref: workspaceId };
      const registration = await operator.request("swarm.register", {
        locator: projectId, team_id: team.id, operation_id: "atk-041-register",
        registration: { ...placement, team_title: team.workspace },
      });
      expect(registration.created).toBe(true);
      const swarm = { swarm_id: registration.swarm_id };
      const provider = team.members[0]!.launchSnapshot.provider;
      const generatedRole = "generated-role-import";
      const policy: KernelV03Params<"policy.commit">["policy"] = {
        format: 1, orchestrator_member_id: "lead",
        roles: [{ role_id: "lead" }, { role_id: "worker" }, { role_id: generatedRole, grants: [] }],
        members: [
          { member_id: "lead", role_id: "lead", provider },
          { member_id: "worker", role_id: "worker", provider },
          { member_id: generated.memberId, role_id: generatedRole, provider, parent_member_id: "lead" },
        ],
        concurrency: { per_provider: {}, expiry_minutes: 30 },
      };
      const policyDigest = (value: typeof policy) => contentDigest(serializeObject(value, FRAME_MAX, true));
      const baseline = await operator.request("policy.commit", {
        ...swarm, expected_revision: 0, digest: policyDigest(policy), policy, operation_id: "atk-041-baseline",
      });
      const { record, lineage_revision } = await operator.request("swarm.mode.get", swarm);
      const resultingPolicy = { ...policy, members: policy.members.filter(member => !member.parent_member_id) };
      const begin: KernelV03Params<"swarm.mode.begin"> = {
        ...swarm, operation_id: "atk-041-begin", to: "kernel", expected_mode_revision: record.mode_revision,
        expected_policy_revision: baseline.revision, expected_lineage_revision: lineage_revision,
        expected_placement_revision: record.placement_revision, expected_driver_epoch: record.driver_epoch,
        drain_timeout_ms: 60_000,
        host: { control_revision: 1, worker_ref: "atk-041-fixture", barrier: { closed_at_ms: Date.now(), workers_quiesced: true } },
        manifest_count: 0, manifest_digest: settlementManifestDigest([]), placement, import: [generated.memberId],
        parentless_generated: [], confirmed_differences: [], resulting_policy_digest: policyDigest(resultingPolicy),
        drivers: [driverCredential.principalId], last_native_seq: 0,
      };
      await expect(operator.request("swarm.mode.begin", begin)).rejects.toMatchObject({ reason: "approval_required" });

      const passphrase = randomBytes(24).toString("base64url");
      await runKernelPty(kernelBinary, home, ["operator", "passphrase", "set", "--id", operatorCredential.principalId],
        ["New passphrase: ", "Repeat the new passphrase: "], passphrase);
      const approveBegin = async (params: typeof begin) => {
        const file = join(home, `${params.operation_id}.json`);
        await writeFile(file, JSON.stringify({ format: 1, operator: operatorCredential.principalId, kind: "operation",
          method: "swarm.mode.begin", params, receipt: join(home, `${params.operation_id}-receipt.json`) }), { mode: 0o600, flag: "wx" });
        await runKernelPty(kernelBinary, home, ["operator", "approve", "--request", file], ["Passphrase: "], passphrase);
      };
      const parentless = { ...begin, operation_id: "atk-041-parentless", parentless_generated: [generated.memberId] };
      await approveBegin(parentless);
      await expect(operator.request("swarm.mode.begin", parentless)).rejects.toMatchObject({ reason: "parentless_member" });
      await expect(operator.request("swarm.mode.get", swarm)).resolves.toMatchObject({ record: { authority: "native" } });

      await approveBegin(begin);
      const transition = await operator.request("swarm.mode.begin", begin);
      await operator.request("swarm.mode.commit", {
        transition_id: transition.transition_id, operation_id: "atk-041-commit",
        bindings: [{ member_id: generated.memberId, driver_id: driverCredential.principalId,
          binding: { kind: "paseo", agent_id: generated.agentId } }],
      });
      const active = await operator.request("swarm.status", swarm);
      expect(active).toMatchObject({ record: { authority: "kernel" } });
      expect(active.members).toEqual(expect.arrayContaining([expect.objectContaining({ member_id: generated.memberId, state: "active" })]));
      const migratedPolicy = await operator.request("policy.get", swarm);
      expect(migratedPolicy.policy.members.map(member => member.member_id)).not.toContain(generated.memberId);
      expect((await refreshAgent(api, generated.agentId))?.labels[MEMBER_LABEL]).toBe(generated.memberId);
    }, 180_000,
  );

  it("spawns two members, refuses an over-rate request, then stops generated members", async () => {
    const spawn = async (suffix: string) => {
      const outcome = await requestSpawn(suffix);
      expect(outcome.status).toBe("spawned");
      await waitIdle(api, outcome.agentId);
      return outcome;
    };

    const first = await spawn("one");
    const afterSpawn = await readResearch({ workspaceId }, context());
    expect(afterSpawn.errors).toEqual([]);
    expect(afterSpawn.generatedMembers?.map(member => member.id)).toContain(first.memberId);
    expect((await refreshAgent(api, first.agentId))?.labels[MEMBER_LABEL]).toBe(first.memberId);

    await removeGeneratedMember({ workspaceId, memberId: first.memberId }, context());
    await waitArchived(api, first.agentId);
    const afterTerminate = await readResearch({ workspaceId }, context());
    expect(afterTerminate.generatedMembers?.map(member => member.id)).not.toContain(first.memberId);
    const records = await generatedRecords(absolute(generatedDirectory));
    const firstRecord = records.find(record => record.intent.members.some(member => member.id === first.memberId));
    expect(firstRecord, "the terminated member keeps its generated record").toBeDefined();
    expect(firstRecord!.removed).toContain(first.memberId);
    expect(existsSync(absolute(join(generatedDirectory, firstRecord!.file)))).toBe(true);

    const second = await spawn("two");
    const refused = await requestSpawn("three");
    expect(refused).toMatchObject({
      status: "refused", reasons: ["rate"], reason: expect.stringContaining("rate limit"), nextAvailableAt: expect.any(String),
    });
    expect(await requestSpawn("three")).toEqual(refused);
    const atCapacity = await readResearch({ workspaceId }, context());
    expect(atCapacity.spawnRateStatus).toMatchObject({ used: 2, maxSpawns: 2, windowMinutes: 60 });
    expect(atCapacity.generatedMembers?.map(member => member.id)).toEqual([second.memberId]);
    const stopped = await stopGenerated({ workspaceId }, context());
    expect(stopped.failed).toEqual([]);
    expect(stopped.terminated).toContain(second.memberId);
    await waitArchived(api, second.agentId);
    const afterStop = await readResearch({ workspaceId }, context());
    expect(afterStop.generatedMembers?.map(member => member.id)).not.toContain(second.memberId);
    expect(afterStop.team?.spawnPolicy?.autoApprove).toBe(false);
    expect(afterStop.team?.spawnPolicy?.rate).toEqual(team.spawnPolicy?.rate);
    const stoppedRecord = (await generatedRecords(absolute(generatedDirectory))).find(record => record.intent.members.some(member => member.id === second.memberId));
    expect(stoppedRecord).toBeDefined();
    expect(stoppedRecord!.removed).toContain(second.memberId);
  }, 180_000);

  it("destroy preview then delete archives sessions, removes the definition and respects keepRecords", async () => {
    const preview = await previewTeamDelete({ projectId, file: definitionFile }, context());
    expect(preview.sessions.count).toBe(2);
    expect(new Set(preview.sessions.memberIds)).toEqual(new Set(["lead", "worker"]));
    expect(preview.configPaths).toContain(definitionFile);
    expect(preview.recordPaths).toContain(stateFile);

    const deleted = await deleteTeam({ projectId, file: definitionFile, keepRecords: true }, context());
    expect(deleted.failures).toEqual([]);
    expect(deleted.archived).toBe(2);
    expect(deleted.files).toEqual([definitionFile]);
    expect(deleted.keptRecordPaths).toContain(stateFile);
    expect(existsSync(absolute(definitionFile))).toBe(false);
    expect(existsSync(absolute(runtimeFile))).toBe(false);
    expect(existsSync(absolute(`.agents/paseo-agent-swarm/${team.id}/prompts`))).toBe(false);
    expect(existsSync(absolute(stateFile))).toBe(true);
    await Promise.all([waitArchived(api, leadAgentId), waitArchived(api, workerAgentId)]);

    // Restore only the saved definition (no Apply, no sessions) to exercise the other keepRecords branch.
    await writeFile(absolute(definitionFile), stringify(team));
    const removedRecords = await deleteTeam({ projectId, file: definitionFile, keepRecords: false }, context());
    expect(removedRecords.failures).toEqual([]);
    expect(removedRecords.archived).toBe(0);
    expect(removedRecords.keptRecordPaths).toEqual([]);
    expect(existsSync(absolute(stateFile))).toBe(false);
    expect(existsSync(absolute(`.agents/paseo-agent-swarm/${team.id}`))).toBe(false);
    expect(existsSync(absolute(definitionFile))).toBe(false);
  }, 120_000);
});
