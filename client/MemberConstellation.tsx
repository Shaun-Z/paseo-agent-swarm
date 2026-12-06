import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AccessibilityInfo, Animated, PanResponder, Platform, Pressable, Text, View,
  type GestureResponderEvent, type ViewStyle,
} from "react-native";
import {
  communicationOpacity, constellationSelection, edgeId, ForceLayout, nodeRadius, pinchMetrics,
  SETTLED_ENERGY, zoomAt, type Camera, type Constellation, type ForcePin, type Point,
} from "../shared/constellation";
import { withAlpha } from "../shared/color";
import type { MemberVisual } from "../shared/member-identity";
import { subagentKey } from "../shared/subagents";
import type { OverviewSubagentGroup } from "./useOverviewSubagents";
import type { overviewWindow } from "../shared/team-overview";
import { messages } from "./i18n";
import { MemberAvatar } from "./MemberAvatar";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];
export type ConstellationNode = {
  id: string;
  name: string;
  visual: MemberVisual;
  status: string;
};

type WheelInput = { deltaMode: number; deltaY: number; pageX: number; pageY: number; preventDefault(): void };
type PointerInput = { pageX: number; pageY: number; pointerType: string };
type WebSurface = {
  getBoundingClientRect(): { left: number; top: number };
  ownerDocument: { defaultView: { scrollX: number; scrollY: number } | null };
  addEventListener(type: "wheel", handler: (event: WheelInput) => void, options: { passive: boolean }): void;
  removeEventListener(type: "wheel", handler: (event: WheelInput) => void): void;
  addEventListener(type: "pointermove" | "pointerleave", handler: (event: PointerInput) => void): void;
  removeEventListener(type: "pointermove" | "pointerleave", handler: (event: PointerInput) => void): void;
};

type Gesture = {
  start: Point;
  camera: Camera;
  id: string | null;
  grab: Point;
  pinch: ReturnType<typeof pinchMetrics>;
  multi: boolean;
};

function warmLayout(graph: Constellation, lead: string, previous?: ForceLayout) {
  const scene = new ForceLayout(graph, lead, previous?.positions);
  const steps = previous ? 0 : graph.ids.length > 12 ? Math.min(440, Math.floor(13_500 / graph.ids.length)) : 26;
  for (let i = 0; i < steps; i++) if (scene.step() < SETTLED_ENERGY) break;
  return scene;
}

const moveStyle = ({ x, y }: Point) => [{ translateX: x }, { translateY: y }];
const NodeAvatar = memo(MemberAvatar);

