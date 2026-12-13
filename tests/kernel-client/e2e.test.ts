// SWARM_KERNEL_BIN=/absolute/path/to/swarm-kernel npx vitest run tests/kernel-client/e2e.test.ts
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, realpath } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { KernelClientError, type KernelClient, type MessageSendParams, type MessageSendResult } from "../../server/kernel-client";
import { KernelHarness, resolveExecutable } from "./e2e-harness";

const binary = resolveExecutable(process.env.SWARM_KERNEL_BIN);
const policy = {
  format: 1,
  orchestrator_member_id: "alice",
  roles: [{ role_id: "member", grants: [{ capability: "team.message", scope: "*" }] }],
  members: [
    { member_id: "alice", role_id: "member", provider: "claude" },
    { member_id: "bob", role_id: "member", provider: "claude" },
  ],
  concurrency: { per_provider: {}, expiry_minutes: 30 },
};
// This test uses the fixture JSON as its source definition. Apply hashes the reviewed source bytes.
// The kernel computes policy_digest separately using JCS.
const digest = "sha256:" + createHash("sha256").update(JSON.stringify(policy)).digest("hex");
const registerParams = { locator: "p1-9-e2e-project", team_id: "p1-9-e2e", operation_id: "register" };
const recipientBinding = { kind: "paseo", agent_id: "test-bob" };

async function setup() {
  if (!binary) throw new Error("Set SWARM_KERNEL_BIN to an executable swarm-kernel binary.");
  // Keep the temporary home and its runtime path short enough for Unix socket limits.
  const home = await mkdtemp(join(await realpath("/tmp"), "swarm-e2e-"));
  const kernel = new KernelHarness(binary, home);
  onTestFinished(() => kernel.dispose(), 15_000);
  await kernel.prepare();

  const operatorCredential = await kernel.createOperator();
  const driverCredential = await kernel.createDriver(operatorCredential);
  await kernel.start();
  return {
    kernel, operatorCredential, driverCredential,
    operator: kernel.client("operator", operatorCredential.token),
    driver: kernel.client("driver", driverCredential.token),
  };
}

type SessionRef = MessageSendParams["from"];
const idSuffix = "[0-7][0-9A-HJKMNP-TV-Z]{25}";
const wireId = (prefix: string) => expect.stringMatching(new RegExp(`^${prefix}_${idSuffix}$`));

async function bindMember(driver: KernelClient, swarmId: string, member: string, binding: typeof recipientBinding) {
  const { session } = await driver.request("session.bind", {
    swarm_id: swarmId, member_id: member, binding, operation_id: `bind-${member}`,
  });
  expect(session).toEqual({ session_id: wireId("sess"), epoch: 1 });
  return session as SessionRef;
}

