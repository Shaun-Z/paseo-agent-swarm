import type { KernelV03Method, KernelV03Params, KernelV03Result } from "../../server/kernel-client";
import { wireReasonsV03 } from "../../server/kernel-client/wire-v03";
import { admitted, baseSend, deliveryId, nodeId, suffix, swarmId } from "./fake-kernel";

export const scoped = { swarm_id: swarmId };
export const operated = { ...scoped, operation_id: "operation-1" };
const revisions = { mode_revision: 1, policy_revision: 2, lineage_revision: 3, driver_epoch: 4 };
const asOf = { ...revisions, placement_revision: 5, read_at_ms: 6 };
const record = {
  authority: "kernel", native_mode: "shadow", mode_revision: 1,
  driver_epoch: 4, placement_revision: 5, worker_generation: 1,
} as const;
const placement = { project_ref: "project:example", workspace_ref: "workspace:example" };
const registration = { ...placement, team_title: "Example" };
export const digest = "sha256:" + "a".repeat(64);
export const session = { session_id: "sess_" + suffix, epoch: 1 };
const binding = { kind: "paseo", agent_id: "agent-1" } as const;
const driverId = "drv_" + suffix;
const intentId = "int_" + suffix;
const proposalId = "prop_" + suffix;
export const handbackId = "hbk_" + suffix;
const transition = { transition_id: "trn_" + suffix, operation_id: operated.operation_id };
const launch = { launch_digest: digest, prompt_digest: digest, replay_key: "create-child" };
const member = {
  member_id: "child", parent_member_id: "lead", generation: 1, provider: "codex",
  depth: 1, state: "active", origin_node: nodeId, admitted_at_ms: 100,
} as const;
const proposal = {
  ...launch, proposal_id: proposalId, parent_member_id: "lead", member_id: "child", provider: "codex",
  grants: [], depth: 1, request_digest: digest, reasons: ["disabled"], proposal_digest: digest,
  state: "pending", created_at_ms: 100, expires_at_ms: 101,
} as const;
const projectId = "proj_" + suffix;
const policy = {
  format: 1, orchestrator_member_id: "lead", roles: [{ role_id: "role", grants: [] }],
  members: [{ member_id: "lead", role_id: "role", provider: "codex" }],
  concurrency: { per_provider: { codex: 1 }, expiry_minutes: 1 },
} as const;
export const begin = {
  ...operated, expected_mode_revision: 1, expected_policy_revision: 2, expected_lineage_revision: 3,
  expected_driver_epoch: 4, expected_placement_revision: 5, drain_timeout_ms: 60000,
  host: { control_revision: 1, worker_ref: "worker", barrier: { closed_at_ms: 100, workers_quiesced: true } },
};
export const kernelBegin = {
  ...begin, to: "kernel", manifest_digest: digest, manifest_count: 1, placement, import: ["lead"],
  parentless_generated: ["old-child"], resulting_policy_digest: digest,
  confirmed_differences: ["round_robin_order"], drivers: [driverId], last_native_seq: 7,
} satisfies KernelV03Params<"swarm.mode.begin">;
export const admission = { ...admitted(), state: "admitted" } as const;
const message = {
  message_id: admission.message_id, from_member_id: "lead", to_member_id: "child", thread_id: "thread",
  summary: "Fixture", body: "Fixture body", admitted_at_ms: 100,
  delivery: { delivery_id: deliveryId, state: "queued", expires_at_ms: 101, outcome_unknown: false },
} as const;

const manifest = {
  transition_id: transition.transition_id, manifest_digest: digest, manifest_count: 3, as_of: asOf,
};
export const nativeManifestPage = {
  ...manifest, to: "native", phase: "draining_out", items: [{
    item_ref: deliveryId, kind: "message", state_at_begin: "queued", state: "handed_off",
    outcome_unknown_at_begin: false, outcome_unknown: false,
  }, {
    item_ref: intentId, kind: "intent", state_at_begin: "dispatching", state: "uncertain",
    outcome_unknown_at_begin: false, outcome_unknown: true,
  }], next_cursor: "manifest-page-2",
} satisfies KernelV03Result<"swarm.mode.manifest">;
export const kernelManifestPage = {
  ...manifest, to: "kernel", phase: "fencing_in", recorded: 1, items: [
    { item_ref: "outbox-1", kind: "message", disposition: "abandoned", recorded_at_ms: 100 },
  ],
} satisfies KernelV03Result<"swarm.mode.manifest">;

type ReasonCodec = { shape: { reason: { options: readonly string[] } | { value: string } } };
const reasonCodecs: [string, readonly ReasonCodec[]][] = [["forbidden", wireReasonsV03.forbidden.options],
  ["conflict", [wireReasonsV03.conflict]], ["invalid_params", [wireReasonsV03.invalid_params]]];
