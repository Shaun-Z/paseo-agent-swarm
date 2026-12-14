import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, readlink, rm, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KernelClient, type KernelV03Connection, type KernelV03Params, type KernelV03Result } from "../../server/kernel-client";
import { AttachmentManager, sessionBindingKey } from "../../server/primary/attachment";
import { finishEffectRelease } from "../../server/primary/effect-release";
import { EffectGate, type NativeClaim } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { initializeWorkerGenerations, WorkerGeneration } from "../../server/primary/generation";
import type { Intent } from "../../server/primary/intent-executor";
import { hasCompactedOperation, JournalRetention } from "../../server/primary/journal-retention";
import {
  PendingMarkerSettlement, readNativeTransitionManifest, readPendingNativeTransition, SettlementLane, settlementManifestDigest,
  type ExclusiveReleaseHost, type MarkerApproval, type NativeSettlementAdapter, type SettlementClock, type SettlementItem,
} from "../../server/primary/settlement";
import { ApprovalStore } from "../../server/shadow/approvals";
import type { ControlSnapshot } from "../../server/shadow/control-store";
import { privateWrite, syncDirectory } from "../../server/shadow/private-files";
import { shadowPaths } from "../../server/shadow/paths";
import { enrolmentRow, operatorId } from "./enrolment-fixture";
import { deliveryId, fakeKernel, nodeId, signedHello, suffix, swarmId, token } from "../kernel-client/fake-kernel";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, unlink: vi.fn(fs.unlink) };
});
vi.mock("../../server/shadow/private-files", async importOriginal => {
  const fs = await importOriginal<typeof import("../../server/shadow/private-files")>();
  return { ...fs, privateWrite: vi.fn(fs.privateWrite), syncDirectory: vi.fn(fs.syncDirectory) };
});

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const digest = "sha256:" + "a".repeat(64);
const installation = "88be64d9-e186-452b-a00f-983638e3c88e";
const transitionId = "trn_" + suffix;
const intentId = "int_" + suffix;
const rootPaths: string[] = [];
const row = enrolmentRow({ installation, projectRef: "project", swarmId, nodeId });
const control = (): ControlSnapshot => ({
  state: "ready", index: { format: 1, revision: 1, installation, changedAt: 0, operationId: installation, action: "fixture", enrolments: [row] },
});
const barrier = { closedAt: 1000, deadline: 120_000 };
const revisions = { control: 1, mode: 1, driver: 0, worker: 0, placement: 2, policy: 1, lineage: 0 };
const expectedSession = { session_id: "sess_" + suffix, epoch: 1 };
afterEach(async () => {
  vi.mocked(unlink).mockReset();
  vi.mocked(syncDirectory).mockReset();
  vi.mocked(privateWrite).mockReset();
  for (const path of rootPaths.splice(0)) await rm(path, { recursive: true, force: true });
});

function clockFixture() {
  let sample = { boot: "boot-1", wallMs: barrier.closedAt, monotonicMs: 100 };
  const sleepers = new Set<{ end: number; wake(): void }>();
  const clock: SettlementClock = {
    sample: () => ({ ...sample }),
    wait(ms, signal) {
      return new Promise(resolve => {
        const watcher = { end: sample.monotonicMs + ms, wake: () => {
          sleepers.delete(watcher);
          signal.removeEventListener("abort", watcher.wake);
          resolve();
        } };
        sleepers.add(watcher);
        signal.addEventListener("abort", watcher.wake, { once: true });
      });
    },
  };
  return {
    clock,
    set(next: Partial<typeof sample>) {
      sample = { ...sample, ...next };
      for (const watcher of sleepers) if (watcher.end <= sample.monotonicMs) watcher.wake();
    },
  };
}

function item(item_ref: string, state: SettlementItem["state"], details: Partial<SettlementItem> = {}): SettlementItem {
  return {
    item_ref, state, originalId: `original-${item_ref}`, requestKey: `key-${item_ref}`, workspaceRef: "workspace-a", sourceRevision: 1,
    kind: state === "pending_proposal" ? "spawn_proposal" : state === "reserved" ? "session_reservation" : "message",
    ...(state === "queued" && { evidence: "frozen-unattempted" }),
    ...details,
  };
}

type ManifestPage = KernelV03Result<"swarm.mode.manifest">;

async function fixture(primary = false, manifestPages: readonly (ManifestPage | "stale_cursor" | "abort")[] = [], overrides: {
  transition?: NonNullable<KernelV03Result<"swarm.mode.get">["record"]["transition"]>;
  lookup?: KernelV03Result<"operation.lookup">;
  deliveryLeaseTtlMs?: number;
  authority?: "native" | "kernel";
  modeRevision?: number;
  initialMode?: "shadow" | "kernel_primary";
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "primary-settlement-"));
  rootPaths.push(root);
  const clock = clockFixture();
  const submitted = new Map<string, SettleItem>();
  const settleRequests: KernelV03Params<"swarm.mode.settle">[] = [];
  const manifestRequests: KernelV03Params<"swarm.mode.manifest">[] = [];
  const lookupRequests: KernelV03Params<"operation.lookup">[] = [];
  const operationProof = new Map<string, string>();
  type SettleItem = KernelV03Params<"swarm.mode.settle">["items"][number];
  let loseSettle = false;
  let generation = 0, driverEpoch = 0, leaseEpoch = 0;
  const lifecycle: Intent = {
    intent_id: intentId, swarm_id: swarmId, kind: "archive", origin: "terminate", state: "dispatching", replay_key: "original-intent",
    lease_epoch: 1, outcome_unknown: false, issued_at_ms: 1, expires_at_ms: 120_000,
  };
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(request, connection) {
      const hello = request.params as Parameters<typeof signedHello>[0];
      connection.reply({ id: request.id, result: signedHello(hello, { version: "0.3", capabilities: [...hello.capabilities] }) });
    },
    request(request, connection) {
      const respond = (result: object) => connection.reply({ id: request.id, result });
      if (request.method === "swarm.mode.get") return respond({ record: {
        authority: overrides.authority ?? (primary ? "kernel" : "native"), native_mode: "shadow",
        mode_revision: overrides.modeRevision ?? 1, driver_epoch: driverEpoch,
        worker_generation: generation, placement_revision: 2,
        ...(!primary && { transition: { transition_id: transitionId, operation_id: "switch-operation",
          from: "native", to: "kernel", phase: "fencing_in", started_at_ms: 1000, drain_deadline_ms: 90_000 } }),
        ...(overrides.transition && { transition: overrides.transition }),
      }, policy_revision: 1, lineage_revision: 0 });
      if (request.method === "swarm.mode.manifest") {
        const page = manifestPages[manifestRequests.length];
        manifestRequests.push(request.params as KernelV03Params<"swarm.mode.manifest">);
        if (page === "abort") return connection.socket.destroy();
        if (page === "stale_cursor") return connection.reply({ id: request.id, error: {
          code: "invalid_params", message: "cursor is not valid for these params",
        } });
        if (!page) return connection.reply({ id: request.id, error: {
          code: "conflict", message: "Transition closed", data: { reason: "transition_closed" },
        } });
        return respond(page);
      }
      if (request.method === "swarm.mode.settle") {
        const params = request.params as KernelV03Params<"swarm.mode.settle">;
        settleRequests.push(params);
        let recorded = 0, duplicates = 0;
        for (const incoming of params.items) {
          const previous = submitted.get(incoming.item_ref);
          if (previous) {
            if (previous.kind !== incoming.kind || previous.disposition !== incoming.disposition) {
              return connection.reply({ id: request.id, error: {
                code: "conflict", message: "Conflict", data: { reason: "operation_conflict" },
              } });
            }
            duplicates++;
          } else {
            submitted.set(incoming.item_ref, incoming);
            recorded++;
          }
        }
        if (loseSettle) { loseSettle = false; connection.socket.destroy(); return; }
        return respond({ recorded, duplicates, total: submitted.size });
      }
      if (request.method === "driver.attach") {
        generation = Number(request.params.worker_generation);
        return respond({ driver_epoch: ++driverEpoch, mode_revision: 1 });
      }
      if (request.method === "driver.lease") return respond({ leases: [{
        delivery_id: deliveryId, lease_epoch: ++leaseEpoch, lease_ttl_ms: overrides.deliveryLeaseTtlMs ?? 10_000,
        message: { message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq: 1 }, summary: "fixture",
          body: "fixture", from_member_id: "sender", to_member_id: "recipient", thread_id: "thread", admitted_at_ms: 1,
          delivery: { delivery_id: deliveryId, outcome_unknown: overrides.deliveryLeaseTtlMs !== undefined && leaseEpoch >= 3,
            state: "dispatching", expires_at_ms: overrides.deliveryLeaseTtlMs === undefined ? 9000 : 600_000 } },
        recipient: { member_id: "recipient", session: expectedSession, binding: { kind: "paseo", agent_id: "native-target" } },
      }] });
      if (request.method === "driver.intents") return respond({ intents: [lifecycle] });
      if (request.method === "intent.list") return respond({ intents: [lifecycle], as_of: {
        mode_revision: 1, policy_revision: 1, lineage_revision: 0, placement_revision: 2, driver_epoch: driverEpoch, read_at_ms: 1,
      } });
      if (request.method === "operation.lookup") {
        const params = request.params as KernelV03Params<"operation.lookup">;
        lookupRequests.push(params);
        if (overrides.lookup) return respond(overrides.lookup);
        const params_digest = operationProof.get(params.operation_id);
        return respond(params_digest ? { status: "committed", params_digest, result: {} } : { status: "absent" });
      }
      throw new Error(`Unexpected request ${request.method}`);
    },
  });
  let snapshot = control();
  const fence = new FenceStore(root, { installation, swarmId, nodeId, projectRef: "project", kernelHome: peer.home },
    () => snapshot, () => 1000);
  await fence.initialize(overrides.initialMode ?? (primary ? "kernel_primary" : "shadow"), revisions);
  if (!primary) {
    await fence.advance(1, { phase: "requested", operatorId, plan: {
      target: "kernel_primary", operationId: "switch-operation", paramsDigest: digest, approvalExpiresAt: 120_000,
      expected: revisions, policyDigest: digest, lineageDigest: digest, differencesDigest: digest,
    } });
    await fence.advance(2, { phase: "blocking", barrier });
  }
  let worker: WorkerGeneration | undefined;
  if (primary) {
    await initializeWorkerGenerations(root, installation);
    worker = await WorkerGeneration.start(root, control());
  }
  const gate = new EffectGate(() => clock.clock.sample().wallMs, worker);
  const lane = () => new SettlementLane(fence, transitionId, gate, clock.clock);
  const operator = peer.client({ versions: ["0.3"], role: "operator" });
  const driver = peer.client({ versions: ["0.3"] });
  const connection = await operator.openV03();

  async function freeze(items: SettlementItem[], settlementLane = lane()) {
    await settlementLane.freeze(connection, {
      transition_id: transitionId, phase: "fencing_in", drain_deadline_ms: 90_000, manifest_digest: settlementManifestDigest(items),
      manifest_count: items.length, driver_epoch: 0,
    }, clock.clock.sample(), items);
    return settlementLane;
  }

  async function attach() {
    if (!worker) throw new Error("Fixture has no primary worker.");
    return new AttachmentManager(worker, nodeId, () => driver.openV03(), undefined, () => clock.clock.sample().wallMs).attach(swarmId, 1);
  }

  return { root, connection, operator, driver, fence, gate, lane, freeze, attach, submitted, settleRequests, manifestRequests, lookupRequests, operationProof, lifecycle,
    clock, loseReply() { loseSettle = true; },
    changeControl(patch: Partial<typeof row>) {
      if (snapshot.state !== "ready") throw new Error("Fixture control unavailable.");
      snapshot = { state: "ready", index: { ...snapshot.index, revision: snapshot.index.revision + 1,
        enrolments: [{ ...snapshot.index.enrolments[0]!, ...patch }] } };
    } };
}

