export const TEAM_STORAGE_ROOT = ".agents/paseo-agent-team";
export const TEAM_STATE_ENV = "PASEO_TEAM_STATE_DIR";
export const TEAM_PROMPTS_ENV = "PASEO_TEAM_PROMPTS_DIR";
export const PROJECT_STATE_TEMPLATE = "templates/PROJECT_STATE.md";
export const PROJECT_STATE_NAME = "PROJECT_STATE.md";
export const FEED_FILE_NAME = "feed.jsonl";

export function teamStateDirectory(teamId: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(teamId)) throw new Error("Invalid Team ID for local storage");
  return `${TEAM_STORAGE_ROOT}/${teamId}`;
}
export const teamPromptsDirectory = (teamId: string) => `${teamStateDirectory(teamId)}/prompts`;
export const teamProjectState = (teamId: string) => `${teamStateDirectory(teamId)}/${PROJECT_STATE_NAME}`;
export const teamFeedFile = (teamId: string) => `${teamStateDirectory(teamId)}/${FEED_FILE_NAME}`;
