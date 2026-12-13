import { repeatedBy } from "../../server/primary/switch-check";
import { switchRefusals } from "../../shared/kernel-rpc";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { KernelV03Params, KernelV03Result } from "../../server/kernel-client";
import { FRAME_MAX, serializeObject } from "../../server/kernel-client/framing";
import { contentDigest } from "../../server/primary/content-bundles";
import { publishedDefinition } from "../../server/primary/definition-copies";
import { digestHandback, type HandbackRecord } from "../../server/primary/downgrade";
import { EffectGate } from "../../server/primary/effect-gate";
import { enrolmentDigest, planRowWrite, type EnrolmentWriter } from "../../server/primary/enrolment";
import { FenceStore, type FencePlan, type FenceRecord, type FenceRevisions } from "../../server/primary/fence-store";
import { generatedSessions } from "../../server/primary/generated-sessions";
import { settlementManifestDigest, hostClock } from "../../server/primary/settlement";
import { nativeQuietMs, PrimaryTransition, transitionCommitPlanDigest } from "../../server/primary/transition";
import type { Enrolment } from "../../server/shadow/control-store";
import { fakeKernel, nodeId, signedHello, suffix, swarmId } from "../kernel-client/fake-kernel";
import { defaultSpawnPolicy, enrolmentFixture, enrolmentRow, fixtureDefinition, operatorId } from "./enrolment-fixture";

const installation = "88be64d9-e186-452b-a00f-983638e3c88e";
const digest = "sha256:" + "a".repeat(64);
const operationId = "reviewed-switch";
const transitionId = "trn_" + suffix;
const handbackId = "hbk_" + suffix;
const placement = { project_ref: "project", workspace_ref: "workspace" };
const swarm = { swarm_id: swarmId };
/** The kernel refuses `bindings` in a commit toward native, even an empty list. */
type Bindings = NonNullable<KernelV03Params<"swarm.mode.commit">["bindings"]>;
const commit = (target: FencePlan["target"], bindings: Bindings = []) => ({ operation_id: operationId, ...(target === "kernel_primary" && { bindings }) });
const emptyManifest = settlementManifestDigest([]);
const verified = async () => true;
/** Another valid ID of the same kind. */
const other = (id: string) => id.slice(0, -1) + "1";
const adopterId = other(operatorId);
const otherDigest = "sha256:" + "b".repeat(64);
type Authority = KernelV03Result<"swarm.mode.get">;
type HandbackPage = Extract<KernelV03Result<"swarm.handback.get">, { header: unknown }>;

const policy: HandbackRecord["handback"]["policy"] = {
  format: 1, orchestrator_member_id: "lead", roles: [{ role_id: "lead" }],
  members: [{ member_id: "lead", role_id: "lead", provider: "codex" }], concurrency: { per_provider: {}, expiry_minutes: 60 },
  spawn_policy: defaultSpawnPolicy,
};

/** A kernel with one Swarm and real revision arithmetic for both directions. */
async function kernel(primary: boolean) {
  const state: Authority = {
    record: primary
      ? { authority: "kernel", native_mode: "off", mode_revision: 1, driver_epoch: 4, worker_generation: 2, placement_revision: 1, placement }
      : { authority: "native", native_mode: "off", mode_revision: 0, driver_epoch: 0, worker_generation: 0, placement_revision: 0 },
    policy_revision: 3, lineage_revision: 2,
  };
  const operations = new Map<string, { status: "committed"; params_digest: string; result: Record<string, unknown> }>();
  let header: HandbackPage["header"] | undefined;
  let begun: Authority | undefined;
  const attached = { value: false };
  let changeHandback: ((page: HandbackPage) => void) | undefined;
  let definitionDigest = primary ? digest : contentDigest(fixtureDefinition);
  let policyDigest = digest;
  let accepted = policy;
  let instance = "inst_" + suffix;
  let lose: { method: string; committed: boolean } | undefined;
  let refuseNext: string | undefined;
  let imported: string | undefined;
  let operator = operatorId;
  const lineage = (): HandbackRecord["handback"]["lineage"] => imported ? [{ member_id: imported, generation: 2, parent_member_id: "lead",
    provider: "codex", depth: 1, state: "active", origin_node: nodeId, admitted_at_ms: 1 }] : [];
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(frame, connection) {
      connection.reply({ id: frame.id, result: signedHello(frame.params as Parameters<typeof signedHello>[0],
        { version: "0.3", kernel_instance_id: instance }) });
    },
    auth(frame, connection) { connection.reply({ id: frame.id, result: { principal: { kind: "operator", id: operator }, scopes: [swarmId] } }); },
    request(frame, connection) {
      const refuse = (reason: string) => connection.reply({ id: frame.id, error: { code: "conflict", message: "Fixture refusal", data: { reason } } });
      const key = (method: string, id: unknown) => `${method}:${String(id)}`;
      const lost = lose?.method === frame.method ? lose : undefined;
      if (lost) lose = undefined;
      if (lost && !lost.committed) return connection.socket.destroy();
      if (refuseNext === frame.method) {
        refuseNext = undefined;
        return refuse("revision_mismatch");
      }
      const committed = (result: Record<string, unknown>) => {
        operations.set(key(frame.method, frame.params.operation_id), { status: "committed", result,
          params_digest: contentDigest(serializeObject({ method: frame.method, params: frame.params }, FRAME_MAX, true)) });
        if (lost) return connection.socket.destroy();
        connection.reply({ id: frame.id, result });
      };
      const { record } = state;
      switch (frame.method) {
        case "swarm.mode.get": return connection.reply({ id: frame.id, result: state });
        case "operation.lookup": return connection.reply({ id: frame.id, result:
          operations.get(key(String(frame.params.method), frame.params.operation_id)) ?? { status: "absent" } });
        case "policy.get": return connection.reply({ id: frame.id, result: {
          revision: state.policy_revision, digest: definitionDigest, policy_digest: policyDigest, committed_at_ms: 1, policy: imported
            ? { ...accepted, members: [...accepted.members, { member_id: imported, role_id: "lead", provider: "codex", parent_member_id: "lead" }] } : accepted } });
        case "lineage.get": return connection.reply({ id: frame.id, result: { policy_revision: state.policy_revision, lineage_revision: state.lineage_revision,
          members: lineage(),
          as_of: { mode_revision: record.mode_revision, policy_revision: state.policy_revision, lineage_revision: state.lineage_revision,
            placement_revision: record.placement_revision, driver_epoch: record.driver_epoch, read_at_ms: 1 } } });
        case "swarm.mode.begin": {
          const params = frame.params as KernelV03Params<"swarm.mode.begin">;
          const phase = params.to === "kernel" ? "fencing_in" : "draining_out";
          begun = structuredClone(state);
          record.transition = { transition_id: transitionId, operation_id: params.operation_id, from: record.authority, to: params.to,
            phase, started_at_ms: Date.now(), drain_deadline_ms: Date.now() + 60_000 };
          return committed({ transition_id: transitionId, phase, drain_deadline_ms: record.transition.drain_deadline_ms,
            manifest_digest: emptyManifest, manifest_count: 0, driver_epoch: record.driver_epoch });
        }
        case "swarm.mode.manifest": return connection.reply({ id: frame.id, result: {
          transition_id: transitionId, to: "native", phase: "draining_out", manifest_digest: emptyManifest, manifest_count: 0, items: [],
          as_of: { mode_revision: record.mode_revision, policy_revision: state.policy_revision, lineage_revision: state.lineage_revision,
            placement_revision: record.placement_revision, driver_epoch: record.driver_epoch, read_at_ms: 1 },
        } });
        case "swarm.status": return connection.reply({ id: frame.id, result: { ...state, providers: [], members: [],
          intents: { pending: 0, dispatching: 0, uncertain: 0 }, attached: attached.value,
          as_of: { mode_revision: record.mode_revision, policy_revision: state.policy_revision, lineage_revision: state.lineage_revision,
            placement_revision: record.placement_revision, driver_epoch: record.driver_epoch, read_at_ms: 1 } } });
        case "swarm.mode.abort":
          if (!record.transition) return refuse("transition_closed");
          delete record.transition;
          return committed({ mode_revision: record.mode_revision });
        case "swarm.mode.commit": {
          const { transition } = record;
          if (!transition) return refuse("transition_closed");
          const native = transition.to === "native";
          if (native && "bindings" in frame.params) {
            return connection.reply({ id: frame.id, error: { code: "invalid_params", message: "Fixture refusal" } });
          }
          // A hand-back reports every revision from begin, not from just before the commit.
          const before = begun!;
          record.authority = transition.to;
          if (native) record.native_mode = "shadow";
          else {
            record.placement = placement;
            record.placement_revision++;
            state.policy_revision++;
          }
          record.mode_revision++;
          record.driver_epoch++;
          state.last_transition = { ...transition, phase: "committed", committed_at_ms: Date.now() };
          delete record.transition;
          const change = (field: "mode_revision" | "placement_revision" | "driver_epoch") =>
            ({ before: before.record[field], after: record[field] });
          if (native) {
            header = { handback_id: handbackId, node_id: nodeId, kernel_version: "0.3.0", swarm_id: swarmId,
              transition_id: transitionId, offline: false, committed_at_ms: 1, settled: [], policy_digest: digest, handback_digest: digest, last_origin_seq: 9,
              revisions: { mode_revision: change("mode_revision"), placement_revision: change("placement_revision"),
                driver_epoch: change("driver_epoch"), policy_revision: { before: before.policy_revision, after: state.policy_revision },
                lineage_revision: { before: before.lineage_revision, after: state.lineage_revision } } };
            header.handback_digest = digestHandback({ header, policy, lineage: lineage(), intents: [], deliveries: [] });
            state.last_handback = { handback_id: handbackId, handback_digest: header.handback_digest };
          }
          return committed({ mode_revision: record.mode_revision, policy_revision: state.policy_revision,
            lineage_revision: state.lineage_revision, driver_epoch: record.driver_epoch, sessions: [], settled: [],
            ...(native && { handback_id: handbackId, handback_digest: header!.handback_digest }) });
        }
        case "swarm.handback.get": {
          const { part } = frame.params as KernelV03Params<"swarm.handback.get">;
          const { handback_digest } = header!;
          if (part !== "header") return connection.reply({ id: frame.id, result: { handback_digest, [part]: part === "policy" ? policy : part === "lineage" ? lineage() : [] } });
          const page: HandbackPage = { handback_digest, header: structuredClone(header!) };
          changeHandback?.(page);
          return connection.reply({ id: frame.id, result: page });
        }
        case "swarm.handback.consume": {
          const { consumer_operation_id } = frame.params as KernelV03Params<"swarm.handback.consume">;
          if (header!.consumed && header!.consumed.consumer_operation_id !== consumer_operation_id) return refuse("already_consumed");
          header!.consumed ??= { consumer_operation_id, consumed_at_ms: 1 };
          if (lost) return connection.socket.destroy();
          return connection.reply({ id: frame.id, result: { handback_id: handbackId, handback_digest: header!.handback_digest, ...header!.consumed } });
        }
        default: throw new Error(`Unexpected request ${frame.method}`);
      }
    },
  });
  const restart = async () => {
    instance = "inst_" + suffix.slice(0, -1) + "1";
    await writeFile(peer.file, JSON.stringify({ ...peer.discovery, kernel_instance_id: instance }), { mode: 0o600 });
  };
  return { peer, state, operations, attached,
    /** `swarm adopt`: the open transition ends, and the new Operator cannot look up the earlier one's operations. */
    async adopt() {
      operator = adopterId;
      operations.clear();
      delete state.record.transition;
      await restart();
    },
    /** `swarm downgrade` in a terminal. It is not a transition, so `last_transition` stays. */
    downgrade(change: (record: NonNullable<typeof header>) => void = () => {}) {
      const { record } = state;
      const moved = (before: number, by = 1) => ({ before, after: before + by });
      header = { handback_id: handbackId, node_id: nodeId, kernel_version: "0.3.0", swarm_id: swarmId, operation_id: "terminal-downgrade",
        offline: true, committed_at_ms: 1, settled: [], policy_digest: digest, handback_digest: digest, last_origin_seq: 9,
        revisions: { mode_revision: moved(record.mode_revision), driver_epoch: moved(record.driver_epoch), placement_revision: moved(record.placement_revision, 0),
          policy_revision: moved(state.policy_revision, 0), lineage_revision: moved(state.lineage_revision, 0) } };
      change(header);
      header.handback_digest = digestHandback({ header, policy, lineage: lineage(), intents: [], deliveries: [] });
      Object.assign(record, { authority: "native", native_mode: "shadow", mode_revision: record.mode_revision + 1, driver_epoch: record.driver_epoch + 1 });
      delete record.transition;
      state.last_handback = { handback_id: handbackId, handback_digest: header.handback_digest };
    },
    lose(method: string, committed: boolean) { lose = { method, committed }; },
    /** The native policy has this generated member, which a cutover imports. */
    importMember(memberId: string) { imported = memberId; },
    refuseOnce(method: string) { refuseNext = method; },
    restart,
    /** Another baseline was accepted before the switch. */
    accept(text: string, spawn_policy: typeof policy.spawn_policy) {
      definitionDigest = contentDigest(text);
      const { spawn_policy: _previous, ...rest } = policy;
      accepted = { ...rest, ...(spawn_policy && { spawn_policy }) };
    },
    changeDefinition() { definitionDigest = "sha256:" + "b".repeat(64); },
    /** Stop All commits a narrower policy under the same plugin definition digest (SPEC 14.9). */
    stopAll() {
      policyDigest = "sha256:" + "c".repeat(64);
      state.policy_revision++;
      state.lineage_revision++;
    },
    /** Change the saved hand-back as the host reads it, without changing the commit receipt. */
    readHandbackAs(change?: (page: HandbackPage) => void) { changeHandback = change; } };
}

