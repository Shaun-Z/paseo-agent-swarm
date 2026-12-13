import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { z } from "zod";
import { downgradeCliV03 } from "../../server/kernel-client/wire-v03";
import { contentDigest } from "../../server/primary/content-bundles";
import { digestHandback, offlineConsumerOperationId } from "../../server/primary/downgrade";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { finishOffline } from "../../server/primary/handback-run";
import { OfflineKernel, receiptBytes, type CommandResult, type OfflineCommand } from "../../server/primary/offline-kernel";
import type { SwitchStep } from "../../server/primary/switch-run";
import { PrimaryTransition } from "../../server/primary/transition";
import { parseTeamConfig } from "../../server/team-config";
import { offlineFixtures, wireFixtures } from "../kernel-client/wire-v03-fixtures";
import { enrolmentFixture } from "./enrolment-fixture";
import { fillNearCap } from "./handback-fixture";
import { everything, expectResult, liveSessions, nativeSide, saveCutover, source, stopped, stoppedRecord, stops } from "./mirror-fixture";

const operatorId = "op_00000000000000000000000001";
const digest = contentDigest("fixture");
const printed = (value: unknown): CommandResult => ({ status: 0, stdout: Buffer.from(`${JSON.stringify(value)}\n`), stderr: "" });
const refused = (line: string, status = 1): CommandResult => ({ status, stdout: Buffer.alloc(0), stderr: line });

type HandbackRecord = z.output<typeof downgradeCliV03.handback_record>;
type Handback = HandbackRecord["handback"];
type Show = z.output<typeof downgradeCliV03.swarm_show_record>;

