import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { KernelClient, KernelClientError, KernelNodeMismatch, type KernelV03Connection, type KernelV03Result } from "../../server/kernel-client";
import { contentDigest } from "../../server/primary/content-bundles";
import type { EnrolmentPorts } from "../../server/primary/enrolment";
import { paseoEnrolmentPorts } from "../../server/primary/enrolment-ports";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { PrimaryRuntime } from "../../server/primary/runtime";
import { repeatedBy } from "../../server/primary/switch-check";
import { behaviourDifferences, type SwitchReason } from "../../shared/kernel-rpc";
import { StopClicks } from "../../server/primary/stop-click";
import { memberTurns, recordTurn, releaseMember } from "../../server/member-outage";
import { checkDigest } from "../../server/primary/panel";
import { openMoves } from "../../server/member-moves";
import { openMessageOutbox } from "../../server/provider-queue";
import { saveConfirmation, type Confirmation } from "../../server/shadow/confirmation";
import { ControlStore, type Enrolment } from "../../server/shadow/control-store";
import { shadowPaths } from "../../server/shadow/paths";
import { projectSpawnPolicy } from "../../server/shadow/policy";
import { MEMBER_LABEL, ResearchTeamSchema, TEAM_LABEL, type ResearchTeam } from "../../shared/research-team";
import { GENERATED_LABEL } from "../../server/generated-layer";
import { parseTeamConfig, serializeTeamConfig } from "../../server/team-config";
import { nativeMessaging } from "./native-fixture";

/** Generated members that the approval records name. Their parents cannot be verified. */
const generated = vi.hoisted(() => ({ members: [] as { id: string; depth: number }[],
  spawns: [] as { status: string; memberId: string; agentId: string }[] }));
vi.mock("../../server/generated-layer", async importOriginal => {
  const original = await importOriginal<typeof import("../../server/generated-layer")>();
  return { ...original, effectiveGenerated: ((team, entries) => {
    const effective = original.effectiveGenerated(team, entries);
    for (const { id, depth } of generated.members) effective.launch.set(id, { key: `key-${id}`, orchestratorMemberId: "lead", sessions: new Map(),
      member: { ...team.members[0]!, id }, parent: { memberId: "lead", agentId: "gone", depth } } as never);
    return effective;
  }) satisfies typeof original.effectiveGenerated,
  generatedApprovalState: (async (root, projectId, team, workspaceId) => {
    const state = await original.generatedApprovalState(root, projectId, team, workspaceId);
    return { ...state, history: [...state.history, ...generated.spawns.map(({ status, memberId, agentId }) => ({ key: `spawn-${memberId}`, status,
      intent: { workspaceId, teamId: team.id }, removed: [], sessions: new Map([[agentId, memberId]]) }) as never)] };
  }) satisfies typeof original.generatedApprovalState };
});

vi.setConfig({ testTimeout: 20_000 });
const suffix = "0".repeat(26);
const [nodeId, swarmId, windowId] = [`node_${suffix}`, `swarm_${suffix}`, `win_${suffix}`];
const baselineDigest = `sha256:${"a".repeat(64)}`;
const confirmed: Confirmation = { format: 1, windowId, baselineDigest, confirmedAt: 5, operator: `op_${suffix}`, differences: [], unpaired: [], accepted: [] };
const executable = "fixture executable";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  generated.members = [];
  generated.spawns = [];
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map(cleanup => cleanup()));
});