function adapter() {
  return {
    lookup: vi.fn<NativeSettlementAdapter["lookup"]>(async () => ({ state: "unknown" })),
    execute: vi.fn<NativeSettlementAdapter["execute"]>(async () => ({ state: "accepted", evidence: "received-native" })),
  };
}

const fenced = () => true;
const unattempted = { state: "not_attempted", evidence: "durable-native-no-attempt" } as const;

// Private records really fsync; the clock budget is fully controlled by the tests.
describe("kernel frozen manifest read", { timeout: 15_000 }, () => {
  const message = { item_ref: deliveryId, kind: "message", state_at_begin: "queued", state: "handed_off",
    outcome_unknown_at_begin: false, outcome_unknown: false } as const;
  const intent = { item_ref: intentId, kind: "intent", state_at_begin: "dispatching", state: "uncertain",
    outcome_unknown_at_begin: false, outcome_unknown: true } as const;
  const begin = {
    transition_id: transitionId, phase: "draining_out", drain_deadline_ms: 90_000, driver_epoch: 1,
    manifest_count: 2, manifest_digest: settlementManifestDigest([message, intent]),
  } as const;
  const page: ManifestPage = {
    transition_id: transitionId, to: "native", phase: "draining_out",
    manifest_count: begin.manifest_count, manifest_digest: begin.manifest_digest, items: [message],
    next_cursor: "second", as_of: {
      mode_revision: 1, policy_revision: 1, lineage_revision: 0, placement_revision: 2, driver_epoch: 1, read_at_ms: 1000,
    },
  };
  const { next_cursor: _cursor, ...pageBase } = page;
  const lastPage: ManifestPage = { ...pageBase, items: [intent], as_of: { ...page.as_of, policy_revision: 2 } };

  it("follows opaque cursors and verifies identities even if current state revisions advance", async () => {
    const x = await fixture(true, [page, lastPage]);
    await expect(readNativeTransitionManifest(x.fence, x.connection, begin)).resolves.toEqual([message, intent]);
    expect(x.manifestRequests).toEqual([
      { swarm_id: swarmId, transition_id: transitionId },
      { swarm_id: swarmId, transition_id: transitionId, cursor: "second" },
    ]);
  });

  it("accepts a complete empty frozen manifest", async () => {
    const empty = { ...begin, manifest_count: 0, manifest_digest: settlementManifestDigest([]) };
    const x = await fixture(true, [{ ...pageBase, manifest_count: 0, manifest_digest: empty.manifest_digest, items: [] }]);
    await expect(readNativeTransitionManifest(x.fence, x.connection, empty)).resolves.toEqual([]);
  });

  it.each([
    ["missing last row", [page, { ...lastPage, items: [] }]],
    ["different item with same count", [page, { ...lastPage, items: [{ ...intent, item_ref: "other-intent" }] }]],
    ["repeated item", [page, { ...lastPage, items: [message] }]],
    ["changed begin digest", [page, { ...lastPage, manifest_digest: digest }]],
    ["wrong direction", [{ ...pageBase, to: "kernel", phase: "fencing_in", items: [], recorded: 0 }]],
    ["empty page with another cursor", [{ ...page, items: [] }]],
    ["repeated cursor", [page, { ...lastPage, next_cursor: "second" }]],
  ] satisfies [string, ManifestPage[]][])("refuses %s", async (_label, pages) => {
    const x = await fixture(true, pages);
    await expect(readNativeTransitionManifest(x.fence, x.connection, begin)).rejects.toMatchObject({ reason: "manifest_mismatch" });
  });

  it("discards partial pages and restarts cursorless once on a stale cursor", async () => {
    const freshMessage = { ...message, state: "failed" as const };
    const x = await fixture(true, [page, "stale_cursor", { ...page, next_cursor: "fresh", items: [freshMessage] }, lastPage]);
    await expect(readNativeTransitionManifest(x.fence, x.connection, begin)).resolves.toEqual([freshMessage, intent]);
    expect(x.manifestRequests.map(params => params.cursor)).toEqual([undefined, "second", undefined, "fresh"]);
  });

  it.each([
    ["cursorless refusal", ["stale_cursor"]],
    ["second stale cursor", [page, "stale_cursor", page, "stale_cursor"]],
  ] satisfies [string, (ManifestPage | "stale_cursor")[]][])("surfaces the %s", async (_label, pages) => {
    const x = await fixture(true, pages);
    await expect(readNativeTransitionManifest(x.fence, x.connection, begin)).rejects.toMatchObject({ code: "invalid_params" });
    expect(x.manifestRequests).toHaveLength(pages.length);
  });

  const otherTransition = "trn_" + suffix.slice(0, -1) + "1";
  const draining: NonNullable<KernelV03Result<"swarm.mode.get">["record"]["transition"]> = {
    transition_id: transitionId, operation_id: "switch-operation", from: "kernel", to: "native",
    phase: "draining_out", started_at_ms: 1000, drain_deadline_ms: begin.drain_deadline_ms,
  };
  const committed = (reply: Record<string, unknown> = begin) =>
    ({ status: "committed", params_digest: digest, result: reply } as const);

  async function pendingFixture(pages: Parameters<typeof fixture>[1] = [page, lastPage], overrides: Parameters<typeof fixture>[2] = {}) {
    return fixture(true, pages, { transition: draining, lookup: committed(), ...overrides });
  }

  async function requestCutover(fence: FenceStore, target: "shadow" | "kernel_primary" = "shadow") {
    return fence.advance(1, { phase: "requested", operatorId, plan: {
      target, operationId: "switch-operation", paramsDigest: digest, approvalExpiresAt: 120_000,
      expected: revisions, policyDigest: digest, lineageDigest: digest, differencesDigest: digest,
    } });
  }

  async function settleCutover(fence: FenceStore, target: "shadow" | "kernel_primary" = "shadow") {
    await requestCutover(fence, target);
    await fence.advance(2, { phase: "blocking", barrier });
    return fence.advance(3, { phase: "settling", settlement: {
      manifestDigest: begin.manifest_digest, quiescenceProof: digest, dispositions: [],
    } });
  }

  async function expectRefusal(x: Awaited<ReturnType<typeof fixture>>, revision: number, refusal: Record<string, string>,
    expectedLookups: number, expectedPages: number) {
    const checkpoint = join(x.fence.directory, "current.json");
    const before = await readFile(checkpoint);
    await expect(readPendingNativeTransition(x.fence, x.connection, revision)).rejects.toMatchObject(refusal);
    expect(x.lookupRequests).toEqual(Array.from({ length: expectedLookups }, () =>
      ({ method: "swarm.mode.begin", operation_id: "switch-operation" })));
    expect(x.manifestRequests).toHaveLength(expectedPages);
    expect(await readFile(checkpoint)).toEqual(before);
    await expect(x.gate.pending(x.fence)).resolves.toBeUndefined();
  }

  it.each(["stale revision", "stable", "requested", "cancelled preflight", "blocking", "native mode", "kernel target"] as const)(
    "refuses a pending native transition at the local fence: %s", async failure => {
      const x = await pendingFixture([], failure === "native mode" ? { initialMode: "shadow" } : {});
      if (failure === "requested" || failure === "cancelled preflight" || failure === "blocking") await requestCutover(x.fence);
      if (failure === "cancelled preflight") await x.fence.advance(2, { phase: "cancel_preflight", operatorId });
      if (failure === "blocking") await x.fence.advance(2, { phase: "blocking", barrier });
      if (failure === "stale revision" || failure === "native mode" || failure === "kernel target") {
        await settleCutover(x.fence, failure === "native mode" ? "kernel_primary" : "shadow");
      }
      const local = await x.fence.read();
      if (failure === "kernel target") {
        // A same-mode target cannot be created through FenceStore.advance.
        if (local.phase !== "settling") throw new Error("The fixture fence has not settled.");
        vi.spyOn(x.fence, "read").mockResolvedValueOnce({ ...local, plan: { ...local.plan, target: "kernel_primary" } });
      }
      await expectRefusal(x, local.revision - Number(failure === "stale revision"), { reason: "fence_changed" }, 0, 0);
    },
  );

  it.each([
    ["native authority", { authority: "native" }],
    ["different mode revision", { modeRevision: 2 }],
    ["no transition", { transition: undefined }],
    ["fencing_in", { transition: { ...draining, phase: "fencing_in" } }],
    ["committed", { transition: { ...draining, phase: "committed" } }],
    ["aborted", { transition: { ...draining, phase: "aborted" } }],
    ["different operation", { transition: { ...draining, operation_id: "foreign-operation" } }],
  ] satisfies [string, NonNullable<Parameters<typeof fixture>[2]>][])(
    "refuses a pending native transition at live authority: %s", async (_label, overrides) => {
      const x = await pendingFixture([], overrides);
      const record = await settleCutover(x.fence);
      await expectRefusal(x, record.revision, { reason: "transition_changed" }, 0, 0);
    },
  );

  it.each([
    ["absent begin", { status: "absent" }],
    ["malformed committed begin", committed({ ...begin, phase: "committed" })],
    ["different transition", committed({ ...begin, transition_id: otherTransition })],
    ["different deadline", committed({ ...begin, drain_deadline_ms: begin.drain_deadline_ms + 1 })],
    ["different digest", committed({ ...begin, manifest_digest: digest })],
    ["wrong begin phase", committed({ ...begin, phase: "fencing_in" })],
    ["count over the frozen maximum", committed({ ...begin, manifest_count: 5888 })],
  ] satisfies [string, KernelV03Result<"operation.lookup">][])(
    "refuses a pending native transition at begin evidence: %s", async (_label, lookup) => {
      const x = await pendingFixture([], { lookup });
      const record = await settleCutover(x.fence);
      await expectRefusal(x, record.revision, { reason: "manifest_mismatch" }, 1, 0);
    },
  );

  it.each([
    ["transition", { transition_id: otherTransition }],
    ["phase", { phase: "fencing_in" }],
    ["direction", { to: "kernel" }],
    ["count", { manifest_count: 3 }],
    ["recorded field", { recorded: 0 }],
    ["state order", { items: [message] }],
  ] satisfies [string, Partial<ManifestPage>][])(
    "discards a partial set when the second manifest page changes %s", async (_label, patch) => {
      const x = await pendingFixture([page, { ...lastPage, ...patch }]);
      const record = await settleCutover(x.fence);
      await expectRefusal(x, record.revision, { reason: "manifest_mismatch" }, 1, 2);
    },
  );

  it.each([
    ["keeps the manifest when another Swarm advances the control revision", {}, true],
    ["discards a partial set when this Swarm's enrolment changes", { modeRevision: row.modeRevision + 1 }, false],
  ] as const)("%s after a page", async (_label, patch, unrelated) => {
    const x = await pendingFixture();
    const record = await settleCutover(x.fence);
    const request = x.connection.request.bind(x.connection);
    let changed = false;
    const connection: KernelV03Connection = { ...x.connection, async request(method, params) {
      const reply = await request(method, params);
      if (method === "swarm.mode.manifest" && !changed) {
        changed = true;
        x.changeControl(patch);
      }
      return reply;
    } };
    if (unrelated) {
      await expect(readPendingNativeTransition(x.fence, connection, record.revision)).resolves.toMatchObject({ items: [message, intent] });
      expect(x.manifestRequests).toHaveLength(2);
    } else await expectRefusal({ ...x, connection }, record.revision, { reason: "fence_changed" }, 1, 1);
  });

  it("discards the verified set if the durable fence advances during paging", async () => {
    const x = await pendingFixture();
    const record = await settleCutover(x.fence);
    const request = x.connection.request.bind(x.connection);
    let pages = 0;
    const connection: KernelV03Connection = { ...x.connection, async request(method, params) {
      const reply = await request(method, params);
      if (method === "swarm.mode.manifest" && ++pages === 2) {
        await x.fence.advance(record.revision, { phase: "awaiting_receipt" });
      }
      return reply;
    } };
    await expect(readPendingNativeTransition(x.fence, connection, record.revision)).rejects.toMatchObject({ reason: "fence_changed" });
    expect(pages).toBe(2);
    await expect(x.fence.read()).resolves.toMatchObject({ phase: "awaiting_receipt", revision: record.revision + 1 });
    await expect(x.gate.pending(x.fence)).resolves.toBeUndefined();
  });

  it("surfaces client_closed when the Operator connection aborts before the first page", async () => {
    const x = await pendingFixture();
    const record = await settleCutover(x.fence);
    const checkpoint = join(x.fence.directory, "current.json");
    const before = await readFile(checkpoint);
    const request = x.connection.request.bind(x.connection);
    const connection: KernelV03Connection = { ...x.connection, async request(method, params) {
      const reply = await request(method, params);
      if (method === "operation.lookup") x.operator.close();
      return reply;
    } };
    await expect(readPendingNativeTransition(x.fence, connection, record.revision)).rejects.toMatchObject({ code: "client_closed" });
    expect(connection.signal.aborted).toBe(true);
    expect(x.lookupRequests).toEqual([{ method: "swarm.mode.begin", operation_id: "switch-operation" }]);
    expect(x.manifestRequests).toEqual([]);
    expect(await readFile(checkpoint)).toEqual(before);
    await expect(x.gate.pending(x.fence)).resolves.toBeUndefined();
  });

  it("surfaces protocol_error when the peer closes with the second page unanswered", async () => {
    const x = await pendingFixture([page, "abort"]);
    const record = await settleCutover(x.fence);
    await expectRefusal(x, record.revision, { code: "protocol_error" }, 1, 2);
  });

  it("preserves the closed-transition refusal for hand-back recovery", async () => {
    const x = await fixture(true);
    await expect(readNativeTransitionManifest(x.fence, x.connection, begin)).rejects.toMatchObject({ reason: "transition_closed" });
  });
});

