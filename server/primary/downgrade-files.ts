import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { decodeObject, FRAME_MAX, serializeObject } from "../kernel-client/framing";
import { identifier } from "../kernel-client/handshake";
import { downgradeCliV03 } from "../kernel-client/wire-v03";
import { EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import { offlineReceiptLimit, offlineRecordLimit, type OfflineDowngradeCli } from "./downgrade";
import type { FenceScope, FenceStore } from "./fence-store";
import { hostLocalStorage } from "./local-storage";

const requestFile = z.strictObject({
  format: z.literal(1),
  operator: z.string().refine(value => identifier(value, "op")),
  kind: z.literal("operation"),
  method: z.literal("swarm.downgrade"),
  params: downgradeCliV03.downgrade_request,
  receipt: z.string().optional(),
});

async function readFileAt(directory: string, name: string, limit: number, checkStorage: typeof hostLocalStorage) {
  try {
    const parent = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      const info = await parent.stat();
      const descriptor = `/proc/self/fd/${parent.fd}`;
      if (info.uid !== process.geteuid?.() || (info.mode & 0o077) !== 0 || await realpath(descriptor) !== directory) {
        throw new EffectsBlocked("unsafe_handback_files");
      }
      const file = await open(join(descriptor, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await file.stat({ bigint: true });
        const filePath = `/proc/self/fd/${file.fd}`;
        if (!before.isFile() || before.uid !== BigInt(info.uid) || (before.mode & 0o7777n) !== 0o600n ||
            before.nlink !== 1n || before.size > BigInt(limit) ||
            await realpath(filePath) !== join(directory, name) || !await checkStorage([descriptor, filePath])) throw new EffectsBlocked("unsafe_handback_files");
        const bytes = Buffer.allocUnsafe(Number(before.size));
        for (let offset = 0; offset < bytes.length;) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) throw new EffectsBlocked("unsafe_handback_files");
          offset += bytesRead;
        }
        const after = await file.stat({ bigint: true });
        if (after.ctimeNs !== before.ctimeNs || after.size !== before.size) throw new EffectsBlocked("unsafe_handback_files");
        return bytes;
      } finally { await file.close(); }
    } finally { await parent.close(); }
  } catch {
    throw new EffectsBlocked("unsafe_handback_files");
  }
}

/** Read the artifacts produced by the human's pinned CLI, without starting any process. */
export class OfflineDowngradeFiles implements OfflineDowngradeCli {
  constructor(private readonly fence: FenceStore, private readonly operatorId: string,
    private readonly checkStorage = hostLocalStorage) {}

  private directory(scope: Readonly<FenceScope>, operationId: string) {
    if (scope !== this.fence.scope) throw new EffectsBlocked("fence_changed");
    this.fence.controlRevision();
    return join(this.fence.directory, `offline-handback-${contentDigest(operationId).slice(7)}`);
  }

  async downgrade(scope: Readonly<FenceScope>, request: Parameters<OfflineDowngradeCli["downgrade"]>[1]) {
    const directory = this.directory(scope, request.operation_id);
    const requestBytes = await readFileAt(directory, "request.json", offlineReceiptLimit, this.checkStorage);
    try {
      const local = requestFile.parse(decodeObject(requestBytes));
      if (local.operator !== this.operatorId || (local.receipt !== undefined && local.receipt !== join(directory, "receipt.json")) ||
          serializeObject(local.params, FRAME_MAX, true) !== serializeObject(request, FRAME_MAX, true)) {
        throw new EffectsBlocked("invalid_downgrade_request");
      }
    } catch { throw new EffectsBlocked("invalid_downgrade_request"); }
    return {
      receipt: await readFileAt(directory, "receipt.json", offlineReceiptLimit, this.checkStorage),
      record: await readFileAt(directory, "handback.json", offlineRecordLimit, this.checkStorage),
    };
  }

  async consume(scope: Readonly<FenceScope>, receipt: Parameters<OfflineDowngradeCli["consume"]>[1], _consumerOperationId: string) {
    return readFileAt(this.directory(scope, receipt.operation_id), "consumed.json", offlineRecordLimit, this.checkStorage);
  }
}
