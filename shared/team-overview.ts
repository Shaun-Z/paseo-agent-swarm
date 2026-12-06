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

export function summarizeOverview(messages: readonly FeedMessage[], window: ReturnType<typeof overviewWindow>) {
  const edges = new Map<string, { from: string; to: string; count: number }>();
  const recent: (FeedMessage & { to: string })[] = [];
  let hasOlderMessages = false;
  for (const message of messages) {
    if (!isDirectedMessage(message)) continue;
    if (!inOverviewWindow(message.timestamp, window)) {
      if (window && message.timestamp !== null && message.timestamp < window.start) hasOlderMessages = true;
      continue;
    }

    const key = JSON.stringify([message.from, message.to]);
    const edge = edges.get(key);
    if (edge) edge.count++;
    else edges.set(key, { from: message.from, to: message.to, count: 1 });

    const time = message.timestamp ?? -Infinity;
    const index = recent.findIndex(item => (item.timestamp ?? -Infinity) <= time);
    if (index >= 0) recent.splice(index, 0, message);
    else if (recent.length < 5) recent.push(message);
    if (recent.length > 5) recent.pop();
  }
  return { edges: [...edges.values()], recent, hasOlderMessages };
}
