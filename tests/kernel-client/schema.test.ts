import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { protocolDir } from "../../scripts/kernel";
import { isObject } from "../../server/kernel-client/errors";
import { downgradeCliV03, wireV03, wireReasonsV03 } from "../../server/kernel-client/wire-v03";
import { shadowWindowPage } from "../../shared/shadow-rpc";
import { deliveryId, suffix } from "./fake-kernel";
import { fieldValue, vector, vectors, type Vector } from "./fixtures";
import { begin, errorData, kernelBegin, kernelManifestPage, nativeManifestPage, offlineFixtures, pagedStatusFixture, wireFixtures } from "./wire-v03-fixtures";

const root = join(protocolDir(), "schema");
const schemas = readdirSync(root).filter(name => name.endsWith(".json"))
  .map(name => ({
    name: name.replace(/\.json$/, ""),
    schema: JSON.parse(readFileSync(join(root, name), "utf8")) as {
      $id: string; $defs?: Record<string, unknown>;
    },
  }));
const ajv = new Ajv2020({ allErrors: true, strictTypes: false });
ajv.addKeyword({
  keyword: "x-maxUtf8Bytes", type: "string", schemaType: "number",
  validate: (limit: number, value: string) => Buffer.byteLength(value) <= limit,
});
// 0.2 shadow method/version registry and version annotations (SPEC §13); the
// server does not validate them.
ajv.addKeyword({ keyword: "x-methods" });
ajv.addKeyword({ keyword: "x-since" });
for (const { schema } of schemas) ajv.addSchema(schema);
const methods = new Map(schemas.flatMap(({ name, schema }) =>
  Object.keys(schema.$defs ?? {}).filter(key => /\.(params|result)$/.test(key)).map(key => [key, name] as const)));
const schemaIds = new Map(schemas.map(({ name, schema }) => [name, schema.$id] as const));

const envelope = { name: "envelope" };
const discovery = { name: "discovery" };
const common = (key: string) => ({ name: "common", key });
const methodSchema = (key: string) => {
  const name = methods.get(key);
  if (!name) throw new Error(`No schema for ${key}`);
  return { name, key };
};

interface SchemaRef { name: string; key?: string }

function check(ref: SchemaRef, value: unknown, path: string, valid = true) {
  const id = schemaIds.get(ref.name) + (ref.key ? `#/$defs/${ref.key}` : "");
  const validate = ajv.getSchema(id);
  if (!validate) throw new Error(`No schema for ${id}`);
  const result = validate(value);
  expect(result, `${path} (${ref.key ?? ref.name}): ${ajv.errorsText(validate.errors)}`).toBe(valid);
}

const shape = ajv.compile({
  type: "object",
  required: ["id", "spec_section", "applies_to", "description", "input", "expected"],
  properties: {
    id: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)+$" },
    spec_section: { type: "string", minLength: 1 },
    applies_to: { enum: ["client", "kernel", "both"] },
    description: { type: "string", minLength: 1 },
    input: { type: "object" },
    expected: { type: "object" },
  },
  additionalProperties: false,
});

type JsonObject = Record<string, unknown>;

function walk(value: unknown, visit: (object: JsonObject, path: string) => void, path = "") {
  if (Array.isArray(value)) {
    value.forEach((item, index) => walk(item, visit, `${path}/${index}`));
  } else if (isObject(value)) {
    visit(value, path);
    for (const [key, item] of Object.entries(value)) walk(item, visit, `${path}/${key}`);
  }
}

const invalidEnvelopes = new Set([
  "errors-invalid-envelope-id-and-params", "errors-response-both-result-and-error",
  "errors-response-missing-result-and-error", "errors-busy-missing-retry-after",
  "errors-unexpected-data-field-rejected", "errors-unknown-error-code-rejected",
  "errors-unsupported-version-missing-supported",
]);
const invalidParamNames = new Set([
  "max_65_invalid", "limit_0_rejected", "limit_201_rejected",
  "legacy_absent_evidence_rejected_by_schema", "abandon_with_accept_duplicate"
]);
// The switch digest vector also repeats malformed requests in its grant fixtures.
const invalidSwitchBeginOperations: Record<string, ReadonlySet<unknown> | undefined> = {
  "switch-begin-digest": new Set(["op-dup", "op-drv-none", "op-drv-dup"]),
  "switch-message-numbers": new Set(["op-missing", "op-above", "op-negative", "op-fraction", "op-text", "op-null", "op-native"]),
};
const resultParamPlaceholders = new Map<string, unknown>([
  ["cursor", "opaque_cursor"],
  ["from", { session_id: `sess_${suffix}`, epoch: 1 }],
  ["handback_id", `hbk_${suffix}`],
  ["handback_digest", `sha256:${"00".repeat(32)}`],
  ["intent_id", `int_${suffix}`],
  ["lease_epoch", 1],
  ["transition_id", `trn_${suffix}`],
]);

