import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { readableQuotaProviders } from "../shared/member-backup";
import type { researchBackupQuotaRpc } from "../shared/research-rpc";

const USAGE_TIMEOUT_MS = 5_000;

/** Which providers' remaining quota this host can read. Paseo answers from its own cache; no model tokens are spent. */
export async function backupQuota(_input: unknown, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchBackupQuotaRpc>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const usage = await Promise.race([paseo.providers.listUsage(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), USAGE_TIMEOUT_MS); })]);
    return usage ? { available: true, providers: readableQuotaProviders(usage) } : { available: false, providers: [] };
  } catch { return { available: false, providers: [] }; } // Usage can be switched off on this host.
  finally { clearTimeout(timer); }
}
