import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { researchGeneratedRemoveRpc, researchMemberApprovalRpc } from "../shared/research-rpc";
import { withinSwarmGrant } from "../shared/member-proposal-v2";
import { canonical, MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { activeGenerated, claudeLimits, effectiveGenerated, finishGeneratedApproval, GENERATED_LABEL, GENERATED_POLICY,
  generatedEntries, generatedHash, generatedKey, generatedPromptFile, generatedStore, reservedGeneratedSessions,
  writeGeneratedIntent, writeGeneratedMirror, type GeneratedIntent, type GeneratedMember } from "./generated-layer";
import { latestMemberSelection, readMemberProposal, validateSelectionLaunches } from "./member-selections";
import { allPages } from "./pagination";
import { projectImportText, writeProjectFile } from "./project-files";
import { applyResearchUnlocked, readResearchRuntimeFile, researchContext, withProjectWriteLock } from "./research-team";
import { generatedHarnessName, generatedHarnessVersion, generatedMode, GeneratedStartupError, openCodeLimits } from "./generated-providers";
import { existingRuntimeFile } from "./swarm-paths";
import { proposalDirectory } from "./swarm-proposal-store";
import { projectOf, teamFileErrors } from "./team-directory";

type Api = PluginHandlerContext["paseo"];
const currentAgents = (paseo: Api) => allPages(cursor => paseo.agents.list({
  filter: { includeArchived: true, includeBackground: true }, page: { limit: 100, cursor },
}));

async function generatedAgents(paseo: Api, root: string, intent: GeneratedIntent) {
  const key = generatedKey(intent);
  const sessions = await reservedGeneratedSessions(root, intent);
  return (await currentAgents(paseo)).map(({ agent }) => agent).filter(agent =>
    agent.workspaceId === intent.workspaceId && agent.labels[TEAM_LABEL] === intent.teamId &&
    agent.labels[GENERATED_LABEL] === key && sessions.has(agent.id) && sessions.get(agent.id) === agent.labels[MEMBER_LABEL]);
}

async function archiveGenerated(paseo: Api, root: string, intent: GeneratedIntent, memberId?: string) {
  const agents = (await generatedAgents(paseo, root, intent)).filter(agent => !memberId || agent.labels[MEMBER_LABEL] === memberId);
  const failures = await Promise.allSettled(agents.filter(agent => !agent.archivedAt).map(agent => paseo.agents.ref(agent.id).archive()));
  if (failures.some(outcome => outcome.status === "rejected")) throw new Error("Some generated sessions could not be archived. Retry after they are available.");
  const archived = new Set(agents.map(agent => agent.id));
  const file = await existingRuntimeFile(root, intent.teamId);
  if (file && archived.size) {
    const runtime = await readResearchRuntimeFile(root, file);
    if (runtime?.workspaceId === intent.workspaceId) {
      const members = runtime.members.filter(member => !archived.has(member.agentId));
      if (members.length !== runtime.members.length) await writeProjectFile(root, file, JSON.stringify({ ...runtime, members }, null, 2) + "\n");
    }
  }
}

function requirePiAcknowledgements(ids: readonly string[], acknowledgements: Record<string, true>) {
  if (Object.keys(acknowledgements).some(id => !ids.includes(id))) {
    throw new Error("Pi acknowledgements must refer to Pi members in the latest selection.");
  }
  for (const id of ids) {
    if (acknowledgements[id] !== true) throw new Error(`Acknowledge unrestricted Pi access for member ${id} before approving.`);
  }
}

async function startIdle(paseo: Api, agentId: string, member: GeneratedMember) {
  const harness = generatedHarnessName(member.profile?.provider);
  let result: Awaited<ReturnType<ReturnType<Api["agents"]["ref"]>["commands"]>>;
  try { result = await paseo.agents.ref(agentId).commands(); }
  catch (error) { throw new GeneratedStartupError(member.id, harness, error); }
  if (!Array.isArray(result?.commands) || result.error != null) throw new GeneratedStartupError(member.id, harness, result?.error);
}

export async function approveMemberProposal(
  { workspaceId, proposalId, sequence, selectionHash, piAcknowledgements = {} }: RpcInput<typeof researchMemberApprovalRpc>,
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
      requirePiAcknowledgements(previousApproval.intent.members.filter(member => member.profile?.provider === "pi").map(member => member.id), piAcknowledgements);
      await writeGeneratedMirror(root, store, previousApproval.intent, "approved", previousApproval.removed);
      return { status: "approved", memberIds: previousApproval.intent.members.filter(member => !previousApproval.removed.includes(member.id)).map(member => member.id) };
    }
    const { team } = effectiveGenerated(own.team, active);
    const record = await readMemberProposal(root, directory, proposalId);
    if (selection.proposalHash !== generatedHash(record.proposal)) throw new Error("The proposal changed or the saved selection predates approval support. Save the selection again.");
    const { choice, launches, estimates, parentGrants, modelGuideHash } = await validateSelectionLaunches(root, paseo, team, record, selection.compositionId, selection.overrides);
    if (selection.modelGuideHash !== modelGuideHash) throw new Error("The model guide changed after the selection was saved. Review and save the selection again.");
    if (canonical(estimates) !== canonical(record.estimates)) throw new Error("The model guide estimates changed. Ask the Orchestrator to re-propose.");
    const proposed = new Map(record.proposal.roles.map(role => [role.id, role]));
    const roles: GeneratedIntent["roles"] = record.proposal.roles.map(role => ({
      id: role.id, name: role.name, grants: role.grants, promptFiles: [generatedPromptFile(store, role.id)], promptHash: generatedHash(role.promptBody),
    }));
    requirePiAcknowledgements(launches.filter(({ settings }) => settings.provider === "pi").map(({ member }) => member.id), piAcknowledgements);

    const versions = new Map<string, Promise<string>>();
    const members = await Promise.all(launches.map(async ({ member, settings }): Promise<GeneratedMember> => {
      const modeId = generatedMode(settings);
      const grants = proposed.get(member.roleId)?.grants ?? team.roles.find(role => role.id === member.roleId)?.grants ?? [];
      if (grants.some(grant => !withinSwarmGrant(grant, parentGrants))) throw new Error("A selected Role exceeds the current Orchestrator Swarm grants.");
      const base = { id: member.id, name: member.name, roleId: member.roleId, launchSnapshot: { ...settings, modeId }, grants };
      const provider = settings.provider;
      if (provider !== "opencode" && provider !== "pi") {
        return { ...base, ...(!prior || prior.intent.members.find(entry => entry.id === member.id)?.profile
          ? { profile: { provider: "claude", policy: "best-effort" } } as const : {}), ...claudeLimits(grants) };
      }
      if (Object.keys(settings.featureValues ?? {}).some(key => provider !== "opencode" || key !== "auto_accept" || settings.featureValues?.[key] !== false)) {
        throw new Error(`Unsupported provider feature for generated member ${member.id}.`);
      }
      const options = provider === "opencode" ? openCodeLimits(grants) : undefined;
      const check = versions.get(provider) ?? generatedHarnessVersion(paseo, provider);
      versions.set(provider, check);
      const version = await check;
      return options
        ? { ...base, profile: { provider: "opencode", policy: "best-effort", version }, options, env: {} }
        : { ...base, profile: { provider: "pi", policy: "unrestricted", version, acknowledged: true }, options: {}, env: {} };
    }));
    const intent: GeneratedIntent = {
      projectId: project.id, workspaceId, teamId: own.team.id, policyRevision: GENERATED_POLICY, proposalId, selection, selectionHash,
      approvedAt: prior?.intent.approvedAt ?? new Date().toISOString(), tier: choice.tier, roles, members,
      orchestratorMemberId: record.fromMemberId,
    };
    const key = generatedKey(intent);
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
    if (!prior) await writeGeneratedIntent(store, intent);
    try {
      await writeGeneratedMirror(root, store, intent, "applying");
      for (const role of roles) {
        const file = role.promptFiles[0]!, body = proposed.get(role.id)!.promptBody;
        const present = await projectImportText(root, file);
        if (present === null) {
          if (!await writeProjectFile(root, file, body, false)) throw new Error(`The generated prompt for ${role.id} already exists.`);
        } else if (generatedHash(present) !== role.promptHash) {
          throw new Error(`The generated prompt for ${role.id} differs from the host approval.`);
        }
      }
      await applyResearchUnlocked(context, own.team, {}, paseo, { approval: intent });
      const agents = await generatedAgents(paseo, root, intent);
      for (const member of members) {
        const agent = agents.find(agent => !agent.archivedAt && agent.labels[MEMBER_LABEL] === member.id);
        if (!agent) throw new GeneratedStartupError(member.id, generatedHarnessName(member.profile?.provider), null);
        // Pi create already requires an idle get_state response. Other adapters use commands as a process-readiness check.
        if (member.profile?.provider !== "pi") await startIdle(paseo, agent.id, member);
      }
      await finishGeneratedApproval(store, key, "approved");
    } catch (error) {
      const cleanup = await Promise.allSettled([archiveGenerated(paseo, root, intent), finishGeneratedApproval(store, key, "failed")]);
      await writeGeneratedMirror(root, store, intent, "failed").catch(() => {});
      const reason = error instanceof GeneratedStartupError ? ` ${error.message}` : "";
      if (cleanup.some(outcome => outcome.status === "rejected")) throw new Error(`Approval failed and cleanup is incomplete.${reason} Retry to finish cleanup.`);
      throw new Error(`Approval failed.${reason} Generated sessions were archived. Retry approval after checking the Project and provider.`);
    }
    // The host receipt commits admission. A later retry can repair display files without creating again.
    await writeGeneratedMirror(root, store, intent, "approved");
    const memberIds = members.map(member => member.id);
    // The create hook could not admit these members before approval committed.
    const agents = await generatedAgents(paseo, root, intent).catch(() => []);
    const reopenFailed = (await Promise.all(members.map(async member => {
      const { id } = member;
      // Pi attaches dormant messaging on reserved create. Reload needs a transcript Pi has not written yet.
      if (member.profile?.provider === "pi") return null;
      const current = agents.find(agent => !agent.archivedAt && agent.labels[MEMBER_LABEL] === id);
      if (!current) return id;
      try {
        await paseo.agents.ref(current.id).reload();
        await startIdle(paseo, current.id, member);
      }
      catch { return id; }
      return null;
    }))).filter(id => id !== null);
    return { status: "approved", memberIds, ...(reopenFailed.length ? { reopenFailed } : {}) };
  });
}

export async function removeGeneratedMember(
  { workspaceId, memberId }: RpcInput<typeof researchGeneratedRemoveRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof researchGeneratedRemoveRpc>> {
  const project = await projectOf(paseo, { workspaceId });
  const root = await realpath(project.root);
  return withProjectWriteLock(root, async () => {
    const { own, listing } = await researchContext({ workspaceId }, paseo, { ...project, root });
    if (!own || teamFileErrors(listing, own.file).length) throw new Error("The Workspace has no valid Swarm definition.");
    const store = await generatedStore(root, project.id, own.team.id, true);
    const matching = (await generatedEntries(store)).filter(entry => entry.status === "approved" && entry.intent.workspaceId === workspaceId &&
      entry.intent.members.some(member => member.id === memberId));
    const entry = matching.find(entry => !entry.removed.includes(memberId)) ?? matching.at(-1);
    if (!entry) throw new Error("Unknown generated member.");
    if (!entry.removed.includes(memberId)) {
      await archiveGenerated(paseo, root, entry.intent, memberId);
      await finishGeneratedApproval(store, entry.key, `removed.${memberId}`);
    }
    await writeGeneratedMirror(root, store, entry.intent, "approved", [...new Set([...entry.removed, memberId])]);
    return { memberId };
  });
}
