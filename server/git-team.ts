import { teamForWorkspaceTitle } from "./team-workspaces";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { link, mkdir, realpath, rename, rm, unlink, writeFile } from "./guarded-files";
import { observedDefinitionChange } from "./shadow/runtime";
import { dirname, join, relative } from "node:path";
import type { researchGitCompareRpc, researchGitFetchRpc, researchGitImportRpc } from "../shared/research-rpc";
import { gitChange, gitTeamChanges, mergeGitTeam, type GitChange } from "../shared/git-team";
import { canonical, type ResearchTeam } from "../shared/research-team";
import { workspaceLabel } from "../shared/apply-plan";
import { researchContext, researchDefinitionWrites, withProjectWriteLock } from "./research-team";
import { assertNativeOwned } from "./shadow/native-guard";
import { projectOf, teamFileFor, type Project } from "./team-directory";
import { extractGitTeam, fetchGitSnapshot, gitConfigFiles, promptImportPath, storedPromptPath, storedRecordPath, type GitSnapshot } from "./git-source";
import { teamIgnoreWrite } from "./prompt-storage";
import { projectFileInfo, projectImportText } from "./project-files";
import { resolveTeamStorageRoot } from "./swarm-paths";
import type { TeamStorageRoot } from "../shared/team-storage";
import { swarmPackageDirectory } from "../shared/swarm-paths";
import { backupAllowsMore } from "../shared/member-backup";
import { providerCatalogEntries } from "../shared/provider-catalog";
import { launchCatalog } from "./launch-catalog";
type Api = PluginHandlerContext["paseo"];

type Target = { workspaceId: string } | { projectId: string };
type Source = { snapshot: GitSnapshot; root: string; target: string; expires: number; users: number };
type Plan = { sourceId: string; file: string; fileSource: string | null; configSource: string; before: ResearchTeam | null; incoming: ResearchTeam; changes: GitChange[]; prompts: Map<string, string>; records: Map<string, string>; baseline: Map<string, string | null>; workspaceId?: string; store: TeamStorageRoot };
const sources = new Map<string, Source>(), plans = new Map<string, Plan>();
const MAX_SOURCES = 10;
const scope = (target: Target) => "workspaceId" in target ? `workspace:${target.workspaceId}` : `project:${target.projectId}`;
export async function cleanupGitImports() {
  const old = [...sources.values()]; sources.clear(); plans.clear();
  await Promise.all([...new Set(old.map(source => source.snapshot.directory))].map(directory => rm(directory, { recursive: true, force: true })));
}
async function expireSources() {
  const removed: Source[] = [];
  const remove = (id: string, source: Source) => {
    sources.delete(id);
    for (const [key, plan] of plans) if (plan.sourceId === id) plans.delete(key);
    removed.push(source);
  };
  const now = Date.now();
  for (const [id, source] of sources) if (!source.users && source.expires <= now) remove(id, source);
  // Map iteration order is fetch order. Unlink from the cache before awaiting filesystem work.
  for (const [id, source] of sources) {
    if (sources.size <= MAX_SOURCES) break;
    if (!source.users) remove(id, source);
  }
  await Promise.all(removed.map(source => rm(source.snapshot.directory, { recursive: true, force: true })));
}
async function withGitSource<T>(id: string, target: Target, paseo: PluginHandlerContext["paseo"], work: (source: Source, project: Project) => Promise<T>): Promise<T> {
  const source = sources.get(id);
  const unavailable = "Git preview expired or belongs to another Workspace. Fetch and compare again.";
  if (!source || source.expires <= Date.now() || source.target !== scope(target)) {
    await expireSources();
    throw new Error(unavailable);
  }
  // Acquire before any await so eviction cannot race with target validation.
  source.users++;
  try {
    await expireSources();
    const project = await projectOf(paseo, target), root = await realpath(project.root);
    if (source.root !== root) throw new Error(unavailable);
    return await work(source, { ...project, root });
  } finally {
    source.users--;
    await expireSources().catch(error => console.warn(`Could not remove a Git preview: ${String(error)}`));
  }
}

