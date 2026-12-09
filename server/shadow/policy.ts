import { createHash } from "node:crypto";
import type { ResearchTeam } from "../../shared/research-team";
import { DEFAULT_EXPIRY_MINUTES } from "../../shared/concurrency-policy";
import { FRAME_MAX, serializeObject } from "../kernel-client/framing";

export const digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

export function policyProjection(team: ResearchTeam) {
  const policy = {
    format: 1,
    orchestrator_member_id: team.orchestratorMemberId,
    roles: team.roles.map(role => ({ role_id: role.id, ...(role.grants !== undefined && { grants: role.grants.map(grant => {
      const { scope, ...fields } = grant as typeof grant & { scope?: string | string[] };
      return scope === undefined ? fields : { ...fields, scope: Array.isArray(scope) ? [...new Set(scope)] : scope };
    }) }) })),
    members: team.members.map(member => ({ member_id: member.id, role_id: member.roleId, provider: member.launchSnapshot.provider })),
    concurrency: {
      per_provider: { ...team.concurrency?.perProvider },
      expiry_minutes: team.concurrency?.expiryMinutes ?? DEFAULT_EXPIRY_MINUTES,
    },
  };
  return { policy, policyDigest: digest(serializeObject(policy, FRAME_MAX, true)) };
}
