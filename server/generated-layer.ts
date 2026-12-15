import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, realpath } from "./guarded-files";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { MemberSelectionSchema } from "../shared/generated-receipt";
import { MEMBER_LABEL, TEAM_LABEL, canonical, MemberSchema, ResearchIdSchema, ResearchRoleSchema, type ResearchTeam } from "../shared/research-team";
import type { SpawnPolicy, SpawnRateStatus } from "../shared/spawn-policy";
import { utf8Bytes } from "../shared/swarm-proposal";
import { SpawnParentSchema } from "../shared/swarm-spawn";
import { teamStateDirectory } from "../shared/team-storage";
import { projectFileInfo, projectImportText, writeProjectFile } from "./project-files";
import { CodexObservationSchema, CodexStartupSchema, type CodexStartup } from "./codex-startup";
import { resolveTeamStorageRoot } from "./swarm-paths";

import { preparedPromotions, type PromotionRecord } from "./promotion-records";

export const GENERATED_LABEL = "paseo-agent-swarm.approval";
export const GENERATED_POLICY = 1;
export const generatedHash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

const OptionsSchema = z.object({
  extraArgs: z.object({
    "strict-mcp-config": z.null(), "no-chrome": z.null(), "disable-slash-commands": z.null(), tools: z.string(),
  }),
  disallowedTools: z.array(z.string()),
  settings: z.object({ permissions: z.object({ allow: z.array(z.string()), deny: z.array(z.string()) }) }),
});
const permission = z.enum(["allow", "deny"]);
const deny = z.literal("deny");
const OpenCodeOptionsSchema = z.strictObject({ auto_accept: z.literal(false), permission: z.strictObject({
  read: permission, edit: permission, websearch: permission, webfetch: permission,
  bash: deny, task: deny, external_directory: deny, glob: deny, grep: deny, list: deny,
}) });
const grants = ResearchRoleSchema.required({ grants: true }).shape.grants;
/** Backup launches are for configured members only in this version (REQ-1e). */
const member = MemberSchema.extend({ grants, backup: z.undefined({ error: "Generated members cannot have a backup launch in this version." }).optional() });
const version = z.string().regex(/^\d+\.\d+\.\d+$/);
const GeneratedMemberSchema = z.union([
  member.extend({
    profile: z.strictObject({ provider: z.literal("claude"), policy: z.literal("best-effort") }).optional(),
    options: OptionsSchema, env: z.object({ ENABLE_CLAUDEAI_MCP_SERVERS: z.literal("false") }),
  }),
  member.extend({
    profile: z.strictObject({ provider: z.literal("opencode"), policy: z.literal("best-effort"), version }),
    options: OpenCodeOptionsSchema, env: z.strictObject({}),
  }),
  member.extend({
    profile: z.strictObject({ provider: z.enum(["pi", "antigravity", "antigravity-cli"]), policy: z.literal("unrestricted"), version, acknowledged: z.literal(true) }),
    options: z.strictObject({}), env: z.strictObject({}),
  }),
  member.extend({
    profile: z.strictObject({ provider: z.literal("codex"), policy: z.literal("sandboxed-acknowledged"), version, acknowledged: z.literal(true) }),
    options: z.strictObject({
      sandbox_mode: z.enum(["read-only", "workspace-write"]),
      sandbox_workspace_write: z.strictObject({
        writable_roots: z.tuple([]), network_access: z.literal(false), exclude_slash_tmp: z.literal(true), exclude_tmpdir_env_var: z.literal(true),
      }),
      approval_policy: z.literal("never"), web_search: z.enum(["disabled", "live"]),
      features: z.strictObject({ multi_agent_v2: z.literal(false) }),
    }),
    env: z.strictObject({}),
  }),
]).refine(value => value.launchSnapshot.provider === (value.profile?.provider ?? "claude"));
const IntentSchema = z.object({
  projectId: z.string(), teamId: ResearchIdSchema, workspaceId: z.string(), policyRevision: z.literal(GENERATED_POLICY),
  orchestratorMemberId: ResearchIdSchema,
  parent: SpawnParentSchema.optional(),
  automaticSpawn: z.literal(true).optional(),
  spawnRequestHash: z.hash("sha256").optional(),
  supersededSpawnProposals: z.record(z.uuid(), z.hash("sha256")).optional(),
  roleOwners: z.record(ResearchIdSchema, z.string().regex(/^[0-9a-f-]{36}\.[1-9]\d*$/)).optional(),
  proposalId: z.uuid(), selection: MemberSelectionSchema, selectionHash: z.hash("sha256"),
  approvedAt: z.iso.datetime(), tier: z.enum(["economy", "balanced", "premium", "custom"]),
  roles: z.array(ResearchRoleSchema.required({ grants: true }).extend({ promptHash: z.hash("sha256") })),
  members: z.array(GeneratedMemberSchema),
});
const ApprovalSchema = z.object({
  completedAt: z.iso.datetime(),
  codexStartup: z.record(ResearchIdSchema, CodexObservationSchema.or(CodexStartupSchema)).optional(),
});
const SessionSchema = z.object({ agentId: z.uuid(), memberId: ResearchIdSchema });
export type GeneratedIntent = z.infer<typeof IntentSchema>;
export type GeneratedMember = GeneratedIntent["members"][number];
type HostStore = { home: string; dir: string; projectId: string; teamId: string };
type Store = HostStore & { mirror: string };
type Entry = { key: string; intent: GeneratedIntent; status: "approved" | "failed" | "applying"; removed: string[]; sessions: Map<string, string>; promotions?: PromotionRecord["items"] };

