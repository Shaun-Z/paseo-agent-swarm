import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { KernelClientError, type KernelMethod } from "../../server/kernel-client";
import { FRAME_MAX, FrameDecoder, PRE_AUTH_MAX, encodeFrame, serializeObject } from "../../server/kernel-client/framing";
import { canonicalBytes, helloTranscript, type Hello } from "../../server/kernel-client/handshake";
import { admitted, baseSend, deliveryId, fakeKernel, principal, signedHello, swarmId, token } from "./fake-kernel";
import { fieldValue, vectors, type Vector } from "./fixtures";
import { runDiscoveryVector } from "./discovery-vectors";

vi.mock("node:fs/promises", async importOriginal => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, open: vi.fn(original.open) };
});

function framing(v: Vector) {
  const { max_frame, frame_hex } = v.input;
  const raw = Buffer.from(frame_hex, "hex");
  const decoder = new FrameDecoder(max_frame);
  const frames: Array<Record<string, unknown>> = [];
  const decode = () => {
    for (let offset = 0; offset < raw.length; offset += 13) {
      decoder.push(raw.subarray(offset, offset + 13), value => frames.push(value));
    }
    decoder.end();
  };
  if (!v.expected.accept) {
    const alloc = vi.spyOn(Buffer, "allocUnsafe");
    try {
      expect(decode).toThrow(expect.objectContaining({ code: v.expected.error_code }));
      expect(frames).toEqual([]);
      if (v.expected.reject_before_alloc) expect(alloc).not.toHaveBeenCalled();
    } finally {
      alloc.mockRestore();
    }
  } else {
    decode();
    expect(frames).toHaveLength(1);
    if (v.expected.decoded) expect(frames[0]).toEqual(v.expected.decoded);
    const encoded = encodeFrame(frames[0], max_frame);
    expect(encoded.readUInt32BE()).toBe(encoded.length - 4);
    if (v.expected.decoded) expect(encoded).toEqual(raw);
    if (v.id === "framing-preauth-limit-exact") expect(raw.readUInt32BE()).toBe(PRE_AUTH_MAX);
  }
}

async function errors(v: Vector) {
  const responses = v.input.responses ?? [v.input.response];
  for (const response of responses) {
    const fake = await fakeKernel({
      request(frame, connection) {
        connection.reply({ ...response, id: frame.id });
      },
    });
    const client = fake.client();
    const expectedCode = v.expected.all_valid ? response.error.code : v.expected.error_code;
    const details = response.error?.data;
    await expect(client.request("policy.get", { swarm_id: swarmId })).rejects.toMatchObject({
      code: expectedCode,
      ...(expectedCode === "busy" && { retryAfterMs: details.retry_after_ms }),
      ...(expectedCode === "unsupported_version" && { supportedVersions: details.supported }),
    });
    expect(fake.received[0].frames).toHaveLength(3);
    if (v.expected.close_connection || expectedCode === "protocol_error") await fake.received[0].closed;
  }
  if (v.expected.count) expect(responses).toHaveLength(v.expected.count);
}

