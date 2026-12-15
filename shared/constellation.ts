import type { Communication, overviewWindow } from "./team-overview";

type Link = { from: string; to: string };
export type ConstellationEdge = Link & (
  | { kind: "spawn" }
  | { kind: "communication"; forward: boolean; reverse: boolean; latestTimestamp: number | null }
);
export type ConstellationMember = { id: string; generated?: boolean; spawnParentMemberId?: string };
export const edgeId = (edge: ConstellationEdge) => JSON.stringify([edge.kind, edge.from, edge.to]);

export function deriveConstellation(members: readonly ConstellationMember[], communication: readonly Communication[]) {
  const ids = members.map(member => member.id).sort();
  const known = new Set(ids);
  const edges = new Map<string, ConstellationEdge>();
  for (const { from, to, latestTimestamp } of communication) {
    if (from === to || !known.has(from) || !known.has(to)) continue;
    const forward = from < to;
    const pair: ConstellationEdge = { kind: "communication", from: forward ? from : to, to: forward ? to : from,
      forward, reverse: !forward, latestTimestamp };
    const key = edgeId(pair);
    const previous = edges.get(key);
    if (previous?.kind === "communication") {
      pair.forward ||= previous.forward;
      pair.reverse ||= previous.reverse;
      if (previous.latestTimestamp !== null) pair.latestTimestamp = Math.max(latestTimestamp ?? -Infinity, previous.latestTimestamp);
    }
    edges.set(key, pair);
  }
  const satelliteParents = new Map<string, string>();
  for (const { id, generated, spawnParentMemberId } of members) {
    if (generated && spawnParentMemberId && id !== spawnParentMemberId && known.has(spawnParentMemberId)) {
      satelliteParents.set(id, spawnParentMemberId);
      const edge: ConstellationEdge = { kind: "spawn", from: spawnParentMemberId, to: id };
      edges.set(edgeId(edge), edge);
    }
  }
  const neighbours = new Map(ids.map(id => [id, new Set<string>()]));
  const links: Link[] = [];
  const orderedEdges = [...edges].sort(([a], [b]) => a.localeCompare(b)).map(([, edge]) => edge);
  for (const edge of orderedEdges) {
    const { from, to } = edge;
    if (!neighbours.get(from)!.has(to)) links.push(from < to ? { from, to } : { from: to, to: from });
    neighbours.get(from)!.add(to);
    neighbours.get(to)!.add(from);
  }
  const key = JSON.stringify([ids, orderedEdges.map(edgeId)]);
  return { ids, links, edges: orderedEdges, neighbours, satelliteParents, key };
}

export type Constellation = ReturnType<typeof deriveConstellation>;

export function constellationSelection(graph: Constellation, selected: string | null) {
  return selected && graph.neighbours.has(selected) ? new Set([selected, ...graph.neighbours.get(selected)!]) : null;
}

export function communicationOpacity(timestamp: number | null, window: ReturnType<typeof overviewWindow>, now: number) {
  if (timestamp === null) return 0.24;
  const duration = window ? Math.max(1, now - window.start) : 7 * 86_400_000;
  const age = Math.max(0, now - timestamp);
  return 0.24 + 0.66 * (window ? Math.max(0, 1 - age / duration) : 1 / (1 + age / duration));
}

export type Point = { x: number; y: number };
export type Camera = Point & { scale: number };
export type ForcePin = Point & { id: string };
export const SETTLED_ENERGY = 0.003;
/** A name takes up to two lines of this width below its node. Satellites show theirs only on demand. */
export const LABEL = { width: 112, height: 36, gap: 4 };

type Body = Point & { id: string; vx: number; vy: number; anchor?: Point; parentId?: string };
const goldenAngle = Math.PI * (3 - Math.sqrt(5));

export function nodeRadius(degree: number, orchestrator: boolean, satellite = false) {
  const radius = 16 + Math.min(8, Math.sqrt(degree) * 2) + (orchestrator ? 5 : 0);
  return satellite ? radius * 0.46 : radius;
}

export class ForceLayout {
  readonly positions: ReadonlyMap<string, Body>;
  private readonly bodies: Body[];
  private readonly springs: { from: number; to: number; length: number; stiffness: number }[];
  private readonly fx: Float64Array;
  private readonly fy: Float64Array;
  private readonly radii: number[];

