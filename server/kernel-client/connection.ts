import type { Duplex } from "node:stream";
import { fields, isObject, KernelClientError, protocolError, readWireError, uint53, unavailable } from "./errors";
import { encodeFrame, FRAME_MAX, FrameDecoder, PRE_AUTH_MAX } from "./framing";
import { identifier } from "./handshake";
import { lifecycleAvailableV03 } from "./wire-v03";

export interface MessageId {
  swarm_id: string;
  origin_node: string;
  origin_seq: number;
}

export type DeliveryState = "admitted" | "queued" | "dispatching" | "handed_off" | "uncertain" | "failed" | "expired";
const deliveryStates = new Set<unknown>(["admitted", "queued", "dispatching", "handed_off", "uncertain", "failed", "expired"]);

export type KernelEvent =
  | { event: "delivery.available"; params: Record<string, never> }
  | { event: "lifecycle.available"; params: Record<string, never> }
  | { event: "message.state"; params: {
    message_id: MessageId; delivery_id: string; state: DeliveryState; outcome_unknown: boolean;
  } };

export function isMessageId(value: unknown): value is MessageId {
  return isObject(value) && fields(value, ["swarm_id", "origin_node", "origin_seq"]) &&
    identifier(value.swarm_id, "swarm") && identifier(value.origin_node, "node") &&
    uint53(value.origin_seq) && value.origin_seq > 0;
}

function readEvent(frame: Record<string, unknown>, version: string): KernelEvent {
  const { event, params } = frame;
  if (fields(frame, ["event", "params"]) && isObject(params)) {
    if (event === "delivery.available" && fields(params, [])) return { event, params: {} };
    if (event === "lifecycle.available" && version === "0.3" && lifecycleAvailableV03.safeParse(params).success) {
      return { event, params: {} };
    }
    if (event === "message.state" && fields(params, ["message_id", "delivery_id", "state", "outcome_unknown"]) &&
        isMessageId(params.message_id) && identifier(params.delivery_id, "dlv") &&
        deliveryStates.has(params.state) && typeof params.outcome_unknown === "boolean") {
      return { event, params: {
        message_id: params.message_id, delivery_id: params.delivery_id,
        state: params.state as DeliveryState, outcome_unknown: params.outcome_unknown,
      } };
    }
  }
  throw protocolError("The kernel returned an invalid event.");
}

type ObjectResult = Record<string, unknown>;
type Pending = {
  resolve(result: ObjectResult): void;
  reject(error: KernelClientError): void;
  timer?: ReturnType<typeof setTimeout>;
};

export const MAX_PENDING_REQUESTS = 16;
const MAX_QUEUED_BYTES = 2 * (FRAME_MAX + 4);

export class KernelConnection {
  private readonly lifetime = new AbortController();
  private readonly decoder = new FrameDecoder(PRE_AUTH_MAX);
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private frameLimit = PRE_AUTH_MAX;
  private authenticated = false;
  private version = "0.1";
  private failure?: KernelClientError;

  constructor(private readonly stream: Duplex, private readonly onEvent?: (event: KernelEvent) => void) {
    stream.on("data", this.onData);
    stream.on("error", this.onTransportFailure);
    stream.once("end", this.onEof);
    stream.once("close", this.onTransportFailure);
    if (stream.destroyed || stream.readableEnded) this.onTransportFailure();
  }

  get closed() { return this.failure !== undefined; }
  get signal() { return this.lifetime.signal; }

  assertOpen() {
    if (this.failure) throw this.failure;
  }

  selectVersion(version: string) {
    this.version = version;
  }

  activate(limit: number) {
    this.decoder.setLimit(limit);
    this.frameLimit = limit;
    this.authenticated = true;
  }

  private onData = (chunk: Buffer) => {
    try {
      if (!Buffer.isBuffer(chunk)) throw protocolError("The kernel transport must produce bytes.");
      this.decoder.push(chunk, frame => {
        if (this.failure) throw this.failure;
        this.receive(frame);
      });
    } catch (err) {
      this.close(err instanceof KernelClientError ? err : protocolError("The kernel frame could not be read."));
    }
  };

  private onEof = () => {
    const error = this.pending.size > 0 ? protocolError("The kernel closed without answering a request.") : unavailable();
    this.finish(error);
  };

  private onTransportFailure = () => this.finish(unavailable());

  private finish(error: KernelClientError) {
    if (this.failure) return;
    try {
      this.decoder.end();
      this.close(error);
    } catch (err) {
      this.close(err instanceof KernelClientError ? err : protocolError("The kernel frame was incomplete."));
    }
  };

  private receive(frame: ObjectResult) {
    if (Object.hasOwn(frame, "event")) {
      if (!this.authenticated) throw protocolError("The kernel sent an event before authentication.");
      const event = readEvent(frame, this.version);
      if (this.onEvent) {
        // The consumer can handle its own callback errors without invalidating the connection.
        try { this.onEvent(event); } catch { /* Consumer callback failed. */ }
      }
      return;
    }
    if (!uint53(frame.id)) throw protocolError("The kernel response has no valid request ID.");
    const pending = this.pending.get(frame.id);
    if (!pending) throw protocolError("The kernel response has no matching request.");

    if (fields(frame, ["id", "result"]) && isObject(frame.result)) {
      pending.resolve(frame.result);
    } else if (fields(frame, ["id", "error"])) {
      const error = readWireError(frame.error, this.version);
      pending.reject(error);
      if (!this.authenticated || error.code === "protocol_error") this.close(error);
    } else {
      throw protocolError("The kernel returned an invalid response envelope.");
    }
    clearTimeout(pending.timer);
    this.pending.delete(frame.id);
  }

  async exchange(method: string, params: Record<string, unknown>, timeoutMs?: number,
    onResult?: (result: ObjectResult) => void): Promise<ObjectResult> {
    this.assertOpen();
    if (this.pending.size >= MAX_PENDING_REQUESTS) throw new KernelClientError("client_busy", "Too many kernel requests are in flight.");

    const id = this.nextId;
    if (!Number.isSafeInteger(id)) {
      this.close(unavailable());
      throw this.failure;
    }
    const frame = encodeFrame({ id, method, params }, this.frameLimit);
    if (this.stream.writableLength + frame.length > MAX_QUEUED_BYTES) {
      throw new KernelClientError("client_busy", "The kernel transport write queue is full.");
    }
    this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(() =>
        this.close(new KernelClientError("request_timeout", "The kernel request timed out.")), timeoutMs);
      this.pending.set(id, { resolve: result => { onResult?.(result); resolve(result); }, reject, timer });
      try {
        this.stream.write(frame, error => { if (error) this.onTransportFailure(); });
      } catch {
        this.onTransportFailure();
      }
    });
  }

  close(error: KernelClientError = new KernelClientError("client_closed", "The kernel client was closed.")) {
    if (this.failure) return;
    this.failure = error;
    this.lifetime.abort(error);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.stream.off("data", this.onData);
    this.stream.destroy();
  }
}
