import { generatedCodexPaseoTools } from "../shared/swarm-spawn";
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { researchMemberApprovalRpc } from "../shared/research-rpc";
import { codexSandbox, type CodexStartup } from "./codex-startup";
import { requiresGeneratedAcknowledgement } from "../shared/generated-profiles";
import { withinSwarmGrant } from "../shared/member-proposal-v2";
import { missingGrantInstructions } from "../shared/swarm-grants";
import { canonical, MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { activeGenerated, claudeLimits, effectiveGenerated, finishGeneratedApproval, GENERATED_LABEL, GENERATED_POLICY,
  generatedEntries, generatedHash, readGeneratedCodexStartup, generatedKey, generatedPromptFile, generatedStore, reservedGeneratedSessions,
  writeGeneratedIntent, writeGeneratedMirror, type GeneratedIntent, type GeneratedMember } from "./generated-layer";
import { latestMemberSelection, readMemberProposal, validateSelectionLaunches } from "./member-selections";
import { allPages } from "./pagination";
import { projectImportText, writeProjectFile } from "./project-files";
import { applyResearchUnlocked, readResearchRuntimeFile, researchContext, withProjectWriteLock } from "./research-team";
import { ApplySessionConflictError, codexLimits, isAgy, generatedHarnessName, generatedHarnessVersion, generatedMode, GeneratedStartupError, openCodeLimits } from "./generated-providers";
import { existingRuntimeFile } from "./swarm-paths";
import { proposalDirectory } from "./swarm-proposal-store";
import { projectOf, teamFileErrors } from "./team-directory";

type Api = PluginHandlerContext["paseo"];
const currentAgents = (paseo: Api) => allPages(cursor => paseo.agents.list({
  filter: { includeArchived: true, includeBackground: true }, page: { limit: 100, cursor },
}));

export async function generatedAgents(paseo: Api, root: string, intent: GeneratedIntent) {
  const key = generatedKey(intent);
  const sessions = await reservedGeneratedSessions(root, intent);
  return (await generatedAgentsByReceipt(paseo, [{ key, intent, sessions }])).get(key) ?? [];
}

export async function generatedAgentsByReceipt(paseo: Api, receipts: readonly {
  key: string; intent: GeneratedIntent; sessions: ReadonlyMap<string, string>;
}[]) {
  const byKey = new Map(receipts.map(receipt => [receipt.key, receipt]));
  const agents = await currentAgents(paseo);
  const matches = new Map<string, (typeof agents)[number]["agent"][]>();
  for (const { agent } of agents) {
    const key = agent.labels[GENERATED_LABEL];
    const receipt = byKey.get(key);
    const memberId = receipt?.sessions.get(agent.id);
    if (!receipt || memberId === undefined || memberId !== agent.labels[MEMBER_LABEL] ||
        agent.workspaceId !== receipt.intent.workspaceId || agent.labels[TEAM_LABEL] !== receipt.intent.teamId) continue;
    const group = matches.get(key);
    if (group) group.push(agent);
    else matches.set(key, [agent]);
  }
  return matches;
}

async function archiveGenerated(paseo: Api, root: string, intent: GeneratedIntent) {
  const agents = await generatedAgents(paseo, root, intent);
  const failures = await Promise.allSettled(agents.filter(agent => !agent.archivedAt).map(agent => paseo.agents.ref(agent.id).archive()));
  if (failures.some(outcome => outcome.status === "rejected")) throw new Error("Some generated sessions could not be archived. Retry after they are available.");
  await pruneGeneratedRuntime(root, intent, agents.map(agent => agent.id));
}

export async function pruneGeneratedRuntime(root: string, intent: GeneratedIntent, agentIds: string[]) {
  const archived = new Set(agentIds);
  const file = await existingRuntimeFile(root, intent.teamId);
  if (file && archived.size) {
    const runtime = await readResearchRuntimeFile(root, file);
    if (runtime?.workspaceId === intent.workspaceId) {
      const members = runtime.members.filter(member => !archived.has(member.agentId));
      if (members.length !== runtime.members.length) await writeProjectFile(root, file, JSON.stringify({ ...runtime, members }, null, 2) + "\n");
    }
  }
}

export function requireAcknowledgements(members: readonly { id: string; provider: string }[],
  acknowledgements: Record<string, true>, piAcknowledgements: Record<string, true>) {
  if (Object.keys(piAcknowledgements).some(id => !members.some(member => member.id === id && member.provider === "pi"))) {
    throw new Error("Pi acknowledgements must refer to Pi members in the latest selection.");
  }
  const required = members.filter(member => requiresGeneratedAcknowledgement(member.provider));
  if (Object.keys(acknowledgements).some(id => !required.some(member => member.id === id))) {
    throw new Error("Acknowledgements must refer to members that require them in the latest selection.");
  }
  for (const { id, provider } of required) {
    if (acknowledgements[id] === true || (provider === "pi" && piAcknowledgements[id] === true)) continue;
    const label = provider === "pi" ? "unrestricted Pi access" : provider === "codex" ? "the Codex sandbox limits" : "unrestricted agy access";
    throw new Error(`Acknowledge ${label} for member ${id} before approving.`);
  }
}

async function startIdle(paseo: Api, agentId: string, member: GeneratedMember) {
  const harness = generatedHarnessName(member.profile?.provider);
  try {
    const agent = paseo.agents.ref(agentId);
    const result = await agent.commands();
    if (!Array.isArray(result?.commands) || result.error != null) {
      throw new GeneratedStartupError(member.id, harness, result?.error);
    }
    // Paseo can list commands even when Codex thread/start failed. Runtime info is only published
    // after the native thread exists. The new thread has no saved sessionId until its first turn.
    const provider = member.profile?.provider;
    if (provider === "codex" || (provider && isAgy(provider))) {
      const info = (await agent.refresh())?.agent.runtimeInfo;
      if (provider === "codex" ? info?.provider !== "codex" : !info?.sessionId) {
        throw new Error("The provider did not return idle session information.");
      }
    }
  } catch (error) {
    if (error instanceof GeneratedStartupError) throw error;
    throw new GeneratedStartupError(member.id, harness, error);
  }
}

export async function approveMemberProposal(
  { workspaceId, proposalId, sequence, selectionHash, acknowledgements = {}, piAcknowledgements = {} }: RpcInput<typeof researchMemberApprovalRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof researchMemberApprovalRpc>> {
  const project = await projectOf(paseo, { workspaceId });
  const root = await realpath(project.root);
  return withProjectWriteLock(root, async () => {
    const context = await researchContext({ workspaceId }, paseo, { ...project, root });
    const { own, listing, workspace } = context;
    if (!own || teamFileErrors(listing, own.file).length || !workspace) throw new Error("The Workspace has no valid Swarm definition.");
    if (await realpath(workspace.workspaceDirectory).catch(() => null) !== root) throw new Error("Generate members only in the Project checkout.");
    const store = await generatedStore(root, project.id, own.team.id, true);
    const history = (await generatedEntries(store)).filter(entry => entry.intent.proposalId === proposalId);
    const prior = history.find(entry => entry.intent.selection.sequence === sequence);
    const previousApproval = history.find(entry => entry.status === "approved");
    if (previousApproval && (previousApproval !== prior || prior.intent.workspaceId !== workspaceId || prior.intent.selectionHash !== selectionHash)) {
      throw new Error("This proposal was already approved for another selection or Workspace.");
    }

    const directory = await proposalDirectory(root, own.team.id);
    const selection = await latestMemberSelection(root, directory, proposalId, await readdir(join(root, directory), { withFileTypes: true }), true);
    if (!selection || selection.sequence !== sequence || generatedHash(selection) !== selectionHash) {
      throw new Error("The latest selection changed. Review and approve it again.");
    }
    const active = await activeGenerated(root, project.id, own.team, workspaceId);
    if (previousApproval) {
      requireAcknowledgements(previousApproval.intent.members.map(member => ({ id: member.id, provider: member.launchSnapshot.provider })), acknowledgements, piAcknowledgements);
      await writeGeneratedMirror(root, store, previousApproval.intent, "approved", previousApproval.removed);
      const inactive = active.find(entry => entry.key === previousApproval.key)?.removed ?? previousApproval.removed;
      return { status: "approved", memberIds: previousApproval.intent.members.filter(member => !inactive.includes(member.id)).map(member => member.id) };
    }
    const { team, roleOwners } = effectiveGenerated(own.team, active);
    const record = await readMemberProposal(root, directory, proposalId);
    if (selection.proposalHash !== generatedHash(record.proposal)) throw new Error("The proposal changed or the saved selection predates approval support. Save the selection again.");
    const { choice, launches, roles: editedRoles, estimates, parentGrants, parentRoleId, modelGuideHash } = await validateSelectionLaunches(root, paseo, team, record, selection.compositionId, selection.overrides, selection.edits);
    if (selection.modelGuideHash !== modelGuideHash) throw new Error("The model guide changed after the selection was saved. Review and save the selection again.");
    if (!selection.edits && canonical(estimates) !== canonical(record.estimates)) throw new Error("The model guide estimates changed. Ask the Orchestrator to re-propose.");
    const proposed = new Map(editedRoles.map(role => [role.id, role]));
    const roles: GeneratedIntent["roles"] = editedRoles.map(role => ({
      id: role.id, name: role.name, grants: role.grants,
      promptFiles: prior?.intent.roles.find(previous => previous.id === role.id)?.promptFiles ??
        [generatedPromptFile(store, role.id, `${proposalId}.${sequence}`)],
      promptHash: generatedHash(role.promptBody),
    }));
    requireAcknowledgements(launches.map(({ member, settings }) => ({ id: member.id, provider: settings.provider })), acknowledgements, piAcknowledgements);

    const versions = new Map<string, Promise<string>>();
    const members = await Promise.all(launches.map(({ member, settings }) => {
      const grants = proposed.get(member.roleId)?.grants ?? team.roles.find(role => role.id === member.roleId)?.grants ?? [];
      const missing = missingGrantInstructions(grants, parentRoleId, grant => withinSwarmGrant(grant, parentGrants));
      if (missing.length) throw new Error(`A selected Role exceeds the current Orchestrator Swarm grants. ${missing.join(" ")}`);
      return generatedMemberProfile(paseo, member, settings, grants, versions,
        !!prior && !prior.intent.members.find(entry => entry.id === member.id)?.profile);
    }));
    const intent: GeneratedIntent = {
      projectId: project.id, workspaceId, teamId: own.team.id, policyRevision: GENERATED_POLICY, proposalId, selection, selectionHash,
      approvedAt: prior?.intent.approvedAt ?? new Date().toISOString(), tier: choice.tier, roles, members,
      ...(!prior || prior.intent.roleOwners ? { roleOwners: Object.fromEntries(
        [...roleOwners].filter(([id]) => members.some(member => member.roleId === id)),
      ) } : {}),
      orchestratorMemberId: record.fromMemberId,
    };
    return applyGeneratedIntent(context, paseo, store, intent, new Map([...proposed].map(([id, role]) => [id, role.promptBody])), history);
  });
}

export async function generatedMemberProfile(paseo: Api, member: Pick<GeneratedMember, "id" | "name" | "roleId">,
  settings: GeneratedMember["launchSnapshot"], grants: GeneratedMember["grants"], versions = new Map<string, Promise<string>>(),
  legacyClaude = false): Promise<GeneratedMember> {
  const modeId = generatedMode(settings);
  const base = { id: member.id, name: member.name, roleId: member.roleId, launchSnapshot: { ...settings, modeId }, grants };
  const provider = settings.provider;
  if (provider === "claude") {
    return { ...base, ...(!legacyClaude
      ? { profile: { provider: "claude", policy: "best-effort" } } as const : {}), ...claudeLimits(grants) };
  }
  if (Object.keys(settings.featureValues ?? {}).some(key => provider !== "opencode" || key !== "auto_accept" || settings.featureValues?.[key] !== false)) {
    throw new Error(`Unsupported provider feature for generated member ${member.id}.`);
  }
  if (provider !== "opencode" && provider !== "pi" && provider !== "codex" && !isAgy(provider)) {
    throw new Error("This provider is unavailable for generated members.");
  }
  const openCodeOptions = provider === "opencode" ? openCodeLimits(grants) : undefined;
  const codexOptions = provider === "codex" ? codexLimits(grants) : undefined;
  const check = versions.get(provider) ?? generatedHarnessVersion(paseo, provider);
  versions.set(provider, check);
  const version = await check;
  if (openCodeOptions) return { ...base, profile: { provider: "opencode", policy: "best-effort", version }, options: openCodeOptions, env: {} };
  if (codexOptions) return { ...base, profile: { provider: "codex", policy: "sandboxed-acknowledged", version, acknowledged: true }, options: codexOptions, env: {} };
  if (provider === "pi" || isAgy(provider)) {
    return { ...base, profile: { provider, policy: "unrestricted", version, acknowledged: true }, options: {}, env: {} };
  }
  throw new Error("The generated provider profile could not be resolved.");
}

export async function applyGeneratedIntent(context: Awaited<ReturnType<typeof researchContext>>, paseo: Api,
  store: NonNullable<Awaited<ReturnType<typeof generatedStore>>>, intent: GeneratedIntent,
  prompts: ReadonlyMap<string, string>, history: Awaited<ReturnType<typeof generatedEntries>>) {
  const { own, project: { root } } = context;
  if (!own) throw new Error("The Workspace has no valid Swarm definition.");
  const { workspaceId, selection, roles, members } = intent;
  const prior = history.find(entry => entry.intent.selection.sequence === selection.sequence);
  const key = generatedKey(intent);
  const restoring = prior?.status === "approved";
  if (restoring && prior.removed.length) throw new Error("The generated member is no longer active.");
  if (prior && canonical(prior.intent) !== canonical(intent)) throw new Error("Approval inputs changed. Ask the Orchestrator to re-propose.");

  // If a process stopped mid-apply, clear only its own sessions before another attempt.
  for (const entry of history.filter(entry => entry.status !== "approved" && entry.intent.workspaceId === workspaceId)) {
    await archiveGenerated(paseo, root, entry.intent);
  }
  const targetIds = new Set(members.map(member => member.id.toLowerCase()));
  if ((await currentAgents(paseo)).some(({ agent }) => !agent.archivedAt && agent.workspaceId === workspaceId &&
    agent.labels[TEAM_LABEL] === own.team.id && targetIds.has(agent.labels[MEMBER_LABEL]?.toLowerCase() ?? ""))) {
    throw new Error("An active session already uses a proposed member ID.");
  }
  if (!prior) {
    await writeGeneratedIntent(store, intent);
    await generatedEntries(store);
  }
  let stage = "Could not publish the generated manifest.";
  try {
    if (!restoring) {
      await writeGeneratedMirror(root, store, intent, "applying");
      stage = "Could not prepare the generated Role prompts.";
      for (const role of roles) {
        const file = role.promptFiles[0]!, body = prompts.get(role.id)!;
        const present = await projectImportText(root, file);
        if (present === null) {
          if (!await writeProjectFile(root, file, body, false)) throw new Error(`The generated prompt for ${role.id} already exists.`);
        } else if (generatedHash(present) !== role.promptHash) {
          throw new Error(`The generated prompt for ${role.id} differs from the host approval.`);
        }
      }
    }
    stage = "Apply could not create the generated sessions.";
    await applyResearchUnlocked(context, own.team, {}, paseo, { approval: intent });
    stage = "The generated sessions could not finish idle startup.";
    const agents = await generatedAgents(paseo, root, intent);
    const observed: Record<string, CodexStartup> = {};
    for (const member of members) {
      const agent = agents.find(agent => !agent.archivedAt && agent.labels[MEMBER_LABEL] === member.id);
      if (!agent) throw new GeneratedStartupError(member.id, generatedHarnessName(member.profile?.provider), null);
      // Pi create already requires an idle get_state response. Other adapters use commands as a process-readiness check.
      if (member.profile?.provider !== "pi") await startIdle(paseo, agent.id, member);
      if (member.profile?.provider === "codex" && "sandbox_mode" in member.options && member.options.sandbox_mode) {
        const policy = await readGeneratedCodexStartup(store, key, agent.id).catch(() => null);
        if (!policy || policy.sandbox !== codexSandbox(member.options.sandbox_mode)) {
          throw new GeneratedStartupError(member.id, "Codex", "sandbox policy could not be verified");
        }
        if (canonical(policy.paseoTools) !== canonical(generatedCodexPaseoTools(member.grants))) {
          throw new GeneratedStartupError(member.id, "Codex", "Codex Paseo tool inventory could not be verified");
        }
        observed[member.id] = policy;
      }
    }
    stage = "Could not commit the host approval receipt.";
    if (!restoring) await finishGeneratedApproval(store, key, "approved", observed);
  } catch (error) {
    const cleanup = await Promise.allSettled([archiveGenerated(paseo, root, intent),
      ...(restoring ? [] : [finishGeneratedApproval(store, key, "failed")])]);
    if (!restoring) await writeGeneratedMirror(root, store, intent, "failed").catch(() => {});
    const reason = error instanceof ApplySessionConflictError ? ` Apply preflight: ${error.message}.`
      : error instanceof GeneratedStartupError ? ` ${error.harness === "Pi" ? `${stage} ` : ""}${error.message}` : ` ${stage}`;
    if (cleanup.some(outcome => outcome.status === "rejected")) throw new Error(`Approval failed and cleanup is incomplete.${reason} Retry to finish cleanup.`);
    throw new Error(`Approval failed.${reason} Generated sessions were archived. Retry approval after checking the Project and provider.`);
  }
  if (restoring) return { status: "approved" as const, memberIds: members.map(member => member.id) };
  // The host receipt commits admission. A later retry can repair display files without creating again.
  await writeGeneratedMirror(root, store, intent, "approved");
  const memberIds = members.map(member => member.id);
  // The create hook could not admit these members before approval committed.
  const agents = await generatedAgents(paseo, root, intent).catch(() => []);
  const reopenFailed = (await Promise.all(members.map(async member => {
    const { id } = member;
    // Pi and Codex attach dormant messaging on create. Their idle sessions cannot be reloaded safely.
    if (member.profile?.provider === "pi" || member.profile?.provider === "codex") return null;
    const current = agents.find(agent => !agent.archivedAt && agent.labels[MEMBER_LABEL] === id);
    if (!current) return id;
    try {
      await paseo.agents.ref(current.id).reload();
      await startIdle(paseo, current.id, member);
    }
    catch { return id; }
    return null;
  }))).filter(id => id !== null);
  return { status: "approved" as const, memberIds, ...(reopenFailed.length ? { reopenFailed } : {}) };
}

export { removeGeneratedMember } from "./swarm-spawn";
