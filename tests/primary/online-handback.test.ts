import { readdirSync } from "node:fs";
import { chmod, lstat, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { KernelV03Params } from "../../server/kernel-client";
import { digestHandback, offlineConsumerOperationId, type HandbackRecord } from "../../server/primary/downgrade";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore } from "../../server/primary/fence-store";
import { onlineConsumerOperationId } from "../../server/primary/online-handback";
import { PrimaryTransition } from "../../server/primary/transition";
import { fakeKernel, nodeId, signedHello, suffix, swarmId } from "../kernel-client/fake-kernel";
import { offlineFixtures } from "../kernel-client/wire-v03-fixtures";
import { enrolmentFixture, operatorId } from "./enrolment-fixture";
import { fillNearCap } from "./handback-fixture";

const installation = "88be64d9-e186-452b-a00f-983638e3c88e";
const digest = "sha256:" + "a".repeat(64);
const operationId = "reviewed-hand-back";
const transitionId = "trn_" + suffix;
const handbackId = "hbk_" + suffix;
const id = (prefix: string, index: number) => `${prefix}_${index.toString().padStart(26, "0")}`;

type Handback = HandbackRecord["handback"];
type ListPart = "lineage" | "intents" | "deliveries";
type Page = Record<string, unknown>;
type Get = KernelV03Params<"swarm.handback.get">;
type Consume = KernelV03Params<"swarm.handback.consume">;
/** Change one page as the host reads it, or lose the connection instead. */
type Edit = (page: Page, params: Get) => void | "drop" | "internal" | "corrupt_store" | "conflict";

const revisions = { control: 1, mode: 1, driver: 4, worker: 2, placement: 1, policy: 3, lineage: 2 };
/** Stop All and a reattach during the drain moved these floors. */
const after = { mode_revision: 2, policy_revision: 4, lineage_revision: 5, driver_epoch: 7 };

function sample(): Handback {
  const { policy, lineage, intents } = structuredClone(offlineFixtures.record.handback) as unknown as Handback;
  return {
    header: {
      handback_id: handbackId, node_id: nodeId, kernel_version: "0.3.0", swarm_id: swarmId, transition_id: transitionId,
      offline: false, committed_at_ms: 100, settled: [], policy_digest: digest, handback_digest: digest, last_origin_seq: 9,
      revisions: {
        mode_revision: { before: revisions.mode, after: after.mode_revision },
        policy_revision: { before: revisions.policy, after: after.policy_revision },
        lineage_revision: { before: revisions.lineage, after: after.lineage_revision },
        placement_revision: { before: revisions.placement, after: revisions.placement },
        driver_epoch: { before: revisions.driver, after: after.driver_epoch },
      },
    },
    policy,
    lineage: Array.from({ length: 5 }, (_, index) => ({ ...lineage[0]!, member_id: `child-${index}` })),
    intents: Array.from({ length: 4 }, (_, index) => ({ ...intents[0]!, intent_id: id("int", index), replay_key: `archive-${index}` })),
    deliveries: Array.from({ length: 3 }, (_, index) => ({
      delivery_id: id("dlv", index), message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq: index + 1 },
      from_member_id: "lead", to_member_id: "child-0", state: { before: "queued", after: "expired" },
      reason: "switch_abandoned", outcome_unknown: false,
    })),
  };
}