function substituteResults(v: Vector, params: unknown, path: string) {
  if (!isObject(params) || !Object.hasOwn(params, "use_results")) return params;
  const { use_results, ...resolved } = params;
  const match = /^\/input\/(?:cases\/(\d+)\/)?steps\/(\d+)(?:\/|$)/.exec(path);
  const steps = match?.[1] === undefined ? v.input.steps : v.input.cases?.[Number(match[1])]?.steps;
  const label = v.id + path;
  if (!isObject(use_results) || !match || !Array.isArray(steps)) {
    throw new Error(`${label}: use_results must be an object in an input step`);
  }
  const earlier = steps.slice(0, Number(match[2]));
  for (const [name, reference] of Object.entries(use_results)) {
    const source = typeof reference === "string" ? reference.split(".")[0] : undefined;
    if (!source || !earlier.some(step => isObject(step) && step.name === source)) {
      throw new Error(`${label}: use_results must reference an earlier step for ${name}`);
    }
    const placeholder = resultParamPlaceholders.get(name);
    if (placeholder === undefined) throw new Error(`${label}: unsupported use_results parameter ${name}`);
    resolved[name] = placeholder;
  }
  return resolved;
}

const cliStepDirectives = ["offline_downgrade", "swarm_show", "receipt_show", "receipt_consume"] as const;

function checkCliStep(v: Vector, step: JsonObject, path: string) {
  for (const directive of cliStepDirectives) {
    if (!Object.hasOwn(step, directive)) continue;
    const label = `${v.id}${path}/${directive}`;
    const spec = step[directive];
    const params = substituteResults(v, isObject(spec) ? spec.params : undefined, `${path}/${directive}`);
    if (!isObject(params)) throw new Error(`${label}: params must be an object`);
    if (directive === "offline_downgrade") {
      check({ name: "authority", key: "downgrade_request" }, params, label);
    } else if (directive === "swarm_show") {
      expect(Object.keys(params), label).toEqual(["swarm_id"]);
      check(common("swarm_id"), params.swarm_id, label);
    } else if (directive === "receipt_show") {
      expect(Object.keys(params), label).toEqual(["handback_id"]);
      check(common("handback_id"), params.handback_id, label);
    } else {
      // The CLI receipt identifies the original downgrade in addition to the wire consume fields.
      const { operation_id, ...consume } = params;
      check(common("operation_id"), operation_id, label);
      check(methodSchema("swarm.handback.consume.params"), consume, label);
    }
  }
}

function checkPayload(v: Vector, object: JsonObject, path: string) {
  const label = v.id + path;
  if (/^\/input\/(?:cases\/\d+\/)?steps\/\d+$/.test(path)) checkCliStep(v, object, path);
  if (Object.hasOwn(object, "id") && (Object.hasOwn(object, "params") || Object.hasOwn(object, "result") ||
      Object.hasOwn(object, "error") || invalidEnvelopes.has(v.id))) {
    const valid = !invalidEnvelopes.has(v.id);
    check(envelope, object, label, valid);
    if (!valid) return;
  }
  if (typeof object.method === "string" && Object.hasOwn(object, "params")) {
    let params = substituteResults(v, object.params, path);
    if (v.id === "message-list-ordering-filter-and-pagination" && isObject(params) && Object.hasOwn(params, "use_cursor_from")) {
      // Resolve the vector's prior-page reference to an opaque cursor before checking the wire shape.
      const { use_cursor_from, ...wireParams } = params;
      const source = v.input.steps.findIndex((step: JsonObject) => step.name === use_cursor_from);
      expect(source).toBeGreaterThanOrEqual(0);
      expect(source).toBeLessThan(Number(path.split("/").at(-1)));
      expect(v.expected.step_expectations[source].next_cursor_present).toBe(true);
      params = { ...wireParams, cursor: "opaque_cursor" };
    }
    const delegatedCase = v.id === "handshake-delegated-credential-unsupported" &&
      v.input.cases.find((entry: JsonObject) => entry.auth_frame === object);
    const invalid = v.id === "errors-unknown-params-member" ||
      v.id === "handshake-credential-in-hello-params" || v.id === "handshake-invalid-role-rejected" ||
      object.schema_invalid === true || invalidParamNames.has(String(object.name)) ||
      (object.method === "swarm.mode.begin" && isObject(params) &&
        !!invalidSwitchBeginOperations[v.id]?.has(params.operation_id)) ||
      (v.id === "driver-report-wrong-driver-and-outcome-validation" && object.expected_error === "invalid_params") ||
      delegatedCase?.expected?.error_code === "protocol_error";
    check(methodSchema(object.method + ".params"), params, label, !invalid);
  }
  if (typeof object.event === "string") {
    // Direction and recipient authorization are semantic checks; the payload is valid in either direction.
    // The event envelope shape is unchanged in 0.3. Only the name is new to the registry.
    const frame = object.event === "lifecycle.available" ? { ...object, event: "delivery.available" } : object;
    check(envelope, frame, label);
    check(methodSchema(object.event + ".params"), object.params, label);
  }
  if (isObject(object.policy) && object.policy.format === 1) {
    check({ name: "policy", key: "policy" }, object.policy, label + "/policy");
  }
  if (isObject(object.result) && v.id.startsWith("driver-report-")) {
    check(methodSchema("driver.report.result"), object.result, label);
  }
  if (isObject(object.result) && v.id.startsWith("driver-reconcile-")) {
    check(methodSchema("driver.reconcile.result"), object.result, label);
  }
  if ((v.id.startsWith("handshake-") || v.id === "discovery-stale-instance-id-proof-fails") &&
      Object.hasOwn(object, "id") && isObject(object.result)) {
    const method = Object.hasOwn(object.result, "principal") ? "auth" : "hello";
    const invalid = ["handshake-missing-proof-client-aborts", "handshake-max-frame-out-of-bounds-client-aborts"].includes(v.id);
    check(methodSchema(method + ".result"), object.result, label, !invalid);
  }
}

