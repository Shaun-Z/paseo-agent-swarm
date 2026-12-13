import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { onTestFinished, vi } from "vitest";
import { paseoMirrorWriter } from "../../server/primary/native-mirror";
import { paseoNativeReader } from "../../server/primary/native-reader";
import { applyResearch } from "../../server/research-team";
import type { Enrolment } from "../../server/shadow/control-store";
import { ensureTeamStorage } from "../../server/team-environment";
import { createTeamSendMessageTool, readFeedLedger } from "../../server/team-messenger";
import { teamFeedFile } from "../../shared/team-storage";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";

/** An applied Swarm on the native side, with the reader that a switch uses. */
export async function nativeSwarm() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-native-reader-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await f.cleanup();
    await rm(home, { recursive: true, force: true });
  });
  const team = teamFixture();
  const apply = (next = team) => applyResearch({ workspaceId: "wks", team: next, bindings: {} }, f.ctx);
  const { file, orchestratorAgentId } = await apply();
  const row = { projectId: "prj_1", workspaceId: "wks", teamId: team.id, definition: relative(f.root, file) } as Enrolment;
  const reader = paseoNativeReader(f.ctx.paseo);
  const agent = (memberId: string) => f.agents.find(item => item.labels["paseo-agent-team.member"] === memberId)!;
  const states = async () => Object.fromEntries((await reader.read(row)).map(({ memberId, pending, matches }) => [memberId, [pending, matches]]));
  return { f, team, apply, row, reader, agent, states, orchestratorAgentId };
}

/** The same Swarm with its real send tool. `lead` sends to `coder-a`. */
export async function nativeMessaging() {
  const x = await nativeSwarm();
  const tool = createTeamSendMessageTool({ projectRoot: x.f.root, projectId: "prj_1", projectName: "Demo", workspaceId: "wks", teamId: x.team.id,
    teamFile: x.row.definition, senderMemberId: "lead", senderAgentId: x.orchestratorAgentId, paseo: x.f.ctx.paseo, ensureStorage: ensureTeamStorage });
  const file = join(x.f.root, teamFeedFile(x.team.id));
  const feed = async () => (await readFeedLedger(x.f.root, x.team.id)).map(({ seq, summary, replyToSeq }) => [seq, summary, replyToSeq]);
  return { ...x, file, feed, last: () => x.reader.lastSeq(x.row), writer: paseoMirrorWriter(x.f.ctx.paseo),
    send: async (summary: string, replyTo?: string) => {
      const result = await tool.execute({ toMemberId: "coder-a", threadId: "t", summary, body: "b", ...(replyTo && { replyTo }) },
        { agent: { id: x.orchestratorAgentId, workspaceId: "wks" } } as never);
      return !result.isError;
    } };
}