const other = { provider: "other", model: "alternative" };
/** A Swarm that could switch now: applied, enrolled, with a confirmed window and a kernel that agrees. */
async function ready() {
  const x = await nativeMessaging();
  const home = await realpath(await mkdtemp(join(tmpdir(), "switch-check-")));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const { paseo } = x.f.ctx;
  const paths = shadowPaths(home)!;
  const store = new ControlStore(paths);
  await store.initialize(paseo);
  const row: Enrolment = { ...x.row, key: randomUUID(), mode: "shadow", modeRevision: 1, placementRevision: 1, nodeId, swarmId,
    kernelProjectId: `proj_${suffix}`, baselineRevision: 1, baselineTrusted: true, baselineDigest,
    window: { id: windowId, openedAt: 1, controlRevision: 1 } };
  const index = await store.update(paseo, 0, { id: randomUUID(), action: "test" }, draft => { draft.enrolments.push(row); });
  const edit = async (change: (row: Enrolment) => void) => {
    const snapshot = await store.refresh(paseo);
    if (snapshot.state !== "ready") throw new Error("Fixture control unavailable.");
    await store.update(paseo, snapshot.index.revision, { id: randomUUID(), action: "test" }, draft => change(draft.enrolments[0]!));
  };
  const file = (name: string) => join(home, name);
  const values: Record<string, string> = { kernelHome: file("kernel"), operatorTokenPath: file("operator.token"), driverTokenPath: file("driver.token"),
    binaryPath: file("kernel-bin"), binarySha256: createHash("sha256").update(executable).digest("hex") };
  await mkdir(values.kernelHome!, { mode: 0o700 });
  for (const path of [values.operatorTokenPath!, values.driverTokenPath!]) {
    await writeFile(path, `${Buffer.alloc(32, 7).toString("base64url")}\n`, { mode: 0o600 });
  }
  await writeFile(values.binaryPath!, executable, { mode: 0o700 });

  const definition = join(x.f.root, x.row.definition);
  const text = await readFile(definition, "utf8");
  const kernel = {
    authority: { record: { authority: "native", native_mode: "shadow", mode_revision: 0, driver_epoch: 0, worker_generation: 0, placement_revision: 0 },
      policy_revision: 1, lineage_revision: 1 } as KernelV03Result<"swarm.mode.get">,
    digest: contentDigest(text),
    policy: { spawn_policy: projectSpawnPolicy(ResearchTeamSchema.parse(parseTeamConfig(x.row.definition, text))).spawnPolicy } as KernelV03Result<"policy.get">["policy"],
    /** Errors by role, before the kernel accepts the connection. */
    refuse: {} as Record<string, Error>,
    modeError: undefined as Error | undefined,
    policyError: undefined as Error | undefined,
    requests: [] as string[],
    closed: 0,
  };
  // The client keeps its role private. The order of the two connections is fixed.
  let connections = 0;
  vi.spyOn(KernelClient.prototype, "close").mockImplementation(() => { kernel.closed++; });
  vi.spyOn(KernelClient.prototype, "openV03").mockImplementation(async () => {
    const role = connections++ % 2 ? "driver" : "operator";
    if (kernel.refuse[role]) throw kernel.refuse[role];
    return { request: async (method: string) => {
      kernel.requests.push(`${role} ${method}`);
      if (kernel.modeError) throw kernel.modeError;
      if (kernel.policyError && method === "policy.get") throw kernel.policyError;
      return method === "policy.get" ? { digest: kernel.digest, policy: kernel.policy } : kernel.authority;
    } } as unknown as KernelV03Connection;
  });
  const ports: EnrolmentPorts = paseoEnrolmentPorts(paseo, store);
  const storage = { local: true };
  const runtime = new PrimaryRuntime({ read: async () => ({ status: "ready", revision: "1", values }) }, paths, async () => storage.local,
    undefined, () => ports);
  const fence = new FenceStore(paths.control, { installation: index.installation, projectRef: row.projectId, swarmId, nodeId, kernelHome: values.kernelHome! },
    () => ({ state: "ready", index }));
  const makeFence = () => fence.initialize("shadow", { control: 1, mode: 0, driver: 0, worker: 0, placement: 0, policy: 1, lineage: 1 });
  const runtimeFile = join(x.f.root, ".agents/.runtime/paseo-agent-swarm", `${x.team.id}.json`);
  const editRuntime = async (change: (runtime: { workspaceId: string; members: Record<string, unknown>[] }) => void) => {
    const saved = JSON.parse(await readFile(runtimeFile, "utf8"));
    change(saved);
    await writeFile(runtimeFile, JSON.stringify(saved));
  };
  /** Bind live generated members without changing what the native reader reports. */
  const generate = async (members: typeof generated.members) => {
    generated.members = members;
    ports.native = { ...ports.native, read: async () => [] };
    await editRuntime(saved => { saved.members.push(...members.map(({ id }) => ({ id, agentId: `agent-${id}`, fingerprint: "f" }))); });
    for (const { id } of members) x.f.addAgent({ id: `agent-${id}`, workspaceId: "wks" });
  };
  /** Change coder-b in the saved definition. The kernel's policy follows, as after a new baseline. */
  const redefine = async (change: (member: ResearchTeam["members"][number]) => void) => {
    const team = ResearchTeamSchema.parse(parseTeamConfig(x.row.definition, text)) as ResearchTeam;
    change(team.members.find(member => member.id === "coder-b")!);
    const next = serializeTeamConfig(x.row.definition, team);
    await writeFile(definition, next);
    kernel.digest = contentDigest(next);
  };
  /** coder-b runs `other`, and its runtime row says that this is its backup. */
  const onBackup = () => {
    Object.assign(x.agent("coder-b"), other);
    return editRuntime(saved => { saved.members.find(member => member.id === "coder-b")!.onBackup = { since: "2026-12-14T02:00:00.000Z" }; });
  };
  const spawn = (status: "applying" | "failed" | "approved") => {
    generated.spawns = [{ status, memberId: "helper", agentId: "agent-helper" }];
    x.f.addAgent({ id: "agent-helper", workspaceId: "wks",
      labels: { [TEAM_LABEL]: x.team.id, [MEMBER_LABEL]: "helper", [GENERATED_LABEL]: "spawn-helper" } });
  };
  const savedRow = async () => {
    const snapshot = await store.refresh(paseo);
    if (snapshot.state !== "ready") throw new Error("Fixture control unavailable.");
    return { index: snapshot.index, row: snapshot.index.enrolments[0]! };
  };
  const confirm = (value: Partial<Confirmation>) => saveConfirmation(paths, row.key, { ...confirmed, ...value });
  await confirm({});
  const check = () => runtime["runCheck"]("wks", paseo);
  const reasons = async () => (await check()).reasons;
  const start = (digest: string) => runtime.start({ to: "kernel", workspaceId: "wks", digest, confirmed: [...behaviourDifferences], endBackgroundWork: true }, paseo);
  return { ...x, enrolmentKey: row.key, home, paths, values, storage, kernel, ports, runtime, fence, makeFence, edit, editRuntime, redefine, onBackup, generate, spawn, definition, text, check, reasons, start, confirm, savedRow };
}
type Fixture = Awaited<ReturnType<typeof ready>>;

