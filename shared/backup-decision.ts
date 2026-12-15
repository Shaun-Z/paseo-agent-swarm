import { backupDurationMs, QUOTA_FRESH_MS, quotaWindows, type BackupWhen, type QuotaWindow } from "./member-backup";
import type { Outage } from "./member-outage";

/**
 * When the saved conditions of a backup are met (REQ-1e). These functions only judge facts that the caller has read. Whether the
 * session is free, the backup's account works and the user has applied the conditions is decided elsewhere. Pure.
 */

/** `due`: switch now. A number: look again then, because the outage only has to get older. Undefined: this outage never switches by itself. */
export function failureDue({ reason, since, resetAt }: Pick<Outage, "reason" | "since" | "resetAt">, when: BackupWhen | undefined, now: number): "due" | number | undefined {
  const limit = reason === "usage_limit" ? when?.failure?.usageLimitOver : reason === "signed_out" ? when?.failure?.signedOutAfter
    : reason === "runtime_lost" ? when?.failure?.runtimeLostAfter : undefined;
  const ms = limit === undefined ? undefined : backupDurationMs(limit);
  if (ms === undefined) return;
  // The wait counts from now, so a reset that passed while the computer was off switches nothing. It only gets shorter.
  if (reason === "usage_limit" && resetAt !== undefined) return resetAt - now > ms ? "due" : undefined;
  return now - since >= ms ? "due" : since + ms;
}

/**
 * A window that may not switch this member again before it has recovered. `window` is Paseo's ID for it, which only its provider gives a meaning.
 * Without `empty`, it had something left then, and it switches once more when nothing is left: a provider can go on with paid credits without an error.
 */
export type UsedWindow = { provider: string; window: string; resetsAt?: number; empty?: boolean };
type Usage = { fetchedAt?: string | null; providers: readonly { providerId: string; status: string; windows?: readonly (QuotaWindow & { id: string; label?: string })[] | null }[] };
/** `percentLeft`, `resetsAt` and `label` are of the window to name to the user: the one that keeps the account low for the longest time. */
export type QuotaDecision = { due?: { percentLeft: number; resetsAt?: number; label?: string }; used: UsedWindow[] };

/** The windows of this account with something left. Undefined: there is no fresh reading. */
export function windowsWithQuota(usage: Usage, provider: string, now: number): string[] | undefined {
  if (!(now - (usage.fetchedAt ? Date.parse(usage.fetchedAt) : NaN) <= QUOTA_FRESH_MS)) return;
  return (quotaWindows(usage, provider) as (QuotaWindow & { id: string })[] | undefined)?.filter(window => (window.remainingPct ?? 100 - window.usedPct!) > 0).map(({ id }) => id);
}

/**
 * What a reading of the primary's account means. `used` is the list to keep, whatever happens. `returned`: the member came back since the
 * last reading, so whatever is low now is the state that the user came back to. A list names the windows that had something left when it
 * came back: one of them that is empty now has become empty since, and that is no state that the user came back to.
 * Undefined: there is no fresh reading of exactly this account. The condition does nothing then, and the caller keeps its list.
 */
export function quotaDue(usage: Usage, provider: string, quota: NonNullable<BackupWhen["quota"]>, used: readonly UsedWindow[], returned: boolean | readonly string[], now: number): QuotaDecision | undefined {
  const read = usage.fetchedAt ? Date.parse(usage.fetchedAt) : NaN;
  const windows = now - read <= QUOTA_FRESH_MS ? quotaWindows(usage, provider) as (QuotaWindow & { id: string; label?: string })[] | undefined : undefined;
  if (!windows) return;
  // Two windows with one ID cannot be told apart, also if only one of them has a percentage. So this counts as no reading.
  const ids = usage.providers.find(entry => entry.providerId === provider)!.windows!.map(window => window.id);
  if (new Set(ids).size < ids.length) return;
  const later = quota.resetsLaterThan === undefined ? undefined : backupDurationMs(quota.resetsLaterThan);
  const found = windows.map(window => {
    const left = window.remainingPct ?? 100 - window.usedPct!, at = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    const resetsAt = Number.isNaN(at) ? undefined : at, low = left <= quota.remainingAtMost;
    return { window: window.id, label: window.label, left, resetsAt, low, met: low && (later === undefined || (resetsAt !== undefined && resetsAt - now > later)) };
  });
  const kept = used.filter(entry => !(entry.resetsAt !== undefined && entry.resetsAt <= now) && !found.some(({ window, low }) => entry.provider === provider && window === entry.window && !low));
  const met = found.filter(entry => entry.met);
  const fresh = met.filter(({ window, left }) => !kept.some(entry => entry.provider === provider && entry.window === window && (left > 0 || entry.empty)));
  // Every low window is used up by one switch. Otherwise the weekly one would switch again after the return for the 5-hour one.
  const marked = [...kept.filter(entry => entry.provider !== provider || !fresh.some(({ window }) => window === entry.window)),
    ...fresh.map(({ window, resetsAt, left }) => ({ provider, window, ...(resetsAt !== undefined && { resetsAt }), ...(left <= 0 && { empty: true }) }))];
  const spent = Array.isArray(returned) && fresh.some(({ window, left }) => left <= 0 && returned.includes(window));
  if (!fresh.length || (returned && !spent)) return { used: marked };
  // All that are low keep the account low, also the used ones. One without a reset time can last longest.
  const [longest] = [...met].sort((a, b) => (b.resetsAt ?? Infinity) === (a.resetsAt ?? Infinity) ? a.left - b.left : (b.resetsAt ?? Infinity) - (a.resetsAt ?? Infinity));
  return { used: marked, due: { percentLeft: Math.max(0, longest!.left), ...(longest!.resetsAt !== undefined && { resetsAt: longest!.resetsAt }), ...(longest!.label && { label: longest!.label }) } };
}