async function handshake(v: Vector) {
  for (const { steps } of v.input.cases ?? [v.input]) {
    const hello = steps[0].frame.params as Hello;
    const helloReply = steps[1]?.frame ?? v.expected.kernel_response;
    const authReply = steps[3]?.frame;
    const discovery = v.input.context.discovery_file;
    const shouldSign = v.expected.authenticated || ["handshake-stale-instance-id-client-aborts",
      "handshake-version-not-in-client-list-client-aborts"].includes(v.id);
    if (Object.hasOwn(helloReply, "result") && shouldSign) {
      const transcript = helloTranscript(hello, helloReply.result);
      const proof = createHmac("sha256", Buffer.from(discovery.discovery_secret, "base64url"))
        .update(transcript).digest("base64url");
      expect(proof).toBe(helloReply.result.proof);
      if (v.expected.transcript_hex) expect(transcript.toString("hex")).toBe(v.expected.transcript_hex);
      if (v.expected.proof) expect(proof).toBe(v.expected.proof);
    }

    const fake = await fakeKernel({
      discovery,
      hello(frame, connection) {
        const result = shouldSign ? signedHello(frame.params as Hello, helloReply.result, discovery.discovery_secret)
          : helloReply.result;
        connection.reply(result ? { id: frame.id, result } : { id: frame.id, error: helloReply.error });
      },
      auth: (frame, connection) => connection.reply({ id: frame.id, result: authReply?.result ?? principal(hello.role) }),
    });
    const client = fake.client({ role: hello.role, versions: hello.versions, capabilities: hello.capabilities });
    if (v.expected.authenticated) {
      await expect(client.connect()).resolves.toMatchObject({ principal: v.expected.principal, scopes: v.expected.scopes,
        maxFrame: helloReply.result.max_frame, capabilities: helloReply.result.capabilities, version: helloReply.result.version });
      expect(fake.received[0].frames[1]).toEqual(steps[2].frame);
    } else {
      const code = helloReply.error?.code ??
        (v.id.includes("stale-instance") || v.id.includes("bad-proof") ? "kernel_unavailable"
          : v.id.includes("version-not-in") ? "unsupported_version" : "protocol_error");
      await expect(client.connect()).rejects.toMatchObject({ code,
        ...(helloReply.error && { supportedVersions: helloReply.error.data.supported }) });
      await fake.received[0].closed;
      expect(fake.received[0].frames.slice(1)).toEqual(v.expected.client_frames_sent_after);
      const received = Buffer.concat(fake.received[0].bytes);
      expect(received).toEqual(encodeFrame({ ...fake.received[0].frames[0] }, PRE_AUTH_MAX));
      expect(received.includes(Buffer.from(token))).toBe(false);
    }
    const { client_nonce, ...sentHello } = fake.received[0].frames[0].params;
    const { client_nonce: fixtureNonce, ...expectedHello } = hello;
    expect(sentHello).toEqual(expectedHello);
    expect(canonicalBytes(client_nonce)).toHaveLength(32);
    expect(client_nonce).not.toBe(fixtureNonce);
  }
}

