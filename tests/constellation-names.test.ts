import { expect, it } from "vitest";
import { deriveConstellation, ForceLayout, LABEL, nodeRadius } from "../shared/constellation";

it.each([3, 8, 20])("leaves no name on another member or name with %i members", count => {
  const ids = Array.from({ length: count }, (_, index) => `m${index}`);
  const graph = deriveConstellation(ids.map(id => ({ id })), [[1, 0], [2, 0], [0, 1], [2, 1], [4, 0], [3, 2], [0, 3]].filter(pair => pair.every(index => index < count)).map(([from, to]) => ({ from: ids[from!]!, to: ids[to!]!, latestTimestamp: 1 })));
  const layout = new ForceLayout(graph, "m0");
  // The steps that the map takes until it comes to rest.
  for (let i = 0; i < 600; i++) for (let half = 0; half < 2; half++) layout.step(undefined, Math.pow(0.975, Math.max(0, i - 100)));
  const boxes = [...layout.positions].map(([id, { x, y }]) => {
    const r = nodeRadius(graph.neighbours.get(id)!.size, id === "m0");
    return { id, left: x - LABEL.width / 2, right: x + LABEL.width / 2, top: y - r, bottom: y + r + LABEL.gap + LABEL.height };
  });
  // The room is for two full lines with space around them. Less than this in common covers no letter of a usual name.
  const common = boxes.flatMap((a, index) => boxes.slice(index + 1).map(b => ({ pair: `${a.id} ${b.id}`,
    wide: Math.min(a.right - b.left, b.right - a.left), high: Math.min(a.bottom - b.top, b.bottom - a.top) })));
  expect(common.filter(({ wide, high }) => wide > 20 && high > 8)).toEqual([]);
});
