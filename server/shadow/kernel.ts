import { constants } from "node:fs";
import { lstat, open, realpath, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { KernelClient, type KernelClientOptions } from "../kernel-client";
import { canonicalBytes } from "../kernel-client/handshake";
import type { ControlIndex } from "./control-store";
import { rejectCheckoutOverlap, validateHomes, type ShadowPaths } from "./paths";
import { missing, privateDirectory, privateRead, privateWrite } from "./private-files";

type Api = PluginHandlerContext["paseo"];
type Role = "operator" | "observer";
export type Credentials = NonNullable<ControlIndex["credentials"]>;
type Binary = NonNullable<ControlIndex["binary"]>;
const roles = ["operator", "observer"] as const;

/** Open the configured executable after every check. Start it through this descriptor, so that nothing can replace it in between. */
export async function checkedBinary(paths: ShadowPaths, paseo: Api, binary: Binary) {
  const inventory = await validateHomes(paths, paseo);
  if (!isAbsolute(binary.path) || /[\u0000-\u001f\u007f-\u009f]/.test(binary.path)) throw new Error("Choose an absolute kernel executable path.");
  const resolved = await realpath(binary.path);
  rejectCheckoutOverlap([binary.path, resolved], inventory);
  const link = await lstat(binary.path), parent = await lstat(dirname(resolved));
  if (!link.isFile() || !parent.isDirectory() || (parent.mode & 0o022) !== 0) {
    throw new Error("The kernel executable or its containing directory is unsafe.");
  }
  const handle = await open(binary.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.uid !== process.geteuid?.() || (file.mode & 0o122) !== 0o100 ||
        file.ino !== link.ino || file.dev !== link.dev || await realpath(`/proc/self/fd/${handle.fd}`) !== resolved) {
      throw new Error("The kernel executable must be an owner-controlled executable file.");
    }
    if (binary.sha256) {
      const hash = createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      if (hash.digest("hex") !== binary.sha256) throw new Error("The kernel executable does not match the configured SHA-256.");
    }
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

export async function checkKernelBinary(paths: ShadowPaths, paseo: Api, binary: Binary) {
  await (await checkedBinary(paths, paseo, binary)).close();
}

export async function startKernel(paths: ShadowPaths, paseo: Api, binary: Binary) {
  const executable = await checkedBinary(paths, paseo, binary);
  try {
    await privateDirectory(paths.control);
    await privateDirectory(paths.kernel);
    const child = spawn("/proc/self/fd/3", ["--home", paths.kernel, "serve"], {
      cwd: paths.control, detached: true, stdio: ["ignore", "ignore", "ignore", executable.fd],
      env: { PATH: "/usr/bin:/bin" },
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", () => reject(new Error("The kernel process could not be started.")));
    });
    child.unref();
  } finally { await executable.close(); }
}

export class KernelAccess {
  #observer?: { generation: string; client: KernelClient };

  constructor(readonly paths: ShadowPaths, private readonly makeClient = (options: KernelClientOptions) => new KernelClient(options)) {}

  #path(role: Role, generation?: string) {
    return join(this.paths.credentials, `${role}.${generation ?? "staged"}`);
  }

  async #token(role: Role, generation?: string) {
    const token = (await privateRead(this.#path(role, generation), 128)).replace(/\n$/, "");
    if (!canonicalBytes(token)) throw new Error("A kernel credential file is invalid.");
    return token;
  }

  #client(role: Role, token: string, expectedNodeId?: string) {
    return this.makeClient({ kernelHome: this.paths.kernel, token, role, versions: ["0.2"], expectedNodeId });
  }

  async stage(previous?: Credentials) {
    await privateDirectory(this.paths.credentials);
    const staged: Role[] = [];
    const load = async (role: Role) => {
      try {
        const token = await this.#token(role);
        staged.push(role);
        return token;
      } catch (error) {
        if (!previous || !missing(error)) throw new Error("A staged kernel credential is missing or unsafe.");
        return this.#token(role, previous.generation);
      }
    };
    const [operator, observer] = await Promise.all(roles.map(load));
    if (!staged.length) throw new Error("No staged kernel credentials were found.");
    const operatorClient = this.#client("operator", operator, previous?.nodeId);
    const observerClient = this.#client("observer", observer, previous?.nodeId);
    try {
      const [parent, child] = await Promise.all([operatorClient.connect(), observerClient.connect()]);
      if (parent.nodeId !== child.nodeId || parent.instanceId !== child.instanceId || child.principal.kind !== "observer" ||
          child.principal.operator !== parent.principal.id || (previous && previous.operator !== parent.principal.id)) {
        throw new Error("The Observer credential does not belong to this Operator and kernel.");
      }
      const generation = randomUUID();
      const credentials = { generation, nodeId: parent.nodeId, operator: parent.principal.id, observer: child.principal.id };
      try {
        await privateWrite(this.#path("operator", generation), `${operator}\n`, false);
        await privateWrite(this.#path("observer", generation), `${observer}\n`, false);
      } catch (error) { await this.removeGeneration(generation); throw error; }
      return { credentials, staged, nodeId: parent.nodeId };
    } finally { observerClient.close(); operatorClient.close(); }
  }

  async finalize(staged: Role[], previous?: Credentials) {
    this.close();
    await Promise.all(staged.map(role => unlink(this.#path(role)).catch(() => {})));
    if (previous) await this.removeGeneration(previous.generation);
  }

  async removeGeneration(generation: string) {
    await Promise.all(roles.map(role => unlink(this.#path(role, generation)).catch(() => {})));
  }

  async operator<T>(credentials: Credentials, work: (client: KernelClient) => Promise<T>) {
    const token = await this.#token("operator", credentials.generation);
    const client = this.#client("operator", token, credentials.nodeId);
    try {
      const session = await client.connect();
      if (session.principal.id !== credentials.operator) throw new Error("The kernel Operator credential changed.");
      return await work(client);
    } finally { client.close(); }
  }

  async observer(credentials: Credentials) {
    if (this.#observer?.generation !== credentials.generation) {
      this.close();
      const token = await this.#token("observer", credentials.generation);
      this.#observer = { generation: credentials.generation, client: this.#client("observer", token, credentials.nodeId) };
    }
    const client = this.#observer.client;
    const { principal } = await client.connect();
    if (principal.kind !== "observer" || principal.id !== credentials.observer || principal.operator !== credentials.operator) {
      this.close();
      throw new Error("The kernel Observer credential changed.");
    }
    return client;
  }

  close() { this.#observer?.client.close(); this.#observer = undefined; }
}
