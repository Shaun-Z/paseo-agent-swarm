import { isAbsolute } from "node:path";
import { KernelConnection, MAX_PENDING_REQUESTS, isMessageId } from "./connection";
import type { KernelEvent, MessageId } from "./connection";
import { readDiscovery } from "./discovery";
import { fields, KernelClientError, KernelNodeMismatch, protocolError, unavailable } from "./errors";
import { decodeObject, FRAME_MAX, serializeObject } from "./framing";
import { canonicalBytes, identifier, newHello, readAuth, verifyHello } from "./handshake";
import type { KernelPrincipal, KernelRole } from "./handshake";
import { unixTransport } from "./transport";
import type { KernelPeer, KernelTransport } from "./transport";
import { wireV03 } from "./wire-v03";
import type { KernelV03Method, KernelV03OnlyMethod, KernelV03Params, KernelV03Result } from "./wire-v03";

export { KernelClientError, KernelNodeMismatch } from "./errors";
export type { KernelWireErrorCode, KernelV03WireError } from "./errors";
export type { KernelEvent, DeliveryState, MessageId } from "./connection";
export type { KernelEndpoint, KernelPeer, KernelTransport } from "./transport";
export type { KernelPrincipal, KernelRole } from "./handshake";
export type { KernelV03Method, KernelV03Params, KernelV03Result, KernelV03ErrorReason } from "./wire-v03";

const methods = [
  "policy.commit", "policy.get", "swarm.register", "session.bind", "message.send", "message.get", "message.list",
  "driver.lease", "driver.report", "driver.reconcile", "driver.occupancy", "delivery.resolve",
  "shadow.window.open", "shadow.window.close", "shadow.window.discard", "shadow.windows", "shadow.submit",
  "shadow.gap", "shadow.report", "shadow.stages",
] as const;
// Keep automatic retries close to the original attempt and within the kernel's retention window.
const SEND_RETRY_WINDOW_MS = 60_000;
type LegacyMethod = typeof methods[number];
export type KernelMethod = LegacyMethod | KernelV03OnlyMethod;
type RpcParams = Record<string, unknown>;

function version03Method(method: string): method is KernelV03Method {
  return Object.hasOwn(wireV03, method);
}

export interface MessageSendParams extends RpcParams {
  swarm_id: string;
  from: { session_id: string; epoch: number };
  to: string;
  thread_id: string;
  thread_title?: string;
  reply_to?: MessageId;
  summary: string;
  tag?: "task" | "question" | "update" | "report" | "blocker" | "decision";
  body: string;
  idempotency_key: string;
}

export interface MessageSendResult extends Record<string, unknown> {
  message_id: MessageId;
  delivery_id: string;
  state: "admitted";
  duplicate: boolean;
}

export interface KernelClientOptions {
  readonly kernelHome: string;
  readonly role: KernelRole;
  readonly token: string;
  readonly expectedNodeId?: string;
  readonly versions?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly transport?: KernelTransport;
  readonly handshakeTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly onEvent?: (event: KernelEvent) => void;
}

export interface KernelSession {
  readonly instanceId: string;
  readonly nodeId: string;
  readonly version: string;
  readonly maxFrame: number;
  readonly capabilities: readonly string[];
  readonly principal: KernelPrincipal;
  readonly scopes: readonly string[];
  readonly peer: KernelPeer;
}

export interface KernelV03Connection {
  readonly kernelHome: string;
  readonly session: KernelSession;
  readonly signal: AbortSignal;
  request<Method extends KernelV03Method>(
    method: Method, params: KernelV03Params<NoInfer<Method>>,
  ): Promise<KernelV03Result<Method>>;
}

function invalidParams() {
  return new KernelClientError("invalid_params", "The kernel request has invalid parameters.");
}

function snapshotParams(params: RpcParams) {
  try {
    return decodeObject(Buffer.from(serializeObject(params, FRAME_MAX)));
  } catch {
    throw invalidParams();
  }
}

function validateMessage(params: RpcParams) {
  function textFits(text: unknown, limit: number, forbidden: RegExp) {
    return typeof text === "string" && text.length > 0 && text.length <= limit &&
      Buffer.byteLength(text) <= limit && !forbidden.test(text);
  }
  const controls = /[\u0000-\u001f\u007f-\u009f]/;
  if (typeof params.idempotency_key !== "string" || !/^[\x20-\x7e]{1,128}$/.test(params.idempotency_key) ||
      /[^\x20-\x7e]/.test(params.idempotency_key) || !textFits(params.summary, 480, controls) ||
      !textFits(params.body, 196608, /\u0000/) ||
      (Object.hasOwn(params, "thread_title") && !textFits(params.thread_title, 240, controls))) throw invalidParams();
}

