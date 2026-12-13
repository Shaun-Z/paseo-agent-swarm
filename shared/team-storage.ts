export const TEAM_STORAGE_ROOT = ".agents/paseo-agent-swarm";
export const LEGACY_TEAM_STORAGE_ROOT = ".agents/paseo-agent-team";
export const TEAM_STORAGE_ROOTS = [TEAM_STORAGE_ROOT, LEGACY_TEAM_STORAGE_ROOT] as const;
export type TeamStorageRoot = typeof TEAM_STORAGE_ROOTS[number];
export const TEAM_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
export const TEAM_STATE_ENV = "PASEO_TEAM_STATE_DIR";
export const TEAM_PROMPTS_ENV = "PASEO_TEAM_PROMPTS_DIR";
export const PROJECT_STATE_TEMPLATE = "templates/PROJECT_STATE.md";
export const PROJECT_STATE_NAME = "PROJECT_STATE.md";
export const FEED_FILE_NAME = "feed.jsonl";
/** Messages that the kernel delivered before a hand-back. */
export const KERNEL_FEED_FILE_NAME = "feed-kernel.jsonl";

export function teamStateDirectory(teamId: string, root: TeamStorageRoot = TEAM_STORAGE_ROOT) {
  if (!TEAM_ID_PATTERN.test(teamId)) throw new Error("Invalid Swarm ID for local storage");
  return `${root}/${teamId}`;
}
export const teamPromptsDirectory = (teamId: string, root?: TeamStorageRoot) => `${teamStateDirectory(teamId, root)}/prompts`;
export const teamProjectState = (teamId: string, root?: TeamStorageRoot) => `${teamStateDirectory(teamId, root)}/${PROJECT_STATE_NAME}`;
export const teamFeedFile = (teamId: string, root?: TeamStorageRoot) => `${teamStateDirectory(teamId, root)}/${FEED_FILE_NAME}`;

export const teamKernelFeedFile = (teamId: string, root?: TeamStorageRoot) => `${teamStateDirectory(teamId, root)}/${KERNEL_FEED_FILE_NAME}`;

/** Split an already normalized Project-relative file path inside the team store. */
export function teamStoragePathParts(path: string) {
  const [agents, store, teamId, ...relative] = path.split("/");
  const root = TEAM_STORAGE_ROOTS.find(root => root === `${agents}/${store}`.toLowerCase());
  if (!root || !teamId || !relative.length) return null;
  return { root, teamId, relative: relative.join("/") };
}

export function rebaseTeamStoragePath(path: string, fromId: string, toId: string, root?: TeamStorageRoot): string {
  const owner = teamStoragePathParts(path);
  return owner?.teamId.toLowerCase() === fromId.toLowerCase() ? `${teamStateDirectory(toId, root ?? owner.root)}/${owner.relative}` : path;
}