const intentName = (key: string) => key + ".json";
const intentFile = /^[0-9a-f-]{36}\.[1-9]\d*\.json$/;
export const generatedKey = ({ proposalId, selection }: GeneratedIntent) => `${proposalId}.${selection.sequence}`;
const missing = (error: NodeJS.ErrnoException) => error.code === "ENOENT";

export async function generatedStore(root: string, projectId: string, teamId: string, required: true): Promise<Store>;
export async function generatedStore(root: string, projectId: string, teamId: string, required?: false): Promise<Store | null>;
export async function generatedStore(root: string, projectId: string, teamId: string, required = false) {
  const store = await hostStore(root, projectId, teamId, required);
  return store && { ...store, mirror: await mirrorDirectory(root, teamId) };
}

export async function projectMigrationStore(root: string, projectId: string, required: true): Promise<{ home: string; dir: string }>;
export async function projectMigrationStore(root: string, projectId: string, required?: false): Promise<{ home: string; dir: string } | null>;
export async function projectMigrationStore(root: string, projectId: string, required = false) {
  const store = await hostStore(root, projectId, "migration", required);
  return store && { home: store.home, dir: `${projectPluginDirectory(projectId)}/migrations` };
}

async function mirrorDirectory(root: string, teamId: string) {
  return `${teamStateDirectory(teamId, await resolveTeamStorageRoot(root, teamId))}/generated`;
}

const projectPluginDirectory = (projectId: string) => `plugin-data/paseo-agent-swarm/${generatedHash(projectId)}`;

export async function messageOutboxStore(root: string, projectId: string, teamId: string, workspaceId: string, required = false) {
  const store = await hostStore(root, projectId, teamId, required);
  return store && { home: store.home, file: `${projectPluginDirectory(projectId)}/outbox/${generatedHash([teamId, workspaceId])}.json` };
}

/** Which members cannot work now. A separate file, because an older plugin version drops fields that it does not know. */
export async function availabilityStore(root: string, projectId: string, teamId: string, workspaceId: string) {
  const store = await hostStore(root, projectId, teamId);
  return store && { home: store.home, file: `${projectPluginDirectory(projectId)}/availability/${generatedHash([teamId, workspaceId])}.json` };
}

/** Where this host keeps the switch for "continue", one file for each Workspace of the Swarm. */
export async function continueStore(root: string, projectId: string, teamId: string) {
  const store = await hostStore(root, projectId, teamId);
  return store && { home: store.home, directory: `${projectPluginDirectory(projectId)}/automatic-continue/${teamId}` };
}

/** Moves between a member's primary and backup launch, one file for each Workspace of the Swarm. */
export async function memberMoveStore(root: string, projectId: string, teamId: string, workspaceId: string) {
  const store = await hostStore(root, projectId, teamId);
  return store && { home: store.home, file: `${projectPluginDirectory(projectId)}/member-moves/${generatedHash([teamId, workspaceId])}.json` };
}

