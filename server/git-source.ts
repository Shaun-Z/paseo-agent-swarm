import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { promisify } from "node:util";
import { ResearchTeamSchema } from "../shared/research-team";
import { isTeamConfigFile, parseTeamConfig } from "./team-config";
import { PROJECT_STATE_TEMPLATE, teamProjectState, teamPromptsDirectory, type TeamStorageRoot } from "../shared/team-storage";
import { isManagedDefinition, swarmPackageDirectory } from "../shared/swarm-paths";
import { assertPublicPath, rm } from "./guarded-files";

const exec = promisify(execFile);
export type GitSnapshot = { directory: string; commit: string; files: Map<string, { mode: string; oid: string }> };
async function git(args: string[], maxBuffer = 4 * 1024 * 1024) {
  return (await exec("git", ["-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never", ...args], {
    encoding: "utf8", maxBuffer, timeout: 90_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  })).stdout;
}
export function repositoryUrl(input: string): string {
  if (/^git@[a-zA-Z0-9.-]+:[a-zA-Z0-9_./-]+$/.test(input)) return input;
  let url: URL;
  try { url = new URL(input); } catch { throw new Error("Enter an HTTPS or SSH Git repository URL"); }
  if (!["https:", "http:", "ssh:"].includes(url.protocol) || url.password || url.search || url.hash || url.protocol !== "ssh:" && url.username || !url.hostname || !url.pathname || /[\x00-\x20]/.test(input)) throw new Error("Enter an HTTPS or SSH Git repository URL without embedded credentials");
  return url.toString();
}
export function repositoryRef(input: string): string {
  const ref = input || "HEAD";
  if (ref.length > 200 || !/^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.includes("//")) throw new Error("Enter a branch, tag or commit ID");
  return ref;
}

/** Fetch objects only: no checkout, repository scripts, hooks, filters or submodules are run. */
export async function fetchGitSnapshot(repository: string, ref: string): Promise<GitSnapshot> {
  const url = repositoryUrl(repository), revision = repositoryRef(ref);
  await assertPublicPath(tmpdir());
  const directory = await mkdtemp(join(tmpdir(), "paseo-swarm-git-"));
  try {
    await git(["init", "--bare", "--template=", directory]);
    await git(["--git-dir", directory, "fetch", "--depth=1", "--no-tags", "--", url, revision]);
    return await readGitSnapshot(directory, "FETCH_HEAD");
  } catch {
    await rm(directory, { recursive: true, force: true });
    throw new Error("Could not fetch the Git repository. Check the URL, revision and host Git authentication.");
  }
}
/** Also used with local test repositories; all blob access remains pinned to this resolved commit. */
export async function readGitSnapshot(directory: string, revision: string): Promise<GitSnapshot> {
  await assertPublicPath(directory);
  const commit = (await git(["--git-dir", directory, "rev-parse", "--verify", `${revision}^{commit}`])).trim();
  const tree = await git(["--git-dir", directory, "ls-tree", "-rz", "--full-tree", commit]);
  const files = new Map<string, { mode: string; oid: string }>();
  for (const item of tree.split("\0").filter(Boolean)) {
    const tab = item.indexOf("\t"), [mode, , oid] = item.slice(0, tab).split(" ");
    files.set(item.slice(tab + 1), { mode, oid });
  }
  return { directory, commit, files };
}
export const gitConfigFiles = (snapshot: GitSnapshot) => [...snapshot.files].filter(([file, entry]) => /^100(644|755)$/.test(entry.mode) && (/(^|\/)(swarm|team)\.(json|ya?ml)$/i.test(file) || isManagedDefinition(file))).map(([file]) => file).sort();

