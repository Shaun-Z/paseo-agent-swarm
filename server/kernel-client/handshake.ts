import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { fields, isObject, KernelClientError, protocolError, uint53, unavailable, uniqueStrings, versionList, versionString } from "./errors";
import { FRAME_MAX, PRE_AUTH_MAX } from "./framing";

export type KernelRole = "driver" | "operator" | "session" | "observer";
export interface Hello extends Record<string, unknown> {
  readonly versions: readonly string[];
  readonly role: KernelRole;
  readonly capabilities: readonly string[];
  readonly client_nonce: string;
}

interface HelloSelection {
  readonly version: string;
  readonly kernel_instance_id: string;
  readonly node_id: string;
  readonly server_nonce: string;
  readonly capabilities: readonly string[];
  readonly max_frame: number;
}

export interface HelloResult extends HelloSelection, Record<string, unknown> {
  readonly proof: string;
}

export type KernelPrincipal =
  | { readonly kind: "operator" | "driver"; readonly id: string }
  | { readonly kind: "observer"; readonly id: string; readonly operator: string };

const crockford = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
export function identifier(value: unknown, prefix: string): value is string {
  const start = prefix + "_";
  return typeof value === "string" && value.length === start.length + 26 &&
    value.startsWith(start) && crockford.test(value.slice(start.length));
}

export function canonicalBytes(value: unknown): Buffer | undefined {
  if (typeof value !== "string" || value.length !== 43 || !/^[A-Za-z0-9_-]{43}$/.test(value)) return undefined;
  const decoded = Buffer.from(value, "base64url");
  if (decoded.length === 32 && decoded.toString("base64url") === value) return decoded;
}

const capability = (value: unknown): value is string =>
  typeof value === "string" && value.trim() === value && /^[a-z][a-z0-9_.-]{0,63}$/.test(value);
const driverCapabilities = new Set(["ack", "occupancy", "lifecycle", "idempotent_deliver"]);
/** New in 0.3 (SPEC §14.1). */
const driverCapabilities03 = new Set(["idempotent_lifecycle", "availability"]);
/** The kernel grants the other roles nothing, except `availability` to an operator in 0.3. */
const granted = (role: KernelRole, version: string, name: string) => role === "driver"
  ? driverCapabilities.has(name) || (version === "0.3" && driverCapabilities03.has(name))
  : role === "operator" && version === "0.3" && name === "availability";

export function newHello(role: KernelRole, versions: readonly string[], capabilities: readonly string[]): Hello {
  if (!(["driver", "operator", "session", "observer"] as const).includes(role) ||
      !versionList(versions) || !uniqueStrings(capabilities, 32, capability)) {
    throw new KernelClientError("invalid_params", "The kernel handshake settings are invalid.");
  }
  return { role, versions: [...versions], capabilities: [...capabilities], client_nonce: randomBytes(32).toString("base64url") };
}

function u32(value: number) {
  const buffer = Buffer.allocUnsafe(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

function field(value: Buffer | string) {
  const bytes = typeof value === "string" ? Buffer.from(value, "ascii") : value;
  return [u32(bytes.length), bytes];
}

function list(values: readonly string[]) {
  return [u32(values.length), ...values.flatMap(field)];
}

export function helloTranscript(hello: Hello, result: HelloSelection) {
  const clientNonce = canonicalBytes(hello.client_nonce);
  const serverNonce = canonicalBytes(result.server_nonce);
  if (!clientNonce || !serverNonce) throw protocolError("The hello transcript contains an invalid nonce.");
  return Buffer.concat([
    ...field("swarm-kernel/hello-proof/1"), ...field(clientNonce), ...field(serverNonce),
    ...field(result.version), ...field(result.kernel_instance_id), ...field(result.node_id), ...field(hello.role),
    ...list(hello.versions), ...list(hello.capabilities), ...list(result.capabilities), u32(result.max_frame),
  ]);
}

export function verifyHello(hello: Hello, result: Record<string, unknown>, instanceId: string, secret: Buffer): HelloResult {
  // Compare the instance and version before inspecting or calculating the proof.
  if (result.kernel_instance_id !== instanceId) throw unavailable();
  if (!versionString(result.version)) throw protocolError("The kernel selected an invalid protocol version.");
  if (!hello.versions.includes(result.version)) {
    throw new KernelClientError("unsupported_version", "The kernel selected a protocol version the client did not offer.");
  }

  if (!fields(result, ["version", "kernel_instance_id", "node_id", "server_nonce", "capabilities", "max_frame", "proof"]) ||
      !identifier(result.node_id, "node") || !canonicalBytes(result.server_nonce) ||
      !uint53(result.max_frame) || result.max_frame < PRE_AUTH_MAX || result.max_frame > FRAME_MAX ||
      !uniqueStrings(result.capabilities, 32, capability) ||
      result.capabilities.some((entry, index, all) => !hello.capabilities.includes(entry) ||
        (index > 0 && all[index - 1] >= entry) || !granted(hello.role, result.version as string, entry))) {
    throw protocolError("The kernel returned an invalid hello result.");
  }
  const proof = canonicalBytes(result.proof);
  if (!proof) throw protocolError("The kernel returned an invalid hello proof.");
  const reply = result as HelloResult;
  const expected = createHmac("sha256", secret).update(helloTranscript(hello, reply)).digest();
  if (!timingSafeEqual(proof, expected)) throw unavailable();
  return reply;
}

export function readAuth(result: Record<string, unknown>, role: KernelRole, version = "0.1"): { principal: KernelPrincipal; scopes: string[] } {
  const { principal, scopes } = result;
  if (role === "observer" && (version === "0.2" || version === "0.3") && fields(result, ["principal", "scopes"]) &&
      isObject(principal) && fields(principal, ["kind", "id", "operator"]) && principal.kind === "observer" &&
      identifier(principal.id, "obs") && identifier(principal.operator, "op") &&
      uniqueStrings(scopes, 256, entry => identifier(entry, "swarm"))) {
    return { principal: { kind: role, id: principal.id, operator: principal.operator }, scopes };
  }
  if (!fields(result, ["principal", "scopes"]) || (role !== "driver" && role !== "operator") ||
      !isObject(principal) || !fields(principal, ["kind", "id"]) || principal.kind !== role ||
      !identifier(principal.id, role === "driver" ? "drv" : "op") ||
      !uniqueStrings(scopes, 256, entry => identifier(entry, "swarm"))) {
    throw protocolError("The kernel returned an invalid authentication result.");
  }
  return { principal: { kind: role, id: principal.id } satisfies KernelPrincipal, scopes };
}
