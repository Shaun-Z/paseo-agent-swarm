import { describe, expect, it } from "vitest";
import { spawnRateStatus } from "../server/generated-layer";
import { SpawnPolicySchema, SpawnRateSchema, spawnPolicyReasons } from "../shared/spawn-policy";

let seq = 0;
function entry(approvedAt: string, options: {
  automatic?: boolean; status?: string; workspaceId?: string; removed?: string[];
} = {}) {
  return {
    key: `key-${++seq}`,
    status: options.status ?? "approved",
    intent: {
      approvedAt, workspaceId: options.workspaceId ?? "wks",
      ...(options.automatic === false ? {} : { automaticSpawn: true as const }),
    },
    removed: options.removed ?? [],
    sessions: new Map<string, string>(),
    promotions: [],
  };
}

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const RATE = { windowMinutes: 60, maxSpawns: 2 };

describe("TASK-058 spawn rate schema and status", () => {
  it("bounds the optional rate and leaves legacy policies without a rate", () => {
    expect(SpawnRateSchema.safeParse({ windowMinutes: 1, maxSpawns: 0 }).success).toBe(true);
    expect(SpawnRateSchema.safeParse({ windowMinutes: 1440, maxSpawns: 1000 }).success).toBe(true);
    for (const value of [
      { windowMinutes: 0, maxSpawns: 1 }, { windowMinutes: 1441, maxSpawns: 1 },
      { windowMinutes: 60, maxSpawns: -1 }, { windowMinutes: 60, maxSpawns: 1001 },
      { windowMinutes: 1.5, maxSpawns: 1 }, { windowMinutes: 60, maxSpawns: 1, extra: true },
    ]) expect(SpawnRateSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    expect(SpawnPolicySchema.parse({ autoApprove: true })).not.toHaveProperty("rate");
    expect(spawnPolicyReasons(SpawnPolicySchema.parse({ autoApprove: true }), "claude", 1, 0)).not.toContain("rate");
  });

  it("counts only automatic approved receipts inside the rolling window, across all Workspaces", () => {
    const history = [
      entry("2026-12-05T11:30:00.000Z"),
      entry("2026-12-05T11:20:00.000Z", { workspaceId: "wks-2" }),
      entry("2026-12-05T11:45:00.000Z", { automatic: false }),
      entry("2026-12-05T11:45:00.000Z", { status: "failed" }),
      entry("2026-12-05T11:45:00.000Z", { status: "applying" }),
      entry("2026-12-05T09:00:00.000Z"),
      entry("2026-12-05T11:40:00.000Z", { removed: ["member"] }),
    ];
    const status = spawnRateStatus(RATE, history as never, NOW)!;
    expect(status.used).toBe(3);
    expect(status.nextAvailableAt).toBe("2026-12-05T12:30:00.000Z");
  });

  it("uses a half-open window and excludes the exact lower edge", () => {
    expect(spawnRateStatus(RATE, [entry("2026-12-05T11:00:00.000Z")] as never, NOW)!.used).toBe(0);
    expect(spawnRateStatus(RATE, [entry("2026-12-05T11:00:00.001Z")] as never, NOW)!.used).toBe(1);
  });

  it("counts future-dated valid automatic receipts", () => {
    const status = spawnRateStatus(RATE, [entry("2026-12-05T13:00:00.000Z")] as never, NOW)!;
    expect(status.used).toBe(1);
  });

  it("keeps promoted and terminated automatic approvals counted", () => {
    const promoted = { ...entry("2026-12-05T11:50:00.000Z"), promotions: [{ memberId: "m", agentId: "a" }] };
    const terminated = entry("2026-12-05T11:40:00.000Z", { removed: ["m"] });
    expect(spawnRateStatus(RATE, [promoted, terminated] as never, NOW)!.used).toBe(2);
  });

  it("reports capacity, the next opening, and max zero", () => {
    const one = spawnRateStatus(RATE, [entry("2026-12-05T11:30:00.000Z")] as never, NOW)!;
    expect(one).toMatchObject({ used: 1, maxSpawns: 2, nextAvailableAt: null });
    const two = spawnRateStatus(RATE, [
      entry("2026-12-05T11:10:00.000Z"), entry("2026-12-05T11:30:00.000Z"),
    ] as never, NOW)!;
    expect(two).toMatchObject({ used: 2, nextAvailableAt: "2026-12-05T12:10:00.000Z" });
    const zero = spawnRateStatus({ windowMinutes: 60, maxSpawns: 0 }, [] as never, NOW)!;
    expect(zero).toMatchObject({ used: 0, maxSpawns: 0, nextAvailableAt: null });
    expect(spawnPolicyReasons(SpawnPolicySchema.parse({ autoApprove: true, rate: { windowMinutes: 60, maxSpawns: 2 } }), "claude", 1, 0, 2)).toContain("rate");
    expect(spawnPolicyReasons(SpawnPolicySchema.parse({ autoApprove: true, rate: { windowMinutes: 60, maxSpawns: 2 } }), "claude", 1, 0, 1)).not.toContain("rate");
  });
});
