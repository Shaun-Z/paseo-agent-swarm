import { z } from "zod";
import type { FeedMessage } from "./team-feed";

export const OverviewRangeSchema = z.enum(["1h", "24h", "7d", "all"]);
export type OverviewRange = z.infer<typeof OverviewRangeSchema>;

const rangeHours = { "1h": 1, "24h": 24, "7d": 168 };

export function overviewWindow(range: OverviewRange, now: number) {
  return range === "all" ? null : { start: now - rangeHours[range] * 3_600_000 };
}

export function isDirectedMessage(message: FeedMessage): message is FeedMessage & { to: string } {
  return message.kind === "message" && message.to !== undefined && message.from !== message.to;
}

export function inOverviewWindow(timestamp: FeedMessage["timestamp"], window: ReturnType<typeof overviewWindow>): boolean {
  // Keep future timestamps visible when the native session and host clocks differ.
  return window === null || (timestamp !== null && timestamp >= window.start);
}

export type Communication = { from: string; to: string; latestTimestamp: number | null };

/** The newest message to each member in the loaded history, whatever the chosen time is. */
export function latestMessages(messages: readonly FeedMessage[]) {
  const latest = new Map<string, FeedMessage & { to: string }>();
  for (const message of messages) {
    if (isDirectedMessage(message) && (message.timestamp ?? -Infinity) >= (latest.get(message.to)?.timestamp ?? -Infinity)) latest.set(message.to, message);
  }
  return latest;
}

/** How many messages the given members sent to each other, and how many of them took part. */
export function countExchange(messages: readonly FeedMessage[], window: ReturnType<typeof overviewWindow>, members: ReadonlySet<string>) {
  const involved = new Set<string>();
  let count = 0;
  for (const message of messages) {
    if (!isDirectedMessage(message) || !inOverviewWindow(message.timestamp, window) || !members.has(message.from) || !members.has(message.to)) continue;
    count++;
    involved.add(message.from).add(message.to);
  }
  return { messages: count, members: involved.size };
}

export function summarizeOverview(messages: readonly FeedMessage[], window: ReturnType<typeof overviewWindow>) {
  const edges = new Map<string, Communication>();
  const recent: (FeedMessage & { to: string })[] = [];
  let hasOlderMessages = false;
  for (const message of messages) {
    if (!isDirectedMessage(message)) continue;
    if (!inOverviewWindow(message.timestamp, window)) {
      if (message.timestamp !== null) hasOlderMessages = true;
      continue;
    }

    const key = JSON.stringify([message.from, message.to]);
    const edge = edges.get(key);
    if (!edge) edges.set(key, { from: message.from, to: message.to, latestTimestamp: message.timestamp });
    else if (message.timestamp !== null) edge.latestTimestamp = Math.max(edge.latestTimestamp ?? -Infinity, message.timestamp);

    const time = message.timestamp ?? -Infinity;
    const index = recent.findIndex(item => (item.timestamp ?? -Infinity) <= time);
    if (index >= 0) recent.splice(index, 0, message);
    else if (recent.length < 5) recent.push(message);
    if (recent.length > 5) recent.pop();
  }
  return { edges: [...edges.values()], recent, hasOlderMessages };
}