/** Every availability or move file of this host, for the first look after a plugin start. */
export const availabilityFiles = () => hostFiles("availability");
export async function hostFiles(kind: "availability" | "member-moves") {
  const supplied = process.env.PASEO_HOME;
  if (!supplied || !isAbsolute(supplied)) return [];
  const home = await realpath(supplied), base = "plugin-data/paseo-agent-swarm";
  const files: { home: string; file: string }[] = [];
  for (const project of await filesIn(home, base)) {
    if (!/^[0-9a-f]{64}$/.test(project)) continue;
    for (const name of await filesIn(home, `${base}/${project}/${kind}`)) {
      if (name.endsWith(".json")) files.push({ home, file: `${base}/${project}/${kind}/${name}` });
    }
  }
  return files;
}

async function hostStore(root: string, projectId: string, teamId: string, required = false): Promise<HostStore | null> {
  const suppliedHome = process.env.PASEO_HOME;
  if (!suppliedHome || !isAbsolute(suppliedHome)) {
    if (required) throw new Error("The daemon home is unavailable for storing this approval.");
    return null;
  }
  if ((await lstat(suppliedHome)).isSymbolicLink()) {
    if (required) throw new Error("The daemon approval store requires a real daemon home directory.");
    return null;
  }
  const home = await realpath(suppliedHome);
  ResearchIdSchema.parse(teamId);
  const relativeHome = relative(root, home);
  if (!relativeHome || (!relativeHome.startsWith("../") && relativeHome !== ".." && !isAbsolute(relativeHome))) {
    if (required) throw new Error("The daemon approval store must be outside the Project checkout.");
    return null;
  }
  const dir = `${projectPluginDirectory(projectId)}/approvals/${teamId}`;
  return { home, dir, projectId, teamId };
}

async function readJson<S extends z.ZodType>(root: string, file: string, schema: S): Promise<z.output<S> | null> {
  const source = await projectImportText(root, file);
  if (source === null) return null;
  try { return schema.parse(JSON.parse(source)); }
  catch { throw new Error("A generated member approval file is invalid."); }
}

async function filesIn(root: string, path: string): Promise<string[]> {
  await projectFileInfo(root, `${path}/.directory-check`);
  return readdir(join(root, path)).catch((error: NodeJS.ErrnoException) => {
    if (missing(error)) return [];
    throw error;
  });
}

function mirrorMatches(source: string | null, intent: GeneratedIntent) {
  try { return source !== null && canonical(JSON.parse(source)) === canonical(intent); }
  catch { return false; }
}

export async function generatedEntries(store: HostStore) {
  const files = await filesIn(store.home, store.dir);
  const entries: Entry[] = [];
  for (const name of files.sort()) {
    if (!intentFile.test(name)) continue;
    const intent = await readJson(store.home, `${store.dir}/${name}`, IntentSchema);
    if (!intent || intentName(generatedKey(intent)) !== name || intent.projectId !== store.projectId || intent.teamId !== store.teamId ||
      intent.proposalId !== intent.selection.proposalId || intent.selectionHash !== generatedHash(intent.selection)) {
      throw new Error("A generated member approval does not match its host record.");
    }
    const key = generatedKey(intent);
    // Teardown retires the Swarm's receipts, so they no longer contribute to its spawn rate.
    if (await readJson(store.home, `${store.dir}/${key}.retired.json`, ApprovalSchema)) continue;
    const approved = await readJson(store.home, `${store.dir}/${key}.approved.json`, ApprovalSchema);
    const failed = files.includes(`${key}.failed.json`);
    const removed = intent.members.filter(member => files.includes(`${key}.removed.${member.id}.json`)).map(member => member.id);
    const sessions = new Map<string, string>();
    for (const file of files.filter(name => name.startsWith(`${key}.session.`) && name.endsWith(".json"))) {
      const session = await readJson(store.home, `${store.dir}/${file}`, SessionSchema);
      if (!session || file !== `${key}.session.${session.agentId}.json` || !intent.members.some(member => member.id === session.memberId)) {
        throw new Error("A generated session reservation is invalid.");
      }
      sessions.set(session.agentId, session.memberId);
    }
    entries.push({ key, intent, status: approved ? "approved" : failed ? "failed" : "applying", removed, sessions });
  }
  return entries;
}

