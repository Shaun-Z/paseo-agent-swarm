import type { PluginServerContext } from "@getpaseo/plugin/server";
import { applyResearch, exportResearch, loadResearch, readResearch, resetResearchMember } from "./server/research-team";
import { deleteTeam, previewTeamDelete, projectTeamsList, reconnectTeam, restoreTeam } from "./server/team-directory";
import { promptFiles } from "./server/prompt-files";
import { browseHost } from "./server/host-files";
import { cleanupGitImports, compareResearchGit, fetchResearchGit, importResearchGit } from "./server/git-team";
import { researchGitCompareRpc, researchGitFetchRpc, researchGitImportRpc } from "./shared/research-rpc";
import { teamSessionEnvironment } from "./server/team-environment";
import { readSwarmProposals } from "./server/swarm-proposals";
import { researchMemberSelectionRpc, researchModelGuideReviewRpc, researchProposalsRpc } from "./shared/research-rpc";
import { reviewModelGuideProposal } from "./server/model-guide";
import { selectMemberProposal } from "./server/member-selections";
import { readTeamFeed } from "./server/team-messenger";
import { researchApplyRpc, researchBrowseHostRpc, researchExportRpc, researchFeedRpc, researchLoadRpc, researchPromptFilesRpc, researchReadRpc, researchResetRpc, teamDeletePreviewRpc, teamDeleteRpc, teamProjectsRpc, teamReconnectRpc, teamRestoreRpc } from "./shared/research-rpc";

export default function contribute(server: PluginServerContext) {
  server.addHook("agent.open.before", teamSessionEnvironment);
  server.handle(researchReadRpc, readResearch);
  server.handle(researchProposalsRpc, readSwarmProposals);
  server.handle(researchModelGuideReviewRpc, reviewModelGuideProposal);
  server.handle(researchMemberSelectionRpc, selectMemberProposal);
  server.handle(researchFeedRpc, readTeamFeed);
  server.handle(researchApplyRpc, applyResearch);
  server.handle(researchResetRpc, resetResearchMember);
  server.handle(researchLoadRpc, loadResearch);
  server.handle(researchExportRpc, exportResearch);
  server.handle(researchBrowseHostRpc, browseHost);
  server.handle(researchPromptFilesRpc, promptFiles);
  server.handle(researchGitFetchRpc, fetchResearchGit);
  server.handle(researchGitCompareRpc, compareResearchGit);
  server.handle(researchGitImportRpc, importResearchGit);
  server.handle(teamProjectsRpc, projectTeamsList);
  server.handle(teamDeletePreviewRpc, previewTeamDelete);
  server.handle(teamDeleteRpc, deleteTeam);
  server.handle(teamReconnectRpc, reconnectTeam);
  server.handle(teamRestoreRpc, restoreTeam);
  return cleanupGitImports;
}
