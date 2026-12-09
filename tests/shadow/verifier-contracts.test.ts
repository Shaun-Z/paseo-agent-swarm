import { describe, expect, it } from "vitest";
import { shadowCode, shadowKey, shadowReport, shadowScope, shadowStagesRpc } from "../../shared/shadow-rpc";

// Verifier-derived from SPEC §13 (shadow.json wire grammar) and the P2-8 acceptance
// criteria (#535 rows 6-7): the plugin parser must fail closed on the wire bounds and
// the stages view must never carry stage `data`.

const win = `win_0${"0".repeat(25)}`;
const obs = `obs_0${"0".repeat(25)}`;

const counts = (shadowReport as unknown as {
  shape: { rows: { element: { shape: { counts: { parse: (value: unknown) => unknown } } } } };
}).shape.rows.element.shape.counts;

function countRow(overrides: Record<string, unknown> = {}) {
  return {
    match: 0, expected_difference: 0, mismatch: 0, incomplete: 0, missing: 0, late: 0,
    expired: 0, dropped: 0, recorded_only: 0, no_evidence: true, by_code: {}, codes_truncated: false,
    ...overrides,
  };
}

function stageRecord(overrides: Record<string, unknown> = {}) {
  return {
    window_id: win, observation_id: "observation-1", attempt_id: "attempt-1",
    operation: "status", stage: "outcome", observed_at: 1, recorded_at: 2, policy_revision: 1,
    native: { outcome: "allow" }, kernel: { outcome: "allow" }, classification: { kind: "match" },
    comparator_version: "shadow-comparator/1", fact_high_water: 0,
    capture: { run_id: "run-1", ordinal: 1 }, observer: obs, ...overrides,
  };
}

describe("P2-8 parser bounds (SPEC §13 wire grammar)", () => {
  it("accepts printable capture identifiers and rejects control or non-ASCII bytes", () => {
    expect(shadowKey.safeParse("a".repeat(128)).success).toBe(true);
    expect(shadowKey.safeParse("run with spaces and ~").success).toBe(true);
    expect(shadowKey.safeParse("a".repeat(129)).success).toBe(false);
    expect(shadowKey.safeParse("run\n1").success).toBe(false);
    expect(shadowKey.safeParse("run\u00001").success).toBe(false);
    expect(shadowKey.safeParse("rün").success).toBe(false);
    expect(shadowKey.safeParse("").success).toBe(false);
  });

  it("accepts only lowercase wire codes and caps them at 64 characters", () => {
    expect(shadowCode.safeParse("scope_changed").success).toBe(true);
    expect(shadowCode.safeParse(`a${"b".repeat(63)}`).success).toBe(true);
    expect(shadowCode.safeParse(`a${"b".repeat(64)}`).success).toBe(false);
    expect(shadowCode.safeParse("Scope_changed").success).toBe(false);
    expect(shadowCode.safeParse("1scope").success).toBe(false);
    expect(shadowCode.safeParse("scope-changed").success).toBe(false);
  });

  it("caps by_code at 256 wire codes", () => {
    const key = (n: number) => `code_${n.toString(36)}`;
    const exact = Object.fromEntries(Array.from({ length: 256 }, (_, n) => [key(n), n]));
    expect(counts.parse(countRow({ by_code: exact }))).toBeTruthy();
    const over = { ...exact, extra: 1 };
    expect(() => counts.parse(countRow({ by_code: over }))).toThrow();
    expect(() => counts.parse(countRow({ by_code: { Bad: 1 } }))).toThrow();
  });

  it("keeps window scope opaque and rejects paths", () => {
    expect(shadowScope.safeParse({ project_ref: "proj-ref", workspace_ref: "ws-ref" }).success).toBe(true);
    expect(shadowScope.safeParse({ project_ref: "/home/user/project", workspace_ref: "ws-ref" }).success).toBe(false);
    expect(shadowScope.safeParse({ project_ref: "..", workspace_ref: "ws" }).success).toBe(true);
    expect(shadowScope.safeParse({ project_ref: "a/b", workspace_ref: "ws" }).success).toBe(false);
  });
});

describe("P2-8 stages view (SPEC §13.7)", () => {
  it("parses the documented filters and cursor strictly", () => {
    expect(shadowStagesRpc.input.parse({ workspaceId: "wks", continuation: "a".repeat(64), windowId: win,
      operation: "status", stage: "outcome", classification: "incomplete", attempt_id: "attempt-1",
      code: "scope_changed", cursor: "cursor-1" })).toBeTruthy();
    expect(() => shadowStagesRpc.input.parse({ workspaceId: "wks", continuation: "a".repeat(64), windowId: win, data: {} }))
      .toThrow();
  });

  it("never accepts stage data in the drill-down output", () => {
    expect(shadowStagesRpc.output.safeParse({ stages: [stageRecord()] }).success).toBe(true);
    expect(shadowStagesRpc.output.safeParse({ stages: [stageRecord({ data: { delivery_ref: "delivery-1" } })] }).success)
      .toBe(false);
  });
});
