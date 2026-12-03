import { z } from "zod";
import { providerCatalogEntries, type ProviderCatalogSnapshot } from "./provider-catalog";
import { LaunchSchema, ResearchIdSchema, type ResearchTeam } from "./research-team";
import { catalogFrom, providerReadinessError } from "./validate";

const text = z.string().trim().min(1);
const issuePaths = z.array(z.object({ path: z.string(), message: z.string() }));
function proposalSchema(toolInput: boolean) {
  const object = toolInput ? z.looseObject : z.strictObject;
  return object({
    title: text,
    rationale: text,
    references: z.array(object({ title: text, url: z.url({ protocol: /^https?$/ }).optional(), note: text.optional() })).optional(),
    roles: z.array(object({
      id: ResearchIdSchema, name: text, promptBody: z.string().min(1).refine(body => utf8Bytes(body) <= 64 * 1024, "Prompt exceeds 64 KiB"),
      tools: object({ allow: z.array(text), permissionMode: text.optional(), canSpawn: z.boolean().optional() }).optional(),
    })).max(8),
    members: z.array(object({
      id: ResearchIdSchema, roleId: ResearchIdSchema, name: text.optional(),
      launchSnapshot: toolInput ? LaunchSchema.loose() : LaunchSchema.strict(),
    })).max(8),
  }).refine(proposal => utf8Bytes(JSON.stringify(proposal)) <= 256 * 1024, "Proposal exceeds 256 KiB");
}

export const SwarmProposalSchema = proposalSchema(false);
// Paseo reports its schema errors before execute. Keep unknown keys out of those
// errors and preserve them for the redacted scanner and strict validation.
export const SwarmProposalToolSchema = proposalSchema(true);
export type SwarmProposal = z.infer<typeof SwarmProposalSchema>;
export const StoredSwarmProposalSchema = z.object({
  kind: z.literal("members").default("members"),
  schemaVersion: z.literal(1).default(1),
  id: z.uuid(), createdAt: z.iso.datetime(), fromMemberId: ResearchIdSchema, fromAgentId: text,
  proposal: SwarmProposalSchema,
  validation: z.object({ checkedAt: z.iso.datetime(), issues: issuePaths, canSpawnRoleIds: z.array(ResearchIdSchema) }),
});
export const SwarmProposalViewSchema = StoredSwarmProposalSchema.extend({
  kind: z.literal("members"), schemaVersion: z.literal(1), status: z.literal("needs-resubmission"), issues: issuePaths,
});
type Issue = z.infer<typeof issuePaths>[number];

export function utf8Bytes(value: string) {
  let bytes = 0;
  for (const character of value) {
    const code = character.codePointAt(0)!;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

function entropy(token: string) {
  const counts = new Map<string, number>();
  for (const character of token) counts.set(character, (counts.get(character) ?? 0) + 1);
  return [...counts.values()].reduce((sum, count) => {
    const probability = count / token.length;
    return sum - probability * Math.log2(probability);
  }, 0);
}

function looksLikeSecret(value: string): boolean {
  if (/(?:^|[^A-Za-z0-9_])(?:sk-[A-Za-z\d_-]{20,}|AKIA[A-Z0-9]{16}(?![A-Z0-9])|gh[pousr]_[A-Za-z\d]{30,}|xox[abpr]-[A-Za-z\d-]{16,})/.test(value)) return true;
  // Public reference paths commonly include commit hashes. Keep checking URL credentials and queries.
  const text = value.replace(/https?:\/\/([^\s/?#<>"']+)(?:\/[^\s?#<>"']*)?/gi, "$1 ");
  return (text.match(/[a-z\d+/_=-]{32,}/gi) ?? []).some(token =>
    /^[a-f\d]{32,}$/i.test(token) ? entropy(token.toLowerCase()) >= 3.5
      : /[a-z]/i.test(token) && (/\d/.test(token) || /[a-z]/.test(token) && /[A-Z]/.test(token)) && entropy(token) >= 4.2);
}

export const proposalIssuePath = (parts: readonly PropertyKey[]) => parts.map(part => looksLikeSecret(String(part)) ? "[redacted]" : String(part)).join(".") || "$";

function secretPaths(value: unknown, parts: string[], issues: Issue[]) {
  if (typeof value === "string" && looksLikeSecret(value)) issues.push({ path: proposalIssuePath(parts), message: "Possible secret" });
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (looksLikeSecret(key)) issues.push({ path: proposalIssuePath([...parts, key]), message: "Possible secret" });
    secretPaths(item, [...parts, key], issues);
  }
}

export function proposalSecretIssues(value: unknown): Issue[] {
  const issues: Issue[] = [];
  secretPaths(value, [], issues);
  return issues;
}

export function validateSwarmProposal(input: unknown, team: Pick<ResearchTeam, "roles" | "members">, snapshot: ProviderCatalogSnapshot | undefined) {
  const issues = proposalSecretIssues(input);
  const add = (path: string, message: string) => issues.push({ path, message });
  if (issues.length) return { issues };
  const parsed = SwarmProposalSchema.safeParse(input);
  if (!parsed.success) return { issues: parsed.error.issues.map(issue => ({
    path: proposalIssuePath(issue.path), message: issue.code === "custom" ? issue.message : "Invalid proposal field",
  })) };
  const proposal = parsed.data;
  if (utf8Bytes(JSON.stringify(input)) > 256 * 1024) add("$", "Proposal exceeds 256 KiB");

  const roleIds = new Set(team.roles.map(role => role.id.toLowerCase()));
  const roleReferences = new Set([...team.roles, ...proposal.roles].map(role => role.id));
  const memberIds = new Set(team.members.map(member => member.id.toLowerCase()));
  proposal.roles.forEach((role, index) => {
    const id = role.id.toLowerCase();
    if (roleIds.has(id)) add(`roles.${index}.id`, "Role ID already exists");
    roleIds.add(id);
  });

  const providers = providerCatalogEntries(snapshot);
  const catalog = catalogFrom(providers);
  proposal.members.forEach(({ id, roleId, launchSnapshot: launch }, index) => {
    const path = `members.${index}`;
    if (memberIds.has(id.toLowerCase())) add(`${path}.id`, "Member ID already exists");
    memberIds.add(id.toLowerCase());
    if (!roleReferences.has(roleId)) add(`${path}.roleId`, "Role ID is unknown");
    const provider = providers.find(entry => entry.provider === launch.provider);
    const error = providerReadinessError(provider);
    if (error) {
      add(`${path}.launchSnapshot.provider`, `Provider ${error}`);
      return;
    }
    const selectable = catalog.find(entry => entry.id === launch.provider)?.models.some(model => model.id === launch.model);
    const model = selectable ? provider?.models?.find(model => model.id === launch.model && model.isSelectable !== false) : undefined;
    if (!model) add(`${path}.launchSnapshot.model`, "Model is unavailable or not selectable");
    if (launch.modeId !== undefined && !provider?.modes?.some(mode => mode.id === launch.modeId)) add(`${path}.launchSnapshot.modeId`, "Mode is not available for this provider");
    if (launch.thinkingOptionId !== undefined && model && !model.thinkingOptions?.some(option => option.id === launch.thinkingOptionId)) add(`${path}.launchSnapshot.thinkingOptionId`, "Thinking option is not available for this model");
  });
  return issues.length ? { issues } : { proposal, issues };
}