describe("frozen settlement lane", { timeout: 15_000 }, () => {
  it("settles each old admission class and pages abandoned and uncertain separately", async () => {
    const x = await fixture();
    const items = [
      item("queued-1", "queued"), item("direct-1", "direct_pending"), item("sending-1", "sending"),
      item("accepted-1", "accepted", { evidence: "accepted-old-turn" }), item("old-uncertain", "uncertain"),
      item("proposal-1", "pending_proposal"), item("reserved-1", "reserved"),
      item("expired-1", "queued", { deadlineMs: 1000 }),
    ];
    const lane = await x.freeze(items);
    const native = adapter();
    native.lookup.mockImplementation(async row => row.state === "reserved"
      ? { state: "prepared", evidence: "verified-original-reservation" }
      : row.state === "sending" ? unattempted : { state: "unknown", evidence: "native-reply-absent" });
    native.execute.mockImplementation(async row => row.state === "reserved"
      ? { state: "cleaned", evidence: "archived-original-only" } : { state: "accepted", evidence: "received-native" });

    await expect(lane.drain(x.connection, native, fenced)).resolves.toEqual({ complete: true, count: items.length });
    expect(native.execute.mock.calls.map(([row]) => [row.originalId, row.requestKey])).toEqual([
      ["original-queued-1", "key-queued-1"], ["original-reserved-1", "key-reserved-1"],
    ]);
    await expect(lane.submit(x.connection, fenced)).resolves.toMatchObject({ count: items.length });
    expect(Object.fromEntries([...x.submitted].map(([key, row]) => [key, row.disposition]))).toEqual({
      "accepted-1": "left_native", "direct-1": "uncertain", "expired-1": "abandoned", "old-uncertain": "uncertain",
      "proposal-1": "superseded", "queued-1": "delivered", "reserved-1": "cleaned", "sending-1": "abandoned",
    });
    const first = await lane.list(x.connection, "uncertain", 1);
    expect(first).toMatchObject({ abandoned: 2, uncertain: 2, unresolved: 0,
      rows: [{ item_ref: "direct-1", kind: "message", at: 1000, reason: "native_outcome_unknown" }] });
    expect((await lane.list(x.connection, "uncertain", 1, first.nextCursor)).rows).toMatchObject([
      { item_ref: "old-uncertain", reason: "prior_uncertainty" },
    ]);
    const abandoned = await lane.list(x.connection, "abandoned", 1);
    expect(abandoned.rows).toMatchObject([{ item_ref: "expired-1", reason: "deadline" }]);
    expect((await lane.list(x.connection, "abandoned", 1, abandoned.nextCursor)).rows).toMatchObject([
      { item_ref: "sending-1", reason: "native_unattempted" },
    ]);
    expect(JSON.parse(await readFile(join(lane.directory, `item-${hash("accepted-1")}.json`), "utf8")))
      .toMatchObject({ evidence: "accepted-old-turn", reason: "accepted_before_barrier" });
    await expect(x.freeze([...items, item("late-proposal", "pending_proposal")])).rejects.toThrow("conflicts");
    await expect(lane.list(x.connection, "abandoned", 1, first.nextCursor)).rejects.toThrow("stale");
  });

  it.each(["rollback", "reboot", "forward_then_back"] as const)("never extends the cutoff after %s", async change => {
    const x = await fixture();
    const lane = await x.freeze([item("waiting", "queued")]);
    const native = adapter();
    if (change === "rollback") {
      x.clock.set({ wallMs: 400, monotonicMs: 60_100 });
    } else if (change === "reboot") {
      x.clock.set({ wallMs: 1100, monotonicMs: 2, boot: "boot-2" });
    } else {
      x.clock.set({ wallMs: 70_000, monotonicMs: 120 });
      // Observation of the forward jump permanently closes this budget.
      await lane.drain(x.connection, native, fenced);
      x.clock.set({ wallMs: 1200, monotonicMs: 130 });
    }
    const restarted = x.lane();
    await expect(restarted.drain(x.connection, native, fenced)).resolves.toMatchObject({ complete: true });
    expect(native.execute).not.toHaveBeenCalled();
    expect((await restarted.list(x.connection, "abandoned")).rows).toMatchObject([{ item_ref: "waiting", reason: "deadline" }]);
    expect(JSON.parse(await readFile(join(lane.directory, "manifest.json"), "utf8"))).toMatchObject({ cutoffMs: 61_000 });
  });

  it("keeps a hung in-flight action uncertain at cutoff and never starts the next queued item", async () => {
    const x = await fixture();
    const lane = await x.freeze([item("first", "queued"), item("second", "queued")]);
    const native = adapter();
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    native.execute.mockImplementationOnce(async () => {
      started();
      return new Promise(() => {});
    });
    const draining = lane.drain(x.connection, native, fenced);
    await Promise.race([entered, draining]);
    x.clock.set({ monotonicMs: 60_100, wallMs: 900 });
    await draining;
    expect(native.execute).toHaveBeenCalledTimes(1);
    expect((await lane.list(x.connection, "uncertain")).rows).toMatchObject([{ item_ref: "first" }]);
    expect((await lane.list(x.connection, "abandoned")).rows).toMatchObject([{ item_ref: "second" }]);
  });

  it("reconciles a persisted attempt from its original ID after restart and blocks unverified placement", async () => {
    const x = await fixture();
    const queued = item("interrupted", "queued");
    const lane = await x.freeze([queued, item("parentless", "reserved")]);
    await writeFile(join(lane.directory, `attempt-${hash(queued.item_ref)}.json`),
      JSON.stringify({ originalId: queued.originalId, requestKey: queued.requestKey, at: 1100 }), { mode: 0o600 });
    x.clock.set({ wallMs: 1200, monotonicMs: 300 });
    const native = adapter();
    native.lookup.mockImplementation(async entry => entry.originalId === queued.originalId
      ? { state: "accepted", evidence: "original-receipt" } : { state: "unknown" });
    const restarted = x.lane();
    await expect(restarted.drain(x.connection, native, fenced)).resolves.toEqual({ complete: false, count: 2 });
    expect(native.execute).not.toHaveBeenCalled();
    expect((await restarted.list(x.connection, "uncertain")).rows).toMatchObject([
      { item_ref: "parentless", reason: "reservation_unverified", blocksCutover: true },
    ]);
    await expect(restarted.submit(x.connection, fenced)).rejects.toThrow("incomplete");
  });

  it("tries an item again while nothing was sent, and gives it up at the cutoff without calling it uncertain", async () => {
    const x = await fixture();
    const lane = await x.freeze([item("a-busy", "queued", { queue: "claude" }), item("b-later", "queued", { queue: "claude" }),
      item("c-free", "queued", { queue: "codex" })]);
    const native = adapter();
    native.execute.mockImplementation(async row => {
      if (row.item_ref === "c-free") return { state: "accepted", evidence: "native" };
      x.clock.set({ wallMs: x.clock.clock.sample().wallMs + 20_000, monotonicMs: x.clock.clock.sample().monotonicMs + 20_000 });
      return { state: "waiting", evidence: "outbox_not_sent" };
    });
    const draining = lane.drain(x.connection, native, fenced);
    const ticking = setInterval(() => x.clock.set({ monotonicMs: x.clock.clock.sample().monotonicMs + 1_000 }), 5);
    try { await expect(draining).resolves.toEqual({ complete: true, count: 3 }); } finally { clearInterval(ticking); }
    // The second claude item never starts, because the first keeps its place. The codex item does not wait for either.
    const tried = native.execute.mock.calls.map(([row]) => row.item_ref);
    expect(tried.filter(ref => ref === "a-busy").length).toBeGreaterThan(1);
    expect(tried).not.toContain("b-later");
    expect((await lane.list(x.connection, "uncertain")).rows).toEqual([]);
    expect((await lane.list(x.connection, "abandoned")).rows).toMatchObject([
      { item_ref: "a-busy", reason: "deadline", evidence: "outbox_not_sent" }, { item_ref: "b-later", reason: "deadline" }]);
    expect((await lane.outcomes(x.connection)).map(({ outcome }) => outcome.disposition)).toEqual(["abandoned", "abandoned", "delivered"]);
  });

  it("lets the others of a queue pass a recipient that cannot work, and keeps the order for each recipient", async () => {
    const x = await fixture();
    const to = (recipient: string) => ({ queue: "claude", recipient });
    const lane = await x.freeze([item("a-out", "queued", to("out")), item("b-fine", "queued", to("fine")), item("c-out", "queued", to("out")),
      item("d-busy", "queued", to("busy")), item("e-fine", "queued", to("fine"))]);
    const native = adapter(), state = { out: true, busy: true }, done: string[] = [], tried: string[] = [];
    native.execute.mockImplementation(async ({ item_ref, recipient }) => {
      tried.push(item_ref);
      if (recipient === "out" && state.out) return { state: "waiting", evidence: "recipient_unavailable", held: true };
      if (recipient === "busy" && state.busy) return { state: "waiting", evidence: "outbox_not_sent" };
      done.push(item_ref);
      return { state: "accepted", evidence: "native" };
    });
    const draining = lane.drain(x.connection, native, fenced);
    const ticking = setInterval(() => x.clock.set({ monotonicMs: x.clock.clock.sample().monotonicMs + 1_000 }), 5);
    try {
      await vi.waitFor(() => expect(tried.filter(ref => ref === "d-busy").length).toBeGreaterThan(2));
      // Nothing passes a full queue, and nothing for the same recipient passes the one that waits.
      expect(done).toEqual(["b-fine"]);
      expect(tried).not.toContain("c-out");
      expect(tried).not.toContain("e-fine");
      state.busy = false;
      await vi.waitFor(() => expect(done).toEqual(["b-fine", "d-busy", "e-fine"]));
      state.out = false;
      await expect(draining).resolves.toEqual({ complete: true, count: 5 });
    } finally { clearInterval(ticking); }
    expect(done).toEqual(["b-fine", "d-busy", "e-fine", "a-out", "c-out"]);
  });

  it("gives up what waits for a recipient at the cutoff, and reports an error only after every call has ended", async () => {
    const x = await fixture();
    const lane = await x.freeze([item("a-out", "queued", { queue: "claude", recipient: "out" }), item("b-out", "queued", { queue: "claude", recipient: "out" }),
      item("c-fine", "queued", { queue: "claude", recipient: "fine" })]);
    const native = adapter();
    native.execute.mockImplementation(async ({ recipient }) => recipient === "out" ? { state: "waiting", evidence: "recipient_unavailable", held: true }
      : { state: "accepted", evidence: "native" });
    let open = true;
    const first = lane.drain(x.connection, native, () => open);
    await vi.waitFor(async () => expect((await lane.list(x.connection, "abandoned")).unresolved).toBe(2));
    open = false;
    const ticking = setInterval(() => x.clock.set({ monotonicMs: x.clock.clock.sample().monotonicMs + 1_000 }), 5);
    try {
      await expect(first).rejects.toThrow("not been fenced");
      const calls = native.execute.mock.calls.length;
      native.lookup.mockResolvedValue({ state: "waiting", evidence: "outbox_not_sent" });
      await expect(lane.drain(x.connection, native, fenced)).resolves.toEqual({ complete: true, count: 3 });
      expect(native.execute.mock.calls.length).toBeGreaterThan(calls);
    } finally { clearInterval(ticking); }
    expect((await lane.list(x.connection, "abandoned")).rows).toMatchObject([
      { item_ref: "a-out", reason: "deadline", evidence: "recipient_unavailable" }, { item_ref: "b-out", reason: "deadline" }]);
  });

  it("keeps a message given up before a worker restart waiting until the cutoff and then lists it", async () => {
    const x = await fixture();
    const lane = await x.freeze([
      item("a-fine", "queued", { queue: "claude", recipient: "fine" }),
      item("b-out", "queued", { queue: "claude", recipient: "out" }),
    ]);
    const native = adapter();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    native.execute.mockImplementationOnce(async () => { await blocked; return { state: "accepted", evidence: "native" }; });
    // The first worker was told that b-out is given up, but it stops while a-fine is in flight and never reaches b-out.
    let open = true;
    const first = lane.drain(x.connection, native, () => open);
    await vi.waitFor(() => expect(native.execute).toHaveBeenCalledTimes(1));
    open = false;
    release();
    await expect(first).rejects.toThrow("not been fenced");
    expect(native.execute).toHaveBeenCalledTimes(1);
    // The new worker does not keep givenUp: b-out waits for its recipient until the cutoff and is listed as abandoned.
    native.lookup.mockResolvedValue({ state: "accepted", evidence: "native" });
    native.execute.mockImplementation(async ({ item_ref }) => item_ref === "b-out"
      ? { state: "waiting", evidence: "recipient_unavailable", held: true }
      : { state: "accepted", evidence: "native" });
    const wait = vi.spyOn(x.clock.clock, "wait");
    const resumed = lane.drain(x.connection, native, fenced);
    // The clock stays still until the restarted worker has tried b-out and is waiting to retry it.
    await vi.waitFor(() => expect(wait).toHaveBeenCalledWith(1_000, expect.any(AbortSignal)));
    expect(native.execute).toHaveBeenCalledTimes(2);
    expect(native.execute.mock.calls[1]?.[0].item_ref).toBe("b-out");
    expect((await lane.list(x.connection, "abandoned")).unresolved).toBe(1);
    x.clock.set({ monotonicMs: 60_100 });
    await expect(resumed).resolves.toEqual({ complete: true, count: 2 });
    expect((await lane.list(x.connection, "abandoned")).rows).toMatchObject([
      { item_ref: "b-out", reason: "deadline", evidence: "recipient_unavailable" }]);
  });

  it.each([["boot-1", "delivered", 1], ["boot-2", "uncertain", 0]] as const)(
    "after an interrupted try, trusts \"not sent yet\" only in the same boot (%s)", async (boot, disposition, calls) => {
      const x = await fixture();
      const waiting = item("interrupted", "queued");
      const lane = await x.freeze([waiting]);
      await writeFile(join(lane.directory, `attempt-${hash(waiting.item_ref)}.json`), "{}", { mode: 0o600 });
      x.clock.set({ boot });
      const native = adapter();
      native.lookup.mockResolvedValue({ state: "waiting", evidence: "outbox_not_sent" });
      const draining = x.lane().drain(x.connection, native, fenced);
      const ticking = setInterval(() => x.clock.set({ monotonicMs: x.clock.clock.sample().monotonicMs + 1_000 }), 5);
      try { await draining; } finally { clearInterval(ticking); }
      expect(native.execute).toHaveBeenCalledTimes(calls);
      expect((await x.lane().outcomes(x.connection))[0]!.outcome.disposition).toBe(disposition);
    });

  it("reports no outcomes while one is missing", async () => {
    const x = await fixture();
    await expect((await x.freeze([item("open", "queued")])).outcomes(x.connection)).rejects.toThrow("incomplete");
  });

  it("starts the drain at the first answer to begin and saves its cutoff once", async () => {
    const x = await fixture();
    // The human needed 25 seconds to approve begin while the native path was closed.
    x.clock.set({ wallMs: 26_000, monotonicMs: 25_100 });
    const waiting = [item("waiting", "queued")];
    const lane = await x.freeze(waiting);
    const saved = () => readFile(join(lane.directory, "manifest.json"), "utf8");
    const first = await saved();
    expect(JSON.parse(first)).toMatchObject({ closedAtMs: 1000, sample: { wallMs: 26_000 }, cutoffMs: 86_000 });

    // A restart freezes again with a later answer. It continues the same period.
    x.clock.set({ wallMs: 60_000, monotonicMs: 59_100 });
    await x.freeze(waiting);
    expect(await saved()).toBe(first);
    x.clock.set({ wallMs: 86_000, monotonicMs: 85_100 });
    const native = adapter();
    await expect(x.lane().drain(x.connection, native, fenced)).resolves.toMatchObject({ complete: true });
    expect(native.execute).not.toHaveBeenCalled();
  });

  it("gives a late answer only the time left until the kernel's deadline", async () => {
    const x = await fixture();
    x.clock.set({ wallMs: 80_000, monotonicMs: 79_100 });
    const lane = await x.freeze([item("waiting", "queued")]);
    expect(JSON.parse(await readFile(join(lane.directory, "manifest.json"), "utf8"))).toMatchObject({ cutoffMs: 90_000 });
  });

  it("gives up every waiting item if the answer comes after the deadline", async () => {
    const x = await fixture();
    x.clock.set({ wallMs: 95_000, monotonicMs: 94_100 });
    const lane = await x.freeze([item("waiting", "queued")]);
    const native = adapter();
    await expect(lane.drain(x.connection, native, fenced)).resolves.toMatchObject({ complete: true });
    expect(native.execute).not.toHaveBeenCalled();
    expect((await lane.list(x.connection, "abandoned")).rows).toMatchObject([{ item_ref: "waiting", reason: "deadline" }]);
    await expect(lane.submit(x.connection, fenced)).resolves.toMatchObject({ count: 1 });
  });

  it("refuses an answer from before the barrier", async () => {
    const x = await fixture();
    x.clock.set({ wallMs: 999 });
    await expect(x.freeze([item("waiting", "queued")])).rejects.toThrow("does not match the settlement barrier");
  });

  it("restarts with the remaining budget and refuses an unfenced worker", async () => {
    const x = await fixture();
    await x.freeze([item("done-before-cutoff", "queued")]);
    x.clock.set({ wallMs: 600, monotonicMs: 60_099 });
    const native = adapter();
    const resumed = x.lane();
    await expect(resumed.drain(x.connection, native, () => false)).rejects.toThrow("not been fenced");
    expect(native.execute).not.toHaveBeenCalled();
    await expect(resumed.drain(x.connection, native, fenced)).resolves.toMatchObject({ complete: true });
    expect(native.execute).toHaveBeenCalledTimes(1);
  });

  it("does not admit a queued item without a frozen not-attempted proof", async () => {
    const x = await fixture();
    await expect(x.freeze([item("unproven", "queued", { evidence: undefined })])).rejects.toThrow("manifest");
  });

  it("submits at most 256 per page and safely retries a lost page response", async () => {
    const x = await fixture();
    const items = Array.from({ length: 257 }, (_, index) => item(`accepted-${String(index).padStart(3, "0")}`,
      "accepted", { evidence: "accepted-native" }));
    const lane = await x.freeze(items);
    // Seed already durable dispositions so this pagination test does not spend
    // 257 fsyncs exercising the separate drain test above.
    for (const row of items) {
      await writeFile(join(lane.directory, `item-${hash(row.item_ref)}.json`), JSON.stringify({
        item_ref: row.item_ref, kind: "message", at: 1000, disposition: "left_native",
        reason: "accepted_before_barrier", evidence: row.evidence, blocksCutover: false,
      }), { mode: 0o600 });
    }
    x.loseReply();
    await expect(lane.submit(x.connection, fenced)).rejects.toBeDefined();
    const connection = await x.operator.openV03();
    await expect(x.lane().submit(connection, fenced)).resolves.toMatchObject({ count: 257 });
    expect(x.settleRequests.map(page => page.items.length)).toEqual([256, 256, 1]);
    expect(x.settleRequests[1]).toEqual(x.settleRequests[0]);
    await expect(lane.submit(connection, fenced)).resolves.toMatchObject({ count: 257 });
    expect(x.settleRequests).toHaveLength(3);
  });

  it("surfaces a conflicting disposition already recorded in the kernel", async () => {
    const x = await fixture();
    const lane = await x.freeze([item("already-accepted", "accepted", { evidence: "native" })]);
    await lane.drain(x.connection, adapter(), fenced);
    x.submitted.set("already-accepted", { item_ref: "already-accepted", kind: "message", disposition: "uncertain" });
    await expect(lane.submit(x.connection, fenced)).rejects.toMatchObject({ code: "conflict", reason: "operation_conflict" });
  });
});