async function registerAndSend(operator: KernelClient, driver: KernelClient) {
  const registration = await operator.request("swarm.register", registerParams);
  expect(registration).toEqual({ project_id: wireId("proj"), swarm_id: wireId("swarm"), created: true });
  const swarmId = registration.swarm_id as string;
  const commit = await operator.request("policy.commit", {
    swarm_id: swarmId, expected_revision: 0, digest, policy, operation_id: "commit",
  });
  expect(commit).toEqual({ revision: 1, policy_digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
  const alice = await bindMember(driver, swarmId, "alice", { kind: "paseo", agent_id: "test-alice" });
  const bob = await bindMember(driver, swarmId, "bob", recipientBinding);
  expect(alice.session_id).not.toBe(bob.session_id);

  const params: MessageSendParams = {
    swarm_id: swarmId, from: alice, to: "bob", idempotency_key: "first-message",
    thread_id: "e2e", summary: "Kernel handoff", body: "A real Unix socket carries 中文 and emoji 🐝.",
  };
  const sent = await driver.request("message.send", params);
  expect(sent).toEqual({
    message_id: { swarm_id: swarmId, origin_node: (await driver.connect()).nodeId, origin_seq: 1 },
    delivery_id: wireId("dlv"), state: "admitted", duplicate: false,
  });
  return { registration, commit, params, sent, bob };
}

async function handOff(driver: KernelClient, sent: MessageSendResult, bob: SessionRef) {
  const { leases } = await driver.request("driver.lease", { max: 1 });
  expect(leases).toHaveLength(1);
  const [lease] = leases as Array<{ lease_epoch: number }>;
  expect(lease).toMatchObject({
    delivery_id: sent.delivery_id, lease_epoch: 1, message: { message_id: sent.message_id },
    recipient: { member_id: "bob", session: bob, binding: recipientBinding },
  });
  await expect(driver.request("driver.report", {
    delivery_id: sent.delivery_id, lease_epoch: lease.lease_epoch, outcome: { kind: "handed_off" },
  })).resolves.toEqual({ state: "handed_off" });
}

/** `read_at_ms` is the kernel's clock on this same host. */
function readAt(result: object) {
  const { as_of } = result as { as_of: { read_at_ms: number } };
  expect(Number.isSafeInteger(as_of.read_at_ms)).toBe(true);
  expect(Math.abs(Date.now() - as_of.read_at_ms)).toBeLessThan(60_000);
  return as_of.read_at_ms;
}

describe.skipIf(!binary)("kernel client against the swarm-kernel binary", () => {
  it("authenticates both principals and refuses a wrong token", async () => {
    const { kernel, operator, driver, operatorCredential, driverCredential } = await setup();
    const operatorSession = await operator.connect();
    const driverSession = await driver.connect();
    expect(operatorSession).toMatchObject({
      principal: { kind: "operator", id: operatorCredential.principalId },
      version: "0.3", scopes: [], nodeId: wireId("node"), instanceId: wireId("inst"),
    });
    expect(driverSession).toMatchObject({
      principal: { kind: "driver", id: driverCredential.principalId }, version: "0.3", scopes: [],
      instanceId: operatorSession.instanceId, nodeId: operatorSession.nodeId,
    });
    const wrongToken = randomBytes(32).toString("base64url");
    await expect(kernel.client("driver", wrongToken).connect()).rejects.toMatchObject({ code: "unauthenticated" });
  }, 45_000);

  it("registers, commits, binds, deduplicates, hands off and reads a message", async () => {
    const { operator, driver } = await setup();
    // Authenticate the driver before registration to exercise scope updates on an open connection.
    expect((await driver.connect()).scopes).toEqual([]);
    const { params, sent, bob } = await registerAndSend(operator, driver);
    await expect(driver.request("message.send", params)).resolves.toEqual({ ...sent, duplicate: true });
    await handOff(driver, sent, bob);

    const query = { message_id: sent.message_id };
    const expected = { message: {
      message_id: sent.message_id, from_member_id: "alice", to_member_id: "bob",
      thread_id: params.thread_id, summary: params.summary, body: params.body,
      delivery: { delivery_id: sent.delivery_id, state: "handed_off", outcome_unknown: false },
    } };
    const operatorRead = await operator.request("message.get", query);
    expect(operatorRead).toMatchObject(expected);
    const driverRead = await driver.request("message.get", { ...query, viewer: bob });
    // Only the time of the read may differ between the two answers.
    const firstAt = readAt(operatorRead);
    const secondAt = readAt(driverRead);
    expect(secondAt).toBeGreaterThanOrEqual(firstAt);
    expect(driverRead).toEqual({ ...operatorRead, as_of: { ...operatorRead.as_of as object, read_at_ms: secondAt } });
  }, 45_000);

  // Shadow pins 0.2, and 0.1 is the oldest version the client still offers.
  it.each(["0.1", "0.2"])("carries a message through a %s session and returns both reads without as_of", async version => {
    const { kernel, operatorCredential, driverCredential } = await setup();
    const operator = kernel.client("operator", operatorCredential.token, { versions: [version] });
    const driver = kernel.client("driver", driverCredential.token, { versions: [version] });
    expect((await operator.connect()).version).toBe(version);
    expect((await driver.connect()).version).toBe(version);
    const { params, sent, bob } = await registerAndSend(operator, driver);
    await handOff(driver, sent, bob);

    const query = { message_id: sent.message_id };
    const operatorRead = await operator.request("message.get", query);
    expect(operatorRead).toMatchObject({ message: { message_id: sent.message_id, body: params.body, delivery: { state: "handed_off" } } });
    expect(operatorRead).not.toHaveProperty("as_of");
    await expect(driver.request("message.get", { ...query, viewer: bob })).resolves.toEqual(operatorRead);
  }, 45_000);

  it("rejects stale discovery after a crash and reconnects to persisted state", async () => {
    const { kernel, operator, driver } = await setup();
    const { commit, params, sent, bob } = await registerAndSend(operator, driver);
    await handOff(driver, sent, bob);
    const before = await operator.connect();
    const driverBefore = await driver.connect();

    await kernel.stop("SIGKILL");
    // The file left by SIGKILL is the stale-discovery precondition.
    await access(kernel.discoveryPath);
    for (const client of [operator, driver]) {
      await expect.poll(async () => {
        try {
          await client.connect();
          return "connected";
        } catch (err) {
          if (err instanceof KernelClientError) return err.code;
          throw err;
        }
      }, { timeout: 5_000 }).toBe("kernel_unavailable");
    }

    await kernel.start();
    const after = await operator.connect();
    expect(after.instanceId).not.toBe(before.instanceId);
    expect(after).toMatchObject({
      nodeId: before.nodeId, principal: before.principal, scopes: [params.swarm_id], version: before.version,
    });
    expect(await driver.connect()).toMatchObject({
      instanceId: after.instanceId, principal: driverBefore.principal, scopes: [params.swarm_id],
    });
    await expect(operator.request("policy.get", { swarm_id: params.swarm_id })).resolves.toMatchObject({
      ...commit, digest, policy,
    });
    await expect(driver.request("message.get", { message_id: sent.message_id, viewer: bob })).resolves.toMatchObject({
      message: { message_id: sent.message_id, delivery: { delivery_id: sent.delivery_id, state: "handed_off" } },
    });
    await expect(driver.request("message.send", params)).resolves.toEqual({ ...sent, duplicate: true });
  }, 55_000);

  it("ends the connection of a rotated-out token and refuses that token in a new handshake", async () => {
    const { kernel, driverCredential } = await setup();
    const driver = kernel.client("driver", driverCredential.token, { versions: ["0.3"] });
    const { session, signal } = await driver.openV03();
    const rotated = await kernel.rotateDriver(driverCredential);

    // The connection is idle. A request sent while the kernel closes it would get either error, so wait for the end first.
    // Kernels before P3-33 could also drop an idle connection 5 s after `auth`, so wait clearly less than that.
    if (!signal.aborted) await once(signal, "abort", { signal: AbortSignal.timeout(2_000) });
    expect(signal.reason).toMatchObject({ code: "kernel_unavailable" });

    // The client reconnects with the old token.
    await expect(driver.request("driver.lease", { max: 1 })).rejects.toMatchObject({ code: "unauthenticated" });
    await expect(kernel.client("driver", driverCredential.token).connect()).rejects.toMatchObject({ code: "unauthenticated" });
    await expect(kernel.client("driver", rotated.token).connect()).resolves.toMatchObject({
      principal: session.principal, instanceId: session.instanceId,
    });
  }, 55_000);
});
