import { readdir, realpath } from "./guarded-files";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { DRAFTER_LABEL, DRAFTER_TEMP_LABEL, draftLaunchIssues, researchDraftCancelRpc, researchDraftContextRpc, researchDraftStartRpc, researchDraftStatusRpc } from "../shared/swarm-draft";
import { LaunchSchema } from "../shared/research-team";
import { proposalSecretIssues } from "../shared/swarm-proposal";
import { launchCatalog } from "./launch-catalog";
import { allPages } from "./pagination";
import { researchContext, withProjectWriteLock } from "./research-team";
import { createDraftFile, readStoredCreateDraft } from "./create-draft-store";
import { continuousLaunch, removeStewardDraft, STEWARD_TITLE, stewardDraft, stewardDraftingPrompt, stewardSystemPrompt } from "./steward";
import type { z } from "zod";
import { STEWARD_OF_KEY } from "../shared/steward";

type Api = PluginHandlerContext["paseo"];
type Target = { workspaceId: string } | { projectId: string };
const targetKey = (target: Target) => "workspaceId" in target ? `workspace:${target.workspaceId}` : `project:${target.projectId}`;
const CREATE_ONLY_ERROR = "Drafting is available only when creating a new swarm. Edit the saved swarm instead.";
// A bare Bearer value needs token characters beyond ordinary prose words.
const bareBearerToken = /\bbearer (?=[a-z\d._~+/-]{8})[a-z\d._~+/-]*(?:\d|[._~+/][a-z\d]|=)/i;