it("never invokes Paseo for an expired delivery lease and does not replay an unresolved delivery after lapse",
  { timeout: 15_000 }, async () => {
    const x = await fixture(true, [], { deliveryLeaseTtlMs: 120_000 });
    const attachment = await x.attach();
    const lease = (await attachment.request("driver.lease", {})).leases[0]!;
    const expire = attachment.claimDeadline(lease);
    expect(expire).toBe(121_000);
    const invoke = vi.fn(async () => ({ outcome: "unknown" as const, value: "uncertain" }));
    const run = (claimed: typeof lease) => x.gate.run({
      fence: x.fence, attachment, lease: claimed,
      claim: { kind: "delivery", claimId: claimed.delivery_id, leaseEpoch: claimed.lease_epoch,
        operationId: "original-delivery", requestKey: "native-delivery-key", expiresAt: attachment.claimDeadline(claimed),
        nativeHandle: "native-target", expectedBinding: sessionBindingKey(expectedSession),
        controlRevision: 1, fenceRevision: 1, placementRevision: 2 },
      isCurrent: () => true, invoke, report: async () => {},
    });
    x.clock.set({ wallMs: expire });
    await expect(run(lease)).rejects.toMatchObject({ reason: "claim_changed" });
    expect(invoke).not.toHaveBeenCalled();

    const dispatched = (await attachment.request("driver.lease", {})).leases[0]!;
    await expect(run(dispatched)).resolves.toBe("uncertain");
    x.clock.set({ wallMs: attachment.claimDeadline(dispatched) });
    await expect(run(dispatched)).rejects.toMatchObject({ reason: "claim_changed" });
    const replacement = (await attachment.request("driver.lease", {})).leases[0]!;
    // The kernel may issue a fresh lease after the old one lapses. That lease
    // cannot make an unresolved native effect safe to replay.
    await expect(run(replacement)).rejects.toMatchObject({ reason: "unresolved_effect" });
    expect(invoke).toHaveBeenCalledOnce();
  },
);

