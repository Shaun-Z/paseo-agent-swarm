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
type UsageEntry = { providerId: string; status: string; windows?: readonly QuotaWindow[] | null };
/** An older reading says nothing about the account now. */
export const QUOTA_FRESH_MS = 15 * minute;
/**
 * The windows that a quota condition reads for this provider: exactly one `available` entry whose ID equals the provider ID
 * (no aliases), and only windows with a percent. Undefined when there is no such reading.
 */
export function quotaWindows(usage: { providers: readonly UsageEntry[] }, provider: string): QuotaWindow[] | undefined {
  const accounts = usage.providers.filter(entry => entry.providerId === provider);
  if (accounts.length !== 1 || accounts[0]!.status !== "available") return;
  const windows = (accounts[0]!.windows ?? []).filter(window => typeof window.remainingPct === "number" || typeof window.usedPct === "number");
  return windows.length ? windows : undefined;
}

/** The lowest remaining percent among the windows with at most `atMost` left. Undefined: no such window, or no fresh reading. */
export function lowQuota(usage: { providers: readonly UsageEntry[]; fetchedAt?: string | null }, provider: string, atMost: number, now: number): number | undefined {
  const read = usage.fetchedAt ? Date.parse(usage.fetchedAt) : NaN;
  if (!(now - read <= QUOTA_FRESH_MS)) return;
  const low = (quotaWindows(usage, provider) ?? []).map(window => window.remainingPct ?? 100 - window.usedPct!).filter(left => left <= atMost);
  return low.length ? Math.max(0, Math.min(...low)) : undefined;
}

/** Providers whose remaining quota this host can read now, for the editor. */
export const readableQuotaProviders = (usage: { providers: readonly UsageEntry[] }) =>
  [...new Set(usage.providers.map(entry => entry.providerId))].filter(provider => quotaWindows(usage, provider) !== undefined).sort();
