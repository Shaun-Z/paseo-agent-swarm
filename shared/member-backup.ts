import { z } from "zod";

/**
 * A configured member's backup launch and the conditions under which the plugin may switch to it (REQ-1e): what is
 * stored, its checks, and how Paseo's usage list is read. `backup-decision.ts` judges the conditions. Pure: no Node or React Native APIs.
 */
const minute = 60_000;
const UNITS = { m: minute, h: 60 * minute, d: 24 * 60 * minute } as const;
export const BACKUP_MIN_MS = minute;
export const BACKUP_MAX_MS = 7 * UNITS.d;

/** `10m`, `2h` or `1d` in milliseconds; undefined for any other text. */
export function backupDurationMs(text: string): number | undefined {
  const match = /^([1-9]\d{0,5})([mhd])$/.exec(text.trim());
  return match ? Number(match[1]) * UNITS[match[2] as keyof typeof UNITS] : undefined;
}

export const BackupDurationSchema = z.string().trim().refine(text => {
  const ms = backupDurationMs(text);
  return ms !== undefined && ms >= BACKUP_MIN_MS && ms <= BACKUP_MAX_MS;
}, { params: { kind: "backupDuration" }, message: "Use a time such as 10m, 2h or 1d, from 1 minute to 7 days" });

export const BACKUP_FAILURE_KEYS = ["usageLimitOver", "signedOutAfter", "runtimeLostAfter"] as const;
export type BackupFailureKey = typeof BACKUP_FAILURE_KEYS[number];
export const BACKUP_DEFAULT_FAILURE: Readonly<Record<BackupFailureKey, string>> = { usageLimitOver: "2h", signedOutAfter: "10m", runtimeLostAfter: "10m" };
export const BACKUP_DEFAULT_QUOTA = 10;
export const BACKUP_QUOTA_MIN = 1;
export const BACKUP_QUOTA_MAX = 50;

export const BackupFailureSchema = z.strictObject({
  usageLimitOver: BackupDurationSchema.optional(), signedOutAfter: BackupDurationSchema.optional(), runtimeLostAfter: BackupDurationSchema.optional(),
});
export const BackupQuotaSchema = z.strictObject({
  remainingAtMost: z.number().int().min(BACKUP_QUOTA_MIN).max(BACKUP_QUOTA_MAX),
  resetsLaterThan: BackupDurationSchema.optional(),
});
export const BackupWhenSchema = z.strictObject({ failure: BackupFailureSchema.optional(), quota: BackupQuotaSchema.optional() })
  .refine(when => BACKUP_FAILURE_KEYS.some(key => when.failure?.[key] !== undefined) || when.quota !== undefined, {
    params: { kind: "backupNoCondition" }, message: "Set at least one condition, or remove `when` so that only the button switches",
  });
export type BackupWhen = z.infer<typeof BackupWhenSchema>;

type Launch = { provider: string; model: string; modeId?: string };
const same = (a?: string, b?: string) => (a ?? "").trim() === (b ?? "").trim();
/** A backup with the primary's provider, model and mode would not help when the primary cannot work. */
export const sameLaunch = (primary: Launch, backup: Launch) =>
  same(primary.provider, backup.provider) && same(primary.model, backup.model) && same(primary.modeId, backup.modeId);

type ModeEntry = { provider: string; defaultModeId?: string | null; modes?: readonly { id: string; isUnattended?: boolean; colorTier?: string }[] };
/** Runs without asking the user: Paseo marks the mode as unattended or dangerous. Unknown modes count as not. */
function unattended(entries: readonly ModeEntry[], launch: Launch) {
  const entry = entries.find(item => item.provider === launch.provider.trim());
  const id = launch.modeId?.trim() || entry?.defaultModeId || undefined;
  const mode = entry?.modes?.find(item => item.id === id);
  return mode?.isUnattended === true || mode?.colorTier === "dangerous";
}
/** The backup's mode allows more than the primary's: it runs unattended and the primary does not. */
export function backupAllowsMore(entries: readonly ModeEntry[], primary: Launch, backup: Launch): boolean {
  return unattended(entries, backup) && !unattended(entries, primary);
}