  constructor(graph: Constellation, coordinator: string, previous?: ReadonlyMap<string, Point>) {
    const seeds = new Map(graph.ids.map((id, index) => {
      const angle = index * goldenAngle;
      const radius = 43 * Math.sqrt(index);
      return [id, { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius }];
    }));
    this.bodies = graph.ids.map((id, index) => {
      const parentId = graph.satelliteParents.get(id);
      const prior = previous?.get(id);
      const neighbour = parentId ? previous?.get(parentId) ?? seeds.get(parentId)
        : [...graph.neighbours.get(id)!].sort().map(other => previous?.get(other)).find(Boolean);
      const offset = parentId ? 42 : 75;
      const angle = index * goldenAngle;
      const position = prior ?? (neighbour
        ? { x: neighbour.x + Math.cos(angle) * offset, y: neighbour.y + Math.sin(angle) * offset }
        : seeds.get(id)!);
      return { id, x: position.x, y: position.y, vx: 0, vy: 0, parentId,
        anchor: prior && !parentId ? { x: prior.x, y: prior.y } : undefined };
    });
    this.positions = new Map(this.bodies.map(body => [body.id, body]));
    this.radii = graph.ids.map(id => nodeRadius(graph.neighbours.get(id)!.size, id === coordinator, graph.satelliteParents.has(id)));
    const index = new Map(graph.ids.map((id, i) => [id, i]));
    this.springs = graph.links.map(link => {
      const from = index.get(link.from)!, to = index.get(link.to)!;
      const spawn = graph.satelliteParents.get(link.from) === link.to || graph.satelliteParents.get(link.to) === link.from;
      const satellite = graph.satelliteParents.has(link.from) || graph.satelliteParents.has(link.to);
      return { from, to, length: (spawn ? 17 : 72) + this.radii[from] + this.radii[to],
        stiffness: spawn ? 0.22 : satellite ? 0.018 : 0.08 };
    });
    this.fx = new Float64Array(this.bodies.length);
    this.fy = new Float64Array(this.bodies.length);
  }

  step(pin?: ForcePin, cooling = 1) {
    const { bodies, fx, fy, radii } = this;
    const pinned = pin && this.positions.get(pin.id);
    if (pinned && pin) {
      pinned.x = pin.x;
      pinned.y = pin.y;
      pinned.vx = pinned.vy = 0;
      pinned.anchor = { x: pin.x, y: pin.y };
    }

    for (let i = 0; i < bodies.length; i++) {
      const { x, y, anchor, parentId } = bodies[i];
      const anchoring = parentId ? 0.035 : 0.13;
      fx[i] = anchor ? (anchor.x - x) * anchoring : parentId ? 0 : -x * 0.017;
      fy[i] = anchor ? (anchor.y - y) * anchoring : parentId ? 0 : -y * 0.017;
    }
    for (let i = 0; i < bodies.length; i++) {
      for (let j = i + 1; j < bodies.length; j++) {
        const dx = bodies[i].x - bodies[j].x;
        const dy = bodies[i].y - bodies[j].y;
        const distance = Math.sqrt(dx * dx + dy * dy);
        const minDistance = radii[i] + radii[j] + 9;
        const a = bodies[i], b = bodies[j];
        const parentPair = a.parentId === b.id || b.parentId === a.id;
        const repulsion = (a.parentId || b.parentId) && !parentPair ? 2600 : 10_000;
        const force = repulsion / Math.max(100, distance * distance) + Math.max(0, minDistance - distance) * 0.55;
        const x = distance ? dx / distance * force : force;
        const y = distance ? dy / distance * force : 0;
        fx[i] += x;
        fy[i] += y;
        fx[j] -= x;
        fy[j] -= y;

        // A name must not lie on another member or on its name. The shorter way out of the overlap is taken.
        const wide = (a.parentId ? radii[i] : LABEL.width / 2) + (b.parentId ? radii[j] : LABEL.width / 2) + 4 - Math.abs(dx);
        const above = dy < 0 ? i : j, below = dy < 0 ? j : i;
        const high = radii[above] + (bodies[above].parentId ? 0 : LABEL.gap + LABEL.height) + radii[below] + 14 - Math.abs(dy);
        if (wide <= 0 || high <= 0) continue;
        if (wide < high) {
          const push = Math.sign(dx || 1) * wide * 0.4;
          fx[i] += push;
          fx[j] -= push;
        } else {
          const push = Math.sign(dy || 1) * high * 0.4;
          fy[i] += push;
          fy[j] -= push;
        }
      }
    }
    for (const { from, to, length, stiffness } of this.springs) {
      const dx = bodies[to].x - bodies[from].x, dy = bodies[to].y - bodies[from].y;
      const distance = Math.sqrt(dx * dx + dy * dy) || 1;
      const force = (distance - length) * stiffness / distance;
      fx[from] += dx * force;
      fy[from] += dy * force;
      fx[to] -= dx * force;
      fy[to] -= dy * force;
    }
    let energy = 0;
    for (let i = 0; i < bodies.length; i++) {
      const body = bodies[i];
      if (body === pinned) continue;
      body.vx = Math.max(-12, Math.min(12, (body.vx + fx[i]) * 0.72)) * cooling;
      body.vy = Math.max(-12, Math.min(12, (body.vy + fy[i]) * 0.72)) * cooling;
      body.x += body.vx;
      body.y += body.vy;
      energy = Math.max(energy, (body.vx * body.vx + body.vy * body.vy) / 2);
    }
    return energy;
  }
}

export function zoomAt(camera: Camera, anchor: Point, factor: number, destination = anchor): Camera {
  const scale = Math.max(0.15, Math.min(4, camera.scale * factor));
  return { scale, x: destination.x - (anchor.x - camera.x) * scale / camera.scale, y: destination.y - (anchor.y - camera.y) * scale / camera.scale };
}

export function pinchMetrics([a, b]: readonly Point[]) {
  return a && b ? { center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.hypot(a.x - b.x, a.y - b.y) } : null;
}
