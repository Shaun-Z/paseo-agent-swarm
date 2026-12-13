import { spawn } from "node:child_process";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { decodeObject } from "../kernel-client/framing";
import { downgradeCliV03 } from "../kernel-client/wire-v03";
import { canonical } from "../../shared/research-team";
import { shellQuote } from "../shadow/kernel-approval";
import { checkedBinary } from "../shadow/kernel";
import type { ShadowPaths } from "../shadow/paths";
import { EffectsBlocked } from "./attachment";
import type { Authority, Consumption, HandbackReference } from "./authority";
import { HandbackNumberMissing, readHandbackRecord, type HandbackRecord } from "./downgrade";
import type { FenceScope } from "./fence-store";

type Api = PluginHandlerContext["paseo"];
type Show = ReturnType<typeof downgradeCliV03.swarm_show_record.parse>;

/** SPEC §12.5: what the commands print at most. */
const showBytes = 1_114_112;
export const receiptBytes = 25_165_824;
const refusalBytes = 4 * 1024;
/** Opening the ledger checks all of it, and that can take long on a slow disk. */
export const commandLimitMs = 120_000;

/** The commands that the plugin runs. No other command of the binary, and above all none that changes the authority. */
export type OfflineCommand = "swarm show" | "swarm receipt show" | "swarm receipt consume";
export type CommandResult = { status: number | null; stdout: Buffer; stderr: string; ended?: "time_limit" | "too_large" | "stopped" };
export type RunCommand = (args: readonly string[], options: { signal: AbortSignal; limitMs: number; maximumBytes: number }) => Promise<CommandResult>;

const texts = {
  kernel_running: "The kernel or another command uses the ledger. Try again.",
  home_unusable: "The kernel home is missing or unsafe, or it cannot be written.",
  ledger_missing: "The kernel home has no ledger.",
  ledger_unusable: "The kernel's ledger cannot be opened, or its files are unsafe.",
  ledger_older: "An earlier kernel version wrote the ledger, and it has to be upgraded once. An earlier version cannot use it afterwards. Run the command in the terminal, then try again.",
  ledger_newer: "A newer kernel version wrote the ledger. Configure that version, then try again.",
  corrupt_store: "The kernel's ledger is damaged.",
  not_found: "The kernel's ledger does not contain this Swarm or its hand-back.",
  output_failed: "The kernel command could not print its result. Try again.",
  invalid_params: "The kernel command refused the saved IDs.",
  binary_outdated: "The configured kernel binary cannot read a ledger without a running kernel. Configure a newer version.",
  time_limit: "A kernel command reached its time limit of 2 minutes and was ended. Nothing is lost. Try again.",
  stopped: "The kernel command was ended. Nothing is lost. Try again.",
  command_failed: "The kernel command failed. Make sure that no kernel runs, then try again.",
} as const;
type Reason = keyof typeof texts;

export class OfflineRefused extends EffectsBlocked {
  constructor(reason: Reason, readonly step: OfflineCommand, /** For the user's terminal. The plugin never runs it. */ readonly command?: string) {
    super(reason);
    this.message = texts[reason];
  }
}

const codes = ["kernel_running", "home_unusable", "ledger_missing", "ledger_unusable", "ledger_older", "ledger_newer", "corrupt_store",
  "not_found", "output_failed", "invalid_params", "conflict"] as const;

/** Only the code is stable. The text behind it is for people, so nothing here reads or shows it. */
function refusalCode({ status, stderr }: CommandResult) {
  if (status === 2) return "binary_outdated";
  const code = status === 1 ? /^swarm-kernel: ([a-z_]+): /.exec(stderr)?.[1] : undefined;
  return codes.find(item => item === code) ?? "command_failed";
}

/**
 * Run the pinned binary directly: no shell, nothing on stdin, and no environment but PATH. The process is always gone when
 * this returns, so it cannot outlive the plugin's cleanup. Ending it is harmless: a command either commits or changes nothing.
 */
export function kernelCommand(paths: ShadowPaths, paseo: Api, binary: { path: string; sha256: string }): RunCommand {
  return async (args, { signal, limitMs, maximumBytes }) => {
    const executable = await checkedBinary(paths, paseo, binary);
    try {
      if (signal.aborted) return { status: null, stdout: Buffer.alloc(0), stderr: "", ended: "stopped" };
      const child = spawn("/proc/self/fd/3", ["--home", paths.kernel, ...args], {
        cwd: paths.control, stdio: ["ignore", "pipe", "pipe", executable.fd], env: { PATH: "/usr/bin:/bin" },
      });
      // At once. Without free descriptors, `spawn` makes no pipes and reports the error only on the next tick.
      const closed = new Promise<number | null>((resolve, reject) => {
        child.once("close", resolve);
        child.once("error", reject);
      });
      const output: Buffer[] = [], errors: Buffer[] = [];
      let size = 0, errorSize = 0, ended: CommandResult["ended"], timer: ReturnType<typeof setTimeout> | undefined;
      const end = (reason: NonNullable<CommandResult["ended"]>) => { ended ??= reason; child.kill("SIGKILL"); };
      const stop = () => end("stopped");
      try {
        timer = setTimeout(() => end("time_limit"), limitMs);
        signal.addEventListener("abort", stop, { once: true });
        child.stdout?.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maximumBytes) end("too_large"); else output.push(chunk);
        });
        // The refusal is the first line. The rest is read, so that the process does not wait, and dropped.
        child.stderr?.on("data", (chunk: Buffer) => {
          if (errorSize < refusalBytes) errors.push(chunk.subarray(0, refusalBytes - errorSize));
          errorSize += chunk.length;
        });
        const status = await closed;
        return { status, stdout: Buffer.concat(output), stderr: Buffer.concat(errors).toString("utf8"), ...(ended && { ended }) };
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      }
    } finally { await executable.close(); }
  };
}