export function promptImportPath(path: string): string {
  if (!path || path.includes("\\") || path.startsWith("/") || /^[a-z]:/i.test(path) || path.split("/").includes("..") || /[\x00-\x1f]/.test(path)) throw new Error(`Invalid Project-relative prompt path: ${path}`);
  const normalized = posix.normalize(path);
  if (normalized === "." || normalized.split("/").some(segment => segment.toLowerCase() === ".git") || /^\.agents\/(\.runtime|swarms|teams)(?:\/|$)/i.test(normalized) || isManagedDefinition(normalized)) throw new Error(`Reserved prompt destination: ${path}`);
  return normalized;
}
/** Keep the source hierarchy and isolate teams. Re-importing the same repository stays at the same destination. */
export function storedPromptPath(teamId: string, sourcePath: string, store?: TeamStorageRoot): string {
  const path = promptImportPath(sourcePath).replace(/^prompts\//, "");
  return `${teamPromptsDirectory(teamId, store)}/${path}`;
}
export function storedRecordPath(teamId: string, sourcePath: string, store?: TeamStorageRoot): string {
  if (promptImportPath(sourcePath) !== PROJECT_STATE_TEMPLATE) throw new Error(`Unsupported state template: ${sourcePath}`);
  return teamProjectState(teamId, store);
}
export async function gitBlob(snapshot: GitSnapshot, path: string): Promise<string> {
  await assertPublicPath(snapshot.directory);
  const entry = snapshot.files.get(path);
  if (!entry || !/^100(644|755)$/.test(entry.mode)) throw new Error(`Repository file is missing or not a regular file: ${path}`);
  const size = Number((await git(["--git-dir", snapshot.directory, "cat-file", "-s", entry.oid])).trim());
  if (size > 512 * 1024) throw new Error(`Repository file exceeds 512 KiB: ${path}`);
  const text = await git(["--git-dir", snapshot.directory, "cat-file", "blob", entry.oid], 1024 * 1024);
  if (text.includes("\0")) throw new Error(`Repository file is not text: ${path}`);
  return text;
}
export async function extractGitTeam(snapshot: GitSnapshot, configFile: string) {
  if (swarmPackageDirectory(configFile)) throw new Error("Git import is not supported for Swarm packages.");
  if (!isTeamConfigFile(configFile)) throw new Error("Select a JSON or YAML swarm definition in the repository");
  const source = await gitBlob(snapshot, configFile);
  const team = ResearchTeamSchema.parse(parseTeamConfig(configFile, source));
  const paths = [...new Set([...team.commonPromptFiles, ...team.roles.flatMap(role => role.promptFiles)].map(promptImportPath))];
  if (paths.some(path => path === PROJECT_STATE_TEMPLATE || /(^|\/)PROJECT_STATE\.md$/i.test(path))) throw new Error("Project state is a persistent record, not a system prompt file");
  if (new Set(paths.map(path => storedPromptPath(team.id, path).normalize("NFC").toLowerCase())).size !== paths.length) throw new Error("Prompt storage destinations collide");
  if (new Set(paths.map(path => path.normalize("NFC").toLowerCase())).size !== paths.length) throw new Error("Prompt paths collide on case-insensitive filesystems");
  if (paths.length > 100) throw new Error("A repository swarm may reference at most 100 prompt files");
  const prompts = new Map<string, string>(), records = new Map<string, string>();
  let bytes = Buffer.byteLength(source);
  for (const path of paths) {
    const text = await gitBlob(snapshot, path);
    bytes += Buffer.byteLength(text);
    if (bytes > 4 * 1024 * 1024) throw new Error("Swarm definition and prompts exceed 4 MiB");
    prompts.set(path, text);
  }
  const recordPaths = snapshot.files.has(PROJECT_STATE_TEMPLATE) ? [PROJECT_STATE_TEMPLATE] : [];
  for (const path of recordPaths) {
    const text = await gitBlob(snapshot, path);
    bytes += Buffer.byteLength(text);
    if (bytes > 4 * 1024 * 1024) throw new Error("Swarm definition, prompts and shared records exceed 4 MiB");
    records.set(path, text);
  }
  return { source, team, prompts, records };
}
