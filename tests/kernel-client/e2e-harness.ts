import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { KernelClient, KernelClientError, type KernelClientOptions } from "../../server/kernel-client";
import { readDiscovery } from "../../server/kernel-client/discovery";
import { fields, isObject } from "../../server/kernel-client/errors";
import { canonicalBytes, identifier } from "../../server/kernel-client/handshake";

const exec = promisify(execFile);
const STARTUP_TIMEOUT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 10_000;
// SPEC §8 gives the kernel 5 seconds to drain accepted requests.
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 7_000;
const FORCED_SHUTDOWN_TIMEOUT_MS = 3_000;
const POLL_INTERVAL_MS = 25;

export function resolveExecutable(value: string | undefined): string | undefined {
  if (!value || process.platform === "win32") return undefined;
  try {
    const binary = resolve(value);
    if (!statSync(binary).isFile()) return undefined;
    accessSync(binary, constants.X_OK);
    return binary;
  } catch {
    return undefined;
  }
}

interface Server {
  child: ChildProcess;
  closed: Promise<void>;
}

interface Credential {
  readonly principalId: string;
  readonly token: string;
}

async function publishedInstanceId(home: string) {
  try {
    return (await readDiscovery(home)).instanceId;
  } catch (err) {
    if (!(err instanceof KernelClientError) || err.code !== "kernel_unavailable") throw err;
    return undefined;
  }
}

async function waitForClose(server: Server, timeoutMs: number) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      server.closed.then(() => true),
      delay(timeoutMs, false, { signal: timer.signal }),
    ]);
  } finally {
    timer.abort();
  }
}

/** Set SWARM_KERNEL_TEST_ROOT=/dev/shm if a slow disk delays the kernel. The path must stay short enough for Unix socket limits. */
export async function createKernelHome(prefix: string) {
  return mkdtemp(join(await realpath(process.env.SWARM_KERNEL_TEST_ROOT ?? "/tmp"), prefix));
}

export class KernelHarness {
  readonly discoveryPath: string;
  readonly #runtime: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #clients: KernelClient[] = [];
  #server?: Server;

  constructor(private readonly binary: string, private readonly home: string, private readonly commandTimeoutMs = COMMAND_TIMEOUT_MS) {
    this.discoveryPath = join(home, "discovery.json");
    this.#runtime = join(home, "runtime");
    this.#env = { ...process.env, SWARM_KERNEL_HOME: home, XDG_RUNTIME_DIR: this.#runtime, TMPDIR: this.#runtime };
  }

  async prepare() {
    await mkdir(this.#runtime, { mode: 0o700 });
  }

  createOperator() {
    return this.#credential(["create", "--kind", "operator"], "op");
  }

  createDriver(operator: Credential) {
    return this.#credential(["create", "--kind", "driver", "--operator", operator.principalId], "drv");
  }

  createObserver(operator: Credential) {
    return this.#credential(["create", "--kind", "observer", "--operator", operator.principalId], "obs");
  }

  rotateDriver(driver: Credential) {
    return this.#credential(["rotate", "--id", driver.principalId], "drv");
  }

  rotateOperator(principalId: string) {
    return this.#credential(["rotate", "--id", principalId], "op");
  }

  async revoke(principalId: string) {
    const { stdout } = await exec(this.binary, ["--home", this.home, "principal", "revoke", "--id", principalId], {
      cwd: this.home, env: this.#env, timeout: this.commandTimeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024,
    });
    return JSON.parse(stdout) as unknown;
  }

  async #credential(args: readonly string[], prefix: "op" | "drv" | "obs"): Promise<Credential> {
    const tokenFile = join(this.home, `credential-${randomUUID()}.token`);
    try {
      const { stdout } = await exec(this.binary, ["--home", this.home, "principal", ...args, "--token-file", tokenFile], {
        cwd: this.home, env: this.#env, timeout: this.commandTimeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024,
      });
      const result: unknown = JSON.parse(stdout);
      if (!isObject(result) || !fields(result, ["principal_id", "token_file"]) ||
          !identifier(result.principal_id, prefix) || result.token_file !== tokenFile) {
        throw new Error("swarm-kernel returned invalid token-file metadata.");
      }
      const token = (await readFile(tokenFile, "utf8")).replace(/\n$/, "");
      if (!canonicalBytes(token)) throw new Error("swarm-kernel wrote an invalid principal token.");
      return { principalId: result.principal_id, token };
    } catch {
      // Keep failed command output and token-file contents out of diagnostics.
      throw new Error(`swarm-kernel principal ${args[0]} failed to deliver a valid token file.`);
    } finally {
      await rm(tokenFile, { force: true });
    }
  }

  client(role: "operator" | "driver", token: string, options?: Pick<KernelClientOptions, "versions" | "capabilities" | "onEvent">) {
    const client = new KernelClient({
      kernelHome: this.home, role, token, capabilities: role === "driver" ? ["ack"] : [], ...options,
    });
    this.#clients.push(client);
    return client;
  }

  async start() {
    if (this.#server) throw new Error("The test kernel is already running.");
    const previousInstance = await publishedInstanceId(this.home);
    const child = spawn(this.binary, ["--home", this.home, "serve"], {
      cwd: this.home, env: this.#env, stdio: "ignore",
    });
    const server = { child, closed: new Promise<void>(resolve => child.once("close", () => resolve())) };
    this.#server = server;
    // A failed spawn also emits close. Keep its error from escaping the test's cleanup.
    child.on("error", () => {});

    const deadline = performance.now() + Math.max(STARTUP_TIMEOUT_MS, this.commandTimeoutMs);
    while (performance.now() < deadline) {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`swarm-kernel serve exited before publishing discovery (exit ${child.exitCode}, signal ${child.signalCode}).`);
      }
      const instance = await publishedInstanceId(this.home);
      if (instance && instance !== previousInstance) return;
      await delay(POLL_INTERVAL_MS);
    }
    throw new Error("swarm-kernel serve did not publish fresh discovery before the startup deadline.");
  }

  /** `SIGSTOP` makes a kernel that accepts connections and answers nothing, until `SIGCONT`. */
  signal(signal: "SIGSTOP" | "SIGCONT") { this.#server?.child.kill(signal); }

  async stop(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
    const server = this.#server;
    if (!server) return;
    server.child.kill(signal);
    const timeoutMs = signal === "SIGTERM" ? GRACEFUL_SHUTDOWN_TIMEOUT_MS : FORCED_SHUTDOWN_TIMEOUT_MS;
    let exited = await waitForClose(server, timeoutMs);
    if (!exited && signal === "SIGTERM") {
      server.child.kill("SIGKILL");
      exited = await waitForClose(server, FORCED_SHUTDOWN_TIMEOUT_MS);
    }
    if (!exited) throw new Error("The test kernel did not exit after SIGKILL.");
    this.#server = undefined;
  }

  async dispose() {
    for (const client of this.#clients) client.close();
    try {
      await this.stop();
    } finally {
      await rm(this.home, { recursive: true, force: true });
    }
  }
}