const operations: Record<string, (vector: Vector) => Promise<void> | void> = {
  "handshake-non-canonical-base64url-rejected": async v => {
    expect(canonicalBytes(v.input.valid_canonical_example)).toHaveLength(32);
    for (const { value } of v.input.invalid_values) {
      expect(canonicalBytes(value)).toBeUndefined();
      const fake = await fakeKernel({ discovery: { discovery_secret: value } });
      await expect(fake.client().connect()).rejects.toMatchObject({ code: "kernel_unavailable" });
      expect(fake.received).toHaveLength(0);
    }
  },
  "driver-events-envelope-and-scoping": async v => {
    const onEvent = vi.fn();
    const fake = await fakeKernel({ request(frame, connection) {
      for (const event of v.input.valid_kernel_events) connection.reply(event);
      connection.reply({ id: frame.id, result: { leases: [] } });
    } });
    const client = fake.client({ onEvent });
    await client.request("driver.lease", { max: 1 });
    expect(onEvent.mock.calls.flat()).toEqual(v.input.valid_kernel_events);
    // The request-only client API cannot send an event. The kernel owns recipient scoping.
    await expect(client.request(v.input.invalid_client_to_kernel_event.event as KernelMethod, {}))
      .rejects.toMatchObject({ code: "invalid_params" });
    expect(fake.received[0].frames).toHaveLength(3);
  },
  "driver-reconcile-missing-queue-row-is-unknown": async v => {
    const cases = v.input.cases;
    let index = 0;
    const fake = await fakeKernel({ request(frame, connection) {
      const { expected } = cases[index++];
      connection.reply(expected.error_code ? { id: frame.id, error: { code: expected.error_code, message: "Bad evidence" } }
        : { id: frame.id, result: { resolved: [], stale_sessions: [] } });
    } });
    const client = fake.client({ capabilities: v.input.driver_capabilities });
    for (const scenario of cases) {
      const operation = scenario.method ? scenario : scenario.operations.find((entry: { method?: string }) => entry.method);
      const result = client.request(operation.method as KernelMethod, operation.params);
      if (scenario.expected.error_code) await expect(result).rejects.toMatchObject({ code: scenario.expected.error_code });
      else await expect(result).resolves.toEqual({ resolved: [], stale_sessions: [] });
      expect(fake.received[0].frames.at(-1)?.params).toEqual(operation.params);
      if (scenario.driver_must_report_evidence) {
        expect(operation.params.deliveries[0].evidence).toBe(scenario.driver_must_report_evidence);
      }
    }
  },
  "driver-reconcile-refused-from-dispatching-and-uncertain": async v => {
    const fake = await fakeKernel({ request(frame, connection) {
      connection.reply({ id: frame.id, result: v.expected.result });
    } });
    const { method, params } = v.input.request;
    await expect(fake.client().request(method, params)).resolves.toEqual(v.expected.result);
    expect(fake.received[0].frames.at(-1)).toMatchObject({ method, params });
    // Durable evidence and state transitions are obligations of the driver and kernel.
    const initialDeliveries = v.input.fixture?.deliveries ?? v.input.initial_deliveries;
    for (const delivery of initialDeliveries.filter((entry: { durable_nonretryable_refusal_record?: boolean }) =>
      entry.durable_nonretryable_refusal_record)) {
      expect(params.deliveries).toContainEqual({ delivery_id: delivery.delivery_id, lease_epoch: delivery.lease_epoch,
        evidence: "refused" });
    }
  },
  "message-send-field-utf8-byte-and-control-limits": async v => {
    const fake = await fakeKernel({ request: (frame, connection) => connection.reply({ id: frame.id, result: admitted() }) });
    const client = fake.client();
    for (const test of v.input.accepted) {
      const value = fieldValue(test);
      expect(Buffer.byteLength(value)).toBe(test.utf8_bytes);
      await expect(client.request("message.send", { ...baseSend, [test.field]: value })).resolves.toEqual(admitted());
      expect(fake.received[0].frames.at(-1)?.params[test.field]).toBe(value);
    }
    for (const test of v.input.rejected_invalid_params) {
      await expect(client.request("message.send", { ...baseSend, [test.field]: fieldValue(test) }))
        .rejects.toMatchObject({ code: v.expected.rejected_error_code });
    }
    expect(fake.received[0].frames).toHaveLength(2 + v.input.accepted.length);

    const { max_frame, body_char, body_decoded_bytes } = v.input.client_local_pre_send_reject;
    const small = await fakeKernel({ maxFrame: max_frame });
    const smallClient = small.client();
    await expect(smallClient.request("message.send", { ...baseSend, body: body_char.repeat(body_decoded_bytes) }))
      .rejects.toBeInstanceOf(KernelClientError);
    expect(small.received[0].frames.map(frame => frame.method)).toEqual(["hello", "auth"]);
  },
  "message-send-idempotency-retry-and-conflict": async v => {
    const steps = v.input.steps;
    const results: Array<Record<string, unknown> | undefined> = [];
    let index = 0;
    const fake = await fakeKernel({ request(frame, connection, ordinal) {
      if (ordinal === 1) {
        return;
      }
      const expected = v.expected.step_expectations[index++];
      connection.reply(expected.error_code
        ? { id: frame.id, error: { code: expected.error_code, message: "Idempotency conflict" } }
        : { id: frame.id, result: admitted(expected.origin_seq ?? 1, expected.duplicate) });
    } });
    const client = fake.client({ requestTimeoutMs: 150 });
    for (const [i, step] of steps.entries()) {
      const expected = v.expected.step_expectations[i];
      const params = { ...v.input.base_params, ...step.overrides };
      const sending = client.request("message.send", params);
      if (expected.error_code) await expect(sending).rejects.toMatchObject({ code: expected.error_code });
      else results[i] = await sending;
      expect(fake.received[1].frames[i + 2].params).toEqual(params);
      if (expected.origin_seq) expect(results[i]?.message_id).toMatchObject({ origin_seq: expected.origin_seq });
      if (expected.duplicate) {
        expect(results[i]).toMatchObject({ message_id: results[0]?.message_id, delivery_id: results[0]?.delivery_id, duplicate: true });
      }
    }
    expect(fake.received).toHaveLength(2);
    expect(fake.received[0].frames[2].params).toEqual(fake.received[1].frames[2].params);
    expect(fake.received[0].frames[0].params.client_nonce).not.toBe(fake.received[1].frames[0].params.client_nonce);
  },
  "message-send-queue-backpressure-busy": async v => {
    const fake = await fakeKernel({ request(frame, connection) {
      connection.reply({ id: frame.id, error: { code: v.expected.error_code, message: "Queue full", data: { retry_after_ms: 250 } } });
    } });
    await expect(fake.client().request("message.send", v.input.request.params))
      .rejects.toMatchObject({ code: v.expected.error_code, retryAfterMs: 250 });
    expect(fake.received).toHaveLength(1);
    expect(fake.received[0].frames).toHaveLength(3);
  },
  "message-send-valid-admit-and-seq": async v => {
    let index = 0;
    const fake = await fakeKernel({ request(frame, connection) {
      const { body_preserved_verbatim, ...result } = v.expected.results[index++];
      if (body_preserved_verbatim) expect(frame.params.body).toBe(body_preserved_verbatim);
      connection.reply({ id: frame.id, result: { ...result, delivery_id: deliveryId } });
    } });
    const client = fake.client();
    for (const [i, request] of v.input.requests.entries()) {
      const { body_preserved_verbatim, ...result } = v.expected.results[i];
      await expect(client.request(request.method, request.params)).resolves.toEqual({ ...result, delivery_id: deliveryId });
      expect(fake.received[0].frames.at(-1)?.params).toEqual(request.params);
      if (body_preserved_verbatim) expect(request.params.body).toBe(body_preserved_verbatim);
    }
  },
  "policy-policy-commit-valid-and-jcs-digest": async v => {
    let index = 0;
    const fake = await fakeKernel({ request(frame, connection) {
      const expected = v.expected.step_expectations[index++];
      connection.reply(expected.error_code ? { id: frame.id, error: { code: expected.error_code, message: "Policy refusal" } }
        : { id: frame.id, result: expected.result ?? expected.result_fields });
    } });
    const clients = { driver: fake.client(), operator: fake.client({ role: "operator" }) };
    for (const [i, step] of v.input.steps.entries()) {
      const expected = v.expected.step_expectations[i];
      const client = clients[step.caller_role as keyof typeof clients];
      const sending = client.request(step.method, step.params);
      if (expected.error_code) {
        await expect(sending).rejects.toMatchObject({ code: expected.error_code });
      } else {
        const result = expected.result ?? expected.result_fields;
        await expect(sending).resolves.toEqual(result);
        const policy = step.params.policy ?? result.policy;
        const digest = createHash("sha256").update(serializeObject(policy, FRAME_MAX, true)).digest("hex");
        expect("sha256:" + digest).toBe(result.policy_digest);
      }
    }
  },
};

const clientVectors = vectors.filter(v => v.applies_to === "client" || v.applies_to === "both");
const skipped = vectors.filter(v => v.applies_to === "kernel");

describe("kernel protocol client vectors", () => {
  it("reports the vector IDs run and skipped", () => {
    expect(new Set(vectors.map(v => v.id)).size).toBe(vectors.length);
    expect(clientVectors.length + skipped.length).toBe(vectors.length);
    expect(clientVectors.length).toBeGreaterThan(0);
    const summary = [
      `Running ${clientVectors.length} client/both vectors: ${clientVectors.map(v => v.id).join(", ")}`,
      `Skipping ${skipped.length} vectors in the client runner (applies_to=kernel):\n${skipped.map(v => v.id).join("\n")}`,
    ];
    process.stdout.write(summary.join("\n") + "\n");
  });

  it.each(clientVectors)("$id", async v => {
    if (v.id.startsWith("discovery-")) return runDiscoveryVector(v);
    if (v.id.startsWith("framing-")) return framing(v);
    if (v.id.startsWith("errors-")) return errors(v);
    if (operations[v.id]) return operations[v.id](v);
    if (v.id.startsWith("handshake-")) return handshake(v);
    throw new Error(`No client runner for ${v.id}`);
  });
});
