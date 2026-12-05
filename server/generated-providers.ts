import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Member } from "../shared/research-team";
import type { SwarmGrant } from "../shared/swarm-grants";
import { generatedRequestMode } from "../shared/generated-profiles";

type Api = PluginHandlerContext["paseo"];

export function codexLimits(grants: readonly SwarmGrant[]) {
  if (grants.some(grant => grant.capability === "paseo.read")) {
    throw new Error("Generated Codex members cannot use a paseo.read grant. Remove it and re-propose.");
  }
  if (grants.some(grant => grant.capability === "web.fetch" && grant.scope)) {
    throw new Error("Generated Codex members cannot use a host-scoped web.fetch grant.");
  }
  return {
    sandbox_mode: grants.some(grant => grant.capability === "files.write") ? "workspace-write" as const : "read-only" as const,
    sandbox_workspace_write: { writable_roots: [] as [], network_access: false as const, exclude_slash_tmp: true as const, exclude_tmpdir_env_var: true as const },
    approval_policy: "never" as const,
    web_search: grants.some(grant => grant.capability === "web.search") ? "live" as const : "disabled" as const,
    features: { multi_agent_v2: false as const },
  };
}

export const isAgy = (provider: string): provider is "antigravity" | "antigravity-cli" =>
  provider === "antigravity" || provider === "antigravity-cli";
type VersionedProvider = "codex" | "opencode" | "pi" | "antigravity" | "antigravity-cli";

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
  const requiredMode = generatedRequestMode(provider);
  if (requiredMode && (!modeId || modeId === requiredMode)) return provider === "pi" ? undefined : requiredMode;
  if (provider === "claude") {
    if (/^(?:bypass|dontAsk)/i.test(modeId ?? "")) throw new Error("Generated Claude members cannot use bypass or dontAsk modes.");
    return modeId ?? "default";
  }
  if (provider === "opencode" && (!modeId || modeId === "build" || modeId === "plan")) return modeId ?? "build";
  if (provider === "opencode" || provider === "pi" || provider === "codex" || isAgy(provider)) {
    throw new Error(`Generated ${generatedHarnessName(provider)} members cannot use the selected mode.`);
  }
  throw new Error("This provider is unavailable for generated members.");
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

export async function generatedHarnessVersion(paseo: Api, provider: VersionedProvider) {
  let version: string | undefined;
  try {
    const { diagnostic } = await paseo.providers.diagnostic(provider);
    const endpoint = provider === "opencode" ? /^OpenCode server: (\S+)\s*$/m.exec(diagnostic)?.[1] : undefined;
    version = endpoint ? await discoveredOpenCodeVersion(paseo, endpoint)
      : /^  Version: (?:(?:opencode|pi|codex-cli|agy|antigravity)\s+)?v?(\d+\.\d+\.\d+)\s*$/m.exec(diagnostic)?.[1];
  } catch { /* Missing or unreadable host information means the profile cannot be verified. */ }
  const match = version && /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  const [, major, minor, patch] = match ? match.map(Number) : [];
  if (provider === "opencode") {
    if (version && major === 2 && (minor > 0 || patch >= 10)) return version;
    throw new Error("Generated OpenCode members need a verifiable OpenCode v2 installation (2.0.10 or later).");
  }
  if (provider === "codex") {
    if (version && major === 0 && minor >= 173) return version;
    throw new Error("Generated Codex members need a verifiable Codex 0.x installation (0.173.0 or later).");
  }
  if (provider === "pi") {
    if (version && major === 1 && minor >= 8) return version;
    throw new Error("Generated Pi members need a verifiable Pi 1.x installation (1.8.0 or later).");
  }
  if (version && major === 1 && (minor > 5 || (minor === 5 && patch >= 1))) return version;
  throw new Error("Generated agy members need a verifiable Antigravity 1.x installation (1.5.1 or later).");
}

export function generatedHarnessName(provider?: "claude" | VersionedProvider) {
  if (provider === "opencode") return "OpenCode";
  if (provider === "codex") return "Codex";
  if (provider === "pi") return "Pi";
  if (provider && isAgy(provider)) return "agy";
  return "Claude";
}

export class GeneratedStartupError extends Error {
  constructor(memberId: string, readonly harness: string, error: unknown) {
    const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    const code = /\bexit(?:ed with)? code[ :]+(\d{1,3})\b/i.exec(detail)?.[1];
    const reason = detail.includes("sandbox policy could not be verified") ? "Codex sandbox policy could not be verified"
      : detail.includes("Codex Swarm tool policy could not be configured") ? "Codex Swarm tool policy could not be configured"
      : detail.includes("Codex Paseo tool inventory could not be verified") ? "Codex Paseo tool inventory could not be verified"
      : code ? `${harness} exited with code ${code}`
      : /timed? ?out|deadline exceeded/i.test(detail) ? `${harness} initialization timed out`
      : `${harness} did not initialize`;
    super(`Generated member ${memberId}: ${reason}.`);
  }
}

export class ApplySessionConflictError extends Error {
  constructor(reason: "Multiple" | "Conflicting", memberId: string) {
    super(`${reason} sessions for member ${memberId}`);
  }
}
