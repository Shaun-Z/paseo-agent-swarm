import { createHash } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { MEMBER_LABEL, TEAM_LABEL, type ResearchTeam } from "../../shared/research-team";
import { DEFAULT_EXPIRY_MINUTES } from "../../shared/concurrency-policy";
import { SpawnPolicySchema } from "../../shared/spawn-policy";
import { activeGenerated, effectiveGenerated, GENERATED_LABEL, promotedSession } from "../generated-layer";
import { generatedAgentsByReceipt } from "../generated-members";
import { parentSession } from "../member-moves";
import { FRAME_MAX, serializeObject } from "../kernel-client/framing";

export const digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** The kernel refuses larger values (SPEC 14.5). The plugin itself has no upper limit for these settings. */
const kernelSpawnLimits = { maxGeneratedMembers: 256, maxDepth: 16 } as const;

/** The effective spawn settings, written out because the kernel's defaults differ, and those that the kernel cannot hold. */
export function projectSpawnPolicy(team: Pick<ResearchTeam, "spawnPolicy">) {
  const settings = SpawnPolicySchema.parse(team.spawnPolicy ?? {});
  const aboveLimit = (Object.keys(kernelSpawnLimits) as (keyof typeof kernelSpawnLimits)[])
    .filter(setting => settings[setting] > kernelSpawnLimits[setting])
    .map(setting => ({ setting, value: settings[setting], limit: kernelSpawnLimits[setting] }));
  const { rate } = settings;
  return { aboveLimit, spawnPolicy: {
    auto_approve: settings.autoApprove, max_generated_members: settings.maxGeneratedMembers, max_depth: settings.maxDepth,
    allowed_providers: [...new Set(settings.allowedProviders)],
    ...(rate && { rate: { window_minutes: rate.windowMinutes, max_spawns: rate.maxSpawns } }),
  } };
}

export function policyProjection(team: ResearchTeam, parents?: ReadonlyMap<string, string>) {
  const { aboveLimit, spawnPolicy } = projectSpawnPolicy(team);
  const policy = {
    format: 1,
    orchestrator_member_id: team.orchestratorMemberId,
    roles: team.roles.map(role => ({ role_id: role.id, ...(role.grants !== undefined && { grants: role.grants.map(grant => {
      const { scope, ...fields } = grant as typeof grant & { scope?: string | string[] };
      return scope === undefined ? fields : { ...fields, scope: Array.isArray(scope) ? [...new Set(scope)] : scope };
    }) }) })),
    members: team.members.map(member => {
      const parent = parents?.get(member.id);
      return { member_id: member.id, role_id: member.roleId, provider: member.launchSnapshot.provider,
        ...(parent && { parent_member_id: parent }) };
    }),
    concurrency: {
      per_provider: { ...team.concurrency?.perProvider },
      expiry_minutes: team.concurrency?.expiryMinutes ?? DEFAULT_EXPIRY_MINUTES,
    },
    // Never lower a value silently. Without this part Shadow cannot judge spawns, and a switch to the kernel refuses.
    ...(!aboveLimit.length && { spawn_policy: spawnPolicy }),
  };
  return { policy, policyDigest: digest(serializeObject(policy, FRAME_MAX, true)) };
}

export async function livePolicyProjection(team: ResearchTeam, project: { id: string; root: string }, workspaceId: string,
  paseo: PluginHandlerContext["paseo"]) {
  const receipts = await activeGenerated(project.root, project.id, team, workspaceId);
  const effective = effectiveGenerated(team, receipts);
  const spawned = [...effective.launch].flatMap(([id, launch]) => launch.parent ? [{ id, launch, parent: launch.parent }] : []);
  if (!spawned.length) return policyProjection(team);

  const agents = await generatedAgentsByReceipt(paseo, receipts);
  const verified = new Map<string, { agentId: string; depth: number }>();
  const parents = new Map<string, string>();
  for (const { id, launch, parent } of spawned.sort((a, b) => a.parent.depth - b.parent.depth)) {
    const live = agents.get(launch.key)?.filter(agent => !agent.archivedAt &&
      agent.labels[MEMBER_LABEL] === id && agent.provider === launch.member.launchSnapshot.provider);
    if (live?.length !== 1) continue;
    const ancestor = verified.get(parent.memberId);
    if (ancestor) {
      if (ancestor.agentId !== parent.agentId || ancestor.depth + 1 !== parent.depth) continue;
    } else {
      if (parent.depth !== 1 || !team.members.some(member => member.id === parent.memberId)) continue;
      // The same rule as for messages and spawns. An approval that does not lead to the parent's session leaves the member without a parent.
      const agentId = await parentSession({ root: project.root, projectId: project.id, workspaceId, teamId: team.id }, parent).catch(() => undefined);
      const agent = agentId && (await paseo.agents.ref(agentId).refresh())?.agent;
      if (!agent || agent.archivedAt || agent.workspaceId !== workspaceId || agent.labels[TEAM_LABEL] !== team.id ||
          agent.labels[MEMBER_LABEL] !== parent.memberId ||
          (agent.labels[GENERATED_LABEL] && !promotedSession(effective, workspaceId, parent.memberId, agent))) continue;
    }
    parents.set(id, parent.memberId);
    verified.set(id, { agentId: live[0]!.id, depth: parent.depth });
  }
  // Keep the existing configured order and make the added portion of the digest independent of host listing order.
  const members = effective.members.filter(member => parents.has(member.id)).sort((a, b) => a.id.localeCompare(b.id));
  const roleIds = new Set(members.map(member => member.roleId));
  const roles = effective.team.roles.filter(role => effective.roleIds.has(role.id) && roleIds.has(role.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  return policyProjection({ ...team, members: [...team.members, ...members], roles: [...team.roles, ...roles] }, parents);
}
