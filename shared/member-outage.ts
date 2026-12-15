import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { ResearchIdSchema } from "./research-team";

/** The names of SPEC §14.15, so that a Driver can report the same facts to the kernel later. */
export const OUTAGE_REASONS = ["usage_limit", "content_refused", "overloaded", "network", "signed_out", "runtime_lost", "unknown"] as const;
export const OutageReasonSchema = z.enum(OUTAGE_REASONS);
export type OutageReason = z.infer<typeof OutageReasonSchema>;

const minute = 60_000;
/** The provider's clock and ours differ, so wait a little longer than it says. */
export const RESET_MARGIN_MS = minute;
/** Paseo keeps usage data for five minutes. After this time a full window is visible. */
export const USAGE_RECHECK_MS = 6 * minute;
export const UNKNOWN_RESET_MS = 30 * minute;

/** Members of one provider are tried one after the other, so that a limit that still holds uses up only one message. A session
 * that still runs after this time does not block the next member: such errors end a turn within seconds, but a turn can take an hour. */
export const PROBE_GAP_MS = 30_000;
/** Reset times this close together belong to the same limit. */
const SAME_RESET_MS = 10 * minute;

/** What one member's failure left behind. Times are of this host. It holds no text of the provider. */
export const OutageSchema = z.object({
  memberId: ResearchIdSchema,
  agentId: z.string().min(1),
  provider: z.string().min(1),
  /** `probing` means that the next message is the test. Only a good turn ends an outage. */
  state: z.enum(["unavailable", "probing"]),
  reason: OutageReasonSchema,
  since: z.number(),
  /** Absent means that no time is known. */
  nextTryAt: z.number().optional(),
  /** Ask once more for the usage at this time. */
  usageCheckAt: z.number().optional(),
  /** The provider's own reset time. It also tells which members wait for the same limit. */
  resetAt: z.number().optional(),
  /** The message that tests whether the member works again. The others wait for the end of its turn. */
  probe: z.object({ deliveryId: z.string(), at: z.number(),
    /** Under the kernel: when its session was first seen idle without a report of the turn. */
    idleSince: z.number().optional() }).optional(),
  failures: z.number().int().positive(),
  /** Names the outage: the ID of its first failure. */
  outageId: z.string(),
  /** The last failed turn. A repeated report changes nothing. */
  reportId: z.string(),
  /** How often the waiting time changed without a new turn. The kernel takes another time only under another report ID. */
  revision: z.number().int().positive().optional(),
  /** Under the kernel: added to the waiting time, so that members of one provider are tried one after the other. */
  spacingMs: z.number().min(0).optional(),
  stoppedNotice: z.boolean().optional(),
  /** The waiting time is over. Say so if no message waits for the member. */
  askReady: z.boolean().optional(),
  /** "Can probably work again" goes out at most once per outage. */
  readyNotice: z.boolean().optional(),
  /** How often the plugin sent "continue" during this outage. A try is counted before the call to Paseo, so it can be lost but never repeated. */
  continues: z.number().int().positive().optional(),
  /** The user selected Try again, and "continue" has not been sent yet. */
  wish: z.boolean().optional(),
  /** The user selected Try again for this failure, so the primary is tried and no automatic switch to a backup starts. The next failure drops it. */
  asked: z.boolean().optional(),
  /** Somebody used the session after its last failed turn, so "continue" would name the wrong turn. */
  used: z.boolean().optional(),
  /** Paseo refused "continue" for this failure. Only another click tries it again. */
  refused: z.boolean().optional(),
  /** It has no Feed entry, because the kernel that served the Swarm does not know about outages. */
  unlisted: z.boolean().optional(),
});
export type Outage = z.infer<typeof OutageSchema>;

type TurnError = { message: string; code?: string };
type Rule = [RegExp, OutageReason];

/**
 * Only whole fixed texts from the start of the message, because a message can also quote other text. Each entry says where
 * its text is from. A provider that is missing here, or another text, is `unknown`.
 */