function checkRawFrame(v: Vector) {
  const raw = Buffer.from(v.input.frame_hex, "hex");
  expect(raw.toString("hex")).toBe(v.input.frame_hex);
  if (v.expected.accept) {
    expect(raw.readUInt32BE()).toBe(raw.length - 4);
    const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(4))) as JsonObject;
    check(envelope, payload, v.id);
    // The framing-only boundary and depth fixtures use arbitrary nested or padding params.
    if (v.expected.decoded) {
      if (v.id !== "framing-valid-surrogate-pair-escaped") checkPayload(v, payload, "/input/frame_hex");
      expect(payload).toEqual(v.expected.decoded);
    }
  } else if (raw.length >= 4 && raw.readUInt32BE() === raw.length - 4 && raw.length > 4) {
    // Validate any JSON recoverable from a schema-negative frame. Lossy JSON parse can erase
    // duplicate keys or expose escaped lone surrogates; those are separate framing rules.
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(4)));
    } catch {
      return;
    }
    check(envelope, payload, v.id, !v.id.startsWith("framing-non-object-"));
  }
}

function checkExtraPayloads(v: Vector) {
  const { input, expected, id } = v;
  for (const { steps, checks } of [
    { steps: input.steps, checks: expected.step_expectations },
    ...(input.cases ?? []).map((entry: JsonObject) => ({
      steps: entry.steps, checks: isObject(entry.expected) ? entry.expected.step_expectations : undefined,
    })),
  ]) {
    if (!Array.isArray(steps) || !Array.isArray(checks)) continue;
    // `swarm show` prints its own record; the other commands print a hand-back record.
    const printed = new Map(steps.filter(step => isObject(step) &&
      cliStepDirectives.some(directive => Object.hasOwn(step, directive))).map(step =>
      [step.name, Object.hasOwn(step, "swarm_show") ? "swarm_show_record" : "handback_record"]));
    for (const item of checks) {
      // `error_data` names the exact `data` object of a 0.3 error.
      if (isObject(item) && Object.hasOwn(item, "error_data")) {
        check({ name: "error", key: "error_v0_3" }, { code: item.error_code, message: "refused", data: item.error_data },
          `${id}/${item.name}/error_data`);
      }
      if (isObject(item) && printed.has(item.name) && Object.hasOwn(item, "result")) {
        check({ name: "authority", key: printed.get(item.name)! }, item.result, `${id}/${item.name}/result`);
      }
    }
  }
  if (id.startsWith("discovery-")) {
    for (const field of ["file_content", "base_valid_file", "valid_file_content", "discovery_file"]) {
      if (input[field]) check(discovery, input[field], id + "/input/" + field);
    }
    for (const entry of input.cases ?? []) {
      if (entry.file_content) check(discovery, entry.file_content, id + "/" + entry.name, false);
    }
  }
  if (input.context?.discovery_file) {
    // The handshake fixtures specify only discovery values relevant to the handshake.
    check(discovery, {
      format: 1, endpoint: { transport: "unix", path: "/run/user/1000/test.sock" }, pid: 42,
      ...input.context.discovery_file,
    }, id + "/input/context/discovery_file");
  }
  if (id.startsWith("shadow-")) {
    // 0.2 shadow vectors: request shapes come from the step/case objects; results,
    // observations and the observer auth result are checked here.
    for (const [index, item] of (expected.step_expectations ?? []).entries()) {
      const step = input.steps?.[index];
      if (step && item.result) check(methodSchema(step.method + ".result"), item.result, item.name ?? `${id}/${index}`);
    }
    for (const item of input.cases ?? []) {
      // A case that must be rejected as invalid_params carries deliberately malformed
      // wire input; the runtime assertion is its check, not the schema.
      if (item.expected?.error_code === "invalid_params") continue;
      if (item.auth_result) check({ name: "handshake", key: "auth.result" }, item.auth_result, `${id}/${item.name}`);
      if (item.observation) check({ name: "shadow", key: "observation" }, item.observation, `${id}/${item.name}`);
      for (const observation of item.observations ?? []) {
        check({ name: "shadow", key: "observation" }, observation, `${id}/${item.name}`);
      }
    }
  }

  switch (id) {
    case "handshake-non-canonical-base64url-rejected":
      check(common("base64url32"), input.valid_canonical_example, id);
      for (const entry of input.invalid_values) check(common("base64url32"), entry.value, entry.reason, false);
      break;
    case "handshake-delegated-credential-unsupported":
      for (const entry of input.cases) {
        if (!entry.delegated_generator) continue;
        const params = { delegated: fieldValue({ generator: entry.delegated_generator }) };
        check(envelope, { id: entry.id, method: entry.method, params }, entry.name);
        check(methodSchema("auth.params"), params, entry.name, entry.expected.error_code === "unsupported_credential");
      }
      break;
    case "message-send-field-utf8-byte-and-control-limits":
      for (const entry of input.accepted) check(common(entry.field), fieldValue(entry), id);
      for (const entry of input.rejected_invalid_params) check(common(entry.field), fieldValue(entry), entry.reason, false);
      check(common("body"), input.client_local_pre_send_reject.body_char.repeat(input.client_local_pre_send_reject.body_decoded_bytes), id);
      break;
    case "message-send-idempotency-retry-and-conflict":
      check(methodSchema("message.send.params"), input.base_params, id);
      for (const step of input.steps) {
        // A rebind step issues a new session id; the wire shape is validated with a placeholder.
        const overrides = isObject(step.overrides) && isObject(step.overrides.from) && Object.hasOwn(step.overrides.from, "use_session_from")
          ? { ...step.overrides, from: { session_id: "sess_0123456789ABCDEFGHJKMNPQRS", epoch: 2 } }
          : step.overrides;
        check(methodSchema("message.send.params"), { ...input.base_params, ...overrides }, step.name);
      }
      break;
    case "message-send-valid-admit-and-seq":
      for (const { body_preserved_verbatim, ...result } of expected.results) {
        check(methodSchema("message.send.result"), { delivery_id: deliveryId, ...result }, id);
        if (body_preserved_verbatim !== undefined) check(common("body"), body_preserved_verbatim, id);
      }
      break;
    case "driver-delivery-resolve-operator-guards":
      for (const item of input.cases) {
        check(methodSchema("delivery.resolve.params"), item.params, item.name, item.expected_error !== "invalid_params");
      }
      break;
    case "policy-identifier-validation-and-no-trim":
      for (const value of input.invalid_member_ids) check(common("member_id"), value, id, false);
      for (const value of input.invalid_swarm_ids) check(common("swarm_id"), value, id, false);
      for (const value of input.case_sensitive_distinct_member_ids) check(common("member_id"), value, id);
      break;
    case "policy-policy-commit-valid-and-jcs-digest":
    case "policy-policy-commit-revision-conflict-and-op-idempotency":
    case "driver-lease-concurrency-cap-and-occupancy":
      for (const [index, item] of expected.step_expectations.entries()) {
        const method = input.steps[index].method;
        if (item.result) check(methodSchema(method + ".result"), item.result, item.name);
        if (item.result_fields) {
          // This is a projection, so it does not specify the server-assigned commit time.
          check(methodSchema(method + ".result"), { committed_at_ms: 0, ...item.result_fields }, item.name);
        }
      }
      break;
  }
}