export async function fetchResearchGit(input: RpcInput<typeof researchGitFetchRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchGitFetchRpc>> {
  await expireSources();
  const project = await projectOf(paseo, input), root = await realpath(project.root);
  const snapshot = await fetchGitSnapshot(input.repository, input.ref);
  const sourceId = randomUUID();
  sources.set(sourceId, { snapshot, root, target: scope(input), expires: Date.now() + 20 * 60_000, users: 0 });
  await expireSources();
  if (!sources.has(sourceId)) throw new Error("Too many Git previews are in use. Wait for a comparison or import to finish, then try again.");
  return { sourceId, commit: snapshot.commit, configFiles: gitConfigFiles(snapshot) };
}

export async function compareResearchGit(input: RpcInput<typeof researchGitCompareRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchGitCompareRpc>> {
  if (swarmPackageDirectory(input.configFile)) throw new Error("Git import is not supported for Swarm packages.");
  return withGitSource(input.sourceId, input, paseo, async (source, lockedProject) => {
    const { team: remote, prompts: sourcePrompts, records: sourceRecords, source: configSource } = await extractGitTeam(source.snapshot, input.configFile);
    return withProjectWriteLock(source.root, async () => {
      const { project, workspace, workspaces, listing, resolution, own: workspaceTeam } = await researchContext(input, paseo, lockedProject);
      if (listing.errors.length) throw new Error(listing.errors.join("\n"));
      const workspaceName = workspace ? workspaceLabel(workspace) : input.workspaceName || remote.workspace;
      const own = workspace ? workspaceTeam : teamForWorkspaceTitle(resolution, workspaceName);
      if (own && swarmPackageDirectory(own.file)) throw new Error("Git import is not supported into a Swarm package.");
      const teamId = own?.team.id ?? remote.id;
      const store = await resolveTeamStorageRoot(source.root, teamId);
      const destination = (path: string) => storedPromptPath(teamId, path, store);
      const records = new Map([...sourceRecords].map(([path, text]) => [storedRecordPath(teamId, path, store), text]));
      const recordFiles = [...new Set([...(own?.team.recordFiles ?? []), ...records.keys()])];
      const incoming = { ...remote, workspace: workspaceName, id: teamId,
        recordFiles: recordFiles.length ? recordFiles : undefined,
        commonPromptFiles: remote.commonPromptFiles.map(destination), roles: remote.roles.map(role => ({ ...role, promptFiles: role.promptFiles.map(destination) })) };
      const prompts = new Map([...sourcePrompts].map(([path, text]) => [destination(path), text]));
      if (listing.teams.some(entry => entry.file !== own?.file && entry.team.id.toLowerCase() === incoming.id.toLowerCase())) throw new Error(`Swarm ID ${incoming.id} already belongs to another Workspace`);
      const before = own?.team ?? null, file = own?.file ?? teamFileFor(incoming, [], listing.names);
      const fileSource = await projectImportText(source.root, file);
      const changes = gitTeamChanges(before, incoming), baseline = new Map<string, string | null>();
      await markPermissiveBackups(paseo, source.root, changes, before, incoming);
      let localBytes = Buffer.byteLength(fileSource ?? "");
      for (const [path, text] of [...prompts, ...records]) {
        // An existing working state is never compared with, or replaced by, a template.
        if (records.has(path) && await projectFileInfo(source.root, path)) continue;
        const old = await projectImportText(source.root, path);
        localBytes += Buffer.byteLength(old ?? "");
        if (localBytes > 4 * 1024 * 1024) throw new Error("Local configuration and compared prompts exceed 4 MiB");
        baseline.set(path, old);
        const change = gitChange(records.has(path) ? "record" : "prompt", path, old ?? undefined, text);
        if (change) { change.before = old; change.after = text; changes.push(change); }
      }
      const ignore = `${store}/.gitignore`;
      baseline.set(ignore, await projectImportText(source.root, ignore));
      const planId = randomUUID();
      // Replacing a comparison bounds retained prompt contents without discarding its fetched commit.
      for (const [id, plan] of plans) if (plan.sourceId === input.sourceId) plans.delete(id);
      plans.set(planId, { sourceId: input.sourceId, file, fileSource, configSource: /\.ya?ml$/i.test(input.configFile) ? configSource : "", before, incoming, changes, prompts, records, baseline, store, workspaceId: workspace?.id ?? (own && resolution.byTeamFile.get(own.file)?.id) ?? workspaces.find(entry => entry.projectId === project.id && !entry.archivingAt && !resolution.byWorkspaceId.has(entry.id) && workspaceLabel(entry).toLowerCase() === workspaceName.toLowerCase())?.id });
      return { planId, commit: source.snapshot.commit, configFile: input.configFile, before, incoming, changes };
    });
  });
}

/**
 * The same warning as in the editor, where the mode of a backup allows more than the primary one. The user picks provider and
 * mode one by one, so a change is marked if any selection could end that way.
 */
async function markPermissiveBackups(paseo: Api, root: string, changes: GitChange[], before: ResearchTeam | null, incoming: ResearchTeam) {
  const pairs = changes.filter(change => change.kind === "member" && change.status !== "removed").flatMap(change => {
    const local = before?.members.find(member => member.id === change.key), next = incoming.members.find(member => member.id === change.key);
    if (!next) return [];
    const launches = [...local ? [local.launchSnapshot] : [], next.launchSnapshot];
    if (change.field[0] === "backup" && next.backup) return [{ change, backup: next.backup.launch,
      primaries: launches.flatMap(({ provider, model }) => launches.map(({ modeId }) => ({ provider, model, modeId }))) }];
    // A backup that stays as it is can allow more only because the primary launch gets another provider or mode.
    if (local?.backup && change.field[0] === "launchSnapshot" && ["provider", "modeId"].includes(change.field[1]!)) return [{ change, backup: local.backup.launch,
      primaries: change.field[1] === "provider" ? launches.map(({ modeId }) => ({ ...next.launchSnapshot, modeId }))
        : launches.map(({ provider, model }) => ({ provider, model, modeId: next.launchSnapshot.modeId })) }];
    return [];
  });
  if (!pairs.length) return;
  const providers = pairs.flatMap(({ backup, primaries }) => [backup.provider, ...primaries.map(primary => primary.provider)]);
  const entries = providerCatalogEntries(await launchCatalog(paseo.providers, root, providers).catch(() => undefined));
  for (const { change, backup, primaries } of pairs) change.allowsMore = primaries.some(primary => backupAllowsMore(entries, primary, backup));
}

async function writeTransaction(root: string, writes: { file: string; text: string; createOnly?: boolean }[]) {
  const staged: { file: string; temp: string; before: string | null; createOnly?: boolean }[] = [], committed: typeof staged = [];
  try {
    for (const write of writes) {
      if (write.createOnly && await projectFileInfo(root, write.file)) continue;
      const before = await projectImportText(root, write.file), file = join(root, write.file), temp = `${file}.${randomUUID()}.tmp`;
      await mkdir(dirname(file), { recursive: true });
      staged.push({ file, temp, before, createOnly: write.createOnly });
      await writeFile(temp, write.text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    }
    for (const entry of staged) if (!entry.createOnly && await projectImportText(root, relative(root, entry.file).replace(/\\/g, "/")) !== entry.before) throw new Error("A local import destination changed while preparing files. Compare again.");
    for (const entry of staged) {
      if (entry.createOnly) {
        try { await link(entry.temp, entry.file); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") continue; throw error; }
      } else await rename(entry.temp, entry.file);
      committed.push(entry);
    }
  } catch (error) {
    for (const entry of committed.reverse()) {
      if (entry.createOnly) continue; // A newly initialized working record may already contain agent progress.
      if (entry.before === null) await unlink(entry.file); else {
        await writeFile(entry.temp, entry.before, { encoding: "utf8", mode: 0o600 });
        await rename(entry.temp, entry.file);
      }
    }
    throw error;
  } finally { await Promise.all(staged.map(entry => unlink(entry.temp).catch(() => {}))); }
}

export async function importResearchGit(input: RpcInput<typeof researchGitImportRpc>, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchGitImportRpc>> {
  const plan = plans.get(input.planId);
  if (!plan) throw new Error("Git comparison expired. Compare again before importing.");
  return withGitSource(plan.sourceId, input, paseo, (source, project) => withProjectWriteLock(source.root, async () => {
    if (plans.get(input.planId) !== plan) throw new Error("Git comparison expired. Compare again before importing.");
    const { listing, workspace, workspaces, resolution } = await researchContext(input, paseo, project);
    if (listing.errors.length) throw new Error(listing.errors.join("\n"));
    const own = listing.teams.find(entry => entry.file === plan.file);
    if (workspace && own && resolution.byWorkspaceId.get(workspace.id)?.file !== own.file) throw new Error("The Workspace binding changed after comparison. Compare again before importing.");
    if (canonical(own?.team ?? null) !== canonical(plan.before) || await projectImportText(source.root, plan.file) !== plan.fileSource || workspace && workspaceLabel(workspace) !== plan.incoming.workspace) throw new Error("The local swarm changed after comparison. Compare again before importing.");
    const titleOwner = teamForWorkspaceTitle(resolution, plan.incoming.workspace);
    if ((titleOwner && titleOwner.file !== plan.file) || listing.teams.some(entry => entry.file !== plan.file &&
        (entry.team.id.toLowerCase() === plan.incoming.id.toLowerCase() || (!own && entry.team.workspace.toLowerCase() === plan.incoming.workspace.toLowerCase())))) {
      throw new Error("Another swarm now uses this Swarm ID or Workspace title. Apply any renamed Workspace first, then compare again; no files were changed.");
    }
    if (await resolveTeamStorageRoot(source.root, plan.incoming.id) !== plan.store) throw new Error("Swarm storage changed after comparison. Compare again before importing.");
    for (const [path, before] of plan.baseline) if (!plan.records.has(path) && await projectImportText(source.root, path) !== before) throw new Error(`Local file changed after comparison: ${path}. Compare again.`);
    if (input.selected.some(id => !plan.changes.some(change => change.id === id))) throw new Error("Unknown Git change selection");
    const team = mergeGitTeam(plan.before, plan.incoming, plan.changes, input.selected);
    const selected = new Set(input.selected);
    const promptWrites = plan.changes.filter(change => change.kind === "prompt" && selected.has(change.id)).map(change => ({ file: change.key, text: plan.prompts.get(change.key)! }));
    const recordWrites = plan.changes.filter(change => change.kind === "record" && selected.has(change.id)).map(change => ({ file: change.key, text: plan.records.get(change.key)!, createOnly: true }));
    const selectedPrompts = new Map(promptWrites.map(write => [write.file, write.text]));
    const referenced = [...new Set([...team.commonPromptFiles, ...team.roles.flatMap(role => role.promptFiles)].map(promptImportPath))];
    for (const path of referenced) {
      if (!selectedPrompts.has(path) && await projectImportText(source.root, path) === null) throw new Error(`Required prompt is missing: ${path}. Select its import or keep a valid Role configuration.`);
    }
    const selectedRecords = new Set(recordWrites.map(write => write.file));
    for (const path of (team.recordFiles ?? []).map(promptImportPath)) if (!selectedRecords.has(path) && !await projectFileInfo(source.root, path)) throw new Error(`Required shared record is missing: ${path}. Select its import or keep the local record list.`);
    const workspaceId = plan.workspaceId ?? (own && resolution.byTeamFile.get(own.file)?.id) ?? workspaces.find(entry => entry.projectId === project.id && !entry.archivingAt && !resolution.byWorkspaceId.has(entry.id) &&
      workspaceLabel(entry).toLowerCase() === team.workspace.toLowerCase())?.id;
    await assertNativeOwned(paseo, { projectId: project.id, workspaceId, teamId: team.id, definition: plan.file });
    const writes = [...promptWrites, ...recordWrites, ...await researchDefinitionWrites(source.root, project.id, workspaceId, plan.file, plan.before, team, plan.fileSource ?? (plan.configSource || undefined))];
    const ignore = await teamIgnoreWrite(source.root, plan.store);
    if (ignore) writes.unshift(ignore);
    await writeTransaction(source.root, writes);
    if (workspaceId) observedDefinitionChange(paseo, { projectId: project.id, workspaceId, teamId: team.id }, "git_import");
    plans.delete(input.planId);
    return { file: join(source.root, plan.file), team, changedFiles: writes.map(write => relative(source.root, join(source.root, write.file)).replace(/\\/g, "/")) };
  }));
}