function providerError(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error ?? "")).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\s\x00-\x1f\x7f]+/g, " ").trim();
  // Redact the whole detail if necessary: partial redaction can leave fragments of credentials.
  if (proposalSecretIssues(text).length || bareBearerToken.test(text) || /(?:api[ _-]?key|token|secret|password|authorization|bearer|credential|\bkey)["']?\s*[=:]\s*\S+|[a-z][a-z\d+.-]*:\/\/[^\s/?#]*@/i.test(text)) return "Provider detail redacted because it may contain credentials.";
  return text.length > 500 ? `${text.slice(0, 499)}…` : text;
}

async function createDrafter(paseo: Api, target: Target, workspaceId: string, launch: z.infer<typeof LaunchSchema>, goal: string, temporary: boolean, cwd: string) {
  const { provider, model, ...settings } = await continuousLaunch(paseo, cwd, launch);
  return paseo.workspaces.ref(workspaceId).agents.create({ config: { provider: `${provider}/${model}`, ...settings, systemPrompt: stewardSystemPrompt() },
    title: STEWARD_TITLE, prompt: stewardDraftingPrompt(goal), labels: { [DRAFTER_LABEL]: targetKey(target) },
    metadata: { [DRAFTER_TEMP_LABEL]: temporary, goal, drafterLaunch: JSON.stringify(launch) },
  });
}

async function draftContext(target: Target, paseo: Api, allowExisting = false) {
  const context = await researchContext(target, paseo);
  if (context.own && !allowExisting) throw new Error(CREATE_ONLY_ERROR);
  if (context.workspace && await realpath(context.workspace.workspaceDirectory) !== await realpath(context.project.root)) throw new Error("Open a Workspace in the Project checkout before drafting.");
  return context;
}

async function briefRequired(projectRoot: string) {
  // Deliberately shallow: dot-only scaffolding and symlinks do not establish Project content.
  const entries = await readdir(projectRoot, { withFileTypes: true });
  return !entries.some(entry => !entry.name.startsWith(".") && (entry.isFile() || entry.isDirectory()));
}

export async function swarmDraftContext(input: RpcInput<typeof researchDraftContextRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchDraftContextRpc>> {
  const { project } = await draftContext(input, paseo);
  return { briefRequired: await briefRequired(project.root) };
}

async function drafters(paseo: Api, target: Target) {
  const entries = await allPages(cursor => paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
  return entries.map(entry => entry.agent).filter(agent => !agent.archivedAt && agent.labels[DRAFTER_LABEL] === targetKey(target) && !agent.metadata?.[STEWARD_OF_KEY]).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function ownedAgent(paseo: Api, target: Target, project: { id: string; root: string }, agentId: string) {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!agent || agent.labels[DRAFTER_LABEL] !== targetKey(target) || !agent.workspaceId) throw new Error("This drafter does not belong to the target. Start a new draft.");
  const workspace = await paseo.workspaces.ref(agent.workspaceId).refresh();
  if (!workspace || workspace.projectId !== project.id || await realpath(workspace.workspaceDirectory) !== await realpath(project.root) ||
      ("workspaceId" in target ? workspace.id !== target.workspaceId : workspace.metadata?.[DRAFTER_LABEL] !== targetKey(target))) {
    throw new Error("The drafter Workspace changed. Cancel it and start a new draft.");
  }
  return { agent, workspace };
}

async function archiveTemporaryWorkspace(paseo: Api, target: Target, project: { id: string; root: string }, workspaceId: string): Promise<string[]> {
  if ("workspaceId" in target) return [];
  try {
    const workspace = await paseo.workspaces.ref(workspaceId).refresh();
    if (!workspace || workspace.projectId !== project.id || workspace.metadata?.[DRAFTER_LABEL] !== targetKey(target) ||
        await realpath(workspace.workspaceDirectory) !== await realpath(project.root)) return [];
    const result = await paseo.workspaces.ref(workspaceId).archive();
    if (!result.archivedAt || result.error) throw new Error("archive failed");
    return [];
  } catch {
    return [`The temporary Swarm drafter Workspace ${workspaceId} could not be archived. Archive it manually after reviewing its conversation.`];
  }
}

async function finishDrafter(paseo: Api, target: Target, project: { id: string; root: string }, agentId: string) {
  const { agent } = await ownedAgent(paseo, target, project, agentId);
  const warnings: string[] = [];
  try {
    if (!agent.archivedAt && !(await paseo.agents.ref(agent.id).archive()).archivedAt) throw new Error("archive failed");
  } catch { warnings.push(`The drafter ${agent.id} could not be archived. Archive its session manually.`); }
  if (agent.metadata?.[DRAFTER_TEMP_LABEL] === true) warnings.push(...await archiveTemporaryWorkspace(paseo, target, project, agent.workspaceId!));
  return warnings;
}

export async function startSwarmDraft(input: RpcInput<typeof researchDraftStartRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchDraftStartRpc>> {
  const goal = input.goal?.trim() ?? "";
  const context = await draftContext(input, paseo, true);
  return withProjectWriteLock(context.project.root, async () => {
    const { project, workspace, own } = await draftContext(input, paseo, true);
    // A corrupt saved draft blocks only this target until explicit recovery.
    const savedDraft = await readStoredCreateDraft(project.root, input);
    if (savedDraft && savedDraft.projectId !== project.id) throw new Error(`The saved create draft belongs to a different target: ${createDraftFile(input)}`);
    if (own) throw new Error(CREATE_ONLY_ERROR);
    if (!goal && await briefRequired(project.root)) throw new Error("A task brief is required for a blank Project. Describe what this swarm should accomplish, then start drafting.");
    const catalog = await launchCatalog(paseo.providers, project.root, [input.launch.provider]);
    if (draftLaunchIssues(input.launch, catalog).length) throw new Error("Choose an available provider, model, mode and thinking option for the drafter, then try again.");
    const { provider, model, ...launch } = input.launch;
    if (launch.featureValues && Object.keys(launch.featureValues).length) {
      const controls = await paseo.providers.listFeatures({ ...input.launch, provider: `${provider}/${model}`, cwd: project.root });
      if (controls.error || Object.entries(launch.featureValues).some(([id, value]) => {
        const control = controls.features?.find(feature => feature.id === id);
        return !control || (control.type === "toggle" ? typeof value !== "boolean" : !control.options.some(option => option.id === value));
      })) throw new Error("Choose supported provider feature values for the drafter, then try again.");
    }
    const warnings: string[] = [];
    for (const previous of await drafters(paseo, input)) {
      warnings.push(...await finishDrafter(paseo, input, project, previous.id));
      const remaining = (await paseo.agents.ref(previous.id).refresh())?.agent;
      if (remaining && !remaining.archivedAt) throw new Error("Could not stop the previous drafter. Archive its conversation before starting another draft.");
    }
    let workspaceId = workspace?.id;
    if (!workspaceId) {
      // create cannot label atomically; this metadata marker proves temporary Workspace ownership.
      workspaceId = (await paseo.workspaces.create({ title: "Swarm drafter", metadata: { [DRAFTER_LABEL]: targetKey(input) },
        source: { kind: "directory", path: project.root, projectId: project.id } })).id;
    }
    try {
      const agent = await createDrafter(paseo, input, workspaceId, input.launch, goal, !workspace, project.root);
      return { agentId: agent.id, warnings };
    } catch (error) {
      const cleanup = await archiveTemporaryWorkspace(paseo, input, project, workspaceId);
      throw new Error(["Could not start the drafter. Check provider availability and the selected launch settings, then try again.", providerError(error), ...cleanup].join("\n"));
    }
  });
}

/** The Steward stays in its conversation; the latest submitted draft fills the editor until Apply adopts it. */
export async function swarmDraftStatus(input: RpcInput<typeof researchDraftStatusRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchDraftStatusRpc>> {
  const { project } = await draftContext(input, paseo, true);
  const agentId = input.agentId ?? (await drafters(paseo, input))[0]?.id;
  if (!agentId) return { status: "idle" };
  const initial = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!initial || initial.labels[DRAFTER_LABEL] !== targetKey(input)) throw new Error("This drafter does not belong to the target.");
  if (initial.archivedAt) return { status: "idle" };
  const { agent } = await ownedAgent(paseo, input, project, agentId);
  const goal = typeof agent.metadata?.goal === "string" ? agent.metadata.goal : "";
  const root = await realpath(project.root);
  const record = await stewardDraft(root, agentId);
  const running = agent.status === "running" || agent.status === "initializing";
  const base = { agentId, goal, pending: true, running };
  if (agent.requiresAttention && agent.attentionReason === "permission") {
    return { ...base, status: "failed", errors: ["The Steward is waiting for permission. Answer it in its conversation."] };
  }
  if (record) {
    if (proposalSecretIssues(record.draft).length) return { ...base, status: "failed", errors: ["The Steward returned possible secrets. Remove credentials from the goal and Project context, then ask it again."] };
    return { ...base, status: running ? "running" : "done", draft: record.draft, launchIssues: record.launchIssues, revision: record.revision, goal: record.goal || goal };
  }
  if (running) return { ...base, status: "running" };
  if (agent.status === "error") return { ...base, status: "failed", errors: [["The Steward stopped with a provider error. Check its conversation and launch settings, then reply to it or start again.", providerError(agent.lastError ?? "")].filter(Boolean).join(" ")] };
  return { ...base, status: "waiting" };
}

export async function cancelSwarmDraft(input: RpcInput<typeof researchDraftCancelRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchDraftCancelRpc>> {
  const { project } = await draftContext(input, paseo, true);
  return withProjectWriteLock(project.root, async () => {
    const ids = input.agentId ? [input.agentId] : (await drafters(paseo, input)).map(agent => agent.id);
    const warnings: string[] = [];
    for (const id of ids) {
      const agent = (await paseo.agents.ref(id).refresh())?.agent;
      if (!agent || agent.labels[DRAFTER_LABEL] !== targetKey(input)) throw new Error("This drafter does not belong to the target.");
      if (!agent.archivedAt) warnings.push(...await finishDrafter(paseo, input, project, id));
      try { await removeStewardDraft(await realpath(project.root), id); }
      catch (error) { warnings.push(`Could not remove the submitted draft of ${id}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return { warnings };
  });
}
