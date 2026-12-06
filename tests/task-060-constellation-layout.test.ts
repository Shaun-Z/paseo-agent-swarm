import { describe, expect, it } from "vitest";
import {
  communicationOpacity,
  constellationSelection,
  deriveConstellation,
  ForceLayout,
  nodeRadius,
  pinchMetrics,
  SETTLED_ENERGY,
  zoomAt,
  type Point,
} from "../shared/constellation";
import { overviewWindow } from "../shared/team-overview";

const settle = (layout: ForceLayout, maxSteps = 500) => {
  let energy = Infinity;
  let steps = 0;
  for (; steps < maxSteps; steps++) {
    energy = layout.step();
    if (energy < SETTLED_ENERGY) break;
  }
  return { energy, steps };
};

describe("TASK-060 constellation derivation & pure helpers", () => {
  it("canonicalizes communication pairs with forward/reverse flags, max timestamp, and order-independent output", () => {
    const members = [{ id: "lead" }, { id: "coder" }, { id: "reviewer" }];
    const forwardOnly = [{ from: "coder", to: "lead", latestTimestamp: 1000 }];
    const reverseLater = [
      { from: "coder", to: "lead", latestTimestamp: 1000 },
      { from: "lead", to: "coder", latestTimestamp: 2000 },
    ];
    const reverseNull = [
      { from: "coder", to: "lead", latestTimestamp: 1000 },
      { from: "lead", to: "coder", latestTimestamp: null },
    ];

    const oneWay = deriveConstellation(members, forwardOnly);
    expect(oneWay.edges).toEqual([
      { kind: "communication", from: "coder", to: "lead", forward: true, reverse: false, latestTimestamp: 1000 },
    ]);

    const both = deriveConstellation(members, reverseLater);
    const reversedInput = deriveConstellation([...members].reverse(), [...reverseLater].reverse());
    expect(both).toEqual(reversedInput);
    expect(both.edges).toEqual([
      { kind: "communication", from: "coder", to: "lead", forward: true, reverse: true, latestTimestamp: 2000 },
    ]);

    const withNull = deriveConstellation(members, reverseNull);
    expect(withNull.edges).toEqual([
      { kind: "communication", from: "coder", to: "lead", forward: true, reverse: true, latestTimestamp: 1000 },
    ]);
  });

  it("excludes self-loops and non-member participants from communication edges", () => {
    const graph = deriveConstellation(
      [{ id: "lead" }, { id: "tester" }],
      [
        { from: "lead", to: "lead", latestTimestamp: 1000 },
        { from: "$user", to: "lead", latestTimestamp: 1000 },
        { from: "terminated-gen", to: "lead", latestTimestamp: 1000 },
        { from: "lead", to: "tester", latestTimestamp: 1500 },
      ],
    );
    expect(graph.edges).toEqual([
      { kind: "communication", from: "lead", to: "tester", forward: true, reverse: false, latestTimestamp: 1500 },
    ]);
  });

  it("derives spawn links strictly from current generated members and supports multi-depth chains with zero messages", () => {
    const graph = deriveConstellation(
      [
        { id: "lead" },
        { id: "promoted-spec", generated: false, spawnParentMemberId: "lead" },
        { id: "child-1", generated: true, spawnParentMemberId: "lead" },
        { id: "grandchild", generated: true, spawnParentMemberId: "child-1" },
        { id: "orphan", generated: true, spawnParentMemberId: "terminated-parent" },
      ],
      [],
    );

    expect(graph.edges).toEqual([
      { kind: "spawn", from: "child-1", to: "grandchild" },
      { kind: "spawn", from: "lead", to: "child-1" },
    ]);
    expect(graph.neighbours.get("lead")).toEqual(new Set(["child-1"]));
    expect(graph.neighbours.get("child-1")).toEqual(new Set(["lead", "grandchild"]));
    expect(graph.neighbours.get("promoted-spec")).toEqual(new Set());
    expect(graph.neighbours.get("orphan")).toEqual(new Set());
  });

  it("computes selection neighbour sets across both communication and spawn edges", () => {
    const graph = deriveConstellation(
      [
        { id: "lead" },
        { id: "tester" },
        { id: "reviewer" },
        { id: "helper", generated: true, spawnParentMemberId: "tester" },
        { id: "isolated" },
      ],
      [{ from: "lead", to: "tester", latestTimestamp: 1000 }],
    );

    expect(constellationSelection(graph, null)).toBeNull();
    expect(constellationSelection(graph, "missing")).toBeNull();
    expect(constellationSelection(graph, "tester")).toEqual(new Set(["tester", "lead", "helper"]));
    expect(constellationSelection(graph, "isolated")).toEqual(new Set(["isolated"]));
  });

  it("fades communication opacity monotonically with age and uses the floor for undated messages", () => {
    const now = 10_000_000;
    const w24 = overviewWindow("24h", now);
    expect(communicationOpacity(null, w24, now)).toBe(0.24);
    expect(communicationOpacity(now + 60_000, w24, now)).toBeCloseTo(0.9, 6);
    expect(communicationOpacity(now, w24, now)).toBeCloseTo(0.9, 6);
    expect(communicationOpacity(now - 12 * 3_600_000, w24, now)).toBeCloseTo(0.57, 6);
    expect(communicationOpacity(now - 24 * 3_600_000, w24, now)).toBeCloseTo(0.24, 6);

    const freshAll = communicationOpacity(now - 60_000, null, now);
    const weekOldAll = communicationOpacity(now - 7 * 86_400_000, null, now);
    const monthOldAll = communicationOpacity(now - 30 * 86_400_000, null, now);
    expect(freshAll).toBeGreaterThan(weekOldAll);
    expect(weekOldAll).toBeGreaterThan(monthOldAll);
    expect(monthOldAll).toBeGreaterThan(0.24);
  });

  it("scales node radius by degree and gives the orchestrator a larger radius", () => {
    expect(nodeRadius(0, true)).toBeGreaterThan(nodeRadius(0, false));
    expect(nodeRadius(2, true)).toBeGreaterThan(nodeRadius(2, false));
    expect(nodeRadius(1, false)).toBeGreaterThan(nodeRadius(0, false));
    expect(nodeRadius(4, false)).toBeGreaterThan(nodeRadius(1, false));
  });
});

