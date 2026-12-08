import type { ResearchTeam } from "../shared/research-team";
import { allowsSwarmTool, canProposeModelGuide, canReadModelGuide, memberRole, type SwarmGrant } from "../shared/swarm-grants";

export type Capability = SwarmGrant["capability"];

export const permissionGroups = {
  swarm: ["team.message", "swarm.propose", "swarm.spawn", "paseo.read"],
  workspace: ["files.read", "files.write", "shell", "web.search", "web.fetch"],
} as const satisfies Record<string, readonly Capability[]>;
export const capabilities = [...permissionGroups.swarm, ...permissionGroups.workspace];

export function defaultRoleGrants(isOrchestratorRole: boolean): SwarmGrant[] {
  const role = {};
  const grants: SwarmGrant[] = [{ capability: "team.message" }];
  if (canProposeModelGuide(role, isOrchestratorRole)) grants.push({ capability: "swarm.propose" });
  if (canReadModelGuide(role, isOrchestratorRole)) grants.push({ capability: "paseo.read" });
  return grants;
}

export function addRoleGrants(grants: SwarmGrant[], selected: readonly Capability[]): SwarmGrant[] {
  return [...grants, ...selected.filter(capability => !grants.some(grant => grant.capability === capability)).map(capability => ({ capability }))];
}

export function unknownRoleRecipients(grants: SwarmGrant[] | undefined, memberIds: readonly string[]) {
  return [...new Set(grants?.flatMap(grant => grant.capability === "team.message" && Array.isArray(grant.scope)
    ? grant.scope.filter(id => !memberIds.includes(id)) : []))];
}

export function removeRoleRecipient(grants: SwarmGrant[], recipient: string) {
  return grants.flatMap(grant => {
    if (grant.capability !== "team.message" || !Array.isArray(grant.scope) || !grant.scope.includes(recipient)) return [grant];
    const scope = grant.scope.filter(value => value !== recipient);
    return scope.length ? [{ ...grant, scope }] : [];
  });
}

export function differsFromDefault(grants: SwarmGrant[], defaults: SwarmGrant[]) {
  return grants.length !== defaults.length || defaults.some(expected => !grants.some(grant =>
    grant.capability === expected.capability && (!("scope" in grant) || grant.scope === undefined || grant.scope === "*")));
}

function swarmToolAvailability(team: ResearchTeam, memberId: string) {
  const role = memberRole(team, memberId);
  const coordinator = memberId === team.orchestratorMemberId;
  return [
    !!role && (!role.grants || role.grants.some(grant => grant.capability === "team.message")),
    canProposeModelGuide(role, coordinator),
    allowsSwarmTool(role, "swarm.spawn"),
    canReadModelGuide(role, coordinator),
  ];
}

export function membersWithChangedSwarmTools(before: ResearchTeam, after: ResearchTeam, liveMemberIds: ReadonlySet<string>) {
  return after.members.filter(member => {
    if (!liveMemberIds.has(member.id) || !before.members.some(saved => saved.id === member.id)) return false;
    const previous = swarmToolAvailability(before, member.id);
    return swarmToolAvailability(after, member.id).some((allowed, index) => allowed !== previous[index]);
  }).map(member => member.name || member.id);
}

export function serializeRoleGrants(grants: SwarmGrant[]): SwarmGrant[] {
  return grants.map(grant => {
    switch (grant.capability) {
      case "files.read":
      case "files.write":
      case "web.fetch": {
        const scope = grant.scope?.map(value => value.trim()).filter(Boolean);
        return scope?.length ? { capability: grant.capability, scope } : { capability: grant.capability };
      }
      default:
        return grant;
    }
  });
}
