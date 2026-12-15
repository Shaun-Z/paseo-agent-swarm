import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  AccessibilityInfo, Animated, Modal, PanResponder, Platform, Pressable, SafeAreaView, ScrollView, StatusBar, Text, View,
  type GestureResponderEvent, type ViewStyle,
} from "react-native";
import {
  communicationOpacity, constellationSelection, edgeId, ForceLayout, LABEL, nodeRadius, pinchMetrics,
  SETTLED_ENERGY, zoomAt, type Camera, type Constellation, type ForcePin, type Point,
} from "../shared/constellation";
import { withAlpha } from "../shared/color";
import type { MemberVisual } from "../shared/member-identity";
import { memberStatusTone } from "../shared/member-status";
import { subagentKey } from "../shared/subagents";
import type { OverviewSubagentGroup } from "./useOverviewSubagents";
import type { overviewWindow } from "../shared/team-overview";
import { messages } from "./i18n";
import { InfoTipHost } from "./InfoTipHost";
import { Button, IconButton } from "./kit/controls";
import { Card } from "./kit/layout";
import { space, type as textStyle, useKit } from "./kit/theme";
import { MemberAvatar } from "./MemberAvatar";
import type { TeamColors } from "./TeamControls";
import { ConstellationMotion } from "./constellation-motion";

export type ConstellationNode = {
  id: string;
  name: string;
  visual: MemberVisual;
  status: string;
};
/** Where the members stood when the map was closed. The dashboard keeps it, so that a map that opens again looks the same. */
export type MapPlaces = { topology: string; positions: ReadonlyMap<string, Point> };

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
  moved: boolean;
};

const MOVE_SLOP = 5;
const MARK = 18;

function warmLayout(graph: Constellation, lead: string, previous?: ReadonlyMap<string, Point>) {
  const scene = new ForceLayout(graph, lead, previous);
  const steps = previous ? 0 : graph.ids.length > 12 ? Math.min(440, Math.floor(13_500 / graph.ids.length)) : 26;
  for (let i = 0; i < steps; i++) if (scene.step() < SETTLED_ENERGY) break;
  return scene;
}

/** The layout cools down after a while, so that it always comes to rest. */
const coolingAt = (iteration: number) => Math.pow(0.975, Math.max(0, iteration - 100));

/** Where the layout from the same start will come to rest. The steps are the ones that `tick` takes. */
function restingPlaces(graph: Constellation, lead: string, previous?: ReadonlyMap<string, Point>): ReadonlyMap<string, Point> {
  const scene = warmLayout(graph, lead, previous);
  for (let i = 0; i < 600; i++) {
    const cooling = coolingAt(i);
    scene.step(undefined, cooling);
    if (scene.step(undefined, cooling) < SETTLED_ENERGY) break;
  }
  return scene.positions;
}

const moveStyle = ({ x, y }: Point) => [{ translateX: x }, { translateY: y }];
const NodeAvatar = memo(MemberAvatar);