function checkVector(v: Vector) {
  expect(shape(v), ajv.errorsText(shape.errors)).toBe(true);
  if (v.input.frame_hex) checkRawFrame(v);
  walk(v, (object, path) => checkPayload(v, object, path));
  checkExtraPayloads(v);
}

describe("kernel protocol JSON Schema 2020-12", () => {
  it("checks the exact error data a vector expects against the error schema", () => {
    const refused = (error_data: JsonObject): Vector => ({
      id: "error-data-fixture", spec_section: "14.13", applies_to: "kernel", description: "Exact error data",
      input: { cases: [{ steps: [{ name: "spawn" }],
        expected: { step_expectations: [{ name: "spawn", error_code: "forbidden", error_data }] } }] },
      expected: {},
    });
    checkVector(refused({ reason: "not_granted" }));
    checkVector(refused({ reason: "spawn_refused", reasons: ["disabled", "provider"] }));
    for (const wrong of [{ reason: "spawn_refused" }, { reason: "not_granted", reasons: ["disabled"] }, { reason: "unknown" }]) {
      expect(() => checkVector(refused(wrong))).toThrow("/spawn/error_data");
    }
  });

  it("keeps authority runner controls outside wire params and event frames", () => {
    const [params] = wireFixtures["swarm.mode.get"];
    const request = { name: "read", method: "swarm.mode.get", params, advance_ms: 100 };
    const fixture: Vector = {
      id: "authority-runner-controls-fixture", spec_section: "14.12", applies_to: "kernel",
      description: "Authority runner controls prepare the request and check event routing",
      input: { steps: [
        { name: "seed", seed_authority: { [params.swarm_id]: { authority: "kernel", mode_revision: 1 } } },
        request,
      ] },
      expected: { step_expectations: [{
        name: "read", event_versions: ["delivery.available 0.1", "message.state 0.3", "lifecycle.available"],
      }] },
    };
    expect(() => checkVector(fixture)).not.toThrow();
    const invalid = { ...request, params: { ...params, advance_ms: request.advance_ms } };
    expect(() => checkPayload(fixture, invalid, "/input/steps/1")).toThrow(/swarm\.mode\.get\.params.*additional properties/);
  });

  it("substitutes numeric use_results params from an earlier array result", () => {
    const { lease_epoch, ...params } = wireFixtures["driver.intent_report"][0];
    const request = { method: "driver.intent_report", params: {
      ...params, use_results: { lease_epoch: "leases.intents.0.lease_epoch" },
    } };
    const fixture: Vector = {
      id: "numeric-result-reference-fixture", spec_section: "14", applies_to: "both",
      description: "A leased intent supplies the epoch",
      input: { steps: [{ name: "leases" }, request] }, expected: {},
    };
    expect(() => checkPayload(fixture, request, "/input/steps/1")).not.toThrow();
  });

  it("validates protocol event payloads nested in vector expectations", () => {
    const events = [{ event: "lifecycle.available", params: {} }];
    const fixture: Vector = {
      id: "event-payload-fixture", spec_section: "14", applies_to: "both",
      description: "A lifecycle hint has an empty payload",
      input: {}, expected: { step_expectations: [{ events }] },
    };
    const validate = () => walk(fixture, (object, path) => checkPayload(fixture, object, path));
    expect(validate).not.toThrow();
    events[0].params = { unexpected: true };
    expect(validate).toThrow(/lifecycle\.available\.params/);
  });

  it.each(["later", "missing"])("rejects a use_results reference to a %s step", source => {
    const request = { method: "session.bind", params: {
      ...wireFixtures["session.bind"][0], use_results: { intent_id: `${source}.intent_id` },
    } };
    const fixture: Vector = {
      id: "result-reference-fixture", spec_section: "14", applies_to: "both",
      description: "A result reference must come from an earlier step",
      input: { steps: [{ name: "earlier" }, request, { name: "later" }] }, expected: {},
    };
    expect(() => checkPayload(fixture, request, "/input/steps/1")).toThrow("use_results must reference an earlier step");
  });

  it.each(schemas)("validates and compiles $name.json and its definitions", ({ schema }) => {
    expect(ajv.validateSchema(schema), ajv.errorsText(ajv.errors)).toBe(true);
    expect(ajv.getSchema(schema.$id)).toBeTypeOf("function");
    for (const definition of Object.keys(schema.$defs ?? {})) {
      expect(ajv.getSchema(`${schema.$id}#/$defs/${definition}`)).toBeTypeOf("function");
    }
  });

  for (const [method, [params, result]] of Object.entries(wireFixtures)) {
    it(`matches the 0.3 request and result schemas for ${method}`, () => {
      const codec = wireV03[method as keyof typeof wireV03];
      const payloads = [
        { kind: "params", value: params, parser: codec.params },
        { kind: "result", value: result, parser: codec.result },
      ] as const;
      for (const { kind, value, parser } of payloads) {
        const ref = methodSchema(`${method}.${kind}`);
        check(ref, value, method);
        expect(parser.safeParse(value).success).toBe(true);
        const withUnknown = { ...value, unexpected: true };
        check(ref, withUnknown, method, false);
        expect(parser.safeParse(withUnknown).success).toBe(false);
      }
    });
  }

  it("preserves both manifest page shapes and accepts an empty page in either direction", () => {
    const { next_cursor: _cursor, ...nativeLastPage } = nativeManifestPage;
    const nativeItem = nativeManifestPage.items[0]!;
    const recordedItem = kernelManifestPage.items[0]!;
    const maxPage = Array.from({ length: 256 }, (_, index) => ({ ...nativeItem, item_ref: `item-${index}` }));
    const pages = [
      ["draining out", nativeManifestPage, true],
      ["fencing in", kernelManifestPage, true],
      ["recorded exceeds begin count", { ...kernelManifestPage, recorded: kernelManifestPage.manifest_count + 1 }, true],
      ["empty draining out", { ...nativeLastPage, items: [] }, true],
      ["empty fencing in", { ...kernelManifestPage, items: [], recorded: 0 }, true],
      ["at page limit", { ...nativeManifestPage, items: maxPage }, true],
      ["over page limit", { ...nativeManifestPage, items: [...maxPage, nativeItem] }, false],
      ["mixed row shapes", { ...nativeManifestPage, items: [nativeItem, recordedItem] }, false],
      ["unknown state", { ...nativeManifestPage, items: [{ ...nativeItem, state: "unknown" }] }, false],
      ["unknown disposition", { ...kernelManifestPage, items: [{ ...recordedItem, disposition: "unknown" }] }, false],
    ] as const;
    const result = methodSchema("swarm.mode.manifest.result");
    for (const [label, value, valid] of pages) {
      check(result, value, label, valid);
      expect(wireV03["swarm.mode.manifest"].result.safeParse(value).success, label).toBe(valid);
    }
  });

  it("validates both manifest state fields against each row's kind", () => {
    const [message, intent] = nativeManifestPage.items;
    const ref = methodSchema("swarm.mode.manifest.result");
    const codec = wireV03["swarm.mode.manifest"].result;
    const matches = (row: unknown, label: string, valid = true) => {
      const page = { ...nativeManifestPage, items: [row] };
      check(ref, page, label, valid);
      expect(codec.safeParse(page).success, label).toBe(valid);
    };
    for (const field of ["state", "state_at_begin"] as const) {
      for (const state of ["pending", "done", "cancelled"]) {
        matches({ ...message, [field]: state }, `message ${field}=${state}`, false);
      }
      for (const state of ["queued", "handed_off", "admitted"]) {
        matches({ ...intent, [field]: state }, `intent ${field}=${state}`, false);
      }
    }
    for (const state of ["dispatching", "uncertain", "failed"]) {
      matches({ ...message, state, state_at_begin: state }, `message accepts ${state}`);
      matches({ ...intent, state, state_at_begin: state }, `intent accepts ${state}`);
    }
    matches({ ...intent, state: "failed", reason: "member_terminated" }, "terminal intent with reason");
    matches({ ...message, state: "failed", reason: "member_terminated" }, "delivery with reason", false);
  });

  it("keeps the manifest limit optional and enforces its bounds", () => {
    const [params] = wireFixtures["swarm.mode.manifest"];
    const { limit: _limit, cursor: _cursor, ...required } = params;
    const codec = wireV03["swarm.mode.manifest"].params;
    expect(codec.parse(required)).toEqual(required);
    const ref = methodSchema("swarm.mode.manifest.params");
    for (const [label, value, valid] of [
      ["omitted limit", required, true],
      ["minimum limit", { ...required, limit: 1 }, true],
      ["maximum limit", { ...required, limit: 256 }, true],
      ["below minimum", { ...required, limit: 0 }, false],
      ["above maximum", { ...required, limit: 257 }, false],
      ["missing transition", { swarm_id: required.swarm_id }, false],
      ["unexpected operation", { ...required, operation_id: "read" }, false],
    ] as const) {
      check(ref, value, label, valid);
      expect(codec.safeParse(value).success, label).toBe(valid);
    }
  });

  it("matches the driver requirements for beginning a mode switch", () => {
    const { drivers, ...withoutDrivers } = kernelBegin;
    const nativeBegin = { ...begin, to: "native", native_mode: "off" };
    for (const [label, params, valid] of [
      ["kernel import with driver", kernelBegin, true],
      ["kernel import with no drivers", withoutDrivers, false],
      ["kernel import with empty drivers", { ...kernelBegin, drivers: [] }, false],
      ["kernel without import or drivers", { ...withoutDrivers, import: [] }, false],
      ["kernel without import and with empty drivers", { ...kernelBegin, import: [], drivers: [] }, true],
      ["kernel import with duplicate drivers", { ...kernelBegin, drivers: [...drivers, ...drivers] }, false],
      ["native without drivers", nativeBegin, true],
      ["native with empty drivers", { ...nativeBegin, drivers: [] }, false],
    ] as const) {
      check(methodSchema("swarm.mode.begin.params"), params, label, valid);
      expect(wireV03["swarm.mode.begin"].params.safeParse(params).success, label).toBe(valid);
    }
  });

  it("matches the required driver identity of each commit binding", () => {
    const [commit] = wireFixtures["swarm.mode.commit"];
    const { driver_id, ...withoutDriver } = commit.bindings[0];
    for (const [label, binding, valid] of [
      ["binding with driver", { ...withoutDriver, driver_id }, true],
      ["binding with no driver", withoutDriver, false],
      ["binding with invalid driver", { ...withoutDriver, driver_id: "agent-1" }, false],
    ] as const) {
      const params = { ...commit, bindings: [binding] };
      check(methodSchema("swarm.mode.commit.params"), params, label, valid);
      expect(wireV03["swarm.mode.commit"].params.safeParse(params).success, label).toBe(valid);
    }
  });

  it("matches omitted default lineage grants and explicit grant arrays", () => {
    const [, lineage] = wireFixtures["lineage.get"];
    const [member] = lineage.members;
    for (const [label, row, valid] of [
      ["default grants", member, true],
      ["empty grants", { ...member, grants: [] }, true],
      ["explicit grants", { ...member, grants: [{ capability: "swarm.spawn" }] }, true],
      ["null grants", { ...member, grants: null }, false],
      ["non-array grants", { ...member, grants: "swarm.spawn" }, false],
    ] as const) {
      const result = { ...lineage, members: [row] };
      check(methodSchema("lineage.get.result"), result, label, valid);
      expect(wireV03["lineage.get"].result.safeParse(result).success, label).toBe(valid);
      const handback = {
        handback_digest: wireFixtures["swarm.handback.get"][1].handback_digest,
        lineage: [{ ...row, state: "terminated", terminated_at_ms: 101, terminated_reason: "switch_retired" }],
      };
      check(methodSchema("swarm.handback.get.result"), handback, label, valid);
      expect(wireV03["swarm.handback.get"].result.safeParse(handback).success, label).toBe(valid);
    }
  });

  it("matches intent settlement and a switch-back commit receipt", () => {
    const [settle] = wireFixtures["swarm.mode.settle"];
    const wrongKind = { ...settle, items: [{ ...settle.items[1], kind: "lifecycle" }] };
    for (const [params, valid] of [[settle, true], [wrongKind, false]] as const) {
      check(methodSchema("swarm.mode.settle.params"), params, "intent settlement", valid);
      expect(wireV03["swarm.mode.settle"].params.safeParse(params).success).toBe(valid);
    }
    const [, commit] = wireFixtures["swarm.mode.commit"];
    const [consume] = wireFixtures["swarm.handback.consume"];
    const receipt = { ...commit, handback_id: consume.handback_id, handback_digest: consume.handback_digest };
    for (const [result, valid] of [[receipt, true], [{ ...receipt, handback_id: "unknown" }, false]] as const) {
      check(methodSchema("swarm.mode.commit.result"), result, "switch-back receipt", valid);
      expect(wireV03["swarm.mode.commit"].result.safeParse(result).success).toBe(valid);
    }
  });

  it("matches hand-back page kinds, cursor placement and item bounds", () => {
    const [, page] = wireFixtures["swarm.handback.get"];
    const { handback_digest } = page;
    const [request] = wireFixtures["swarm.handback.get"];
    const revision = { before: 1, after: 2 };
    const headerPage = { handback_digest, header: {
      handback_id: request.handback_id, swarm_id: request.swarm_id, node_id: `node_${suffix}`,
      kernel_version: "0.1.0", offline: false, committed_at_ms: 100,
      revisions: {
        mode_revision: revision, policy_revision: revision, lineage_revision: revision,
        placement_revision: revision, driver_epoch: revision,
      },
      settled: [], policy_digest: handback_digest, handback_digest, last_origin_seq: 9,
    } };
    const { last_origin_seq: _number, ...withoutNumber } = headerPage.header;
    const policyPage = { handback_digest, policy: wireFixtures["policy.get"][1].policy };
    const maxIntents = Array.from({ length: 2815 }, () => page.intents[0]);
    const lineageMember = wireFixtures["lineage.get"][1].members[0];
    const maxLineage = Array.from({ length: 1791 }, () => lineageMember);
    for (const [label, result, valid] of [
      ["intents at limit", { ...page, intents: maxIntents }, true],
      ["intents over limit", { ...page, intents: [...maxIntents, page.intents[0]] }, false],
      ["lineage at limit", { handback_digest, lineage: maxLineage }, true],
      ["lineage over limit", { handback_digest, lineage: [...maxLineage, lineageMember] }, false],
      ["empty paginated deliveries", { handback_digest, deliveries: [], next_cursor: "page-3" }, true],
      ["empty paginated lineage", { handback_digest, lineage: [], next_cursor: "page-3" }, true],
      ["policy part", policyPage, true],
      ["policy part with a cursor", { ...policyPage, next_cursor: "page-3" }, false],
      ["header part", headerPage, true],
      ["header part without the last number", { ...headerPage, header: withoutNumber }, false],
      ["header part with a cursor", { ...headerPage, next_cursor: "page-3" }, false],
      ["two parts", { ...page, lineage: [] }, false],
      ["no part", { handback_digest }, false],
      ["no digest", { intents: [] }, false],
    ] as const) {
      check(methodSchema("swarm.handback.get.result"), result, label, valid);
      expect(wireV03["swarm.handback.get"].result.safeParse(result).success, label).toBe(valid);
    }
  });

  it("matches required identity, digest and operation key on hand-back consumption", () => {
    const [params, result] = wireFixtures["swarm.handback.consume"];
    const { consumer_operation_id, ...withoutOperation } = params;
    for (const [label, input, valid] of [
      ["consume", { ...withoutOperation, consumer_operation_id }, true],
      ["consume with no operation key", withoutOperation, false],
      ["consume with bad digest", { ...params, handback_digest: "unknown" }, false],
    ] as const) {
      check(methodSchema("swarm.handback.consume.params"), input, label, valid);
      expect(wireV03["swarm.handback.consume"].params.safeParse(input).success, label).toBe(valid);
    }
    const { handback_id, ...withoutId } = result;
    check(methodSchema("swarm.handback.consume.result"), withoutId, handback_id, false);
    expect(wireV03["swarm.handback.consume"].result.safeParse(withoutId).success).toBe(false);
  });

  it("validates offline downgrade and receipt directives separately from the wire registry", () => {
    const { downgrade, receipt, record } = offlineFixtures;
    const [consume] = wireFixtures["swarm.handback.consume"];
    const show = { params: { use_results: { handback_id: "down.handback.header.handback_id" } } };
    const consumeParams = {
      swarm_id: consume.swarm_id, operation_id: downgrade.operation_id,
      consumer_operation_id: consume.consumer_operation_id,
      use_results: { handback_id: "down.handback.header.handback_id", handback_digest: "show.handback_digest" },
    };
    const fixture: Vector = {
      id: "offline-downgrade-fixture", spec_section: "12.5", applies_to: "kernel",
      description: "The CLI commands validate their inputs and print complete hand-back records",
      input: { steps: [
        { name: "down", offline_downgrade: { operator: "operator", params: downgrade } },
        { name: "show", receipt_show: show },
        { name: "consume", receipt_consume: { params: consumeParams } },
      ] },
      expected: { step_expectations: [
        { name: "down", result: record },
        { name: "show", result_fields: { "handback.intents.0.outcome_unknown": true } },
        { name: "consume", result: { ...record, consumed: { consumed_at_ms: 101, consumer_operation_id: consume.consumer_operation_id } } },
      ] },
    };
    const validate = () => {
      walk(fixture, (object, path) => checkPayload(fixture, object, path));
      checkExtraPayloads(fixture);
    };
    expect(validate).not.toThrow();
    check({ name: "authority", key: "downgrade_receipt" }, receipt, "receipt file");
    check({ name: "authority", key: "downgrade_receipt" }, { ...receipt, extra: true }, "receipt with extra field", false);
    expect(() => checkPayload(fixture, { receipt_consume: { params: {
      ...consumeParams, operation_id: null,
    } } }, "/input/steps/2")).toThrow(/operation_id/);
    expect(() => checkPayload(fixture, { method: "swarm.downgrade", params: downgrade }, "/input/steps/0"))
      .toThrow("No schema for swarm.downgrade.params");
    for (const name of ["swarm.downgrade", "swarm.show", "downgrade_request", "downgrade_receipt", "handback_record",
      "swarm_show_record"]) {
      expect(Object.hasOwn(wireV03, name), name).toBe(false);
    }
  });

  it("validates the record of an offline swarm show against the wire results that it repeats", () => {
    const [, mode] = wireFixtures["swarm.mode.get"];
    const [, policy] = wireFixtures["policy.get"];
    const record = { format: 1, mode, policy };
    const ref = { name: "authority", key: "swarm_show_record" };
    const { policy: _policy, ...withoutPolicy } = record;
    for (const [label, value, valid] of [
      ["a committed policy", record, true],
      ["no policy yet", { ...record, policy: null }, true],
      ["no policy member", withoutPolicy, false],
      ["another format", { ...record, format: 2 }, false],
      ["an extra member", { ...record, extra: true }, false],
      ["no mode", { ...record, mode: null }, false],
      ["a policy with an extra member", { ...record, policy: { ...policy, extra: true } }, false],
    ] as const) {
      check(ref, value, label, valid);
      expect(downgradeCliV03.swarm_show_record.safeParse(value).success, label).toBe(valid);
    }
    const fixture = (params: JsonObject, result: unknown): Vector => ({
      id: "offline-show-fixture", spec_section: "12.5", applies_to: "kernel", description: "swarm show",
      input: { steps: [{ name: "show", swarm_show: { params } }] },
      expected: { step_expectations: [{ name: "show", result }] },
    });
    const validate = (value: Vector) => {
      walk(value, (object, path) => checkPayload(value, object, path));
      checkExtraPayloads(value);
    };
    const swarm_id = wireFixtures["swarm.mode.get"][0].swarm_id;
    expect(() => validate(fixture({ swarm_id }, record))).not.toThrow();
    expect(() => validate(fixture({ swarm_id }, offlineFixtures.record))).toThrow(/offline-show-fixture/);
    expect(() => validate(fixture({ swarm_id, handback_id: "x" }, record))).toThrow(/swarm_show/);
  });

  it("matches optional opaque status member cursors and the 512-member page bound", () => {
    const { params, result } = pagedStatusFixture;
    const codec = wireV03["swarm.status"];
    const members = Array.from({ length: 512 }, (_, index) => ({
      ...result.members[0], member_id: `member-${String(index).padStart(3, "0")}`,
    }));
    for (const [kind, value, valid] of [
      ["params", params, true],
      ["params", { ...params, member_cursor: "not a cursor" }, false],
      ["params", { swarm_id: params.swarm_id, members_next_cursor: result.members_next_cursor }, false],
      ["result", { ...result, members }, true],
      ["result", { ...result, members: [...members, { ...members[0], member_id: "member-512" }] }, false],
      ["result", { ...result, members_next_cursor: "x".repeat(257) }, false],
    ] as const) {
      check(methodSchema(`swarm.status.${kind}`), value, "status member pagination", valid);
      expect(codec[kind].safeParse(value).success).toBe(valid);
    }
  });

  it("accepts optional 0.3 window auth_method and preserves the strict 0.2 window shape", () => {
    const window = vector("shadow-capture-ordering-and-out-of-order").input.fixture.windows[0];
    const ref = { name: "shadow", key: "window_record" };
    check(ref, window, "window without recorded auth");
    expect(shadowWindowPage.safeParse({ windows: [window] }).success).toBe(true);
    for (const auth_method of ["token", "token+passphrase"]) {
      const attributed = { ...window, auth_method };
      check(ref, attributed, auth_method);
      expect(shadowWindowPage.safeParse({ windows: [attributed] }).success).toBe(false);
    }
    check(ref, { ...window, auth_method: null }, "window with null auth method", false);
    check(ref, { ...window, auth_method: "unknown" }, "window with unknown auth method", false);
    check(ref, { ...window, grant_id: "host-grant" }, "window with grant ID", false);
  });

  it("matches the 0.3 error reason sets without extending the 0.1 envelope", () => {
    const ref = { name: "error", key: "error_v0_3" };
    for (const { code, data } of errorData) {
      const error = { code, message: "Refused", data };
      check(ref, error, `${code}/${data.reason}`);
      check({ name: "error" }, error, code, false);
    }
    for (const code of Object.keys(wireReasonsV03)) {
      check(ref, { code, message: "Refused", data: { reason: "unknown_reason" } }, code, false);
    }
  });

  it("rejects C0 and C1 controls in both discovery endpoint variants", () => {
    const { file_content } = vector("discovery-valid-file").input;
    const pipe = vector("discovery-named-pipe-unsupported-on-unix").input.file_content.endpoint;
    for (const control of ["\u0000", "\n", "\u001f", "\u007f", "\u009f"]) {
      const label = `U+${control.charCodeAt(0).toString(16).padStart(4, "0")}`;
      check(discovery, { ...file_content, endpoint: { ...file_content.endpoint, path: file_content.endpoint.path + control } }, label, false);
      check(discovery, { ...file_content, endpoint: { ...pipe, name: pipe.name + control } }, label, false);
    }
  });

  it.each(vectors)("$id", checkVector);
});
