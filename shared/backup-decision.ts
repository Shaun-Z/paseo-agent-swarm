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

/** A window that may not switch this member again before it has recovered. `window` is Paseo's ID for it, which only its provider gives a meaning. */
export type UsedWindow = { provider: string; window: string; resetsAt?: number };
type Usage = { fetchedAt?: string | null; providers: readonly { providerId: string; status: string; windows?: readonly (QuotaWindow & { id: string; label?: string })[] | null }[] };
/** `percentLeft`, `resetsAt` and `label` are of the window to name to the user. */
export type QuotaDecision = { due?: { percentLeft: number; resetsAt?: number; label?: string }; used: UsedWindow[] };

/**
 * What a reading of the primary's account means. `used` is the list to keep, whatever happens. `returned`: the member came back since the
 * last reading, so whatever is low now is the state that the user came back to.
 * Undefined: there is no fresh reading of exactly this account. The condition does nothing then, and the caller keeps its list.
 */
export function quotaDue(usage: Usage, provider: string, quota: NonNullable<BackupWhen["quota"]>, used: readonly UsedWindow[], returned: boolean, now: number): QuotaDecision | undefined {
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
  const met = found.filter(entry => entry.met), fresh = met.filter(({ window }) => !kept.some(entry => entry.provider === provider && entry.window === window));
  const mark = (entries: typeof met) => [...kept, ...entries.map(({ window, resetsAt }) => ({ provider, window, ...(resetsAt !== undefined && { resetsAt }) }))];
  if (returned || !fresh.length) return { used: returned ? mark(fresh) : kept };
  const [lowest] = [...fresh].sort((a, b) => a.left - b.left);
  // Every low window is used up by one switch. Otherwise the weekly one would switch again after the return for the 5-hour one.
  return { used: mark(fresh), due: { percentLeft: Math.max(0, lowest!.left), ...(lowest!.resetsAt !== undefined && { resetsAt: lowest!.resetsAt }), ...(lowest!.label && { label: lowest!.label }) } };
}
