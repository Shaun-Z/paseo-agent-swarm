import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { KernelTransport } from "../../server/kernel-client";
import { encodeFrame, FRAME_MAX, PRE_AUTH_MAX } from "../../server/kernel-client/framing";
import type { Hello } from "../../server/kernel-client/handshake";
import { admitted, baseSend, fakeKernel, principal, secret, signedHello, suffix, swarmId, token } from "./fake-kernel";
import type { RequestFrame } from "./fake-kernel";

async function expectDiscoveryRejection(fake: Awaited<ReturnType<typeof fakeKernel>>, kernelHome = fake.home) {
  const connect = vi.fn<KernelTransport["connect"]>();
  const client = fake.client({ kernelHome, transport: { connect } });
  const error = await client.connect().catch((failure: unknown) => failure);
  expect(error).toMatchObject({ code: "kernel_unavailable" });
  expect(inspect(error)).not.toContain(secret);
  expect(connect).not.toHaveBeenCalled();
}

describe("local kernel discovery", () => {
  it("reports a missing file and a missing endpoint as unavailable", async () => {
    const fake = await fakeKernel({ listen: false });
    await expect(fake.client().connect()).rejects.toMatchObject({ code: "kernel_unavailable" });
    await rm(fake.file);
    await expect(fake.client().connect()).rejects.toMatchObject({ code: "kernel_unavailable" });
  });

  it.each([0o640, 0o602])("rejects group or other bits (%i)", async mode => {
    const fake = await fakeKernel();
    await chmod(fake.file, mode);
    await expect(fake.client().connect()).rejects.toMatchObject({ code: "kernel_unavailable" });
    expect(fake.received).toHaveLength(0);
  });

  it("refuses a symlink to an otherwise valid discovery file", async () => {
    const fake = await fakeKernel();
    const target = fake.file + ".target";
    await writeFile(target, JSON.stringify(fake.discovery), { mode: 0o600 });
    await rm(fake.file);
    await symlink(target, fake.file);
    await expectDiscoveryRejection(fake);
  });

  it("refuses a symlinked kernel home even with a trailing slash", async () => {
    const fake = await fakeKernel();
    const alias = join(fake.home, "alias");
    await symlink(fake.home, alias);
    await expectDiscoveryRejection(fake, alias);
    await expectDiscoveryRejection(fake, alias + "/");
  });

  it("refuses a 0750 kernel home containing an owner-only discovery file", async () => {
    const fake = await fakeKernel();
    await chmod(fake.home, 0o750);
    await expectDiscoveryRejection(fake);
  });

  it("refuses a non-regular discovery file", async () => {
    const fake = await fakeKernel();
    await rm(fake.file);
    await mkdir(fake.file, { mode: 0o700 });
    await expectDiscoveryRejection(fake);
  });

  it.each(["\u0000", "\u001f", "\u007f", "\u009f"])("refuses control characters in Unix endpoints (%j)", async control => {
    const fake = await fakeKernel({ discovery: { endpoint: { transport: "unix", path: `/tmp/test${control}.sock` } } });
    await expectDiscoveryRejection(fake);
  });

  it.each([
    { format: 2 }, { added: true }, { endpoint: { transport: "tcp", path: "/tmp/kernel" } },
    { endpoint: { transport: "unix", path: "relative.sock" } }, { pid: 0 }, { versions: ["0.1", "0.1"] },
  ])("refuses malformed or unsupported discovery before connecting (%j)", async discovery => {
    const fake = await fakeKernel({ discovery });
    await expect(fake.client().connect()).rejects.toMatchObject({ code: "kernel_unavailable" });
    expect(fake.received).toHaveLength(0);
  });

  it("refuses a discovery file above 4096 bytes, even with only leading whitespace added", async () => {
    const fake = await fakeKernel();
    const contents = JSON.stringify(fake.discovery);
    await writeFile(fake.file, contents.padStart(4096));
    await expect(fake.client().connect()).resolves.toMatchObject({ version: "0.1" });
    await writeFile(fake.file, contents.padStart(4097));
    await expect(fake.client().connect()).rejects.toMatchObject({ code: "kernel_unavailable" });
    expect(fake.received).toHaveLength(1);
  });
});