export function MemberConstellation({
  graph, nodes, nativeSubagents, lead, selected, onSelect, onScrollLock, colors, rangeWindow, now,
}: {
  graph: Constellation;
  nodes: readonly ConstellationNode[];
  nativeSubagents: ReadonlyMap<string, OverviewSubagentGroup>;
  lead: string;
  selected: string | null;
  onSelect(id: string | null): void;
  onScrollLock(locked: boolean): void;
  colors: Colors;
  rangeWindow: ReturnType<typeof overviewWindow>;
  now: number;
}) {
  const { t } = useTranslation(messages);
  const [initialScene] = useState(() => warmLayout(graph, lead));
  const scene = useRef(initialScene);
  const [camera] = useState(() => new Animated.ValueXY({ x: 0, y: 0 }));
  const [scale] = useState(() => new Animated.Value(1));
  const [pulse] = useState(() => new Animated.Value(1));
  const [reducedMotion, setReducedMotion] = useState<boolean>();
  const [hovered, setHovered] = useState<string | null>(null);
  const [zoomedIn, setZoomedIn] = useState(false);
  const [, redraw] = useState(0);
  const viewport = useRef({ width: 0, height: 0, x: 0, y: 0 });
  const surface = useRef<View>(null);
  const cameraValue = useRef<Camera>({ x: 0, y: 0, scale: 1 });
  const fitAnimation = useRef<Animated.CompositeAnimation | undefined>(undefined);
  const frame = useRef<number | null>(null);
  const iteration = useRef(0);
  const pin = useRef<ForcePin | undefined>(undefined);
  const gesture = useRef<Gesture | null>(null);
  const owned = useRef(false);
  const suppressPress = useRef(false);
  const current = useRef({ graph, lead, reducedMotion, onSelect, onScrollLock });
  current.current = { graph, lead, reducedMotion, onSelect, onScrollLock };

  function stopFrames() {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }

  function tick() {
    frame.current = null;
    const cooling = pin.current ? 1 : Math.pow(0.975, Math.max(0, iteration.current - 100));
    let energy = scene.current.step(pin.current, cooling);
    if (!pin.current) energy = scene.current.step(undefined, cooling);
    iteration.current++;
    redraw(value => value + 1);
    if (pin.current || energy >= SETTLED_ENERGY) frame.current = requestAnimationFrame(tick);
  }

  function wake() {
    if (frame.current !== null || !viewport.current.width || current.current.reducedMotion === undefined) return;
    iteration.current = 0;
    if (current.current.reducedMotion) {
      for (let i = 0; i < (pin.current ? 5 : 230); i++) {
        if (scene.current.step(pin.current) < SETTLED_ENERGY) break;
      }
      redraw(value => value + 1);
    } else {
      frame.current = requestAnimationFrame(tick);
    }
  }

  function paint(next: Camera, animated = false) {
    fitAnimation.current?.stop();
    fitAnimation.current = undefined;
    if (!animated || current.current.reducedMotion !== false) {
      cameraValue.current = next;
      camera.setValue({ x: next.x, y: next.y });
      scale.setValue(next.scale);
      return;
    }
    const options = { duration: 180, useNativeDriver: Platform.OS !== "web" };
    const animation = Animated.parallel([
      Animated.timing(camera, { ...options, toValue: { x: next.x, y: next.y } }),
      Animated.timing(scale, { ...options, toValue: next.scale }),
    ]);
    fitAnimation.current = animation;
    animation.start(() => { if (fitAnimation.current === animation) fitAnimation.current = undefined; });
  }

  function radius(id: string) {
    const { graph, lead } = current.current;
    return nodeRadius(graph.neighbours.get(id)?.size ?? 0, id === lead, graph.satelliteParents.has(id));
  }

  function fit(animated: boolean) {
    const { width, height } = viewport.current;
    if (!width || !height || !scene.current.positions.size) return;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const [id, position] of scene.current.positions) {
      const r = radius(id);
      const halfLabel = Math.max(r, 46);
      left = Math.min(left, position.x - halfLabel - 12);
      right = Math.max(right, position.x + halfLabel + 12);
      top = Math.min(top, position.y - r - 12);
      bottom = Math.max(bottom, position.y + r + 28);
    }
    const zoom = Math.min(1.35, width / (right - left), height / (bottom - top));
    paint({ scale: zoom, x: (width - (left + right) * zoom) / 2, y: (height - (top + bottom) * zoom) / 2 }, animated);
  }

  function measureOrigin(after?: () => void) {
    const element = surface.current;
    if (!element) { after?.(); return; }
    if (Platform.OS === "web") {
      const webSurface = element as unknown as WebSurface;
      const rect = webSurface.getBoundingClientRect();
      const browser = webSurface.ownerDocument.defaultView;
      viewport.current.x = rect.left + (browser?.scrollX ?? 0);
      viewport.current.y = rect.top + (browser?.scrollY ?? 0);
      after?.();
    } else {
      element.measure((_x, _y, _width, _height, x, y) => {
        viewport.current.x = x;
        viewport.current.y = y;
        after?.();
      });
    }
  }

  function local(point: Point): Point {
    return { x: point.x - viewport.current.x, y: point.y - viewport.current.y };
  }

  function touches(event: GestureResponderEvent): Point[] {
    const { nativeEvent } = event;
    return nativeEvent.touches?.length
      ? Array.from(nativeEvent.touches, touch => ({ x: touch.pageX, y: touch.pageY }))
      : [{ x: nativeEvent.pageX, y: nativeEvent.pageY }];
  }

  function world(point: Point) {
    const position = local(point);
    const view = cameraValue.current;
    return { x: (position.x - view.x) / view.scale, y: (position.y - view.y) / view.scale };
  }

  function hit(point: Point, minimumScreenRadius = 22) {
    const position = world(point);
    let closest: string | null = null, distance = Infinity;
    for (const [id, body] of scene.current.positions) {
      const delta = Math.hypot(position.x - body.x, position.y - body.y);
      const targetRadius = Math.max(radius(id), minimumScreenRadius / cameraValue.current.scale);
      if (delta <= targetRadius && delta < distance) { closest = id; distance = delta; }
    }
    return closest;
  }

  function arm(event: GestureResponderEvent) {
    const points = touches(event);
    if (points.length > 1) return true;
    suppressPress.current = false;
    fitAnimation.current?.stop();
    const start = points[0];
    const next: Gesture = { start, id: null, grab: { x: 0, y: 0 }, camera: { ...cameraValue.current }, multi: false, pinch: null };
    gesture.current = next;
    measureOrigin(() => {
      if (gesture.current !== next) return;
      next.id = hit(start);
      const body = next.id ? scene.current.positions.get(next.id) : undefined;
      if (body) {
        const point = world(start);
        next.grab = { x: body.x - point.x, y: body.y - point.y };
      }
    });
    return false;
  }

  function shouldClaim(event: GestureResponderEvent) {
    const points = touches(event);
    const start = gesture.current?.start;
    return points.length > 1 || !!start && Math.hypot(points[0].x - start.x, points[0].y - start.y) > 5;
  }

  function rememberPinch(event: GestureResponderEvent) {
    const active = gesture.current;
    const pinch = pinchMetrics(touches(event).map(local));
    if (active && pinch) {
      active.multi = true;
      active.pinch = pinch;
      pin.current = undefined;
    }
  }

  function move(event: GestureResponderEvent) {
    const active = gesture.current;
    if (!active) return;
    const points = touches(event);
    const pinch = pinchMetrics(points.map(local));
    if (pinch) {
      if (active.pinch && active.pinch.distance > 0) {
        paint(zoomAt(cameraValue.current, active.pinch.center, pinch.distance / active.pinch.distance, pinch.center));
      }
      active.multi = true;
      active.pinch = pinch;
      pin.current = undefined;
      return;
    }
    if (active.multi) return;
    if (active.id && scene.current.positions.has(active.id)) {
      const position = world(points[0]);
      pin.current = { id: active.id, x: position.x + active.grab.x, y: position.y + active.grab.y };
      wake();
    } else {
      paint({ ...active.camera, x: active.camera.x + points[0].x - active.start.x, y: active.camera.y + points[0].y - active.start.y });
    }
  }

  function release() {
    gesture.current = null;
    if (pin.current) {
      pin.current = undefined;
      iteration.current = 0;
      wake();
    }
    if (owned.current) {
      owned.current = false;
      current.current.onScrollLock(false);
    }
  }

  const [responder] = useState(() => PanResponder.create({
    onStartShouldSetPanResponderCapture: arm,
    onMoveShouldSetPanResponder: shouldClaim,
    onMoveShouldSetPanResponderCapture: shouldClaim,
    onPanResponderGrant: event => {
      if (!gesture.current) {
        gesture.current = { start: touches(event)[0], camera: { ...cameraValue.current }, id: null, grab: { x: 0, y: 0 }, multi: false, pinch: null };
      }
      suppressPress.current = true;
      owned.current = true;
      current.current.onScrollLock(true);
      rememberPinch(event);
      if (!gesture.current.multi) move(event);
    },
    onPanResponderStart: rememberPinch,
    onPanResponderMove: move,
    onPanResponderRelease: release,
    onPanResponderTerminate: release,
    onPanResponderTerminationRequest: () => !owned.current,
    onShouldBlockNativeResponder: () => true,
  }));

  const topology = JSON.stringify([lead, graph.key]);
  const previousTopology = useRef(topology);
  useLayoutEffect(() => {
    if (previousTopology.current === topology) return;
    previousTopology.current = topology;
    stopFrames();
    scene.current = warmLayout(graph, lead, scene.current);
    if (pin.current && !scene.current.positions.has(pin.current.id)) pin.current = undefined;
    redraw(value => value + 1);
    wake();
  }, [topology]);

  useEffect(() => {
    if (reducedMotion === undefined) return;
    stopFrames();
    wake();
  }, [reducedMotion]);

  useEffect(() => {
    let active = true;
    const setPreference = (value: boolean) => { if (active) setReducedMotion(value); };
    void AccessibilityInfo.isReduceMotionEnabled().then(setPreference, () => setPreference(false));
    const preference = AccessibilityInfo.addEventListener("reduceMotionChanged", setPreference);
    const x = camera.x.addListener(({ value }) => { cameraValue.current.x = value; });
    const y = camera.y.addListener(({ value }) => { cameraValue.current.y = value; });
    const z = scale.addListener(({ value }) => {
      cameraValue.current.scale = value;
      setZoomedIn(value >= 1.65);
    });
    const element = surface.current as unknown as WebSurface | null;
    const wheel = (event: WheelInput) => {
      event.preventDefault();
      measureOrigin();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.current.height : 1;
      paint(zoomAt(cameraValue.current, local({ x: event.pageX, y: event.pageY }), Math.exp(-event.deltaY * unit * 0.0018)));
    };
    const hover = (event: PointerInput) => {
      if (event.pointerType !== "mouse" || owned.current || !current.current.graph.satelliteParents.size) return;
      measureOrigin();
      const id = hit({ x: event.pageX, y: event.pageY }, 0);
      setHovered(id && current.current.graph.satelliteParents.has(id) ? id : null);
    };
    const leave = () => setHovered(null);
    if (Platform.OS === "web" && element) {
      // A non-passive listener keeps wheel zoom from also scrolling the Overview.
      element.addEventListener("wheel", wheel, { passive: false });
      element.addEventListener("pointermove", hover);
      element.addEventListener("pointerleave", leave);
    }
    return () => {
      active = false;
      preference?.remove();
      stopFrames();
      fitAnimation.current?.stop();
      camera.x.removeListener(x);
      camera.y.removeListener(y);
      scale.removeListener(z);
      if (Platform.OS === "web" && element) {
        element.removeEventListener("wheel", wheel);
        element.removeEventListener("pointermove", hover);
        element.removeEventListener("pointerleave", leave);
      }
      if (owned.current) current.current.onScrollLock(false);
    };
  }, []);

  const hasRunning = nodes.some(node => node.status === "running")
    || [...nativeSubagents.values()].some(group => group.dots.some(agent => agent.status === "running"));
  useEffect(() => {
    if (!hasRunning || reducedMotion !== false) return;
    const options = { duration: 950, useNativeDriver: Platform.OS !== "web", isInteraction: false };
    const cycle = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { ...options, toValue: 0.42 }), Animated.timing(pulse, { ...options, toValue: 1 }),
    ]));
    cycle.start();
    return () => { cycle.stop(); pulse.setValue(1); };
  }, [hasRunning, reducedMotion, pulse]);

  const highlighted = constellationSelection(graph, selected);
  return <View style={{ gap: 6 }}>
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
      <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>{t("research.graph")}</Text>
      <Pressable accessibilityRole="button" onPress={() => fit(true)} style={{ paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderRadius: 6, borderColor: colors.border }}>
        <Text style={{ color: colors.accent, fontSize: 12 }}>{t("research.constellation.fit")}</Text>
      </Pressable>
    </View>
    <View ref={surface} collapsable={false} testID="constellation-viewport" {...responder.panHandlers}
      onLayout={event => {
        const { width, height } = event.nativeEvent.layout;
        if (!width || !height || (width === viewport.current.width && height === viewport.current.height)) return;
        const previous = { ...viewport.current };
        Object.assign(viewport.current, { width, height });
        measureOrigin();
        if (!previous.width) {
          fit(false);
          wake();
        } else if (!owned.current) {
          // Scroll locking can change the viewport width by one scrollbar. Keep the zoom.
          const view = cameraValue.current;
          paint({ ...view, x: view.x + (width - previous.width) / 2, y: view.y + (height - previous.height) / 2 });
        }
      }}
      style={{ height: 390, overflow: "hidden", backgroundColor: colors.surface1, borderRadius: 9,
        ...(Platform.OS === "web" ? { touchAction: "none", userSelect: "none" } : {}),
      } as ViewStyle}>
      <Pressable accessibilityRole="button" accessibilityLabel={t("research.constellation.clearSelection")}
        testID="constellation-background" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        onPress={event => {
          if (suppressPress.current) return;
          const armed = gesture.current;
          gesture.current = null;
          if (!armed) {
            current.current.onSelect(null);
            return;
          }
          const { pageX, pageY } = event.nativeEvent;
          measureOrigin(() => current.current.onSelect(hit({ x: pageX, y: pageY })));
        }} />
      <Animated.View pointerEvents="none" style={{ position: "absolute", width: "100%", height: "100%", transformOrigin: "top left",
        transform: [{ translateX: camera.x }, { translateY: camera.y }, { scale }] }}>
        {graph.edges.map(edge => {
          const a = scene.current.positions.get(edge.from), b = scene.current.positions.get(edge.to);
          if (!a || !b) return null;
          const dx = b.x - a.x, dy = b.y - a.y;
          const distance = Math.hypot(dx, dy);
          const fromRadius = radius(edge.from) + 4, toRadius = radius(edge.to) + 4;
          if (distance <= fromRadius + toRadius) return null;
          const ux = dx / distance, uy = dy / distance, angle = Math.atan2(dy, dx);
          const spawn = edge.kind === "spawn";
          const satelliteEdge = graph.satelliteParents.has(edge.from) || graph.satelliteParents.has(edge.to);
          const offset = spawn ? 6 : 0;
          const from = { x: a.x + ux * fromRadius - uy * offset, y: a.y + uy * fromRadius + ux * offset };
          const to = { x: b.x - ux * toRadius - uy * offset, y: b.y - uy * toRadius + ux * offset };
          const color = spawn ? colors.statusSuccess : colors.foregroundMuted;
          const alpha = spawn ? 0.82 : communicationOpacity(edge.latestTimestamp, rangeWindow, now);
          const opacity = selected && selected !== edge.from && selected !== edge.to ? alpha * 0.2 : alpha;
          return <Fragment key={edgeId(edge)}>
            <View testID={`constellation-${edge.kind}-${edge.from}-${edge.to}`} style={{
              position: "absolute", width: 100, height: spawn || satelliteEdge ? 1 : 2, left: -50, top: -1, backgroundColor: color, opacity,
              transform: [...moveStyle({ x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 }), { rotate: `${angle}rad` }, { scaleX: (distance - fromRadius - toRadius) / 100 }],
            }} />
            {(spawn || edge.forward) && <Arrow point={to} angle={angle} color={color} opacity={opacity} small={satelliteEdge} />}
            {!spawn && edge.reverse && <Arrow point={from} angle={angle + Math.PI} color={color} opacity={opacity} small={satelliteEdge} />}
          </Fragment>;
        })}
        {nodes.map(node => {
          const point = scene.current.positions.get(node.id);
          if (!point) return null;
          const r = radius(node.id);
          const satellite = graph.satelliteParents.has(node.id);
          const agents = nativeSubagents.get(node.id);
          const opacity = highlighted && !highlighted.has(node.id) ? 0.24 : 1;
          const running = node.status === "running";
          const ring = node.status === "error" ? colors.statusDanger : node.status === "attention" ? colors.statusWarning
            : running || node.status === "initializing" || selected === node.id ? colors.accent : colors.border;
          return <Fragment key={node.id}>
            {agents ? <NativeSubagentDots parentId={node.id} group={agents} point={point} radius={r}
              dimmed={opacity < 1} pulse={pulse} colors={colors} rangeWindow={rangeWindow} now={now} /> : null}
            <Pressable accessibilityRole="button" accessibilityLabel={t("research.constellation.selectMember", { member: node.name })}
              accessibilityState={{ selected: selected === node.id }} testID={`constellation-node-${node.id}`}
              onPress={() => { gesture.current = null; onSelect(node.id); }}
              style={{ position: "absolute", left: -r, top: -r, width: r * 2, height: r * 2, borderRadius: r,
                backgroundColor: satellite ? withAlpha(node.visual.avatarBg, 0.57) : colors.surface0,
                alignItems: "center", justifyContent: "center", opacity, transform: moveStyle(point),
                borderWidth: running ? 0 : selected === node.id ? 3 : satellite ? 1 : 2, borderColor: ring }}>
              {running && <Animated.View pointerEvents="none" style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0,
                borderWidth: selected === node.id ? 3 : 2, borderColor: ring, borderRadius: r, opacity: pulse }} />}
              {!satellite && <NodeAvatar visual={node.visual} size={r * 2 - 8} showOrchestratorRing={false} />}
              {node.id === lead && <View style={{ position: "absolute", right: -2, top: -3, borderRadius: 7, padding: 2, backgroundColor: colors.surface0 }}>
                <Icon name="Crown" size={11} color={colors.accent} />
              </View>}
            </Pressable>
            {(!satellite || selected === node.id || hovered === node.id || zoomedIn) &&
              <Text numberOfLines={1} testID={`constellation-label-${node.id}`} style={{
                position: "absolute", left: -46, top: r + 4, width: 92, maxWidth: 92, opacity,
                fontSize: satellite ? 9 : 11, fontWeight: selected === node.id ? "700" : "500", textAlign: "center",
                color: satellite ? colors.foregroundMuted : colors.foreground, transform: moveStyle(point),
              }}>{node.name}</Text>}
          </Fragment>;
        })}
      </Animated.View>
    </View>
    <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 12, rowGap: 4 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>→ {t("research.constellation.communication")}</Text>
      <Text style={{ color: colors.statusSuccess, fontSize: 11 }}>◌ {t("research.constellation.spawn")}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>· {t("research.constellation.nativeSubagents")}</Text>
    </View>
  </View>;
}

