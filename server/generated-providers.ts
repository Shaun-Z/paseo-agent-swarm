import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Member } from "../shared/research-team";
import type { SwarmGrant } from "../shared/swarm-grants";

type Api = PluginHandlerContext["paseo"];

export const codexUnavailable = "Codex generated members are unavailable. Paseo cannot yet verify the required file and tool restrictions before the first prompt.";

export function openCodeLimits(grants: readonly SwarmGrant[]) {
  if (grants.some(grant => grant.capability === "shell")) throw new Error("Generated OpenCode members cannot use a shell grant.");
  if (grants.some(grant => grant.capability === "web.fetch" && grant.scope)) {
    throw new Error("Generated OpenCode members cannot use a host-scoped web.fetch grant.");
  }
  const allow = (capability: SwarmGrant["capability"]) =>
    grants.some(grant => grant.capability === capability) ? "allow" as const : "deny" as const;
  return { auto_accept: false as const, permission: {
    read: allow("files.read"), edit: allow("files.write"), websearch: allow("web.search"), webfetch: allow("web.fetch"),
    bash: "deny" as const, task: "deny" as const, external_directory: "deny" as const,
    glob: "deny" as const, grep: "deny" as const, list: "deny" as const,
  } };
}

export function generatedMode(settings: Member["launchSnapshot"]) {
  const { provider, modeId } = settings;
  if (provider === "codex") throw new Error(codexUnavailable);
  if (provider === "claude") {
    if (/^(?:bypass|dontAsk)/i.test(modeId ?? "")) throw new Error("Generated Claude members cannot use bypass or dontAsk modes.");
    return modeId ?? "default";
  }
  if (provider === "opencode" && (!modeId || modeId === "build" || modeId === "plan")) return modeId ?? "build";
  if (provider === "pi" && (!modeId || modeId === "default")) return undefined;
  if (provider === "opencode" || provider === "pi") throw new Error(`Generated ${provider === "opencode" ? "OpenCode" : "Pi"} members cannot use the selected mode.`);
  throw new Error("Phase 1 can create only Claude members and supported OpenCode or Pi members.");
}

async function discoveredOpenCodeVersion(paseo: Api, endpoint: string) {
  const url = new URL(endpoint);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) return;
  const { config } = await paseo.config.get();
  const raw = config as { agents?: { providers?: { opencode?: { env?: { XDG_STATE_HOME?: unknown } } } } };
  const configured = raw.agents?.providers?.opencode?.env?.XDG_STATE_HOME;
  const env = typeof configured === "string" ? configured : process.env.XDG_STATE_HOME;
  const state = env ?? join(homedir(), ".local", "state");
  const { url: published, version } = JSON.parse(await readFile(join(state, "opencode", "service.json"), "utf8"));
  if (typeof published === "string" && new URL(published).href === url.href && typeof version === "string") return version;
}

export async function generatedHarnessVersion(paseo: Api, provider: "opencode" | "pi") {
  let version: string | undefined;
  try {
    const { diagnostic } = await paseo.providers.diagnostic(provider);
    const endpoint = provider === "opencode" ? /^OpenCode server: (\S+)\s*$/m.exec(diagnostic)?.[1] : undefined;
    version = endpoint ? await discoveredOpenCodeVersion(paseo, endpoint)
      : /^  Version: (?:opencode\s+|pi\s+)?v?(\d+\.\d+\.\d+)\s*$/m.exec(diagnostic)?.[1];
  } catch { /* Missing or unreadable host information means the profile cannot be verified. */ }
  const match = version && /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  const [, major, minor, patch] = match ? match.map(Number) : [];
  if (version && (provider === "opencode" ? major === 2 && (minor > 0 || patch >= 10) : major === 1 && minor >= 8)) return version;
  throw new Error(provider === "opencode"
    ? "Generated OpenCode members need a verifiable OpenCode v2 installation (2.0.10 or later)."
    : "Generated Pi members need a verifiable Pi 1.x installation (1.8.0 or later).");
}

export function generatedHarnessName(provider?: "claude" | "opencode" | "pi") {
  return provider === "opencode" ? "OpenCode" : provider === "pi" ? "Pi" : "Claude";
}

export class GeneratedStartupError extends Error {
  constructor(memberId: string, harness: string, error: unknown) {
    const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    const code = /\bexit(?:ed with)? code[ :]+(\d{1,3})\b/i.exec(detail)?.[1];
    const reason = code ? `${harness} exited with code ${code}`
      : /timed? ?out|deadline exceeded/i.test(detail) ? `${harness} initialization timed out`
      : `${harness} did not initialize`;
    super(`Generated member ${memberId}: ${reason}.`);
  }
}
