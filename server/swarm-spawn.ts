import { randomUUID } from "node:crypto";
import { realpath } from "./guarded-files";
import { join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { defineAgentTool, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { canonical, MEMBER_LABEL, TEAM_LABEL, ResearchIdSchema } from "../shared/research-team";
import type { researchGeneratedRemoveRpc, researchSpawnPolicyRpc, researchStopGeneratedRpc } from "../shared/research-rpc";
import { SpawnPolicySchema, spawnPolicyReasons, spawnPolicyReasonText, type SpawnPolicy } from "../shared/spawn-policy";
import { allowsSwarmTool, memberRole, missingGrantInstructions, type SwarmGrant } from "../shared/swarm-grants";
import { proposalSecretIssues, utf8Bytes } from "../shared/swarm-proposal";
import { SpawnMemberInputSchema, SpawnProposalSchema, SWARM_SPAWN_TOOL, SWARM_TERMINATE_TOOL, type SpawnMemberInput } from "../shared/swarm-spawn";
import { activeGenerated, effectiveGenerated, finishGeneratedApproval, GENERATED_LABEL, GENERATED_POLICY,
  generatedApprovalState, generatedEntries, generatedHash, generatedPromptFile, generatedStore, promotedSession, spawnRateStatus, writeGeneratedMirror, type GeneratedIntent } from "./generated-layer";
import { recordGeneratedEvent, recordSpawnPlacement } from "./generated-events";
import { MovesUnclear, ParentMoved, parentSession } from "./member-moves";
import { assertNoPendingMigration } from "./migration-guard";
import { agentKernelSide, stopThroughKernel, terminateThroughKernel } from "./kernel-stops";
import { launchCatalog } from "./launch-catalog";
import { applyGeneratedIntent, generatedAgents, generatedAgentsByReceipt, generatedMemberProfile, pruneGeneratedRuntime } from "./generated-members";
import { validateSelectedLaunch } from "./launch-validation";
import { allPages } from "./pagination";
import { projectImportText, writeProjectFile } from "./project-files";
import { researchContext, withProjectWriteLock } from "./research-team";
import { assertActsFor } from "./team-messenger";
import { proposalDirectory, toolProject, type OrchestratorToolScope } from "./swarm-proposal-store";
import { serializeTeamConfig } from "./team-config";
import { projectOf, teamFileErrors } from "./team-directory";
import type { StopClick, StopClicks, StopTarget } from "./primary/stop-click";
import type { SwitchedSwarm, SwitchedSwarms } from "./primary/switched";
import { assertNativeOwned } from "./shadow/native-guard";
import { observedDefinitionChange, observeNative, observedEffect, shadowRuntime } from "./shadow/runtime";
import type { ObservationData } from "./shadow/observer";

type Api = PluginHandlerContext["paseo"];
type Proposal = z.infer<typeof SpawnProposalSchema>;

type PolicyState = { own: NonNullable<Awaited<ReturnType<typeof researchContext>>["own"]>; root: string };
async function inSwarm<T>(workspaceId: string, paseo: Api, action: (state: SwarmState) => Promise<T>,
  expected?: { root: string; teamId: string }, beforeLayer?: (state: PolicyState) => Promise<void>, mayRun = assertNativeOwned) {
  const project = await projectOf(paseo, { workspaceId });
  const root = await realpath(project.root);
  if (expected && root !== expected.root) throw new Error("The caller's Project changed.");
  return withProjectWriteLock(root, async () => {
    const context = await researchContext({ workspaceId }, paseo, { ...project, root });
    const { own, workspace, listing } = context;
    if (!own || !workspace || teamFileErrors(listing, own.file).length || (expected && own.team.id !== expected.teamId)) {
      throw new Error("The Workspace has no valid Swarm definition.");
    }
    if (await realpath(workspace.workspaceDirectory).catch(() => null) !== root) throw new Error("Manage generated members only in the Project checkout.");
    // Every native spawn, termination, Stop All, removal and spawn policy change passes here.
    await mayRun(paseo, { projectId: project.id, workspaceId, teamId: own.team.id, definition: own.file });
    await assertNoPendingMigration(root, project.id, own.team.id);
    await beforeLayer?.({ own, root });
    const { active: receipts, history } = await generatedApprovalState(root, project.id, own.team, workspaceId);
    const effective = effectiveGenerated(own.team, receipts);
    return action({ paseo, context, own, root, projectId: project.id, workspaceId, receipts, history, effective });
  });
}

type SwarmState = {
  paseo: Api; context: Awaited<ReturnType<typeof researchContext>>; own: NonNullable<Awaited<ReturnType<typeof researchContext>>["own"]>;
  root: string; projectId: string; workspaceId: string; receipts: Awaited<ReturnType<typeof activeGenerated>>;
  history: Awaited<ReturnType<typeof generatedEntries>>; effective: ReturnType<typeof effectiveGenerated>;
};
const nativeScope = (state: SwarmState) => ({ projectId: state.context.project.id, workspaceId: state.workspaceId, teamId: state.own.team.id });

function allowsDelegation(grant: SwarmGrant, parent: readonly SwarmGrant[]) {
  return parent.some(source => {
    if (source.capability !== grant.capability) return false;
    const scope = "scope" in source ? source.scope : undefined;
    if (scope === undefined || scope === "*") return true;
    const delegated = "scope" in grant ? grant.scope : undefined;
    return Array.isArray(delegated) && delegated.every(value => (scope as readonly string[]).includes(value));
  }) || (
    "scope" in grant && Array.isArray(grant.scope) && grant.scope.every(value =>
      parent.some(source => source.capability === grant.capability && "scope" in source && Array.isArray(source.scope) &&
        (source.scope as readonly string[]).includes(value)))
  );
}

type ActorState = Pick<SwarmState, "paseo" | "own" | "effective" | "workspaceId" | "root"> & { projectId: string };
const scopeOf = ({ root, projectId, workspaceId, own }: ActorState) => ({ root, projectId, workspaceId, teamId: own.team.id });

export async function swarmActor(state: ActorState, memberId: string, agentId: string) {
  const { paseo, own, effective, workspaceId } = state;
  const seen = new Set<string>();
  const chain = [];
  let current = { memberId, agentId };
  let depth = 0;
  for (;;) {
    if (seen.has(current.memberId)) throw new Error("The generated parent chain is invalid.");
    seen.add(current.memberId);
    const agent = (await paseo.agents.ref(current.agentId).refresh())?.agent;
    const launch = effective.launch.get(current.memberId);
    if (!agent || agent.archivedAt || agent.workspaceId !== workspaceId || agent.labels[TEAM_LABEL] !== own.team.id ||
      agent.labels[MEMBER_LABEL] !== current.memberId ||
      (agent.labels[GENERATED_LABEL] !== launch?.key && !promotedSession(effective, workspaceId, current.memberId, agent)) ||
      (launch && launch.sessions.get(agent.id) !== current.memberId)) throw new Error("The caller must have an active Swarm session and approval.");
    const role = memberRole(effective.team, current.memberId);
    if (!role) throw new Error("The caller's Role is no longer configured.");
    chain.push({ memberId: current.memberId, role });
    if (launch) depth++;
    if (!launch?.parent) {
      if (launch) {
        if (launch.orchestratorMemberId !== own.team.orchestratorMemberId) throw new Error("The generated Orchestrator changed.");
        const orchestrator = memberRole(own.team, launch.orchestratorMemberId);
        if (!orchestrator) throw new Error("The generated Orchestrator is no longer configured.");
        chain.push({ memberId: launch.orchestratorMemberId, role: orchestrator });
      }
      return { chain, depth };
    }
    current = { memberId: launch.parent.memberId, agentId: await parentSession(scopeOf(state), launch.parent) };
  }
}

/** Topology exceptions permit delivery to the direct parent and current Orchestrator only. */
export async function mayMessageSpawnedMember(state: Parameters<typeof swarmActor>[0], sender: string, agentId: string, recipient: string) {
  const parent = state.effective.launch.get(sender)?.parent;
  if (!parent) return false;
  const auth = await swarmActor(state, sender, agentId).catch(error => {
    if (error instanceof ParentMoved || error instanceof MovesUnclear) throw error;
    return null;
  });
  if (!auth) return false;
  if (recipient === parent.memberId || recipient === state.own.team.orchestratorMemberId) {
    return auth.chain[0]?.role.grants?.some(grant => grant.capability === "team.message") ?? false;
  }
  return auth.chain.every(({ role }) => allowsSwarmTool(role, "team.message", recipient));
}

function proposalInput(raw: unknown) {
  if (proposalSecretIssues(raw).length) throw new Error("The spawn request contains a possible secret.");
  const parsed = SpawnMemberInputSchema.safeParse(raw);
  if (!parsed.success || utf8Bytes(parsed.data.role.promptBody) > 64 * 1024 || utf8Bytes(JSON.stringify(parsed.data)) > 256 * 1024) {
    throw new Error("Invalid spawn request or prompt size.");
  }
  return parsed.data;
}

async function authorizeSpawn(state: SwarmState, grants: SwarmGrant[], parentMemberId: string, parentAgentId: string) {
  const auth = await swarmActor(state, parentMemberId, parentAgentId);
  if (auth.chain.some(({ role }) => !allowsSwarmTool(role, "swarm.spawn"))) throw new Error("The current Role requires a swarm.spawn grant.");
  const missing = new Set(auth.chain.flatMap(({ role }) =>
    missingGrantInstructions(grants, role.id, value => !role.grants || allowsDelegation(value, role.grants))));
  if (missing.size) {
    throw new Error(`A child grant exceeds the current parent Swarm grants. ${[...missing].sort().join(" ")}`);
  }
  return { memberId: parentMemberId, agentId: parentAgentId, depth: auth.depth + 1 };
}

async function checkSpawn(state: SwarmState, request: SpawnMemberInput, parentMemberId: string, parentAgentId: string) {
  const parent = await authorizeSpawn(state, request.role.grants, parentMemberId, parentAgentId);
  const { effective: { team }, root, paseo } = state;
  if (team.members.some(member => member.id.toLowerCase() === request.memberId.toLowerCase())) throw new Error("The requested member ID already exists.");
  if (team.roles.some(role => role.id.toLowerCase() === request.role.id.toLowerCase())) throw new Error("The requested Role ID already exists.");
  const catalog = await launchCatalog(paseo.providers, root, [request.launchSnapshot.provider]);
  await validateSelectedLaunch(root, paseo, catalog, request.memberId, request.launchSnapshot, true);
  return parent;
}

async function activeCount(state: SwarmState) {
  const agents = await allPages(cursor => state.paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
  const counted = new Set<string>();
  for (const { agent } of agents) {
    const id = agent.labels[MEMBER_LABEL];
    const generated = id && state.effective.launch.get(id);
    if (generated && !agent.archivedAt && agent.workspaceId === state.workspaceId && agent.labels[TEAM_LABEL] === state.own.team.id &&
      agent.labels[GENERATED_LABEL] === generated.key && generated.sessions.get(agent.id) === id) counted.add(id);
  }
  return counted.size;
}

async function admit(state: SwarmState, proposal: Proposal) {
  const { paseo, root, own, context, workspaceId } = state;
  const { proposalId, request, parent } = proposal;
  const store = await generatedStore(root, context.project.id, own.team.id, true);
  const history = (await generatedEntries(store)).filter(entry => entry.intent.proposalId === proposalId);
  const approved = history.find(entry => entry.status === "approved");
  const prior = history[0]?.intent;
  if (prior && prior.selection.proposalHash !== generatedHash(proposal)) throw new Error("The spawn proposal changed. Review a new request.");
  if (!approved) {
    const member = await generatedMemberProfile(paseo, { id: request.memberId, name: request.name, roleId: request.role.id },
      request.launchSnapshot, request.role.grants);
    const selection = { proposalId, sequence: 1, compositionId: "spawn", overrides: {}, createdAt: proposal.createdAt,
      proposalHash: generatedHash(proposal) };
    const intent: GeneratedIntent = {
      projectId: context.project.id, workspaceId, teamId: own.team.id, policyRevision: GENERATED_POLICY,
      proposalId, parent, selection, selectionHash: generatedHash(selection),
      ...(!prior || prior.automaticSpawn ? { automaticSpawn: true as const } : {}),
      ...(!prior || prior.spawnRequestHash ? { spawnRequestHash: generatedHash(request) } : {}),
      ...(prior?.supersededSpawnProposals ? { supersededSpawnProposals: prior.supersededSpawnProposals } : {}),
      approvedAt: prior?.approvedAt ?? proposal.createdAt, tier: "custom",
      orchestratorMemberId: own.team.orchestratorMemberId, roles: [{
        id: request.role.id, name: request.role.name, grants: request.role.grants,
        promptFiles: prior?.roles[0]?.promptFiles ?? [generatedPromptFile(store, request.role.id, `${proposalId}.1`)], promptHash: generatedHash(request.role.promptBody),
      }], members: [member],
    };
    await applyGeneratedIntent(context, paseo, store, intent, new Map([[request.role.id, request.role.promptBody]]), history);
  }
  const committed = (await generatedEntries(store)).find(entry => entry.intent.proposalId === proposalId && entry.status === "approved");
  if (!committed) throw new Error("The generated member is no longer active.");
  return spawnPlacement(state, committed, request.memberId);
}

async function spawnPlacement(state: SwarmState, committed: SwarmState["receipts"][number], memberId: string) {
  const { paseo, root, own } = state;
  const parent = committed.intent.parent;
  if (!parent || committed.removed.includes(memberId) ||
      state.receipts.some(entry => entry.key === committed.key && entry.promotions?.some(item => item.memberId === memberId))) throw new Error("The generated member is no longer active.");
  const liveAgent = async () => (await generatedAgents(paseo, root, committed.intent)).find(agent =>
    !agent.archivedAt && agent.labels[MEMBER_LABEL] === memberId);
  let agent = await liveAgent();
  if (!agent) {
    await authorizeSpawn(state, committed.intent.members.flatMap(member => member.grants), parent.memberId, parent.agentId);
    const store = await generatedStore(root, state.context.project.id, own.team.id, true);
    await applyGeneratedIntent(state.context, paseo, store, committed.intent, new Map(), [committed]);
    agent = await liveAgent();
    if (!agent) throw new Error("The generated member has no active session.");
  }
  await recordSpawnPlacement(root, committed.key, committed.intent, memberId, agent);
  return { result: { status: "spawned" as const, memberId, agentId: agent.id }, provider: agent.provider };
}

function spawnObservation(state: SwarmState) {
  const scope = nativeScope(state);
  const shadow = shadowRuntime(state.paseo);
  const observe = shadow?.observer.attempt(scope, "spawn");
  const placement = observe && shadow?.control.enrolled(scope);
  const fact = observe && placement ? shadow?.observer.captureFact(placement, "session_bound") : undefined;
  return { observe, fact, generation: placement?.placementRevision };
}

async function observeSpawnPlacement({ observe, fact, generation }: ReturnType<typeof spawnObservation>, data: ObservationData,
  admitMember: () => ReturnType<typeof spawnPlacement>) {
  const { result, provider } = await observedEffect(observe, data, admitMember);
  fact?.({ member_id: result.memberId, agent_ref: result.agentId, provider, generation });
  return result;
}

async function spawn(state: SwarmState, request: SpawnMemberInput, scope: OrchestratorToolScope, clock: () => number) {
  const capture = spawnObservation(state);
  const { observe } = capture;
  const provider = request.launchSnapshot.provider;
  const initial = { parent_member_id: scope.senderMemberId, new_member_id: request.memberId, provider,
    requested_grants: request.role.grants, grants_count: request.role.grants.length };
  const matching = state.receipts.find(entry => entry.intent.parent?.agentId === scope.senderAgentId &&
    entry.intent.parent.memberId === scope.senderMemberId && entry.intent.members.some(member => member.id === request.memberId) &&
    !entry.removed.includes(request.memberId));
  if (matching?.intent.parent) {
    const { intent } = matching;
    const retry = { kind: "spawn", proposalId: intent.proposalId, workspaceId: state.workspaceId,
      createdAt: intent.selection.createdAt, parent: intent.parent, request, reasons: [] };
    let identical = intent.spawnRequestHash
      ? intent.spawnRequestHash === generatedHash(request)
      : intent.selection.proposalHash === generatedHash(retry);
    if (!identical && !intent.spawnRequestHash) {
      const directory = await proposalDirectory(state.root, state.own.team.id);
      const stored = await readSpawnProposal(state.root, directory, intent.proposalId).catch(() => undefined);
      identical = !!stored && generatedHash(stored) === intent.selection.proposalHash && canonical(stored.request) === canonical(request);
    }
    if (identical) {
      const auth = await swarmActor(state, scope.senderMemberId, scope.senderAgentId);
      if (auth.chain.some(({ role }) => !allowsSwarmTool(role, "swarm.spawn"))) throw new Error("The current Role requires a swarm.spawn grant.");
      return observeSpawnPlacement(capture, { ...initial, depth: intent.parent?.depth, proposal_ref: intent.proposalId },
        () => spawnPlacement(state, matching, request.memberId));
    }
  }
  const parent = await checkSpawn(state, request, scope.senderMemberId, scope.senderAgentId).catch(error => {
    observe?.("submit", "deny", initial);
    throw error;
  });
  const policy = SpawnPolicySchema.parse(state.own.team.spawnPolicy ?? {});
  const count = await activeCount(state);
  const now = clock();
  const rate = spawnRateStatus(policy.rate, state.history, now);
  const reasons = spawnPolicyReasons(policy, request.launchSnapshot.provider, parent.depth, count, rate?.used);
  const data = { ...initial, depth: parent.depth, spawned_in_window: rate?.used };
  // Spawning never waits for the user. Outside the limits, refuse with what the caller can change
  // and show the refusal in the dashboard feed instead of queueing it for review.
  if (reasons.length) {
    const nextAvailableAt = rate && reasons.includes("rate") ? rate.nextAvailableAt : undefined;
    const reason = [
      ...reasons.map(code => spawnPolicyReasonText[code]),
      ...(reasons.includes("provider") ? [`Allowed providers: ${policy.allowedProviders.join(", ") || "none"}.`] : []),
      ...(reasons.includes("count") ? [`Active generated members: ${count} of ${policy.maxGeneratedMembers}.`] : []),
      ...(reasons.includes("depth") ? [`Maximum depth: ${policy.maxDepth}.`] : []),
      ...(rate && reasons.includes("rate") ? [nextAvailableAt ? `The next rate slot opens at ${nextAvailableAt}.` : "The rate limit allows zero spawns."] : []),
    ].join(" ");
    observe?.("submit", "deny", data, undefined, reasons[0]);
    await recordGeneratedEvent(state.root, state.own.team.id, { kind: "generated-member-refused", eventId: randomUUID(), at: new Date(now).toISOString(),
      memberId: request.memberId, agentId: parent.agentId, byMemberId: parent.memberId, reasons });
    return { status: "refused" as const, memberId: request.memberId, reasons, reason, ...(nextAvailableAt ? { nextAvailableAt } : {}) };
  }
  const proposal: Proposal = {
    kind: "spawn", proposalId: randomUUID(), workspaceId: state.workspaceId, createdAt: new Date(now).toISOString(),
    parent, request, reasons,
  };
  return observeSpawnPlacement(capture, { ...data, proposal_ref: proposal.proposalId }, () => admit(state, proposal));
}

async function readSpawnProposal(root: string, directory: string, proposalId: string) {
  const text = await projectImportText(root, `${directory}/${proposalId}.json`);
  let parsed: unknown;
  try { parsed = text && JSON.parse(text); } catch { throw new Error("Invalid stored spawn proposal."); }
  if (proposalSecretIssues(parsed).length) throw new Error("Invalid stored spawn proposal.");
  const result = SpawnProposalSchema.safeParse(parsed);
  if (result.success && result.data.proposalId === proposalId) return result.data;
}

async function savePolicy(state: PolicyState, policy: SpawnPolicy) {
  const { own, root } = state;
  const source = await projectImportText(root, own.file);
  if (source === null) throw new Error("The Swarm definition disappeared.");
  await writeProjectFile(root, own.file, serializeTeamConfig(own.file, { ...own.team, spawnPolicy: policy }, source));
  return policy;
}

/** A saved Stop All must first turn spawning off and choose its sessions. Until then nothing may start or turn it on. */
const noSavedStop = (kernel: SwitchedSwarms | undefined): typeof assertNativeOwned => async (paseo, target) => {
  await assertNativeOwned(paseo, target);
  if (await kernel?.stopPending(paseo, target)) {
    throw new Error("A Stop All of this swarm is still waiting to run. Nothing was changed. Try again when it has finished.");
  }
};

export function setSpawnPolicy({ workspaceId, policy }: RpcInput<typeof researchSpawnPolicyRpc>, { paseo }: PluginHandlerContext,
  kernel?: SwitchedSwarms) {
  return inSwarm(workspaceId, paseo, async state => {
    const result = await savePolicy(state, policy);
    observedDefinitionChange(paseo, nativeScope(state), "other");
    return result;
  }, undefined, undefined, noSavedStop(kernel));
}

function generatedNodes(state: SwarmState) {
  const nodes = new Map<string, { receipt: SwarmState["receipts"][number]; parent: string }>();
  for (const receipt of state.receipts) {
    for (const member of receipt.intent.members) {
      if (receipt.removed.includes(member.id) && nodes.has(member.id)) continue;
      nodes.set(member.id, {
        receipt,
        parent: receipt.intent.parent?.memberId ?? receipt.intent.orchestratorMemberId,
      });
    }
  }
  return nodes;
}

type Nodes = ReturnType<typeof generatedNodes>;
function generationDepth(nodes: Nodes, memberId: string) {
  const seen = new Set<string>();
  let node = nodes.get(memberId);
  while (node && !seen.has(memberId)) {
    seen.add(memberId);
    const edge = node.receipt.intent.parent;
    const parent = nodes.get(node.parent);
    if (!edge || !parent || parent.receipt.sessions.get(edge.agentId) !== node.parent ||
        parent.receipt.promotions?.some(item => item.agentId === edge.agentId)) break;
    memberId = node.parent;
    node = parent;
  }
  return seen.size;
}

/** The approval on the way from the target up to this ancestor that names the ancestor as its parent. */
function approvalBelow(nodes: Nodes, target: string, ancestor: string) {
  const seen = new Set<string>();
  let id = target;
  while (!seen.has(id)) {
    seen.add(id);
    const node = nodes.get(id);
    if (!node) return;
    if (node.parent === ancestor) return node.receipt.intent;
    const parent = nodes.get(node.parent);
    if (!parent || (node.receipt.intent.parent && parent.receipt.sessions.get(node.receipt.intent.parent.agentId) !== node.parent)) return;
    if (parent.receipt.promotions?.some(item => item.agentId === node.receipt.intent.parent?.agentId)) return;
    id = node.parent;
  }
}

function descendsFrom(nodes: Nodes, target: string, ancestor: string) {
  const approval = approvalBelow(nodes, target, ancestor);
  return !!approval && (!approval.parent || nodes.get(ancestor)?.receipt.sessions.get(approval.parent.agentId) === ancestor);
}

async function assertMayTerminate(state: SwarmState, nodes: Nodes, target: string, byMemberId: string, agentId: string) {
  const { own } = state;
  if (target === byMemberId) throw new Error("Cannot terminate yourself.");
  if (own.team.members.some(member => member.id === target)) throw new Error("Spec members cannot be terminated.");
  if (!nodes.has(target)) throw new Error("Unknown generated member in this Swarm.");
  const caller = await swarmActor(state, byMemberId, agentId);
  if (byMemberId === own.team.orchestratorMemberId) return;
  const approval = approvalBelow(nodes, target, byMemberId);
  if (!approval || !caller.chain.every(({ role }) => allowsSwarmTool(role, "swarm.spawn")) ||
      (approval.parent && await parentSession(scopeOf(state), approval.parent) !== agentId)) {
    throw new Error("Only the Orchestrator or an ancestor with swarm.spawn can terminate this member.");
  }
}

const liveNodes = (nodes: Nodes) => [...nodes].filter(([id, { receipt }]) => !receipt.removed.includes(id));

/** `only` limits a Stop All to the sessions that it has saved. */
async function terminate(state: SwarmState, target: string | undefined, byMemberId?: string, agentId?: string, only?: readonly StopTarget[]) {
  const { paseo, root, own, context } = state;
  const observe = observeNative(paseo, nativeScope(state), "terminate");
  const data = { scope: !target ? "stop_all" : byMemberId ? "one" : "remove", actor_member_id: byMemberId, target_member_id: target };
  const nodes = generatedNodes(state);
  if (target !== undefined && byMemberId && agentId) await assertMayTerminate(state, nodes, target, byMemberId, agentId);
  const store = await generatedStore(root, context.project.id, own.team.id);
  const { terminated, failed } = { terminated: [] as string[], failed: [] as string[] };
  if (!store) {
    observe?.("submit", "allow", data);
    observe?.("outcome", "allow", { ...data, total: 0 });
    return { terminated, failed };
  }
  const removedByReceipt = new Map(state.receipts.map(receipt => [receipt.key,
    receipt.removed.filter(id => !receipt.promotions?.some(item => item.memberId === id))]));
  const listed = (id: string, key: string) => only?.find(item => item.memberId === id && item.receiptKey === key)?.agentIds;
  const matches = liveNodes(nodes).filter(([id, { receipt }]) => (target === undefined || id === target || descendsFrom(nodes, id, target)) &&
    (!only || listed(id, receipt.key)));
  const depths = new Map(matches.map(([id]) => [id, generationDepth(nodes, id)]));
  matches.sort(([a], [b]) => depths.get(b)! - depths.get(a)! || a.localeCompare(b));
  observe?.("submit", "allow", { ...data, cascade: matches.slice(0, 64).map(([id]) => id), total: matches.length, truncated: matches.length > 64 });
  if (!matches.length) {
    observe?.("outcome", "allow", { ...data, total: 0 });
    return { terminated, failed };
  }
  // Reuse one listing in the normal case. If the host listing fails, try each member independently.
  const agentsByReceipt = await generatedAgentsByReceipt(paseo, state.receipts).catch(() => null);

  const archiveConcurrency = 4;
  for (let offset = 0; offset < matches.length;) {
    const depth = depths.get(matches[offset][0]);
    const batch = matches.slice(offset, offset + archiveConcurrency).filter(([id]) => depths.get(id) === depth);
    offset += batch.length;

    // Bound native archives across sessions, including multiple reservations for one member.
    const outcomes = await Promise.allSettled(batch.map(async ([memberId, { receipt }]) => {
      const candidates = agentsByReceipt ? agentsByReceipt.get(receipt.key) ?? [] : await generatedAgents(paseo, root, receipt.intent);
      const agents = candidates.filter(agent => agent.labels[MEMBER_LABEL] === memberId);
      const running = agents.filter(agent => !agent.archivedAt);
      const chosen = listed(memberId, receipt.key);
      const active = chosen ? running.filter(agent => chosen.includes(agent.id)) : running;
      let archiveFailed = false;
      for (const agent of active) {
        try { await paseo.agents.ref(agent.id).archive(); }
        catch { archiveFailed = true; }
      }
      if (archiveFailed) throw new Error("Could not archive generated sessions.");
      // The member has a session that is newer than the saved list, so it goes on.
      return { kept: active.length < running.length, agentIds: agents.map(agent => agent.id), agentId: (active[0] ?? agents.at(-1))?.id ?? "" };
    }));

    // The runtime file and approval mirrors can be shared. Persist each success serially.
    for (const [index, [memberId, { receipt }]] of batch.entries()) {
      const outcome = outcomes[index];
      if (outcome.status === "rejected") {
        failed.push(memberId);
        continue;
      }
      try {
        const { agentIds, agentId, kept } = outcome.value;
        if (kept) continue;
        await pruneGeneratedRuntime(root, receipt.intent, agentIds);
        await recordGeneratedEvent(root, own.team.id, {
          kind: "generated-member-terminated", eventId: generatedHash([receipt.key, memberId, "terminated"]),
          at: new Date().toISOString(), memberId, agentId, byMemberId, cause: target ? "tool" : "stop-all",
        });
        await finishGeneratedApproval(store, receipt.key, `removed.${memberId}`);
        const removed = removedByReceipt.get(receipt.key)!;
        removed.push(memberId);
        await writeGeneratedMirror(root, store, receipt.intent, "approved", removed);
        terminated.push(memberId);
      } catch { failed.push(memberId); }
    }
  }
  observe?.("outcome", failed.length ? "error" : "allow", { ...data, total: matches.length, truncated: matches.length > 64,
    results: matches.slice(0, 64).map(([id]) => ({ member_id: id, result: failed.includes(id) ? "failed" : "archived" })) });
  return { terminated, failed };
}

export async function removeGeneratedMember({ workspaceId, memberId }: RpcInput<typeof researchGeneratedRemoveRpc>, { paseo }: PluginHandlerContext,
  kernel?: SwitchedSwarms): Promise<RpcOutput<typeof researchGeneratedRemoveRpc>> {
  const ended = await stopThroughKernel(kernel, paseo, workspaceId, { scope: "remove", memberId });
  if (ended) return { memberId, kernel: ended.kernel };
  return inSwarm(workspaceId, paseo, async state => {
    if (!generatedNodes(state).has(memberId)) throw new Error("Unknown generated member.");
    if (state.own.team.members.some(member => member.id === memberId)) throw new Error("Spec members cannot be terminated.");
    const result = await terminate(state, memberId);
    if (result.failed.length) throw new Error(`Could not terminate: ${result.failed.join(", ")}. Retry to finish cleanup.`);
    return { memberId };
  });
}

export async function stopGenerated({ workspaceId }: RpcInput<typeof researchStopGeneratedRpc>, { paseo }: PluginHandlerContext,
  kernel?: SwitchedSwarms): Promise<RpcOutput<typeof researchStopGeneratedRpc>> {
  const ended = await stopThroughKernel(kernel, paseo, workspaceId, { scope: "stop_all" });
  if (ended) return ended;
  return inSwarm(workspaceId, paseo, state => terminate(state, undefined), undefined, async state => {
    const policy = SpawnPolicySchema.parse(state.own.team.spawnPolicy ?? {});
    if (policy.autoApprove) await savePolicy(state, { ...policy, autoApprove: false });
  });
}

/** Carry out a Stop All that waited until Paseo serves the Swarm again. A retry ends only the sessions of the first list. */
export function runSavedStop(paseo: Api, workspaceId: string, clicks: StopClicks, click: StopClick) {
  return inSwarm(workspaceId, paseo, async state => {
    const { targets } = click.targets ? click : await clicks.saveTargets(click, await stopTargets(state, Date.parse(click.savedAt)));
    return terminate(state, undefined, undefined, undefined, targets);
  }, undefined, async state => {
    const policy = SpawnPolicySchema.parse(state.own.team.spawnPolicy ?? {});
    // After the list is saved, the user may have turned spawning on again.
    if (!click.targets && policy.autoApprove) await savePolicy(state, { ...policy, autoApprove: false });
  });
}

/** Spawning is possible while the kernel is switched off in the settings, so a click can wait while new members start. */
async function stopTargets(state: SwarmState, savedAt: number): Promise<StopTarget[]> {
  const agents = await generatedAgentsByReceipt(state.paseo, state.receipts);
  return liveNodes(generatedNodes(state)).filter(([, { receipt }]) => Date.parse(receipt.intent.approvedAt) <= savedAt)
    .map(([memberId, { receipt }]) => ({ receiptKey: receipt.key, memberId,
    agentIds: (agents.get(receipt.key) ?? []).filter(agent => !agent.archivedAt && agent.labels[MEMBER_LABEL] === memberId).map(agent => agent.id) }));
}

// The SDK parses the outer shape before executing. Strict validation follows the redacted scan.
const spawnToolInput = z.looseObject({
  memberId: z.string(), name: z.string().optional(),
  role: z.looseObject({ id: z.string(), name: z.string(), promptBody: z.string(), grants: z.array(z.unknown()) }),
  launchSnapshot: z.looseObject({ provider: z.string(), model: z.string() }),
});
const errorResult = (error: unknown) => ({ isError: true as const, text: error instanceof Error ? error.message : "The Swarm operation failed." });

export function createSpawnMemberTool(scope: OrchestratorToolScope & { kernel?: SwitchedSwarms }, clock = Date.now) {
  return defineAgentTool({
    name: SWARM_SPAWN_TOOL, title: "Spawn a Swarm member",
    description: "Start one generated member now. Supply a new member and Role ID, a Role prompt and grants within your current grants, and a selectable launch snapshot. No user approval is needed; a request outside the Swarm's spawn limits (turned off, provider not allowed, member count, depth or rate) is refused with the reason so you can adjust it or continue with existing members.",
    input: spawnToolInput,
    async execute(input, context) {
      try {
        const request = proposalInput(input);
        const project = await toolProject(scope, context);
        if (!project) throw new Error("The caller's Swarm session could not be verified.");
        const result = await inSwarm(scope.workspaceId, scope.paseo, async state => {
          await assertActsFor(scopeOf(state), scope.senderMemberId, scope.senderAgentId);
          return spawn(state, request, scope, clock);
        },
          { root: project.root, teamId: scope.teamId }, undefined, noSavedStop(scope.kernel));
        return { text: JSON.stringify(result), structuredContent: result, ...(result.status === "refused" ? { isError: true } : {}) };
      } catch (error) { return errorResult(error); }
    },
  });
}

export function createTerminateMemberTool(scope: OrchestratorToolScope & { kernel?: SwitchedSwarms }) {
  return defineAgentTool({
    name: SWARM_TERMINATE_TOOL, title: "Terminate a generated Swarm member",
    description: "Archive a generated descendant and its descendants. The Orchestrator may terminate any generated member.",
    input: z.object({ memberId: ResearchIdSchema }),
    async execute({ memberId }, context) {
      try {
        const project = await toolProject(scope, context);
        if (!project) throw new Error("The caller's Swarm session could not be verified.");
        const { senderMemberId, senderAgentId } = scope;
        const expected = { root: project.root, teamId: scope.teamId };
        const kernel: { swarm?: SwitchedSwarm } = {};
        const outcome = await inSwarm(scope.workspaceId, scope.paseo, async state => {
          if (!kernel.swarm) {
            await assertActsFor(scopeOf(state), senderMemberId, senderAgentId);
            return terminate(state, memberId, senderMemberId, senderAgentId);
          }
          await assertMayTerminate(state, generatedNodes(state), memberId, senderMemberId, senderAgentId);
          return undefined;
        }, expected, undefined, async (paseo, target) => { kernel.swarm = await agentKernelSide(scope.kernel, paseo, target); });
        // The kernel decides and waits without the Project lock.
        if (!outcome) {
          const status = await terminateThroughKernel(kernel.swarm!, senderMemberId, senderAgentId, memberId);
          const result = { status, memberId };
          return { text: JSON.stringify(result), structuredContent: result };
        }
        if (outcome.failed.length) throw new Error(`Could not terminate: ${outcome.failed.join(", ")}. Retry to finish cleanup.`);
        const result = { status: outcome.terminated.length ? "terminated" : "already terminated", memberId };
        return { text: JSON.stringify(result), structuredContent: result };
      } catch (error) { return errorResult(error); }
    },
  });
}