it("finds nothing for a Swarm that could switch now", async () => {
  const x = await ready();
  const result = await x.check();
  expect(result.reasons).toEqual([]);
  expect(result.waiting).toEqual([]);
  expect(result.sessions.map(({ memberId }) => memberId)).toEqual(["lead", "coder-a", "coder-b"]);
  expect(x.kernel.requests).toEqual(["operator swarm.mode.get", "operator policy.get"]);
  expect(x.kernel.closed).toBe(2);
});

const error = (code: string) => new KernelClientError(code as KernelClientError["code"], "fixture");
const cases: [string, (x: Fixture) => unknown, object[]][] = [
  ["no kernel home", x => { delete x.values.kernelHome; }, [{ reason: "kernel_home_not_configured" }]],
  ["a changed binary", x => writeFile(x.values.binaryPath!, "other"), [{ reason: "kernel_configuration_invalid" }]],
  ["a network file system", x => { x.storage.local = false; }, [{ reason: "unsupported_platform" }]],
  ["both credentials refused", x => { x.kernel.refuse = { operator: error("unauthenticated"), driver: error("unauthenticated") }; },
    [{ reason: "credential_rejected", role: "operator" }, { reason: "credential_rejected", role: "driver" }]],
  ["another Operator's Swarm", x => { x.kernel.modeError = error("not_found"); }, [{ reason: "foreign_operator" }]],
  ["a kernel that does not answer", x => { x.kernel.refuse = { operator: error("kernel_unavailable"), driver: error("kernel_unavailable") }; }, [{ reason: "kernel_unavailable" }]],
  ["an older kernel", x => { x.kernel.refuse = { operator: error("unsupported_version") }; }, [{ reason: "unsupported_version" }]],
  ["a retired enrolment", x => x.edit(row => { row.retired = true; }), [{ reason: "enrolment_missing" }]],
  ["a protected row", x => x.edit(row => { row.primaryFence = true; }), [{ reason: "transition_in_progress" }]],
  ["a transition in the kernel", x => { x.kernel.authority.record.transition = {} as never; }, [{ reason: "transition_in_progress" }]],
  ["a Swarm that the kernel already serves", x => { x.kernel.authority.record.authority = "kernel"; }, [{ reason: "authority_changed" }]],
  ["an unfinished Stop All", async x => { await x.makeFence(); await new StopClicks(x.fence, () => {}).save({ kind: "switch", modeRevision: 0 }); },
    [{ reason: "stop_unfinished" }]],
  ["an unreadable effect record", async x => { await x.makeFence(); await writeFile(join(x.fence.directory, "pending-effect.json"), "{}", { mode: 0o600 }); },
    [{ reason: "fence_untrusted" }]],
  ["an effect that has not finished", async x => {
    await x.makeFence();
    vi.spyOn(EffectGate.prototype, "pending").mockResolvedValue({} as never);
  }, [{ reason: "pending_effect" }]],
  ["a kernel with another identity", x => { x.kernel.refuse = { operator: new KernelNodeMismatch() }; },
    [{ reason: "node_mismatch" }]],
  ["a Workspace that another Swarm uses", x => {
    const { placement } = x.ports;
    x.ports.placement = { read: async row => ({ ...await placement.read(row), workspaceId: "wks-2", claimed: true }) };
  }, [{ reason: "placement_claimed" }]],
  ["members that cannot be read", x => { x.ports.native = { ...x.ports.native, read: async () => { throw new Error("unreadable"); } }; },
    [{ reason: "native_unverified" }]],
  ["another saved Workspace", x => {
    const { placement } = x.ports;
    x.ports.placement = { read: async row => ({ ...await placement.read(row), workspaceId: "wks-2" }) };
  }, [{ reason: "placement_changed" }]],
  ["an unreadable runtime binding", x => x.editRuntime(saved => { saved.workspaceId = 5 as never; }), [{ reason: "placement_unverified" }]],
  ["an archived session", x => { x.agent("coder-a").archivedAt = "now"; }, [{ reason: "member_without_session", members: ["coder-a"] }]],
  ["an update that waits", x => x.editRuntime(saved => { saved.members[0]!.reloadPending = true; }), [{ reason: "update_pending", members: ["lead"] }]],
  // Its session differs from the saved launch, but the text has to name the cause and nothing else.
  ["a member on its backup", async x => { await x.redefine(member => { member.backup = { launch: other }; }); await x.onBackup(); },
    [{ reason: "member_on_backup", members: ["coder-b"] }]],
  // Load can remove the backup without Apply. Nothing can be switched back then, so the reason is the one that names Apply.
  ["a session on a backup that the definition no longer has", x => x.onBackup(), [{ reason: "settings_changed", members: ["coder-b"] }]],
  ["a member whose move has not finished", async x => {
    const book = await openMoves({ root: x.f.root, projectId: "prj_1", workspaceId: "wks", teamId: x.team.id });
    book.open.push({ id: randomUUID(), memberId: "coder-a", to: "backup", at: 1, from: { agentId: x.agent("coder-a").id, provider: "test", lastInput: 0 },
      session: randomUUID(), launch: { provider: "other", model: "m" } as never, fingerprint: "f", handoff: "h", queued: [] });
    await book.save();
  }, [{ reason: "member_on_backup", members: ["coder-a"] }]],
  ["a model changed by hand", x => { x.agent("coder-b").model = "alternative"; }, [{ reason: "settings_changed", members: ["coder-b"] }]],
  ["a generated member without its parent", x => x.generate([{ id: "helper", depth: 1 }]), [{ reason: "member_without_parent", members: ["helper"] }]],
  ["a spawn that stopped halfway", x => x.spawn("applying"), [{ reason: "spawn_unfinished", members: ["helper"] }]],
  ["a failed spawn whose session still runs", x => x.spawn("failed"), [{ reason: "spawn_unfinished", members: ["helper"] }]],
  ["message numbers that cannot be read", x => { x.ports.native = { ...x.ports.native, lastSeq: async () => { throw new Error("damaged"); } }; },
    [{ reason: "message_numbers_unreadable" }]],
  ["message numbers that are used up", x => { x.ports.native = { ...x.ports.native, lastSeq: async () => Number.MAX_SAFE_INTEGER }; },
    [{ reason: "message_numbers_exhausted" }]],
  ["a definition edited after the baseline", x => writeFile(x.definition, `${x.text}# note\n`), [{ reason: "definition_changed" }]],
  ["spawn settings that the kernel does not have", x => { x.kernel.policy = {} as never; }, [{ reason: "spawn_policy_outdated" }]],
  ["no trusted baseline", x => x.edit(row => { row.baselineTrusted = false; }), [{ reason: "baseline_missing" }]],
  ["a Swarm that never had a baseline", async x => {
    await x.edit(row => { row.baselineTrusted = false; row.baselineRevision = 0; delete row.baselineDigest; delete row.window; });
    x.kernel.policyError = error("not_found");
  }, [{ reason: "baseline_missing" }]],
  ["no Shadow window", x => x.edit(row => { delete row.window; }), [{ reason: "comparison_missing" }]],
];
it.each(cases)("names one reason for %s", async (_label, prepare, expected) => {
  const x = await ready();
  await prepare(x);
  expect(await x.reasons()).toEqual(expected);
  // Begin must find every one of these again that only this host knows.
  const row = await x.savedRow();
  const reviewed = expected.filter(item => repeatedBy[(item as SwitchReason).reason] === "review");
  if (reviewed.length) expect(await x.ports.review(row.index, row.row)).toEqual(reviewed);
  // The server refuses it too, whatever the panel showed: a client that confirms exactly this list starts nothing.
  const { digest } = await x.runtime.check("wks", x.f.ctx.paseo), files = await readdir(x.paths.control);
  expect(await x.start(digest)).toEqual({ state: "refused", reason: (expected[0] as SwitchReason).reason });
  expect(await readdir(x.paths.control)).toEqual(files);
});

