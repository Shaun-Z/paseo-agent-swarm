import { isObject, protocolError } from "./errors";

export const PRE_AUTH_MAX = 16 * 1024;
export const FRAME_MAX = 1024 * 1024;

function checkLimit(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > FRAME_MAX) throw protocolError("Invalid frame limit.");
}

// Measure before serializing so even a control-heavy string cannot create an oversized buffer.
function quotedByteLength(value: string, budget: number) {
  let size = 2;
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code === 0 || (code >= 0xd800 && code <= 0xdfff) ||
        (code >= 0xfdd0 && code <= 0xfdef) || (code & 0xffff) >= 0xfffe) {
      throw protocolError("A request contains a character forbidden by I-JSON or the kernel protocol.");
    }
    if (code < 32) size += "\b\t\n\f\r".includes(character) ? 2 : 6;
    else if (character === '"' || character === "\\") size += 2;
    else if (code < 0x80) size++;
    else if (code < 0x800) size += 2;
    else size += code < 0x10000 ? 3 : 4;
    if (size > budget) throw protocolError("The request exceeds the kernel's frame limit.");
  }
  return size;
}

/** Serialize plain JSON data only. Canonical mode orders keys by UTF-16 code units (RFC 8785). */
export function serializeObject(value: Record<string, unknown>, limit: number, canonical = false) {
  checkLimit(limit);
  if (!isObject(value)) throw protocolError("The frame must contain an object.");
  const parts: string[] = [];
  let remaining = limit;
  const append = (part: string, bytes = part.length) => {
    remaining -= bytes;
    if (remaining < 0) throw protocolError("The request exceeds the kernel's frame limit.");
    parts.push(part);
  };
  const quoted = (value: string) => {
    const length = quotedByteLength(value, remaining);
    append(JSON.stringify(value), length);
  };
  const write = (entry: unknown, depth: number) => {
    if (typeof entry === "string") quoted(entry);
    else if (entry === null || typeof entry === "boolean" || (typeof entry === "number" && Number.isFinite(entry))) {
      append(JSON.stringify(entry));
    } else if (typeof entry === "object" && entry !== null) {
      if (depth > 32) throw protocolError("A request exceeds the maximum JSON nesting depth.");
      if (Array.isArray(entry)) {
        if (entry.length > remaining) throw protocolError("The request exceeds the kernel's frame limit.");
        append("[");
        for (let index = 0; index < entry.length; index++) {
          const property = Object.getOwnPropertyDescriptor(entry, index);
          if (!property || !Object.hasOwn(property, "value")) throw protocolError("A request must contain plain JSON data.");
          if (index > 0) append(",");
          write(property.value, depth + 1);
        }
        append("]");
        return;
      }
      const prototype = Object.getPrototypeOf(entry);
      if (prototype !== Object.prototype && prototype !== null) throw protocolError("A request must contain plain JSON data.");
      const keys: string[] = [];
      for (const key in entry) {
        if (!Object.hasOwn(entry, key)) continue;
        if (keys.length >= remaining) throw protocolError("The request exceeds the kernel's frame limit.");
        keys.push(key);
      }
      if (canonical) keys.sort();
      append("{");
      for (const [index, key] of keys.entries()) {
        const property = Object.getOwnPropertyDescriptor(entry, key);
        if (!property || !Object.hasOwn(property, "value")) throw protocolError("A request must contain plain JSON data.");
        if (index > 0) append(",");
        quoted(key);
        append(":");
        write(property.value, depth + 1);
      }
      append("}");
    } else {
      throw protocolError("A request must contain plain JSON data.");
    }
  };
  write(value, 1);
  return parts.join("");
}

export function encodeFrame(value: Record<string, unknown>, limit: number) {
  const payload = serializeObject(value, limit);
  const size = Buffer.byteLength(payload);
  const frame = Buffer.allocUnsafe(4 + size);
  frame.writeUInt32BE(size);
  frame.write(payload, 4, size, "utf8");
  return frame;
}

export function decodeObject(payload: Uint8Array): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(payload));
  } catch {
    throw protocolError("The kernel frame does not contain valid UTF-8 JSON.");
  }
  if (!isObject(value)) throw protocolError("The kernel frame must contain an object.");
  return value;
}

/** Reads only the four-byte header before allocating a bounded payload. */
export class FrameDecoder {
  private readonly header = Buffer.alloc(4);
  private headerUsed = 0;
  private payload?: Buffer;
  private payloadUsed = 0;

  constructor(private limit: number) { checkLimit(limit); }

  setLimit(limit: number) {
    checkLimit(limit);
    if (this.headerUsed || this.payload) throw protocolError("Cannot change the frame limit during a frame.");
    this.limit = limit;
  }

  push(chunk: Buffer, onFrame: (frame: Record<string, unknown>) => void) {
    let offset = 0;
    while (offset < chunk.length) {
      if (!this.payload) {
        const count = Math.min(chunk.length - offset, 4 - this.headerUsed);
        chunk.copy(this.header, this.headerUsed, offset, offset + count);
        this.headerUsed += count;
        offset += count;
        if (this.headerUsed < 4) continue;
        const length = this.header.readUInt32BE();
        if (length === 0 || length > this.limit) throw protocolError("Invalid kernel frame length.");
        this.payload = Buffer.allocUnsafe(length);
        this.headerUsed = 0;
      }

      const count = Math.min(chunk.length - offset, this.payload.length - this.payloadUsed);
      chunk.copy(this.payload, this.payloadUsed, offset, offset + count);
      this.payloadUsed += count;
      offset += count;
      if (this.payloadUsed !== this.payload.length) continue;
      const payload = this.payload;
      this.payload = undefined;
      this.payloadUsed = 0;
      onFrame(decodeObject(payload));
    }
  }

  end() {
    if (this.headerUsed || this.payload) throw protocolError("The kernel closed a partial frame.");
  }
}
