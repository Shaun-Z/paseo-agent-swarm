export const SWARMS_DIR = ".agents/swarms";
export const DEFINITION_DIRECTORIES = [SWARMS_DIR, ".agents/teams"] as const;
export const SINGLE_DEFINITIONS = ["swarm", "team"].flatMap(name =>
  ["json", "yaml", "yml"].map(extension => `.agents/${name}.${extension}`));

export const SWARM_RUNTIME_ROOT = ".agents/.runtime/paseo-agent-swarm";
export const LEGACY_RUNTIME_ROOT = ".agents/.runtime/paseo-agent-team";
export const RUNTIME_ROOTS = [SWARM_RUNTIME_ROOT, LEGACY_RUNTIME_ROOT] as const;
export const runtimeFile = (id: string, root: typeof RUNTIME_ROOTS[number] = SWARM_RUNTIME_ROOT) => `${root}/${id}.json`;

export const isManagedDefinition = (file: string) =>
  /^\.agents\/(?:swarm|team)\.(json|ya?ml)$/i.test(file) ||
  /^\.agents\/(?:swarms|teams)\/[^/]+\.(json|ya?ml)$/i.test(file);
