import { describe, expect, it } from "vitest";
import { continuousAngle, edgeGeometry } from "../shared/constellation-geometry";

describe("TASK-062 continuousAngle & edgeGeometry", () => {
  it("crosses +180° -> -180° and -180° -> +180° with no jump greater than 180°", () => {
    const plusToMinus = continuousAngle(-Math.PI + 0.1, Math.PI - 0.1);
    expect(Math.abs(plusToMinus - (Math.PI - 0.1))).toBeLessThanOrEqual(Math.PI + 1e-12);
    expect(plusToMinus).toBeCloseTo(Math.PI + 0.1, 10);

    const minusToPlus = continuousAngle(Math.PI - 0.1, -Math.PI + 0.1);
    expect(Math.abs(minusToPlus - (-Math.PI + 0.1))).toBeLessThanOrEqual(Math.PI + 1e-12);
    expect(minusToPlus).toBeCloseTo(-Math.PI - 0.1, 10);

    // Exact ±π crossing
    expect(Math.abs(continuousAngle(-Math.PI, Math.PI - 0.05) - (Math.PI - 0.05))).toBeLessThanOrEqual(Math.PI + 1e-12);
    expect(Math.abs(continuousAngle(Math.PI, -Math.PI + 0.05) - (-Math.PI + 0.05))).toBeLessThanOrEqual(Math.PI + 1e-12);
  });

  it("maintains continuity across multi-turn rotations crossing ±180° repeatedly", () => {
    let prev = 0;
    for (let step = 1; step <= 40; step++) {
      const target = step * 0.45;
      const wrapped = Math.atan2(Math.sin(target), Math.cos(target));
      const next = continuousAngle(wrapped, prev);
      expect(Math.abs(next - prev)).toBeLessThanOrEqual(Math.PI + 1e-12);
      expect(Math.cos(next)).toBeCloseTo(Math.cos(wrapped), 10);
      expect(Math.sin(next)).toBeCloseTo(Math.sin(wrapped), 10);
      prev = next;
    }
  });

  it("keeps edgeGeometry angle continuous across ±π, computes clipped midpoint/length, and handles zero-length edges safely", () => {
    const first = edgeGeometry({ x: 0, y: 0 }, { x: -100, y: 5 }, 20, 20, 0);
    const crossed = edgeGeometry({ x: 0, y: 0 }, { x: -100, y: -5 }, 20, 20, 0, first.angle);
    expect(Math.abs(crossed.angle - first.angle)).toBeLessThanOrEqual(Math.PI + 1e-12);
    expect(crossed.length).toBeGreaterThan(0);

    // Asymmetric radii + perpendicular offset check
    const asym = edgeGeometry({ x: 0, y: 0 }, { x: 100, y: 0 }, 24, 16, 6, 0);
    expect(asym.length).toBe(60);
    expect(asym.midX).toBeCloseTo(54, 10);
    expect(asym.midY).toBeCloseTo(6, 10);
    expect(asym.angle).toBeCloseTo(0, 10);

    // Zero-length coincident points
    const coincident = edgeGeometry({ x: 12, y: -8 }, { x: 12, y: -8 }, 20, 20, 6, 1.25);
    expect(coincident).toEqual({ midX: 12, midY: -8, length: 0, angle: 1.25 });
    expect(edgeGeometry({ x: 0, y: 0 }, { x: 0, y: 0 }, 20, 20, 0)).toEqual({ midX: 0, midY: 0, length: 0, angle: 0 });

    // Clipped to zero when nodes overlap within radii
    const overlapped = edgeGeometry({ x: 0, y: 0 }, { x: 15, y: 0 }, 20, 20, 6, -2.5);
    expect(overlapped).toEqual({ midX: 7.5, midY: 0, length: 0, angle: -2.5 });
  });
});
