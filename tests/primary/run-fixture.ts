import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { vi } from "vitest";
import { KernelClientError, type KernelV03Connection } from "../../server/kernel-client";
import type { SettlementItem, SettlementObservation } from "../../server/primary/settlement";
import { switchToKernel, type SwitchRunInput, type SwitchStep } from "../../server/primary/switch-run";
import type { Enrolment } from "../../server/shadow/control-store";
import { runKernelPty } from "../kernel-client/operator-pty";
import { native } from "./switched-fixture";

export const message = (seq: number, state: SettlementItem["state"], more: Partial<SettlementItem> = {}): SettlementItem => ({
  item_ref: `message:${String(seq).padStart(16, "0")}:x`, kind: "message", state, originalId: `native-${seq}`, requestKey: `native-${seq}`,
  workspaceRef: "workspace", sourceRevision: 1, ...(state === "queued" && { evidence: "outbox_not_sent", queue: "claude" }), ...more });

/** A registered native Swarm with its baseline, a Driver and a passphrase. The human is the terminal of the kernel's own tests. */
export async function swarm(items: SettlementItem[] = []) {
  const x = await native();
  const approvals = join(x.root, "approvals");
  await mkdir(approvals, { mode: 0o700 });
  const steps: SwitchStep[] = [];
  const cancel = new AbortController(), stop = new AbortController();
  const answers = new Map<string, SettlementObservation>();
  const adapter = {
    lookup: vi.fn(async (item: Readonly<SettlementItem>) => answers.get(item.originalId) ?? { state: "unknown" as const }),
    execute: vi.fn(async (item: Readonly<SettlementItem>) => answers.get(item.originalId) ?? { state: "accepted" as const, evidence: "paseo_accepted" }),
  };
  const host = {
    freeze: vi.fn(async () => items),
    sessions: vi.fn(async () => [{ memberId: "lead", agentId: "agent-lead" }, { memberId: "worker", agentId: "agent-worker" }]),
    adapter: vi.fn(async () => adapter),
    close: vi.fn(async (_row: Readonly<Enrolment>, settled: readonly { item: SettlementItem; outcome: { disposition: string } }[]) => settled
      .filter(({ outcome }) => outcome.disposition !== "delivered").map(({ item, outcome }) => ({ seq: Number(item.item_ref.split(":")[1]), from: "lead",
        to: "worker", summary: "s", outcome: outcome.disposition === "abandoned" ? "not_sent" as const : "uncertain" as const }))),
  };
  const driver = vi.fn(async () => x.driverId);
  const approve = async (command: string, passphrase = x.passphrase) => {
    const request = /--request '([^']+)'/.exec(command)![1]!;
    await runKernelPty(x.binary, x.home, ["operator", "approve", "--request", request, "--ttl-seconds", "300"], ["Passphrase: "], passphrase);
  };
  let onApproval: (command: string) => unknown = approve;
  /** A new object for each call, as after a restart of the plugin. */
  const run = (patch: Partial<SwitchRunInput> = {}) => switchToKernel({ ...x.open(), connection: x.operator, host, driver,
    approvals: { directory: approvals, kernelHome: x.home, binary: x.binary }, workerRef: "worker:1", stillFenced: () => true,
    confirmedDifferences: ["round_robin_order"], cancel: cancel.signal, stop: stop.signal,
    progress: step => { steps.push(step); if (step.step === "approving") void onApproval(step.command); }, ...patch });
  const mode = async () => (await x.operator.request("swarm.mode.get", x.swarm)).record;
  const files = async () => (await readdir(approvals)).filter(name => name.endsWith(".json"));
  const runFile = async () => JSON.parse(await readFile(join(x.open().fence.directory, "switch-run.json"), "utf8"));
  return { ...x, fixture: x, items, steps, cancel, stop, answers, adapter, host, driver, run, mode, files, runFile, approvals, approve,
    protectedNow: () => x.enrolment.row().primaryFence === true, onApproval: (next: typeof onApproval) => { onApproval = next; } };
}

/** The same connection, but the kernel's answer to `method` is lost once. */
export function losing(connection: KernelV03Connection, method: string, before = false) {
  let lost = false;
  return new Proxy(connection, { get(target, name) {
    if (name !== "request") { const value = Reflect.get(target, name); return typeof value === "function" ? value.bind(target) : value; }
    return async (asked: string, params: never) => {
      if (asked !== method || lost) return target.request(asked as never, params);
      // The first begin is refused, because it needs an approval. That answer arrives.
      if (!before) await target.request(asked as never, params);
      lost = true;
      throw new KernelClientError("kernel_unavailable", "lost");
    };
  } });
}