export type QuotaWindow = { usedPct?: number | null; remainingPct?: number | null; resetsAt?: string | null; durationSeconds?: number | null };
type UsageEntry = { providerId: string; status: string; fetchedAt?: string | null; windows?: readonly QuotaWindow[] | null };
type UsageList = { fetchedAt?: string | null; providers: readonly UsageEntry[] };
/** An older reading says nothing about the account now. */
export const QUOTA_FRESH_MS = 15 * minute;
/**
 * The accounts that Paseo reads again by itself when its copy is older than its cache time: 5 minutes, for Claude 15 since 0.21.
 * Paseo's list gives one time for all accounts, the oldest one, so one account that is refreshed by hand makes every reading look old (REQ-1e-F13).
 * Read in Paseo's source (the usage sources of the server) for 0.19.0, 0.20.0, 0.21.0 and 0.21.5. There only `antigravity` is refreshed by hand.
 * The list of Paseo does not say which are. An account that is not named here gets the strict rule: the common time has to be fresh.
 * Check this for each newly supported Paseo version (see the release steps).
 */
const READ_BY_ITSELF: ReadonlySet<string> = new Set(["claude", "codex", "copilot", "cursor", "grok", "kimi", "minimax", "muse", "omp", "opencode-go", "openrouter-host", "zai"]);

/**
 * The windows that Paseo lists for this provider: exactly one `available` entry whose ID equals the provider ID
 * (no aliases), and only windows with a percent. It does not say whether they are of now; see `quotaReading`.
 */
export function quotaWindows<Entry extends UsageEntry>(usage: { providers: readonly Entry[] }, provider: string): NonNullable<Entry["windows"]>[number][] | undefined {
  const accounts = usage.providers.filter(entry => entry.providerId === provider);
  if (accounts.length !== 1 || accounts[0]!.status !== "available") return;
  const windows = (accounts[0]!.windows ?? []).filter(window => typeof window.remainingPct === "number" || typeof window.usedPct === "number");
  return windows.length ? windows : undefined;
}

/** Why a quota condition cannot act: Paseo reports no quota of this account, or its reading is too old. `byHand`: the user may have to refresh it each time. */
export const QUOTA_GAPS = ["none", "old", "byHand"] as const;
export type QuotaGap = typeof QUOTA_GAPS[number];
/**
 * The one rule for which readings count, for the decision, the backup's account, the windows at a return and the editor. The time of the account
 * itself decides if Paseo gives one, and the common time otherwise, except for accounts that Paseo reads by itself. A window whose reset has passed
 * proves an old reading. After a re-read that failed, Paseo can show its last good reading as new, and that counts until a window resets.
 */
export function quotaReading<Entry extends UsageEntry>(usage: { fetchedAt?: string | null; providers: readonly Entry[] } | undefined, provider: string, now: number):
  { windows: NonNullable<Entry["windows"]>[number][]; gap?: undefined } | { windows?: undefined; gap: QuotaGap } {
  const windows = usage && quotaWindows(usage, provider);
  if (!windows) return { gap: "none" };
  const entry = usage.providers.find(({ providerId }) => providerId === provider)!, byItself = READ_BY_ITSELF.has(provider);
  const fresh = (time: string) => now - Date.parse(time) <= QUOTA_FRESH_MS;
  const current = entry.fetchedAt ? fresh(entry.fetchedAt) : byItself || (!!usage.fetchedAt && fresh(usage.fetchedAt));
  if (!current || entry.windows!.some(({ resetsAt }) => resetsAt && Date.parse(resetsAt) <= now)) return { gap: byItself ? "old" : "byHand" };
  return { windows };
}

/** The lowest remaining percent among the windows with at most `atMost` left. Undefined: no such window, or no reading that counts. */
export function lowQuota(usage: UsageList, provider: string, atMost: number, now: number): number | undefined {
  const low = (quotaReading(usage, provider, now).windows ?? []).map(window => window.remainingPct ?? 100 - window.usedPct!).filter(left => left <= atMost);
  return low.length ? Math.max(0, Math.min(...low)) : undefined;
}

const listed = (usage: UsageList, keep: (provider: string) => boolean) => [...new Set(usage.providers.map(entry => entry.providerId))].filter(keep).sort();
/** For the editor: the providers whose quota condition could act now, and those whose reading counts only for a while after a refresh by hand. */
export const readableQuotaProviders = (usage: UsageList, now: number) => listed(usage, provider => !!quotaReading(usage, provider, now).windows);
export const quotaProvidersByHand = (usage: UsageList) => listed(usage, provider => !READ_BY_ITSELF.has(provider) && !!quotaWindows(usage, provider));
