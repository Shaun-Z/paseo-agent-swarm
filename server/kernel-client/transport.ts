import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import { unavailable } from "./errors";

export type KernelEndpoint =
  | { transport: "unix"; path: string }
  | { transport: "named_pipe"; name: string };

export interface KernelPeer {
  readonly transport: KernelEndpoint["transport"];
}

export interface KernelTransport {
  connect(endpoint: KernelEndpoint, signal: AbortSignal): Promise<{ stream: Duplex; peer: KernelPeer }>;
}

export const unixTransport: KernelTransport = {
  async connect(endpoint, signal) {
    // Node and the OS can truncate overlong Unix socket names. Refuse them before connecting.
    if (endpoint.transport !== "unix" || process.platform === "win32" || signal.aborted ||
        Buffer.byteLength(endpoint.path) > (process.platform === "linux" ? 107 : 103)) throw unavailable();
    const stream = createConnection({ path: endpoint.path });
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener("abort", failed);
        stream.off("error", failed);
        stream.off("connect", connected);
      };
      const connected = () => {
        cleanup();
        resolve();
      };
      const failed = () => {
        cleanup();
        stream.destroy();
        reject(unavailable());
      };
      signal.addEventListener("abort", failed, { once: true });
      stream.once("error", failed);
      stream.once("connect", connected);
    });
    // Node's portable socket API exposes no Unix peer credentials.
    return { stream, peer: { transport: "unix" } };
  },
};