export async function writeGeneratedIntent(store: Store, intent: GeneratedIntent) {
  const file = `${store.dir}/${intentName(generatedKey(intent))}`;
  const record = IntentSchema.parse(intent);
  if (utf8Bytes(JSON.stringify(record, null, 2) + "\n") > 512 * 1024) {
    throw new Error("The generated approval exceeds 512 KiB. Save a smaller selection.");
  }
  await projectFileInfo(store.home, file);
  await mkdir(join(store.home, store.dir), { recursive: true, mode: 0o700 });
  if (!await writeProjectFile(store.home, file, JSON.stringify(record) + "\n", false)) {
    throw new Error("An approval already exists for this selection. Retry approval.");
  }
}

export async function reserveGeneratedSession(root: string, projectId: string, teamId: string, key: string, memberId: string) {
  const store = await hostStore(root, projectId, teamId, true);
  if (!store) throw new Error("The daemon approval store is unavailable.");
  const agentId = randomUUID();
  if (!await writeProjectFile(store.home, `${store.dir}/${key}.session.${agentId}.json`, JSON.stringify({ agentId, memberId }) + "\n", false)) {
    throw new Error("Could not reserve a generated agent ID.");
  }
  return agentId;
}

export async function reservedGeneratedSessions(root: string, intent: GeneratedIntent) {
  const store = await hostStore(root, intent.projectId, intent.teamId, true);
  const entry = store && (await generatedEntries(store)).find(entry => entry.key === generatedKey(intent));
  if (!entry) throw new Error("The generated session reservation record is unavailable.");
  return entry.sessions;
}
export const generatedPromptFile = (store: Pick<Store, "mirror">, roleId: string, key?: string) =>
  `${store.mirror}/roles/${key ? `${key}/` : ""}${roleId}.md`;

export async function writeGeneratedMirror(root: string, store: Store, intent: GeneratedIntent, status: Entry["status"], removed: string[] = []) {
  const key = generatedKey(intent), file = `${store.mirror}/${intentName(key)}`;
  const source = await projectImportText(root, file);
  if (source === null) {
    if (!await writeProjectFile(root, file, JSON.stringify(intent, null, 2) + "\n", false)) throw new Error("The generated manifest already exists.");
  } else if (!mirrorMatches(source, intent)) {
    throw new Error("The generated manifest differs from the host approval.");
  }
  await writeProjectFile(root, `${store.mirror}/${key}.status.json`, JSON.stringify({ status, removed }, null, 2) + "\n");
}

export function generatedCodexStartupFile(store: HostStore, key: string, agentId: string) {
  return `${store.dir}/${key}.startup.${SessionSchema.shape.agentId.parse(agentId)}.json`;
}

export function readGeneratedCodexStartup(store: HostStore, key: string, agentId: string) {
  return readJson(store.home, generatedCodexStartupFile(store, key, agentId), CodexObservationSchema);
}

export async function finishGeneratedApproval(store: HostStore, key: string, state: "approved" | "failed" | "retired" | `removed.${string}`,
  codexStartup?: Record<string, CodexStartup>) {
  await writeProjectFile(store.home, `${store.dir}/${key}.${state}.json`, JSON.stringify({ completedAt: new Date().toISOString(), ...(codexStartup && Object.keys(codexStartup).length ? { codexStartup } : {}) }) + "\n", false);
}

export async function retireGeneratedApprovals(root: string, projectId: string, teamId: string) {
  const store = await hostStore(root, projectId, teamId);
  if (!store) return;
  for (const entry of await generatedEntries(store)) await finishGeneratedApproval(store, entry.key, "retired");
}

export async function generatedApprovalState(root: string, projectId: string, team: ResearchTeam, workspaceId: string) {
  const store = await hostStore(root, projectId, team.id);
  const mirror = await mirrorDirectory(root, team.id);
  for (const name of await filesIn(root, mirror)) {
    if (intentFile.test(name) && (!store || !await projectFileInfo(store.home, `${store.dir}/${name}`))) {
      throw new Error("The generated manifest has no matching host approval.");
    }
  }
  if (!store) return { active: [], history: [] };
  const history = await generatedEntries(store);
  const entries = history.filter(entry => entry.status === "approved" && entry.intent.workspaceId === workspaceId);
  for (const { key, intent } of entries) {
    if (!mirrorMatches(await projectImportText(root, `${mirror}/${intentName(key)}`), intent)) {
      throw new Error("The generated manifest differs from the host approval.");
    }
    for (const role of intent.roles) {
      const [file] = role.promptFiles;
      if (role.promptFiles.length !== 1 ||
          (file !== generatedPromptFile({ mirror }, role.id, key) && file !== generatedPromptFile({ mirror }, role.id)) ||
          generatedHash(await projectImportText(root, file)) !== role.promptHash) {
        throw new Error(`The generated prompt for ${role.id} differs from the host approval.`);
      }
    }
  }
  for (const promotion of await preparedPromotions(store, workspaceId, generatedHash(team))) {
    for (const item of promotion.items) {
      const entry = entries.find(row => row.key === item.key);
      // Destroy retires the original approval. Its promotion history must not attach to a rebuilt Swarm.
      if (!entry) continue;
      if (entry.sessions.get(item.agentId) !== item.memberId) throw new Error("The promoted member does not match its approved session.");
      if (!entry.removed.includes(item.memberId)) entry.removed.push(item.memberId);
      (entry.promotions ??= []).push(item);
    }
  }
  return { active: entries, history };
}