/** Every reason of a 0.3 error, with the smallest data that the schema accepts for it. */
export const errorData = reasonCodecs.flatMap(([code, codecs]) => codecs.flatMap(({ shape: { reason } }) =>
  ("options" in reason ? reason.options : [reason.value]).map((value): { code: string; data: { reason: string; reasons?: string[] } } =>
    ({ code, data: { reason: value, ...(value === "spawn_refused" && { reasons: ["disabled"] }) } }))));

export const wireFixtures = {
  "swarm.mode.get": [scoped, { record, policy_revision: 2, lineage_revision: 3 }],
  "swarm.list": [{ limit: 5 }, {
    swarms: [{ ...scoped, project_id: projectId, team_id: "team", registration, registration_revision: 1,
      registered_at_ms: 100, authority: "kernel", native_mode: "shadow", mode_revision: 1,
      policy_revision: 2, lineage_revision: 3 }], next_cursor: "page-2",
  }],
  "operation.lookup": [{ method: "swarm.reconcile", operation_id: "original-op" },
    { status: "committed", params_digest: digest, result: { registration_revision: 2 } }],
  "driver.attach": [{ ...operated, worker_generation: 1, expected_mode_revision: 1 }, { mode_revision: 1, driver_epoch: 2 }],
  "swarm.reconcile": [{
    ...operated, node_id: nodeId, installation_ref: "install:fixture", expected_registration_revision: 1,
    expected_mode_revision: 1, host_scope: registration,
  }, { registration_revision: 2, reconciled_at_ms: 100 }],
  "swarm.mode.begin": [kernelBegin, {
    transition_id: transition.transition_id, phase: "fencing_in", driver_epoch: 4, drain_deadline_ms: 100,
    manifest_digest: digest, manifest_count: 1,
  }],
  "swarm.mode.settle": [{ ...transition, items: [
    { item_ref: "outbox-1", kind: "message", disposition: "abandoned" },
    { item_ref: intentId, kind: "intent", disposition: "uncertain" },
  ] }, { recorded: 2, duplicates: 0, total: 2 }],
  "swarm.mode.manifest": [{ ...scoped, transition_id: transition.transition_id, cursor: "manifest-page-1", limit: 2 },
    nativeManifestPage],
  "swarm.mode.commit": [{ ...transition, bindings: [{ member_id: "lead", driver_id: driverId, binding }] },
    { ...revisions, sessions: [], settled: [] }],
  "swarm.mode.abort": [{ ...transition, reason: "Cancel" }, { mode_revision: 1 }],
  "swarm.handback.get": [{ ...scoped, handback_id: handbackId, part: "intents", cursor: "page-2" },
    { handback_digest: digest, intents: [{
      intent_id: intentId, kind: "archive", replay_key: "archive-child",
      state: { before: "dispatching", after: "uncertain" }, outcome_unknown: true,
    }], next_cursor: "page-3" }],
  "swarm.handback.consume": [{ ...scoped, handback_id: handbackId, handback_digest: digest, consumer_operation_id: "consume-1" },
    { handback_id: handbackId, handback_digest: digest, consumed_at_ms: 100, consumer_operation_id: "consume-1" }],
  "capability.check": [{ ...scoped, actor: session, capability: "paseo.read", purpose: "model_guide.read", scope: "models" },
    { allowed: true, actor_epoch: 1, as_of: asOf }],
  "swarm.status": [scoped, {
    record, policy_revision: 2, lineage_revision: 3, providers: [],
    members: [{ member_id: "lead", origin: "configured", state: "configured", queued_in: 1, queued_out: 2 }],
    intents: { pending: 1, dispatching: 0, uncertain: 0 }, attached: true, as_of: asOf,
  }],
  "member.spawn": [{ ...operated, ...launch, parent: session, member_id: "child", provider: "codex", grants: [], request_digest: digest },
    { outcome: "pending", proposal: { ...proposal, grants: [], reasons: ["disabled"] } }],
  "member.approve": [{ ...operated, proposal_id: proposalId, proposal_digest: digest },
    { member: { ...member, grants: [] }, intent_id: intentId, lineage_revision: 4 }],
  "member.reject": [{ ...operated, proposal_id: proposalId }, { proposal: { ...proposal, grants: [], reasons: ["disabled"], state: "rejected" } }],
  "member.terminate": [{ ...operated, scope: "one", actor: session, target_member_id: "child" },
    { terminated: [], intents: [], lineage_revision: 5, policy_revision: 2 }],
  "lineage.get": [scoped, { policy_revision: 2, lineage_revision: 3, members: [member], as_of: asOf }],
  "member.proposals": [{ ...scoped, state: "pending" }, { proposals: [] }],
  "member.reset": [{ ...operated, member_id: "lead", expected_session: session, replay_key: "reset-lead" }, { intent_id: intentId }],
  "placement.change": [{ ...operated, expected_placement_revision: 1, placement,
    rebind: [{ member_id: "lead", expected_session: session, replay_key: "rebind-lead" }] },
    { placement_revision: 2, intents: [{ member_id: "lead", intent_id: intentId }] }],
  "driver.intents": [{ ...scoped, max: 1 }, { intents: [] }],
  "driver.intent_report": [{ intent_id: intentId, lease_epoch: 1, outcome: { kind: "done", placement } }, { state: "done" }],
  "intent.resolve": [{ intent_id: intentId, action: "retry", accept_duplicate: true, operation_id: "resolve-1" }, { state: "pending" }],
  "intent.list": [{ ...scoped, member_id: "lead", cursor: "page-2" }, { intents: [], as_of: asOf }],
  "swarm.register": [{ locator: "/fixture", team_id: "team", operation_id: "register-1", registration },
    { project_id: projectId, swarm_id: swarmId, created: true }],
  "policy.commit": [{
    ...operated, expected_revision: 1, digest, policy: { ...policy, roles: [{ role_id: "role", grants: [] }], members: [...policy.members] },
    plan: [{ action: "create", member_id: "lead", ...launch }],
    publication: { publication_digest: digest, replay_key: "publish" },
    workspace: { project_ref: placement.project_ref, replay_key: "restore" },
  }, { revision: 2, policy_digest: digest, lineage_revision: 3, intents: [{ member_id: "lead", intent_id: intentId }] }],
  "policy.get": [scoped, {
    revision: 2, digest, policy_digest: digest, policy: { ...policy, roles: [{ role_id: "role", grants: [] }], members: [...policy.members] }, committed_at_ms: 100,
  }],
  "session.bind": [{ ...operated, member_id: "lead", binding, intent_id: intentId }, { session }],
  "driver.lease": [{ max: 1 }, { leases: [] }],
  "driver.report": [{ delivery_id: deliveryId, lease_epoch: 1, outcome: { kind: "handed_off" } }, { state: "handed_off" }],
  "driver.occupancy": [{ sessions: [{ session, state: "idle" }] }, {}],
  "driver.reconcile": [{ sessions: [], deliveries: [], intents: [{ intent_id: intentId, lease_epoch: 1, evidence: "done" }] },
    { resolved: [], stale_sessions: [] }],
  "driver.availability": [{ swarm_id: swarmId, session, report_id: "report-1", state: "unavailable", reason: "usage_limit", retry_after_ms: 60_000 },
    { state: "unavailable", duplicate: false }],
  "member.release": [{ ...operated, member_id: "lead" }, { released: true }],
  "delivery.resolve": [{ ...operated, delivery_id: deliveryId, action: "abandon" }, { state: "failed" }],
  "message.send": [baseSend, admission],
  "message.get": [{ message_id: admission.message_id, viewer: session }, { message, as_of: asOf }],
  "message.list": [{ ...scoped, viewer: session }, { messages: [message], as_of: asOf }],
} satisfies { [Method in KernelV03Method]: [KernelV03Params<Method>, KernelV03Result<Method>] };

