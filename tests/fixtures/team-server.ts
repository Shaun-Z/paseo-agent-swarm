import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMBER_LABEL, TEAM_LABEL } from "../../shared/research-team";
import { hold, type Hold } from "./async";

/** An agent as the team RPCs see it: identity labels plus the snapshot fields they read. */
export type FixtureAgent = {
  id: string;
  workspaceId: string | null;
  labels: Record<string, string>;
  provider: string;
  model: string | null;
  currentModeId: string | null;
  thinkingOptionId: string | null;
  effectiveThinkingOptionId: string | null;
  status: string;
  archivedAt: string | null;
  requiresAttention: boolean;
};
export type FixtureProject = { id: string; name: string; root: string };
export type FixtureWorkspace = {
  id: string;
  projectId: string;
  projectRootPath: string;
  workspaceDirectory: string;
  workspaceKind: string;
  name: string;
  title: string;
  archivingAt: string | null;
};
export type FixtureSend = { agentId: string; text: string; options?: unknown };
/** Host API calls that a concurrency test may hold mid-flight with a deferred promise. */
export type GateName = "providersSnapshot" | "projectsList" | "workspacesList" | "workspaceRefresh" | "agentsList" | "archive";
export type FixtureCreate = { labels: Record<string, string>; config: Record<string, unknown>; workspaceId: string };

/**
 * Stateful stand-in for the Paseo host API behind the v2 team RPCs and the
 * session-open hook. The repository fixture mirrors what the plugin reads:
 * projects, workspaces (with `workspaceDirectory`), agents and their labels.
 */
export interface ServerFixture {
  root: string;
  projects: FixtureProject[];
  workspaces: FixtureWorkspace[];
  agents: FixtureAgent[];
  sends: FixtureSend[];
  creates: FixtureCreate[];
  /** Workspace ids archived through the host API, in call order. */
  workspaceArchives: string[];
  reloads: string[];
  ctx: PluginHandlerContext & { signal: AbortSignal };
  addProject(id: string): Promise<string>;
  addWorkspace(input: { id: string; projectId?: string; title: string; rootPath?: string; directory?: string; archivingAt?: string | null }): FixtureWorkspace;
  addAgent(input: { id: string; workspaceId: string | null; labels?: Record<string, string>; archivedAt?: string | null }): FixtureAgent;
  /** Make the next workspace archive fail, like a host that refuses it. */
  failWorkspaceArchive(id: string | null): void;
  /** Make the next workspace archive resolve with an error payload instead of throwing. */
  failWorkspaceArchiveResult(id: string | null, error?: string): void;
  /** Replace the provider snapshot payload, e.g. with a compact-only shape. */
  setProvidersSnapshot(payload: unknown): void;
  /** Make the next archive of this agent fail, like a busy or offline session. */
  failArchiveFor(agentId: string | null): void;
  /**
   * Hold one host API call: the code under test parks inside the call and `reached` resolves
   * when it arrived, so a test can start contenders knowing the Project lock is held.
   */
  hold(name: GateName): Hold;
  /** Register an additional Project id for an already existing root (for example a symlinked path). */
  addProjectAt(id: string, root: string): FixtureProject;
  cleanup(): Promise<void>;
}

