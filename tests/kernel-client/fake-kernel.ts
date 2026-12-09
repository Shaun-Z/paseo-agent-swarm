import { createHmac } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { KernelClient, type KernelClientOptions, type KernelRole, type MessageSendParams } from "../../server/kernel-client";
import { FRAME_MAX, FrameDecoder, encodeFrame } from "../../server/kernel-client/framing";
import { helloTranscript, type Hello, type HelloResult } from "../../server/kernel-client/handshake";

export const suffix = "0123456789ABCDEFGHJKMNPQRS";
export const instanceId = "inst_" + suffix;
export const nodeId = "node_" + suffix;
export const swarmId = "swarm_" + suffix;
export const deliveryId = "dlv_" + suffix;
export const token = Buffer.alloc(32, 0x33).toString("base64url");
export const secret = Buffer.alloc(32, 0x55).toString("base64url");

export const baseSend: MessageSendParams = {
  swarm_id: swarmId, to: "bob", from: { session_id: "sess_" + suffix, epoch: 1 },
  thread_id: "test-thread", summary: "Hello", body: "Test payload", idempotency_key: "test-key",
};
export function admitted(origin_seq = 1, duplicate = false) {
  return { message_id: { swarm_id: swarmId, origin_node: nodeId, origin_seq },
    state: "admitted", delivery_id: deliveryId, duplicate };
}

export function signedHello(hello: Hello, override: Partial<HelloResult> = {}, key = secret) {
  const result = {
    version: "0.1", kernel_instance_id: instanceId, node_id: nodeId,
    server_nonce: Buffer.alloc(32, 0x22).toString("base64url"),
    capabilities: [], max_frame: FRAME_MAX, ...override,
  };
  return { ...result, proof: createHmac("sha256", Buffer.from(key, "base64url"))
    .update(helloTranscript(hello, result)).digest("base64url") };
}

export function principal(role: KernelRole) {
  return { principal: { kind: role, id: (role === "operator" ? "op_" : "drv_") + suffix }, scopes: [swarmId] };
}

export interface RequestFrame {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

interface PeerConnection {
  socket: Socket;
  frames: RequestFrame[];
  bytes: Buffer[];
  closed: Promise<void>;
  reply(value: Record<string, unknown>): void;
}

type Handler = (frame: RequestFrame, connection: PeerConnection, ordinal: number) => void;
interface FakeOptions {
  hello?: Handler;
  auth?: Handler;
  request?: Handler;
  maxFrame?: number;
  discovery?: Record<string, unknown>;
  listen?: boolean;
}

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

export async function fakeKernel(options: FakeOptions = {}) {
  const home = await mkdtemp(join(tmpdir(), "swarm-kernel-test-"));
  const path = join(home, "kernel.sock");
  const file = join(home, "discovery.json");
  const discovery = { format: 1, versions: ["0.1"], kernel_instance_id: instanceId,
    endpoint: { transport: "unix", path }, pid: 42, discovery_secret: secret, ...options.discovery };
  const received: PeerConnection[] = [];
  const server = createServer(socket => {
    const decoder = new FrameDecoder(FRAME_MAX);
    const connection: PeerConnection = {
      socket, frames: [], bytes: [], closed: new Promise<void>(resolve => socket.once("close", () => resolve())),
      reply: value => { socket.write(encodeFrame(value, FRAME_MAX)); },
    };
    const ordinal = received.push(connection);
    let role: KernelRole = "driver";
    socket.on("error", () => {});
    socket.on("data", (bytes: Buffer) => {
      connection.bytes.push(bytes);
      decoder.push(bytes, value => {
        const request = value as unknown as RequestFrame;
        connection.frames.push(request);
        if (request.method === "hello") {
          const hello = request.params as Hello;
          role = hello.role;
          if (options.hello) options.hello(request, connection, ordinal);
          else connection.reply({ id: request.id, result: signedHello(hello, { max_frame: options.maxFrame ?? FRAME_MAX }) });
        } else if (request.method === "auth") {
          if (options.auth) options.auth(request, connection, ordinal);
          else connection.reply({ id: request.id, result: principal(role) });
        } else if (options.request) {
          options.request(request, connection, ordinal);
        } else {
          connection.reply({ id: request.id, result: {} });
        }
      });
    });
  });
  cleanup.push(async () => {
    for (const connection of received) connection.socket.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  });
  if (options.listen !== false) {
    const listening = once(server, "listening");
    server.listen(path);
    await listening;
  }
  await writeFile(file, JSON.stringify(discovery), { mode: 0o600 });
  await chmod(file, 0o600);
  return {
    home, file, path, discovery, received,
    client(overrides: Partial<KernelClientOptions> = {}) {
      const client = new KernelClient({ kernelHome: home, token, role: "driver", ...overrides });
      cleanup.push(() => client.close());
      return client;
    },
  };
}
