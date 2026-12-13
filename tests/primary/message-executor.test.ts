import { expect, it } from "vitest";
import { MessageExecutor } from "../../server/primary/message-executor";

it("holds back at most 64 messages in one pass, and returns every one unsent", async () => {
  let leased = 0;
  const returned: string[] = [];
  const attachment = { modeRevision: 1, request: async (method: string, params: Record<string, unknown>) => {
    if (method === "driver.lease") return { leases: [{ delivery_id: `dlv_${++leased}`, lease_epoch: 1, recipient: { binding: { agent_id: "agent" } } }] };
    expect([method, params.outcome]).toEqual(["driver.report", { kind: "refused", retryable: true, reason: "session_reloading" }]);
    returned.push(String(params.delivery_id));
    return { state: "queued" };
  } };
  const fence = { read: async () => ({ revision: 1, phase: "stable", mode: "kernel_primary", revisions: { mode: 1 } }) };
  const unused = async () => { throw new Error("Nothing may be sent."); };
  const executor = new MessageExecutor(fence as never, { pending: async () => undefined } as never,
    { verify: unused, send: unused, find: unused, closed: () => true });
  await expect(executor.runNext(attachment as never)).resolves.toEqual({ state: "paused", deliveryId: "dlv_1", reason: "session_reloading" });
  expect([leased, returned.length, new Set(returned).size]).toEqual([64, 64, 64]);
});