/**
 * The authority of a Swarm whose kernel cannot run, read from its ledger by the pinned binary. Every look has to show the same
 * state as the first one, because between two commands somebody can start a kernel and change it.
 */
export class OfflineKernel implements Authority {
  readonly nodeId: string;
  readonly kernelHome: string;
  #first?: string;
  #last?: Show;

  /** `operatorId` is the Operator of the fence. A ledger has no session that could prove another one. */
  constructor(private readonly scope: Readonly<FenceScope>, readonly operatorId: string, private readonly input: {
    run: RunCommand; signal: AbortSignal; binary: string; progress?(command: OfflineCommand): void; limitMs?: number;
  }) {
    // The record of the hand-back names its node, and every use of it checks that.
    this.nodeId = scope.nodeId;
    this.kernelHome = scope.kernelHome;
  }

  get usable() { return !this.input.signal.aborted; }

  async #command<T>(command: OfflineCommand, args: readonly string[], maximumBytes: number, read: (stdout: Buffer) => T): Promise<T> {
    const { run, signal, binary, progress, limitMs = commandLimitMs } = this.input;
    if (signal.aborted) throw new OfflineRefused("stopped", command);
    progress?.(command);
    const result = await run([...command.split(" "), ...args], { signal, limitMs, maximumBytes })
      .catch(() => { throw new OfflineRefused("command_failed", command); });
    if (result.ended === "too_large") throw new EffectsBlocked("invalid_handback");
    if (result.ended) throw new OfflineRefused(result.ended, command);
    if (result.status !== 0) {
      const code = refusalCode(result);
      if (code !== "conflict") {
        throw new OfflineRefused(code, command, code === "ledger_older"
          ? `${shellQuote(binary)} --home ${shellQuote(this.kernelHome)} principal list` : undefined);
      }
      if (command === "swarm receipt show") throw new HandbackNumberMissing();
      throw new EffectsBlocked("handback_already_consumed");
    }
    return read(result.stdout);
  }

  async #show() {
    const show = await this.#command("swarm show", ["--swarm", this.scope.swarmId], showBytes, stdout => {
      try { return downgradeCliV03.swarm_show_record.parse(decodeObject(stdout)); }
      catch { throw new EffectsBlocked("invalid_authority"); }
    });
    const state = canonical(show);
    this.#first ??= state;
    if (state !== this.#first) throw new EffectsBlocked("authority_changed");
    return this.#last = show;
  }

  async mode() { return (await this.#show()).mode; }

  async policyDigest() {
    const { policy } = this.#last ?? await this.#show();
    if (!policy) throw new EffectsBlocked("handback_mismatch");
    return policy.digest;
  }

  #record(stdout: Buffer, { handbackId, handbackDigest }: HandbackReference): HandbackRecord {
    const record = readHandbackRecord(stdout);
    const { header } = record.handback;
    if (header.handback_id !== handbackId || record.handback_digest !== handbackDigest || header.swarm_id !== this.scope.swarmId ||
        header.node_id !== this.scope.nodeId || canonical(header.consumed ?? null) !== canonical(record.consumed)) {
      throw new EffectsBlocked("handback_mismatch");
    }
    return record;
  }

  async handback(reference: HandbackReference) {
    return this.#command("swarm receipt show", ["--receipt-id", reference.handbackId], receiptBytes, stdout => this.#record(stdout, reference).handback);
  }

  async consume({ handbackId, handbackDigest, operationId, consumerOperationId }: Consumption) {
    const { consumed } = await this.#command("swarm receipt consume", ["--receipt-id", handbackId, "--swarm", this.scope.swarmId,
      "--operation-id", operationId, "--digest", handbackDigest, "--consumer-operation-id", consumerOperationId], receiptBytes,
    stdout => this.#record(stdout, { handbackId, handbackDigest }));
    if (!consumed) throw new EffectsBlocked("handback_mismatch");
    return { handback_id: handbackId, handback_digest: handbackDigest, ...consumed };
  }
}