const texts: Record<string, readonly Rule[]> = {
  claude: [
    // Seen: "You've hit your 5-hour limit · resets 11:10pm (America/Phoenix) · …". The other names are in the program.
    [/^You['’]ve hit your (?:[\w-]+ ){0,2}limit\b/, "usage_limit"],
    // In the program, not seen.
    [/^(?:Not logged in|Login expired|Session expired|Your session has expired)\b.*\/login\b/, "signed_out"],
    [/^(?:API Error: )?Unable to connect to API\b/, "network"],
  ],
  codex: [
    // Seen: "This content was flagged for possible cybersecurity risk. …". The other wordings are in the program.
    [/^This (?:content was|request has been) flagged for possible (?:cybersecurity|biological) risk\b/, "content_refused"],
    // In the program, not seen.
    [/^You['’]ve hit your usage limit\b/, "usage_limit"],
    [/^Selected model is at capacity\b/, "overloaded"],
    [/^We['’]re currently experiencing high demand\b/, "overloaded"],
    [/^stream disconnected before completion: /, "network"],
    [/^Your access token could not be refreshed\b/, "signed_out"],
    // Paseo's text for the end of Codex's program. What the program printed last can follow on the next line.
    [/^Codex app-server exited(?: with code (?:null|-?\d+) and signal (?:null|[A-Z0-9]+))?(?:\n|$)/, "runtime_lost"],
  ],
  opencode: [
    // Seen.
    [/^The operation timed out\.?$/, "network"],
    [/^(?:connect )?ECONNREFUSED\b/, "runtime_lost"],
  ],
  pi: [
    // Seen with DeepSeek behind pi. pi passes on the answer of each service, so a refused key of another one has another text.
    [/^401: \{"message":"Authentication Fails\b/, "signed_out"],
  ],
};
const codes: Record<string, Readonly<Record<string, OutageReason>>> = {
  agy: { unavailable: "overloaded", credits_exhausted: "usage_limit", agy_exit: "runtime_lost", agy_launch_failed: "runtime_lost" },
  opencode: { ECONNREFUSED: "runtime_lost" },
};

/** The providers whose errors the plugin knows. */
export const ERROR_FAMILIES = ["claude", "codex", "opencode", "agy", "pi"] as const;
export type ErrorFamily = (typeof ERROR_FAMILIES)[number];
/** The provider plugin for agy registers under these names. */
const aliases: Record<string, ErrorFamily> = { antigravity: "agy", "antigravity-cli": "agy" };
/** The known provider behind this ID, if the ID alone says it. */
export const knownFamily = (provider: string): ErrorFamily | undefined =>
  Object.hasOwn(aliases, provider) ? aliases[provider] : ERROR_FAMILIES.find(family => family === provider);

/** Paseo does not tell plugins what a provider with its own name is based on, so the user says it, per host. */
export const providerErrorSettings = defineSettings({ id: "provider-errors", scope: "host", version: 1,
  schema: z.object({ sameAs: z.record(z.string(), z.enum(ERROR_FAMILIES)).default({}) }) });
export type ProviderErrorSettings = z.output<typeof providerErrorSettings.schema>;
/**
 * Whose error texts a provider has. A known ID always means itself. This is only about texts: usage, limits and launches stay
 * with the provider's own ID, because it can be another account.
 */
export const errorFamily = (provider: string, { sameAs }: ProviderErrorSettings = { sameAs: {} }): string =>
  knownFamily(provider) ?? (Object.hasOwn(sameAs, provider) ? sameAs[provider]! : provider);

/** Why a failed turn ended. `provider` is what `errorFamily` says. `error` must be the error of the turn itself, never text that the member wrote. */
export function outageReason(provider: string, error: TurnError): OutageReason {
  const family = knownFamily(provider) ?? provider;
  const byCode = Object.hasOwn(codes, family) && error.code !== undefined && Object.hasOwn(codes[family]!, error.code)
    ? codes[family]![error.code] : undefined;
  if (byCode) return byCode;
  const message = error.message.trim();
  return (Object.hasOwn(texts, family) ? texts[family]! : []).find(([pattern]) => pattern.test(message))?.[1] ?? "unknown";
}

const ladder = [1, 5, 15, 30].map(minutes => minutes * minute);

/** How long to wait when the provider names no time. Undefined: no automatic try. */
export function waitAfterFailure(reason: OutageReason, failures: number): number | undefined {
  if (reason === "signed_out") return;
  if (reason === "usage_limit") return UNKNOWN_RESET_MS;
  const step = reason === "content_refused" || reason === "unknown" ? failures - 2 : failures - 1;
  return step < 0 ? 0 : ladder[Math.min(step, ladder.length - 1)]!;
}

export type UsageList = { providers: readonly { providerId: string; status: string; windows?: readonly {
  usedPct?: number | null; remainingPct?: number | null; resetsAt?: string | null; durationSeconds?: number | null }[] | null }[] };

/** When the first full window of this provider resets. A wrong early try costs one message, but a later window can belong to
 * another model and would cost days. Undefined if that is not clear, for example with two accounts. */
export function usageResetAt(usage: UsageList, provider: string, now: number): number | undefined {
  const accounts = usage.providers.filter(entry => entry.providerId === provider);
  if (accounts.length !== 1 || accounts[0]!.status !== "available") return;
  const resets = (accounts[0]!.windows ?? []).flatMap(window => {
    if (!((window.usedPct ?? 0) >= 100 || (window.remainingPct ?? 100) <= 0) || !window.resetsAt) return [];
    const at = Date.parse(window.resetsAt);
    // An old reading can name a reset that is over. No window resets later than its own length.
    return at > now && (!window.durationSeconds || at <= now + window.durationSeconds * 1000 + RESET_MARGIN_MS) ? [at] : [];
  });
  return resets.length ? Math.min(...resets) : undefined;
}

/** The reset time in Claude's own text. It has no date, so it counts only within the length of the window that the text names. */
export function textResetAt(family: string, message: string, now: number): number | undefined {
  if (family !== "claude") return;
  const found = /^You['’]ve hit your (\d{1,2})-hour limit\b.*?\bresets (\d{1,2})(?::(\d{2}))?(am|pm) \(([\w+\-/]+)\)/.exec(message.trim());
  if (!found) return;
  const [, length, hourText, minuteText = "0", half, timeZone] = found;
  const hour = Number(hourText), minutes = Number(minuteText);
  if (hour < 1 || hour > 12 || minutes > 59) return;
  const wanted = (hour % 12 + (half === "pm" ? 12 : 0)) * 60 + minutes;
  let clock: Intl.DateTimeFormat;
  try { clock = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "numeric", hourCycle: "h23" }); }
  catch { return; }
  const start = Math.floor(now / minute) * minute;
  // Look at every minute instead of calculating with offsets, so that a change to or from summer time cannot give a wrong time.
  for (let at = start; at <= now + Number(length) * 60 * minute; at += minute) {
    const parts = Object.fromEntries(clock.formatToParts(at).map(part => [part.type, part.value]));
    if (Number(parts.hour) * 60 + Number(parts.minute) === wanted) return at;
  }
}

/** The record after a failed turn. `resetAt` is the provider's own time, if one is known. */
export function outageAfterFailure(previous: Outage | undefined, failure: { memberId: string; agentId: string; provider: string;
  reason: OutageReason; reportId: string; resetAt?: number }, now: number): Outage {
  if (previous?.reportId === failure.reportId) return previous;
  const { resetAt, ...facts } = failure;
  const failures = (previous?.failures ?? 0) + 1;
  const wait = waitAfterFailure(facts.reason, failures);
  return {
    ...facts, state: "unavailable", failures,
    since: previous?.since ?? now, outageId: previous?.outageId ?? facts.reportId,
    ...(resetAt !== undefined ? { resetAt, nextTryAt: Math.max(resetAt, now) + RESET_MARGIN_MS }
      : wait === undefined ? {} : { nextTryAt: now + wait }),
    ...(facts.reason === "usage_limit" && resetAt === undefined && { usageCheckAt: now + USAGE_RECHECK_MS }),
    ...(previous?.stoppedNotice && { stoppedNotice: true }), ...(previous?.readyNotice && { readyNotice: true }),
    ...(previous?.continues && { continues: previous.continues }),
  };
}

/** A click, a new session or the end of the waiting time. One message may go now. */
export function probing(outage: Outage, agentId = outage.agentId): Outage {
  const { nextTryAt: _next, usageCheckAt: _check, askReady: _ask, probe: _probe, spacingMs: _spacing, ...rest } = outage;
  return { ...rest, agentId, state: "probing" };
}

/** How many times the plugin sends "continue" by itself during one outage. For the other reasons it cannot help, or nobody knows whether it can. */
const CONTINUES: Partial<Record<OutageReason, number>> = { usage_limit: 1, overloaded: 3, network: 3 };

/**
 * From when "continue" may go to the member instead of its next message. Undefined: it is not planned. The caller has checked
 * that the last known turn of the session is the one that failed.
 */
export function continueAt(outage: Outage, automatic: boolean): number | undefined {
  if (outage.probe || outage.used) return;
  if (outage.wish) return 0;
  if (!automatic || outage.refused || (outage.continues ?? 0) >= (CONTINUES[outage.reason] ?? 0)) return;
  return outage.state === "probing" ? 0 : outage.nextTryAt;
}

/** The ID of a "continue" that the plugin sent. It also marks it as the test of the member. */
export const CONTINUE_ID = "swarm-continue-";
export const isContinue = (probe: Outage["probe"]) => !!probe?.deliveryId.startsWith(CONTINUE_ID);

/** Another waiting time without a new turn. */
export function newWait(outage: Outage, wait: Pick<Outage, "nextTryAt" | "resetAt" | "usageCheckAt">): Outage {
  const { nextTryAt: _next, usageCheckAt: _check, resetAt: _reset, spacingMs: _spacing, ...rest } = outage;
  return { ...rest, ...wait, revision: (outage.revision ?? 0) + 1 };
}

/** The kernel knows no providers, so members that wait for the same time get a distance to each other, `first` the shortest. Returns what changed. */
export function spaceTries(members: readonly Outage[], first: string | undefined): Outage[] {
  const groups = new Map<string, Outage[]>();
  for (const outage of members) {
    if (outage.state !== "unavailable" || outage.nextTryAt === undefined || outage.probe) continue;
    const key = JSON.stringify([outage.provider, outage.nextTryAt]);
    groups.set(key, [...groups.get(key) ?? [], outage]);
  }
  return [...groups.values()].flatMap(group => {
    if (group.length < 2) return [];
    const rank = (outage: Outage) => outage.memberId === first ? -1 : outage.spacingMs ?? Number.MAX_SAFE_INTEGER;
    const taken = new Set<number>();
    return [...group].sort((a, b) => rank(a) - rank(b) || a.since - b.since).flatMap(outage => {
      let wanted = outage.memberId === first ? 0 : outage.spacingMs;
      if (wanted === undefined || taken.has(wanted)) {
        for (wanted = 0; taken.has(wanted) || group.some(other => other !== outage && other.spacingMs === wanted);) wanted += PROBE_GAP_MS;
      }
      taken.add(wanted);
      if (wanted === outage.spacingMs) return [];
      // Without a distance so far, the kernel may know this wait already.
      return [{ ...outage, spacingMs: wanted, ...(wanted !== (outage.spacingMs ?? 0) && { revision: (outage.revision ?? 0) + 1 }) }];
    });
  });
}

/** May a message test this member now? */
export const canProbe = (outage: Outage, now: number) => outage.state === "probing" || (outage.nextTryAt ?? Infinity) <= now;

/**
 * `failed` is the new record of a member that reached the limit again, `before` its old one. Another member that still waits
 * for the same limit would only use up a message, so it takes the new time. Undefined: it waits for something else.
 */
export function sameLimit(other: Outage, before: Outage, failed: Outage): Outage | undefined {
  if (other.memberId === failed.memberId || other.provider !== failed.provider || other.probe) return;
  if ([other, before, failed].some(outage => outage.reason !== "usage_limit")) return;
  const same = other.resetAt === undefined || before.resetAt === undefined ? other.resetAt === before.resetAt
    : Math.abs(other.resetAt - before.resetAt) <= SAME_RESET_MS;
  if (!same || (other.nextTryAt ?? 0) >= failed.nextTryAt!) return;
  const { askReady: _ask, ...rest } = other;
  return newWait({ ...rest, state: "unavailable" }, { nextTryAt: failed.nextTryAt,
    ...(failed.resetAt !== undefined && { resetAt: failed.resetAt }), ...(failed.usageCheckAt !== undefined && { usageCheckAt: failed.usageCheckAt }) });
}

/** What other processes and devices get: durations, because their clocks differ. */
export const OutageViewSchema = z.object({
  state: OutageSchema.shape.state, reason: OutageReasonSchema,
  forMs: z.number().min(0), retryAfterMs: z.number().min(0).optional(),
  /** Under the kernel: how many messages wait for the member. */
  waiting: z.number().int().min(0).optional(),
  /** The kernel is in charge but did not answer, so this is what the plugin saw last. */
  lastKnown: z.literal(true).optional(),
  /** `planned`: the plugin sends "continue" when the time is over. `sent`: the turn that it started has not ended yet. */
  continues: z.enum(["planned", "sent"]).optional(),
  /** Paseo's own text, when it refused "continue". */
  refusal: z.string().optional(),
  /** The user selected Try again, and no turn has shown the result yet. */
  asked: z.literal(true).optional(),
  /** Try again can send "continue". So the button helps also while the member only waits for a test message. */
  canContinue: z.literal(true).optional(),
});
export type OutageView = z.infer<typeof OutageViewSchema>;
export function outageView(outage: Outage, now: number): OutageView {
  return { state: outage.state, reason: outage.reason, forMs: Math.max(0, now - outage.since), ...(outage.asked && { asked: true as const }),
    ...(outage.state === "unavailable" && outage.nextTryAt !== undefined && { retryAfterMs: Math.max(0, outage.nextTryAt - now) }) };
}

/** Rounded up, so that nobody looks too early. */
export function durationParts(ms: number): { hours: number; minutes: number } {
  const total = Math.max(1, Math.ceil(ms / minute));
  return { hours: Math.floor(total / 60), minutes: total % 60 };
}
