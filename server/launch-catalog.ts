import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { providerCatalogEntries } from "../shared/provider-catalog";

type Providers = PluginHandlerContext["paseo"]["providers"];

export async function launchCatalog(providers: Providers, cwd: string, requested?: readonly string[]) {
  const snapshot = await providers.snapshot({ cwd });
  if (!providerCatalogEntries(snapshot).some(entry => entry.enabled && entry.status === "loading" && (!requested || requested.includes(entry.provider)))) {
    return snapshot;
  }
  // The daemon starts discovery on a cold checkout. A timeout may still leave the
  // providers we need ready, so validate the newest snapshot in that case.
  try {
    return await providers.waitForReady({ cwd, timeoutMs: 5_000 });
  } catch {
    return providers.snapshot({ cwd });
  }
}
