import { constants, type Stats } from "node:fs";
import { open, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fields, isObject, uint53, unavailable, versionList } from "./errors";
import { decodeObject } from "./framing";
import { canonicalBytes, identifier } from "./handshake";
import type { KernelEndpoint } from "./transport";

const DISCOVERY_MAX = 4096;

export interface Discovery {
  readonly endpoint: KernelEndpoint;
  readonly instanceId: string;
  readonly secret: Buffer;
  readonly versions: readonly string[];
}

function readEndpoint(value: unknown): KernelEndpoint | undefined {
  if (!isObject(value)) return undefined;
  if (value.transport === "unix" && fields(value, ["transport", "path"]) &&
      typeof value.path === "string" && value.path.startsWith("/") &&
      value.path.length >= 2 && Array.from(value.path).length <= 1024 &&
      !/[\u0000-\u001f\u007f-\u009f]/.test(value.path)) {
    return { transport: "unix", path: value.path };
  }
  // Named pipes are reserved until a discovery reader can verify a Windows owner SID and ACL.
}

export async function readDiscovery(kernelHome: string): Promise<Discovery> {
  // Reading the secret on Windows requires owner SID and ACL checks first.
  if (process.platform === "win32") throw unavailable();
  try {
    // Normalize trailing separators so lstat cannot follow a final symlink.
    const home = resolve(kernelHome);
    const uid = process.geteuid?.();
    const ownerOnly = (stat: Stats) => stat.uid === uid && (stat.mode & 0o077) === 0;
    const homeStat = await lstat(home);
    if (!homeStat.isDirectory() || !ownerOnly(homeStat)) throw unavailable();
    // Nonblocking open lets fstat reject a FIFO without waiting on a writer.
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const handle = await open(join(home, "discovery.json"), flags);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > DISCOVERY_MAX || !ownerOnly(stat)) throw unavailable();
      const bytes = Buffer.alloc(DISCOVERY_MAX + 1);
      let size = 0;
      while (size < bytes.length) {
        const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      if (size > DISCOVERY_MAX) throw unavailable();
      const value = decodeObject(bytes.subarray(0, size));
      if (!fields(value, ["format", "versions", "endpoint", "kernel_instance_id", "pid", "discovery_secret"]) ||
          value.format !== 1 || !versionList(value.versions) || !identifier(value.kernel_instance_id, "inst") ||
          !uint53(value.pid) || value.pid < 1 || value.pid > 0xffffffff) throw unavailable();
      const endpoint = readEndpoint(value.endpoint);
      const secret = canonicalBytes(value.discovery_secret);
      if (!endpoint || !secret) throw unavailable();
      return { endpoint, instanceId: value.kernel_instance_id, secret, versions: value.versions };
    } finally {
      await handle.close();
    }
  } catch {
    // OS and parsers can include paths or file contents in their errors.
    throw unavailable();
  }
}
