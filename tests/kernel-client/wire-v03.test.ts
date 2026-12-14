import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type KernelEvent, type KernelV03Method,
} from "../../server/kernel-client";
import { readWireError } from "../../server/kernel-client/errors";
import { wireV03, wireReasonsV03 } from "../../server/kernel-client/wire-v03";
import { baseSend, fakeKernel, signedHello } from "./fake-kernel";
import { admission, begin, digest, errorData, handbackId, kernelBegin, operated, scoped, session, wireFixtures } from "./wire-v03-fixtures";
import { generateWireV03 } from "./generate-wire-v03";

const methods = Object.keys(wireFixtures) as KernelV03Method[];
const versions = ["0.1", "0.2", "0.3"];

function versionedPeer(supported = versions, sendLifecycleHint = false) {
  return fakeKernel({
    discovery: { versions: supported },
    hello(request, connection) {
      const hello = request.params as Parameters<typeof signedHello>[0];
      const version = supported.filter(entry => hello.versions.includes(entry)).at(-1);
      if (!version) {
        connection.reply({ id: request.id, error: {
          code: "unsupported_version", message: "No common protocol version", data: { supported },
        } });
        return;
      }
      connection.reply({ id: request.id, result: signedHello(hello, {
        version, capabilities: version === "0.3" && hello.capabilities.includes("idempotent_lifecycle") ? ["idempotent_lifecycle"] : [],
      }) });
    },
    request(request, connection) {
      const [_params, result] = wireFixtures[request.method as KernelV03Method];
      connection.reply({ id: request.id, result });
      if (sendLifecycleHint) connection.reply({ event: "lifecycle.available", params: {} });
    },
  });
}