describe("TASK-060 force layout determinism, convergence, and stability", () => {
  it("produces bit-identical positions across runs with the same graph and lead", () => {
    const graph = deriveConstellation(
      [{ id: "lead" }, { id: "a" }, { id: "b" }, { id: "c", generated: true, spawnParentMemberId: "a" }],
      [
        { from: "lead", to: "a", latestTimestamp: 1000 },
        { from: "a", to: "b", latestTimestamp: 1200 },
      ],
    );
    const first = new ForceLayout(graph, "lead");
    const second = new ForceLayout(graph, "lead");
    settle(first);
    settle(second);

    for (const id of graph.ids) {
      expect(first.positions.get(id)).toEqual(second.positions.get(id));
    }
  });

  it("converges without node overlap for connected and disconnected topologies", () => {
    const graph = deriveConstellation(
      Array.from({ length: 7 }, (_, i) => ({ id: i === 0 ? "lead" : `m-${i}` })),
      [
        { from: "lead", to: "m-1", latestTimestamp: 1000 },
        { from: "lead", to: "m-2", latestTimestamp: 1000 },
        { from: "m-1", to: "m-3", latestTimestamp: 1000 },
        { from: "m-2", to: "m-4", latestTimestamp: 1000 },
      ],
    );
    const layout = new ForceLayout(graph, "lead");
    const { energy } = settle(layout);
    expect(energy).toBeLessThan(SETTLED_ENERGY);

    for (let i = 0; i < graph.ids.length; i++) {
      for (let j = i + 1; j < graph.ids.length; j++) {
        const aId = graph.ids[i]!;
        const bId = graph.ids[j]!;
        const a = layout.positions.get(aId)!;
        const b = layout.positions.get(bId)!;
        const minSum =
          nodeRadius(graph.neighbours.get(aId)!.size, aId === "lead")
          + nodeRadius(graph.neighbours.get(bId)!.size, bId === "lead");
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(minSum);
      }
    }
  });

  it("preserves stability when adding or removing one node with prior positions", () => {
    const base = deriveConstellation(
      [{ id: "lead" }, { id: "a" }, { id: "b" }, { id: "c" }],
      [
        { from: "lead", to: "a", latestTimestamp: 1000 },
        { from: "lead", to: "b", latestTimestamp: 1000 },
        { from: "a", to: "c", latestTimestamp: 1000 },
      ],
    );
    const initial = new ForceLayout(base, "lead");
    settle(initial);
    const prior = new Map<string, Point>([...initial.positions].map(([id, p]) => [id, { x: p.x, y: p.y }]));

    const expanded = deriveConstellation(
      [...base.ids.map(id => ({ id })), { id: "d", generated: true, spawnParentMemberId: "b" }],
      [
        { from: "lead", to: "a", latestTimestamp: 1000 },
        { from: "lead", to: "b", latestTimestamp: 1000 },
        { from: "a", to: "c", latestTimestamp: 1000 },
      ],
    );
    const next = new ForceLayout(expanded, "lead", prior);
    settle(next);

    for (const id of base.ids) {
      const before = prior.get(id)!;
      const after = next.positions.get(id)!;
      expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThan(35);
    }

    const shrunk = deriveConstellation(
      [{ id: "lead" }, { id: "a" }, { id: "b" }],
      [
        { from: "lead", to: "a", latestTimestamp: 1000 },
        { from: "lead", to: "b", latestTimestamp: 1000 },
      ],
    );
    const afterRemove = new ForceLayout(shrunk, "lead", prior);
    settle(afterRemove);
    for (const id of shrunk.ids) {
      const before = prior.get(id)!;
      const after = afterRemove.positions.get(id)!;
      expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThan(35);
    }
  });

  it("handles degenerate 0-node, 1-node, and disconnected graphs with finite coordinates", () => {
    for (const members of [[], [{ id: "lead" }], [{ id: "lead" }, { id: "a" }, { id: "b" }]]) {
      const graph = deriveConstellation(members, []);
      const layout = new ForceLayout(graph, "lead");
      const { energy } = settle(layout);
      expect(Number.isFinite(energy)).toBe(true);
      for (const pos of layout.positions.values()) {
        expect(Number.isFinite(pos.x)).toBe(true);
        expect(Number.isFinite(pos.y)).toBe(true);
      }
    }
  });

  it("clamps zoomAt scale and preserves the world point under the cursor, and computes pinchMetrics safely", () => {
    const cam = { x: 20, y: -10, scale: 1 };
    const anchor = { x: 120, y: 80 };
    const worldBefore = { x: (anchor.x - cam.x) / cam.scale, y: (anchor.y - cam.y) / cam.scale };
    const zoomed = zoomAt(cam, anchor, 2);
    expect(zoomed.scale).toBe(2);
    const worldAfter = { x: (anchor.x - zoomed.x) / zoomed.scale, y: (anchor.y - zoomed.y) / zoomed.scale };
    expect(worldAfter.x).toBeCloseTo(worldBefore.x, 6);
    expect(worldAfter.y).toBeCloseTo(worldBefore.y, 6);

    expect(zoomAt(cam, anchor, 100).scale).toBe(4);
    expect(zoomAt(cam, anchor, 0.01).scale).toBe(0.15);

    expect(pinchMetrics([])).toBeNull();
    expect(pinchMetrics([{ x: 0, y: 0 }])).toBeNull();
    expect(pinchMetrics([{ x: 0, y: 0 }, { x: 30, y: 40 }])).toEqual({ center: { x: 15, y: 20 }, distance: 50 });
  });
});
