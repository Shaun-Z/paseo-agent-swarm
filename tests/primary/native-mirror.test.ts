import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { KernelV03Connection, KernelV03Result } from "../../server/kernel-client";
import { saveDefinitionCopy, wasPublished } from "../../server/primary/definition-copies";
import type { FenceStore } from "../../server/primary/fence-store";
import { NativeMirror, paseoMirrorReader, paseoMirrorWriter } from "../../server/primary/native-mirror";
import { applyResearch } from "../../server/research-team";
import type { Enrolment } from "../../server/shadow/control-store";
import { digest, policyProjection } from "../../server/shadow/policy";
import { parseTeamConfig } from "../../server/team-config";
import { ResearchTeamSchema } from "../../shared/research-team";
import { addGeneratedMember } from "../fixtures/generated-member";
import { teamFixture } from "../fixtures/research";
import { createServerFixture } from "../fixtures/team-server";
import { existingRuntimeFile } from "../../server/swarm-paths";

type Intent = KernelV03Result<"intent.list">["intents"][number];
const spawn_policy = { auto_approve: true, max_generated_members: 6, max_depth: 2,
  allowed_providers: ["claude", "codex", "antigravity", "antigravity-cli", "pi", "opencode"] };

async function setup() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "native-mirror-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await f.cleanup();
    await rm(home, { recursive: true, force: true });
  });
  const team = teamFixture();
  const { file } = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const definition = relative(f.root, file);
  const row = { projectId: "prj_1", workspaceId: "wks", teamId: team.id, definition } as Enrolment;
  const root = join(home, "control");
  const directory = join(root, "fence-fixture");
  await mkdir(root, { mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  const fence = { root, directory, scope: { swarmId: "swarm" } } as unknown as FenceStore;
  const text = await readFile(file, "utf8");
  await saveDefinitionCopy(fence, { revision: 3, file: definition, origin: { kind: "cutover", operationId: "cutover" } }, text);

  const policyOf = (source: string) => ({ ...policyProjection(ResearchTeamSchema.parse(parseTeamConfig(definition, source))).policy, spawn_policy });
  const kernel = { digest: digest(text), policy: policyOf(text) as Record<string, unknown>, intents: [] as Pick<Intent, "kind" | "state" | "replay_key">[] };
  const request = vi.fn(async (method: string, params: { state?: string }) => {
    if (method === "policy.get") return { digest: kernel.digest, policy: kernel.policy };
    if (method === "lineage.get") return { members: [] };
    if (method === "intent.list") return { intents: kernel.intents.filter(item => item.state === params.state) };
    throw new Error(`Unexpected request ${method}`);
  });
  const mirror = new NativeMirror(paseoMirrorReader(f.ctx.paseo), paseoMirrorWriter(f.ctx.paseo), async () => ({ state: "unknown" }));
  const agent = (memberId: string) => f.agents.find(item => item.labels["paseo-agent-team.member"] === memberId)!;
  return { home, f, file, row, fence, text, kernel, policyOf, agent, request,
    /** The decision for a saved record. */
    after: () => mirror.decide(fence, row, { policy: kernel.policy as never, lineage: [], intents: [] }, kernel.digest, async () => false, "after"),
    directory, check: () => mirror.check(fence, { request } as unknown as KernelV03Connection, row) };
}

it("accepts an unchanged Swarm and one where Stop All switched spawning off, and writes nothing", async () => {
  const x = await setup();
  const before = structuredClone(x.f.agents);
  await x.check();
  x.kernel.policy = { ...x.kernel.policy, spawn_policy: { ...spawn_policy, auto_approve: false } };
  await x.check();
  await expect(readFile(x.file, "utf8")).resolves.toBe(x.text);
  expect(x.f.agents).toEqual(before);
});

it("refuses before the hand-back when the user and the kernel changed the same setting, or the file is gone", async () => {
  const x = await setup();
  x.kernel.policy = { ...x.kernel.policy, orchestrator_member_id: "coder-a" };
  await x.check();
  await writeFile(x.file, x.text.replace("orchestratorMemberId: lead", "orchestratorMemberId: coder-b"));
  await expect(x.check()).rejects.toMatchObject({ reason: "definition_conflict", fields: ["orchestratorMemberId"] });
  await rm(x.file);
  await expect(x.check()).rejects.toMatchObject({ reason: "definition_unreadable", message: expect.stringContaining(x.row.definition) });
});

it("refuses a member session with other labels and an unreadable binding", async () => {
  const x = await setup();
  const session = x.agent("coder-a");
  const { labels } = session;
  session.labels = { ...labels, "paseo-agent-team.member": "coder-b" };
  await expect(x.check()).rejects.toMatchObject({ reason: "session_labels", members: [{ memberId: "coder-a" }] });
  session.labels = labels;
  x.row.workspaceId = "elsewhere";
  await expect(x.check()).rejects.toMatchObject({ reason: "native_unverified", cause: expect.any(Error) });
});

it.each(["pending", "dispatching", "uncertain"] as const)("refuses while a publish is %s, and names it", async state => {
  const x = await setup();
  x.kernel.intents = [{ kind: "publish", state, replay_key: "apply-7" }, { kind: "create", state, replay_key: "other" }];
  await expect(x.check()).rejects.toMatchObject({ reason: "publish_open", replayKeys: ["apply-7"], message: expect.stringContaining("apply-7") });
});

it("compares with an Apply only once its publish is proved, and keeps that proof", async () => {
  const x = await setup();
  const approved = x.text.replace("orchestratorMemberId: lead", "orchestratorMemberId: coder-a");
  expect(approved).not.toBe(x.text);
  await saveDefinitionCopy(x.fence, { revision: 5, file: x.row.definition, origin: { kind: "publish", replayKey: "apply" } }, approved);
  Object.assign(x.kernel, { digest: digest(approved), policy: x.policyOf(approved) });
  // The user's own later edit conflicts with an Apply that never reached the file, and is kept after one that did.
  await writeFile(x.file, x.text.replace("orchestratorMemberId: lead", "orchestratorMemberId: coder-b"));
  x.kernel.intents = [{ kind: "publish", state: "failed", replay_key: "apply" }];
  await expect(x.check()).rejects.toMatchObject({ reason: "definition_conflict" });
  await expect(wasPublished(x.fence, "apply")).resolves.toBe(false);
  x.kernel.intents = [{ kind: "publish", state: "done", replay_key: "apply" }];
  await x.check();
  x.kernel.intents = [];
  await x.check();
});

it("after the commit continues without lost local evidence and names it, but not without the host", async () => {
  const x = await setup();
  await expect(x.after()).resolves.toMatchObject({ lost: [], definition: { changes: [] } });
  for (const name of await readdir(x.directory)) await writeFile(join(x.directory, name), "{}");
  const runtime = await existingRuntimeFile(x.f.root, x.row.teamId);
  await rm(join(x.f.root, runtime!));
  await expect(x.check()).rejects.toMatchObject({ reason: "definition_copy_damaged" });
  const result = await x.after();
  expect(result).toMatchObject({ lost: ["published_definition", "runtime"], definition: { changes: [] }, sessions: { archive: [], runtimeRemovals: [] } });
  // Without the copy a difference still refuses, and the user can repair it in the file.
  x.kernel.policy = { ...x.kernel.policy, orchestrator_member_id: "coder-a" };
  await expect(x.after()).rejects.toMatchObject({ reason: "definition_copy_missing", fields: ["orchestratorMemberId"],
    kernelValues: { orchestratorMemberId: "coder-a" } });
});

it.each(["before", "after"] as const)("skips the Role of a generated member, alive or ended, and no other (%s the commit)", async phase => {
  const x = await setup();
  const decide = phase === "before" ? x.check : x.after;
  const helper = await addGeneratedMember(x.f, x.row.teamId, "helper");
  const policy = x.kernel.policy as { roles: object[]; members: object[] };
  const role = (role_id: string) => ({ role_id, grants: [] });
  x.kernel.policy = { ...policy, roles: [...policy.roles, role(helper.roleId)] };
  // Its session is gone, so that only the Role is left to decide about.
  x.f.agents.find(agent => agent.id === helper.agentId)!.archivedAt = "now";
  await decide();
  await helper.retire();
  await decide();
  // It moved to another Workspace since the spawn.
  const receipt = await readFile(helper.receipt, "utf8");
  await writeFile(helper.receipt, receipt.replace('"workspaceId":"wks"', '"workspaceId":"before"'));
  await decide();

  const refused = { reason: "definition_copy_missing", fields: ["roles.stranger"] };
  x.kernel.policy = { ...policy, roles: [...policy.roles, role(helper.roleId), role("stranger")] };
  await expect(decide()).rejects.toMatchObject(refused);
  // A receipt of another Swarm in the same Project is no proof.
  const other = join(x.home, "other");
  await mkdir(other);
  await writeFile(join(other, "receipt.json"), receipt.replaceAll(helper.roleId, "stranger").replace(`"teamId":"${x.row.teamId}"`, '"teamId":"other"'));
  const foreign = join(helper.receipt, "../../other");
  await rename(other, foreign);
  await rename(join(foreign, "receipt.json"), join(foreign, basename(helper.receipt)));
  await expect(decide()).rejects.toMatchObject(refused);

  // Without readable receipts nothing is decided, and the same call works after the repair.
  x.kernel.policy = { ...policy, roles: [...policy.roles, role(helper.roleId)] };
  await writeFile(helper.receipt, "{");
  await expect(decide()).rejects.toMatchObject({ reason: "native_unverified", cause: expect.any(Error) });
  await writeFile(helper.receipt, receipt);
  await decide();
  // A file that cannot be read is named as such, not as an unreadable native side.
  await writeFile(x.file, "roles: [");
  await expect(decide()).rejects.toMatchObject({ reason: "definition_unreadable" });
});

it("recordEnded writes one generated-member-ended Feed entry per member, and logs without throwing on error", async () => {
  const x = await setup();
  const writer = paseoMirrorWriter(x.f.ctx.paseo);
  const row = { ...x.row, swarmId: "swm_record_ended" };
  await writer.recordEnded(row, [
    { eventId: "end_1", at: "2026-12-13T00:00:00.000Z", memberId: "helper-1", agentId: "agt_1" },
    { eventId: "end_2", at: "2026-12-13T00:00:01.000Z", memberId: "helper-2", agentId: "agt_2" },
  ]);
  const dir = join(x.f.root, ".agents/paseo-agent-swarm", row.teamId, "generated-events");
  const e1 = JSON.parse(await readFile(join(dir, "end_1.json"), "utf8"));
  const e2 = JSON.parse(await readFile(join(dir, "end_2.json"), "utf8"));
  expect(e1).toMatchObject({ kind: "generated-member-ended", memberId: "helper-1", agentId: "agt_1" });
  expect(e2).toMatchObject({ kind: "generated-member-ended", memberId: "helper-2", agentId: "agt_2" });

  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  try {
    await expect(writer.recordEnded({ ...row, projectId: "missing-project" }, [
      { eventId: "end_3", at: "2026-12-13T00:00:02.000Z", memberId: "helper-3", agentId: "agt_3" },
    ])).resolves.toBeUndefined();
    expect(info).toHaveBeenCalledOnce();
    expect(info.mock.calls[0]?.[0]).toContain("swm_record_ended");
  } finally {
    info.mockRestore();
  }
});