/** A committed online hand-back whose receipt the local fence has already recovered. */
async function fixture(handback = sample(), pageSize = 2) {
  const root = await mkdtemp(join(tmpdir(), "online-handback-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  handback.header.handback_digest = digestHandback(handback);
  const handbackDigest = handback.header.handback_digest;
  const gets: Get[] = [];
  const consumes: Consume[] = [];
  let edit: Edit | undefined;
  let consume: "lose-reply" | "fail" | "wrong-reply" | undefined;
  let beforeConsume: () => void = () => {};
  const peer = await fakeKernel({
    discovery: { versions: ["0.3"] },
    hello(frame, connection) {
      connection.reply({ id: frame.id, result: signedHello(frame.params as Parameters<typeof signedHello>[0], { version: "0.3" }) });
    },
    request(frame, connection) {
      const reply = (result: Page) => connection.reply({ id: frame.id, result });
      const refuse = (code: string, reason?: string) =>
        connection.reply({ id: frame.id, error: { code, message: "Fixture refusal", ...(reason && { data: { reason } }) } });
      switch (frame.method) {
        case "swarm.mode.get": return reply({
          record: { authority: "native", native_mode: "shadow", mode_revision: after.mode_revision, driver_epoch: after.driver_epoch,
            worker_generation: revisions.worker + 1, placement_revision: revisions.placement,
            placement: { project_ref: "project", workspace_ref: "workspace" } },
          policy_revision: after.policy_revision, lineage_revision: after.lineage_revision,
          last_transition: { transition_id: transitionId, operation_id: operationId, from: "kernel", to: "native", phase: "committed",
            started_at_ms: 1, drain_deadline_ms: 2, committed_at_ms: 3 },
        });
        case "operation.lookup": return reply({ status: "committed", params_digest: digest,
          result: { ...after, sessions: [], settled: [], handback_id: handbackId, handback_digest: handbackDigest } });
        case "swarm.handback.get": {
          const params = frame.params as Get;
          gets.push(params);
          const page: Page = { handback_digest: handbackDigest };
          if (params.part === "header" || params.part === "policy") page[params.part] = structuredClone(handback[params.part]);
          else {
            const start = params.cursor ? Number(params.cursor.split("_")[1]) : 0;
            const rows = handback[params.part];
            page[params.part] = structuredClone(rows.slice(start, start + pageSize));
            if (start + pageSize < rows.length) page.next_cursor = `${params.part}_${start + pageSize}`;
          }
          const outcome = edit?.(page, params);
          if (outcome === "drop") return connection.socket.destroy();
          if (outcome) return refuse(outcome);
          return reply(page);
        }
        case "swarm.handback.consume": {
          const params = frame.params as Consume;
          consumes.push(params);
          beforeConsume();
          const mode = consume;
          consume = undefined;
          if (mode === "fail") return refuse("internal");
          const { header } = handback;
          if (params.handback_digest !== handbackDigest) return refuse("conflict", "digest_differs");
          if (header.consumed && header.consumed.consumer_operation_id !== params.consumer_operation_id) return refuse("conflict", "already_consumed");
          header.consumed ??= { consumed_at_ms: 200, consumer_operation_id: params.consumer_operation_id };
          if (mode === "lose-reply") return connection.socket.destroy();
          return reply({ handback_id: handbackId, handback_digest: handbackDigest, ...header.consumed,
            ...(mode === "wrong-reply" && { consumer_operation_id: "another" }) });
        }
        default: throw new Error(`Unexpected request ${frame.method}`);
      }
    },
  });
  const scope = { installation, swarmId, nodeId, projectRef: "project", kernelHome: peer.home };
  const enrolment = enrolmentFixture(scope);
  // A fresh store and planner stand for a new plugin process.
  const open = () => {
    const fence = new FenceStore(root, scope, enrolment.control, () => 100);
    return { fence, planner: new PrimaryTransition(fence, new EffectGate(), () => true, enrolment.ports) };
  };
  const { fence, planner } = open();
  await fence.initialize("kernel_primary", revisions);
  await fence.advance(1, { phase: "requested", operatorId, plan: { operationId, target: "shadow", expected: revisions,
    approvalExpiresAt: 1000, paramsDigest: digest, policyDigest: digest, lineageDigest: digest, differencesDigest: digest } });
  await fence.advance(2, { phase: "blocking", barrier: { closedAt: 100, deadline: 200 } });
  await fence.advance(3, { phase: "settling", settlement: { manifestDigest: digest, quiescenceProof: digest, dispositions: [] } });
  await fence.advance(4, { phase: "awaiting_receipt", commitRequest: { transitionId, paramsDigest: digest } });
  const connect = () => peer.client({ versions: ["0.3"], role: "operator" }).openV03();
  const connection = await connect();
  const recovered = await planner.recover(connection);
  if (recovered.state !== "reconciling") throw new Error(`The fixture receipt was not recovered: ${recovered.state}.`);
  const { record } = recovered;
  const saved = async () => (await readdir(fence.directory)).filter(name => name.startsWith("online-handback-"));
  return { handback, handbackDigest, gets, consumes, fence, planner, open, connect, connection, enrolment, record, saved,
    consumerId: onlineConsumerOperationId(scope, transitionId), scope,
    savedPath: async () => join(fence.directory, (await saved())[0]!),
    edit(next?: Edit) { edit = next; },
    onConsume(mode: typeof consume, before: () => void = () => {}) { consume = mode; beforeConsume = before; },
    async expectClosed() {
      expect(await open().fence.read()).toEqual(record);
      expect(enrolment.row().primaryFence).toBe(true);
      expect(enrolment.store.update).not.toHaveBeenCalled();
    } };
}

const slow = { timeout: 20_000 };

it("reads every page, saves the verified record before consuming it, and checks the mirror only afterwards", slow, async () => {
  const x = await fixture();
  let savedFirst = false;
  x.onConsume(undefined, () => { savedFirst = readdirSync(x.fence.directory).some(name => name.startsWith("online-handback-")); });
  const result = await x.planner.consumeHandback(x.connection, x.record.revision);
  const { consumed, ...header } = x.handback.header;
  expect(result).toEqual({ format: 1, handback: { ...x.handback, header }, handback_digest: x.handbackDigest, consumed: null });
  expect(savedFirst).toBe(true);
  expect(consumed).toMatchObject({ consumer_operation_id: x.consumerId });
  expect(x.gets.map(({ part, cursor }) => [part, cursor])).toEqual([
    ["header", undefined], ["policy", undefined], ["lineage", undefined], ["lineage", "lineage_2"], ["lineage", "lineage_4"],
    ["intents", undefined], ["intents", "intents_2"], ["deliveries", undefined], ["deliveries", "deliveries_2"],
  ]);
  const path = await x.savedPath();
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual(result);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  await x.expectClosed();

  const mirror = vi.fn(async () => { expect(x.handback.header.consumed).toBeDefined(); return true; });
  await expect(x.planner.finish(x.connection, x.record.revision, mirror)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
  expect(mirror).toHaveBeenCalled();
  // Only the header is read again. The saved copy supplies the rest.
  expect(x.gets.slice(9).every(({ part }) => part === "header")).toBe(true);
});

it("recovers a lost consume reply after a restart with the same consumer and the saved record", slow, async () => {
  const x = await fixture();
  const mirror = vi.fn(async () => true);
  x.onConsume("lose-reply");
  await expect(x.planner.finish(x.connection, x.record.revision, mirror)).rejects.toMatchObject({ code: "protocol_error" });
  expect(mirror).not.toHaveBeenCalled();
  expect(await x.saved()).toHaveLength(1);
  await x.expectClosed();

  const reads = x.gets.length;
  const { planner } = x.open();
  const connection = await x.connect();
  await expect(planner.recover(connection)).resolves.toEqual({ state: "reconciling", record: x.record });
  await expect(planner.consumeHandback(connection, x.record.revision)).resolves.toMatchObject({ handback_digest: x.handbackDigest });
  expect(x.gets).toHaveLength(reads);
  expect(x.consumes.map(item => item.consumer_operation_id)).toEqual([x.consumerId, x.consumerId]);
  await expect(planner.finish(connection, x.record.revision, mirror)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
});

it("never derives the same consumer for an online and an offline hand-back", () => {
  const scope = { installation, swarmId, nodeId, projectRef: "project", kernelHome: "/kernel" };
  const online = onlineConsumerOperationId(scope, transitionId);
  expect(online).not.toBe(offlineConsumerOperationId(scope, transitionId));
  expect(online.startsWith("handback-online:")).toBe(true);
  expect(offlineConsumerOperationId(scope, transitionId).startsWith("handback:")).toBe(true);
  expect(onlineConsumerOperationId(scope, id("trn", 1))).not.toBe(online);
});

const onPage = (part: ListPart, cursor: string | undefined, change: (page: Page) => void) => (page: Page, params: Get) => {
  if (params.part === part && params.cursor === cursor) change(page);
};
const rows = (page: Page, part: ListPart) => page[part] as unknown[];

it.each([
  ["another part", onPage("intents", undefined, page => { page.deliveries = []; delete page.intents; delete page.next_cursor; })],
  ["another digest on a later page", onPage("lineage", "lineage_2", page => { page.handback_digest = digest; })],
  ["a page set cut short", onPage("lineage", "lineage_2", page => { delete page.next_cursor; })],
  ["a missing row", onPage("deliveries", undefined, page => { rows(page, "deliveries").pop(); })],
  ["an extra row", onPage("intents", "intents_2", page => { rows(page, "intents").push(rows(page, "intents")[0]); })],
  ["a changed row", onPage("lineage", undefined, page => { (rows(page, "lineage")[0] as { depth: number }).depth++; })],
  ["a repeated cursor", onPage("lineage", "lineage_2", page => { page.next_cursor = "lineage_2"; })],
  ["an empty page that promises more", onPage("lineage", "lineage_2", page => { page.lineage = []; })],
  ["a changed policy", (page: Page, { part }: Get) => {
    if (part === "policy") (page.policy as Handback["policy"]).concurrency.expiry_minutes++;
  }],
] satisfies [string, (page: Page, params: Get) => void][])("refuses a record with %s and saves and consumes nothing", slow, async (_label, change) => {
  const x = await fixture();
  const mirror = vi.fn(async () => true);
  x.edit(change);
  await expect(x.planner.finish(x.connection, x.record.revision, mirror)).rejects.toMatchObject({ reason: "handback_mismatch" });
  expect(await x.saved()).toEqual([]);
  expect(x.consumes).toEqual([]);
  expect(mirror).not.toHaveBeenCalled();
  await x.expectClosed();
  // The unchanged record is accepted, so only this change caused the refusal.
  x.edit();
  await expect(x.planner.consumeHandback(x.connection, x.record.revision)).resolves.toMatchObject({ handback_digest: x.handbackDigest });
});

type Header = Handback["header"];
const moved = (["mode", "policy", "lineage", "placement", "driver"] as const).flatMap(name => (["before", "after"] as const).map(moment =>
  [`the ${name} revision ${moment}`, (header: Header) => {
    header.revisions[name === "driver" ? "driver_epoch" : `${name}_revision` as const][moment]++;
  }] as const));

it.each([
  ["the offline flag", header => { header.offline = true; }],
  ["an offline operation", header => { header.operation_id = operationId; }],
  ["a missing transition", header => { delete header.transition_id; }],
  ["another transition", header => { header.transition_id = "trn_" + suffix.slice(0, -1) + "1"; }],
  ["another hand-back ID", header => { header.handback_id = "hbk_" + suffix.slice(0, -1) + "1"; }],
  ["another Swarm", header => { header.swarm_id = "swarm_" + suffix.slice(0, -1) + "1"; }],
  ["another node", header => { header.node_id = "node_" + suffix.slice(0, -1) + "1"; }],
  ...moved,
] satisfies (readonly [string, (header: Header) => void])[])(
  "refuses a header with %s even when its digest is correct, and saves and consumes nothing", slow, async (_label, change) => {
    const handback = sample();
    change(handback.header);
    // The fixture computes the digest after the change, so only the header comparison can refuse this record.
    const x = await fixture(handback);
    const mirror = vi.fn(async () => true);
    await expect(x.planner.finish(x.connection, x.record.revision, mirror)).rejects.toMatchObject({ reason: "handback_mismatch" });
    expect(digestHandback(x.handback)).toBe(x.handbackDigest);
    expect(await x.saved()).toEqual([]);
    expect(x.consumes).toEqual([]);
    expect(mirror).not.toHaveBeenCalled();
    await x.expectClosed();
  });

it("refuses a header that names another digest, and saves and consumes nothing", slow, async () => {
  const x = await fixture();
  x.edit((page, { part }) => { if (part === "header") (page.header as Header).handback_digest = digest; });
  await expect(x.planner.finish(x.connection, x.record.revision, async () => true)).rejects.toMatchObject({ reason: "handback_mismatch" });
  expect(await x.saved()).toEqual([]);
  expect(x.consumes).toEqual([]);
  await x.expectClosed();
});

it.each([
  ["a wrong revision", header => { header.revisions.driver_epoch.after++; }],
  ["another transition", header => { header.transition_id = "trn_" + suffix.slice(0, -1) + "1"; }],
] satisfies [string, (header: Header) => void][])(
  "stays closed when the kernel reports %s in the header it reads again after consumption", slow, async (_label, change) => {
    const x = await fixture();
    await x.planner.consumeHandback(x.connection, x.record.revision);
    const reads = x.gets.length;
    x.edit((page, { part }) => { if (part === "header") change(page.header as Header); });
    await expect(x.planner.finish(x.connection, x.record.revision, async () => true)).rejects.toMatchObject({ reason: "handback_mismatch" });
    // Only the header is read here, so no digest over the whole record can catch the change.
    expect(x.gets.slice(reads).map(({ part }) => part)).toEqual(["header"]);
    await x.expectClosed();
    x.edit();
    await expect(x.planner.finish(x.connection, x.record.revision, async () => true)).resolves.toMatchObject({ phase: "stable" });
  });

it("stays closed and says why when an earlier kernel wrote the record without the last number", slow, async () => {
  const x = await fixture();
  const mirror = vi.fn(async () => true);
  x.edit((_page, { part }) => part === "header" ? "conflict" : undefined);
  for (const planner of [x.planner, x.open().planner]) {
    await expect(planner.finish(x.connection, x.record.revision, mirror)).rejects.toMatchObject({ reason: "handback_number_missing",
      message: expect.stringContaining("last_origin_seq") });
    expect([await x.saved(), x.consumes]).toEqual([[], []]);
    await x.expectClosed();
  }
  expect(mirror).not.toHaveBeenCalled();
});

it("starts over after a connection lost between two pages", slow, async () => {
  const x = await fixture();
  x.edit((_page, { part }) => part === "intents" ? "drop" : undefined);
  await expect(x.planner.consumeHandback(x.connection, x.record.revision)).rejects.toMatchObject({ code: "protocol_error" });
  expect(await x.saved()).toEqual([]);
  expect(x.consumes).toEqual([]);
  await x.expectClosed();
  x.edit();
  await expect(x.open().planner.consumeHandback(await x.connect(), x.record.revision)).resolves.toMatchObject({ handback_digest: x.handbackDigest });
});

it.each([
  ["the first header", "header", undefined, "internal"],
  ["the policy", "policy", undefined, "internal"],
  ["the first page of a list", "intents", undefined, "internal"],
  ["a later page of a list", "lineage", "lineage_2", "internal"],
  ["a list whose stored rows are damaged", "deliveries", undefined, "corrupt_store"],
] as const)("stays closed and names the cause while the kernel cannot serve %s", slow, async (_label, part, cursor, code) => {
  const x = await fixture();
  const mirror = vi.fn(async () => true);
  x.edit((_page, params) => params.part === part && params.cursor === cursor ? code : undefined);
  // Neither a retry nor a restarted plugin may get past it.
  for (const planner of [x.planner, x.planner, x.open().planner]) {
    await expect(planner.finish(x.connection, x.record.revision, mirror)).rejects.toMatchObject({ reason: "handback_unreadable" });
    expect(x.gets.at(-1)).toMatchObject({ part, ...(cursor && { cursor }) });
    expect(await x.saved()).toEqual([]);
    expect(x.consumes).toEqual([]);
    expect(mirror).not.toHaveBeenCalled();
    await x.expectClosed();
  }
  // Once the kernel can serve the record, the same hand-back finishes.
  x.edit();
  await expect(x.open().planner.finish(x.connection, x.record.revision, mirror)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
});

it.each([
  ["items", () => {
    const handback = sample();
    handback.lineage = Array.from({ length: 1792 }, (_, index) => ({ ...handback.lineage[0]!, generation: index + 1 }));
    return { handback, pageSize: 1000 };
  }],
  ["bytes", () => {
    const handback = sample();
    const scope = Array.from({ length: 256 }, (_, index) => index.toString().padStart(1000, "x"));
    const grants = (["files.read", "files.write", "web.fetch"] as const).map(capability => ({ capability, scope }));
    handback.lineage = Array.from({ length: 27 }, (_, index) => ({ ...handback.lineage[0]!, generation: index + 1, grants }));
    return { handback, pageSize: 1 };
  }],
])("refuses a record above the SPEC cap on %s by name", { timeout: 60_000 }, async (_label, build) => {
  const { handback, pageSize } = build();
  const x = await fixture(handback, pageSize);
  await expect(x.planner.consumeHandback(x.connection, x.record.revision)).rejects.toMatchObject({ reason: "handback_too_large" });
  expect(await x.saved()).toEqual([]);
  expect(x.consumes).toEqual([]);
  await x.expectClosed();
});

it.each(["before the read", "between the read and the consume"] as const)(
  "stays closed and says so when another consumer was first, %s", slow, async moment => {
    const x = await fixture();
    const foreign = () => { x.handback.header.consumed = { consumed_at_ms: 150, consumer_operation_id: "another-consumer" }; };
    if (moment === "before the read") foreign(); else x.onConsume(undefined, foreign);
    const mirror = vi.fn(async () => true);
    for (const planner of [x.planner, x.open().planner]) {
      await expect(planner.finish(x.connection, x.record.revision, mirror)).rejects.toMatchObject({ reason: "handback_already_consumed" });
    }
    expect(mirror).not.toHaveBeenCalled();
    await x.expectClosed();
  });

it.each([
  ["fail", { code: "internal" }], ["wrong-reply", { reason: "handback_mismatch" }],
] as const)("keeps the native path closed when the consume answers %s", slow, async (mode, refusal) => {
  const x = await fixture();
  const mirror = vi.fn(async () => true);
  x.onConsume(mode);
  await expect(x.planner.finish(x.connection, x.record.revision, mirror)).rejects.toMatchObject(refusal);
  expect(mirror).not.toHaveBeenCalled();
  await x.expectClosed();
  await expect(x.open().planner.finish(x.connection, x.record.revision, mirror)).resolves.toMatchObject({ phase: "stable", mode: "shadow" });
});

it("does not let the fence finish without the consumption", slow, async () => {
  const x = await fixture();
  const verified = async () => true;
  await expect(x.fence.declarePublication(x.record.revision, x.connection, verified)).rejects.toMatchObject({ reason: "handback_unconsumed" });
  await expect(x.fence.finish(x.record.revision, x.connection, verified)).rejects.toMatchObject({ reason: "handback_unconsumed" });
  await x.expectClosed();
});

const damages = ["truncated", "changed", "consumed", "readable by others", "a symlink"] as const;
/** Save a verified record, stop before its consumption, then damage the copy. */
async function damaged(damage: typeof damages[number]) {
  const x = await fixture();
  x.onConsume("fail");
  await expect(x.planner.consumeHandback(x.connection, x.record.revision)).rejects.toMatchObject({ code: "internal" });
  const path = await x.savedPath();
  const original = await readFile(path, "utf8");
  const target = join(x.fence.root, "link-target");
  await writeFile(target, original, { mode: 0o600 });
  if (damage === "readable by others") await chmod(path, 0o644);
  else if (damage === "truncated") await writeFile(path, original.slice(0, -10));
  else if (damage === "a symlink") {
    await unlink(path);
    await symlink(target, path);
  } else {
    const value = JSON.parse(original) as HandbackRecord;
    if (damage === "changed") value.handback.lineage[0]!.depth++;
    else value.consumed = { consumed_at_ms: 1, consumer_operation_id: x.consumerId };
    await writeFile(path, JSON.stringify(value));
  }
  return { ...x, path, target, original };
}

it.each(damages)("replaces a saved record that is %s with the kernel's verified record", slow, async damage => {
  const x = await damaged(damage);
  const before = await lstat(x.target);
  const reads = x.gets.length;
  await expect(x.open().planner.consumeHandback(x.connection, x.record.revision)).resolves.toMatchObject({ handback_digest: x.handbackDigest });
  expect(x.gets.length).toBeGreaterThan(reads);
  const replaced = await lstat(x.path);
  expect(replaced.isFile()).toBe(true);
  expect(replaced.mode & 0o777).toBe(0o600);
  expect(await readFile(x.path, "utf8")).toBe(x.original);
  // A link is replaced, never followed.
  const after = await lstat(x.target);
  expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
  expect(await readFile(x.target, "utf8")).toBe(x.original);
  expect(x.consumes).toHaveLength(2);
  await x.expectClosed();
});

it.each(["cannot be reached", "cannot serve the record", "returns another record"] as const)("refuses a damaged copy when the kernel %s", slow, async kernel => {
  const x = await damaged("truncated");
  const bytes = await readFile(x.path, "utf8");
  x.edit(kernel === "cannot be reached" ? () => "drop" : kernel === "cannot serve the record" ? () => "internal" : onPage("lineage", undefined, page => { rows(page, "lineage").pop(); }));
  const mirror = vi.fn(async () => true);
  await expect(x.open().planner.finish(x.connection, x.record.revision, mirror)).rejects.toMatchObject({ reason: "saved_handback_invalid" });
  expect(await readFile(x.path, "utf8")).toBe(bytes);
  expect(x.consumes).toHaveLength(1);
  expect(mirror).not.toHaveBeenCalled();
  await x.expectClosed();
});

it("still names another consumer when the copy is damaged", slow, async () => {
  const x = await damaged("truncated");
  x.handback.header.consumed = { consumed_at_ms: 150, consumer_operation_id: "another-consumer" };
  await expect(x.open().planner.consumeHandback(x.connection, x.record.revision)).rejects.toMatchObject({ reason: "handback_already_consumed" });
  expect(x.consumes).toHaveLength(1);
  await x.expectClosed();
});

// The socket has no padding, so this record is as large as its fields allow. SPEC §14.10 caps the lists at 20,157,763 bytes.
it.skipIf(process.env.SWARM_P316D1_MEMORY !== "1")(
  "measures peak RSS while reading, saving and consuming a near-cap online record", { timeout: 60_000 }, async () => {
    const handback = sample();
    fillNearCap(handback);
    const wide = (value: string, length: number) => value.padEnd(length, "x");
    handback.lineage = handback.lineage.map((row, index) => ({ ...row,
      member_id: wide(`child-${index}-`, 64), parent_member_id: wide("parent-", 64) }));
    handback.intents = handback.intents.map((row, index) => ({ ...row, member_id: wide(`child-${index}-`, 64), generation: index + 1,
      replay_key: wide(`intent-${index}-`, 128), binding: { kind: "paseo", agent_id: wide(`agent-${index}-`, 128) },
      expected_session: { session_id: id("sess", index), epoch: 1 } }));
    handback.deliveries = handback.deliveries.map((row, index) => ({ ...row,
      from_member_id: wide("lead-", 64), to_member_id: wide(`child-${index}-`, 64) }));
    // 100 lineage rows stay below the 1 MiB frame.
    const x = await fixture(handback, 100);
    const recordBytes = Buffer.byteLength(JSON.stringify(handback));
    expect(recordBytes).toBeGreaterThan(17 * 1024 * 1024);
    const beforeKiB = process.resourceUsage().maxRSS;
    await expect(x.planner.consumeHandback(x.connection, x.record.revision)).resolves.toMatchObject({ handback_digest: x.handbackDigest });
    const peakKiB = process.resourceUsage().maxRSS;
    expect(x.consumes).toHaveLength(1);
    // The fake kernel runs in this process, so the increase includes its pages and is an upper bound for the plugin.
    console.info(JSON.stringify({ recordBytes, pages: x.gets.length, beforeKiB, peakKiB, increaseKiB: peakKiB - beforeKiB }));
  },
);