describe("protocol 0.3 wire client", () => {
  it("keeps the generated codecs in sync with the checked-in schemas", () => {
    expect(readFileSync(new URL("../../server/kernel-client/wire-v03.ts", import.meta.url), "utf8")).toBe(generateWireV03());
  });

  it("offers all versions and round-trips every phase-3 wire method", async () => {
    const peer = await versionedPeer();
    const client = peer.client({ capabilities: ["idempotent_lifecycle"] });
    await expect(client.connect()).resolves.toMatchObject({ version: "0.3", capabilities: ["idempotent_lifecycle"] });
    expect(peer.received[0].frames[0].params.versions).toEqual(versions);
    for (const method of methods) {
      const [params, result] = wireFixtures[method];
      expect(await client.requestV03(method, params), method).toEqual(result);
      expect(peer.received[0].frames.at(-1)).toMatchObject({ method, params });
    }
    expect(peer.received.flatMap(entry => entry.frames.map(frame => frame.method))).toEqual(["hello", "auth", ...methods]);
  });

  it.each([["driver", ["lifecycle", "availability"]], ["operator", ["availability"]]] as const)("accepts the availability capability as %s, and nothing that nobody asked for", async (role, capabilities) => {
    const echoing = (extra: string[]) => fakeKernel({ discovery: { versions: ["0.3"] }, hello: (request, connection) => connection.reply({ id: request.id,
      result: signedHello(request.params as Parameters<typeof signedHello>[0], { version: "0.3", capabilities: [...request.params.capabilities as string[], ...extra].sort() }) }) });
    const peer = await echoing([]);
    await expect(peer.client({ role, capabilities: [...capabilities] }).connect()).resolves.toMatchObject({ capabilities: [...capabilities].sort() });
    await expect(peer.client({ role }).connect()).resolves.toMatchObject({ capabilities: [] });
    const other = await echoing(["availability"]);
    await expect(other.client({ role }).connect()).rejects.toMatchObject({ code: "protocol_error" });
  });

  it.each([["operator", "0.3", "lifecycle"], ["observer", "0.3", "availability"], ["session", "0.3", "availability"]] as const)(
    "refuses a kernel that grants the role %s in %s the capability %s", async (role, version, name) => {
      const peer = await fakeKernel({ discovery: { versions: [version] }, hello: (request, connection) => connection.reply({ id: request.id,
        result: signedHello(request.params as Parameters<typeof signedHello>[0], { version, capabilities: [name] }) }) });
      await expect(peer.client({ role, versions: [version], capabilities: [name] }).connect()).rejects.toMatchObject({ code: "protocol_error" });
      // The sign-in that follows can fail with the same code.
      expect(peer.received.flatMap(entry => entry.frames.map(frame => frame.method))).toEqual(["hello"]);
    });

  it.each([["0.3", true], ["0.2", false]] as const)("reads the availability of the recipient in an answer of version %s: %s", async (version, accepted) => {
    const result = { ...wireFixtures["message.send"][1] as object, recipient_availability: { state: "unavailable", retry_after_ms: 1000 } };
    const peer = await fakeKernel({ discovery: { versions: [version] },
      hello: (request, connection) => connection.reply({ id: request.id, result: signedHello(request.params as Parameters<typeof signedHello>[0], { version, capabilities: [] }) }),
      request: (request, connection) => connection.reply({ id: request.id, result }) });
    const client = peer.client({ versions: [version] });
    const answer = client.request("message.send", wireFixtures["message.send"][0] as never);
    if (accepted) {
      await expect(answer).resolves.toEqual(result);
      // The connection lives on.
      await expect(client.request("message.send", wireFixtures["message.send"][0] as never)).resolves.toEqual(result);
      expect(peer.received).toHaveLength(1);
    } else await expect(answer).rejects.toMatchObject({ code: "protocol_error" });
  });

  it.each(["0.1", "0.2"] as const)("rejects the availability capability in a hello result for a driver on %s", async version => {
    const peer = await fakeKernel({ discovery: { versions: [version] },
      hello: (request, connection) => connection.reply({ id: request.id, result: signedHello(request.params as Parameters<typeof signedHello>[0],
        { version, capabilities: ["availability"] }) }) });
    await expect(peer.client({ role: "driver", versions: [version], capabilities: ["availability"] }).connect()).rejects.toMatchObject({ code: "protocol_error" });
  });

  it.each(["0.1", "0.2"] as const)("rejects the availability capability in a hello result for an operator on %s", async version => {
    const peer = await fakeKernel({ discovery: { versions: [version] },
      hello: (request, connection) => connection.reply({ id: request.id, result: signedHello(request.params as Parameters<typeof signedHello>[0],
        { version, capabilities: ["availability"] }) }) });
    await expect(peer.client({ role: "operator", versions: [version], capabilities: ["availability"] }).connect()).rejects.toMatchObject({ code: "protocol_error" });
  });

  it.each(["0.1", "0.2"] as const)("rejects recipient_availability in a send result on %s", async version => {
    const result = { ...wireFixtures["message.send"][1] as object, recipient_availability: { state: "probing" } };
    const peer = await fakeKernel({ discovery: { versions: [version] },
      hello: (request, connection) => connection.reply({ id: request.id, result: signedHello(request.params as Parameters<typeof signedHello>[0], { version }) }),
      request: (request, connection) => connection.reply({ id: request.id, result }) });
    await expect(peer.client({ versions: [version] }).request("message.send", wireFixtures["message.send"][0] as never)).rejects.toMatchObject({ code: "protocol_error" });
  });

  it.each(["0.1", "0.2"])("falls back to %s and blocks 0.3 requests locally", async version => {
    const peer = await versionedPeer(versions.slice(0, versions.indexOf(version) + 1));
    const client = peer.client();
    await expect(client.connect()).resolves.toMatchObject({ version });
    await expect(client.request("driver.attach", wireFixtures["driver.attach"][0])).rejects.toMatchObject({ code: "unsupported_version" });
    await expect(client.requestV03("swarm.register", wireFixtures["swarm.register"][0])).rejects.toMatchObject({ code: "unsupported_version" });
    await expect(client.request("message.send", baseSend)).resolves.toEqual(admission);
    expect(peer.received[0].frames.map(frame => frame.method)).toEqual(["hello", "auth", "message.send"]);
  });

  it("refuses a 0.2 kernel when only 0.3 is offered", async () => {
    const peer = await versionedPeer(["0.1", "0.2"]);
    const client = peer.client({ versions: ["0.3"] });
    await expect(client.connect()).rejects.toMatchObject({ code: "unsupported_version", supportedVersions: ["0.1", "0.2"] });
    expect(peer.received[0].frames.map(frame => frame.method)).toEqual(["hello"]);
  });

  it("keeps the 0.2-only Shadow offer and request unchanged against a 0.3 peer", async () => {
    const reply = { windows: [] };
    const peer = await fakeKernel({
      discovery: { versions },
      hello(request, connection) {
        const hello = request.params as Parameters<typeof signedHello>[0];
        expect(hello.versions).toEqual(["0.2"]);
        connection.reply({ id: request.id, result: signedHello(hello, { version: "0.2" }) });
      },
      request(request, connection) {
        connection.reply({ id: request.id, result: reply });
      },
    });
    const client = peer.client({ role: "operator", versions: ["0.2"] });
    await expect(client.request("shadow.windows", scoped)).resolves.toEqual(reply);
    expect(peer.received[0].frames.map(frame => frame.method)).toEqual(["hello", "auth", "shadow.windows"]);
    expect(peer.received[0].frames[2].params).toEqual(scoped);
  });

  it("receives lifecycle hints on 0.3", async () => {
    let receive!: (event: KernelEvent) => void;
    const event = new Promise<KernelEvent>(resolve => { receive = resolve; });
    const peer = await versionedPeer(versions, true);
    const client = peer.client({ onEvent: receive });
    await client.request("driver.intents", scoped);
    await expect(event).resolves.toEqual({ event: "lifecycle.available", params: {} });
  });

  it("rejects malformed requests before sending and malformed successful replies as protocol errors", async () => {
    const peer = await fakeKernel({
      hello(request, connection) {
        connection.reply({ id: request.id, result: signedHello(request.params as Parameters<typeof signedHello>[0], { version: "0.3" }) });
      },
      request(request, connection) {
        connection.reply({ id: request.id, result: { messages: [] } });
      },
    });
    const client = peer.client();
    const withDigest = { ...wireFixtures["member.reset"][0], launch_digest: digest };
    await expect(client.request("member.reset", withDigest)).rejects.toMatchObject({ code: "invalid_params" });
    expect(peer.received[0].frames.map(frame => frame.method)).toEqual(["hello", "auth"]);
    await expect(client.requestV03("message.list", scoped)).rejects.toMatchObject({ code: "protocol_error" });
  });

  it("decodes 0.3 refusals on the connection and never retries unknown reasons", async () => {
    let requests = 0;
    const peer = await fakeKernel({
      hello(request, connection) {
        connection.reply({ id: request.id, result: signedHello(request.params as Parameters<typeof signedHello>[0], { version: "0.3" }) });
      },
      request(request, connection) {
        const reason = ++requests === 1 ? "launch_unknown" : "unexpected_reason";
        connection.reply({ id: request.id, error: { code: "conflict", data: { reason }, message: "private peer text" } });
      },
    });
    const client = peer.client();
    await expect(client.request("member.reset", wireFixtures["member.reset"][0])).rejects.toMatchObject({ code: "conflict", reason: "launch_unknown" });
    await expect(client.request("member.reset", wireFixtures["member.reset"][0])).rejects.toMatchObject({ code: "protocol_error" });
    expect(requests).toBe(2);
    expect(peer.received).toHaveLength(1);
    await peer.received[0].closed;
  });

  it("enforces versioned and code-specific error data", () => {
    const message = "private peer text";
    for (const { code, data } of errorData) {
      const error = { code, message, data };
      const read = readWireError(error, "0.3");
      expect(read).toMatchObject({ code, ...data });
      expect(read.message).not.toContain(message);
      expect(read.reasons).toEqual(data.reasons);
      expect(read).not.toHaveProperty("nextAvailableAtMs");
      for (const version of ["0.1", "0.2"]) expect(() => readWireError(error, version)).toThrow();
    }
    for (const code of Object.keys(wireReasonsV03)) {
      expect(readWireError({ code, message }, "0.3")).toMatchObject({ code });
      for (const data of [{ reason: "future" }, { reason: "launch_unknown", extra: true }, {}]) {
        expect(() => readWireError({ code, message, data }, "0.3")).toThrow();
      }
    }
    expect(() => readWireError({ code: "forbidden", message: "Refused", data: { reason: "launch_unknown" } }, "0.3")).toThrow();
  });

  it("keeps every reason of a refused spawn and reads them strictly", () => {
    const refusal = (data: object, code = "forbidden") => readWireError({ code, message: "Refused", data: { reason: "spawn_refused", ...data } }, "0.3");
    const reasons = ["disabled", "count", "depth", "provider", "rate"];
    expect(refusal({ reasons, next_available_at_ms: 1_765_500_000_000 }))
      .toMatchObject({ code: "forbidden", reason: "spawn_refused", reasons, nextAvailableAtMs: 1_765_500_000_000 });
    for (const data of [{}, { reasons: [] }, { reasons: ["count", "count"] }, { reasons: ["future"] }, { reasons: "count" },
      { reasons, next_available_at_ms: -1 }, { reasons, next_available_at_ms: "soon" }, { reasons, extra: true },
      { reason: "not_granted", reasons }, { reason: "not_granted", next_available_at_ms: 1 }]) {
      expect(() => refusal(data), JSON.stringify(data)).toThrow();
    }
    expect(() => refusal({ reasons }, "conflict")).toThrow();
  });

  it("reads the optional reference to the last hand-back strictly", () => {
    const { result } = wireV03["swarm.mode.get"];
    const mode = wireFixtures["swarm.mode.get"][1];
    const last_handback = { handback_id: handbackId, handback_digest: digest };
    expect(result.parse({ ...mode, last_handback })).toEqual({ ...mode, last_handback });
    for (const invalid of [null, {}, { handback_id: handbackId }, { handback_digest: digest }, { ...last_handback, offline: true }]) {
      expect(result.safeParse({ ...mode, last_handback: invalid }).success).toBe(false);
    }
  });

  it("reads the optional availability of a member and a recipient strictly", () => {
    const status = wireV03["swarm.status"].result, send = wireV03["message.send"].result;
    const statusResult = wireFixtures["swarm.status"][1], sendResult = wireFixtures["message.send"][1];
    const inStatus = (availability: unknown) => status.safeParse({ ...statusResult, members: [{ ...statusResult.members[0], availability }] }).success;
    const inSend = (recipient_availability: unknown) => send.safeParse({ ...sendResult, recipient_availability }).success;
    for (const more of [{ state: "unavailable" }, { state: "unavailable", retry_after_ms: 0 }, { state: "probing" }]) {
      expect(inStatus({ reason: "network", for_ms: 5, held: 1, ...more }), JSON.stringify(more)).toBe(true);
      expect(inSend(more), JSON.stringify(more)).toBe(true);
    }
    for (const more of [{ state: "probing", retry_after_ms: 0 }, { state: "available" }, { state: "unavailable", retry_after_ms: -1 }, { state: "unavailable", text: "x" }]) {
      expect(inStatus({ reason: "network", for_ms: 5, held: 1, ...more }), JSON.stringify(more)).toBe(false);
      expect(inSend(more), JSON.stringify(more)).toBe(false);
    }
    // The sender learns that the recipient cannot work, never why.
    expect(inSend({ state: "unavailable", reason: "network" })).toBe(false);
    expect(inStatus({ state: "unavailable", for_ms: 5, held: 1 })).toBe(false);
  });

  it("enforces conditional fields and closed difference codes", () => {
    const switchParams = wireV03["swarm.mode.begin"].params;
    expect(switchParams.safeParse({ ...begin, to: "native", native_mode: "off" }).success).toBe(true);
    const { parentless_generated: _parentless, ...missingParentless } = kernelBegin;
    for (const invalid of [
      { ...kernelBegin, confirmed_differences: ["future"] },
      { ...kernelBegin, confirmed_differences: ["round_robin_order", "round_robin_order"] },
      missingParentless,
      { ...kernelBegin, native_mode: "off" },
      { ...begin, to: "native", native_mode: "off", manifest_digest: digest },
    ]) expect(switchParams.safeParse(invalid).success).toBe(false);
    const [commit] = wireFixtures["policy.commit"];
    const { plan: _plan, ...withoutPlan } = commit;
    expect(wireV03["policy.commit"].params.safeParse(withoutPlan).success).toBe(false);
    expect(wireV03["policy.commit"].params.safeParse({ ...commit, plan: [{ action: "create", member_id: "lead", replay_key: "key" }] }).success).toBe(false);
    expect(wireV03["member.terminate"].params.safeParse({ ...operated, scope: "one", actor: session }).success).toBe(false);
  });
});