function readSendResult(result: Record<string, unknown>, version: string): MessageSendResult {
  // SPEC §14.15. The 0.3 schema has already checked its contents.
  const optional = version === "0.3" ? ["recipient_availability"] : [];
  if (!fields(result, ["message_id", "delivery_id", "state", "duplicate"], optional) ||
      !isMessageId(result.message_id) || !identifier(result.delivery_id, "dlv") ||
      result.state !== "admitted" || typeof result.duplicate !== "boolean") {
    throw protocolError("The kernel returned an invalid message admission result.");
  }
  return result as MessageSendResult;
}

function timeout(value: number | undefined) {
  if (value === undefined) return 5000;
  if (!Number.isInteger(value) || value < 1 || value > 0x7fffffff) throw invalidParams();
  return value;
}

/** One authenticated principal. Each reconnect rereads discovery and performs a fresh handshake. */
export class KernelClient {
  // Private fields keep the bearer token and discovery/connection internals out of inspect output.
  readonly #options: KernelClientOptions;
  readonly #handshakeMs: number;
  readonly #requestMs: number;
  #opening?: Promise<{ connection: KernelConnection; session: KernelSession }>;
  #entry?: { connection: KernelConnection; session: KernelSession };
  #abortOpen?: AbortController;
  #closed = false;
  #activeRequests = 0;

  constructor(options: KernelClientOptions) {
    if (typeof options.kernelHome !== "string" || !isAbsolute(options.kernelHome) ||
        options.kernelHome.includes("\0") || !canonicalBytes(options.token) ||
        (options.versions?.length ?? 0) > 16 || (options.capabilities?.length ?? 0) > 32) throw invalidParams();
    this.#options = { ...options, versions: [...(options.versions ?? ["0.1", "0.2", "0.3"])], capabilities: [...(options.capabilities ?? [])] };
    this.#handshakeMs = timeout(options.handshakeTimeoutMs);
    this.#requestMs = timeout(options.requestTimeoutMs);
  }

  async connect(): Promise<KernelSession> {
    return (await this.#connection()).session;
  }

  /** Use a single authenticated socket for attachment- and lease-bound requests. */
  async openV03(): Promise<KernelV03Connection> {
    if (this.#options.versions?.length !== 1 || this.#options.versions[0] !== "0.3") {
      throw new KernelClientError("unsupported_version", "A connection-bound client must offer only protocol 0.3.");
    }
    const { connection, session } = await this.#connection();
    return {
      kernelHome: this.#options.kernelHome,
      session,
      signal: connection.signal,
      request: async <Method extends KernelV03Method>(method: Method, params: KernelV03Params<NoInfer<Method>>) =>
        this.#exchange(connection, session, method, snapshotParams(params), true) as Promise<KernelV03Result<Method>>,
    };
  }

  request(method: "message.send", params: MessageSendParams): Promise<MessageSendResult>;
  request<Method extends KernelMethod>(
    method: Method, params: Method extends KernelV03OnlyMethod ? KernelV03Params<Method> : RpcParams,
  ): Promise<Method extends KernelV03OnlyMethod ? KernelV03Result<Method> : RpcParams>;
  request(method: KernelMethod, params: RpcParams): Promise<RpcParams> {
    return this.#dispatch(method, params, false);
  }

  /** Require 0.3, including for the versioned forms of existing methods. */
  requestV03<Method extends KernelV03Method>(
    method: Method, params: KernelV03Params<NoInfer<Method>>,
  ): Promise<KernelV03Result<Method>> {
    return this.#dispatch(method, params, true) as Promise<KernelV03Result<Method>>;
  }

  async #dispatch(method: KernelMethod, params: RpcParams, requireV03: boolean): Promise<RpcParams> {
    if (!version03Method(method) && !methods.includes(method as LegacyMethod)) throw invalidParams();
    if (this.#closed) throw new KernelClientError("client_closed", "The kernel client was closed.");
    if (this.#activeRequests >= MAX_PENDING_REQUESTS) {
      throw new KernelClientError("client_busy", "Too many kernel requests are in flight.");
    }
    this.#activeRequests++;
    try {
      return await this.#request(method, params, requireV03);
    } finally {
      this.#activeRequests--;
    }
  }

  async #request(method: KernelMethod, params: RpcParams, requireV03: boolean) {
    // Keep the original values for the whole operation, even if the caller mutates its object.
    const snapshot = snapshotParams(params);
    if (method === "message.send") validateMessage(snapshot);

    const { connection, session } = await this.#connection();
    const send = (entry: { connection: KernelConnection; session: KernelSession }) =>
      this.#exchange(entry.connection, entry.session, method, snapshot, requireV03);
    const started = Date.now();
    try {
      return await send({ connection, session });
    } catch (err) {
      if (method !== "message.send" || !(err instanceof KernelClientError) ||
          (err.code !== "kernel_unavailable" && err.code !== "request_timeout")) throw err;
      const inRetryWindow = () => {
        const elapsed = Date.now() - started;
        return elapsed >= 0 && elapsed <= SEND_RETRY_WINDOW_MS;
      };
      if (!inRetryWindow()) throw err;
      // At most one transport retry. The same fingerprint and idempotency key cover a lost reply.
      const retry = await this.#connection();
      if (!inRetryWindow()) throw err;
      if (retry.session.nodeId !== session.nodeId || retry.session.principal.id !== session.principal.id) throw unavailable();
      if (retry.session.version !== session.version) {
        throw new KernelClientError("unsupported_version", "The kernel protocol changed during retry.");
      }
      return send(retry);
    }
  }

