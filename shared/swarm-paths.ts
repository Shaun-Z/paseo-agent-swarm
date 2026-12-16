export const SWARMS_DIR = ".agents/swarms";
export const PACKAGE_DEFINITIONS = ["swarm.yaml", "swarm.yml", "swarm.json"] as const;
export function swarmPackageDirectory(file: string): string | undefined {
  return /^(\.agents\/swarms\/[^/\\]+)\/swarm\.(?:json|ya?ml)$/i.exec(file)?.[1];
}
export const DEFINITION_DIRECTORIES = [SWARMS_DIR, ".agents/teams"] as const;
export const SINGLE_DEFINITIONS = ["swarm", "team"].flatMap(name =>
  ["json", "yaml", "yml"].map(extension => `.agents/${name}.${extension}`));

/** Errors about a definition name its path. Others, such as unreadable Agent Profiles, do not mean that a swarm exists. */
export const namesDefinition = (errors: readonly string[]) =>
  errors.some(error => [...DEFINITION_DIRECTORIES, ...SINGLE_DEFINITIONS].some(path => error.includes(path)));

export const SWARM_RUNTIME_ROOT = ".agents/.runtime/paseo-agent-swarm";
export const LEGACY_RUNTIME_ROOT = ".agents/.runtime/paseo-agent-team";
export const RUNTIME_ROOTS = [SWARM_RUNTIME_ROOT, LEGACY_RUNTIME_ROOT] as const;
export const runtimeFile = (id: string, root: typeof RUNTIME_ROOTS[number] = SWARM_RUNTIME_ROOT) => `${root}/${id}.json`;
// Dismissals belong to this Team ID and stay in place on member moves and Team ID renames.
export const hintPreferencesFile = (id: string) => `${SWARM_RUNTIME_ROOT}/hints/${id}.json`;

export const isManagedDefinition = (file: string) =>
  !!swarmPackageDirectory(file) ||
  /^\.agents\/(?:swarm|team)\.(json|ya?ml)$/i.test(file) ||
  /^\.agents\/(?:swarms|teams)\/[^/]+\.(json|ya?ml)$/i.test(file);
