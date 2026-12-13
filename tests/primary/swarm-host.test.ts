import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { FenceStore } from "../../server/primary/fence-store";
import { finishImportedMembers, saveGeneratedSession, saveImportedMembers } from "../../server/primary/generated-sessions";
import { swarmBindings } from "../../server/primary/swarm-host";
import { applyResearch } from "../../server/research-team";
import type { Enrolment } from "../../server/shadow/control-store";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";

async function setup() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-swarm-host-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await f.cleanup();
    await rm(home, { recursive: true, force: true });
  });
  const team = teamFixture();
  const { file } = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const directory = join(home, "fence-fixture");
  await mkdir(directory, { mode: 0o700 });
  const fence = { root: home, directory } as FenceStore;
  const row = { projectId: "prj_1", workspaceId: "wks", teamId: team.id, definition: relative(f.root, file) } as Enrolment;
  const agentId = (memberId: string) => f.agents.find(item => item.labels["paseo-agent-team.member"] === memberId)!.id;
  return { fence, row, agentId, read: swarmBindings(f.ctx.paseo) };
}

it("finds the session and provider of each configured member, and leaves an unknown member out", async () => {
  const x = await setup();
  const found = await x.read(x.fence, x.row, [{ memberId: "lead" }, { memberId: "coder-a" }, { memberId: "absent" }]);
  expect([...found]).toEqual([
    ["lead", { agentId: x.agentId("lead"), provider: "test" }], ["coder-a", { agentId: x.agentId("coder-a"), provider: "test" }],
  ]);
});

it("uses a generated member's session only for the exact generation that was saved with it", async () => {
  const x = await setup();
  const generated = [{ memberId: "coder-a", generation: 2 }];
  await expect(x.read(x.fence, x.row, generated)).resolves.toEqual(new Map());
  await saveImportedMembers(x.fence, "cutover", []);
  await finishImportedMembers(x.fence, "cutover", 1, async () => []);
  await saveGeneratedSession(x.fence, { memberId: "coder-a", generation: 1, agentId: x.agentId("coder-a") });
  await saveGeneratedSession(x.fence, { memberId: "coder-a", generation: 2, agentId: "agent-other" });
  await expect(x.read(x.fence, x.row, generated)).resolves.toEqual(new Map());
  await expect(x.read(x.fence, x.row, [{ memberId: "coder-a", generation: 1 }])).resolves.toEqual(
    new Map([["coder-a", { agentId: x.agentId("coder-a"), provider: "test" }]]));
});

it("refuses records that do not belong to the enrolment", async () => {
  const x = await setup();
  for (const patch of [{ definition: ".agents/swarms/other.yaml" }, { teamId: "other" }]) {
    await expect(x.read(x.fence, { ...x.row, ...patch }, [{ memberId: "lead" }])).rejects.toThrow("does not match its enrolment");
  }
});