export async function createServerFixture(): Promise<ServerFixture> {
  const owner = await realpath(await mkdtemp(join(tmpdir(), "paseo-team-server-")));
  const cleanupRoots = [owner];
  const projects: FixtureProject[] = [{ id: "prj_1", name: "Demo", root: owner }];
  const workspaces: FixtureWorkspace[] = [];
  const agents: FixtureAgent[] = [];
  const sends: FixtureSend[] = [];
  const creates: FixtureCreate[] = [];
  const workspaceArchives: string[] = [];
  let archiveFailure: string | null = null, workspaceArchiveFailure: string | null = null;
  let providersSnapshot: unknown;
  let workspaceArchiveResult: { id: string; error: string } | null = null;
  const gates: Partial<Record<GateName, Hold>> = {};
  const wait = async (name: GateName) => {
    const gate = gates[name];
    if (!gate) return;
    gate.markReached();
    await gate.wait;
  };

  await mkdir(join(owner, "prompts"), { recursive: true });
  for (const name of ["common", "anchor", "programmer"]) await writeFile(join(owner, `prompts/${name}.md`), `${name} standing instructions`);

  const addWorkspace = ({ id, projectId = "prj_1", title, rootPath, directory, archivingAt = null }: { id: string; projectId?: string; title: string; rootPath?: string; directory?: string; archivingAt?: string | null }) => {
    const project = projects.find(entry => entry.id === projectId) ?? projects[0]!;
    const workspace: FixtureWorkspace = {
      id, projectId: project.id, projectRootPath: rootPath ?? project.root, workspaceDirectory: directory ?? rootPath ?? project.root,
      workspaceKind: "directory", name: id, title, archivingAt,
    };
    workspaces.push(workspace);
    return workspace;
  };
  addWorkspace({ id: "wks", title: "research" });

  const addAgent = ({ id, workspaceId, labels = {}, archivedAt = null }: { id: string; workspaceId: string | null; labels?: Record<string, string>; archivedAt?: string | null }): FixtureAgent => {
    const agent: FixtureAgent = {
      id, workspaceId, labels: { ...labels }, provider: "test", model: "m", currentModeId: null,
      thinkingOptionId: null, effectiveThinkingOptionId: null, status: "idle", archivedAt, requiresAttention: false,
    };
    agents.push(agent);
    return agent;
  };
  const archive = async (id: string) => {
    await wait("archive");
    if (archiveFailure === id) { archiveFailure = null; throw new Error("agent is busy"); }
    const agent = agents.find(entry => entry.id === id);
    if (!agent) throw new Error(`Unknown agent ${id}`);
    agent.archivedAt = "now";
    return { archivedAt: "now" };
  };
  const create = async (workspaceId: string, options: { config: { provider: string }; labels?: Record<string, string>; agentId?: string; metadata?: Record<string, unknown> }) => {
    const selected = options.config.provider, slash = selected.indexOf("/");
    const agent = addAgent({ id: options.agentId ?? `agent-${agents.length + 1}`, workspaceId, labels: options.labels ?? {} });
    if (options.metadata) (agent as FixtureAgent & { metadata?: Record<string, unknown> }).metadata = { ...options.metadata };
    agent.provider = selected.slice(0, slash);
    agent.model = selected.slice(slash + 1);
    creates.push({ labels: { ...(options.labels ?? {}) }, config: options.config as unknown as Record<string, unknown>, workspaceId });
    return { id: agent.id };
  };

  const reloads: string[] = [];
  const paseo = {
    projects: { list: async () => { await wait("projectsList"); return { projects: projects.map(project => ({ projectId: project.id, projectRootPath: project.root, projectDisplayName: project.name, projectCustomName: null })) }; } },
    workspaces: {
      list: async () => { await wait("workspacesList"); return { entries: workspaces.map(workspace => ({ ...workspace })) }; },
      create: async ({ title }: { title: string }) => {
        const created = addWorkspace({ id: `wks-${workspaces.length + 1}`, title });
        return { id: created.id };
      },
      ref: (id: string) => ({
        refresh: async () => { await wait("workspaceRefresh"); return workspaces.find(entry => entry.id === id) ?? null; },
        agents: { create: (options: { config: { provider: string }; labels?: Record<string, string>; agentId?: string; metadata?: Record<string, unknown> }) => create(id, options) },
        setTitle: async (title: string) => {
          const workspace = workspaces.find(entry => entry.id === id);
          if (workspace) { workspace.title = title; workspace.name = title; }
          return { title };
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          const workspace = workspaces.find(entry => entry.id === id) as (FixtureWorkspace & { metadata?: Record<string, unknown> }) | undefined;
          if (!workspace) return;
          const metadata = { ...workspace.metadata };
          for (const [key, value] of Object.entries(patch)) { if (value === null) delete metadata[key]; else metadata[key] = value; }
          workspace.metadata = metadata;
        },
        archive: async () => {
          await wait("archive");
          if (workspaceArchiveFailure === id) { workspaceArchiveFailure = null; throw new Error("workspace is busy"); }
          if (workspaceArchiveResult?.id === id) { const error = workspaceArchiveResult.error; workspaceArchiveResult = null; return { error }; }
          const workspace = workspaces.find(entry => entry.id === id);
          if (!workspace) throw new Error(`Unknown workspace ${id}`);
          workspaceArchives.push(id);
          workspace.archivingAt = "now";
          return { archivedAt: "now" };
        },
      }),
    },
    agents: {
      list: async () => { await wait("agentsList"); return { entries: agents.map(agent => ({ agent })) }; },
      ref: (id: string) => ({
        refresh: async () => { const agent = agents.find(entry => entry.id === id); return agent ? { agent } : null; },
        commands: async () => ({ commands: [], error: null }),
        archive: () => archive(id),
        reload: async () => { reloads.push(id); return null; },
        setMetadata: async (patch: Record<string, unknown>) => {
          const agent = agents.find(entry => entry.id === id) as (FixtureAgent & { metadata?: Record<string, unknown> }) | undefined;
          if (agent) agent.metadata = { ...agent.metadata, ...patch };
        },
        timeline: { refetch: async () => ({ entries: [] }) },
        send: async (text: string, options?: unknown) => { sends.push({ agentId: id, text, options }); },
      }),
    },
    providers: {
      snapshot: async () => {
        await wait("providersSnapshot");
        if (providersSnapshot) return providersSnapshot;
        return { entries: ["test", "other"].map(provider => ({
          provider, enabled: true, status: "ready",
          models: [{ id: "m", label: "M" }, { id: "alternative", label: "Alternative" }],
          modes: [{ id: "auto" }],
        })) };
      },
      listFeatures: async ({ provider }: { provider: string }) => ({ provider, requestId: "features", fetchedAt: new Date().toISOString(), error: null, features: [] }),
    },
    config: { get: async () => ({ config: { agentProfiles: [] } }) },
  };

  return {
    root: owner, projects, workspaces, agents, sends, creates, workspaceArchives, reloads,
    ctx: { paseo, signal: new AbortController().signal } as unknown as PluginHandlerContext & { signal: AbortSignal },
    async addProject(id: string) {
      const root = await realpath(await mkdtemp(join(tmpdir(), `paseo-${id}-`)));
      cleanupRoots.push(root);
      projects.push({ id, name: id, root });
      return root;
    },
    addWorkspace,
    addAgent,
    failArchiveFor(agentId) { archiveFailure = agentId; },
    setProvidersSnapshot(payload) { providersSnapshot = payload; },
    failWorkspaceArchive(id) { workspaceArchiveFailure = id; },
    failWorkspaceArchiveResult(id, error = "native archive refused") { workspaceArchiveResult = id ? { id, error } : null; },
    hold(name) { const gate = hold(); gates[name] = gate; return gate; },
    addProjectAt(id, root) { const project = { id, name: id, root }; projects.push(project); return project; },
    cleanup: async () => { await Promise.all(cleanupRoots.splice(0).map(root => rm(root, { recursive: true, force: true }))); },
  };
}

export const teamLabels = (teamId: string, memberId: string) => ({ [TEAM_LABEL]: teamId, [MEMBER_LABEL]: memberId });
