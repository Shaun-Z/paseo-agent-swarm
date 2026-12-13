import { wireReasonsV03 } from "./wire-v03";
import type { KernelV03ErrorReason } from "./wire-v03";

const wireMessages = {
  protocol_error: "The kernel reported a protocol error.",
  unsupported_version: "The kernel and client do not support a common protocol version.",
  unauthenticated: "The kernel rejected authentication.",
  unsupported_credential: "The kernel does not support the credential type.",
  forbidden: "The kernel refused the operation.",
  not_found: "The requested resource is unavailable.",
  invalid_params: "The kernel request has invalid parameters.",
  conflict: "The kernel reported a conflict.",
  busy: "The kernel is busy.",
  stale_lease: "The delivery lease is stale.",
  corrupt_store: "The kernel detected a storage integrity failure.",
  internal: "The kernel could not complete the operation.",
} as const;

export type KernelWireErrorCode = keyof typeof wireMessages;
type ReasonCode = keyof typeof wireReasonsV03;
export type KernelV03WireError = { message: string } & (
  | { code: "busy"; data: { retry_after_ms: number } }
  | { code: "unsupported_version"; data: { supported: string[] } }
  | { [Code in ReasonCode]: {
      code: Code; data?: ReturnType<(typeof wireReasonsV03)[Code]["parse"]>;
    } }[ReasonCode]
  | { code: Exclude<KernelWireErrorCode, ReasonCode | "busy" | "unsupported_version">; data?: never }
);
type SpawnRefusal = Extract<ReturnType<(typeof wireReasonsV03)["forbidden"]["parse"]>, { reason: "spawn_refused" }>;
type ClientErrorCode = "kernel_unavailable" | "handshake_timeout" | "request_timeout" | "client_busy" | "client_closed";

export class KernelClientError extends Error {
  readonly code: KernelWireErrorCode | ClientErrorCode;
  readonly retryAfterMs?: number;
  readonly supportedVersions?: readonly string[];
  declare readonly reason?: KernelV03ErrorReason;
  /** Only with the reason `spawn_refused`: every reason, in the kernel's order. */
  declare readonly reasons?: SpawnRefusal["reasons"];
  /** Only with `spawn_refused` for the rate: when the window has room again. */
  declare readonly nextAvailableAtMs?: number;

  constructor(code: KernelWireErrorCode | ClientErrorCode, message: string,
    details: { retryAfterMs?: number; supportedVersions?: readonly string[]; reason?: KernelV03ErrorReason;
      reasons?: SpawnRefusal["reasons"]; nextAvailableAtMs?: number } = {},
  ) {
    super(message);
    this.name = "KernelClientError";
    this.code = code;
    this.retryAfterMs = details.retryAfterMs;
    this.supportedVersions = details.supportedVersions;
    if (details.reason !== undefined) this.reason = details.reason;
    if (details.reasons !== undefined) this.reasons = details.reasons;
    if (details.nextAvailableAtMs !== undefined) this.nextAvailableAtMs = details.nextAvailableAtMs;
  }
}

export const protocolError = (message: string) => new KernelClientError("protocol_error", message);
export const unavailable = () => new KernelClientError("kernel_unavailable", "The kernel is unavailable.");

/** A verified hello belonged to an unexpected node. The bearer token has not been sent. */
export class KernelNodeMismatch extends KernelClientError {
  constructor() { super("kernel_unavailable", "The kernel is unavailable."); }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function fields(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) {
  return required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

export const uint53 = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const versionPattern = /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$/;
export const versionString = (value: unknown): value is string =>
  typeof value === "string" && value.trim() === value && versionPattern.test(value);

export function uniqueStrings(value: unknown, max: number, predicate: (entry: unknown) => entry is string): value is string[] {
  return Array.isArray(value) && value.length <= max &&
    Array.from(value).every(predicate) && new Set(value).size === value.length;
}

export const versionList = (value: unknown): value is string[] =>
  uniqueStrings(value, 16, versionString) && value.length > 0;

export function readWireError(value: unknown, version = "0.1") {
  const malformed = () => protocolError("The kernel returned an invalid error envelope.");
  if (!isObject(value) || !fields(value, ["code", "message"], ["data"]) ||
      typeof value.code !== "string" || !Object.hasOwn(wireMessages, value.code) ||
      typeof value.message !== "string" || value.message.length === 0 || Buffer.byteLength(value.message) > 1024 ||
      /[\u0000-\u001f\u007f-\u009f]/.test(value.message)) throw malformed();

  const code = value.code as KernelWireErrorCode;
  // Peer text is never included in diagnostics, including during an unauthenticated handshake.
  if (code === "busy") {
    if (!isObject(value.data) || !fields(value.data, ["retry_after_ms"]) || !uint53(value.data.retry_after_ms)) throw malformed();
    return new KernelClientError(code, wireMessages[code], { retryAfterMs: value.data.retry_after_ms });
  }
  if (code === "unsupported_version") {
    if (!isObject(value.data) || !fields(value.data, ["supported"]) || !versionList(value.data.supported)) throw malformed();
    return new KernelClientError(code, wireMessages[code], { supportedVersions: value.data.supported });
  }
  if (version === "0.3" && (code === "forbidden" || code === "conflict" || code === "invalid_params") &&
      Object.hasOwn(value, "data")) {
    const parsed = wireReasonsV03[code].safeParse(value.data);
    if (!parsed.success) throw malformed();
    const { data } = parsed;
    return new KernelClientError(code, wireMessages[code], data.reason === "spawn_refused"
      ? { reason: data.reason, reasons: data.reasons, nextAvailableAtMs: data.next_available_at_ms } : { reason: data.reason });
  }
  if (Object.hasOwn(value, "data")) throw malformed();
  return new KernelClientError(code, wireMessages[code]);
}