  #exchange(connection: KernelConnection, session: KernelSession, method: KernelMethod, snapshot: RpcParams, requireV03: boolean) {
    const codec = version03Method(method) ? wireV03[method] : undefined;
    if (requireV03 && !codec) throw invalidParams();
    if ((requireV03 || (codec && "minVersion" in codec)) && session.version !== "0.3") {
      throw new KernelClientError("unsupported_version", "The kernel operation requires protocol 0.3.");
    }
    if (method.startsWith("shadow.") && session.version !== "0.2" && session.version !== "0.3") {
      throw new KernelClientError("unsupported_version", "The kernel does not support shadow mode on this connection.");
    }
    const validate = session.version === "0.3" ? codec : undefined;
    if (validate && !validate.params.safeParse(snapshot).success) throw invalidParams();
    return connection.exchange(method, snapshot, this.#requestMs, result => {
      if (validate && !validate.result.safeParse(result).success) {
        throw protocolError("The kernel returned an invalid protocol 0.3 result.");
      }
      if (method === "message.send") readSendResult(result, session.version);
    });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    const error = new KernelClientError("client_closed", "The kernel client was closed.");
    this.#abortOpen?.abort(error);
    this.#entry?.connection.close(error);
    this.#entry = undefined;
  }

  async #connection() {
    if (this.#closed) throw new KernelClientError("client_closed", "The kernel client was closed.");
    if (this.#entry && !this.#entry.connection.closed) return this.#entry;
    if (this.#opening) return this.#opening;
    const controller = new AbortController();
    this.#abortOpen = controller;
    const { signal } = controller;
    const deadline = setTimeout(() => controller.abort(
      new KernelClientError("handshake_timeout", "The kernel handshake timed out.")), this.#handshakeMs);
    let onAbort: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    this.#opening = Promise.race([this.#open(signal), aborted])
      .then(entry => {
        if (signal.aborted) {
          entry.connection.close(signal.reason);
          signal.throwIfAborted();
        }
        return this.#entry = entry;
      })
      .finally(() => {
        clearTimeout(deadline);
        signal.removeEventListener("abort", onAbort);
        this.#opening = undefined;
        this.#abortOpen = undefined;
      });
    return this.#opening;
  }

  async #open(signal: AbortSignal) {
    const settings = this.#options;
    const hello = newHello(settings.role, settings.versions!, settings.capabilities!);
    const discovery = await readDiscovery(settings.kernelHome);
    signal.throwIfAborted();
    let connected: Awaited<ReturnType<KernelTransport["connect"]>>;
    try {
      connected = await (settings.transport ?? unixTransport).connect(discovery.endpoint, signal);
    } catch {
      signal.throwIfAborted();
      throw unavailable();
    }
    const { stream, peer } = connected;
    if (signal.aborted) {
      stream.destroy();
      signal.throwIfAborted();
    }
    const connection = new KernelConnection(stream, settings.onEvent);
    const abort = () => connection.close(signal.reason as KernelClientError);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const reply = verifyHello(hello, await connection.exchange("hello", hello), discovery.instanceId, discovery.secret);
      connection.selectVersion(reply.version);
      if (settings.expectedNodeId && settings.expectedNodeId !== reply.node_id) throw new KernelNodeMismatch();
      let auth: ReturnType<typeof readAuth> | undefined;
      await connection.exchange("auth", { token: settings.token }, undefined, result => {
        auth = readAuth(result, settings.role, reply.version);
        connection.activate(reply.max_frame);
      });
      signal.throwIfAborted();
      connection.assertOpen();
      if (!auth) throw protocolError("The kernel did not authenticate the client.");
      const session: KernelSession = {
        instanceId: reply.kernel_instance_id, nodeId: reply.node_id, version: reply.version, maxFrame: reply.max_frame,
        capabilities: reply.capabilities, ...auth, peer,
      };
      return { connection, session };
    } catch (err) {
      const error = err instanceof KernelClientError ? err : unavailable();
      connection.close(error);
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
}
