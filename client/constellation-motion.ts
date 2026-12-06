import { Animated, Platform, type View } from "react-native";
import type { Constellation, Point } from "../shared/constellation";
import { edgeId, nodeRadius } from "../shared/constellation";
import { edgeGeometry } from "../shared/constellation-geometry";

class MotionValue {
  readonly value: Animated.Value;
  current: number;

  constructor(initial: number) {
    this.current = initial;
    this.value = new Animated.Value(initial);
    this.value.addListener(({ value }) => { this.current = value; });
  }

  set(value: number) {
    if (value !== this.current) this.value.setValue(value);
  }
}

class TransformTarget {
  private view: View | null = null;
  readonly bind = (view: View | null) => { this.view = view; };

  paint(x: number, y: number, angle?: number, scale = 1, scaleX?: number, visible = true) {
    const view = this.view;
    if (!view) return;
    if (Platform.OS === "web") {
      // RN Web's JS Animated driver schedules a React update. Write only to the RN View's host.
      const { style } = view as unknown as { style: { display: string; transform: string } };
      const display = visible ? "flex" : "none";
      if (style.display !== display) style.display = display;
      if (!visible) return;
      const rotation = angle === undefined ? "" : ` rotate(${angle}rad)`;
      const sizing = scaleX !== undefined ? ` scaleX(${scaleX})` : scale !== 1 ? ` scale(${scale})` : "";
      style.transform = `translate(${x}px, ${y}px)${rotation}${sizing}`;
    } else {
      view.setNativeProps({ style: {
        display: visible ? "flex" : "none",
        transform: [
          { translateX: x }, { translateY: y },
          ...(angle === undefined ? [] : [{ rotate: `${angle}rad` }]),
          ...(scaleX !== undefined ? [{ scaleX }] : scale !== 1 ? [{ scale }] : []),
        ],
      } });
    }
  }
}

class NodeMotion {
  readonly target = new TransformTarget();
  private readonly x: MotionValue;
  private readonly y: MotionValue;

  constructor(point: Point) {
    this.x = new MotionValue(point.x);
    this.y = new MotionValue(point.y);
  }

  update(point: Point) {
    this.x.set(point.x);
    this.y.set(point.y);
    this.target.paint(this.x.current, this.y.current);
  }
}

type EdgeLayout = { from: string; to: string; fromRadius: number; toRadius: number; offset: number; arrowScale: number };

class EdgeMotion {
  readonly line = new TransformTarget();
  readonly forward = new TransformTarget();
  readonly reverse = new TransformTarget();
  layout: EdgeLayout;
  private readonly midX = new MotionValue(0);
  private readonly midY = new MotionValue(0);
  private readonly length = new MotionValue(0);
  private readonly angle = new MotionValue(0);
  private initialized = false;

  constructor(layout: EdgeLayout) {
    this.layout = layout;
  }

  update(points: ReadonlyMap<string, Point>) {
    const { from, to, fromRadius, toRadius, offset, arrowScale } = this.layout;
    const a = points.get(from), b = points.get(to);
    if (!a || !b) return;
    const geometry = edgeGeometry(a, b, fromRadius, toRadius, offset, this.initialized ? this.angle.current : undefined);
    this.initialized ||= geometry.length > 0;
    this.midX.set(geometry.midX);
    this.midY.set(geometry.midY);
    this.length.set(geometry.length);
    this.angle.set(geometry.angle);

    const x = this.midX.current, y = this.midY.current;
    const length = this.length.current, angle = this.angle.current;
    const visible = length > 0;
    const dx = Math.cos(angle) * length / 2, dy = Math.sin(angle) * length / 2;
    this.line.paint(x, y, angle, 1, length / 100, visible);
    this.forward.paint(x + dx, y + dy, angle, arrowScale, undefined, visible);
    this.reverse.paint(x - dx, y - dy, angle + Math.PI, arrowScale, undefined, visible);
  }
}

/** The graph owns these Animated values until their node or edge leaves the topology. */
export class ConstellationMotion {
  readonly nodes = new Map<string, NodeMotion>();
  readonly edges = new Map<string, EdgeMotion>();

  sync(graph: Constellation, lead: string, points: ReadonlyMap<string, Point>) {
    for (const id of this.nodes.keys()) if (!points.has(id)) this.nodes.delete(id);
    for (const [id, point] of points) if (!this.nodes.has(id)) this.nodes.set(id, new NodeMotion(point));

    const edgeIds = new Set(graph.edges.map(edgeId));
    for (const id of this.edges.keys()) if (!edgeIds.has(id)) this.edges.delete(id);
    const radius = (id: string) => nodeRadius(graph.neighbours.get(id)?.size ?? 0, id === lead, graph.satelliteParents.has(id));
    for (const edge of graph.edges) {
      const key = edgeId(edge);
      const satellite = graph.satelliteParents.has(edge.from) || graph.satelliteParents.has(edge.to);
      const layout = { from: edge.from, to: edge.to, fromRadius: radius(edge.from) + 4, toRadius: radius(edge.to) + 4,
        offset: edge.kind === "spawn" ? 6 : 0, arrowScale: satellite ? 0.68 : 1 };
      const existing = this.edges.get(key);
      if (existing) existing.layout = layout;
      else this.edges.set(key, new EdgeMotion(layout));
    }
    this.applyPositions(points);
  }

  applyPositions(points: ReadonlyMap<string, Point>) {
    for (const [id, point] of points) this.nodes.get(id)?.update(point);
    for (const edge of this.edges.values()) edge.update(points);
  }
}
