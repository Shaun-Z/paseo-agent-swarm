import type { Point } from "./constellation";

/** Choose the equivalent heading nearest the preceding frame, including after full turns. */
export function continuousAngle(angle: number, previous: number): number {
  const delta = angle - previous;
  return previous + Math.atan2(Math.sin(delta), Math.cos(delta));
}

export function edgeGeometry(
  from: Point,
  to: Point,
  fromRadius: number,
  toRadius: number,
  offset: number,
  previousAngle?: number,
) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  const length = Math.max(0, distance - fromRadius - toRadius);
  const centerX = (from.x + to.x) / 2, centerY = (from.y + to.y) / 2;
  if (!length) return { midX: centerX, midY: centerY, length, angle: previousAngle ?? 0 };

  const ux = dx / distance, uy = dy / distance;
  const clipOffset = (fromRadius - toRadius) / 2;
  const heading = Math.atan2(dy, dx);
  return {
    midX: centerX + ux * clipOffset - uy * offset,
    midY: centerY + uy * clipOffset + ux * offset,
    length,
    angle: previousAngle === undefined ? heading : continuousAngle(heading, previousAngle),
  };
}
