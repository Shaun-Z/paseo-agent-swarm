import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { paseoNativeReader } from "../../server/primary/native-reader";
import { applyResearch, withProjectWriteLock } from "../../server/research-team";
import type { Enrolment } from "../../server/shadow/control-store";
import { serializeTeamConfig } from "../../server/team-config";
import { ensureTeamStorage } from "../../server/team-environment";
import { createTeamSendMessageTool } from "../../server/team-messenger";
import { teamFixture } from "../fixtures/research";
import { deferred, flush, track } from "../fixtures/async";
import { createServerFixture } from "../fixtures/team-server";

async function setup() {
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
const ready = { lead: [false, true], "coder-a": [false, true], "coder-b": [false, true] };

it("reports every bound session that matches its saved launch", async () => {
  const x = await setup();
  expect(await x.states()).toEqual(ready);
  // The host reports no choice for default thinking.
  const base = x.team.members[2]!;
  await x.apply({ ...x.team, members: [x.team.members[0]!, x.team.members[1]!, { ...base, launchSnapshot: { ...base.launchSnapshot, thinkingOptionId: "default" } }] });
  x.agent("coder-b").thinkingOptionId = null;
  x.agent("coder-b").effectiveThinkingOptionId = "medium";
  expect((await x.states())["coder-b"]![1]).toBe(true);
});

it.each([
  ["model", { model: "alternative" }], ["mode", { currentModeId: "ask" }], ["provider", { provider: "other" }],
  ["archive state", { archivedAt: "now" }], ["Workspace", { workspaceId: "elsewhere" }], ["reported mode", { currentModeId: null }],
])("reports a session whose %s differs", async (_label, patch) => {
  const x = await setup();
  Object.assign(x.agent("lead"), patch);
  expect(await x.states()).toEqual({ ...ready, lead: [false, false] });
});

it("reports a thinking option that was changed by hand", async () => {
  const x = await setup();
  Object.assign(x.agent("coder-a"), { thinkingOptionId: "low", effectiveThinkingOptionId: "low" });
  expect(await x.states()).toEqual({ ...ready, "coder-a": [false, false] });
});

it("reports a thinking option that the saved launch does not name", async () => {
  const x = await setup();
  Object.assign(x.agent("lead"), { thinkingOptionId: "high", effectiveThinkingOptionId: "high" });
  expect(await x.states()).toEqual({ ...ready, lead: [false, false] });
});

it("reports a saved member that was never applied", async () => {
  const x = await setup();
  const file = join(x.f.root, x.row.definition);
  const added = { ...x.team.members[2]!, id: "coder-c" };
  await writeFile(file, serializeTeamConfig(file, { ...x.team, members: [...x.team.members, added] }, await readFile(file, "utf8")));
  expect(await x.states()).toEqual({ ...ready, "coder-c": [false, false] });
});

it("reports a pending live update and a pending reload", async () => {
  const x = await setup();
  const [lead, coder, other] = x.team.members;
  await x.apply({ ...x.team, members: [lead!, { ...coder!, launchSnapshot: { ...coder!.launchSnapshot, model: "alternative" } }, other!] });
  expect(await x.states()).toEqual({ ...ready, "coder-a": [true, false] });

  const y = await setup();
  y.agent("lead").status = "running";
  await writeFile(join(y.f.root, "prompts/anchor.md"), "updated instructions");
  await y.apply();
  expect(await y.states()).toEqual({ ...ready, lead: [true, true] });
});

it("refuses a definition or binding that does not match the enrolment", async () => {
  const x = await setup();
  for (const patch of [{ definition: ".agents/swarms/other.yaml" }, { teamId: "other" }, { workspaceId: "elsewhere" }]) {
    await expect(x.reader.read({ ...x.row, ...patch })).rejects.toThrow();
  }
});

it("waits for a send and a native writer in progress, and holds back later ones", async () => {
  const x = await setup();
  const { paseo } = x.f.ctx;
  const sending = deferred(), started = deferred();
  const ref = paseo.agents.ref.bind(paseo.agents);
  paseo.agents.ref = (id: string) => ({ ...ref(id), send: async (...args: Parameters<ReturnType<typeof ref>["send"]>) => {
    started.resolve();
    await sending.promise;
    return ref(id).send(...args);
  } });
  const tool = createTeamSendMessageTool({ projectRoot: x.f.root, projectId: "prj_1", projectName: "Demo", workspaceId: "wks", teamId: x.team.id,
    teamFile: x.row.definition, senderMemberId: "lead", senderAgentId: x.orchestratorAgentId, paseo, ensureStorage: ensureTeamStorage });
  const send = async () => tool.execute({ toMemberId: "coder-a", threadId: "t", summary: "s", body: "b" },
    { agent: { id: x.orchestratorAgentId, workspaceId: "wks" } } as never);
  const first = send();
  await started.promise;

  const entered = deferred(), leave = deferred();
  const stopped = track(x.reader.exclusive(x.row, async () => { entered.resolve(); await leave.promise; }));
  await flush();
  const writer = track(withProjectWriteLock(x.f.root, async () => {}));
  await flush();
  expect([stopped.state.done, writer.state.done]).toEqual([false, false]);
  let inside = false;
  void entered.promise.then(() => { inside = true; });
  await flush();
  expect(inside).toBe(false);

  sending.resolve();
  expect((await first).isError).toBeFalsy();
  await entered.promise;
  const later = track(send());
  await flush();
  expect([writer.state.done, later.state.done, x.f.sends.length]).toEqual([false, false, 1]);
  leave.resolve();
  await Promise.all([stopped.promise, writer.promise, later.promise]);
  expect(x.f.sends).toHaveLength(2);
});