describe("pending marker repair and journal retention", { timeout: 15_000 }, () => {
  async function effectFixture(exclusiveHost?: ExclusiveReleaseHost) {
    const x = await fixture(true);
    const attachment = await x.attach();
    const paths = shadowPaths(x.root)!;
    await mkdir(paths.approvals, { recursive: true, mode: 0o700 });
    await mkdir(paths.spent, { mode: 0o700 });
    const approval = new ApprovalStore<MarkerApproval>(paths, () => 1000);
    let stopped = true;
    const resolver = new PendingMarkerSettlement(x.fence, x.gate, approval, async () => stopped, exclusiveHost);
    async function effect(operationId: string, outcome: "accepted" | "unknown", revisionsOverride?: Partial<NativeClaim>,
      kind: NativeClaim["kind"] = "delivery") {
      const lease = kind === "delivery" ? (await attachment.request("driver.lease", {})).leases[0]
        : (await attachment.request("driver.intents", { swarm_id: swarmId })).intents[0];
      const claim: NativeClaim = {
        kind, claimId: "intent_id" in lease ? lease.intent_id : lease.delivery_id, leaseEpoch: lease.lease_epoch,
        operationId, requestKey: "replay_key" in lease ? lease.replay_key : `request-${operationId}`,
        expiresAt: 8000, nativeHandle: "native-target", expectedBinding: sessionBindingKey(expectedSession),
        controlRevision: 1, fenceRevision: 1, placementRevision: 2, ...revisionsOverride,
      };
      return x.gate.run({
        fence: x.fence, attachment, lease, claim, isCurrent: fenced,
        invoke: async () => outcome === "accepted"
          ? { outcome, value: "native-ran", evidence: "native-receipt" }
          : { outcome, value: "ambiguous" },
        report: async () => {},
      });
    }
    return { ...x, paths, approval, attachment, resolver, effect, activeWorker() { stopped = false; } };
  }

  it("requires the exact original native evidence and then reopens the gate without replay", async () => {
    const x = await effectFixture();
    await x.effect("native-unknown", "unknown");
    const pending = (await x.gate.pending(x.fence))!;
    await expect(x.resolver.resolveNative(pending.journalId, async () => ({
      state: "accepted", operationId: "some-other-operation", requestKey: pending.requestKey, evidence: "not-ours",
    }))).resolves.toBe(false);
    expect(await x.gate.pending(x.fence)).toEqual(pending);
    await expect(x.resolver.resolveNative(pending.journalId, async original => ({
      state: "accepted", operationId: original.operationId, requestKey: original.requestKey, evidence: "exact-receipt",
    }))).resolves.toBe(true);
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    await expect(x.effect("native-unknown", "accepted")).rejects.toMatchObject({ reason: "operation_already_recorded" });
    await expect(x.effect("different-operation", "accepted")).resolves.toBe("native-ran");
  });

  it.each(["uncertain", "abandoned"] as const)("audits an approved %s decision and reopens the gate", async disposition => {
    const x = await effectFixture();
    await x.effect("operator-unknown", "unknown");
    const pending = (await x.gate.pending(x.fence))!;
    const continuation = "a".repeat(64);
    const approval = await x.resolver.prepare(x.connection, disposition, "human-reviewed-native-outcome", hash(continuation));
    const payload = approval.command.match(/\{"operationId":"[^"]+","digest":"[^"]+"\}/)?.[0];
    expect(payload).toBeDefined();
    await writeFile(join(x.paths.approvals, `${approval.operationId}.json`), payload + "\n", { mode: 0o600, flag: "wx" });
    await expect(x.resolver.resolveApproved(x.connection, approval.operationId, "b".repeat(64))).rejects.toThrow("invalid");
    await expect(x.resolver.resolveApproved(x.connection, approval.operationId, continuation)).resolves.toBe(true);
    const audit = JSON.parse(await readFile(join(x.fence.directory, `resolution-${pending.journalId}.json`), "utf8"));
    expect(audit).toMatchObject({
      at: 1000, marker: { operationId: "operator-unknown", status: "may_have_run" },
      decision: { source: "operator", disposition, actor: x.connection.session.principal.id, approvalId: approval.operationId },
    });
    await expect(x.resolver.resolveApproved(x.connection, approval.operationId, continuation)).rejects.toThrow();
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    const outcome = JSON.parse(await readFile(join(x.fence.directory, `effect-${hash(pending.operationId)}.json`), "utf8"));
    expect(outcome.result).toEqual({ outcome: "unknown" });
    await expect(x.effect(pending.operationId, "accepted")).rejects.toMatchObject({ reason: "operation_already_recorded" });
    await expect(x.effect("after-operator", "accepted")).resolves.toBe("native-ran");
  });

  it("keeps the journal when the old worker cannot be quiesced", async () => {
    const x = await effectFixture();
    await x.effect("worker-still-active", "unknown");
    const pending = (await x.gate.pending(x.fence))!;
    const lookup = vi.fn(async () => ({ state: "unknown" } as const));
    x.activeWorker();
    await expect(x.resolver.resolveNative(pending.journalId, lookup)).resolves.toBe(false);
    expect(lookup).not.toHaveBeenCalled();
    expect(await x.gate.pending(x.fence)).toEqual(pending);
  });

  it("resumes a durable audited decision after a crash before release", async () => {
    const x = await effectFixture();
    await x.effect("before-release", "unknown");
    const pending = (await x.gate.pending(x.fence))!;
    await expect(x.resolver.repair()).resolves.toEqual({ state: "decision_needed", journalId: pending.journalId });
    const path = join(x.fence.directory, `resolution-${pending.journalId}.json`);
    const saved = JSON.stringify({
      marker: pending, at: 1000, decision: { source: "native", disposition: "accepted", evidence: "exact-receipt" },
    });
    await expect(x.resolver.resolveNative(pending.journalId, async original => {
      // Simulate a different recovery process publishing its durable decision
      // after our preflight and before our exclusive write.
      await writeFile(path, saved, { mode: 0o600, flag: "wx" });
      return { state: "not_attempted", operationId: original.operationId, requestKey: original.requestKey, evidence: "different-decision" };
    })).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(path, "utf8")).toBe(saved);
    await expect(x.resolver.prepare(x.connection, "abandoned", "different", hash("a".repeat(64)))).rejects.toThrow("Resume");
    await expect(x.resolver.repair()).resolves.toEqual({ state: "resumed" });
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    await expect(x.effect(pending.operationId, "accepted")).rejects.toMatchObject({ reason: "operation_already_recorded" });
    await expect(x.effect("after-resume", "accepted")).resolves.toBe("native-ran");
  });

  async function approveRelease(x: Awaited<ReturnType<typeof effectFixture>>, continuation: string) {
    const approval = await x.resolver.prepareReleaseRecovery(x.connection, "reviewed-finalizer", hash(continuation));
    const receipt = approval.command.match(/\{"operationId":"[^"]+","digest":"[^"]+"\}/)?.[0];
    expect(receipt).toBeDefined();
    await writeFile(join(x.paths.approvals, `${approval.operationId}.json`), receipt + "\n", { mode: 0o600, flag: "wx" });
    return approval.operationId;
  }

  it("requires audited host-wide exclusion when a matching receipt has no finalizer claim", async () => {
    const host: ExclusiveReleaseHost = {
      withStoppedFinalizer: vi.fn(async (_target, work) => work("all-possible-finalizers-stopped")),
    };
    const x = await effectFixture(host);
    await x.effect("crashed-release", "unknown");
    const pending = (await x.gate.pending(x.fence))!;
    const differentId = "37eb2620-54f1-4a9b-b3a4-354ee7f97c70";
    const receipt = JSON.stringify({ operationId: pending.operationId });
    await writeFile(join(x.fence.directory, `released-${differentId}.json`), receipt, { mode: 0o600 });
    await expect(x.resolver.repair()).resolves.toEqual({ state: "decision_needed", journalId: pending.journalId });
    expect(await x.gate.pending(x.fence)).toEqual(pending);
    const exactPath = join(x.fence.directory, `released-${pending.journalId}.json`);
    await writeFile(exactPath, JSON.stringify({ operationId: "foreign" }), { mode: 0o600 });
    await expect(x.resolver.repair()).resolves.toMatchObject({ state: "blocked", journalId: pending.journalId, reason: expect.stringContaining(exactPath) });
    expect(await x.gate.pending(x.fence)).toEqual(pending);
    await writeFile(exactPath, receipt);
    await expect(x.resolver.repair()).resolves.toEqual({
      state: "blocked", journalId: pending.journalId, reason: "release_owner_unknown", path: exactPath,
    });
    expect(await x.gate.pending(x.fence)).toEqual(pending);
    expect(host.withStoppedFinalizer).not.toHaveBeenCalled();
    const continuation = "a".repeat(64);
    const approvalId = await approveRelease(x, continuation);
    await expect(x.resolver.resolveReleaseRecovery(x.connection, approvalId, continuation)).resolves.toBe(true);
    expect(host.withStoppedFinalizer).toHaveBeenCalledWith(
      { journalId: pending.journalId, path: exactPath }, expect.any(Function));
    const audit = JSON.parse(await readFile(join(x.fence.directory, `release-recovery-${approvalId}.json`), "utf8"));
    expect(audit).toMatchObject({ approvalId, evidence: "all-possible-finalizers-stopped", releaseOwner: { path: exactPath } });
    await expect(x.resolver.repair()).resolves.toEqual({ state: "clear" });
    await expect(x.effect(pending.operationId, "accepted")).rejects.toMatchObject({ reason: "operation_already_recorded" });
    await expect(x.effect("after-crashed-release", "accepted")).resolves.toBe("native-ran");
  });

  it.each(["before receipt", "before unlink", "after unlink"])("recovers from a release interruption %s", async interruption => {
    const x = await effectFixture();
    await x.effect("interrupted", "unknown");
    const pending = (await x.gate.pending(x.fence))!;
    const pendingPath = join(x.fence.directory, "pending-effect.json");
    const receiptPath = join(x.fence.directory, `released-${pending.journalId}.json`);
    const fail = new Error("injected release I/O failure");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const privateFs = await vi.importActual<typeof import("../../server/shadow/private-files")>("../../server/shadow/private-files");

    if (interruption === "before receipt") {
      // The owner was published, but no release decision has reached disk.
      await expect(finishEffectRelease(x.fence.directory, pending, pending.workerGeneration, async () => { throw fail; })).rejects.toThrow(fail);
      await expect(readFile(receiptPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(x.resolver.repair()).resolves.toMatchObject({ state: "decision_needed" });
    } else {
      vi.mocked(unlink).mockImplementation(async path => {
        if (path === pendingPath && interruption === "before unlink") throw fail;
        await fs.unlink(path);
        if (path === pendingPath) vi.mocked(syncDirectory).mockRejectedValueOnce(fail);
      });
    }

    const resolve = () => x.resolver.resolveNative(pending.journalId, async original => ({
      state: "accepted", operationId: original.operationId, requestKey: original.requestKey, evidence: "exact-receipt",
    }));
    if (interruption === "before receipt") {
      await expect(resolve()).resolves.toBe(true);
    } else {
      await expect(resolve()).rejects.toThrow(fail);
      expect(JSON.parse(await readFile(receiptPath, "utf8"))).toEqual({ operationId: pending.operationId });
      vi.mocked(unlink).mockImplementation(fs.unlink);
      vi.mocked(syncDirectory).mockImplementation(privateFs.syncDirectory);
      await expect(x.resolver.repair()).resolves.toEqual({ state: interruption === "before unlink" ? "resumed" : "clear" });
    }
    expect(await x.gate.pending(x.fence)).toBeUndefined();
    await expect(x.effect("after-interruption", "accepted")).resolves.toBe("native-ran");
  });

  it("keeps a second finalizer blocked while the current one can still unlink", async () => {
    const x = await effectFixture();
    await x.effect("concurrent-release", "unknown");
    const pending = (await x.gate.pending(x.fence))!;
    let entered!: () => void;
    let resume!: () => void;
    const holding = new Promise<void>(resolve => { entered = resolve; });
    const released = new Promise<void>(resolve => { resume = resolve; });
    const first = finishEffectRelease(x.fence.directory, pending, pending.workerGeneration, async () => {
      entered();
      await released;
      return x.gate.pending(x.fence);
    });
    await holding;
    try {
      await expect(x.resolver.repair()).resolves.toMatchObject({
        state: "blocked", journalId: pending.journalId, reason: "release_pending",
        path: join(x.fence.directory, `release-owner-${pending.journalId}-1.json`),
        finalizer: { journalId: pending.journalId, workerGeneration: pending.workerGeneration, pid: process.pid },
      });
      expect(await x.gate.pending(x.fence)).toEqual(pending);
    } finally { resume(); }
    await expect(first).resolves.toBe(true);
    await x.effect("new-marker", "unknown");
    const next = await x.gate.pending(x.fence);
    await expect(finishEffectRelease(x.fence.directory, pending, pending.workerGeneration, () => x.gate.pending(x.fence))).resolves.toBe(false);
    expect(await x.gate.pending(x.fence)).toEqual(next);
  });

  it("allows one of two recovery workers to claim the same exclusive slot", async () => {
    const x = await effectFixture();
    await x.effect("race-for-release-slot", "unknown");
    const pending = (await x.gate.pending(x.fence))!;
    const path = join(x.fence.directory, `release-owner-${pending.journalId}-1.json`);
    const pendingPath = join(x.fence.directory, "pending-effect.json");
    const { privateWrite: write } = await vi.importActual<typeof import("../../server/shadow/private-files")>("../../server/shadow/private-files");
    let arrive!: () => void;
    const bothEntered = new Promise<void>(resolve => { arrive = resolve; });
    let entrants = 0;
    vi.mocked(privateWrite).mockImplementation(async (name, bytes, overwrite) => {
      if (name === path) {
        if (++entrants === 2) arrive();
        await bothEntered;
      }
      await write(name, bytes, overwrite);
    });
    vi.mocked(unlink).mockClear();
    const release = () => finishEffectRelease(x.fence.directory, pending, pending.workerGeneration, () => x.gate.pending(x.fence));
    const results = await Promise.allSettled([release(), release()]);
    expect(entrants).toBe(2);
    expect(results.filter(result => result.status === "fulfilled")).toEqual([{ status: "fulfilled", value: true }]);
    expect(results.filter(result => result.status === "rejected")).toEqual([{
      status: "rejected", reason: expect.objectContaining({ reason: "release_pending",
        owner: expect.objectContaining({ path, finalizer: expect.objectContaining({ journalId: pending.journalId }) }),
      }),
    }]);
    expect(vi.mocked(unlink).mock.calls.filter(([name]) => name === pendingPath)).toHaveLength(1);
    expect(await x.gate.pending(x.fence)).toBeUndefined();
  });

  async function processOwner(pending: NonNullable<Awaited<ReturnType<EffectGate["pending"]>>>) {
    const stat = await readFile("/proc/self/stat", "utf8");
    return {
      journalId: pending.journalId, workerGeneration: pending.workerGeneration,
      markerDigest: hash(JSON.stringify(pending)), attempt: installation, instance: installation,
      boot: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
      namespace: await readlink("/proc/self/ns/pid"), pid: process.pid,
      started: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19],
    };
  }

  it("cannot admit a replacement before unlink and leaves a replacement after unlink intact", async () => {
    const x = await effectFixture();
    await x.effect("first-marker", "unknown");
    const previous = (await x.gate.pending(x.fence))!;
    const pendingPath = join(x.fence.directory, "pending-effect.json");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let beforeUnlink!: () => void;
    let afterUnlink!: () => void;
    let proceed!: () => void;
    let finish!: () => void;
    const before = new Promise<void>(resolve => { beforeUnlink = resolve; });
    const after = new Promise<void>(resolve => { afterUnlink = resolve; });
    const permitUnlink = new Promise<void>(resolve => { proceed = resolve; });
    const permitSync = new Promise<void>(resolve => { finish = resolve; });
    vi.mocked(unlink).mockImplementation(async path => {
      if (path !== pendingPath) return fs.unlink(path);
      beforeUnlink();
      await permitUnlink;
      await fs.unlink(path);
      afterUnlink();
      await permitSync;
    });
    // Use a separate in-process gate to model another worker sharing these paths.
    const repair = finishEffectRelease(x.fence.directory, previous, previous.workerGeneration, () => x.gate.pending(x.fence));
    let replacement;
    try {
      await before;
      await expect(x.effect("too-early", "unknown")).rejects.toMatchObject({ reason: "unresolved_effect" });
      proceed();
      await after;
      await x.effect("replacement", "unknown");
      replacement = await x.gate.pending(x.fence);
      expect(replacement).toMatchObject({ operationId: "replacement" });
    } finally { proceed(); finish(); }
    await expect(repair).resolves.toBe(true);
    expect(await x.gate.pending(x.fence)).toEqual(replacement);
  });

  it("requires a pinned single-use approval and host proof for an audited release takeover", async () => {
    let stopped = false;
    const host: ExclusiveReleaseHost = {
      withStoppedFinalizer: vi.fn(async (_owner, work) => stopped && await work("verified-host-exclusion")),
    };
    const x = await effectFixture(host);
    await x.effect("needs-exclusive-recovery", "unknown");
    const pending = (await x.gate.pending(x.fence))!;
    const ownerPath = join(x.fence.directory, `release-owner-${pending.journalId}-1.json`);
    const finalizer = await processOwner(pending);
    await writeFile(ownerPath, JSON.stringify(finalizer), { mode: 0o600 });
    await writeFile(join(x.fence.directory, `released-${pending.journalId}.json`),
      JSON.stringify({ operationId: pending.operationId }), { mode: 0o600 });
    const continuation = "a".repeat(64);
    const unproven = await approveRelease(x, continuation);
    await expect(x.resolver.resolveReleaseRecovery(x.connection, unproven, "b".repeat(64))).rejects.toThrow("invalid");
    await expect(x.resolver.resolveReleaseRecovery(x.connection, unproven, continuation)).resolves.toBe(false);
    await expect(readFile(join(x.fence.directory, `release-recovery-${unproven}.json`))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await x.gate.pending(x.fence)).toEqual(pending);
    stopped = true;

    const wrongActor = { ...x.connection,
      session: { ...x.connection.session, principal: { ...x.connection.session.principal, id: "other-operator" } },
    } as KernelV03Connection;
    await expect(x.resolver.resolveReleaseRecovery(wrongActor, await approveRelease(x, continuation), continuation)).rejects.toThrow("authorize");
    const wrongScope = new FenceStore(x.fence.root, { ...x.fence.scope, projectRef: "other-project" }, control);
    const unrelated = new PendingMarkerSettlement(wrongScope, x.gate, x.approval, async () => true, host);
    await expect(unrelated.resolveReleaseRecovery(x.connection, await approveRelease(x, continuation), continuation)).rejects.toThrow("authorize");
    const wrongRevision = new FenceStore(x.fence.root, x.fence.scope, () => {
      const current = control();
      if (current.state !== "ready") throw new Error("Fixture control unavailable.");
      return { ...current, index: { ...current.index, revision: 2 } };
    });
    const stale = new PendingMarkerSettlement(wrongRevision, x.gate, x.approval, async () => true, host);
    await expect(stale.resolveReleaseRecovery(x.connection, await approveRelease(x, continuation), continuation)).rejects.toThrow("invalid");
    expect(await x.gate.pending(x.fence)).toEqual(pending);

    const approved = await approveRelease(x, continuation);
    await expect(x.resolver.resolveReleaseRecovery(x.connection, approved, continuation)).resolves.toBe(true);
    const audit = JSON.parse(await readFile(join(x.fence.directory, `release-recovery-${approved}.json`), "utf8"));
    expect(audit).toMatchObject({
      disposition: "resume_release", journalId: pending.journalId, releaseOwner: { path: ownerPath, finalizer },
      approvalId: approved, actor: x.connection.session.principal.id, evidence: "verified-host-exclusion", controlRevision: 1,
    });
    await expect(x.resolver.resolveReleaseRecovery(x.connection, approved, continuation)).rejects.toThrow("invalid");
    expect(await x.gate.pending(x.fence)).toBeUndefined();
  });

  it("takes over a matching release only after the recorded finalizer stopped", async () => {
    const x = await effectFixture();
    await x.effect("dead-finalizer", "unknown");
    const pending = (await x.gate.pending(x.fence))!;
    await writeFile(join(x.fence.directory, `released-${pending.journalId}.json`),
      JSON.stringify({ operationId: pending.operationId }), { mode: 0o600 });
    const owner = await processOwner(pending);
    const ownerPath = join(x.fence.directory, `release-owner-${pending.journalId}-1.json`);
    await writeFile(ownerPath, JSON.stringify(owner), { mode: 0o600 });
    x.attachment.revoke("attachment_revoked");
    await expect(x.resolver.repair()).resolves.toMatchObject({ state: "blocked", reason: "release_pending" });
    // A reused PID with a different start time cannot be the owning process.
    await writeFile(ownerPath, JSON.stringify({ ...owner, started: owner.started + "1" }));
    const restarted = (await WorkerGeneration.start(x.fence.root, control()))!;
    const restartedGate = new EffectGate(() => 1000, restarted);
    const resolver = new PendingMarkerSettlement(x.fence, restartedGate, x.approval, async () => false);
    await expect(resolver.repair()).resolves.toEqual({ state: "resumed" });
    const takeover = JSON.parse(await readFile(join(x.fence.directory, `release-owner-${pending.journalId}-2.json`), "utf8"));
    expect(takeover).toMatchObject({ journalId: pending.journalId, workerGeneration: restarted.number });
    expect(restarted.number).toBeGreaterThan(pending.workerGeneration);
    expect(await x.gate.pending(x.fence)).toBeUndefined();
  });

  it("refuses a claim older than the placement stored in the local fence", async () => {
    const x = await effectFixture();
    await expect(x.effect("old-placement", "accepted", { placementRevision: 1 })).rejects.toMatchObject({ reason: "fence_changed" });
    expect(await x.gate.pending(x.fence)).toBeUndefined();
  });

  it("compacts only proof-backed results, keeps a tail and preserves exact replay evidence", async () => {
    const x = await effectFixture();
    const kernelOperation = { method: "delivery.resolve", paramsDigest: digest };
    await x.effect("older-settled", "accepted", { kernelOperation });
    x.operationProof.set("older-settled", digest);
    await x.effect("unverified-operation", "accepted", { kernelOperation });
    x.operationProof.set("unverified-operation", "sha256:" + "b".repeat(64));
    await x.effect("intent-settled", "accepted", {}, "intent");
    x.lifecycle.state = "done";
    x.clock.set({ wallMs: 1100 });
    await x.effect("keep-one", "accepted", { kernelOperation });
    x.operationProof.set("keep-one", digest);

    const pruner = new JournalRetention(x.gate, 1);
    const driver = await x.driver.openV03();
    await expect(pruner.compact(x.fence, x.connection)).resolves.toEqual({ removedOutcomes: 1, removedReleases: 1 });
    expect(x.lookupRequests).toEqual([]);
    await expect(pruner.compact(x.fence, driver)).resolves.toEqual({ removedOutcomes: 1, removedReleases: 1 });
    const names = await readdir(x.fence.directory);
    expect(names.filter(name => /^effect-/.test(name)).sort()).toEqual(
      [`effect-${hash("keep-one")}.json`, `effect-${hash("unverified-operation")}.json`].sort());
    expect(names.some(name => name.startsWith("settled-effects-"))).toBe(true);
    expect(x.lookupRequests).toContainEqual({ method: "delivery.resolve", operation_id: "older-settled" });
    await expect(x.effect("older-settled", "accepted", { kernelOperation })).rejects.toMatchObject({ reason: "operation_already_recorded" });
    await x.effect("still-pending", "unknown", { kernelOperation });
    x.operationProof.set("still-pending", digest);
    await pruner.compact(x.fence, driver);
    expect(await x.gate.pending(x.fence)).toMatchObject({ operationId: "still-pending" });
    expect(await readdir(x.fence.directory)).toContain(`effect-${hash("still-pending")}.json`);
  });

  it.each([
    "before tombstone", "before outcome unlink", "after outcome unlink",
    "after owner unlink", "after receipt unlink", "before closing sync",
  ] as const)("retains replay evidence after a compaction interruption %s", async point => {
    const x = await effectFixture();
    const id = "settled-before-interruption";
    await x.effect(id, "accepted", { kernelOperation: compactionProof });
    x.operationProof.set(id, digest);
    const key = hash(id);
    const outcome = join(x.fence.directory, `effect-${key}.json`);
    const journal = (await x.gate.readOutcome(x.fence, basename(outcome))).marker.journalId;
    const tombstone = join(compactionIndex(x.fence), key);
    const owner = join(x.fence.directory, `release-owner-${journal}-1.json`);
    const receipt = join(x.fence.directory, `released-${journal}.json`);
    const { unlink: remove } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const { privateWrite: write, syncDirectory: sync } =
      await vi.importActual<typeof import("../../server/shadow/private-files")>("../../server/shadow/private-files");
    let interrupted = false;
    const crash = () => {
      interrupted = true;
      throw new Error(`injected interruption ${point}`);
    };
    vi.mocked(privateWrite).mockImplementation(async (path, bytes, overwrite) => {
      if (path === tombstone && point === "before tombstone") crash();
      return write(path, bytes, overwrite);
    });
    vi.mocked(unlink).mockImplementation(async path => {
      if (path === outcome && point === "before outcome unlink") crash();
      await remove(path);
      if ((path === outcome && point === "after outcome unlink") ||
          (path === owner && point === "after owner unlink") ||
          (path === receipt && point === "after receipt unlink")) crash();
    });
    let syncs = 0;
    vi.mocked(syncDirectory).mockImplementation(async path => {
      if (path === x.fence.directory && ++syncs === 2 && point === "before closing sync") crash();
      return sync(path);
    });
    const driver = await x.driver.openV03();
    await expect(new JournalRetention(x.gate, 0).compact(x.fence, driver)).rejects.toThrow();
    expect(interrupted).toBe(true);
    vi.mocked(privateWrite).mockReset();
    vi.mocked(unlink).mockReset();
    vi.mocked(syncDirectory).mockReset();

    const freshGate = new EffectGate();
    const tombstoned = await hasCompactedOperation(x.fence, id);
    expect(tombstoned).toBe(point !== "before tombstone");
    if (point === "before tombstone" || point === "before outcome unlink") {
      await expect(freshGate.readOutcome(x.fence, basename(outcome))).resolves.toMatchObject({ marker: { operationId: id } });
    } else {
      await expect(access(outcome)).rejects.toMatchObject({ code: "ENOENT" });
    }
    if (point === "after owner unlink") {
      await expect(access(owner)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(receipt)).resolves.toBeUndefined();
    }
    await expect(x.effect(id, "accepted")).rejects.toMatchObject({ reason: "operation_already_recorded" });

    const restarted = new JournalRetention(freshGate, 0);
    await restarted.compact(x.fence, driver);
    await expect(hasCompactedOperation(x.fence, id)).resolves.toBe(true);
    expect(await readFile(tombstone, "utf8")).toBe(key);
    for (const path of [outcome, receipt, owner]) await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(restarted.compact(x.fence, driver)).resolves.toEqual({ removedOutcomes: 0, removedReleases: 0 });
  });

  it.each(["owner", "receipt"] as const)("retains pending release evidence when compaction cannot remove a settled %s", async point => {
    const x = await effectFixture();
    const settledId = "already-settled";
    const pendingId = "interrupted-release";
    await x.effect(settledId, "accepted", { kernelOperation: compactionProof });
    x.operationProof.set(settledId, digest);
    const settled = (await x.gate.readOutcome(x.fence, `effect-${hash(settledId)}.json`)).marker;

    await x.effect(pendingId, "unknown", { kernelOperation: compactionProof });
    x.operationProof.set(pendingId, digest);
    const pending = (await x.gate.pending(x.fence))!;
    const markerPath = join(x.fence.directory, "pending-effect.json");
    const ownerPath = (journalId: string) => join(x.fence.directory, `release-owner-${journalId}-1.json`);
    const receiptPath = (journalId: string) => join(x.fence.directory, `released-${journalId}.json`);
    const { unlink: remove } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(unlink).mockImplementation(async path => {
      if (path === markerPath) throw new Error("release interrupted");
      await remove(path);
    });
    await expect(x.resolver.resolveNative(pending.journalId, async original => ({
      state: "accepted", operationId: original.operationId, requestKey: original.requestKey, evidence: "exact-receipt",
    }))).rejects.toThrow("release interrupted");

    const protectedPaths = [markerPath, ownerPath(pending.journalId), receiptPath(pending.journalId)];
    const evidence = await Promise.all(protectedPaths.map(path => readFile(path, "utf8")));
    const failPath = point === "owner" ? ownerPath(settled.journalId) : receiptPath(settled.journalId);
    vi.mocked(unlink).mockClear().mockImplementation(async path => {
      if (path === failPath) throw new Error("compaction interrupted");
      await remove(path);
    });
    const driver = await x.driver.openV03();
    await expect(new JournalRetention(x.gate, 0).compact(x.fence, driver)).rejects.toThrow("compaction interrupted");
    expect(vi.mocked(unlink)).toHaveBeenCalledWith(failPath);
    for (const path of protectedPaths) expect(vi.mocked(unlink)).not.toHaveBeenCalledWith(path);
    expect(await Promise.all(protectedPaths.map(path => readFile(path, "utf8")))).toEqual(evidence);

    vi.mocked(unlink).mockImplementation(remove);
    const worker = (await WorkerGeneration.start(x.fence.root, control()))!;
    const freshGate = new EffectGate(() => 1000, worker);
    await expect(freshGate.pending(x.fence)).resolves.toEqual(pending);
    await expect(x.effect(pendingId, "accepted")).rejects.toMatchObject({ reason: "unresolved_effect" });
    const resolver = new PendingMarkerSettlement(x.fence, freshGate, x.approval, async () => true);
    await expect(resolver.repair()).resolves.toEqual({ state: "resumed" });
    const retention = new JournalRetention(freshGate, 0);
    await retention.compact(x.fence, driver);
    await expect(hasCompactedOperation(x.fence, pendingId)).resolves.toBe(true);
    await expect(retention.compact(x.fence, driver)).resolves.toEqual({ removedOutcomes: 0, removedReleases: 0 });
    await expect(x.effect(pendingId, "accepted")).rejects.toMatchObject({ reason: "operation_already_recorded" });
  });

  it("compacts concurrently in two Node processes while one releases the pending marker", { timeout: 45_000 }, async () => {
    const x = await effectFixture();
    await x.effect(compactedOperation, "accepted", { kernelOperation: compactionProof });
    await x.effect(pendingOperation, "unknown", { kernelOperation: compactionProof });
    for (const id of [compactedOperation, pendingOperation]) x.operationProof.set(id, digest);
    const pending = (await x.gate.pending(x.fence))!;
    const releaser = startCompactionWorker({ root: x.root, kernelHome: x.fence.scope.kernelHome, role: "releaser" });
    const compactor = startCompactionWorker({ root: x.root, kernelHome: x.fence.scope.kernelHome, role: "compactor" });
    const workerRuns = [releaser, compactor];
    const wait = (event: string) => Promise.race([
      waitForCompaction(x.root, event),
      ...workerRuns.map(({ done }) => done.then(({ code, output }) => {
        if (code !== 0) throw new Error(`Compaction worker exited while waiting for ${event}:\n${output}`);
        // Successful exits are expected after a worker signals its last event.
        return new Promise<never>(() => {});
      })),
    ]);
    let replacement;
    try {
      const [firstPid, secondPid] = await Promise.all([wait("releaser-at-key"), wait("compactor-at-key")]);
      expect(Number(firstPid)).toBe(releaser.child.pid);
      expect(Number(secondPid)).toBe(compactor.child.pid);
      expect(new Set([Number(firstPid), Number(secondPid), process.pid]).size).toBe(3);
      await signalCompaction(x.root, "publish-releaser");
      await wait("releaser-at-unlink");
      expect(await x.gate.pending(x.fence)).toEqual(pending);

      await signalCompaction(x.root, "publish-compactor");
      await wait("compactor-compacted");
      expect(await x.gate.pending(x.fence)).toEqual(pending);
      await expect(hasCompactedOperation(x.fence, compactedOperation)).resolves.toBe(true);
      await expect(hasCompactedOperation(x.fence, pendingOperation)).resolves.toBe(false);

      await signalCompaction(x.root, "release-old-marker");
      await wait("old-marker-unlinked");
      await x.effect("replacement-after-compaction", "unknown");
      replacement = await x.gate.pending(x.fence);
      expect(replacement).toMatchObject({ operationId: "replacement-after-compaction" });
      await signalCompaction(x.root, "replacement-reserved");
      for (const run of workerRuns) {
        const result = await run.done;
        expect(result.code, result.output).toBe(0);
      }
    } finally {
      for (const { child } of workerRuns) if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await Promise.all(workerRuns.map(({ done }) => done));
    }
    expect(await x.gate.pending(x.fence)).toEqual(replacement);
    await expect(access(join(x.root, "compactor-at-unlink"))).rejects.toMatchObject({ code: "ENOENT" });
    const restarted = new JournalRetention(new EffectGate(), 0);
    const driver = await x.driver.openV03();
    await restarted.compact(x.fence, driver);
    for (const id of [compactedOperation, pendingOperation]) {
      await expect(hasCompactedOperation(x.fence, id)).resolves.toBe(true);
      await expect(readFile(join(compactionIndex(x.fence), hash(id)), "utf8")).resolves.toBe(hash(id));
    }
    expect((await readdir(compactionIndex(x.fence))).sort()).toEqual([hash(compactedOperation), hash(pendingOperation)].sort());
    expect(await x.gate.pending(x.fence)).toEqual(replacement);
    await expect(restarted.compact(x.fence, driver)).resolves.toEqual({ removedOutcomes: 0, removedReleases: 0 });
  });
});

