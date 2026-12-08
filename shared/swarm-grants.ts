import { z } from "zod";
import { TEAM_ID_PATTERN } from "./team-storage";

export const MODEL_GUIDE_TOOL = "swarm_model_guide";
export const PROPOSE_MODEL_GUIDE_TOOL = "swarm_propose_model_guide";
export const PASEO_READ_TOOLS = ["list_providers", "list_models", "inspect_provider"] as const;
const memberId = z.string().trim().regex(TEAM_ID_PATTERN);
const projectGlob = z.string().trim().min(1).refine(value =>
  !value.startsWith("/") && !/^[a-z]:/i.test(value) && !/[\\\x00-\x1f]/.test(value) &&
  value.split("/").every(segment => !!segment && segment !== "." && segment !== ".."),
"Use a Project-relative glob without traversal");
const httpsHost = z.string().trim().regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/, "Use an HTTPS hostname without scheme, port or path")
  .refine(value => !value.includes(".."), "Use an HTTPS hostname").transform(value => value.toLowerCase());

const filesReadGrant = z.strictObject({ capability: z.literal("files.read"), scope: z.array(projectGlob).min(1).optional() });
const filesWriteGrant = z.strictObject({ capability: z.literal("files.write"), scope: z.array(projectGlob).min(1).optional() });
const webFetchGrant = z.strictObject({ capability: z.literal("web.fetch"), scope: z.array(httpsHost).min(1).optional() });
const otherGrants = [
  z.strictObject({ capability: z.literal("shell") }),
  z.strictObject({ capability: z.literal("web.search") }),
  z.strictObject({ capability: z.literal("team.message"), scope: z.union([z.literal("*"), z.array(memberId).min(1)]).optional() }),
  z.strictObject({ capability: z.literal("swarm.propose") }),
  z.strictObject({ capability: z.literal("swarm.spawn") }),
  z.strictObject({ capability: z.literal("paseo.read"), scope: z.array(z.enum(PASEO_READ_TOOLS)).min(1).optional() }),
] as const;
export const SwarmGrantSchema = z.discriminatedUnion("capability", [filesReadGrant, filesWriteGrant, webFetchGrant, ...otherGrants]);
export const SwarmGrantsSchema = z.array(SwarmGrantSchema).max(32);
// Draft persistence keeps unfinished text entries and lets Apply validate the full list.
const draftScope = z.array(z.string()).optional();
export const DraftSwarmGrantsSchema = z.array(z.discriminatedUnion("capability", [
  filesReadGrant.extend({ scope: draftScope }), filesWriteGrant.extend({ scope: draftScope }),
  webFetchGrant.extend({ scope: draftScope }), ...otherGrants,
]));

export type SwarmGrant = z.infer<typeof SwarmGrantSchema>;
type RoleGrantSource = { grants?: readonly SwarmGrant[] };

export function memberRole(team: {
  roles: readonly (RoleGrantSource & { id: string })[];
  members: readonly { id: string; roleId: string }[];
}, memberId: string) {
  const member = team.members.find(entry => entry.id === memberId);
  return member && team.roles.find(role => role.id === member.roleId);
}

/** A missing policy keeps the established defaults for a configured Role. */
export function allowsSwarmTool(role: RoleGrantSource | undefined, capability: "team.message" | "swarm.propose" | "swarm.spawn" | "paseo.read", recipient?: string) {
  if (!role) return false;
  if (!role.grants) return capability !== "swarm.spawn";
  return role.grants.some(grant => grant.capability === capability &&
    (grant.capability !== "team.message" || grant.scope === undefined || grant.scope === "*" || (!!recipient && grant.scope.includes(recipient))));
}

export function rolesWithSpawnGrant<Role extends RoleGrantSource>(roles: readonly Role[]) {
  return roles.filter(role => allowsSwarmTool(role, "swarm.spawn"));
}

/** Only the Orchestrator inherits the legacy default for guide proposals. */
export function canProposeModelGuide(role: RoleGrantSource | undefined, isOrchestrator: boolean) {
  return (isOrchestrator || !!role?.grants) && allowsSwarmTool(role, "swarm.propose");
}

export function canReadModelGuide(role: RoleGrantSource | undefined, isOrchestrator: boolean) {
  return canProposeModelGuide(role, isOrchestrator) ||
    ((isOrchestrator || !!role?.grants) && allowsSwarmTool(role, "paseo.read"));
}

export function missingGrantInstruction(grant: SwarmGrant, roleId: string, allows: (grant: SwarmGrant) => boolean) {
  if (allows(grant)) return;
  const scope = "scope" in grant ? grant.scope : undefined;
  // Use the same ceiling per literal so values already covered by the parent are omitted.
  const missing = Array.isArray(scope)
    ? [...new Set(scope.filter(value => !allows({ ...grant, scope: [value] } as SwarmGrant)))].sort().join(", ")
    : scope;
  const suffix = missing === undefined ? "" : ` (${missing})`;
  return `Add ${grant.capability}${suffix} to Role ${roleId}.`;
}

export function missingGrantInstructions(grants: readonly SwarmGrant[], roleId: string, allows: (grant: SwarmGrant) => boolean) {
  return [...new Set(grants.map(grant => missingGrantInstruction(grant, roleId, allows)).filter(message => message !== undefined))].sort();
}

export function deniedCapabilityIssue(value: unknown) {
  if (typeof value !== "object" || value === null || !("capability" in value)) return;
  if (value.capability === "paseo.manage" || value.capability === "connectors.cloud") return "This capability is denied";
}

export function withinSwarmGrant(child: SwarmGrant, parent: readonly SwarmGrant[] | undefined) {
  if (child.capability === "swarm.spawn") return parent?.some(grant => grant.capability === "swarm.spawn") ?? false;
  if (!parent || !["team.message", "swarm.propose", "paseo.read"].includes(child.capability)) return true;
  if (child.capability === "team.message") {
    const grants = parent.filter(entry => entry.capability === "team.message");
    if (grants.some(grant => grant.scope === undefined || grant.scope === "*")) return true;
    return Array.isArray(child.scope) && child.scope.every(recipient => grants.some(grant => Array.isArray(grant.scope) && grant.scope.includes(recipient)));
  }
  if (child.capability === "paseo.read") {
    const grants = parent.filter(entry => entry.capability === "paseo.read");
    if (grants.some(grant => grant.scope === undefined)) return true;
    return child.scope?.every(tool => grants.some(grant => grant.scope?.includes(tool))) ?? false;
  }
  return parent.some(grant => grant.capability === child.capability);
}
