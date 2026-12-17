import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { quotaProvidersByHand, readableQuotaProviders, type QuotaGap } from "../shared/member-backup";
import type { researchBackupQuotaRpc } from "../shared/research-rpc";

const USAGE_TIMEOUT_MS = 5_000;

/** Paseo's usage list, or undefined if this host cannot read it now. */
export async function readUsage(paseo: Pick<PluginHandlerContext["paseo"], "providers">) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([paseo.providers.listUsage(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), USAGE_TIMEOUT_MS); })]);
  } catch { return undefined; } // Usage can be switched off on this host.
  finally { clearTimeout(timer); }
}

/** Which providers' remaining quota this host can read. Paseo answers from its own cache; no model tokens are spent. */
export async function backupQuota(_input: unknown, { paseo }: PluginHandlerContext): Promise<RpcOutput<typeof researchBackupQuotaRpc>> {
  const usage = await readUsage(paseo);
  return usage ? { available: true, providers: readableQuotaProviders(usage, Date.now()), byHand: quotaProvidersByHand(usage) } : { available: false, providers: [] };
}

/** The accounts for which a quota condition cannot act now, as the last looks found them. Only in memory: the next turn or Apply looks again. */
const gaps = new Map<string, QuotaGap>();
export const quotaGap = (provider: string) => gaps.get(provider);
/** Undefined: there is a reading that counts. */
export function noteQuotaGap(provider: string, gap: QuotaGap | undefined) {
  if (!gap) gaps.delete(provider);
  else if (gaps.get(provider) !== gap) {
    gaps.set(provider, gap);
    console.warn(`The quota condition of Swarm members on ${provider} cannot act: ${gap === "none" ? "Paseo reports no remaining quota for this account" : "Paseo's reading of this account is out of date, or its age is unknown"}.`);
  }
}
export const forgetQuotaGaps = () => gaps.clear();