describe("kernel connection", () => {
  it("times out silent hello and auth replies and closes the byte stream", async () => {
    const noReply = () => {};
    for (const options of [{ hello: noReply }, { auth: noReply }]) {
      const fake = await fakeKernel(options);
      await expect(fake.client({ handshakeTimeoutMs: 120 }).connect()).rejects.toMatchObject({ code: "handshake_timeout" });
      await fake.received[0].closed;
      const expected = options.hello ? ["hello"] : ["hello", "auth"];
      expect(fake.received[0].frames.map(frame => frame.method)).toEqual(expected);
    }
  });

  it("enforces the deadline even if an injected transport never completes", async () => {
    const fake = await fakeKernel({ listen: false });
    const transport: KernelTransport = { connect: () => new Promise(() => {}) };
    await expect(fake.client({ transport, handshakeTimeoutMs: 25 }).connect()).rejects.toMatchObject({ code: "handshake_timeout" });
  });

  it("treats a silent close before a hello reply as a protocol error", async () => {
    const fake = await fakeKernel({ hello(_frame, connection) { connection.socket.end(); } });
    await expect(fake.client().connect()).rejects.toMatchObject({ code: "protocol_error" });
    await fake.received[0].closed;
    expect(fake.received[0].frames.map(frame => frame.method)).toEqual(["hello"]);
  });

  it("checks the instance before the version and the version before the proof", async () => {
    for (const stale of [true, false]) {
      const fake = await fakeKernel({ hello(frame, connection) {
        const result = { kernel_instance_id: (stale ? "inst_7" + suffix.slice(1) : fake.discovery.kernel_instance_id),
          version: "9.9", proof: "invalid proof" };
        connection.reply({ id: frame.id, result });
      } });
      await expect(fake.client().connect()).rejects.toMatchObject({ code: stale ? "kernel_unavailable" : "unsupported_version" });
      await fake.received[0].closed;
      expect(fake.received[0].frames.map(frame => frame.method)).toEqual(["hello"]);
    }
  });

  it("never surfaces raw error text or includes credentials in client inspection", async () => {
    const fake = await fakeKernel({ hello(frame, connection) {
      connection.reply({ id: frame.id, error: { code: "internal", message: token + secret } });
    } });
    const client = fake.client();
    expect(inspect(client, { showHidden: true })).not.toContain(token);
    const error = await client.connect().catch(error => error);
    expect(error).toMatchObject({ code: "internal" });
    expect(inspect(error)).not.toContain(token);
    expect(inspect(error)).not.toContain(secret);
    await fake.received[0].closed;
    expect(fake.received[0].frames.map(frame => frame.method)).toEqual(["hello"]);
  });

  it("keeps the pre-auth length limit even after a verified hello", async () => {
    const fake = await fakeKernel({ auth(_frame, connection) {
      const header = Buffer.alloc(4);
      header.writeUInt32BE(PRE_AUTH_MAX + 1);
      connection.socket.write(header);
    } });
    await expect(fake.client().connect()).rejects.toMatchObject({ code: "protocol_error" });
    await fake.received[0].closed;
    expect(fake.received[0].frames.map(frame => frame.method)).toEqual(["hello", "auth"]);
  });

  it("closes on an oversized received frame after negotiating a smaller limit", async () => {
    const fake = await fakeKernel({ maxFrame: PRE_AUTH_MAX, request(frame, connection) {
      connection.reply({ id: frame.id, result: { body: "a".repeat(PRE_AUTH_MAX) } });
    } });
    await expect(fake.client().request("policy.get", { swarm_id: swarmId })).rejects.toMatchObject({ code: "protocol_error" });
    await fake.received[0].closed;
  });

  it("handles event and auth result frames coalesced in one read", async () => {
    const onEvent = vi.fn();
    const event = { event: "delivery.available", params: {} };
    const fake = await fakeKernel({ auth(frame, connection) {
      connection.socket.write(Buffer.concat([
        encodeFrame({ id: frame.id, result: principal("driver") }, PRE_AUTH_MAX), encodeFrame(event, FRAME_MAX),
      ]));
    } });
    await expect(fake.client({ onEvent }).connect()).resolves.toMatchObject({ version: "0.1" });
    expect(onEvent).toHaveBeenCalledExactlyOnceWith(event);
  });

  it("rejects a partial response on EOF without retrying it", async () => {
    const fake = await fakeKernel({ request(frame, connection) {
      const bytes = encodeFrame({ id: frame.id, result: admitted() }, FRAME_MAX);
      connection.socket.end(bytes.subarray(0, -1));
    } });
    await expect(fake.client().request("message.send", baseSend)).rejects.toMatchObject({ code: "protocol_error" });
    expect(fake.received).toHaveLength(1);
  });

  it("correlates out-of-order replies and applies an in-flight bound", async () => {
    const received: RequestFrame[] = [];
    const fake = await fakeKernel({ request(frame, connection) {
      received.push(frame);
      if (received.length === 16) {
        for (const item of [...received].reverse()) connection.reply({ id: item.id, result: item.params });
      }
    } });
    const client = fake.client();
    const requests = Array.from({ length: 16 }, (_, index) => client.request("policy.get", { swarm_id: String(index) }));
    await expect(client.request("policy.get", { swarm_id: swarmId })).rejects.toMatchObject({ code: "client_busy" });
    const replies = await Promise.all(requests);
    expect(replies.map(reply => reply.swarm_id)).toEqual(received.map(frame => frame.params.swarm_id));
    const ids = fake.received[0].frames.map(frame => frame.id);
    expect(new Set(ids).size).toBe(18);
    expect(fake.received).toHaveLength(1);
  });

  it("does not retry methods without the message submission contract", async () => {
    const fake = await fakeKernel({ request() {} });
    await expect(fake.client({ requestTimeoutMs: 50 }).request("policy.get", { swarm_id: swarmId }))
      .rejects.toMatchObject({ code: "request_timeout" });
    expect(fake.received).toHaveLength(1);
  });

  it("retries a timed-out send once and preserves the original request snapshot", async () => {
    const fake = await fakeKernel({ request() {} });
    const client = fake.client({ requestTimeoutMs: 120 });
    const params = { ...baseSend, from: { ...baseSend.from } };
    const sending = client.request("message.send", params);
    const failed = expect(sending).rejects.toMatchObject({ code: "request_timeout" });
    params.idempotency_key = "new-key";
    params.from.epoch++;
    await failed;
    expect(fake.received).toHaveLength(2);
    expect(fake.received.map(entry => entry.frames[2].params)).toEqual([baseSend, baseSend]);
  });

  it("refuses to retry a send against a different node identity", async () => {
    const fake = await fakeKernel({
      hello(frame, connection, ordinal) {
        const override = ordinal === 1 ? {} : { node_id: "node_7" + suffix.slice(1) };
        connection.reply({ id: frame.id, result: signedHello(frame.params as Hello, override) });
      },
      request() {},
    });
    await expect(fake.client({ requestTimeoutMs: 100 }).request("message.send", baseSend))
      .rejects.toMatchObject({ code: "kernel_unavailable" });
    expect(fake.received).toHaveLength(2);
    expect(fake.received[1].frames.map(frame => frame.method)).toEqual(["hello", "auth"]);
  });

  it("rejects lone surrogates and noncharacters before sending a request", async () => {
    const fake = await fakeKernel();
    for (const body of ["\ud800", "\u{1fffe}"]) {
      await expect(fake.client().request("message.send", { ...baseSend, body })).rejects.toMatchObject({ code: "invalid_params" });
    }
    expect(fake.received).toHaveLength(0);
  });
});