it("does not count a backup that became the saved launch", async () => {
  const x = await ready();
  await x.onBackup();
  await x.redefine(member => { member.launchSnapshot = { ...member.launchSnapshot, ...other }; });
  expect(await x.reasons()).toEqual([]);
});

it("draws the panel of a Swarm that could switch without asking the kernel", async () => {
  const x = await ready();
  expect(await x.runtime.state("wks", x.f.ctx.paseo)).toMatchObject({ charge: "paseo", enrolled: true, missing: [] });
  await x.runtime.checkSettings({}, x.f.ctx.paseo);
  expect(x.kernel.requests).toEqual([]);
  expect(KernelClient.prototype.openV03).not.toHaveBeenCalled();
  // Only the check connects.
  await x.runtime.check("wks", x.f.ctx.paseo);
  expect(x.kernel.requests).not.toEqual([]);
});

it("refuses a switch whose confirmed list is not the list of now", async () => {
  const x = await ready();
  const { digest } = await x.runtime.check("wks", x.f.ctx.paseo);
  x.agent("coder-b").model = "alternative";
  expect(await x.start(digest)).toEqual({ state: "changed" });
  expect((await x.savedRow()).row).not.toHaveProperty("primaryFence");
});

it("lets a stopped spawn pass once its session has ended, and one that is approved", async () => {
  const x = await ready();
  x.spawn("applying");
  x.agent("helper").archivedAt = "now";
  expect(await x.reasons()).toEqual([]);
  x.spawn("approved");
  expect(await x.reasons()).toEqual([]);
});

