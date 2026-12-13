// A second plugin process for loop-wire.e2e.test.ts. It serves one Swarm and stops at the point that the test names.
import type { KernelV03Params } from "../../server/kernel-client";
import { KernelClient } from "../../server/kernel-client";
import { EffectGate } from "../../server/primary/effect-gate";
import { FenceStore, type FenceScope } from "../../server/primary/fence-store";
import { WorkerGeneration } from "../../server/primary/generation";
import { ManagedPrimary } from "../../server/primary/managed";
import type { NativeMessageCommand } from "../../server/primary/message-executor";
import type { ControlSnapshot } from "../../server/shadow/control-store";

type MessageId = KernelV03Params<"message.get">["message_id"];
export type LoopProcessInput = {
  root: string; scope: FenceScope; control: ControlSnapshot; operatorToken: string; driverToken: string;
  session: KernelV03Params<"driver.occupancy">["sessions"][number]["session"];
  /** `verify` comes before the last question to the kernel, `send` after its answer. */
  pauseAt: "verify" | "send";
};
export type LoopProcessEvent = { kind: "paused" | "sent"; messageId: MessageId } | { kind: "log"; line: string } | { kind: "failed"; error: string };

const tell = (event: LoopProcessEvent) => { process.send!(event); };

async function serve(input: LoopProcessInput) {
  const fence = new FenceStore(input.root, input.scope, () => input.control);
  const worker = (await WorkerGeneration.start(input.root, input.control))!;
  let paused = false;
  const pause = async (at: LoopProcessInput["pauseAt"], { message }: NativeMessageCommand) => {
    if (paused || at !== input.pauseAt) return;
    paused = true;
    const resumed = new Promise(resolve => process.once("message", resolve));
    tell({ kind: "paused", messageId: message.message_id });
    await resumed;
  };
  const unexpected = async () => { throw new Error("The fixture has no intents to run."); };
  const client = (role: "operator" | "driver", token: string, onEvent?: () => void) => new KernelClient({ kernelHome: input.scope.kernelHome, role, token,
    versions: ["0.3"], expectedNodeId: input.scope.nodeId, ...(role === "driver" && { capabilities: ["lifecycle"] }), onEvent });
  new ManagedPrimary(fence, new EffectGate(Date.now, worker)).serve({
    worker, log: line => tell({ kind: "log", line }),
    connect: async wake => ({ operator: client("operator", input.operatorToken), driver: client("driver", input.driverToken, wake) }),
    host: {
      messages: {
        verify: async command => { await pause("verify", command); return true; },
        send: async (command, confirm) => {
          await confirm();
          await pause("send", command);
          tell({ kind: "sent", messageId: command.message.message_id });
          return { kind: "handed_off", evidence: "fixture-accepted" };
        },
        find: async () => undefined,
      },
      intents: { verify: unexpected, execute: unexpected, lookup: unexpected }, target: () => undefined,
      occupancy: async () => [{ session: input.session, state: "idle" }],
    },
  });
}

process.once("message", input => {
  serve(input as LoopProcessInput).catch(error => tell({ kind: "failed", error: String(error) }));
});
// The test ends this process by closing the channel.
process.once("disconnect", () => process.exit());