/** The map of who talks to whom, over the whole window. It is mounted only while it is open. */
export function MemberConstellation({
  graph, nodes, nativeSubagents, lead, needsYou, selected, onSelect, places, rangeWindow, now, onClose, rangeControls, memberDetails,
}: {
  graph: Constellation;
  nodes: readonly ConstellationNode[];
  nativeSubagents: ReadonlyMap<string, OverviewSubagentGroup>;
  lead: string;
  /** Members that get the warning mark. */
  needsYou: ReadonlySet<string>;
  selected: string | null;
  onSelect(id: string | null): void;
  places: RefObject<MapPlaces | undefined>;
  rangeWindow: ReturnType<typeof overviewWindow>;
  now: number;
  onClose(): void;
  rangeControls?: ReactNode;
  memberDetails?: ReactNode;
}) {
  const { colors: kit, compact } = useKit(), colors = kit.raw;
  const { t } = useTranslation(messages);
  const covered = compact && !!memberDetails;
  const topology = JSON.stringify([lead, graph.key]);
  const [initialScene] = useState(() => warmLayout(graph, lead, places.current?.positions));
  // The same members and links as before need no new layout.
  const resting = useRef(places.current?.topology === topology);
  const scene = useRef(initialScene);
  // While the layout moves: where it ends. The view shows that from the start and need not move later.
  const [initialRest] = useState(() => resting.current ? undefined : restingPlaces(graph, lead, places.current?.positions));
  const rest = useRef(initialRest);
  const motion = useRef<ConstellationMotion | null>(null);
  if (!motion.current) {
    motion.current = new ConstellationMotion();
    motion.current.sync(graph, lead, initialScene.positions);
  }
  const [camera] = useState(() => new Animated.ValueXY({ x: 0, y: 0 }));
  const [scale] = useState(() => new Animated.Value(1));
  const [pulse] = useState(() => new Animated.Value(1));
  const [reducedMotion, setReducedMotion] = useState<boolean>();
  const [hovered, setHovered] = useState<string | null>(null);
  const [zoomedIn, setZoomedIn] = useState(false);
  const [, redraw] = useState(0);
  const surfaceTop = useRef(0);
  const viewport = useRef({ width: 0, height: 0, x: 0, y: 0 });
  // The view follows the layout until the user moves something.
  const follows = useRef(true);
  const surface = useRef<View>(null);
  const detachWebSurface = useRef<(() => void) | undefined>(undefined);
  const cameraValue = useRef<Camera>({ x: 0, y: 0, scale: 1 });
  const fitAnimation = useRef<Animated.CompositeAnimation | undefined>(undefined);
  const frame = useRef<number | null>(null);
  const iteration = useRef(0);
  const pin = useRef<ForcePin | undefined>(undefined);
  const gesture = useRef<Gesture | null>(null);
  const owned = useRef(false);
  const suppressPress = useRef(false);
  const suppressNodePress = useRef(false);
  const pressAgain = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const current = useRef({ graph, lead, reducedMotion, onSelect, places, topology, selected });
  current.current = { graph, lead, reducedMotion, onSelect, places, topology, selected };

  function stopFrames() {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  }

  function tick() {
    frame.current = null;
    const cooling = pin.current ? 1 : coolingAt(iteration.current);
    let energy = scene.current.step(pin.current, cooling);
    if (!pin.current) energy = scene.current.step(undefined, cooling);
    iteration.current++;
    motion.current?.applyPositions(scene.current.positions);
    if (pin.current || energy >= SETTLED_ENERGY) frame.current = requestAnimationFrame(tick);
    else rest.current = undefined;
  }

  function wake() {
    if (frame.current !== null || resting.current || !viewport.current.width || current.current.reducedMotion === undefined) return;
    iteration.current = 0;
    if (current.current.reducedMotion) {
      for (let i = 0; i < (pin.current ? 5 : 230); i++) {
        if (scene.current.step(pin.current) < SETTLED_ENERGY) break;
      }
      rest.current = undefined;
      if (follows.current) fit(false, true);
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

  /** Shows everything. `ifCut` leaves the view alone while every member and name is inside it. */
  function fit(animated: boolean, ifCut = false) {
    const { width, height } = viewport.current;
    if (!width || !height || !scene.current.positions.size) return;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const [id, position] of [...scene.current.positions, ...rest.current ?? []]) {
      const r = radius(id);
      const halfLabel = Math.max(r, LABEL.width / 2);
      left = Math.min(left, position.x - halfLabel - 12);
      right = Math.max(right, position.x + halfLabel + 12);
      top = Math.min(top, position.y - r - MARK);
      bottom = Math.max(bottom, position.y + r + LABEL.gap + LABEL.height + 8);
    }
    const { x, y, scale: shown } = cameraValue.current;
    if (ifCut && left * shown + x >= 0 && right * shown + x <= width && top * shown + y >= 0 && bottom * shown + y <= height) return;
    const zoom = Math.min(1.35, width / (right - left), height / (bottom - top));
    paint({ scale: zoom, x: (width - (left + right) * zoom) / 2, y: (height - (top + bottom) * zoom) / 2 }, animated);
  }

  /** The details lie over the lower part of the map. The member that they are about stays in sight above them. */
  function reveal(top: number) {
    const body = current.current.selected ? scene.current.positions.get(current.current.selected) : undefined;
    const hidden = body ? cameraValue.current.y + (body.y + radius(body.id) + LABEL.gap + LABEL.height) * cameraValue.current.scale - (top - surfaceTop.current) : 0;
    if (hidden > 0) paint({ ...cameraValue.current, y: cameraValue.current.y - hidden - space.sm }, true);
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

  function newGesture(start: Point): Gesture {
    return { start, id: null, grab: { x: 0, y: 0 }, camera: { ...cameraValue.current }, multi: false, pinch: null, moved: false };
  }

  function allowPress() {
    clearTimeout(pressAgain.current);
    suppressPress.current = suppressNodePress.current = false;
  }

  function arm(event: GestureResponderEvent) {
    const points = touches(event);
    if (points.length > 1) return true;
    allowPress();
    fitAnimation.current?.stop();
    const start = points[0];
    const next = newGesture(start);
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
    return true;
  }

  function shouldClaim(event: GestureResponderEvent) {
    const points = touches(event);
    const active = gesture.current;
    return points.length > 1 || !!active && Math.hypot(points[0].x - active.start.x, points[0].y - active.start.y) > MOVE_SLOP;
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
        follows.current = false;
        paint(zoomAt(cameraValue.current, active.pinch.center, pinch.distance / active.pinch.distance, pinch.center));
      }
      active.multi = true;
      active.pinch = pinch;
      pin.current = undefined;
      return;
    }
    if (active.multi) return;
    const dx = points[0].x - active.start.x, dy = points[0].y - active.start.y;
    if (!active.moved && Math.hypot(dx, dy) <= MOVE_SLOP) return;
    active.moved = true;
    follows.current = false;
    if (active.id && scene.current.positions.has(active.id)) {
      const position = world(points[0]);
      resting.current = false;
      rest.current = undefined;
      pin.current = { id: active.id, x: position.x + active.grab.x, y: position.y + active.grab.y };
      wake();
    } else {
      paint({ ...active.camera, x: active.camera.x + dx, y: active.camera.y + dy });
    }
  }

  function release() {
    gesture.current = null;
    if (pin.current) {
      pin.current = undefined;
      iteration.current = 0;
      wake();
    }
    owned.current = false;
  }

  const [responder] = useState(() => PanResponder.create({
    onStartShouldSetPanResponderCapture: arm,
    onMoveShouldSetPanResponder: shouldClaim,
    onMoveShouldSetPanResponderCapture: shouldClaim,
    onPanResponderGrant: event => {
      if (!gesture.current) {
        gesture.current = newGesture(touches(event)[0]);
      }
      suppressPress.current = true;
      suppressNodePress.current = true;
      owned.current = true;
      rememberPinch(event);
      if (!gesture.current.multi) move(event);
    },
    onPanResponderStart: rememberPinch,
    onPanResponderMove: move,
    onPanResponderRelease: () => {
      const active = gesture.current;
      release();
      // The browser sends a click after the release. Later presses come from the keyboard or a screen reader.
      clearTimeout(pressAgain.current);
      pressAgain.current = setTimeout(allowPress, 400);
      // The modal captures down before the node or background Pressable.
      if (active && !active.multi && !active.moved) {
        measureOrigin(() => current.current.onSelect(hit(active.start)));
      }
    },
    onPanResponderTerminate: release,
    onPanResponderTerminationRequest: () => !owned.current,
    onShouldBlockNativeResponder: () => true,
  }));

  const previousTopology = useRef(topology);
  useLayoutEffect(() => {
    if (previousTopology.current === topology) return;
    previousTopology.current = topology;
    stopFrames();
    rest.current = restingPlaces(graph, lead, scene.current.positions);
    scene.current = warmLayout(graph, lead, scene.current.positions);
    resting.current = false;
    motion.current?.sync(graph, lead, scene.current.positions);
    if (pin.current && !scene.current.positions.has(pin.current.id)) pin.current = undefined;
    redraw(value => value + 1);
    if (follows.current) fit(false, true);
    wake();
  }, [topology]);

  // Publish positions to new host refs and after reduced motion's single redraw.
  useLayoutEffect(() => motion.current?.applyPositions(scene.current.positions));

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
    let zoomed = false;
    const z = scale.addListener(({ value }) => {
      cameraValue.current.scale = value;
      // Setting an equal state can still render once, and this runs on every frame of a zoom.
      const close = value >= 1.65;
      if (close === zoomed) return;
      zoomed = close;
      setZoomedIn(close);
    });
    return () => {
      active = false;
      preference?.remove();
      stopFrames();
      clearTimeout(pressAgain.current);
      fitAnimation.current?.stop();
      camera.x.removeListener(x);
      camera.y.removeListener(y);
      scale.removeListener(z);
      const { places, topology } = current.current;
      places.current = { topology, positions: new Map([...scene.current.positions].map(([id, { x, y }]) => [id, { x, y }])) };
    };
  }, []);

  const bindSurface = useCallback((view: View | null) => {
    detachWebSurface.current?.();
    detachWebSurface.current = undefined;
    surface.current = view;
    if (!view) return;
    // The host can attach the modal body after the controller's layout effect.
    motion.current?.applyPositions(scene.current.positions);
    if (Platform.OS !== "web") return;
    const element = view as unknown as WebSurface;
    const wheel = (event: WheelInput) => {
      event.preventDefault();
      measureOrigin();
      follows.current = false;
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
    element.addEventListener("wheel", wheel, { passive: false });
    element.addEventListener("pointermove", hover);
    element.addEventListener("pointerleave", leave);
    detachWebSurface.current = () => {
      element.removeEventListener("wheel", wheel);
      element.removeEventListener("pointermove", hover);
      element.removeEventListener("pointerleave", leave);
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
  const android = Platform.OS === "android";
  return <Modal visible animationType={reducedMotion === false ? "fade" : "none"} presentationStyle="fullScreen"
    statusBarTranslucent={android} navigationBarTranslucent={android}
    accessibilityLabel={t("research.graph")} onRequestClose={onClose}>
    <SafeAreaView style={{ flex: 1, backgroundColor: kit.page }}>
      <InfoTipHost><View style={{ flex: 1, minHeight: 0, gap: space.md, padding: compact ? space.lg : space.xl,
        ...(android ? { paddingTop: (StatusBar.currentHeight ?? 0) + space.md, paddingBottom: 32 } : {}),
      }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <Text accessibilityRole="header" style={{ ...textStyle.page, flex: 1, minWidth: 0, color: kit.text }}>{t("research.graph")}</Text>
      <Button label={t("research.constellation.fit")} onPress={() => { follows.current = true; fit(true); }} />
      <IconButton label={t("research.constellation.close")} icon="X" onPress={onClose} />
    </View>
    {rangeControls}
    <View ref={bindSurface} collapsable={false} testID="constellation-viewport" {...responder.panHandlers}
      onTouchCancel={release}
      onLayout={event => {
        const { width, height } = event.nativeEvent.layout;
        if (!width || !height) return;
        surfaceTop.current = event.nativeEvent.layout.y;
        const previous = { ...viewport.current };
        if (width === previous.width && height === previous.height) return;
        Object.assign(viewport.current, { width, height });
        measureOrigin();
        if (!previous.width || follows.current) {
          fit(false);
          if (!previous.width) wake();
        } else if (!owned.current) {
          // The window changed its size. Keep the zoom that the user chose.
          const view = cameraValue.current;
          paint({ ...view, x: view.x + (width - previous.width) / 2, y: view.y + (height - previous.height) / 2 });
        }
      }}
      style={{ flex: 1, minHeight: 0, overflow: "hidden", backgroundColor: kit.card, borderRadius: 14,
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
          const position = motion.current?.edges.get(edgeId(edge));
          if (!position) return null;
          const spawn = edge.kind === "spawn";
          const satelliteEdge = graph.satelliteParents.has(edge.from) || graph.satelliteParents.has(edge.to);
          const color = spawn ? colors.statusSuccess : colors.foregroundMuted;
          const alpha = spawn ? 0.82 : communicationOpacity(edge.latestTimestamp, rangeWindow, now);
          const opacity = selected && selected !== edge.from && selected !== edge.to ? alpha * 0.2 : alpha;
          return <Fragment key={edgeId(edge)}>
            <View ref={position.line.bind} collapsable={false} testID={`constellation-${edge.kind}-${edge.from}-${edge.to}`} style={{
              position: "absolute", width: 100, height: spawn || satelliteEdge ? 1 : 2, left: -50, top: -1, backgroundColor: color, opacity,
            }} />
            {(spawn || edge.forward) && <Arrow bind={position.forward.bind} color={color} opacity={opacity} />}
            {!spawn && edge.reverse && <Arrow bind={position.reverse.bind} color={color} opacity={opacity} />}
          </Fragment>;
        })}
        {nodes.map(node => {
          const position = motion.current?.nodes.get(node.id);
          if (!position) return null;
          const r = radius(node.id);
          const satellite = graph.satelliteParents.has(node.id);
          const agents = nativeSubagents.get(node.id);
          const opacity = highlighted && !highlighted.has(node.id) ? 0.24 : 1;
          const running = node.status === "running";
          const unread = node.status === "unread";
          const ringTone = memberStatusTone(node.status);
          const ring = unread ? colors.accent : ringTone ? colors[ringTone]
            : running || node.status === "initializing" || selected === node.id ? colors.accent : colors.border;
          return <View key={node.id} ref={position.target.bind} collapsable={false}
            style={{ position: "absolute", left: 0, top: 0, width: 1, height: 1, overflow: "visible" }}>
            {agents ? <NativeSubagentDots parentId={node.id} group={agents} radius={r}
              dimmed={opacity < 1} pulse={pulse} colors={colors} rangeWindow={rangeWindow} now={now} /> : null}
            <Pressable accessibilityRole="button" accessibilityLabel={t("research.constellation.selectMember", { member: node.name })}
              accessibilityState={{ selected: selected === node.id }} testID={`constellation-node-${node.id}`}
              onPress={() => {
                if (suppressNodePress.current) return;
                gesture.current = null;
                onSelect(node.id);
              }}
              style={{ position: "absolute", left: -r, top: -r, width: r * 2, height: r * 2, borderRadius: r,
                backgroundColor: satellite ? withAlpha(node.visual.avatarBg, 0.57) : colors.surface0,
                alignItems: "center", justifyContent: "center", opacity,
                borderWidth: running ? 0 : unread ? 1 : selected === node.id ? 3 : satellite ? 1 : 2, borderColor: ring }}>
              {running && <Animated.View pointerEvents="none" style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0,
                borderWidth: selected === node.id ? 3 : 2, borderColor: ring, borderRadius: r, opacity: pulse }} />}
              {!satellite && <NodeAvatar visual={node.visual} size={r * 2 - 8} showOrchestratorRing={false} />}
              {needsYou.has(node.id) && <View testID={`constellation-needs-you-${node.id}`} style={{ position: "absolute", left: -8, top: -8, width: MARK, height: MARK, alignItems: "center", justifyContent: "center", borderRadius: 9, backgroundColor: kit.card }}>
                <Icon name="TriangleAlert" size={14} color={kit.warning} />
              </View>}
              {node.id === lead && <View style={{ position: "absolute", right: -2, top: -3, borderRadius: 7, padding: 2, backgroundColor: colors.surface0 }}>
                <Icon name="Crown" size={11} color={colors.accent} />
              </View>}
            </Pressable>
            {(!satellite || selected === node.id || hovered === node.id || zoomedIn) &&
              <View style={{ position: "absolute", left: -LABEL.width / 2, top: r + LABEL.gap, width: LABEL.width, alignItems: "center" }}>
                <Text numberOfLines={2} testID={`constellation-label-${node.id}`} style={{ ...textStyle.small, maxWidth: LABEL.width, paddingHorizontal: space.xs, borderRadius: 4, backgroundColor: kit.card,
                  fontWeight: selected === node.id ? "600" : "400", textAlign: "center", color: satellite || opacity < 1 ? kit.muted : kit.text }}>{node.name}</Text>
              </View>}
          </View>;
        })}
      </Animated.View>
    </View>
    {/* On a phone the details cover this part. Nothing of it may look out beside them or be read aloud. */}
    <View testID="constellation-legend" aria-hidden={covered} accessibilityElementsHidden={covered} importantForAccessibility={covered ? "no-hide-descendants" : "auto"}
      style={{ gap: space.md, opacity: covered ? 0 : 1 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.md, rowGap: space.xs }}>
      {([["ArrowRight", "communication", kit.muted], ["GitFork", "spawn", kit.good], ["Dot", "nativeSubagents", kit.muted]] as const).map(([icon, key, color]) => <View key={key} style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <Icon name={icon} size={14} color={color} />
        <Text style={{ ...textStyle.small, color: kit.muted }}>{t(`research.constellation.${key}`)}</Text>
      </View>)}
    </View>
    <Text style={{ ...textStyle.small, color: kit.muted }}>{t("research.ui.graphHint")}</Text>
    </View>
    {memberDetails && <View key={selected} pointerEvents="box-none" onLayout={event => reveal(event.nativeEvent.layout.y)} style={{ position: "absolute", left: space.lg, right: space.lg, bottom: space.lg, maxHeight: "50%", alignItems: "center" }}>
      <ScrollView testID="constellation-info-card" style={{ width: "100%", maxWidth: 560, flexGrow: 0 }}><Card>{memberDetails}</Card></ScrollView>
    </View>}
      </View></InfoTipHost>
    </SafeAreaView>
  </Modal>;
}

function Arrow({ bind, color, opacity }: { bind(view: View | null): void; color: string; opacity: number }) {
  return <View ref={bind} collapsable={false} style={{ position: "absolute", left: -5, top: -4, width: 0, height: 0, opacity,
    borderLeftWidth: 9, borderLeftColor: color, borderTopWidth: 4, borderBottomWidth: 4,
    borderTopColor: "transparent", borderBottomColor: "transparent",
  }} />;
}

function NativeSubagentDots({ parentId, group, radius, dimmed, pulse, colors, rangeWindow, now }: {
  parentId: string;
  group: OverviewSubagentGroup;
  radius: number;
  dimmed: boolean;
  pulse: Animated.Value;
  colors: TeamColors;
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
          transform: moveStyle({ x: Math.cos(angle) * orbit, y: Math.sin(angle) * orbit }),
        }} />;
    })}
    {overflow > 0 && <View testID={`constellation-native-overflow-${parentId}`} accessibilityLabel={t("research.constellation.moreSubagents", { count: overflow })}
      style={{ position: "absolute", top: -7, left: 0, minWidth: 20, paddingHorizontal: 3, borderRadius: 8,
        borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2, opacity: dimmed ? 0.3 : 1,
        transform: moveStyle({ x: orbit + 14, y: -orbit / 2 }),
      }}>
      <Text style={{ ...textStyle.small, textAlign: "center", color: colors.foregroundMuted }}>+{overflow}</Text>
    </View>}
  </Fragment>;
}