const compactionWorkerEnv = "P315C_COMPACTION_WORKER";
const compactedOperation = "compaction-contended";
const pendingOperation = "compaction-pending";
const compactionProof = { method: "delivery.resolve", paramsDigest: digest };

function compactionIndex(fence: FenceStore) {
  return join(dirname(fence.directory), `settled-effects-${basename(fence.directory)}`);
}

async function signalCompaction(root: string, event: string, value = "") {
  await privateWrite(join(root, event), value, false);
}

async function waitForCompaction(root: string, event: string) {
  const path = join(root, event);
  const deadline = performance.now() + 15_000;
  for (;;) {
    try { return await readFile(path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (performance.now() >= deadline) throw new Error(`Timed out waiting for compaction event ${event}.`);
      await delay(15);
    }
  }
}

type CompactionWorker = { root: string; kernelHome: string; role: "releaser" | "compactor" };

function startCompactionWorker(input: CompactionWorker): {
  child: ChildProcess; done: Promise<{ code: number | null; output: string }>;
} {
  const vitest = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
  const child = spawn(process.execPath, [vitest, "run", "tests/primary/settlement.test.ts", "--pool=threads",
    "--maxWorkers=1", "-t", "runs the isolated compaction worker"], {
    env: { ...process.env, [compactionWorkerEnv]: JSON.stringify(input) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { output += chunk.toString(); });
  child.on("error", error => { output += String(error); });
  return { child, done: new Promise(resolve => child.once("close", code => resolve({ code, output }))) };
}

const workerInput = process.env[compactionWorkerEnv];
if (workerInput) {
  it("runs the isolated compaction worker", { timeout: 35_000 }, async () => {
    const { root, kernelHome, role } = JSON.parse(workerInput) as CompactionWorker;
    const fence = new FenceStore(root, { installation, swarmId, nodeId, projectRef: "project", kernelHome }, control);
    const worker = role === "releaser" ? await WorkerGeneration.start(root, control()) : undefined;
    const gate = new EffectGate(() => 1000, worker);
    const kernel = new KernelClient({ kernelHome, role: "driver", token, versions: ["0.3"] });
    const tombstone = join(compactionIndex(fence), hash(compactedOperation));
    const { privateWrite: write } = await vi.importActual<typeof import("../../server/shadow/private-files")>("../../server/shadow/private-files");
    const { unlink: remove } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(privateWrite).mockImplementation(async (path, bytes, overwrite) => {
      if (path === tombstone) {
        await signalCompaction(root, `${role}-at-key`, String(process.pid));
        await waitForCompaction(root, `publish-${role}`);
      }
      return write(path, bytes, overwrite);
    });
    vi.mocked(unlink).mockImplementation(async path => {
      if (path !== join(fence.directory, "pending-effect.json")) return remove(path);
      await signalCompaction(root, `${role}-at-unlink`);
      if (role !== "releaser") throw new Error("Compaction attempted to unlink the live marker.");
      await waitForCompaction(root, "release-old-marker");
      await remove(path);
      await signalCompaction(root, "old-marker-unlinked");
      await waitForCompaction(root, "replacement-reserved");
    });
    try {
      await new JournalRetention(gate, 0).compact(fence, await kernel.openV03());
      await signalCompaction(root, `${role}-compacted`);
      if (role === "releaser") {
        const pending = await gate.pending(fence);
        expect(pending?.operationId).toBe(pendingOperation);
        expect(await gate.resolvePending(fence, pending!.journalId, async () => ({
          source: "native", disposition: "accepted", evidence: "verified-original-request",
        }))).toBe(true);
      }
    } finally { await kernel.close(); }
  });
}