const [statusParams, statusResult] = wireFixtures["swarm.status"];
export const pagedStatusFixture = {
  params: { ...statusParams, member_cursor: "opaque_member_page_2" },
  result: { ...statusResult, members_next_cursor: "opaque_member_page_3" },
};

const handbackRevision = { before: 1, after: 2 };
export const offlineFixtures = {
  downgrade: {
    ...operated, native_mode: "shadow",
    expected_mode_revision: 1, expected_policy_revision: 2, expected_lineage_revision: 3,
    expected_placement_revision: 5, expected_driver_epoch: 4,
  },
  receipt: {
    format: 1, receipt_id: handbackId, ...operated, handback_digest: digest,
  },
  record: {
    format: 1, handback_digest: digest, consumed: null,
    handback: {
      header: {
        ...operated, transition_id: transition.transition_id, node_id: nodeId, kernel_version: "0.1.0",
        handback_id: handbackId, offline: true, committed_at_ms: 100,
        revisions: {
          mode_revision: handbackRevision, policy_revision: handbackRevision, lineage_revision: handbackRevision,
          placement_revision: handbackRevision, driver_epoch: handbackRevision,
        },
        settled: [], policy_digest: digest, handback_digest: digest, last_origin_seq: 9,
      },
      policy: wireFixtures["policy.get"][1].policy, lineage: [member],
      intents: wireFixtures["swarm.handback.get"][1].intents, deliveries: [],
    },
  },
};

