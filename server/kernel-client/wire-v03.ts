// Generated from kernel/protocol/schema/*.json. Edit the protocol schemas instead.
// Regenerate with: node tests/kernel-client/generate-wire-v03.ts --write
import { z } from "zod";

const hasFields = (value: object, keys: readonly string[]) =>
  keys.every(key => Object.hasOwn(value, key));

const common_swarm_id = z.string().regex(new RegExp("^swarm_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "u"));

const authority_swarm_mode_get_params = z.strictObject({
  swarm_id: common_swarm_id,
});

const common_authority = z.enum(["native","kernel"]);

const common_native_mode = z.enum(["off","shadow"]);

const common_uint53 = z.int().min(0).max(9007199254740991);

const common_opaque_ref = z.string().refine(value => [...value].length >= 1).refine(value => [...value].length <= 128).regex(new RegExp("^[A-Za-z0-9._:-]+$", "u"));

const common_placement = z.strictObject({
  project_ref: common_opaque_ref,
  workspace_ref: common_opaque_ref,
});

const common_transition_id = z.string().regex(new RegExp("^trn_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "u"));

const common_idempotency_key = z.string().regex(new RegExp("^[\\x20-\\x7E]{1,128}$", "u"));

const common_operation_id = common_idempotency_key;

const common_timestamp_ms = common_uint53;

const common_auth_method = z.enum(["token","token+passphrase"]);

const authority_transition_view = z.strictObject({
  transition_id: common_transition_id,
  operation_id: common_operation_id,
  from: common_authority,
  to: common_authority,
  phase: z.enum(["fencing_in","draining_out","committed","aborted"]),
  started_at_ms: common_timestamp_ms,
  drain_deadline_ms: common_timestamp_ms,
  committed_at_ms: common_timestamp_ms.optional(),
  auth_method: common_auth_method.optional(),
});

const authority_authority_record = z.strictObject({
  authority: common_authority,
  native_mode: common_native_mode,
  mode_revision: common_uint53,
  driver_epoch: common_uint53,
  worker_generation: common_uint53,
  placement_revision: common_uint53,
  placement: common_placement.optional(),
  transition: authority_transition_view.optional(),
});

const common_handback_id = z.string().regex(new RegExp("^hbk_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "u"));

const common_digest = z.string().regex(new RegExp("^sha256:[0-9a-f]{64}$", "u"));

const authority_handback_ref = z.strictObject({
  handback_id: common_handback_id,
  handback_digest: common_digest,
});

const authority_swarm_mode_get_result = z.strictObject({
  record: authority_authority_record,
  policy_revision: common_uint53,
  lineage_revision: common_uint53,
  last_transition: authority_transition_view.optional(),
  last_handback: authority_handback_ref.optional(),
});

const common_team_id = z.string().regex(new RegExp("^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$", "u"));

const common_cursor = z.string().regex(new RegExp("^[A-Za-z0-9_-]{1,256}$", "u"));

const authority_swarm_list_params = z.strictObject({
  team_id: common_team_id.optional(),
  cursor: common_cursor.optional(),
  limit: z.int().min(1).max(200).optional(),
});

const common_project_id = z.string().regex(new RegExp("^proj_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "u"));

const common_thread_title = z.string().refine(value => [...value].length >= 1).refine(value => [...value].length <= 240).regex(new RegExp("^[^\\u0000-\\u001F\\u007F-\\u009F]+$", "u")).refine(value => Buffer.byteLength(value) <= 240);

const authority_registration = z.strictObject({
  project_ref: common_opaque_ref,
  workspace_ref: common_opaque_ref,
  team_title: common_thread_title,
});

const authority_swarm_list_result = z.strictObject({
  swarms: z.array(z.strictObject({
    swarm_id: common_swarm_id,
    project_id: common_project_id,
    team_id: common_team_id,
    registration: authority_registration.optional(),
    registration_revision: common_uint53,
    registered_at_ms: common_timestamp_ms,
    authority: common_authority,
    native_mode: common_native_mode,
    mode_revision: common_uint53,
    policy_revision: common_uint53,
    lineage_revision: common_uint53,
  })).max(200),
  next_cursor: common_cursor.optional(),
});

const authority_operation_lookup_params = z.strictObject({
  method: z.string().regex(new RegExp("^[a-z][a-z0-9_.]{0,63}$", "u")),
  operation_id: common_operation_id,
});

const authority_operation_lookup_result = z.xor([
  z.strictObject({
    status: z.literal("committed"),
    params_digest: common_digest,
    result: z.looseObject({}),
  }),
  z.strictObject({
    status: z.literal("absent"),
  }),
]);

const authority_driver_attach_params = z.strictObject({
  swarm_id: common_swarm_id,
  worker_generation: common_uint53,
  expected_mode_revision: common_uint53,
  operation_id: common_operation_id,
});

const authority_driver_attach_result = z.strictObject({
  driver_epoch: common_uint53,
  mode_revision: common_uint53,
});

const common_node_id = z.string().regex(new RegExp("^node_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "u"));

const authority_swarm_reconcile_params = z.strictObject({
  swarm_id: common_swarm_id,
  node_id: common_node_id,
  installation_ref: common_opaque_ref,
  expected_registration_revision: common_uint53,
  expected_mode_revision: common_uint53,
  host_scope: z.strictObject({
    project_ref: common_opaque_ref,
    workspace_ref: common_opaque_ref,
    team_title: common_thread_title.optional(),
  }),
  operation_id: common_operation_id,
});

const authority_swarm_reconcile_result = z.strictObject({
  registration_revision: common_uint53,
  reconciled_at_ms: common_timestamp_ms,
});

const common_member_id = z.string().regex(new RegExp("^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$", "u"));

const common_driver_id = z.string().regex(new RegExp("^drv_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "u"));

const authority_swarm_mode_begin_params = z.strictObject({
  swarm_id: common_swarm_id,
  operation_id: common_operation_id,
  to: common_authority,
  native_mode: common_native_mode.optional(),
  expected_mode_revision: common_uint53,
  expected_policy_revision: common_uint53,
  expected_lineage_revision: common_uint53,
  expected_placement_revision: common_uint53,
  expected_driver_epoch: common_uint53,
  drain_timeout_ms: z.int().min(1000).max(3600000),
  host: z.strictObject({
    control_revision: common_uint53,
    worker_ref: common_opaque_ref,
    barrier: z.strictObject({
      closed_at_ms: common_timestamp_ms,
      last_admission_ms: common_timestamp_ms.optional(),
      workers_quiesced: z.boolean(),
    }),
  }),
  manifest_digest: common_digest.optional(),
  manifest_count: z.int().min(0).max(16384).optional(),
  placement: common_placement.optional(),
  import: z.array(common_member_id).max(256).refine(values => new Set(values).size === values.length).optional(),
  parentless_generated: z.array(common_member_id).max(256).refine(values => new Set(values).size === values.length).optional(),
  resulting_policy_digest: common_digest.optional(),
  confirmed_differences: z.array(z.enum(["member_level_lease_authorization","label_routing_recovery","manual_approval_pending","round_robin_order","native_provider_block"])).max(5).refine(values => new Set(values).size === values.length).optional(),
  drivers: z.array(common_driver_id).max(16).refine(values => new Set(values).size === values.length).optional(),
  last_native_seq: z.int().min(0).max(1099511627776).optional(),
}).refine(value => ((!Object.hasOwn(value, "to") || value["to"] === "kernel") ? hasFields(value, ["manifest_digest","manifest_count","placement","import","parentless_generated","resulting_policy_digest","confirmed_differences","drivers","last_native_seq"]) && !(hasFields(value, ["native_mode"])) : hasFields(value, ["native_mode"]) && !((hasFields(value, ["manifest_digest"]) || hasFields(value, ["manifest_count"]) || hasFields(value, ["placement"]) || hasFields(value, ["import"]) || hasFields(value, ["parentless_generated"]) || hasFields(value, ["resulting_policy_digest"]) || hasFields(value, ["confirmed_differences"]) || hasFields(value, ["drivers"]) || hasFields(value, ["last_native_seq"]))))).refine(value => ((!Object.hasOwn(value, "import") || !Array.isArray(value["import"]) || value["import"].length >= 1) && hasFields(value, ["import"]) ? (!Object.hasOwn(value, "drivers") || !Array.isArray(value["drivers"]) || value["drivers"].length >= 1) && hasFields(value, ["drivers"]) : true));

const authority_swarm_mode_begin_result = z.strictObject({
  transition_id: common_transition_id,
  phase: z.enum(["fencing_in","draining_out"]),
  drain_deadline_ms: common_timestamp_ms,
  manifest_digest: common_digest,
  manifest_count: common_uint53,
  driver_epoch: common_uint53,
});

const authority_settlement_item = z.strictObject({
  item_ref: common_opaque_ref,
  kind: z.enum(["message","spawn_proposal","spawn_reservation","archive_batch","session_reservation","other","intent"]),
  disposition: z.enum(["delivered","abandoned","left_native","uncertain","superseded","cleaned"]),
});

const authority_swarm_mode_settle_params = z.strictObject({
  transition_id: common_transition_id,
  operation_id: common_operation_id,
  items: z.array(authority_settlement_item).min(1).max(256),
});

const authority_swarm_mode_settle_result = z.strictObject({
  recorded: common_uint53,
  duplicates: common_uint53,
  total: common_uint53,
});

const common_driver_binding = z.strictObject({
  kind: z.literal("paseo"),
  agent_id: z.string().refine(value => [...value].length >= 1).refine(value => [...value].length <= 128).regex(new RegExp("^[\\x21-\\x7E]+$", "u")).refine(value => Buffer.byteLength(value) <= 128),
});

const authority_swarm_mode_commit_params = z.strictObject({
  transition_id: common_transition_id,
  operation_id: common_operation_id,
  bindings: z.array(z.strictObject({
    member_id: common_member_id,
    driver_id: common_driver_id,
    binding: common_driver_binding,
  })).max(512).optional(),
});

const common_session_id = z.string().regex(new RegExp("^sess_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "u"));

const common_epoch = z.int().min(1).max(9007199254740991);

const common_session_ref = z.strictObject({
  session_id: common_session_id,
  epoch: common_epoch,
});

const common_settlement_reason = z.enum(["member_terminated","switch_abandoned","downgraded","superseded","expired","never_bound","dependency_failed"]);

const authority_swarm_mode_commit_result = z.strictObject({
  mode_revision: common_uint53,
  policy_revision: common_uint53,
  lineage_revision: common_uint53,
  driver_epoch: common_uint53,
  sessions: z.array(z.strictObject({
    member_id: common_member_id,
    session: common_session_ref,
  })).max(512),
  settled: z.array(z.strictObject({
    kind: z.enum(["delivery","intent","proposal"]),
    state: z.string().regex(new RegExp("^[a-z_]{1,32}$", "u")),
    reason: common_settlement_reason.optional(),
    count: common_uint53,
  })).max(64),
  handback_id: common_handback_id.optional(),
  handback_digest: common_digest.optional(),
});

const authority_swarm_handback_get_params = z.strictObject({
  swarm_id: common_swarm_id,
  handback_id: common_handback_id,
  part: z.enum(["header","policy","lineage","intents","deliveries"]),
  cursor: common_cursor.optional(),
});

const authority_handback_header = z.strictObject({
  handback_id: common_handback_id,
  node_id: common_node_id,
  kernel_version: z.string().regex(new RegExp("^[0-9A-Za-z.+-]{1,64}$", "u")),
  swarm_id: common_swarm_id,
  transition_id: common_transition_id.optional(),
  operation_id: common_operation_id.optional(),
  offline: z.boolean(),
  committed_at_ms: common_timestamp_ms,
  revisions: z.strictObject({
    mode_revision: z.strictObject({
      before: common_uint53,
      after: common_uint53,
    }),
    policy_revision: z.strictObject({
      before: common_uint53,
      after: common_uint53,
    }),
    lineage_revision: z.strictObject({
      before: common_uint53,
      after: common_uint53,
    }),
    placement_revision: z.strictObject({
      before: common_uint53,
      after: common_uint53,
    }),
    driver_epoch: z.strictObject({
      before: common_uint53,
      after: common_uint53,
    }),
  }),
  settled: z.array(z.strictObject({
    kind: z.enum(["delivery","intent","proposal"]),
    state: z.string().regex(new RegExp("^[a-z_]{1,32}$", "u")),
    reason: common_settlement_reason.optional(),
    count: common_uint53,
  })).max(64),
  last_origin_seq: common_uint53,
  policy_digest: common_digest,
  handback_digest: common_digest,
  consumed: z.strictObject({
    consumed_at_ms: common_timestamp_ms,
    consumer_operation_id: common_operation_id,
  }).optional(),
});

const common_role_id = z.string().regex(new RegExp("^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$", "u"));

const policy_string_scope = z.array(z.string().refine(value => [...value].length >= 1).refine(value => [...value].length <= 1024).regex(new RegExp("^[^\\u0000-\\u001F\\u007F-\\u009F]+$", "u")).refine(value => Buffer.byteLength(value) <= 1024)).min(1).max(256);

const policy_grant = z.xor([
  z.strictObject({
    capability: z.enum(["files.read","files.write"]),
    scope: policy_string_scope.optional(),
  }),
  z.strictObject({
    capability: z.literal("web.fetch"),
    scope: policy_string_scope.optional(),
  }),
  z.strictObject({
    capability: z.enum(["shell","web.search","swarm.propose","swarm.spawn"]),
  }),
  z.strictObject({
    capability: z.literal("team.message"),
    scope: z.xor([
      z.literal("*"),
      z.array(common_member_id).min(1).max(256).refine(values => new Set(values).size === values.length),
    ]).optional(),
  }),
  z.strictObject({
    capability: z.literal("paseo.read"),
    scope: z.array(z.enum(["list_providers","list_models","inspect_provider"])).min(1).refine(values => new Set(values).size === values.length).optional(),
  }),
]);

const policy_role = z.strictObject({
  role_id: common_role_id,
  grants: z.array(policy_grant).max(32).optional(),
});

const common_provider = z.string().regex(new RegExp("^[a-z][a-z0-9_-]{0,63}$", "u"));

const policy_member = z.strictObject({
  member_id: common_member_id,
  role_id: common_role_id,
  provider: common_provider,
  parent_member_id: common_member_id.optional(),
});

const policy_spawn_policy = z.strictObject({
  auto_approve: z.boolean(),
  max_generated_members: z.int().min(0).max(256),
  max_depth: z.int().min(0).max(16),
  allowed_providers: z.array(common_provider).max(64).refine(values => new Set(values).size === values.length),
  rate: z.strictObject({
    window_minutes: z.int().min(1).max(1440),
    max_spawns: z.int().min(0).max(1000),
  }).optional(),
  out_of_policy: z.enum(["refuse","propose"]).optional(),
});

const policy_policy = z.strictObject({
  format: z.literal(1),
  orchestrator_member_id: common_member_id,
  roles: z.array(policy_role).min(1).max(256),
  members: z.array(policy_member).min(1).max(256),
  concurrency: z.strictObject({
    per_provider: z.record(common_provider, z.int().min(1).max(1024)).refine(value => Object.keys(value).length <= 64),
    expiry_minutes: z.int().min(1).max(10080),
  }),
  spawn_policy: policy_spawn_policy.optional(),
});

const common_lineage_state = z.enum(["admitted","active","terminated"]);

const lifecycle_lineage_record = z.strictObject({
  member_id: common_member_id,
  generation: z.int().min(1).max(9007199254740991),
  parent_member_id: common_member_id,
  provider: common_provider,
  grants: z.array(policy_grant).max(32).optional(),
  depth: z.int().min(1).max(16),
  state: common_lineage_state,
  origin_node: common_node_id,
  admitted_at_ms: common_timestamp_ms,
  activated_at_ms: common_timestamp_ms.optional(),
  terminated_at_ms: common_timestamp_ms.optional(),
  terminated_reason: z.enum(["terminated","removed","stop_all","ancestor_terminated","parent_removed","never_bound","switch_retired"]).optional(),
});

const common_intent_id = z.string().regex(new RegExp("^int_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "u"));

const lifecycle_intent_kind = z.enum(["create","reset","rebind","archive","cleanup","publish","workspace"]);

const common_replay_key = common_idempotency_key;

const lifecycle_intent_state = z.enum(["pending","dispatching","done","failed","uncertain","cancelled"]);

const authority_handback_intent = z.strictObject({
  intent_id: common_intent_id,
  kind: lifecycle_intent_kind,
  member_id: common_member_id.optional(),
  generation: z.int().min(1).max(9007199254740991).optional(),
  expected_session: common_session_ref.optional(),
  binding: common_driver_binding.optional(),
  replay_key: common_replay_key,
  state: z.strictObject({
    before: lifecycle_intent_state,
    after: lifecycle_intent_state,
  }),
  reason: common_settlement_reason.optional(),
  outcome_unknown: z.boolean(),
});

const common_delivery_id = z.string().regex(new RegExp("^dlv_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "u"));

const common_seq = z.int().min(1).max(9007199254740991);

const common_message_id = z.strictObject({
  swarm_id: common_swarm_id,
  origin_node: common_node_id,
  origin_seq: common_seq,
});

const common_delivery_state = z.enum(["admitted","queued","dispatching","handed_off","uncertain","failed","expired"]);

const authority_handback_delivery = z.strictObject({
  delivery_id: common_delivery_id,
  message_id: common_message_id,
  from_member_id: common_member_id,
  to_member_id: common_member_id,
  state: z.strictObject({
    before: common_delivery_state,
    after: common_delivery_state,
  }),
  reason: common_settlement_reason.optional(),
  outcome_unknown: z.boolean(),
});

const authority_swarm_handback_get_result = z.xor([
  z.strictObject({
    handback_digest: common_digest,
    header: authority_handback_header,
  }),
  z.strictObject({
    handback_digest: common_digest,
    policy: policy_policy,
  }),
  z.strictObject({
    handback_digest: common_digest,
    lineage: z.array(lifecycle_lineage_record).max(1791),
    next_cursor: common_cursor.optional(),
  }),
  z.strictObject({
    handback_digest: common_digest,
    intents: z.array(authority_handback_intent).max(2815),
    next_cursor: common_cursor.optional(),
  }),
  z.strictObject({
    handback_digest: common_digest,
    deliveries: z.array(authority_handback_delivery).max(4096),
    next_cursor: common_cursor.optional(),
  }),
]);

const authority_swarm_handback_consume_params = z.strictObject({
  swarm_id: common_swarm_id,
  handback_id: common_handback_id,
  handback_digest: common_digest,
  consumer_operation_id: common_operation_id,
});

const authority_swarm_handback_consume_result = z.strictObject({
  handback_id: common_handback_id,
  handback_digest: common_digest,
  consumed_at_ms: common_timestamp_ms,
  consumer_operation_id: common_operation_id,
});

const common_reason = z.string().refine(value => [...value].length >= 1).refine(value => [...value].length <= 256).regex(new RegExp("^[^\\u0000-\\u001F\\u007F-\\u009F]+$", "u")).refine(value => Buffer.byteLength(value) <= 256);

const authority_swarm_mode_abort_params = z.strictObject({
  transition_id: common_transition_id,
  operation_id: common_operation_id,
  reason: common_reason,
});

const authority_swarm_mode_abort_result = z.strictObject({
  mode_revision: common_uint53,
});

const authority_capability_check_params = z.strictObject({
  swarm_id: common_swarm_id,
  actor: common_session_ref,
  capability: z.enum(["files.read","files.write","web.fetch","shell","web.search","swarm.propose","swarm.spawn","team.message","paseo.read"]),
  scope: z.string().refine(value => [...value].length >= 1).refine(value => [...value].length <= 1024).regex(new RegExp("^[^\\u0000-\\u001F\\u007F-\\u009F]+$", "u")).refine(value => Buffer.byteLength(value) <= 1024).optional(),
  purpose: z.enum(["model_guide.read","model_guide.propose","other"]),
});

const common_as_of = z.strictObject({
  mode_revision: common_uint53,
  policy_revision: common_uint53,
  lineage_revision: common_uint53,
  placement_revision: common_uint53,
  driver_epoch: common_uint53,
  read_at_ms: common_timestamp_ms,
});

const authority_capability_check_result = z.strictObject({
  allowed: z.boolean(),
  actor_epoch: common_epoch,
  as_of: common_as_of,
});

const authority_swarm_status_params = z.strictObject({
  swarm_id: common_swarm_id,
  member_cursor: common_cursor.optional(),
});

const common_occupancy_state = z.enum(["running","awaiting_permission","initializing","idle"]);

const availability_outage_reason = z.enum(["usage_limit","content_refused","overloaded","network","signed_out","runtime_lost","unknown"]);

const availability_retry_after_ms = z.int().min(0).max(604800000);

const availability_member_availability = z.xor([
  z.strictObject({
    state: z.literal("unavailable"),
    reason: availability_outage_reason,
    for_ms: common_uint53,
    retry_after_ms: availability_retry_after_ms.optional(),
    held: common_uint53,
  }),
  z.strictObject({
    state: z.literal("probing"),
    reason: availability_outage_reason,
    for_ms: common_uint53,
    held: common_uint53,
  }),
]);

const authority_swarm_status_result = z.strictObject({
  record: authority_authority_record,
  policy_revision: common_uint53,
  lineage_revision: common_uint53,
  providers: z.array(z.strictObject({
    provider: common_provider,
    cap: z.int().min(1).max(1024).optional(),
    occupied: common_uint53,
    dispatching: common_uint53,
    queued: common_uint53,
    uncertain: common_uint53,
  })).max(64),
  members: z.array(z.strictObject({
    member_id: common_member_id,
    origin: z.enum(["configured","generated"]),
    state: z.enum(["configured","admitted","active","terminated"]),
    generation: z.int().min(1).max(9007199254740991).optional(),
    session: common_session_ref.optional(),
    occupancy: common_occupancy_state.optional(),
    queued_in: common_uint53,
    queued_out: common_uint53,
    availability: availability_member_availability.optional(),
  })).max(512),
  intents: z.strictObject({
    pending: common_uint53,
    dispatching: common_uint53,
    uncertain: common_uint53,
  }),
  attached: z.boolean(),
  as_of: common_as_of,
  members_next_cursor: common_cursor.optional(),
});

const authority_swarm_mode_manifest_params = z.strictObject({
  swarm_id: common_swarm_id,
  transition_id: common_transition_id,
  cursor: common_cursor.optional(),
  limit: z.int().min(1).max(256).optional(),
});

const authority_manifest_entry = z.strictObject({
  item_ref: common_opaque_ref,
  kind: z.enum(["message","intent"]),
  state_at_begin: z.union([
    common_delivery_state,
    lifecycle_intent_state,
  ]),
  outcome_unknown_at_begin: z.boolean(),
  state: z.union([
    common_delivery_state,
    lifecycle_intent_state,
  ]),
  outcome_unknown: z.boolean(),
  reason: common_settlement_reason.optional(),
}).refine(value => ((!Object.hasOwn(value, "kind") || value["kind"] === "message") && hasFields(value, ["kind"]) ? (!Object.hasOwn(value, "state_at_begin") || common_delivery_state.safeParse(value["state_at_begin"]).success) && (!Object.hasOwn(value, "state") || common_delivery_state.safeParse(value["state"]).success) && !(hasFields(value, ["reason"])) : true)).refine(value => ((!Object.hasOwn(value, "kind") || value["kind"] === "intent") && hasFields(value, ["kind"]) ? (!Object.hasOwn(value, "state_at_begin") || lifecycle_intent_state.safeParse(value["state_at_begin"]).success) && (!Object.hasOwn(value, "state") || lifecycle_intent_state.safeParse(value["state"]).success) : true));

const authority_recorded_settlement = z.strictObject({
  item_ref: common_opaque_ref,
  kind: z.enum(["message","spawn_proposal","spawn_reservation","archive_batch","session_reservation","other","intent"]),
  disposition: z.enum(["delivered","abandoned","left_native","uncertain","superseded","cleaned"]),
  recorded_at_ms: common_timestamp_ms,
});

const authority_swarm_mode_manifest_result = z.strictObject({
  transition_id: common_transition_id,
  to: common_authority,
  phase: z.enum(["fencing_in","draining_out"]),
  manifest_digest: common_digest,
  manifest_count: common_uint53,
  recorded: common_uint53.optional(),
  items: z.union([
    z.array(authority_manifest_entry).max(256),
    z.array(authority_recorded_settlement).max(256),
  ]),
  next_cursor: common_cursor.optional(),
  as_of: common_as_of,
});

const lifecycle_member_spawn_params = z.strictObject({
  swarm_id: common_swarm_id,
  parent: common_session_ref,
  member_id: common_member_id,
  provider: common_provider,
  grants: z.array(policy_grant).max(32),
  request_digest: common_digest,
  launch_digest: common_digest,
  prompt_digest: common_digest,
  replay_key: common_replay_key,
  operation_id: common_operation_id,
});

const lifecycle_lineage_member = z.strictObject({
  member_id: common_member_id,
  generation: z.int().min(1).max(9007199254740991),
  parent_member_id: common_member_id,
  provider: common_provider,
  grants: z.array(policy_grant).max(32).optional(),
  depth: z.int().min(1).max(16),
  state: common_lineage_state,
  origin_node: common_node_id,
  admitted_at_ms: common_timestamp_ms,
  activated_at_ms: common_timestamp_ms.optional(),
});

const common_proposal_id = z.string().regex(new RegExp("^prop_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "u"));

const common_operator_id = z.string().regex(new RegExp("^op_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "u"));

const lifecycle_proposal = z.strictObject({
  proposal_id: common_proposal_id,
  parent_member_id: common_member_id,
  member_id: common_member_id,
  provider: common_provider,
  grants: z.array(policy_grant).max(32),
  depth: z.int().min(1).max(16),
  request_digest: common_digest,
  launch_digest: common_digest,
  prompt_digest: common_digest,
  replay_key: common_replay_key,
  reasons: z.array(z.enum(["disabled","count","depth","provider","rate"])).min(1).max(5).refine(values => new Set(values).size === values.length),
  proposal_digest: common_digest,
  state: z.enum(["pending","approved","rejected","expired","superseded"]),
  created_at_ms: common_timestamp_ms,
  expires_at_ms: common_timestamp_ms,
  decided_at_ms: common_timestamp_ms.optional(),
  decided_by: common_operator_id.optional(),
  decision_auth_method: common_auth_method.optional(),
});

const lifecycle_member_spawn_result = z.xor([
  z.strictObject({
    outcome: z.literal("admitted"),
    member: lifecycle_lineage_member,
    intent_id: common_intent_id,
    lineage_revision: common_uint53,
  }),
  z.strictObject({
    outcome: z.literal("pending"),
    proposal: lifecycle_proposal,
  }),
]);

const lifecycle_member_approve_params = z.strictObject({
  swarm_id: common_swarm_id,
  proposal_id: common_proposal_id,
  proposal_digest: common_digest,
  operation_id: common_operation_id,
});

const lifecycle_member_approve_result = z.strictObject({
  member: lifecycle_lineage_member,
  intent_id: common_intent_id,
  lineage_revision: common_uint53,
});

const lifecycle_member_reject_params = z.strictObject({
  swarm_id: common_swarm_id,
  proposal_id: common_proposal_id,
  operation_id: common_operation_id,
});

const lifecycle_member_reject_result = z.strictObject({
  proposal: lifecycle_proposal,
});

const lifecycle_member_terminate_params = z.strictObject({
  swarm_id: common_swarm_id,
  scope: z.enum(["one","remove","stop_all"]),
  actor: common_session_ref.optional(),
  target_member_id: common_member_id.optional(),
  operation_id: common_operation_id,
}).refine(value => ((!Object.hasOwn(value, "scope") || value["scope"] === "one") ? hasFields(value, ["actor","target_member_id"]) : !(hasFields(value, ["actor"])))).refine(value => ((!Object.hasOwn(value, "scope") || value["scope"] === "remove") ? hasFields(value, ["target_member_id"]) : true)).refine(value => ((!Object.hasOwn(value, "scope") || value["scope"] === "stop_all") ? !(hasFields(value, ["target_member_id"])) : true));

const lifecycle_member_terminate_result = z.strictObject({
  terminated: z.array(z.strictObject({
    member_id: common_member_id,
    generation: z.int().min(1).max(9007199254740991),
    reason: z.enum(["terminated","removed","stop_all","ancestor_terminated"]),
  })).max(256),
  intents: z.array(common_intent_id).max(512),
  lineage_revision: common_uint53,
  policy_revision: common_uint53,
});

const lifecycle_lineage_get_params = z.strictObject({
  swarm_id: common_swarm_id,
});

const lifecycle_lineage_get_result = z.strictObject({
  policy_revision: common_uint53,
  lineage_revision: common_uint53,
  members: z.array(lifecycle_lineage_member).max(256),
  as_of: common_as_of,
});

const lifecycle_member_proposals_params = z.strictObject({
  swarm_id: common_swarm_id,
  state: z.enum(["pending","approved","rejected","expired","superseded"]).optional(),
  cursor: common_cursor.optional(),
  limit: z.int().min(1).max(200).optional(),
});

const lifecycle_member_proposals_result = z.strictObject({
  proposals: z.array(lifecycle_proposal).max(200),
  next_cursor: common_cursor.optional(),
});

const lifecycle_member_reset_params = z.strictObject({
  swarm_id: common_swarm_id,
  member_id: common_member_id,
  expected_session: common_session_ref,
  replay_key: common_replay_key,
  operation_id: common_operation_id,
});

const lifecycle_member_reset_result = z.strictObject({
  intent_id: common_intent_id,
});

const lifecycle_placement_change_params = z.strictObject({
  swarm_id: common_swarm_id,
  expected_placement_revision: common_uint53,
  placement: common_placement,
  rebind: z.array(z.strictObject({
    member_id: common_member_id,
    expected_session: common_session_ref,
    replay_key: common_replay_key,
  })).max(512),
  operation_id: common_operation_id,
});

const lifecycle_placement_change_result = z.strictObject({
  placement_revision: common_uint53,
  intents: z.array(z.strictObject({
    member_id: common_member_id,
    intent_id: common_intent_id,
  })).max(512),
});

const lifecycle_driver_intents_params = z.strictObject({
  swarm_id: common_swarm_id,
  max: z.int().min(1).max(64).optional(),
});

const lifecycle_intent = z.strictObject({
  intent_id: common_intent_id,
  swarm_id: common_swarm_id,
  kind: lifecycle_intent_kind,
  member_id: common_member_id.optional(),
  generation: z.int().min(1).max(9007199254740991).optional(),
  origin: z.enum(["spawn","approve","apply","restore","reset","placement","terminate","remove","stop_all","parent_removed","never_bound","superseded"]),
  expected_session: common_session_ref.optional(),
  binding: common_driver_binding.optional(),
  launch_digest: common_digest.optional(),
  prompt_digest: common_digest.optional(),
  placement: common_placement.optional(),
  project_ref: common_opaque_ref.optional(),
  publication_digest: common_digest.optional(),
  depends_on: z.array(common_intent_id).max(2).refine(values => new Set(values).size === values.length).optional(),
  replay_key: common_replay_key,
  state: lifecycle_intent_state,
  lease_epoch: common_uint53,
  outcome_unknown: z.boolean(),
  issued_at_ms: common_timestamp_ms,
  expires_at_ms: common_timestamp_ms,
  settled_at_ms: common_timestamp_ms.optional(),
  reason: common_settlement_reason.optional(),
});

const lifecycle_driver_intents_result = z.strictObject({
  intents: z.array(lifecycle_intent).max(64),
});

const lifecycle_intent_outcome = z.xor([
  z.strictObject({
    kind: z.literal("done"),
    placement: common_placement.optional(),
  }),
  z.strictObject({
    kind: z.literal("refused"),
    retryable: z.boolean(),
    reason: common_reason,
  }),
  z.strictObject({
    kind: z.literal("uncertain"),
  }),
]);

const lifecycle_driver_intent_report_params = z.strictObject({
  intent_id: common_intent_id,
  lease_epoch: z.int().min(1).max(9007199254740991),
  outcome: lifecycle_intent_outcome,
});

const lifecycle_driver_intent_report_result = z.strictObject({
  state: z.enum(["pending","done","failed","uncertain"]),
});

const lifecycle_intent_resolve_params = z.strictObject({
  intent_id: common_intent_id,
  action: z.enum(["abandon","retry"]),
  accept_duplicate: z.boolean().optional(),
  operation_id: common_operation_id,
});

const lifecycle_intent_resolve_result = z.strictObject({
  state: z.enum(["failed","pending"]),
});

const lifecycle_intent_list_params = z.strictObject({
  swarm_id: common_swarm_id,
  state: z.enum(["pending","dispatching","done","failed","uncertain","cancelled"]).optional(),
  member_id: common_member_id.optional(),
  cursor: common_cursor.optional(),
  limit: z.int().min(1).max(200).optional(),
});

const lifecycle_intent_list_result = z.strictObject({
  intents: z.array(lifecycle_intent).max(200),
  next_cursor: common_cursor.optional(),
  as_of: common_as_of,
});

const availability_report_id = z.string().regex(new RegExp("^[\\x20-\\x7E]{1,128}$", "u"));

const availability_driver_availability_params = z.xor([
  z.strictObject({
    swarm_id: common_swarm_id,
    session: common_session_ref,
    report_id: availability_report_id,
    state: z.literal("available"),
  }),
  z.strictObject({
    swarm_id: common_swarm_id,
    session: common_session_ref,
    report_id: availability_report_id,
    state: z.literal("unavailable"),
    reason: availability_outage_reason,
    retry_after_ms: availability_retry_after_ms.optional(),
  }),
]);

const availability_availability_state = z.enum(["available","unavailable","probing"]);

const availability_driver_availability_result = z.strictObject({
  state: availability_availability_state,
  duplicate: z.boolean(),
});

const availability_member_release_params = z.strictObject({
  swarm_id: common_swarm_id,
  member_id: common_member_id,
  operation_id: common_operation_id,
});

const availability_member_release_result = z.strictObject({
  released: z.boolean(),
});

const common_locator = z.string().refine(value => [...value].length >= 1).refine(value => [...value].length <= 4096).regex(new RegExp("^[^\\u0000-\\u001F\\u007F-\\u009F]+$", "u")).refine(value => Buffer.byteLength(value) <= 4096);

const policy_swarm_register_params = z.strictObject({
  locator: common_locator,
  team_id: common_team_id,
  operation_id: common_operation_id,
  registration: authority_registration.optional(),
});

const policy_swarm_register_result = z.strictObject({
  project_id: common_project_id,
  swarm_id: common_swarm_id,
  created: z.boolean(),
});

const policy_plan_entry = z.strictObject({
  action: z.enum(["create","reset","archive"]),
  member_id: common_member_id,
  expected_session: common_session_ref.optional(),
  launch_digest: common_digest.optional(),
  prompt_digest: common_digest.optional(),
  replay_key: common_replay_key,
}).refine(value => ((!Object.hasOwn(value, "action") || ["create","reset"].some(option => option === value["action"])) ? hasFields(value, ["launch_digest","prompt_digest"]) : !((hasFields(value, ["launch_digest"]) || hasFields(value, ["prompt_digest"]))))).refine(value => ((!Object.hasOwn(value, "action") || ["reset","archive"].some(option => option === value["action"])) ? hasFields(value, ["expected_session"]) : !(hasFields(value, ["expected_session"]))));

const policy_policy_commit_params = z.strictObject({
  swarm_id: common_swarm_id,
  expected_revision: common_uint53,
  digest: common_digest,
  policy: policy_policy,
  operation_id: common_operation_id,
  plan: z.array(policy_plan_entry).max(512).optional(),
  publication: z.strictObject({
    publication_digest: common_digest,
    replay_key: common_replay_key,
  }).optional(),
  workspace: z.strictObject({
    project_ref: common_opaque_ref,
    replay_key: common_replay_key,
  }).optional(),
}).refine(value => !Object.hasOwn(value, "publication") || hasFields(value, ["plan"])).refine(value => !Object.hasOwn(value, "workspace") || hasFields(value, ["plan"]));

const policy_policy_commit_result = z.strictObject({
  revision: z.int().min(1).max(9007199254740991),
  policy_digest: common_digest,
  lineage_revision: common_uint53.optional(),
  intents: z.array(z.strictObject({
    member_id: common_member_id,
    intent_id: common_intent_id,
  })).max(1024).optional(),
});

const policy_policy_get_params = z.strictObject({
  swarm_id: common_swarm_id,
});

const policy_policy_get_result = z.strictObject({
  revision: z.int().min(1).max(9007199254740991),
  digest: common_digest,
  policy_digest: common_digest,
  policy: policy_policy,
  committed_at_ms: common_timestamp_ms,
});

const driver_driver_lease_params = z.strictObject({
  max: z.int().min(1).max(64).optional(),
});

const common_duration_ms = common_uint53;

const common_thread_id = z.string().regex(new RegExp("^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$", "u"));

const common_summary = z.string().refine(value => [...value].length >= 1).refine(value => [...value].length <= 480).regex(new RegExp("^[^\\u0000-\\u001F\\u007F-\\u009F]+$", "u")).refine(value => Buffer.byteLength(value) <= 480);

const common_tag = z.enum(["task","question","update","report","blocker","decision"]);

const common_body = z.string().refine(value => [...value].length >= 1).refine(value => [...value].length <= 196608).regex(new RegExp("^[^\\u0000]+$", "u")).refine(value => Buffer.byteLength(value) <= 196608);

const common_delivery_view = z.strictObject({
  delivery_id: common_delivery_id,
  state: common_delivery_state,
  outcome_unknown: z.boolean(),
  expires_at_ms: common_timestamp_ms,
});

const common_message_record = z.strictObject({
  message_id: common_message_id,
  from_member_id: common_member_id,
  to_member_id: common_member_id,
  thread_id: common_thread_id,
  thread_title: common_thread_title.optional(),
  reply_to: common_message_id.optional(),
  summary: common_summary,
  tag: common_tag.optional(),
  body: common_body,
  admitted_at_ms: common_timestamp_ms,
  delivery: common_delivery_view,
});

const driver_lease = z.strictObject({
  delivery_id: common_delivery_id,
  lease_epoch: z.int().min(1).max(9007199254740991),
  lease_ttl_ms: common_duration_ms,
  message: common_message_record,
  recipient: z.strictObject({
    member_id: common_member_id,
    session: common_session_ref,
    binding: common_driver_binding,
  }),
});

const driver_driver_lease_result = z.strictObject({
  leases: z.array(driver_lease).max(64),
});

const driver_outcome = z.xor([
  z.strictObject({
    kind: z.literal("handed_off"),
  }),
  z.strictObject({
    kind: z.literal("refused"),
    retryable: z.boolean(),
    reason: common_reason.optional(),
  }),
  z.strictObject({
    kind: z.literal("uncertain"),
    reason: common_reason.optional(),
  }),
]);

const driver_driver_report_params = z.strictObject({
  delivery_id: common_delivery_id,
  lease_epoch: z.int().min(1).max(9007199254740991),
  outcome: driver_outcome,
});

const driver_driver_report_result = z.strictObject({
  state: common_delivery_state,
});

const driver_session_occupancy = z.strictObject({
  session: common_session_ref,
  state: common_occupancy_state,
});

const driver_driver_reconcile_params = z.strictObject({
  sessions: z.array(driver_session_occupancy).max(1024),
  deliveries: z.array(z.strictObject({
    delivery_id: common_delivery_id,
    lease_epoch: z.int().min(1).max(9007199254740991),
    evidence: z.enum(["handed_off","refused","not_attempted","unknown"]),
  })).max(1024),
  intents: z.array(z.strictObject({
    intent_id: common_intent_id,
    lease_epoch: z.int().min(1).max(9007199254740991),
    evidence: z.enum(["done","refused","not_attempted","unknown"]),
  })).max(1024).optional(),
});

const driver_driver_reconcile_result = z.strictObject({
  resolved: z.array(z.strictObject({
    delivery_id: common_delivery_id,
    state: common_delivery_state,
  })).max(1024),
  stale_sessions: z.array(common_session_ref).max(1024),
});

const driver_driver_occupancy_params = z.strictObject({
  sessions: z.array(driver_session_occupancy).min(1).max(1024),
});

const common_empty = z.strictObject({});

const driver_driver_occupancy_result = common_empty;

const delivery_delivery_resolve_params = z.strictObject({
  swarm_id: common_swarm_id,
  delivery_id: common_delivery_id,
  action: z.enum(["abandon","requeue"]),
  accept_duplicate: z.boolean().optional(),
  operation_id: common_operation_id,
}).refine(value => ((!Object.hasOwn(value, "action") || value["action"] === "abandon") ? !(hasFields(value, ["accept_duplicate"])) : true));

const delivery_delivery_resolve_result = z.strictObject({
  state: z.enum(["failed","queued"]),
});

const message_message_send_params = z.strictObject({
  swarm_id: common_swarm_id,
  from: common_session_ref,
  to: common_member_id,
  thread_id: common_thread_id,
  thread_title: common_thread_title.optional(),
  reply_to: common_message_id.optional(),
  summary: common_summary,
  tag: common_tag.optional(),
  body: common_body,
  idempotency_key: common_idempotency_key,
});

const availability_recipient_availability = z.xor([
  z.strictObject({
    state: z.literal("unavailable"),
    retry_after_ms: availability_retry_after_ms.optional(),
  }),
  z.strictObject({
    state: z.literal("probing"),
  }),
]);

const message_message_send_result = z.strictObject({
  message_id: common_message_id,
  delivery_id: common_delivery_id,
  state: z.literal("admitted"),
  duplicate: z.boolean(),
  recipient_availability: availability_recipient_availability.optional(),
});

const message_message_get_params = z.strictObject({
  message_id: common_message_id,
  viewer: common_session_ref.optional(),
});

const message_message_get_result = z.strictObject({
  message: common_message_record,
  as_of: common_as_of,
});

const message_message_list_params = z.strictObject({
  swarm_id: common_swarm_id,
  viewer: common_session_ref.optional(),
  thread_id: common_thread_id.optional(),
  cursor: common_cursor.optional(),
  limit: z.int().min(1).max(200).optional(),
});

const message_message_list_result = z.strictObject({
  messages: z.array(common_message_record).max(200),
  next_cursor: common_cursor.optional(),
  as_of: common_as_of,
});

const session_session_bind_params = z.strictObject({
  swarm_id: common_swarm_id,
  member_id: common_member_id,
  binding: common_driver_binding,
  operation_id: common_operation_id,
  intent_id: common_intent_id.optional(),
});

const session_session_bind_result = z.strictObject({
  session: common_session_ref,
  revoked: common_session_ref.optional(),
});

const events_lifecycle_available_params = common_empty;

const authority_downgrade_request = z.strictObject({
  swarm_id: common_swarm_id,
  operation_id: common_operation_id,
  native_mode: common_native_mode,
  expected_mode_revision: common_uint53,
  expected_policy_revision: common_uint53,
  expected_lineage_revision: common_uint53,
  expected_placement_revision: common_uint53,
  expected_driver_epoch: common_uint53,
});

const authority_downgrade_receipt = z.strictObject({
  format: z.literal(1),
  receipt_id: common_handback_id,
  swarm_id: common_swarm_id,
  operation_id: common_operation_id,
  handback_digest: common_digest,
});

const authority_handback_record = z.strictObject({
  format: z.literal(1),
  handback: z.strictObject({
    header: authority_handback_header,
    policy: policy_policy,
    lineage: z.array(lifecycle_lineage_record).max(1791),
    intents: z.array(authority_handback_intent).max(2815),
    deliveries: z.array(authority_handback_delivery).max(4096),
  }),
  handback_digest: common_digest,
  consumed: z.xor([
    z.null(),
    z.strictObject({
      consumed_at_ms: common_timestamp_ms,
      consumer_operation_id: common_operation_id,
    }),
  ]),
});

const authority_swarm_show_record = z.strictObject({
  format: z.literal(1),
  mode: authority_swarm_mode_get_result,
  policy: z.xor([
    z.null(),
    policy_policy_get_result,
  ]),
});

const error_spawn_refused_data = z.strictObject({
  reason: z.literal("spawn_refused"),
  reasons: z.array(z.enum(["disabled","count","depth","provider","rate"])).min(1).max(5).refine(values => new Set(values).size === values.length),
  next_available_at_ms: common_timestamp_ms.optional(),
});

const error_forbidden_data = z.xor([
  z.strictObject({
    reason: z.enum(["approval_required","not_live","not_granted","delegation_exceeds","invalid_chain","not_ancestor","configured_target"]),
  }),
  error_spawn_refused_data,
]);

const error_conflict_data = z.strictObject({
  reason: z.enum(["not_kernel_primary","not_native","transition_in_progress","transition_closed","already_in_mode","revision_mismatch","not_attached","attachment_revoked","stale_worker","epoch_advanced","launch_unknown","already_consumed","member_exists","member_busy","proposal_exists","proposal_closed","digest_differs","import_mismatch","parentless_member","settlement_incomplete","drain_pending","intent_required","intent_stale","intent_closed","bind_required","replay_key_in_use","operation_conflict","depth_exceeded","accept_duplicate_required","operator_live"]),
});

const error_invalid_params_data = z.strictObject({
  reason: z.enum(["self_target","generated_member_in_policy","plan_incomplete","plan_invalid","binding_unknown"]),
});

export const wireV03 = {
  "swarm.mode.get": { params: authority_swarm_mode_get_params, result: authority_swarm_mode_get_result, minVersion: "0.3" },
  "swarm.list": { params: authority_swarm_list_params, result: authority_swarm_list_result, minVersion: "0.3" },
  "operation.lookup": { params: authority_operation_lookup_params, result: authority_operation_lookup_result, minVersion: "0.3" },
  "driver.attach": { params: authority_driver_attach_params, result: authority_driver_attach_result, minVersion: "0.3" },
  "swarm.reconcile": { params: authority_swarm_reconcile_params, result: authority_swarm_reconcile_result, minVersion: "0.3" },
  "swarm.mode.begin": { params: authority_swarm_mode_begin_params, result: authority_swarm_mode_begin_result, minVersion: "0.3" },
  "swarm.mode.settle": { params: authority_swarm_mode_settle_params, result: authority_swarm_mode_settle_result, minVersion: "0.3" },
  "swarm.mode.commit": { params: authority_swarm_mode_commit_params, result: authority_swarm_mode_commit_result, minVersion: "0.3" },
  "swarm.handback.get": { params: authority_swarm_handback_get_params, result: authority_swarm_handback_get_result, minVersion: "0.3" },
  "swarm.handback.consume": { params: authority_swarm_handback_consume_params, result: authority_swarm_handback_consume_result, minVersion: "0.3" },
  "swarm.mode.abort": { params: authority_swarm_mode_abort_params, result: authority_swarm_mode_abort_result, minVersion: "0.3" },
  "capability.check": { params: authority_capability_check_params, result: authority_capability_check_result, minVersion: "0.3" },
  "swarm.status": { params: authority_swarm_status_params, result: authority_swarm_status_result, minVersion: "0.3" },
  "swarm.mode.manifest": { params: authority_swarm_mode_manifest_params, result: authority_swarm_mode_manifest_result, minVersion: "0.3" },
  "member.spawn": { params: lifecycle_member_spawn_params, result: lifecycle_member_spawn_result, minVersion: "0.3" },
  "member.approve": { params: lifecycle_member_approve_params, result: lifecycle_member_approve_result, minVersion: "0.3" },
  "member.reject": { params: lifecycle_member_reject_params, result: lifecycle_member_reject_result, minVersion: "0.3" },
  "member.terminate": { params: lifecycle_member_terminate_params, result: lifecycle_member_terminate_result, minVersion: "0.3" },
  "lineage.get": { params: lifecycle_lineage_get_params, result: lifecycle_lineage_get_result, minVersion: "0.3" },
  "member.proposals": { params: lifecycle_member_proposals_params, result: lifecycle_member_proposals_result, minVersion: "0.3" },
  "member.reset": { params: lifecycle_member_reset_params, result: lifecycle_member_reset_result, minVersion: "0.3" },
  "placement.change": { params: lifecycle_placement_change_params, result: lifecycle_placement_change_result, minVersion: "0.3" },
  "driver.intents": { params: lifecycle_driver_intents_params, result: lifecycle_driver_intents_result, minVersion: "0.3" },
  "driver.intent_report": { params: lifecycle_driver_intent_report_params, result: lifecycle_driver_intent_report_result, minVersion: "0.3" },
  "intent.resolve": { params: lifecycle_intent_resolve_params, result: lifecycle_intent_resolve_result, minVersion: "0.3" },
  "intent.list": { params: lifecycle_intent_list_params, result: lifecycle_intent_list_result, minVersion: "0.3" },
  "driver.availability": { params: availability_driver_availability_params, result: availability_driver_availability_result, minVersion: "0.3" },
  "member.release": { params: availability_member_release_params, result: availability_member_release_result, minVersion: "0.3" },
  "swarm.register": { params: policy_swarm_register_params, result: policy_swarm_register_result },
  "policy.commit": { params: policy_policy_commit_params, result: policy_policy_commit_result },
  "policy.get": { params: policy_policy_get_params, result: policy_policy_get_result },
  "driver.lease": { params: driver_driver_lease_params, result: driver_driver_lease_result },
  "driver.report": { params: driver_driver_report_params, result: driver_driver_report_result },
  "driver.reconcile": { params: driver_driver_reconcile_params, result: driver_driver_reconcile_result },
  "driver.occupancy": { params: driver_driver_occupancy_params, result: driver_driver_occupancy_result },
  "delivery.resolve": { params: delivery_delivery_resolve_params, result: delivery_delivery_resolve_result },
  "message.send": { params: message_message_send_params, result: message_message_send_result },
  "message.get": { params: message_message_get_params, result: message_message_get_result },
  "message.list": { params: message_message_list_params, result: message_message_list_result },
  "session.bind": { params: session_session_bind_params, result: session_session_bind_result },
} as const;

export const downgradeCliV03 = {
  downgrade_request: authority_downgrade_request,
  downgrade_receipt: authority_downgrade_receipt,
  handback_record: authority_handback_record,
  swarm_show_record: authority_swarm_show_record,
} as const;

export const wireReasonsV03 = {
  forbidden: error_forbidden_data,
  conflict: error_conflict_data,
  invalid_params: error_invalid_params_data,
} as const;

export const lifecycleAvailableV03 = events_lifecycle_available_params;

export type KernelV03Method = keyof typeof wireV03;
export type KernelV03OnlyMethod = {
  [Method in KernelV03Method]: typeof wireV03[Method] extends { minVersion: "0.3" } ? Method : never
}[KernelV03Method];
export type KernelV03Params<Method extends KernelV03Method> = z.input<typeof wireV03[Method]["params"]>;
export type KernelV03Result<Method extends KernelV03Method> = z.output<typeof wireV03[Method]["result"]>;
export type KernelV03ErrorReason = z.output<(typeof wireReasonsV03)[keyof typeof wireReasonsV03]>["reason"];