it("names the spawn setting and its limit", async () => {
  const x = await ready();
  const text = `${x.text}spawnPolicy:\n  maxDepth: 20\n`;
  await writeFile(x.definition, text);
  x.kernel.digest = contentDigest(text);
  expect(await x.reasons()).toEqual([{ reason: "spawn_policy_limit", limits: [{ setting: "maxDepth", value: 20, limit: 16 }] }]);
});

it("counts the members that run, whatever the settings allow", async () => {
  const x = await ready();
  await x.generate([{ id: "helper", depth: 17 }, { id: "ended", depth: 18 }]);
  x.f.agents.find(agent => agent.id === "agent-ended")!.archivedAt = "now";
  expect(await x.reasons()).toEqual([{ reason: "member_without_parent", members: ["helper"] },
    { reason: "too_many_members", limits: [{ setting: "depth", value: 17, limit: 16 }] }]);
});

it.each([
  ["nothing", undefined], ["another window", { windowId: `win_${"1".repeat(26)}` }], ["another baseline", { baselineDigest: `sha256:${"b".repeat(64)}` }],
])("wants a confirmed comparison when the user confirmed %s", async (_label, confirmation) => {
  const x = await ready();
  if (confirmation) await x.confirm(confirmation);
  else await rm(join(x.paths.control, `comparison-${x.enrolmentKey}.json`));
  const result = await x.check();
  expect(result.reasons).toEqual([{ reason: "comparison_unconfirmed" }]);
  expect(result.confirmation).toBeUndefined();
});