function Arrow({ point, angle, color, opacity, small }: { point: Point; angle: number; color: string; opacity: number; small: boolean }) {
  return <View style={{ position: "absolute", left: -5, top: -4, width: 0, height: 0, opacity,
    borderLeftWidth: 9, borderLeftColor: color, borderTopWidth: 4, borderBottomWidth: 4,
    borderTopColor: "transparent", borderBottomColor: "transparent",
    transform: [...moveStyle(point), { rotate: `${angle}rad` }, { scale: small ? 0.68 : 1 }] }} />;
}

function NativeSubagentDots({ parentId, group, point, radius, dimmed, pulse, colors, rangeWindow, now }: {
  parentId: string;
  group: OverviewSubagentGroup;
  point: Point;
  radius: number;
  dimmed: boolean;
  pulse: Animated.Value;
  colors: Colors;
  rangeWindow: ReturnType<typeof overviewWindow>;
  now: number;
}) {
  const { t } = useTranslation(messages);
  const orbit = radius + 9;
  const overflow = group.count - group.dots.length;
  return <Fragment>
    {group.dots.map((agent, index) => {
      const angle = -2.65 + index * 0.67;
      const timestamp = Date.parse(agent.updatedAt);
      const running = agent.status === "running";
      const alpha = 0.58 * communicationOpacity(Number.isFinite(timestamp) ? timestamp : null, rangeWindow, now);
      return <Animated.View key={subagentKey(agent.parentAgentId, agent.id)} testID={`constellation-subagent-${parentId}-${agent.id}`}
        style={{ position: "absolute", left: -2.5, top: -2.5, width: 5, height: 5, borderRadius: 2.5,
          backgroundColor: colors.foregroundMuted, opacity: running && !dimmed ? pulse : (running ? 0.7 : alpha) * (dimmed ? 0.3 : 1),
          transform: moveStyle({ x: point.x + Math.cos(angle) * orbit, y: point.y + Math.sin(angle) * orbit }),
        }} />;
    })}
    {overflow > 0 && <View testID={`constellation-native-overflow-${parentId}`} accessibilityLabel={t("research.constellation.moreSubagents", { count: overflow })}
      style={{ position: "absolute", top: -7, left: 0, minWidth: 17, paddingHorizontal: 3, borderRadius: 5,
        borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2, opacity: dimmed ? 0.3 : 1,
        transform: moveStyle({ x: point.x + orbit + 14, y: point.y - orbit / 2 }),
      }}>
      <Text style={{ fontSize: 8, textAlign: "center", color: colors.foregroundMuted }}>+{overflow}</Text>
    </View>}
  </Fragment>;
}