export async function activeGenerated(root: string, projectId: string, team: ResearchTeam, workspaceId: string) {
  return (await generatedApprovalState(root, projectId, team, workspaceId)).active;
}

export function spawnRateStatus(rate: SpawnPolicy["rate"], history: readonly Entry[], now: number): SpawnRateStatus | undefined {
  if (!rate) return;
  const windowMs = rate.windowMinutes * 60_000;
  const approvals = history.flatMap(({ status, intent }) => {
    if (status !== "approved" || !intent.automaticSpawn) return [];
    const approvedAt = Date.parse(intent.approvedAt);
    return approvedAt > now - windowMs ? [approvedAt] : [];
  }).sort((a, b) => a - b);
  const used = approvals.length;
  const opening = rate.maxSpawns > 0 && used >= rate.maxSpawns ? approvals[used - rate.maxSpawns] : undefined;
  return { ...rate, used, nextAvailableAt: opening === undefined ? null : new Date(opening + windowMs).toISOString() };
}

/** Only reserved Pi and Codex creates can attach dormant tools before the approval commits. */
export async function pendingGeneratedOpen(root: string, projectId: string, team: ResearchTeam, workspaceId: string,
  key: string, agentId: string, memberId: string, provider: "codex" | "pi") {
  const store = await generatedStore(root, projectId, team.id);
  if (!store) return;
  const entry = (await generatedEntries(store)).find(candidate => candidate.key === key && candidate.intent.workspaceId === workspaceId);
  if (!entry || entry.status === "approved" || entry.removed.includes(memberId) || entry.sessions.get(agentId) !== memberId ||
      !entry.intent.members.some(member => member.id === memberId && member.profile?.provider === provider) ||
      !mirrorMatches(await projectImportText(root, `${store.mirror}/${intentName(key)}`), entry.intent)) return;
  // A retried approval can have a failed receipt and several old reservations. Only attach to the new create.
  return entry;
}

