import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { canonical, PackageResearchTeamSchema, ResearchTeamSchema, type ResearchTeam } from "../../shared/research-team";
import { SpawnPolicySchema, SpawnProviderSchema, type SpawnPolicy } from "../../shared/spawn-policy";
import { swarmPackageDirectory } from "../../shared/swarm-paths";
import { projectImportText, writeProjectFile } from "../project-files";
import { policyProjection } from "../shadow/policy";
import { syncDirectory } from "../shadow/private-files";
import { countConfigAliases, parseTeamConfig, serializeCommentedConfig } from "../team-config";
import { EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import type { HandbackRecord } from "./downgrade";

type Policy = HandbackRecord["handback"]["policy"];
type Raw = Record<string, unknown>;
type Definition = { raw: Raw; team: ResearchTeam; policy: Policy };
type Kind = "roles" | "members";
type Reason = "definition_unreadable" | "definition_conflict" | "definition_copy_missing" | "definition_invalid" | "comments_not_preserved";

const explanations: Record<Reason, string> = {
  definition_unreadable: "The Swarm definition is missing or invalid",
  definition_conflict: "These settings were changed both in the file and through the kernel",
  definition_copy_missing: "The approved copy of the definition is missing, and these settings differ",
  definition_invalid: "The combined settings are not a valid Swarm definition",
  comments_not_preserved: "The definition cannot be updated without losing its comments",
};

/** The definition cannot take the kernel's values. Nothing was written. The user can always repair this in the file. */
export class DefinitionRefused extends EffectsBlocked {
  /** `kernelValues` has the value that each field needs in the file. An absent value means that the entry must go. */
  constructor(reason: Reason, readonly file: string, readonly fields: readonly string[] = [],
    readonly kernelValues: Readonly<Record<string, unknown>> = {}) {
    super(reason);
    this.message = `${explanations[reason]}: ${file}${fields.length ? ` (${fields.join(", ")})` : ""}.`;
  }
}

export type DefinitionMirror = {
  file: string;
  /** Digests of the exact file text before and after. They are equal when there is nothing to write. */
  before: string;
  after: string;
  text: string;
  /** The fields that take the kernel's value. */
  changes: string[];
  /** Automatic spawning is switched off, because of a Stop All or because the record has no spawn policy. */
  spawningStopped: boolean;
  /** An approved Apply never reached the file. Settings outside the kernel policy keep the file's values. */
  unpublishedApply: boolean;
  aliasesWrittenOut: boolean;
};

const same = (left: unknown, right: unknown) => canonical(left ?? null) === canonical(right ?? null);

function read(file: string, text: string): Definition {
  // Aliased YAML nodes share one object. Separate them, so that a change to one never reaches another.
  const raw = JSON.parse(JSON.stringify(parseTeamConfig(file, text))) as Raw;
  const team = (swarmPackageDirectory(file) ? PackageResearchTeamSchema : ResearchTeamSchema).parse(raw);
  return { raw, team, policy: policyProjection(team).policy as Policy };
}

function spawnSettings(policy: SpawnPolicy) {
  return { autoApprove: policy.autoApprove, maxGeneratedMembers: policy.maxGeneratedMembers, maxDepth: policy.maxDepth,
    allowedProviders: [...new Set<string>(policy.allowedProviders)].sort(), rate: policy.rate };
}
type SpawnSettings = ReturnType<typeof spawnSettings>;
const savedSpawn = (definition: Definition) => spawnSettings(definition.team.spawnPolicy ?? SpawnPolicySchema.parse({}));

/** A record without a spawn policy means that automatic spawning is off. It says nothing about the limits. */
function recordedSpawn({ spawn_policy: spawn }: Policy): Partial<SpawnSettings> {
  if (!spawn) return { autoApprove: false };
  return { autoApprove: spawn.auto_approve, maxGeneratedMembers: spawn.max_generated_members, maxDepth: spawn.max_depth,
    // The plugin cannot spawn with any other provider, so leaving one out changes nothing.
    allowedProviders: spawn.allowed_providers.filter(provider => SpawnProviderSchema.safeParse(provider).success).sort(),
    rate: spawn.rate && { windowMinutes: spawn.rate.window_minutes, maxSpawns: spawn.rate.max_spawns } };
}

/** The policy's view of each entry, with its index in the file. The projection keeps the order of the file. */
function entries(definition: Definition, kind: Kind) {
  return new Map(definition.team[kind].map(({ id }, index) => [id, { index, view: definition.policy[kind][index]! }]));
}
const idOf = (item: Policy["roles"][number] | Policy["members"][number]) => "member_id" in item ? item.member_id : item.role_id;
const rawList = (raw: Raw, kind: Kind) => raw[kind] as Raw[];

/**
 * Three-way comparison for the fields that the kernel policy covers. `published` is the last definition that reached
 * the file, `approved` the one behind the record's policy; they differ only when an Apply was not published.
 * A field the kernel did not change keeps the file's value, whatever the user did with it. Only automatic spawning
 * differs: it is never on after a hand-back when the record has it off.
 * `generatedRoles` are the Roles that came with this Swarm's generated members, from its receipts.
 */
export function mirrorDefinition(file: string, text: string | null, record: Readonly<Policy>,
  { published, approved, generatedRoles = [] }: { published?: string; approved?: string; generatedRoles?: readonly string[] }): DefinitionMirror {
  let current: Definition;
  try {
    if (text === null) throw new Error("missing");
    current = read(file, text);
  } catch { throw new DefinitionRefused("definition_unreadable", file); }
  const copy = (value: string | undefined) => {
    try { return value === undefined ? undefined : read(file, value); }
    catch { throw new EffectsBlocked("definition_copy_damaged"); }
  };
  const base = copy(published);
  const target = approved === published ? base : copy(approved);

  const changes: string[] = [], conflicts: string[] = [], uncovered: string[] = [];
  const writes: ((raw: Raw) => void)[] = [];
  const change = (field: string, write: (raw: Raw) => void) => { changes.push(field); writes.push(write); };
  const wantedValues: Record<string, unknown> = {};
  const kernelValues = (fields: readonly string[]) =>
    Object.fromEntries(fields.flatMap(field => field in wantedValues ? [[field, wantedValues[field]]] : []));
  const compare = (field: string, values: { base: unknown; record: unknown; current: unknown }, write: (raw: Raw) => void) => {
    wantedValues[field] = values.record;
    if (same(values.record, values.current)) return;
    if (!base) uncovered.push(field);
    else if (same(values.base, values.record)) return;
    else if (same(values.base, values.current)) change(field, write);
    else conflicts.push(field);
  };

  compare("orchestratorMemberId", { base: base?.policy.orchestrator_member_id, record: record.orchestrator_member_id,
    current: current.policy.orchestrator_member_id }, raw => { raw.orchestratorMemberId = record.orchestrator_member_id; });
  compare("concurrency", { base: base?.policy.concurrency, record: record.concurrency, current: current.policy.concurrency }, raw => {
    raw.concurrency = { perProvider: record.concurrency.per_provider, expiryMinutes: record.concurrency.expiry_minutes };
  });

  const spawn = recordedSpawn(record), saved = base && savedSpawn(base), present = savedSpawn(current);
  for (const key of Object.keys(spawn) as (keyof SpawnSettings)[]) {
    const field = `spawnPolicy.${key}`;
    // A Stop All changes nothing in a policy that already had spawning off, so the saved copy cannot show it. The record wins.
    const before = key === "autoApprove" && !spawn.autoApprove ? present.autoApprove : saved?.[key];
    compare(field, { base: before, record: spawn[key], current: present[key] }, raw => {
      raw.spawnPolicy = { ...raw.spawnPolicy as Raw | undefined, [key]: spawn[key] };
    });
  }

  const removed: Record<Kind, string[]> = { roles: [], members: [] };
  const compareList = (kind: Kind, fields: (id: string, found: { base?: number; record: number; current: number }) => void) => {
    const before = base && entries(base, kind), now = entries(current, kind);
    const wanted = new Map(record[kind].map((item, index) => [idOf(item), index]));
    for (const id of new Set([...wanted.keys(), ...before?.keys() ?? [], ...now.keys()])) {
      const field = `${kind}.${id}`;
      const [inRecord, inBase, inFile] = [wanted.get(id), before?.get(id), now.get(id)];
      if (inRecord !== undefined) wantedValues[field] = record[kind][inRecord];
      if (inRecord !== undefined && inFile) {
        fields(id, { ...(inBase && { base: inBase.index }), record: inRecord, current: inFile.index });
      } else if (kind === "roles" && !inFile && !inBase && !(target && entries(target, kind).has(id)) &&
          generatedRoles.includes(id) && !record.members.some(member => member.role_id === id)) {
        // A switch adds the Roles of the generated members to the policy, and takes out only the members. The file never had them.
        continue;
      } else if (!base) uncovered.push(field);
      else if (inRecord !== undefined) {
        const view = record[kind][inRecord];
        if (inBase) {
          // The user removed it. Keep that unless the kernel changed it meanwhile.
          if (!same(inBase.view, view)) conflicts.push(field);
          continue;
        }
        // An approved Apply added it but never wrote the file. Only its own text has the whole entry.
        const added = target && entries(target, kind).get(id);
        if (!added || !same(added.view, view)) uncovered.push(field);
        else change(field, raw => { rawList(raw, kind).push(rawList(target.raw, kind)[added.index]!); });
      } else if (inBase && inFile) {
        if (same(rawList(base.raw, kind)[inBase.index], rawList(current.raw, kind)[inFile.index])) {
          change(field, () => { removed[kind].push(id); });
        } else conflicts.push(field);
      }
    }
  };

  compareList("roles", (id, at) => compare(`roles.${id}.grants`, {
    // A Role that the published copy lacks matches neither side, so a difference is a conflict.
    base: at.base === undefined ? { absent: true } : base!.policy.roles[at.base]!.grants,
    record: record.roles[at.record]!.grants, current: current.policy.roles[at.current]!.grants,
  }, raw => {
    const role = rawList(raw, "roles")[at.current]!;
    const { grants } = record.roles[at.record]!;
    if (grants) role.grants = grants; else delete role.grants;
  }));
  compareList("members", (id, at) => {
    const view = record.members[at.record]!, now = current.policy.members[at.current]!;
    const before = at.base === undefined ? undefined : base!.policy.members[at.base]!;
    compare(`members.${id}.roleId`, { base: before?.role_id ?? { absent: true }, record: view.role_id, current: now.role_id },
      raw => { rawList(raw, "members")[at.current]!.roleId = view.role_id; });

    // The record names only the provider. Written alone, it could meet another provider's model.
    const field = `members.${id}.launchSnapshot`;
    wantedValues[field] = { provider: view.provider };
    if (view.provider === now.provider) return;
    if (!base) { uncovered.push(field); return; }
    if (before?.provider === view.provider) return;
    if (!before || !same(base.team.members[at.base!]!.launchSnapshot, current.team.members[at.current]!.launchSnapshot)) {
      conflicts.push(field);
      return;
    }
    const approvedAt = target && entries(target, "members").get(id)?.index;
    if (approvedAt === undefined || target!.policy.members[approvedAt]!.provider !== view.provider) { uncovered.push(field); return; }
    change(field, raw => {
      rawList(raw, "members")[at.current]!.launchSnapshot = rawList(target!.raw, "members")[approvedAt]!.launchSnapshot;
    });
  });

  if (conflicts.length) throw new DefinitionRefused("definition_conflict", file, conflicts, kernelValues(conflicts));
  if (uncovered.length) throw new DefinitionRefused("definition_copy_missing", file, uncovered, kernelValues(uncovered));

  const before = contentDigest(text!);
  const unpublishedApply = approved !== published;
  if (!changes.length) {
    return { file, before, after: before, text: text!, changes, spawningStopped: false, unpublishedApply, aliasesWrittenOut: false };
  }
  const next = structuredClone(current.raw);
  for (const write of writes) write(next);
  // Every index above refers to the file as it was read, so entries leave last.
  for (const kind of ["roles", "members"] as const) {
    const gone = new Set(removed[kind].map(id => current.team[kind].findIndex(item => item.id === id)));
    if (gone.size) next[kind] = rawList(next, kind).filter((_item, index) => !gone.has(index));
  }
  const valid = (swarmPackageDirectory(file) ? PackageResearchTeamSchema : ResearchTeamSchema).safeParse(next);
  if (!valid.success) {
    throw new DefinitionRefused("definition_invalid", file, [...new Set(valid.error.issues.map(issue => issue.path.join(".")))]);
  }
  let output: string;
  try { output = serializeCommentedConfig(file, next, text!, undefined, true); }
  catch { throw new DefinitionRefused("comments_not_preserved", file, changes, kernelValues(changes)); }
  return { file, before, after: contentDigest(output), text: output, changes,
    spawningStopped: changes.includes("spawnPolicy.autoApprove") && spawn.autoApprove === false, unpublishedApply,
    aliasesWrittenOut: countConfigAliases(file, output) < countConfigAliases(file, text!) };
}

/**
 * Replace the file only while it still has the text that was compared. `changed` means that somebody edited it: compare
 * again. The result is on disk before this returns, because the caller then records that it never writes the file again.
 */
export async function writeMirroredDefinition(root: string, { file, before, after, text }: Pick<DefinitionMirror, "file" | "before" | "after" | "text">) {
  if (contentDigest(text) !== after) throw new EffectsBlocked("definition_copy_damaged");
  const current = await projectImportText(root, file);
  const digest = current === null ? undefined : contentDigest(current);
  if (digest !== after) {
    if (digest !== before) return "changed" as const;
    await writeProjectFile(root, file, text);
  }
  await syncProjectFile(root, file);
  return "written" as const;
}

/** Put an earlier write on disk before a later record says that it happened. */
export async function syncProjectFile(root: string, file: string) {
  const path = join(root, file);
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
  await syncDirectory(dirname(path));
}
