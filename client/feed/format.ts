import type { FeedMessage } from "../../shared/team-feed";
import type { Tone } from "../kit/theme";

const clock = { hour: "2-digit", minute: "2-digit" } as const;
export const shortTime = (timestamp: number | null) => timestamp === null ? "--:--" : new Date(timestamp).toLocaleTimeString([], clock);

/** The time, and the day too when it is not today. */
export function timeOf(timestamp: number | null, now = Date.now()): string {
  if (timestamp === null) return "";
  const date = new Date(timestamp);
  return date.toDateString() === new Date(now).toDateString() ? shortTime(timestamp) : date.toLocaleString([], { month: "short", day: "numeric", ...clock });
}

/** The day of a `YYYY-MM-DD` key in words, in the language that the plugin is shown in. */
export function dayLabel(key: string, now: Date, words: { today: string; yesterday: string }, locale?: string): string {
  const [year, month, day] = key.split("-").map(Number) as [number, number, number];
  const date = new Date(year, month - 1, day);
  const ago = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - date.getTime()) / 86_400_000);
  if (ago === 0) return words.today;
  if (ago === 1) return words.yesterday;
  return date.toLocaleDateString(locale, { weekday: "short", month: "long", day: "numeric", ...(year !== now.getFullYear() && { year: "numeric" }) });
}

const states = { queued: "neutral", delivered: "good", expired: "warning", uncertain: "warning", failed: "danger" } as const satisfies Record<string, Tone>;
export type DeliveryState = keyof typeof states;
/** What is known about the delivery of a message. Only the plugin's own messages have a state. */
export function deliveryOf(message: Pick<FeedMessage, "structured" | "status">): { state: DeliveryState; tone: Tone } | undefined {
  if (!message.structured || !message.status || !Object.hasOwn(states, message.status)) return undefined;
  const state = message.status as DeliveryState;
  return { state, tone: states[state] };
}