it("refuses a damaged confirmation", async () => {
  const x = await ready();
  await writeFile(join(x.paths.control, `comparison-${x.enrolmentKey}.json`), "{}", { mode: 0o600 });
  expect(await x.reasons()).toEqual([{ reason: "comparison_unconfirmed" }]);
});

it("refuses unexplained differences, whatever was accepted, and operations that nobody accepted", async () => {
  const x = await ready();
  await x.confirm({ differences: ["spawn"], unpaired: ["apply", "reset"], accepted: ["apply", "spawn"] });
  expect(await x.reasons()).toEqual([{ reason: "comparison_differs", operations: ["spawn"] }, { reason: "comparison_incomplete", operations: ["reset"] }]);
  await x.confirm({ unpaired: ["apply"], accepted: ["apply"] });
  const result = await x.check();
  expect(result.reasons).toEqual([]);
  expect(result.confirmation).toEqual({ confirmedAt: 5, accepted: ["apply"] });
});

it("names every reason at once", async () => {
  const x = await ready();
  x.agent("coder-a").archivedAt = "now";
  x.agent("coder-b").model = "alternative";
  await x.edit(row => { row.baselineTrusted = false; });
  x.kernel.digest = baselineDigest;
  x.kernel.refuse = { driver: error("unauthenticated") };
  expect((await x.reasons()).map(({ reason }) => reason).sort()).toEqual(
    ["baseline_missing", "credential_rejected", "definition_changed", "member_without_session", "settings_changed"]);
});