/** A stopped kernel whose ledger holds a downgrade in the terminal. The fence still says that the kernel is in charge. */
async function fixture(fill?: (handback: Handback) => void) {
  const root = await mkdtemp(join(tmpdir(), "offline-downgrade-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const kernelHome = join(root, "kernel");
  await mkdir(kernelHome, { mode: 0o700 });
  const { transition_id: _transition, ...saved } = structuredClone(offlineFixtures.record.handback.header);
  const header: Handback["header"] = saved;
  const same = { before: 1, after: 1 };
  header.revisions = { policy_revision: same, lineage_revision: { ...same }, placement_revision: { ...same },
    mode_revision: { before: 1, after: 2 }, driver_epoch: { before: 1, after: 2 } };
  const handback: Handback = { ...structuredClone(offlineFixtures.record.handback), header };
  fill?.(handback);
  const record: HandbackRecord = { format: 1, handback, handback_digest: digest, consumed: null };
  const show: Show = { format: 1,
    mode: { record: { authority: "native", native_mode: "shadow", mode_revision: 2, driver_epoch: 2, worker_generation: 1, placement_revision: 1 },
      policy_revision: 1, lineage_revision: 1, last_handback: { handback_id: header.handback_id, handback_digest: digest } },
    policy: { ...structuredClone(wireFixtures["policy.get"][1]), revision: 1 } };
  /** Make the digests agree again after a change. */
  const seal = () => {
    const value = digestHandback(record.handback);
    record.handback_digest = header.handback_digest = show.mode.last_handback!.handback_digest = value;
  };
  seal();

  const scope = { installation: randomUUID(), kernelHome, projectRef: "fixture", nodeId: header.node_id, swarmId: header.swarm_id };
  const enrolment = enrolmentFixture(scope);
  const fence = new FenceStore(root, scope, enrolment.control);
  const revisions = { control: 1, mode: 1, driver: 1, worker: 1, placement: 1, policy: 1, lineage: 1 };
  await fence.initialize("kernel_primary", revisions);

  const commands: { command: OfflineCommand; args: readonly string[]; maximumBytes: number; limitMs: number }[] = [];
  const answers: Record<OfflineCommand, () => CommandResult | Promise<CommandResult>> = {
    "swarm show": () => printed(show),
    "swarm receipt show": () => printed(record),
    "swarm receipt consume": () => {
      const { args } = commands.at(-1)!;
      record.consumed ??= { consumed_at_ms: 100, consumer_operation_id: args[args.indexOf("--consumer-operation-id") + 1]! };
      header.consumed = record.consumed;
      return printed(record);
    },
  };
  const names = () => commands.map(item => item.command);
  const steps: SwitchStep[] = [];
  /** New objects for each call, as after a restart of the plugin. */
  const open = ({ quiesced = true, operator = operatorId, ports = enrolment.ports, signal = new AbortController().signal,
    home = kernelHome }: { quiesced?: boolean; operator?: string; ports?: typeof enrolment.ports; signal?: AbortSignal; home?: string } = {}) => {
    const now = new FenceStore(root, scope, enrolment.control);
    const kernel = new OfflineKernel({ ...scope, kernelHome: home }, operator, { binary: "/opt/kernel's/swarm-kernel", signal,
      progress: command => { steps.push({ step: "reading", command }); },
      run: async (args, { maximumBytes, limitMs }) => {
        const command = (args[1] === "show" ? "swarm show" : `swarm receipt ${args[2]}`) as OfflineCommand;
        commands.push({ command, args: args.slice(command.split(" ").length), maximumBytes, limitMs });
        return answers[command]();
      } });
    const planner = new PrimaryTransition(now, new EffectGate(), () => quiesced, ports);
    const run = () => finishOffline({ fence: now, planner, kernel, progress: step => { steps.push(step); } });
    const takeOver = async () => planner.takeOverOffline(kernel, (await now.read()).revision);
    return { fence: now, kernel, planner, run, takeOver };
  };
  const files = async () => (await readdir(fence.directory)).sort();
  /** The Swarm is still closed. Without `saved`, not even a copy of the record exists. */
  const unchanged = async (consumed = false, saved = false) => {
    expect(names().includes("swarm receipt consume")).toBe(consumed);
    expect((await files()).some(name => name.startsWith("offline-record-"))).toBe(saved);
    await expect(open().fence.read()).resolves.toMatchObject({ revision: 1, phase: "stable", mode: "kernel_primary" });
    expect(enrolment.row()).toMatchObject({ primaryFence: true });
  };
  return { root, scope, record, handback, header, show, seal, fence, revisions, enrolment, commands, names, answers, steps, open, files, unchanged };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const consumerOf = (x: Fixture) => offlineConsumerOperationId(x.scope, x.header.operation_id!);

it("finishes a downgrade from the ledger of a stopped kernel, with exactly these commands", async () => {
  const x = await fixture();
  // A Workspace that no longer exists does not matter. The row names it.
  x.enrolment.ports.placement.read.mockRejectedValue(new Error("The Workspace is missing."));
  const { swarm_id, handback_id, operation_id } = x.header;
  await expect(x.open().run()).resolves.toEqual({ state: "returned", handback: { id: handback_id, digest: x.record.handback_digest } });

  const show = { command: "swarm show", args: ["--swarm", swarm_id], maximumBytes: 1_114_112, limitMs: 120_000 };
  const receipt = { maximumBytes: 25_165_824, limitMs: 120_000 };
  expect(x.commands.slice(0, 5)).toEqual([show, { ...receipt, command: "swarm receipt show", args: ["--receipt-id", handback_id] }, show,
    { ...receipt, command: "swarm receipt consume", args: ["--receipt-id", handback_id, "--swarm", swarm_id, "--operation-id", operation_id,
      "--digest", x.record.handback_digest, "--consumer-operation-id", consumerOf(x)] }, show]);
  // Before each change of the fence, the state is read again.
  expect(new Set(x.names().slice(5))).toEqual(new Set(["swarm show"]));
  expect(x.steps).toContainEqual({ step: "reading", command: "swarm receipt consume" });
  expect(x.steps).toContainEqual({ step: "finishing" });

  await expect(x.fence.read()).resolves.toMatchObject({ phase: "stable", mode: "shadow", revisions: { mode: 2, driver: 2 } });
  expect(x.enrolment.row()).toMatchObject({ workspaceId: "workspace", placementRevision: 4, modeRevision: 8 });
  expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  expect(x.enrolment.ports.placement.read).not.toHaveBeenCalled();
  // Nothing is left to finish.
  await expect(x.open().run()).rejects.toMatchObject({ reason: "fence_changed" });
});

it("also finishes it while an approved hand-back was open", async () => {
  const x = await fixture();
  await x.fence.advance(1, { phase: "requested", operatorId, plan: { operationId: "handback:open", target: "shadow", expected: x.revisions,
    approvalExpiresAt: Date.now() + 60_000, paramsDigest: digest, policyDigest: digest, lineageDigest: digest, differencesDigest: digest } });
  await x.fence.advance(2, { phase: "blocking", barrier: { closedAt: 100, deadline: 200 } });
  await writeFile(join(x.fence.directory, "handback-run.json"), "{}", { mode: 0o600 });
  // Another Operator than the one of the fence has no right to this.
  await expect(x.open({ operator: "op_00000000000000000000000002" }).run()).rejects.toMatchObject({ reason: "fence_changed" });
  expect(x.commands).toEqual([]);
  await expect(x.open().run()).resolves.toMatchObject({ state: "returned" });
  expect(await x.files()).not.toContain("handback-run.json");
});

it("repeats the same consume after it was ended, and finishes", async () => {
  const x = await fixture();
  const consume = x.answers["swarm receipt consume"];
  // The kernel saved it, but nobody read the answer.
  x.answers["swarm receipt consume"] = async () => ({ ...await consume(), status: null, stdout: Buffer.alloc(0), ended: "time_limit" });
  await expect(x.open().run()).rejects.toMatchObject({ reason: "time_limit", step: "swarm receipt consume", message: expect.stringContaining("2 minutes") });
  await x.unchanged(true);
  x.answers["swarm receipt consume"] = consume;
  await expect(x.open().run()).resolves.toMatchObject({ state: "returned" });
  const calls = x.commands.filter(item => item.command === "swarm receipt consume");
  expect(calls).toHaveLength(2);
  expect(calls[0]).toEqual(calls[1]);
});

it.each<[string, string, (x: Fixture) => unknown]>([
  ["the kernel is still in charge, so nobody ran the downgrade", "downgrade_required", x => {
    Object.assign(x.show.mode.record, { authority: "kernel", mode_revision: 1 }); delete x.show.mode.last_handback; }],
  ["a transition is open", "transition_changed", x => {
    x.show.mode.record.transition = { transition_id: "trn_00000000000000000000000001", operation_id: "next", from: "native", to: "kernel",
      phase: "fencing_in", started_at_ms: 1, drain_deadline_ms: 2 } as never; }],
  ["a later switch followed", "transition_changed", x => { x.show.mode.record.mode_revision++; }],
  ["the ledger names no hand-back", "transition_changed", x => { delete x.show.mode.last_handback; }],
  ["the Swarm has no policy", "handback_mismatch", x => { x.show.policy = null; }],
  ["the state is not readable", "invalid_authority", x => { Object.assign(x.show, { format: 2 }); }],
  ["the record is not readable", "invalid_handback", x => { Object.assign(x.record, { format: 2 }); }],
  ["the record was changed", "handback_mismatch", x => { x.header.committed_at_ms++; }],
  ["the ledger names another digest", "handback_mismatch", x => { x.show.mode.last_handback!.handback_digest = digest; }],
  ["the ledger names another record", "handback_mismatch", x => { x.show.mode.last_handback!.handback_id = "hbk_0000000000000000000000000Z"; }],
  ["the record is of another Swarm", "handback_mismatch", x => { x.header.swarm_id = "swarm_0000000000000000000000000Z"; x.seal(); }],
  ["the record is of another node", "handback_mismatch", x => { x.header.node_id = "node_0000000000000000000000000Z"; x.seal(); }],
  ["the record is an online hand-back", "handback_mismatch", x => { x.header.offline = false; x.seal(); }],
  ["the record leads to another revision", "handback_mismatch", x => { x.header.revisions.mode_revision.after = 3; x.seal(); }],
  ["something else consumed the record", "handback_already_consumed", x => {
    x.record.consumed = x.header.consumed = { consumed_at_ms: 1, consumer_operation_id: "somebody-else" }; }],
  ["the two notes about the consumer differ", "handback_mismatch", x => { x.record.consumed = { consumed_at_ms: 1, consumer_operation_id: consumerOf(x) }; }],
  ["the record has no last number", "handback_number_missing", x => { delete (x.header as Partial<typeof x.header>).last_origin_seq; }],
  ["the binary says that the last number is missing", "handback_number_missing", x => {
    x.answers["swarm receipt show"] = () => refused("swarm-kernel: conflict: no last_origin_seq"); }],
  ["the record is larger than a kernel prints", "invalid_handback", x => {
    x.answers["swarm receipt show"] = () => ({ ...refused(""), status: null, ended: "too_large" }); }],
])("consumes nothing and stays closed when %s", async (_label, reason, change) => {
  const x = await fixture();
  change(x);
  await expect(x.open().run()).rejects.toMatchObject({ reason });
  await x.unchanged();
});

it.each<[string, string, (x: Fixture) => unknown]>([
  ["another record", "handback_mismatch", x => { x.header.handback_id = "hbk_0000000000000000000000000Z"; }],
  ["another digest", "handback_mismatch", x => { x.record.handback_digest = digest; }],
  ["another consumer", "handback_mismatch", x => { x.record.consumed = x.header.consumed = { consumed_at_ms: 1, consumer_operation_id: "somebody-else" }; }],
  ["no consumer", "handback_mismatch", x => { x.record.consumed = null; delete x.header.consumed; }],
])("saves nothing if the consume prints %s", async (_label, reason, change) => {
  const x = await fixture();
  const consume = x.answers["swarm receipt consume"];
  x.answers["swarm receipt consume"] = async () => { await consume(); change(x); return printed(x.record); };
  await expect(x.open().run()).rejects.toMatchObject({ reason });
  await x.unchanged(true);
});

it.each<[string, (x: Fixture) => unknown]>([
  ["authority", x => { x.show.mode.record.driver_epoch++; }],
  ["policy", x => { x.show.policy!.digest = digest; }],
])("stops if somebody changes the %s between the commands", async (_label, change) => {
  const x = await fixture();
  const consume = x.answers["swarm receipt consume"];
  x.answers["swarm receipt consume"] = async () => { const result = await consume(); change(x); return result; };
  await expect(x.open().run()).rejects.toMatchObject({ reason: "authority_changed" });
  // The verified copy of the record is harmless. Only the fence decides, and it has not moved.
  await x.unchanged(true, true);
});

it("starts no command while this process may still change a session, and takes over nothing else", async () => {
  const x = await fixture();
  await expect(x.open({ quiesced: false }).run()).rejects.toMatchObject({ reason: "driver_not_quiesced" });
  await expect(x.open({ home: join(x.root, "another") }).run()).rejects.toMatchObject({ reason: "invalid_operator_connection" });
  const stop = new AbortController();
  stop.abort();
  await expect(x.open({ signal: stop.signal }).run()).rejects.toMatchObject({ reason: "invalid_operator_connection" });
  expect(x.commands).toEqual([]);
  await x.unchanged();
});

it("needs a running kernel for a switch that this host never finished", async () => {
  const x = await fixture();
  // The same Swarm, but the cutover before the downgrade is still open here.
  const root = join(x.root, "unfinished");
  await mkdir(root, { mode: 0o700 });
  const fence = new FenceStore(root, x.scope, x.enrolment.control);
  const expected = { ...x.revisions, mode: 0 }, transitionId = "trn_00000000000000000000000001";
  await fence.initialize("shadow", expected);
  await fence.advance(1, { phase: "requested", operatorId, plan: { operationId: "cutover:open", target: "kernel_primary", expected, lastNativeSeq: 0,
    approvalExpiresAt: Date.now() + 60_000, paramsDigest: digest, policyDigest: digest, lineageDigest: digest, differencesDigest: digest } });
  await fence.advance(2, { phase: "blocking", barrier: { closedAt: 100, deadline: 200 } });
  await fence.advance(3, { phase: "settling", settlement: { manifestDigest: digest, quiescenceProof: digest, dispositions: [] } });
  await fence.advance(4, { phase: "awaiting_receipt", commitRequest: { transitionId, paramsDigest: digest } });
  Object.assign(x.show.mode, { last_transition: { transition_id: transitionId, operation_id: "cutover:open", from: "native", to: "kernel",
    phase: "committed", started_at_ms: 1, drain_deadline_ms: 2, committed_at_ms: 3 } });
  const { kernel } = x.open();
  const planner = new PrimaryTransition(fence, new EffectGate(), () => true, x.enrolment.ports);
  const before = await fence.read();
  await expect(planner.takeOverOffline(kernel, before.revision)).rejects.toMatchObject({ reason: "kernel_required" });
  await expect(fence.read()).resolves.toEqual(before);
  expect(x.names()).toEqual(["swarm show"]);
});

const codes = ["kernel_running", "home_unusable", "ledger_missing", "ledger_unusable", "ledger_older", "ledger_newer", "corrupt_store", "not_found",
  "output_failed", "invalid_params"];
it.each<[string, CommandResult, string]>([
  ...codes.map((code): [string, CommandResult, string] => [code, refused(`swarm-kernel: ${code}: secret text\n`), code]),
  ["an unknown code", refused("swarm-kernel: something_new: secret text"), "command_failed"],
  ["a line without a code", refused("swarm-kernel: secret text"), "command_failed"],
  ["no line", refused(""), "command_failed"],
  ["a code behind another line", refused("secret text\nswarm-kernel: kernel_running: secret text"), "command_failed"],
  ["a signal", { ...refused("swarm-kernel: kernel_running: secret text"), status: null }, "command_failed"],
  ["a binary without this command", refused("swarm-kernel: secret text", 2), "binary_outdated"],
])("names the reason for %s, and never the text of the command", async (_label, result, reason) => {
  const x = await fixture();
  x.answers["swarm show"] = () => result;
  const error = await x.open().run().catch(value => value);
  expect(error).toMatchObject({ reason, step: "swarm show" });
  expect(error.message).not.toContain("secret text");
  expect(error.message).not.toBe("The worker cannot start a native effect.");
  // The plugin shows this command and never runs it.
  expect(error.command).toBe(reason === "ledger_older"
    ? `'/opt/kernel'\\''s/swarm-kernel' --home '${x.scope.kernelHome}' principal list` : undefined);
  if (reason === "kernel_running") expect(error.message).toBe("The kernel or another command uses the ledger. Try again.");
  expect(x.names()).toEqual(["swarm show"]);
  await x.unchanged();
});

it.skipIf(process.env.SWARM_P316D1_MEMORY !== "1")(
  "measures peak RSS while verifying a record near the limit", { timeout: 30_000 }, async () => {
    const x = await fixture(fillNearCap);
    const { stdout } = await x.answers["swarm receipt show"]();
    expect(stdout.byteLength).toBeGreaterThan(15 * 1024 * 1024);
    expect(stdout.byteLength).toBeLessThanOrEqual(receiptBytes);
    const beforeKiB = process.resourceUsage().maxRSS;
    await expect(x.open().takeOver()).resolves.toMatchObject({ phase: "reconciling" });
    const peakKiB = process.resourceUsage().maxRSS;
    console.info(JSON.stringify({ recordBytes: stdout.byteLength, beforeKiB, peakKiB, increaseKiB: peakKiB - beforeKiB }));
  },
);

describe("an offline hand-back of a Swarm that a Stop All changed", { timeout: 15_000 }, () => {
  async function setup(text = source, change: (handback: Handback) => void = () => {}) {
    const x = await fixture(handback => { Object.assign(handback, stoppedRecord(text)); change(handback); });
    await saveCutover(x.fence, text);
    const side = nativeSide(text);
    /** A plugin that has just started: it knows only what is on disk. */
    const restart = () => x.open({ ports: { ...x.enrolment.ports, mirror: side.open() } as never });
    const reconcile = () => restart().takeOver();
    const finish = async () => {
      const { fence, kernel, planner } = restart();
      return planner.finish(kernel, (await fence.read()).revision, async () => true);
    };
    const closed = async () => {
      await expect(restart().fence.read()).resolves.toMatchObject({ phase: "reconciling" });
      expect(x.enrolment.row()).toMatchObject({ primaryFence: true });
    };
    return { ...x, ...side, reconcile, finish, closed };
  }
  const opened = { phase: "stable", mode: "shadow" };

  it("changes nothing before the record is saved, and then reads it only from there", async () => {
    const x = await setup();
    await x.reconcile();
    await x.closed();
    expect(x.log).toEqual([]);
    x.answers["swarm receipt show"] = x.answers["swarm receipt consume"] = () => { throw new Error("The record was read again."); };
    await expect(x.finish()).resolves.toMatchObject(opened);
    expect(x.log).toEqual(everything);
    expectResult(x);
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  });

  it.each(stops)("gives the same result after a stop at %s (step %d, reached the native side: %s)", async (name, at, after) => {
    const x = await setup();
    await x.reconcile();
    Object.assign(x.crash, { at, after });
    // An archive that happened but looked lost is found by reading the session again.
    if (!name.startsWith("archive") || !after) {
      await expect(x.finish()).rejects.toThrow(name.startsWith("archive") ? "Archive them in Paseo" : "fixture crash");
      await x.closed();
      x.crash.at = Infinity;
    }
    await expect(x.finish()).resolves.toMatchObject(opened);
    expectResult(x);
    expect([...x.log].sort().filter(item => item.startsWith("archive"))).toEqual(everything.filter(item => item.startsWith("archive")).sort());
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  });

  it("keeps an edit that the user made between the decision and the write", async () => {
    const x = await setup();
    await x.reconcile();
    const { removeMembers } = x.writer;
    x.writer.removeMembers = async (...args) => {
      await removeMembers(...args);
      x.native.text = x.native.text.replace("model: big", "model: mine");
    };
    await x.finish();
    expectResult(x, stopped.replace("model: big", "model: mine"));
  });

  it("stays closed on a conflict until the user repairs the file", async () => {
    const x = await setup(source, ({ policy }) => { policy.concurrency.per_provider = { claude: 1 }; });
    await x.reconcile();
    x.native.text = `${source}concurrency:\n  perProvider: { claude: 5 }\n`;
    await expect(x.finish()).rejects.toMatchObject({ reason: "definition_conflict", fields: ["concurrency"] });
    await x.closed();
    expect(x.log).toEqual([]);
    x.native.text = source;
    await expect(x.finish()).resolves.toMatchObject(opened);
    expect(x.native.text).toContain("claude: 1");
  });

  it("narrows one Role without changing another that shares its anchor", async () => {
    const shared = source.replace("  - { id: anchor, name: Anchor }\n", `  - id: anchor
    name: Anchor
    grants: &chat
      - capability: team.message # talk
      - capability: shell
  - { id: coder, name: Coder, grants: *chat }
`);
    const x = await setup(shared, ({ policy }) => { policy.roles[1]!.grants = [{ capability: "team.message" }]; });
    await x.reconcile();
    await x.finish();
    const { roles } = parseTeamConfig("swarm.yaml", x.native.text) as { roles: { grants: unknown }[] };
    expect(roles.map(({ grants }) => grants)).toEqual([[{ capability: "team.message" }, { capability: "shell" }], [{ capability: "team.message" }]]);
    for (const comment of ["# talk", "# spawn freely"]) expect(x.native.text).toContain(comment);
  });

  it("never archives a session that a remaining member uses, and still opens the Swarm", async () => {
    const x = await setup(source, ({ intents }) => { intents[0]!.binding!.agent_id = "agent-lead"; });
    const archive = vi.spyOn(x.writer, "archive");
    await x.reconcile();
    await expect(x.finish()).resolves.toMatchObject(opened);
    expect(archive.mock.calls.map(([agentId]) => agentId)).not.toContain("agent-lead");
    expect(liveSessions(x)).toEqual(["agent-lead"]);
    const [name] = (await readdir(x.fence.directory)).filter(item => item.startsWith("native-mirror-"));
    expect(JSON.parse(await readFile(join(x.fence.directory, name!), "utf8"))).toMatchObject({ done: true,
      sessions: { inUse: [{ memberId: "one", agentId: "agent-lead", usedBy: "lead" }] } });
  });

  it("names a session that came back after the last change, and finishes once the user archived it", async () => {
    const x = await setup();
    await x.reconcile();
    const { writeDefinition } = x.writer;
    x.writer.writeDefinition = async (...args) => {
      const result = await writeDefinition(...args);
      x.native.sessions.set("agent-one", { state: "live", teamId: "team", memberId: "one" });
      return result;
    };
    const refusal = { reason: "sessions_not_archived", members: [{ memberId: "one", agentId: "agent-one" }],
      message: expect.stringContaining("one (agent-one)") };
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(x.finish()).rejects.toMatchObject(refusal);
      await x.closed();
    }
    expect(x.log).toEqual(everything);
    x.native.sessions.set("agent-one", { state: "archived" });
    await expect(x.finish()).resolves.toMatchObject(opened);
    expect(x.log).toEqual(everything);
    expectResult(x);
  });

  it("stops before the first change while the host cannot answer, and when the saved record is damaged", async () => {
    const x = await setup();
    await x.reconcile();
    const { session } = x.reader;
    x.reader.session = async () => { throw new Error("The host is offline."); };
    await expect(x.finish()).rejects.toThrow("The host is offline.");
    await x.closed();
    expect(x.log).toEqual([]);
    x.reader.session = session;

    const [name] = (await readdir(x.fence.directory)).filter(item => item.startsWith("offline-record-"));
    const path = join(x.fence.directory, name!);
    const saved = await readFile(path, "utf8");
    await writeFile(path, saved.replace('"auto_approve":false', '"auto_approve":true'));
    await expect(x.finish()).rejects.toMatchObject({ reason: "saved_handback_invalid" });
    expect(x.log).toEqual([]);
    await writeFile(path, saved);
    await expect(x.finish()).resolves.toMatchObject(opened);
    expectResult(x);
  });
});