export function effectiveGenerated(team: ResearchTeam, entries: readonly Entry[]) {
  const roles = new Set(team.roles.map(role => role.id.toLowerCase()));
  const members = new Set(team.members.map(member => member.id.toLowerCase()));
  const launch = new Map<string, { key: string; member: GeneratedMember; orchestratorMemberId: string; parent?: GeneratedIntent["parent"]; sessions: ReadonlyMap<string, string> }>();
  const addedRoles: ResearchTeam["roles"] = [];
  const addedMembers: ResearchTeam["members"] = [];
  const promptHashes = new Map<string, string>();
  const promoted = new Map<string, { item: PromotionRecord["items"][number]; member: GeneratedMember }>();
  for (const entry of entries) {
    for (const item of entry.promotions ?? []) {
      const member = entry.intent.members.find(member => member.id === item.memberId);
      if (member && item.memberId === item.specMemberId && team.members.some(spec => spec.id === item.specMemberId)) {
        promoted.set(item.agentId, { item, member });
      }
    }
  }
  const roleOwners = new Map<string, string>();
  const byKey = new Map(entries.map(entry => [entry.key, entry.intent]));
  // Older approvals used one prompt path per Role ID. New approvals bind shared Roles to their receipt.
  const legacyOwners = new Map<string, string>();
  for (const { key, intent } of entries) {
    for (const role of intent.roles) {
      if (role.promptFiles[0]?.endsWith(`/roles/${role.id}.md`)) legacyOwners.set(role.id, key);
    }
  }
  for (const { key, intent, removed } of entries) {
    for (const member of intent.members) {
      if (removed.includes(member.id)) continue;
      const id = member.roleId;
      // Prefer a Role defined by this receipt. Shared Roles use the recorded owner,
      // with direct prompt paths identifying the owner for older receipts.
      const owner = intent.roles.some(role => role.id === id) ? key
        : intent.roleOwners === undefined ? legacyOwners.get(id)
        : Object.hasOwn(intent.roleOwners, id) ? intent.roleOwners[id] : undefined;
      if (!owner || roleOwners.get(id) === owner) continue;
      const record = byKey.get(owner)?.roles.find(role => role.id === id);
      if (!record || roles.has(id.toLowerCase())) throw new Error(`Generated Role ID ${id} already exists or is unavailable.`);
      const { promptHash, ...role } = record;
      roleOwners.set(id, owner);
      roles.add(id.toLowerCase());
      role.promptFiles.forEach(file => promptHashes.set(file, promptHash));
      addedRoles.push(role);
    }
  }
  const combinedRoles = [...team.roles, ...addedRoles];
  for (const { key, intent, removed, sessions } of entries) {
    for (const member of intent.members) {
      if (removed.includes(member.id)) continue;
      if (members.has(member.id.toLowerCase())) throw new Error(`Generated member ID ${member.id} already exists.`);
      const role = combinedRoles.find(role => role.id === member.roleId);
      if (!role || canonical(role.grants ?? []) !== canonical(member.grants)) {
        throw new Error(`The Role or grants for generated member ${member.id} changed. Remove the member and submit a new proposal.`);
      }
      members.add(member.id.toLowerCase());
      const { options, env, grants, profile, ...definition } = member;
      addedMembers.push(definition);
      launch.set(member.id, { key, member, orchestratorMemberId: intent.orchestratorMemberId, parent: intent.parent, sessions });
    }
  }
  return {
    team: { ...team, roles: combinedRoles, members: [...team.members, ...addedMembers] },
    members: addedMembers, launch, promoted, promptHashes, roleOwners, roleIds: new Set(addedRoles.map(role => role.id)),
  };
}

/** The layer is loaded from the host store for the specific Project, Swarm and Workspace. */
export function promotedSession(effective: ReturnType<typeof effectiveGenerated>, workspaceId: string,
  memberId: string, agent: { id: string; workspaceId?: string | null; labels: Record<string, string> }) {
  const promotion = effective.promoted.get(agent.id);
  if (promotion && promotion.item.specMemberId === memberId && agent.workspaceId === workspaceId &&
      agent.labels[TEAM_LABEL] === effective.team.id && agent.labels[MEMBER_LABEL] === memberId &&
      agent.labels[GENERATED_LABEL] === promotion.item.key) return promotion;
}

// Claude checks path rules through Read and Edit, including the built-in search and write tools.
const sensitivePathDenies = [
  "/.agents/**", "/.git/**", "/.git", ".env", ".env.*",
  "**/*.pem", "**/*.key", "**/id_rsa*", "**/.npmrc", "**/.netrc", "**/credentials*", "**/.aws/**", "**/.ssh/**",
].flatMap(path => [`Read(${path})`, `Edit(${path})`]);

export function claudeLimits(grants: GeneratedMember["grants"]): { options: z.infer<typeof OptionsSchema>; env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" } } {
  const tools = new Set<string>(), allow = new Set<string>();
  for (const grant of grants) {
    switch (grant.capability) {
      case "files.read":
        tools.add("Read");
        for (const pattern of grant.scope ?? []) allow.add(`Read(/${pattern})`);
        break;
      case "files.write":
        tools.add("Edit").add("Write");
        for (const pattern of grant.scope ?? []) allow.add(`Edit(/${pattern})`);
        break;
      case "web.search":
        tools.add("WebSearch");
        allow.add("WebSearch");
        break;
      case "web.fetch":
        tools.add("WebFetch");
        for (const host of grant.scope ?? []) allow.add(`WebFetch(domain:${host})`);
        break;
      case "shell": tools.add("Bash"); break;
    }
  }
  const deny = ["Agent", "Task", "PowerShell", ...(tools.has("Bash") ? [] : ["Bash"])];
  return {
    options: { extraArgs: { "strict-mcp-config": null, "no-chrome": null, "disable-slash-commands": null, tools: [...tools].join(",") },
      disallowedTools: deny, settings: { permissions: { allow: [...allow], deny: [...deny, ...sensitivePathDenies] } } },
    env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
  };
}