it("shows waiting messages and background work without refusing the switch", async () => {
  const x = await ready();
  const outbox = await openMessageOutbox({ root: x.f.root, projectId: "prj_1", workspaceId: "wks", teamId: x.team.id }, true);
  const item = (seq: number, summary: string, status: "queued" | "delivered") => ({ provider: "test", expiresAt: Date.now() + 60_000, status,
    message: { seq, deliveryId: `delivery-${seq}`, threadId: "t", fromMemberId: "lead", fromAgentId: x.agent("lead").id, toMemberId: "coder-a",
      toAgentId: x.agent("coder-a").id, summary, body: "b", timestamp: 1 } });
  outbox.items.push(item(1, "queued one", "queued"), item(2, "done", "delivered"), item(3, "queued two", "queued"));
  await outbox.save();
  Object.assign(x.agent("lead"), { backgroundWork: { count: 2 } });
  Object.assign(x.agent("coder-a"), { backgroundWork: { count: 0 } });
  const result = await x.check();
  expect(result.reasons).toEqual([]);
  const shown = { seq: 1, from: "lead", to: "coder-a", summary: "queued one" };
  const second = { ...shown, seq: 3, summary: "queued two" };
  expect(result.waiting).toEqual([shown, second]);
  const scope = { root: x.f.root, projectId: "prj_1", workspaceId: "wks", teamId: x.team.id };
  const turn = (outcome: object) => recordTurn(scope, x.f.ctx.paseo, { agentId: x.agent("coder-a").id, memberId: "coder-a", provider: "claude", turnId: randomUUID(), outcome: outcome as never });
  await turn({ kind: "failed", error: { message: "Not logged in · Please run /login" } });
  const out = await x.check();
  expect(out.waiting).toEqual([{ ...shown, out: true }, { ...second, out: true }]);
  expect(checkDigest(out)).not.toBe(checkDigest(result));
  // The outage says nothing about another session of the member.
  outbox.items[2]!.message.toAgentId = "agent-new";
  await outbox.save();
  expect((await x.check()).waiting).toEqual([{ ...shown, out: true }, second]);
  outbox.items[2]!.message.toAgentId = x.agent("coder-a").id;
  await outbox.save();
  // It may be tested now. One message can go out, and the other one waits for the end of that turn, so the user is still asked about both.
  await releaseMember({ workspaceId: "wks", memberId: "coder-a" }, x.f.ctx);
  expect((await x.check()).waiting).toEqual(out.waiting);
  await memberTurns(async () => scope, async () => "lead").testing("coder-a", x.agent("coder-a").id, "delivery-1", Date.now());
  expect((await x.check()).waiting).toEqual(out.waiting);
  // A good turn ends the outage.
  await turn({ kind: "completed" });
  expect(await x.check()).toMatchObject({ waiting: result.waiting });
  expect(checkDigest(await x.check())).toBe(checkDigest(result));
  expect(result.sessions.map(({ memberId, backgroundWork }) => [memberId, backgroundWork])).toEqual([["lead", 2], ["coder-a", 0], ["coder-b", undefined]]);
});

/** Every path with its content and its times, so that even a rewrite with the same content shows. */
async function tree(root: string): Promise<string[]> {
  const names = await readdir(root, { recursive: true });
  return Promise.all(names.sort().map(async name => {
    const info = await lstat(join(root, name), { bigint: true });
    return `${name} ${info.ino} ${info.mode} ${info.size} ${info.mtimeNs} ${info.ctimeNs}`;
  }));
}

it.each(["ready", "refused"])("changes no file, session or Workspace when the Swarm is %s", async state => {
  const x = await ready();
  await x.makeFence();
  if (state === "refused") {
    await writeFile(join(x.fence.directory, "stop-click.json"), "damaged", { mode: 0o600 });
    await rename(x.values.driverTokenPath!, `${x.values.driverTokenPath}.away`);
    x.agent("coder-a").archivedAt = "now";
    await x.edit(row => { row.baselineTrusted = false; });
  }
  const { f } = x;
  const before = async () => structuredClone({ files: await Promise.all([f.root, x.home, process.env.PASEO_HOME!].map(tree)),
    agents: f.agents, workspaces: f.workspaces, sends: f.sends, creates: f.creates, options: f.optionCalls, reloads: f.reloads });
  const saved = await before();
  const { reasons } = await x.check();
  expect(reasons.length > 0).toBe(state === "refused");
  expect(await before()).toEqual(saved);
  expect(new Set(x.kernel.requests)).toEqual(new Set(["operator swarm.mode.get", "operator policy.get"]));
});