async function fixture(primary = false, row: Partial<Enrolment> = {}, bindings: Bindings = []) {
  const root = await mkdtemp(join(tmpdir(), "primary-enrolment-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const server = await kernel(primary);
  const scope = { installation, swarmId, nodeId, projectRef: "project", kernelHome: server.peer.home };
  const enrolment = enrolmentFixture(scope, row);
  const live = (): FenceRevisions => {
    const { record, policy_revision, lineage_revision } = server.state;
    return { control: enrolment.revision(), mode: record.mode_revision, driver: record.driver_epoch, worker: record.worker_generation,
      placement: record.placement_revision, policy: policy_revision, lineage: lineage_revision };
  };
  let writer: EnrolmentWriter = enrolment.ports.writer;
  // A fresh store and planner stand for a new plugin process.
  const open = () => {
    const fence = new FenceStore(root, scope, enrolment.control);
    return { fence, planner: new PrimaryTransition(fence, new EffectGate(), () => true,
      { ...enrolment.ports, writer: { publish: (...args) => writer.publish(...args) } }) };
  };
  const { fence, planner } = open();
  await fence.initialize(primary ? "kernel_primary" : enrolment.row().mode, live());
  const sample = hostClock().sample();
  const barrier = { closedAt: sample.wallMs, deadline: sample.wallMs + 60_000 };
  const connect = () => server.peer.client({ versions: ["0.3"], role: "operator" }).openV03();

  const plan = (target: FencePlan["target"] = primary ? "shadow" : "kernel_primary", operation = operationId): FencePlan => ({
    operationId: operation, target, expected: live(), approvalExpiresAt: barrier.deadline,
    paramsDigest: transitionCommitPlanDigest(commit(target, bindings)), policyDigest: digest, lineageDigest: digest, differencesDigest: digest,
    ...(target === "kernel_primary" && { lastNativeSeq: 7 }) });
  const begin = ({ expected, target }: FencePlan): KernelV03Params<"swarm.mode.begin"> => ({
    ...swarm, operation_id: operationId, expected_mode_revision: expected.mode, expected_policy_revision: expected.policy,
    expected_lineage_revision: expected.lineage, expected_placement_revision: expected.placement, expected_driver_epoch: expected.driver,
    drain_timeout_ms: 60_000,
    host: { control_revision: expected.control, worker_ref: "fixture", barrier: { closed_at_ms: barrier.closedAt, workers_quiesced: true } },
    ...(target === "kernel_primary" ? { to: "kernel", manifest_count: 0, manifest_digest: emptyManifest, drivers: [], import: [],
      parentless_generated: [], placement, confirmed_differences: [], resulting_policy_digest: digest, last_native_seq: 7 } : { to: "native", native_mode: target }),
  });
  const native = { lookup: async () => ({ state: "unknown" as const }), execute: async () => ({ state: "unknown" as const }) };

  const commitParams = { ...commit(primary ? "shadow" : "kernel_primary", bindings), transition_id: transitionId };

  /** Run the switch through one named step, calling `between` before every later step. */
  async function advance(until: "blocking" | "begun" | "settling" | "reconciling", between: (step: string) => void = () => {}) {
    const connection = await connect();
    const reviewed = plan();
    between("plan");
    // The review itself must use the current host revision.
    let record: FenceRecord = await planner.plan(connection, (await fence.read()).revision, { ...reviewed, expected: live() }, barrier);
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    if (until === "blocking") return { connection, record };
    between("begin");
    const begun = await planner.begin(connection, record.revision, begin(record.plan));
    if (until === "begun") return { connection, record };
    between("settle");
    record = primary ? await planner.prepareHandback(connection, record.revision, digest)
      : await planner.settleNative(connection, record.revision, begun, sample, [], native, () => true, digest);
    if (until === "settling") return { connection, record };
    between("commit");
    const result = await planner.commit(connection, record.revision, commitParams);
    if (result.state !== "reconciling") throw new Error(`The fixture commit ended ${result.state}.`);
    return { connection, record: result.record };
  }
  return { ...server, root, scope, enrolment, live, fence, planner, open, connect, plan, begin, commitParams, advance, barrier, sample, native,
    setWriter(next: EnrolmentWriter) { writer = next; } };
}

const snapshot = async (fence: FenceStore) => Promise.all((await readdir(fence.directory)).sort()
  .map(async name => [name, name.endsWith(".checkpoint") || name === "current.json" ? await readFile(join(fence.directory, name), "utf8") : ""]));

// Every step writes real checkpoints with file and directory fsyncs.
describe("primary enrolment binding", { timeout: 20_000 }, () => {
  it("covers every authority field and ignores window and baseline bookkeeping", () => {
    const scope = { installation, projectRef: "project", swarmId, nodeId };
    const row = enrolmentRow(scope);
    const original = enrolmentDigest(installation, row);
    const ignored = { baselineRevision: 9, baselineTrusted: false, baselineDigest: digest, appliedSourceDigest: digest,
      window: { id: "win_" + suffix, openedAt: 1, controlRevision: 1 } };
    expect(enrolmentDigest(installation, { ...row, ...ignored })).toBe(original);
    const changes: Partial<Enrolment>[] = [
      { projectId: "other" }, { workspaceId: "other" }, { teamId: "other" }, { definition: "other" }, { mode: "off" },
      { modeRevision: 8 }, { placementRevision: 5 }, { primaryFence: undefined }, { retired: true },
      { swarmId: "swarm_1" + suffix.slice(1) }, { nodeId: "node_1" + suffix.slice(1) }, { kernelProjectId: "proj_1" + suffix.slice(1) },
    ];
    const digests = changes.map(change => enrolmentDigest(installation, { ...row, ...change }));
    expect(new Set([original, ...digests, enrolmentDigest("e7e44a49-1e6d-4b3a-8c52-0f0b0f6f5f10", row)]).size).toBe(changes.length + 2);
  });

  it("publishes a predeclared row once, retries an unrelated edit and refuses any other predecessor", async () => {
    const x = enrolmentFixture({ installation, projectRef: "project", swarmId, nodeId });
    const { write } = planRowWrite(installation, x.row(), { mode: "off" });
    // Another Swarm wins the first revision race.
    x.store.refresh.mockImplementationOnce(async () => {
      const stale = x.control();
      x.bump();
      return stale;
    });
    await x.ports.writer.publish(x.row().key, write);
    expect(x.row()).toMatchObject({ mode: "off", modeRevision: 8 });
    expect(x.store.update).toHaveBeenCalledTimes(2);
    const revision = x.revision();
    await x.ports.writer.publish(x.row().key, write);
    expect(x.revision()).toBe(revision);

    const { write: next } = planRowWrite(installation, x.row(), { mode: "shadow" });
    x.edit(row => { row.modeRevision++; });
    await expect(x.ports.writer.publish(x.row().key, next)).rejects.toMatchObject({ reason: "fence_changed" });
    x.store.update.mockRejectedValue(new Error("fixture disk failure"));
    const { write: failing } = planRowWrite(installation, x.row(), { mode: "shadow" });
    await expect(x.ports.writer.publish(x.row().key, failing)).rejects.toThrow("fixture disk failure");
  });

  it("takes over the kernel's policy revision and ends the trust in the old baseline", async () => {
    const x = enrolmentFixture({ installation, projectRef: "project", swarmId, nodeId });
    const before = x.row(), { write } = planRowWrite(installation, before, { closeWindow: true, baseline: { revision: 7, trusted: false } });
    expect(before.baselineTrusted).toBe(true);
    await x.ports.writer.publish(before.key, write);
    expect(x.row()).toMatchObject({ baselineRevision: 7, baselineTrusted: false });
    // A write without it keeps what is there. An older saved write has none.
    x.edit(row => { row.baselineTrusted = true; });
    const { write: next } = planRowWrite(installation, x.row(), { mode: "off" });
    await x.ports.writer.publish(before.key, next);
    expect(x.row()).toMatchObject({ baselineRevision: 7, baselineTrusted: true });
  });

  it("cuts over a Swarm with earlier local changes while other Swarms edit the index, without writing its row", async () => {
    const x = await fixture();
    const before = structuredClone(x.enrolment.row());
    const steps: string[] = [];
    const { connection, record } = await x.advance("reconciling", step => { steps.push(step); x.enrolment.bump(); });
    expect(steps).toEqual(["plan", "begin", "settle", "commit"]);
    x.enrolment.bump();
    await expect(generatedSessions(x.fence)).resolves.toBeUndefined();
    const stable = await x.planner.finish(connection, record.revision, verified);
    await expect(generatedSessions(x.fence)).resolves.toEqual([]);
    expect(stable).toMatchObject({ phase: "stable", mode: "kernel_primary", revisions: { mode: 1, placement: 1, control: x.enrolment.revision() },
      binding: { key: before.key } });
    expect(stable).not.toHaveProperty("release");
    expect(x.enrolment.row()).toEqual(before);
    expect(x.enrolment.store.update).not.toHaveBeenCalled();
    const sent = x.peer.received[0]!.frames.find(frame => frame.method === "swarm.mode.begin");
    expect(sent?.params.host).toMatchObject({ control_revision: "plan" in record ? record.plan.expected.control : undefined });
  });

  describe.each([false, true])("from kernel authority: %s", primary => {
    it.each(["blocking", "begun", "settling", "reconciling"] as const)(
      "refuses the next step at %s after this Swarm's row changes, even when the change is reverted", async phase => {
        const x = await fixture(primary);
        const { connection, record } = await x.advance(phase);
        x.enrolment.edit(row => { row.mode = "off"; row.modeRevision++; });
        x.enrolment.edit(row => { row.mode = "shadow"; row.modeRevision++; });
        const before = await snapshot(x.fence);
        const sent = x.peer.received[0]!.frames.length;
        const refused = { reason: "fence_changed" };
        if (phase === "blocking" && "plan" in record) {
          await expect(x.planner.begin(connection, record.revision, x.begin(record.plan))).rejects.toMatchObject(refused);
        } else if (phase === "reconciling") {
          await expect(x.planner.finish(connection, record.revision, verified)).rejects.toMatchObject(refused);
        } else if (phase === "settling") {
          await expect(x.planner.commit(connection, record.revision, x.commitParams)).rejects.toMatchObject(refused);
        }
        await expect(x.planner.cancel(connection, record.revision)).rejects.toMatchObject(refused);
        await expect(x.planner.recover(connection)).resolves.toEqual({ state: "blocked", reason: "fence_changed" });
        expect(await snapshot(x.fence)).toEqual(before);
        expect(x.peer.received[0]!.frames).toHaveLength(sent);
      });
  });

  it("refuses a lower host revision than one it has already witnessed", async () => {
    const x = await fixture();
    const old = x.enrolment.index();
    const { connection, record } = await x.advance("settling", () => { x.enrolment.bump(); });
    x.enrolment.replace(old);
    await expect(x.planner.commit(connection, record.revision, x.commitParams)).rejects.toMatchObject({ reason: "fence_changed" });
    await expect(x.open().fence.read()).rejects.toMatchObject({ reason: "fence_changed" });
  });

  it("refuses another Operator and a review without the protection flag", async () => {
    const x = await fixture();
    const { connection, record } = await x.advance("begun");
    const foreign = { ...connection, session: { ...connection.session, principal: { kind: "operator" as const, id: "op_1" + suffix.slice(1) } } };
    await expect(x.planner.cancel(foreign, record.revision)).rejects.toMatchObject({ reason: "fence_changed" });
    await expect(x.planner.recover(foreign)).resolves.toEqual({ state: "blocked", reason: "foreign_operator" });

    const unprotected = await fixture(false, { primaryFence: undefined });
    await expect(unprotected.advance("blocking")).rejects.toMatchObject({ reason: "fence_changed" });
    await expect(unprotected.fence.read()).resolves.toMatchObject({ phase: "stable", revision: 1 });
  });

  it("keeps an older in-flight checkpoint without a binding closed, and binds an older stable one at review", async () => {
    const x = await fixture(true);
    const { connection, record } = await x.advance("settling");
    const names = Array.from({ length: record.revision }, (_, index) => `${index + 1}.checkpoint`);
    let previous: string | null = null;
    for (const name of names) {
      const value = JSON.parse(await readFile(join(x.fence.directory, name), "utf8"));
      delete value.record.binding;
      const bytes: string = JSON.stringify({ previous, record: value.record });
      await writeFile(join(x.fence.directory, name), bytes, { mode: 0o600 });
      await writeFile(join(x.fence.directory, "current.json"), bytes, { mode: 0o600 });
      previous = createHash("sha256").update(bytes).digest("hex");
    }
    const { fence, planner } = x.open();
    const before = await snapshot(fence);
    await expect(planner.recover(connection)).resolves.toEqual({ state: "blocked", reason: "binding_missing" });
    await expect(planner.commit(connection, record.revision, x.commitParams)).rejects.toMatchObject({ reason: "binding_missing" });
    await expect(planner.cancel(connection, record.revision)).rejects.toMatchObject({ reason: "binding_missing" });
    expect(await snapshot(fence)).toEqual(before);

    const legacy = await fixture(true);
    expect(await legacy.fence.read()).not.toHaveProperty("binding");
    expect((await legacy.advance("blocking")).record).toMatchObject({ binding: { version: 1, key: legacy.enrolment.row().key } });
  });

  it.each([
    ["the selected mode and the release", "off" as const, 2],
    ["only the release", "shadow" as const, 1],
  ])("hands back through a drain that advanced its floors and writes %s", async (_label, mode, writes) => {
    const window = { id: "win_" + suffix, openedAt: 1, controlRevision: 1 };
    const x = await fixture(true, { mode, window });
    const { connection, record } = await x.advance("reconciling", step => {
      x.enrolment.bump();
      if (step !== "settle") return;
      x.state.record.driver_epoch += 2;
      x.state.record.worker_generation++;
      x.state.policy_revision++;
      x.state.lineage_revision++;
    });
    const before = x.enrolment.revision();
    const stable = await x.planner.finish(connection, record.revision, verified);
    expect(stable).toMatchObject({ phase: "stable", mode: "shadow", revisions: { mode: 2, driver: 7, worker: 3, placement: 1, policy: 4, lineage: 3 } });
    expect(stable).not.toHaveProperty("release");
    expect(x.enrolment.revision()).toBe(before + writes);
    expect(x.enrolment.row()).toMatchObject({ mode: "shadow", modeRevision: 7 + writes, placementRevision: 4 });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
    expect(x.enrolment.row()).not.toHaveProperty("window");
  });

  it.each([
    [1, "before"], [1, "after"], [2, "before"], [2, "after"],
  ] as const)("finishes a hand-back after a crash at row write %d, %s it lands", async (target, moment) => {
    const x = await fixture(true, { mode: "off" });
    const { connection, record } = await x.advance("reconciling");
    let calls = 0;
    x.setWriter({ async publish(...args) {
      const crash = ++calls === target;
      if (crash && moment === "before") throw new Error("fixture crash");
      await x.enrolment.ports.writer.publish(...args);
      if (crash) throw new Error("fixture crash");
    } });
    await expect(x.planner.finish(connection, record.revision, verified)).rejects.toThrow("fixture crash");
    // The flag may clear only after the stable fence is durable.
    const interrupted = await x.open().fence.read();
    expect(interrupted.phase).toBe(target === 1 ? "reconciling" : "stable");
    expect(x.enrolment.row().primaryFence).toBe(target === 2 && moment === "after" ? undefined : true);
    x.setWriter(x.enrolment.ports.writer);
    x.enrolment.bump();
    const { planner } = x.open();
    await expect(planner.recover(connection)).resolves.toMatchObject({ state: target === 1 ? "reconciling" : "stable" });
    await expect(planner.finish(connection, interrupted.revision, verified)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).toMatchObject({ mode: "shadow", modeRevision: 9 });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  });

  it("refuses a foreign row between the two hand-back writes and completes a release already followed by a local change", async () => {
    const x = await fixture(true, { mode: "off" });
    const { connection, record } = await x.advance("reconciling");
    const crashAfter = (release: boolean) => x.setWriter({ async publish(...args) {
      await x.enrolment.ports.writer.publish(...args);
      if ((args[1].change.primaryFence === false) === release) throw new Error("fixture crash");
    } });
    crashAfter(false);
    await expect(x.planner.finish(connection, record.revision, verified)).rejects.toThrow("fixture crash");
    const landed = x.enrolment.index();
    x.enrolment.edit(row => { row.workspaceId = "elsewhere"; row.placementRevision++; });
    await expect(x.open().planner.finish(connection, record.revision + 1, verified)).rejects.toMatchObject({ reason: "fence_changed" });

    x.enrolment.replace({ ...landed, revision: landed.revision + 2 });
    const { fence, planner } = x.open();
    crashAfter(true);
    await expect(planner.finish(connection, record.revision + 1, verified)).rejects.toThrow("fixture crash");
    x.enrolment.edit(row => { row.mode = "off"; row.modeRevision++; });
    x.setWriter({ publish: async () => { throw new Error("The landed release was written again."); } });
    await expect(planner.finish(connection, (await fence.read()).revision, verified)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).toMatchObject({ mode: "off", modeRevision: 10 });
  });

  it("rolls an interrupted snapshot forward but leaves an older rollback blocked", async () => {
    const x = await fixture();
    const { connection, record } = await x.advance("reconciling");
    const stable = await x.planner.finish(connection, record.revision, verified);
    const current = join(x.fence.directory, "current.json");
    const checkpoint = (revision: number) => readFile(join(x.fence.directory, `${revision}.checkpoint`));
    await writeFile(current, await checkpoint(stable.revision - 1));
    await expect(x.open().fence.read()).rejects.toThrow("rolled back");
    await expect(x.open().planner.recover(connection)).resolves.toEqual({ state: "stable", record: stable });
    await expect(x.open().fence.read()).resolves.toEqual(stable);
    const blocked = { state: "blocked", reason: "conflict" };
    await writeFile(current, await checkpoint(stable.revision - 2));
    await expect(x.open().planner.recover(connection)).resolves.toEqual(blocked);
    await expect(readFile(current)).resolves.toEqual(await checkpoint(stable.revision - 2));
    await unlink(current);
    await expect(x.open().planner.recover(connection)).resolves.toEqual(blocked);
    await expect(readFile(current)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("finishes a missing snapshot only after the first checkpoint", async () => {
    const x = await fixture();
    const connection = await x.connect();
    const first = await x.fence.read();
    const current = join(x.fence.directory, "current.json");
    await unlink(current);
    await expect(x.open().planner.recover(connection)).resolves.toEqual({ state: "stable", record: first });
    await x.fence.advance(1, { phase: "requested", plan: x.plan(), operatorId: connection.session.principal.id });
    await unlink(current);
    await expect(x.open().planner.recover(connection)).resolves.toMatchObject({ state: "blocked" });
    await expect(x.open().fence.read()).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("saves the accepted definition before the cutover commit", async () => {
    const x = await fixture();
    const { connection, record } = await x.advance("settling");
    await expect(publishedDefinition(x.fence, () => false)).resolves.toBeUndefined();
    x.lose("swarm.mode.commit", false);
    await expect(x.planner.commit(connection, record.revision, x.commitParams)).rejects.toMatchObject({ code: "protocol_error" });
    await expect(publishedDefinition(x.fence, () => false)).resolves.toEqual({ text: fixtureDefinition,
      digest: contentDigest(fixtureDefinition), file: x.enrolment.row().definition });
    await expect(x.open().planner.commit(await x.connect(), record.revision + 1, x.commitParams)).resolves.toMatchObject({ state: "reconciling" });
  });

  it.each([
    ["the file changed", "definition_changed"], ["the file cannot be read", "native_unverified"], ["the copy cannot be saved", undefined],
    ["the file changed while it was saved", "definition_changed"],
  ])("sends no cutover commit when %s", async (cause, reason) => {
    const x = await fixture();
    const { connection, record } = await x.advance("settling");
    const { definition } = x.enrolment.ports.native;
    if (cause === "the file changed") definition.mockResolvedValue("edited");
    if (cause === "the file cannot be read") definition.mockRejectedValue(new Error("missing"));
    if (cause === "the copy cannot be saved") await writeFile(join(x.root, "intent-bundles"), "not a directory");
    if (cause === "the file changed while it was saved") definition.mockResolvedValueOnce(fixtureDefinition).mockResolvedValueOnce("edited");
    const commit = x.planner.commit(connection, record.revision, x.commitParams);
    await (reason ? expect(commit).rejects.toMatchObject({ reason }) : expect(commit).rejects.toThrow());
    // The switch can still be cancelled, because nothing records a commit.
    await expect(x.fence.read()).resolves.toEqual(record);
    expect(x.peer.received.flatMap(peer => peer.frames).filter(frame => frame.method === "swarm.mode.commit")).toEqual([]);
  });

  it.each([
    ["is higher", 8, "message_numbers_changed"], ["is lower", 6, "message_numbers_changed"],
    ["cannot be read", new Error("EIO"), "message_numbers_unreadable"], ["is too high for the kernel", 2 ** 40 + 1, "message_numbers_exhausted"],
  ] as const)("neither begins nor commits a cutover when the last native number %s", async (_label, now, reason) => {
    const x = await fixture();
    const change = ({ enrolment }: typeof x) => {
      const { lastSeq } = enrolment.ports.native;
      if (typeof now === "number") lastSeq.mockResolvedValue(now);
      else lastSeq.mockRejectedValue(now);
    };
    const { connection, record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    change(x);
    await expect(x.planner.begin(connection, record.revision, x.begin(record.plan))).rejects.toMatchObject({ reason });
    expect(x.state.record).not.toHaveProperty("transition");

    const y = await fixture();
    const settled = await y.advance("settling");
    change(y);
    await expect(y.planner.commit(settled.connection, settled.record.revision, y.commitParams)).rejects.toMatchObject({ reason });
    // Nothing records a commit, so the switch can be aborted and begun again.
    await expect(y.fence.read()).resolves.toEqual(settled.record);
    expect(y.peer.received.flatMap(peer => peer.frames).filter(frame => frame.method === "swarm.mode.commit")).toEqual([]);
    await y.planner.abort(settled.connection, settled.record.revision, "The numbers changed.");
    await expect(y.planner.cancel(settled.connection, settled.record.revision)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
  });

  it("asks for the reviewed native number, and reads it while nothing native can send", async () => {
    const x = await fixture();
    const connection = await x.connect();
    const { lastNativeSeq: _number, ...without } = x.plan();
    const { exclusive } = x.enrolment.ports.native;
    let held = false;
    x.enrolment.ports.native.exclusive = async (row, work) => {
      held = true;
      try { return await exclusive(row, work); } finally { held = false; }
    };
    x.enrolment.ports.native.lastSeq.mockImplementation(async () => { expect(held).toBe(true); return 7; });
    const { planner } = x.open();
    await expect(planner.lastNativeSeq()).resolves.toBe(7);
    await expect(planner.plan(connection, 1, without, x.barrier)).rejects.toMatchObject({ reason: "transition_changed" });
    const record = await planner.plan(connection, 1, x.plan(), x.barrier);
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    await expect(planner.begin(connection, record.revision, { ...x.begin(record.plan), last_native_seq: 6 })).rejects.toMatchObject({ reason: "transition_changed" });
    await expect(planner.begin(connection, record.revision, x.begin(record.plan))).resolves.toMatchObject({ transition_id: transitionId });

    const y = await fixture(true);
    await expect(y.planner.plan(await y.connect(), 1, { ...y.plan(), lastNativeSeq: 7 }, y.barrier)).rejects.toMatchObject({ reason: "transition_changed" });
  });

  it("checks the native side before a hand-back begins, and only before the first begin", async () => {
    const x = await fixture(true);
    const { connection, record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    const { check } = x.enrolment.ports.mirror;
    const begin = (using = connection) => x.planner.begin(using, record.revision, x.begin(record.plan));
    check.mockRejectedValueOnce(new Error("fixture conflict"));
    await expect(begin()).rejects.toThrow("fixture conflict");
    expect(x.state.record).not.toHaveProperty("transition");
    expect((await readdir(x.fence.directory)).filter(name => name.startsWith("begin-"))).toEqual([]);

    x.lose("swarm.mode.begin", false);
    await expect(begin()).rejects.toMatchObject({ code: "protocol_error" });
    expect(check).toHaveBeenCalledTimes(2);
    // Only this retry can resolve the request that the kernel may hold.
    check.mockRejectedValue(new Error("fixture conflict"));
    await expect(begin(await x.connect())).resolves.toMatchObject({ transition_id: transitionId });
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("recovers the imported members when the plugin stops between the commit and the next finish", async () => {
    const x = await fixture(false, {}, [{ member_id: "helper", driver_id: "drv_" + suffix, binding: { kind: "paseo", agent_id: "agent-helper" } }]);
    x.importMember("helper");
    const { connection, record } = await x.advance("settling");
    x.lose("swarm.mode.commit", true);
    await expect(x.planner.commit(connection, record.revision, x.commitParams)).rejects.toMatchObject({ code: "protocol_error" });
    await expect(generatedSessions(x.fence)).resolves.toBeUndefined();

    const next = await x.connect();
    const recovered = await x.open().planner.recover(next);
    if (recovered.state !== "reconciling") throw new Error(`The commit was not recovered: ${recovered.state}.`);
    x.lose("lineage.get", false);
    await expect(x.open().planner.finish(next, recovered.record.revision, verified)).rejects.toMatchObject({ code: "protocol_error" });
    await expect(x.fence.read()).resolves.toMatchObject({ phase: "reconciling" });
    const last = await x.connect();
    await expect(x.open().planner.finish(last, recovered.record.revision, verified)).resolves.toMatchObject({ phase: "stable" });
    await expect(generatedSessions(x.fence)).resolves.toEqual([{ memberId: "helper", agentId: "agent-helper", generation: 2 }]);
  });

  it("does not begin a cutover while the definition differs from the accepted one", async () => {
    const x = await fixture();
    x.enrolment.ports.native.definition.mockResolvedValue("edited");
    await expect(x.advance("begun")).rejects.toMatchObject({ reason: "definition_changed",
      message: expect.stringContaining("Accept a new baseline") });
    expect(x.state.record).not.toHaveProperty("transition");
  });

  it.each([
    ["is missing from the accepted baseline", "", undefined, "spawn_policy_outdated", "Accept a new baseline"],
    ["differs from the accepted baseline", "spawnPolicy: { autoApprove: false }\n", defaultSpawnPolicy, "spawn_policy_outdated", "Accept a new baseline"],
    ["is above the limits of the kernel", "spawnPolicy: { maxGeneratedMembers: 257, maxDepth: 17 }\n", undefined, "spawn_policy_limit",
      "spawnPolicy.maxGeneratedMembers is 257, and the kernel allows at most 256; spawnPolicy.maxDepth is 17, and the kernel allows at most 16"],
  ])("does not begin a cutover when the spawn policy %s", async (_case, settings, accepted, reason, message) => {
    const x = await fixture();
    const text = fixtureDefinition + settings;
    x.accept(text, accepted);
    x.enrolment.ports.native.definition.mockResolvedValue(text);
    await expect(x.advance("begun")).rejects.toMatchObject({ reason, message: expect.stringContaining(message) });
    expect(x.state.record).not.toHaveProperty("transition");
    expect((await readdir(x.fence.directory)).filter(name => name.startsWith("begin-"))).toEqual([]);
  });

  it("begins a cutover with the exact limits of the kernel and a spawn rate", async () => {
    const x = await fixture();
    const text = `${fixtureDefinition}spawnPolicy: { maxGeneratedMembers: 256, maxDepth: 16, allowedProviders: [pi], rate: { windowMinutes: 5, maxSpawns: 0 } }\n`;
    x.accept(text, { auto_approve: true, max_generated_members: 256, max_depth: 16, allowed_providers: ["pi"], rate: { window_minutes: 5, max_spawns: 0 } });
    x.enrolment.ports.native.definition.mockResolvedValue(text);
    await x.advance("begun");
    expect(x.state.record).toHaveProperty("transition");
  });

  it("refuses a hand-back whose record does not match its receipt, and requires the row writer", async () => {
    const x = await fixture(true);
    const { connection, record } = await x.advance("reconciling");
    const unwired = new PrimaryTransition(x.fence, new EffectGate(), () => true);
    await expect(unwired.finish(connection, record.revision, verified)).rejects.toMatchObject({ reason: "enrolment_not_wired" });
    x.readHandbackAs(({ header }) => { header.transition_id = other(transitionId); });
    await expect(x.planner.finish(connection, record.revision, verified)).rejects.toMatchObject({ reason: "handback_mismatch" });
    await expect(x.fence.read()).resolves.toEqual(record);
    expect(x.enrolment.store.update).not.toHaveBeenCalled();
  });

  it.each(["before", "after"] as const)("with a Driver still attached %s the drain deadline, decides whether the commit may go out", async moment => {
    const x = await fixture(true);
    const { connection, record } = await x.advance("settling");
    x.attached.value = true;
    if (moment === "after") {
      // The wait is bounded. This does not prove that the other worker has stopped.
      const now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now + 60_000);
      onTestFinished(() => { vi.restoreAllMocks(); });
      await expect(x.planner.commit(connection, record.revision, x.commitParams)).resolves.toMatchObject({ state: "reconciling" });
      return;
    }
    await expect(x.planner.commit(connection, record.revision, x.commitParams)).rejects.toMatchObject({ reason: "driver_not_quiesced" });
    expect(x.state.record.authority).toBe("kernel");
    x.attached.value = false;
    await expect(x.planner.commit(connection, record.revision + 1, x.commitParams)).resolves.toMatchObject({ state: "reconciling" });
  });

  it.each([false, true])("adopts a placement that changed during a hand-back, and can then hand back (to another Workspace: %s)", async moved => {
    const x = await fixture(true);
    const { connection, record } = await x.advance("settling");
    const workspaceId = moved ? "moved" : "workspace";
    Object.assign(x.state.record, { placement_revision: 2, placement: { ...placement, workspace_ref: workspaceId } });
    await expect(x.planner.commit(connection, record.revision, x.commitParams)).rejects.toMatchObject({ reason: "handback_restart_required" });
    expect(x.peer.received[0]!.frames.filter(frame => frame.method === "swarm.mode.commit")).toEqual([]);
    await x.planner.abort(connection, record.revision, "placement changed");

    // The kernel and the native side have to name the same Workspace.
    const before = await snapshot(x.fence);
    x.enrolment.saved.workspaceId = "elsewhere";
    await expect(x.planner.cancel(connection, record.revision)).rejects.toMatchObject({ reason: "placement_changed" });
    expect(await snapshot(x.fence)).toEqual(before);
    x.enrolment.saved.workspaceId = workspaceId;

    // A crash before the row write keeps admission closed until a retry.
    let next = x.planner, revision = record.revision;
    if (moved) {
      x.setWriter({ publish: async () => { throw new Error("fixture crash"); } });
      await expect(x.planner.cancel(connection, revision)).rejects.toThrow("fixture crash");
      x.setWriter(x.enrolment.ports.writer);
      const waiting = await x.fence.read();
      expect(waiting).toMatchObject({ phase: "stable", mode: "kernel_primary", release: { change: { workspaceId: "moved" } } });
      await expect(x.planner.plan(connection, waiting.revision, x.plan(), x.barrier)).rejects.toMatchObject({ reason: "fence_changed" });
      [next, revision] = [x.open().planner, waiting.revision];
    }
    const stable = await next.cancel(connection, revision);
    expect(stable).toMatchObject({ phase: "stable", mode: "kernel_primary", revisions: { placement: 2 }, binding: { operatorId } });
    expect(stable).not.toHaveProperty("release");
    // The row stays protected, and its binding still notices every other change.
    expect(x.enrolment.row()).toMatchObject({ primaryFence: true, workspaceId, placementRevision: moved ? 5 : 4, modeRevision: moved ? 8 : 7 });
    await expect(next.cancel(connection, stable.revision)).resolves.toEqual(stable);
    const plan = { ...x.plan(), operationId: "second-hand-back" };
    await expect(next.plan(connection, stable.revision, plan, x.barrier)).resolves.toMatchObject({ phase: "blocking" });
    x.enrolment.edit(row => { row.modeRevision++; });
    await expect(x.fence.read()).rejects.toMatchObject({ reason: "fence_changed" });
  });

  describe("after `swarm adopt` or a downgrade without a plan", () => {
    const requests = (x: Awaited<ReturnType<typeof fixture>>) => x.peer.received.flatMap(item => item.frames).map(frame => frame.method);

    it.each([[false, "begun"], [true, "begun"], [true, "settling"], [false, "blocking"]] as const)(
      "cancels what never committed (hand-back: %s, after %s)", async (primary, until) => {
        const x = await fixture(primary);
        const { connection, record } = await x.advance(until);
        // The Operator that began has the ordinary ways.
        await expect(x.planner.takeOver(connection, record.revision)).rejects.toMatchObject({ reason: "fence_changed" });
        await x.adopt();
        const adopter = await x.connect();
        const { fence, planner } = x.open();
        await expect(planner.recover(adopter)).resolves.toEqual({ state: "blocked", reason: "foreign_operator" });
        await expect(planner.takeOver(adopter, record.revision)).resolves.toMatchObject({ phase: "stable", mode: primary ? "kernel_primary" : "shadow" });
        if (primary) await expect(fence.read()).resolves.toMatchObject({ binding: { operatorId: adopterId } });
        expect(x.enrolment.row().primaryFence).toBe(primary || undefined);
        expect(requests(x).filter(method => /abort|commit$/.test(method))).toEqual([]);
      });

    it.each([[false, "lost"], [true, "lost"], [false, "saved"], [true, "saved"]] as const)(
      "finishes a switch that committed (hand-back: %s, commit reply %s)", async (primary, reply) => {
        const x = await fixture(primary);
        const { connection, record } = await x.advance(reply === "lost" ? "settling" : "reconciling");
        if (reply === "lost") {
          x.lose("swarm.mode.commit", true);
          await expect(x.planner.commit(connection, record.revision, x.commitParams)).rejects.toMatchObject({ code: "protocol_error" });
        }
        await x.adopt();
        const adopter = await x.connect();
        const { fence, planner } = x.open();
        const next = await planner.takeOver(adopter, (await fence.read()).revision);
        expect(next).toMatchObject({ phase: "reconciling", binding: { operatorId: adopterId },
          receipt: { adopted: true, result: { mode_revision: x.state.record.mode_revision } } });
        await expect(planner.recover(adopter)).resolves.toEqual({ state: "reconciling", record: next });
        await expect(planner.finish(adopter, next.revision, verified)).resolves.toMatchObject({ phase: "stable", mode: primary ? "shadow" : "kernel_primary" });
        expect(x.enrolment.ports.mirror.apply).toHaveBeenCalledTimes(primary ? 1 : 0);
        expect(requests(x).filter(method => method === "swarm.mode.commit")).toHaveLength(1);
      });

    it.each(["stable", "adopted", "settling"] as const)("reconciles a downgrade that the plugin did not plan: %s", async phase => {
      const x = await fixture(true);
      if (phase === "settling") await x.advance("settling");
      if (phase !== "stable") await x.adopt();
      x.downgrade();
      const connection = await x.connect();
      const { fence, planner } = x.open();
      const { revision } = await fence.read();
      // A crash after the consume repeats the same one.
      x.lose("swarm.handback.consume", true);
      await expect(planner.takeOver(connection, revision)).rejects.toMatchObject({ code: "protocol_error" });
      const retry = await x.connect();
      const next = await planner.takeOver(retry, revision);
      expect(next).toMatchObject({ phase: "reconciling", mode: "kernel_primary", plan: { operationId: "terminal-downgrade", target: "shadow", policyDigest: digest },
        receipt: { offline: { handbackId } } });
      await expect(planner.finish(retry, next.revision, verified)).resolves.toMatchObject({ phase: "stable", mode: "shadow", revisions: { mode: 2 } });
      const [, , record, policyDigest] = x.enrolment.ports.mirror.apply.mock.calls[0] as unknown as [unknown, unknown, HandbackRecord, string];
      expect([record.handback.header.handback_id, record.consumed?.consumer_operation_id.startsWith("handback:"), policyDigest]).toEqual([handbackId, true, digest]);
      expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
    });

    it("takes over nothing while this process may still change a session", async () => {
      const x = await fixture(true);
      x.downgrade();
      const before = await snapshot(x.fence);
      const planner = new PrimaryTransition(x.fence, new EffectGate(), () => false, x.enrolment.ports);
      await expect(planner.takeOver(await x.connect(), (await x.fence.read()).revision)).rejects.toMatchObject({ reason: "fence_changed" });
      expect(await snapshot(x.fence)).toEqual(before);
      expect(requests(x)).not.toContain("swarm.handback.consume");
    });

    it.each(["lost", "saved"] as const)("reconciles a downgrade after a cutover that this host never finished (commit reply %s)", async reply => {
      const x = await fixture(false, {}, [{ member_id: "helper", driver_id: "drv_" + suffix, binding: { kind: "paseo", agent_id: "agent-helper" } }]);
      x.importMember("helper");
      const { connection, record } = await x.advance(reply === "lost" ? "settling" : "reconciling");
      if (reply === "lost") {
        x.lose("swarm.mode.commit", true);
        await expect(x.planner.commit(connection, record.revision, x.commitParams)).rejects.toMatchObject({ code: "protocol_error" });
      }
      await x.adopt();
      x.downgrade();
      const adopter = await x.connect();
      const { fence, planner } = x.open();
      const next = await planner.takeOver(adopter, (await fence.read()).revision);
      expect(next).toMatchObject({ phase: "reconciling", mode: "kernel_primary", plan: { target: "shadow", expected: { mode: 1 } } });
      // The mirror decides about `helper` from this list.
      await expect(generatedSessions(fence)).resolves.toEqual([{ memberId: "helper", agentId: "agent-helper", generation: 2 }]);
      await expect(planner.finish(adopter, next.revision, verified)).resolves.toMatchObject({ phase: "stable", mode: "shadow", revisions: { mode: 2 } });
    });

    it("continues a consumed downgrade for the next Operator without reading it again", async () => {
      const x = await fixture(true);
      x.downgrade();
      const { revision } = await x.planner.takeOver(await x.connect(), (await x.fence.read()).revision);
      await x.adopt();
      const adopter = await x.connect();
      const next = await x.planner.takeOver(adopter, revision);
      expect(next).toMatchObject({ phase: "reconciling", binding: { operatorId: adopterId }, receipt: { offline: { handbackId } } });
      expect(requests(x).filter(method => method === "swarm.handback.consume")).toHaveLength(1);
      await expect(x.planner.finish(adopter, next.revision, verified)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    });

    it.each<[string, string, (x: Awaited<ReturnType<typeof fixture>>) => unknown]>([
      ["a transition of the new Operator is open", "transition_changed", x => {
        x.state.record.transition = { transition_id: other(transitionId), operation_id: "next", from: "kernel", to: "native", phase: "draining_out",
          started_at_ms: 1, drain_deadline_ms: 2 };
      }],
      ["a later switch followed", "transition_changed", x => { x.downgrade(); x.state.record.mode_revision++; }],
      ["the kernel names no record", "transition_changed", x => { x.downgrade(); delete x.state.last_handback; }],
      ["the record is an online hand-back", "handback_mismatch", x => x.downgrade(header => { header.offline = false; header.transition_id = transitionId; })],
      ["the record starts from another revision", "handback_mismatch", x => x.downgrade(header => { header.revisions.mode_revision.before--; })],
      ["something else consumed the record", "handback_already_consumed", x => x.downgrade(header => {
        header.consumed = { consumer_operation_id: "somebody-else", consumed_at_ms: 1 }; })],
    ])("stays closed when %s", async (_label, reason, change) => {
      const x = await fixture(true);
      await x.adopt();
      change(x);
      const before = await snapshot(x.fence);
      await expect(x.planner.takeOver(await x.connect(), (await x.fence.read()).revision)).rejects.toMatchObject({ reason });
      expect(await snapshot(x.fence)).toEqual(before);
      expect(requests(x)).not.toContain("swarm.handback.consume");
      expect(x.enrolment.row().primaryFence).toBe(true);
    });
  });

  it("resumes an unanswered drain commit only for the same transition, policy and floors", async () => {
    const x = await fixture(true);
    const { connection, record } = await x.advance("settling");
    x.lose("swarm.mode.commit", false);
    await expect(x.planner.commit(connection, record.revision, x.commitParams)).rejects.toMatchObject({ code: "protocol_error" });
    const next = await x.connect();
    const recover = () => x.open().planner.recover(next);
    const { record: authority } = x.state;
    authority.driver_epoch++;
    authority.worker_generation++;
    x.state.policy_revision++;
    x.state.lineage_revision++;
    await expect(recover()).resolves.toEqual({ state: "resume", operationId });

    const conflict = { state: "blocked", reason: "conflict" };
    for (const [field, value] of [["driver_epoch", 3], ["worker_generation", 1], ["mode_revision", 2], ["placement_revision", 2]] as const) {
      const saved = authority[field];
      authority[field] = value;
      await expect(recover(), field).resolves.toEqual(conflict);
      authority[field] = saved;
    }
    const open = authority.transition!;
    authority.transition = { ...open, transition_id: "trn_" + suffix.slice(0, -1) + "1" };
    await expect(recover()).resolves.toEqual(conflict);
    authority.transition = open;
    x.changeDefinition();
    await expect(recover()).resolves.toEqual(conflict);
  });

  it("recovers a drain across Stop All, before and after its commit lands", async () => {
    const x = await fixture(true);
    const { connection, record } = await x.advance("settling");
    const params = x.commitParams;
    x.lose("swarm.mode.commit", false);
    await expect(x.planner.commit(connection, record.revision, params)).rejects.toMatchObject({ code: "protocol_error" });
    x.stopAll();
    const second = await x.connect();
    await expect(x.open().planner.recover(second)).resolves.toEqual({ state: "resume", operationId });

    x.lose("swarm.mode.commit", true);
    await expect(x.open().planner.commit(second, record.revision + 1, params)).rejects.toMatchObject({ code: "protocol_error" });
    const third = await x.connect();
    const { planner } = x.open();
    const recovered = await planner.recover(third);
    if (recovered.state !== "reconciling") throw new Error(`The landed commit was not recovered: ${recovered.state}.`);
    await expect(planner.finish(third, recovered.record.revision, verified)).resolves.toMatchObject({
      phase: "stable", mode: "shadow", revisions: { policy: 4, lineage: 3 },
    });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  });

  describe("a member that ended between the commit of a switch to the kernel and its finish", () => {
    /** The commit has landed. Either its reply was lost, or the host saved it before the member ended. */
    async function committed(reply: "lost" | "saved") {
      const x = await fixture();
      const { connection, record } = await x.advance(reply === "lost" ? "settling" : "reconciling");
      if (reply === "lost") {
        x.lose("swarm.mode.commit", true);
        await expect(x.planner.commit(connection, record.revision, x.commitParams)).rejects.toMatchObject({ code: "protocol_error" });
      }
      return x;
    }
    const causes = { "Stop All": x => x.stopAll(), "a member that nobody bound": x => { x.state.lineage_revision++; } } satisfies
      Record<string, (x: Awaited<ReturnType<typeof fixture>>) => void>;

    it.each((["lost", "saved"] as const).flatMap(reply => (Object.keys(causes) as (keyof typeof causes)[]).map(cause => [cause, reply] as const)))(
      "does not close the Swarm: %s, commit reply %s", async (cause, reply) => {
        const x = await committed(reply);
        causes[cause](x);
        const connection = await x.connect();
        const { planner } = x.open();
        const recovered = await planner.recover(connection);
        if (recovered.state !== "reconciling") throw new Error(`The switch was not recovered: ${JSON.stringify(recovered)}.`);
        const { policy_revision: policy, lineage_revision: lineage } = x.state;
        await expect(planner.finish(connection, recovered.record.revision, verified)).resolves.toMatchObject({
          phase: "stable", mode: "kernel_primary", revisions: { policy, lineage } });
      });

    it.each(["lost", "saved"] as const)("does not close the Swarm after `swarm adopt` either, commit reply %s", async reply => {
      const x = await committed(reply);
      x.stopAll();
      await x.adopt();
      const adopter = await x.connect();
      const { fence, planner } = x.open();
      const next = await planner.takeOver(adopter, (await fence.read()).revision);
      x.stopAll();
      await expect(planner.recover(adopter)).resolves.toEqual({ state: "reconciling", record: next });
      await expect(planner.finish(adopter, next.revision, verified)).resolves.toMatchObject({ phase: "stable", mode: "kernel_primary" });
    });

    it.each(["lost", "saved"] as const)("refuses a take-over after another policy, commit reply %s", async reply => {
      const x = await committed(reply);
      x.stopAll();
      x.changeDefinition();
      await x.adopt();
      const { fence, planner } = x.open();
      const before = await fence.read();
      await expect(planner.takeOver(await x.connect(), before.revision)).rejects.toMatchObject({ reason: "policy_changed" });
      await expect(fence.read()).resolves.toEqual(before);
    });

    it.each(["lost", "saved"] as const)("refuses another policy with its own reason, commit reply %s", async reply => {
      const x = await committed(reply);
      x.stopAll();
      x.changeDefinition();
      const connection = await x.connect();
      const { fence, planner } = x.open();
      const before = await snapshot(fence);
      await expect(planner.recover(connection)).resolves.toEqual({ state: "blocked", reason: "policy_changed" });
      if (reply === "saved") {
        await expect(planner.finish(connection, (await fence.read()).revision, verified)).rejects.toMatchObject({ reason: "policy_changed" });
      }
      expect((await snapshot(fence)).filter(([name]) => name.endsWith(".checkpoint"))).toEqual(before.filter(([name]) => name.endsWith(".checkpoint")));
    });

    it("refuses when the definition of the switch is not saved here", async () => {
      const x = await committed("saved");
      x.stopAll();
      for (const name of await readdir(x.fence.directory)) if (name.startsWith("definition-copy-")) await rm(join(x.fence.directory, name));
      await expect(x.open().planner.recover(await x.connect())).resolves.toEqual({ state: "blocked", reason: "policy_changed" });
    });

    it("still refuses lower revisions and every other change", async () => {
      const x = await committed("saved");
      const { record } = x.state;
      const connection = await x.connect();
      const recover = () => x.open().planner.recover(connection);
      for (const [target, field, by] of [[x.state, "policy_revision", -1], [x.state, "lineage_revision", -1], [record, "mode_revision", 1],
        [record, "driver_epoch", 1], [record, "worker_generation", 1], [record, "placement_revision", 1]] as const) {
        const values = target as unknown as Record<string, number>;
        values[field] += by;
        await expect(recover(), field).resolves.toEqual({ state: "blocked", reason: "conflict" });
        values[field] -= by;
      }
      await expect(recover()).resolves.toMatchObject({ state: "reconciling" });
    });
  });

  it.each(["lost", "saved"] as const)("still refuses any movement after a hand-back has committed, reply %s", async reply => {
    const x = await fixture(true);
    const { connection, record } = await x.advance(reply === "lost" ? "settling" : "reconciling");
    if (reply === "lost") {
      x.lose("swarm.mode.commit", true);
      await expect(x.planner.commit(connection, record.revision, x.commitParams)).rejects.toMatchObject({ code: "protocol_error" });
    }
    const next = await x.connect();
    for (const field of ["policy_revision", "lineage_revision"] as const) {
      x.state[field]++;
      await expect(x.open().planner.recover(next), field).resolves.toEqual({ state: "blocked", reason: "conflict" });
      x.state[field]--;
    }
    await expect(x.open().planner.recover(next)).resolves.toMatchObject({ state: "reconciling" });
  });

  it.each(["stable", "blocking"] as const)("cancels from %s and corrects an unclaimed Workspace move in one write", async phase => {
    const x = await fixture();
    const connection = await x.connect();
    if (phase === "blocking") await x.advance("blocking");
    x.enrolment.saved.workspaceId = "moved";
    const record = await x.fence.read();
    if ("plan" in record) {
      await expect(x.planner.begin(connection, record.revision, x.begin(record.plan))).rejects.toMatchObject({ reason: "placement_changed" });
    } else {
      await expect(x.planner.plan(connection, record.revision, x.plan(), x.barrier)).rejects.toMatchObject({ reason: "placement_changed" });
    }
    await expect(x.planner.cancel(connection, record.revision)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).toMatchObject({ workspaceId: "moved", placementRevision: 5, modeRevision: 8, mode: "shadow" });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
    expect(x.peer.received.flatMap(item => item.frames).some(frame => frame.method === "swarm.mode.begin")).toBe(false);
  });

  it.each([
    ["another enrolment", "placement_claimed"], ["another live binding", "placement_claimed"],
    ["a changed definition", "placement_changed"], ["a failed read", "placement_unverified"],
  ] as const)("keeps the fence closed when a move conflicts with %s", async (conflict, reason) => {
    const x = await fixture();
    const { connection, record } = await x.advance("blocking");
    x.enrolment.saved.workspaceId = "moved";
    if (conflict === "another enrolment") {
      x.enrolment.editIndex(index => { index.enrolments.push({ ...enrolmentRow({ ...x.scope, swarmId: "swarm_1" + suffix.slice(1) }),
        key: "5c1f4f0a-0a52-4b27-9f2e-2f6a51a1d1a1", projectId: "other", workspaceId: "moved", primaryFence: undefined }); });
    }
    if (conflict === "another live binding") x.enrolment.saved.claimed = true;
    if (conflict === "a changed definition") x.enrolment.saved.definition = "other.yaml";
    if (conflict === "a failed read") x.enrolment.ports.placement.read.mockRejectedValue(new Error("fixture read failure"));
    await expect(x.planner.cancel(connection, record.revision)).rejects.toMatchObject({ reason });
    await expect(x.fence.read()).resolves.toEqual(record);
    expect(x.enrolment.row()).toMatchObject({ primaryFence: true, workspaceId: "workspace" });
  });

  it("refuses to cancel an open transition until its Operator aborts it", async () => {
    const x = await fixture();
    const { connection, record } = await x.advance("settling");
    await expect(x.planner.cancel(connection, record.revision)).rejects.toMatchObject({ reason: "transition_changed" });
    await x.planner.abort(connection, record.revision, "fixture cancelled");
    await x.planner.abort(connection, record.revision, "fixture cancelled");
    expect(x.peer.received[0]!.frames.filter(frame => frame.method === "swarm.mode.abort")).toHaveLength(1);
    await expect(x.planner.cancel(connection, record.revision)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).toMatchObject({ modeRevision: 8, placementRevision: 4 });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  });

  it("keeps the flag and writes nothing when an aborted hand-back stays kernel-primary", async () => {
    const x = await fixture(true);
    const { connection, record } = await x.advance("settling");
    await x.planner.abort(connection, record.revision, "fixture cancelled");
    const stable = await x.planner.cancel(connection, record.revision);
    expect(stable).toMatchObject({ phase: "stable", mode: "kernel_primary", binding: { key: x.enrolment.row().key } });
    expect(x.enrolment.row()).toMatchObject({ primaryFence: true, modeRevision: 7 });
    expect(x.enrolment.store.update).not.toHaveBeenCalled();
    // The saved binding now also protects the stable kernel-primary fence.
    x.enrolment.edit(row => { row.modeRevision++; });
    await expect(x.fence.read()).rejects.toMatchObject({ reason: "fence_changed" });
  });

  it("lets the Operator close the kernel transition after its row changes without reopening locally", async () => {
    const x = await fixture();
    const { connection, record } = await x.advance("settling");
    x.enrolment.edit(row => { row.modeRevision++; });
    const before = await snapshot(x.fence);
    await x.planner.abort(connection, record.revision, "fixture row change");
    expect(x.state.record.transition).toBeUndefined();
    await expect(x.planner.cancel(connection, record.revision)).rejects.toMatchObject({ reason: "fence_changed" });
    expect(await snapshot(x.fence)).toEqual(before);
    expect(x.enrolment.row().primaryFence).toBe(true);
  });

  const beginCount = (x: Awaited<ReturnType<typeof fixture>>) => x.peer.received.flatMap(item => item.frames).filter(frame => frame.method === "swarm.mode.begin").length;

  it("begins only after the quiet period, waits in full again after a restart, and can be cancelled meanwhile", async () => {
    const x = await fixture();
    const { clock } = x.enrolment;
    clock.step = 0;
    const { connection, record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    const begin = (planner: PrimaryTransition) => planner.begin(connection, record.revision, x.begin(record.plan));
    clock.now += nativeQuietMs - 1;
    const restarted = x.open().planner;
    for (const planner of [x.planner, restarted]) await expect(begin(planner)).rejects.toMatchObject({ reason: "quiet_period" });
    expect([x.planner.quietRemaining(), restarted.quietRemaining()]).toEqual([1, nativeQuietMs]);
    clock.now++;
    await expect(begin(restarted)).rejects.toMatchObject({ reason: "quiet_period" });
    expect(beginCount(x)).toBe(0);
    await expect(begin(x.planner)).resolves.toMatchObject({ transition_id: transitionId });

    const y = await fixture();
    y.enrolment.clock.step = 0;
    const waiting = await y.advance("blocking");
    await expect(y.planner.cancel(waiting.connection, waiting.record.revision)).resolves.toMatchObject({ phase: "stable" });
    expect(y.enrolment.row()).not.toHaveProperty("primaryFence");
    expect(beginCount(y)).toBe(0);
  });

  it.each([
    ["a pending update", { pending: true, matches: true }, "update_pending"],
    ["changed settings", { pending: false, matches: false }, "settings_changed"],
    ["sessions that cannot be read", undefined, "native_unverified"],
  ] as const)("does not begin with %s after the wait", async (_label, member, reason) => {
    const x = await fixture();
    const { connection, record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    if (member) x.enrolment.ports.native.read.mockResolvedValue([{ memberId: "lead", pending: false, matches: true }, { memberId: "coder", ...member }]);
    else x.enrolment.ports.native.read.mockRejectedValue(new Error("fixture read failure"));
    await expect(x.planner.begin(connection, record.revision, x.begin(record.plan))).rejects.toMatchObject({ reason,
      ...(member && { members: ["coder"], message: expect.stringContaining("coder") }) });
    expect(beginCount(x)).toBe(0);
    expect((await readdir(x.fence.directory)).filter(name => name.startsWith("begin-"))).toEqual([]);
    await expect(x.planner.cancel(connection, record.revision)).resolves.toMatchObject({ phase: "stable" });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  });

  it.each(switchRefusals.filter(reason => repeatedBy[reason] === "review"))("does not begin when the review under the lock finds %s", async reason => {
    const x = await fixture();
    const { connection, record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    x.enrolment.ports.review.mockResolvedValue([{ reason }, { reason: "comparison_differs", operations: ["spawn"] }]);
    await expect(x.planner.begin(connection, record.revision, x.begin(record.plan))).rejects.toMatchObject({ reason,
      reasons: [{ reason }, { reason: "comparison_differs" }], message: expect.stringContaining(reason) });
    expect(beginCount(x)).toBe(0);
    await expect(x.planner.cancel(connection, record.revision)).resolves.toMatchObject({ phase: "stable" });
  });

  it("reviews while nothing native can act, with the protected row", async () => {
    const x = await fixture();
    const { connection, record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    let held = false;
    x.enrolment.ports.native.exclusive = async (_row, work) => {
      held = true;
      try { return await work(); } finally { held = false; }
    };
    const seen: unknown[] = [];
    x.enrolment.ports.review.mockImplementation((async (_index: unknown, row: unknown) => { seen.push([held, (row as Enrolment).primaryFence]); return []; }) as never);
    await x.planner.begin(connection, record.revision, x.begin(record.plan));
    expect(seen).toEqual([[true, true]]);
  });

  it("retries an unanswered begin after a plugin restart without repeating the checks", async () => {
    const x = await fixture();
    const { record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    const params = x.begin(record.plan);
    x.lose("swarm.mode.begin", false);
    await expect(x.planner.begin(await x.connect(), record.revision, params)).rejects.toMatchObject({ code: "protocol_error" });
    // Only this retry can resolve the request that the kernel may hold, so a later change must not block it.
    x.enrolment.clock.step = 0;
    x.enrolment.ports.native.read.mockResolvedValue([{ memberId: "coder", pending: true, matches: false }]);
    await expect(x.open().planner.begin(await x.connect(), record.revision, params)).resolves.toMatchObject({ transition_id: transitionId });
  });

  it("continues a committed begin after the kernel and the plugin restarted, without the wait or the checks", async () => {
    const x = await fixture();
    const { record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    const params = x.begin(record.plan);
    x.lose("swarm.mode.begin", true);
    await expect(x.planner.begin(await x.connect(), record.revision, params)).rejects.toMatchObject({ code: "protocol_error" });
    await x.restart();
    const { planner, fence } = x.open();
    const connection = await x.connect();
    expect(await fence.mayHaveBegun(operationId, connection.session.instanceId)).toBe(false);
    x.enrolment.clock.step = 0;
    x.enrolment.ports.native.read.mockClear().mockResolvedValue([{ memberId: "coder", pending: true, matches: false }]);
    await expect(planner.begin(connection, record.revision, params)).resolves.toMatchObject({ transition_id: transitionId });
    expect(x.enrolment.ports.native.read).not.toHaveBeenCalled();
  });

  it("does not cancel an unanswered begin while the same kernel process may still hold it", async () => {
    const x = await fixture();
    const { record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    const connection = await x.connect();
    x.lose("swarm.mode.begin", false);
    await expect(x.planner.begin(connection, record.revision, x.begin(record.plan))).rejects.toMatchObject({ code: "protocol_error" });
    await expect(x.open().planner.cancel(await x.connect(), record.revision)).rejects.toMatchObject({ reason: "begin_unresolved" });
    expect(x.enrolment.row().primaryFence).toBe(true);
    await x.restart();
    await expect(x.open().planner.cancel(await x.connect(), record.revision)).resolves.toMatchObject({ phase: "stable" });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  });

  it("leaves a kernel restart as the only way to cancel an unanswered begin after its deadline", async () => {
    const x = await fixture();
    const { record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    const params = x.begin(record.plan);
    x.lose("swarm.mode.begin", false);
    await expect(x.planner.begin(await x.connect(), record.revision, params)).rejects.toMatchObject({ code: "protocol_error" });
    const clock = vi.spyOn(Date, "now").mockReturnValue(x.barrier.deadline + 1);
    onTestFinished(() => clock.mockRestore());
    const connection = await x.connect();
    const { planner } = x.open();
    await expect(planner.begin(connection, record.revision, params)).rejects.toMatchObject({ reason: "transition_changed" });
    await expect(planner.abort(connection, record.revision, "fixture deadline")).rejects.toMatchObject({ reason: "transition_changed" });
    await expect(planner.cancel(connection, record.revision)).rejects.toMatchObject({ reason: "begin_unresolved" });
    await x.restart();
    await expect(x.open().planner.cancel(await x.connect(), record.revision)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  });

  it.each(["cancel", "retry"] as const)("drops the attempt after a definite refusal and allows a %s in the same kernel process", async next => {
    const x = await fixture();
    const { connection, record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    const params = x.begin(record.plan);
    x.refuseOnce("swarm.mode.begin");
    await expect(x.planner.begin(connection, record.revision, params)).rejects.toMatchObject({ code: "conflict" });
    expect((await readdir(x.fence.directory)).filter(name => name.startsWith("begin-"))).toEqual([]);
    if (next === "cancel") {
      await expect(x.planner.cancel(connection, record.revision)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
      expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
    } else {
      await expect(x.planner.begin(connection, record.revision, params)).resolves.toMatchObject({ transition_id: transitionId });
    }
  });

  it("aborts and cancels a begin that committed without an answer", async () => {
    const x = await fixture();
    const { record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    x.lose("swarm.mode.begin", true);
    await expect(x.planner.begin(await x.connect(), record.revision, x.begin(record.plan))).rejects.toMatchObject({ code: "protocol_error" });
    const connection = await x.connect();
    const { planner } = x.open();
    await expect(planner.cancel(connection, record.revision)).rejects.toMatchObject({ reason: "transition_changed" });
    await planner.abort(connection, record.revision, "fixture lost reply");
    await expect(planner.cancel(connection, record.revision)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  });

  it("completes an online hand-back by its pinned row when the Workspace is missing", async () => {
    const x = await fixture(true);
    x.enrolment.ports.placement.read.mockRejectedValue(new Error("The Workspace is missing."));
    const { connection, record } = await x.advance("reconciling");
    await expect(x.open().planner.finish(connection, record.revision, verified)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.ports.placement.read).not.toHaveBeenCalled();
    expect(x.enrolment.row()).toMatchObject({ workspaceId: "workspace", placementRevision: 4, modeRevision: 8 });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  });

  it("pins the plugin definition digest, not the policy digest, before a hand-back writes anything", async () => {
    const x = await fixture(true);
    x.stopAll();
    const connection = await x.connect();
    const before = await snapshot(x.fence);
    for (const policyDigest of ["sha256:" + "c".repeat(64), "sha256:" + "d".repeat(64)]) {
      await expect(x.planner.plan(connection, 1, { ...x.plan(), policyDigest }, x.barrier)).rejects.toMatchObject({ reason: "authority_changed" });
    }
    expect(await snapshot(x.fence)).toEqual(before);
    await expect(x.planner.plan(connection, 1, x.plan(), x.barrier)).resolves.toMatchObject({ phase: "blocking" });
  });

  it.each([
    ["the page digest", page => { page.handback_digest = otherDigest; }],
    ["the header digest", ({ header }) => { header.handback_digest = otherDigest; }],
    ["the hand-back ID", ({ header }) => { header.handback_id = other(header.handback_id); }],
    ["the Swarm", ({ header }) => { header.swarm_id = other(header.swarm_id); }],
    ["the node", ({ header }) => { header.node_id = other(header.node_id); }],
    ["an offline record", ({ header }) => { header.offline = true; }],
    ["a missing transition", ({ header }) => { delete header.transition_id; }],
    ["an offline operation", ({ header }) => { header.operation_id = operationId; }],
    ["the mode before", ({ header }) => { header.revisions.mode_revision.before++; }],
    ["the mode after", ({ header }) => { header.revisions.mode_revision.after++; }],
    ["the placement before", ({ header }) => { header.revisions.placement_revision.before++; }],
    ["the placement after", ({ header }) => { header.revisions.placement_revision.after++; }],
    ["the policy before", ({ header }) => { header.revisions.policy_revision.before++; }],
    ["the policy after", ({ header }) => { header.revisions.policy_revision.after++; }],
    ["the lineage before", ({ header }) => { header.revisions.lineage_revision.before++; }],
    ["the lineage after", ({ header }) => { header.revisions.lineage_revision.after++; }],
    ["the Driver epoch before", ({ header }) => { header.revisions.driver_epoch.before++; }],
    ["the Driver epoch after", ({ header }) => { header.revisions.driver_epoch.after++; }],
  ] satisfies [string, (page: HandbackPage) => void][])("refuses an online hand-back record that differs in %s", async (_label, change) => {
    const x = await fixture(true);
    const { connection, record } = await x.advance("reconciling");
    const row = structuredClone(x.enrolment.row());
    const before = await snapshot(x.fence);
    x.readHandbackAs(change);
    await expect(x.planner.finish(connection, record.revision, verified)).rejects.toMatchObject({ reason: "handback_mismatch" });
    expect(await snapshot(x.fence)).toEqual(before);
    expect(x.enrolment.row()).toEqual(row);
    expect(x.enrolment.store.update).not.toHaveBeenCalled();
    // The unchanged record is accepted, so only this field caused the refusal.
    x.readHandbackAs();
    await expect(x.planner.finish(connection, record.revision, verified)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
  });

  it.each([
    ["before", false], ["after", false], ["before", true], ["after", true],
  ] as const)("finishes a cancelled cutover after a crash %s its release lands (Workspace moved: %s)", async (moment, moved) => {
    const x = await fixture();
    const { connection, record } = await x.advance("blocking");
    const { primaryFence: _flag, ...original } = structuredClone(x.enrolment.row());
    const released = { ...original, modeRevision: 8, ...(moved && { workspaceId: "moved", placementRevision: 5 }) };
    if (moved) x.enrolment.saved.workspaceId = "moved";
    x.setWriter({ async publish(...args) {
      if (moment === "after") await x.enrolment.ports.writer.publish(...args);
      throw new Error("fixture crash");
    } });
    await expect(x.planner.cancel(connection, record.revision)).rejects.toThrow("fixture crash");

    // The local fence is stable, but it stays closed for a new switch until the release is confirmed.
    const { fence, planner } = x.open();
    const interrupted = await fence.read();
    expect(interrupted).toMatchObject({ phase: "stable", mode: "shadow", revision: record.revision + 1, release: { modeRevision: 8 } });
    expect(x.enrolment.row()).toEqual(moment === "after" ? released : { ...original, primaryFence: true });
    await expect(planner.plan(connection, interrupted.revision, x.plan("kernel_primary", "next-switch"), x.barrier))
      .rejects.toMatchObject({ reason: "fence_changed" });

    x.setWriter(x.enrolment.ports.writer);
    x.enrolment.bump();
    await expect(planner.recover(connection)).resolves.toEqual({ state: "stable", record: interrupted });
    const stable = await planner.cancel(connection, interrupted.revision);
    expect(stable).toMatchObject({ phase: "stable", mode: "shadow", revision: interrupted.revision + 1 });
    expect(stable).not.toHaveProperty("release");
    expect(x.enrolment.row()).toEqual(released);
    expect(x.enrolment.store.update).toHaveBeenCalledOnce();
  });

  it("does not release a cancelled cutover over a row that changed after the crash", async () => {
    const x = await fixture();
    const { connection, record } = await x.advance("blocking");
    x.setWriter({ publish: async () => { throw new Error("fixture crash"); } });
    await expect(x.planner.cancel(connection, record.revision)).rejects.toThrow("fixture crash");
    x.setWriter(x.enrolment.ports.writer);
    x.enrolment.edit(row => { row.workspaceId = "elsewhere"; row.placementRevision++; });
    const row = structuredClone(x.enrolment.row());
    const before = await snapshot(x.fence);
    const { planner } = x.open();
    await expect(planner.cancel(connection, record.revision + 1)).rejects.toMatchObject({ reason: "fence_changed" });
    await expect(planner.recover(connection)).resolves.toEqual({ state: "blocked", reason: "fence_changed" });
    expect(x.enrolment.row()).toEqual(row);
    expect(await snapshot(x.fence)).toEqual(before);
    expect(x.enrolment.store.update).not.toHaveBeenCalled();
  });

  it.each([false, true])("refuses to settle an open transition after this Swarm's row changes (hand-back: %s)", async primary => {
    const x = await fixture(primary);
    const { connection, record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    const begun = await x.planner.begin(connection, record.revision, x.begin(record.plan));
    x.enrolment.edit(row => { row.modeRevision++; });
    const before = await snapshot(x.fence);
    const sent = x.peer.received[0]!.frames.length;
    await expect(primary ? x.planner.prepareHandback(connection, record.revision, digest)
      : x.planner.settleNative(connection, record.revision, begun, x.sample, [], x.native, () => true, digest))
      .rejects.toMatchObject({ reason: "fence_changed" });
    expect(await snapshot(x.fence)).toEqual(before);
    expect(x.peer.received[0]!.frames).toHaveLength(sent);
    expect(x.state.record.transition).toMatchObject({ transition_id: transitionId });
  });

  const begins = (x: Awaited<ReturnType<typeof fixture>>) =>
    x.peer.received.flatMap(item => item.frames).filter(frame => frame.method === "swarm.mode.begin");
  const attempts = async (x: Awaited<ReturnType<typeof fixture>>) =>
    (await readdir(x.fence.directory)).filter(name => name.startsWith("begin-"));

  it.each(["accepted", "refused"] as const)("sends a fresh begin after a kernel restart despite a stale attempt: %s", async outcome => {
    const x = await fixture();
    const { record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    const params = x.begin(record.plan);
    x.lose("swarm.mode.begin", false);
    await expect(x.planner.begin(await x.connect(), record.revision, params)).rejects.toMatchObject({ code: "protocol_error" });
    const stale = await attempts(x);
    expect(stale).toHaveLength(1);

    await x.restart();
    const connection = await x.connect();
    const { planner } = x.open();
    if (outcome === "refused") {
      x.refuseOnce("swarm.mode.begin");
      await expect(planner.begin(connection, record.revision, params)).rejects.toMatchObject({ code: "conflict" });
      // Only the new process's attempt is dropped. The stale one names a process that no longer runs.
      expect(await attempts(x)).toEqual(stale);
    } else {
      await expect(planner.begin(connection, record.revision, params)).resolves.toMatchObject({ transition_id: transitionId });
      expect(await attempts(x)).toHaveLength(2);
      await expect(planner.cancel(connection, record.revision)).rejects.toMatchObject({ reason: "transition_changed" });
      await planner.abort(connection, record.revision, "fixture cancelled");
    }
    expect(begins(x)).toHaveLength(2);
    await expect(planner.cancel(connection, record.revision)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
    expect(x.enrolment.row()).not.toHaveProperty("primaryFence");
  });

  it.each(["accepted", "refused"] as const)("retries the same begin from a new plugin process before the deadline: %s", async outcome => {
    const x = await fixture();
    const { record } = await x.advance("blocking");
    if (record.phase !== "blocking") throw new Error("The fixture did not block.");
    const params = x.begin(record.plan);
    x.lose("swarm.mode.begin", false);
    await expect(x.planner.begin(await x.connect(), record.revision, params)).rejects.toMatchObject({ code: "protocol_error" });

    const connection = await x.connect();
    const { planner } = x.open();
    if (outcome === "refused") {
      x.refuseOnce("swarm.mode.begin");
      await expect(planner.begin(connection, record.revision, params)).rejects.toMatchObject({ code: "conflict" });
      // A refused retry says nothing about the first request, which this kernel process may still hold.
      await expect(planner.cancel(connection, record.revision)).rejects.toMatchObject({ reason: "begin_unresolved" });
      expect(x.enrolment.row().primaryFence).toBe(true);
    } else {
      const begun = await planner.begin(connection, record.revision, params);
      await expect(planner.settleNative(connection, record.revision, begun, x.sample, [], x.native, () => true, digest))
        .resolves.toMatchObject({ phase: "settling" });
    }
    expect(await attempts(x)).toHaveLength(1);
    const [first, second, ...rest] = begins(x);
    expect(second?.params).toEqual(first?.params);
    expect(rest).toEqual([]);
  });
});
