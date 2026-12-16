import type { SwarmGrant } from "../../shared/swarm-grants";

/** A permission with its scope, as the definition file has it. */
export const grantLine = (grant: SwarmGrant) =>
  `${grant.capability}${"scope" in grant && grant.scope ? ` · ${Array.isArray(grant.scope) ? grant.scope.join(", ") : grant.scope}` : ""}`;
