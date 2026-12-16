import { SwarmDashboard } from "./dashboard/SwarmDashboard";
import { a11yState } from "./kit/a11y";
import { Button, MenuIconButton, useNameTip } from "./kit/controls";
import { Dialog } from "./kit/Dialog";
import { EmptyState, Notice, Page, Section } from "./kit/layout";
import type { MenuEntry } from "./kit/Menu";
import { Press } from "./kit/Press";
import { KitProvider, radius, space, type, useKit } from "./kit/theme";
import { useResearch } from "./ResearchTeam";
import { currentLiveUpdates, PendingLiveSync } from "./LiveSettingsSync";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { usePaseo, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Loading } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  Easing,
  Platform,
  ScrollView,
  Text,
  View,
} from "react-native";
import { z } from "zod";
import { withAlpha } from "../shared/color";
import { dashboardBadgeColors } from "../shared/dashboard-status";
import { buildAgentForest, canArchive, canDismiss, dismissibleIds, isHidden, filterForest, type ActivityFilter, type AgentForest, titleParts, type AgentNode } from "../shared/agent-tree";
import {
  DASHBOARD_DENSITIES,
  DEFAULT_DENSITY,
  densityLayout,
  type DashboardDensityLayout,
} from "../shared/dashboard-density";
import { memberStatusLabel } from "../shared/member-status";
import { providerCatalogEntries } from "../shared/provider-catalog";
import { providerIcon } from "../shared/provider-icons";
import {
  applySubagentUpdate,
  mergeSubagents,
  subagentAgents,
  subagentsFromTimeline,
  type ProviderSubagent,
} from "../shared/subagents";
import { namesDefinition } from "../shared/swarm-paths";
import { messages } from "./i18n";
import { useReducedMotion } from "./useReducedMotion";
import { useProviderSubagentEvents } from "./useProviderSubagentEvents";
import { InfoTipHost, useDismissInfoTipOnScroll } from "./InfoTipHost";

const stateSchema = z.object({
  showClosed: z.boolean(),
  dismissed: z.array(z.string()).catch([]),
  density: z.enum(DASHBOARD_DENSITIES).catch(DEFAULT_DENSITY),
});
export const DEFAULT_STATE = { showClosed: false, dismissed: [] as string[], density: DEFAULT_DENSITY };

export type DashboardState = z.infer<typeof stateSchema>;

type Pulse = { flow: Animated.Value; glow: Animated.Value; packet: Animated.Value; /** Nothing moves: no signal, no flash and no pulse. */ still: boolean };
type TreeProps = Pulse & {
  node: AgentNode;
  layout: DashboardDensityLayout;
  icons: Map<string, string | undefined>;
  phase?: Animated.AnimatedModulo<number>;
  open?: (id: string) => void;
  caption: (node: AgentNode) => string;
  dismiss?: (id: string) => void;
  archive: { pending: boolean; errorId: string | null; ask: (node: AgentNode) => void };
  /** Whether the sub-agents of a node are shown. Brief folds them at first, the other levels show them. */
  shows: (id: string) => boolean;
  toggleSubagents: (id: string) => void;
};

function shortModel(model: string): string {
  const base = (model.split("/").pop() ?? model).replace(/-\d{8}$/, "");
  return base.replace(/^claude-/, "");
}

function Logo({ node, icons, size }: { node: AgentNode; icons: TreeProps["icons"]; size: number }) {
  const { colors } = useKit(), icon = providerIcon(node.agent.provider, icons.get(node.agent.provider));
  return <View style={{ width: size, height: size, flexShrink: 0, borderRadius: size / 3, backgroundColor: colors.fill, alignItems: "center", justifyContent: "center" }}>
    {icon.kind === "svg" ? <Icon icon={{ svg: icon.svg }} size={Math.round(size * 0.65)} color={colors.text} />
      : <Text style={{ ...type.smallStrong, color: colors.text }}>{icon.letter}</Text>}
  </View>;
}

/** The state in a word. An agent that does nothing itself says when one that it started works. */
function useStateWord() {
  const { t } = useTranslation(messages);
  return (node: AgentNode): string => {
    if (node.waiting) return t("waiting");
    if (node.badge) return t(`research.status.${({ question: "question", attention: "error", running: "running", done: "unread" } as const)[node.badge]}`);
    if (node.delegating) return t("agentDelegates");
    if (node.agent.subagent) return t("research.constellation.finished");
    return node.agent.archivedAt ? t("agentArchived") : t(memberStatusLabel(node.agent.status));
  };
}

const MARK = 16;
/** Every state has a shape of its own: a sign in a full circle, a dot in a ring, an empty ring or a broken one. */
function StateMark({ node, flow, still }: Pick<TreeProps, "node" | "flow" | "still">) {
  const { colors } = useKit(), { badge } = node, circle = { width: MARK, height: MARK, flexShrink: 0, borderRadius: radius.round, alignItems: "center", justifyContent: "center" } as const;
  if (badge === "running" || (!badge && node.delegating)) {
    const ink = badge ? colors.good : colors.muted;
    return <View style={{ ...circle, borderWidth: 1, borderColor: ink }}>
      <Animated.View style={{ width: 8, height: 8, borderRadius: radius.round, backgroundColor: ink, opacity: still || !badge ? 1 : flow.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.45, 1, 0.45] }) }} />
    </View>;
  }
  if (badge) {
    const { background, foreground } = dashboardBadgeColors(badge, colors.raw);
    return <View style={{ ...circle, backgroundColor: background }}><Text style={{ ...type.smallStrong, color: foreground }}>{badge === "attention" ? "!" : badge === "question" ? "?" : "✓"}</Text></View>;
  }
  return <View style={{ ...circle, borderWidth: 1, borderColor: colors.muted, borderStyle: node.waiting ? "dashed" : "solid" }}>
    {isHidden(node.agent) && <View style={{ width: 8, height: 2, backgroundColor: colors.muted }} />}
  </View>;
}

function SubagentToggle({ count, open, brief, onPress }: { count: number; open: boolean; brief: boolean; onPress(): void }) {
  const { t } = useTranslation(messages), { colors, compact } = useKit(), label = t("subagentCount", { count });
  return <Press accessibilityLabel={label} {...a11yState({ expanded: open })} onPress={onPress}
    style={({ hovered, pressed }) => ({ minHeight: compact ? 44 : 24, flexShrink: 0, flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.sm, borderRadius: radius.menuRow, backgroundColor: pressed ? colors.fillPress : hovered || (brief && !open) ? colors.fillHover : "transparent" })}>
    <Text style={{ ...type.smallStrong, color: colors.text }}>{brief ? `+${count}` : label}</Text>
    <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.muted} />
  </Press>;
}

function Card(props: TreeProps & { root?: boolean; collapseRoot?: boolean; subagents?: number }) {
  const { node, layout, open, caption, flow, glow, icons, root, collapseRoot, phase, still, dismiss, archive, subagents = 0 } = props;
  const { t } = useTranslation(messages), { colors, compact } = useKit(), stateWord = useStateWord();
  const pressable = useRef<View>(null), collapsed = Boolean(root && collapseRoot), tip = useNameTip(node.title, pressable);
  const brief = layout.autoWidth, word = stateWord(node), title = titleParts(node.title), small = { ...type.small, color: colors.muted } as const;
  const ink = node.waiting ? colors.muted : colors.text;
  const name = <>{title.name}{title.id !== null && <Text style={{ fontWeight: "400", color: colors.muted }}>{" " + title.id}</Text>}</>;
  const mark = <StateMark node={node} flow={flow} still={still} />;
  const state = <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, maxWidth: "100%" }}>{mark}<Text style={{ ...small, flexShrink: 1 }}>{word}</Text></View>;
  const logo = <Logo node={node} icons={icons} size={layout.logoSize} />;
  // The line of facts below the name, as far as the level shows them.
  const effort = layout.showEffort && node.effort, mode = layout.showMode && node.mode;
  const facts = [node.model, effort && (node.effortDefault ? `${effort} (${t("agentDefault")})` : effort), mode].filter(Boolean).join(" · ");
  const briefName = node.role || node.title;
  const content = collapsed ? brief ? <>{logo}{mark}</> : <>
    {logo}{mark}<Text style={{ ...small, textAlign: "center" }}>{word}</Text>
    {node.model && <Text numberOfLines={layout.showChips ? 2 : 1} style={{ ...small, maxWidth: "100%", textAlign: "center" }}>{layout.showChips ? node.model : shortModel(node.model)}</Text>}
  </> : brief ? <>
    {logo}
    <Text numberOfLines={1} style={{ ...type.smallStrong, flexShrink: 1, color: ink }}>{node.role ? briefName : name}</Text>
    {node.model && briefName.length < 11 && <Text numberOfLines={1} style={{ ...small, flexShrink: 9 }}>{shortModel(node.model)}</Text>}
    {mark}
  </> : <>
    {logo}
    <View style={{ flex: 1, minWidth: 0, gap: space.line }}>
      {layout.showCaption && <Text numberOfLines={1} style={small}>{caption(node)}</Text>}
      <Text numberOfLines={2} style={{ ...type.strong, color: ink }}>{name}</Text>
      {state}
      {!!facts && <Text numberOfLines={layout.showChips ? 3 : 2} style={small}>{facts}</Text>}
    </View>
  </>;

  const width = compact ? "compact" : "regular", high = Math.max(layout.minHeight, compact ? 44 : 0);
  const inside = {
    minHeight: high, flexGrow: 1, flexShrink: 1, minWidth: 0, flexDirection: collapsed && !brief ? "column" : "row", alignItems: brief || collapsed ? "center" : "flex-start", justifyContent: collapsed ? "center" : "flex-start",
    gap: collapsed ? layout.collapsedGap : layout.gap, paddingHorizontal: collapsed ? layout.collapsedPadding : layout.padding, paddingVertical: collapsed ? layout.collapsedPadding : layout.paddingVertical,
  } as const;
  const label = [node.title, word, node.model].filter(Boolean).join(", ");
  const opens = open && !node.waiting && node.kind !== "subagent";
  const entries: MenuEntry[] = [
    ...(dismiss && canDismiss(node) ? [{ id: "hide", label: t("hideAgent"), icon: "EyeOff", onPress: () => dismiss(node.agent.id) }] : []),
    ...(canArchive(node) ? [{ id: "archive", label: t("archiveAgent"), icon: "Archive", disabled: archive.pending ? t("loading") : undefined, onPress: () => archive.ask(node) }] : []),
  ];
  const toggle = subagents > 0 && <SubagentToggle count={subagents} open={props.shows(node.agent.id)} brief={brief || collapsed} onPress={() => props.toggleSubagents(node.agent.id)} />;
  const card = <View style={{
    ...(brief && !collapsed ? { minWidth: layout.minWidth, maxWidth: layout.maxWidth } : { width: collapsed ? layout.collapsedRootWidth : (root ? layout.rootWidth : layout.childWidth)[width] }),
    borderWidth: 1, borderStyle: node.waiting ? "dashed" : "solid", borderRadius: layout.borderRadius, backgroundColor: colors.raw.surface0, overflow: "hidden",
    borderColor: node.badge === "attention" ? colors.danger : node.badge === "question" ? colors.warning : node.live ? colors.good : withAlpha(colors.muted, 0.35),
  }}>
    <View style={{ flexDirection: "row", alignItems: brief ? "center" : "flex-start" }}>
      {opens ? <Press ref={pressable} accessibilityLabel={label} onPress={() => { tip.close(); open(node.agent.id); }} onHover={tip.onHover} onFocusVisible={tip.onFocusVisible}
        style={({ hovered, pressed }) => ({ ...inside, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" })}>{content}</Press>
        : <View accessible accessibilityLabel={label} accessibilityRole="text" style={inside}>{content}</View>}
      {entries.length > 0 && <MenuIconButton small label={t("screen.actionsFor", { name: node.title })} entries={entries} />}
    </View>
    {archive.errorId === node.agent.id && <Text accessibilityRole="alert" style={{ ...type.small, color: colors.danger, paddingHorizontal: layout.padding, paddingBottom: space.sm }}>{t("archiveFailed")}</Text>}
    {!brief && !collapsed && toggle && <View style={{ flexDirection: "row", paddingHorizontal: space.xs, paddingBottom: space.xs }}>{toggle}</View>}
  </View>;
  const beside = (brief || collapsed) && toggle;
  const whole = node.live ? <LiveCard glow={glow} layout={layout} phase={phase} still={still}>{card}</LiveCard> : card;
  return beside ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>{whole}{beside}</View> : whole;
}

/** A quiet light around a card whose agent works. It answers when a signal arrives. */
function LiveCard({ glow, layout, phase, still, children }: Pick<TreeProps, "glow" | "layout" | "phase" | "still"> & { children: ReactNode }) {
  const { colors } = useKit(), peak = (layout.arrival + 1) / 2, light = withAlpha(colors.good, 0.5);
  const arrives = (rest: number, top: number) => still ? rest : phase?.interpolate({ inputRange: [0, layout.arrival, peak, 1], outputRange: [rest, rest, top, rest] }) ?? rest;
  const around = (by: number) => ({ position: "absolute", top: -by, bottom: -by, left: -by, right: -by, borderRadius: layout.borderRadius + by, backgroundColor: light }) as const;
  return <Animated.View style={{ transform: [{ scale: arrives(1, layout.arrivalFlash.scale) }] }}>
    <Animated.View pointerEvents="none" style={{ ...around(2), opacity: still ? layout.glowOpacity * 2 : glow.interpolate({ inputRange: [0, 1], outputRange: [layout.glowOpacity, layout.glowOpacity * 3] }) }} />
    {!still && <Animated.View pointerEvents="none" style={{ ...around(3), opacity: arrives(0, layout.arrivalFlash.opacity) }} />}
    {children}
  </Animated.View>;
}

function Dashes({
  flow,
  layout,
  color,
  vertical = false,
  reverse = false,
}: {
  flow: Animated.Value;
  layout: DashboardDensityLayout;
  color: string;
  vertical?: boolean;
  reverse?: boolean;
}) {
  const [length, setLength] = useState(0);
  const step = layout.dashLength + layout.dashGap;
  const count = Math.ceil(length / step) + 2;
  const offset = flow.interpolate({
    inputRange: [0, 1],
    outputRange: reverse ? [step, 0] : [0, step],
  });
  return (
    <View
      pointerEvents="none"
      onLayout={(event) =>
        setLength(
          vertical
            ? event.nativeEvent.layout.height
            : event.nativeEvent.layout.width,
        )
      }
      style={{ flex: 1, overflow: "hidden" }}
    >
      <Animated.View
        style={{
          position: "absolute",
          flexDirection: vertical ? "column" : "row",
          ...(vertical ? { top: -step } : { left: -step }),
          transform: [
            vertical ? { translateY: offset } : { translateX: offset },
          ],
        }}
      >
        {Array.from({ length: count }, (_, i) => (
          <View
            key={i}
            style={{
              width: vertical ? 2 : layout.dashLength,
              height: vertical ? layout.dashLength : 2,
              marginBottom: vertical ? layout.dashGap : 0,
              marginRight: vertical ? 0 : layout.dashGap,
              backgroundColor: color,
            }}
          />
        ))}
      </Animated.View>
    </View>
  );
}

const TREE_PAD_X = space.lg;

/** The nodes below this one that are drawn. */
const shownChildren = (node: AgentNode, shows: TreeProps["shows"]) => shows(node.agent.id) ? node.children : node.children.filter(child => child.kind !== "subagent");
const treeDepth = (node: AgentNode, shows: TreeProps["shows"]): number => {
  const children = shownChildren(node, shows);
  return children.length ? 1 + Math.max(...children.map(child => treeDepth(child, shows))) : 0;
};
function expandedTreeWidth(node: AgentNode, compact: boolean, layout: DashboardDensityLayout, shows: TreeProps["shows"]): number {
  const width = compact ? "compact" : "regular";
  return layout.rootWidth[width] + treeDepth(node, shows) * (layout.stem + layout.branch + layout.childWidth[width]);
}

function CommandPacket({
  phase,
  junction,
  center,
  layout,
}: {
  phase: Animated.AnimatedModulo<number>;
  junction: number;
  center: number;
  layout: DashboardDensityLayout;
}) {
  const { colors } = useKit(), { stem, branch, arrival, signalDotSize } = layout;
  const distance = stem + Math.abs(center - junction) + branch;
  const first = (arrival * stem) / distance;
  const second = (arrival * (stem + Math.abs(center - junction))) / distance;
  const input =
    second > first ? [0, first, second, arrival, 1] : [0, first, arrival, 1];
  const x =
    second > first
      ? [0, stem, stem, stem + branch, stem + branch]
      : [0, stem, stem + branch, stem + branch];
  const y =
    second > first
      ? [junction, junction, center, center, center]
      : [junction, junction, center, center];
  const half = Math.floor(signalDotSize / 2);
  return (
    <Animated.View
      style={{
        position: "absolute",
        left: -half,
        top: -half,
        width: signalDotSize,
        height: signalDotSize,
        borderRadius: radius.round,
        backgroundColor: colors.good,
        opacity: phase.interpolate({
          inputRange: [0, 0.02, arrival, arrival + 0.01, 1],
          outputRange: [0, 1, 1, 0, 0],
        }),
        transform: [
          {
            translateX: phase.interpolate({
              inputRange: input,
              outputRange: x,
            }),
          },
          {
            translateY: phase.interpolate({
              inputRange: input,
              outputRange: y,
            }),
          },
        ],
      }}
    />
  );
}

function Connector({
  flow,
  still,
  layout,
  junction,
  children,
  centers,
  phases,
}: {
  flow: Animated.Value;
  still: boolean;
  layout: DashboardDensityLayout;
  junction: number;
  children: AgentNode[];
  centers: Record<string, number>;
  phases: Record<string, Animated.AnimatedModulo<number>>;
}) {
  const { colors } = useKit(), { stem, branch } = layout;
  const positioned = children.filter(
    (child) => centers[child.agent.id] !== undefined,
  );
  if (!positioned.length) return null;
  const ys = positioned.map((child) => centers[child.agent.id]!);
  const min = Math.min(...ys);
  const max = Math.max(...ys);
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        bottom: 0,
        width: stem + branch,
      }}
    >
      {max > min && (
        <View
          style={{
            position: "absolute",
            left: stem,
            top: min + 8,
            height: Math.max(0, max - min - 16),
            borderLeftWidth: 1,
            borderColor: withAlpha(colors.muted, 0.45),
          }}
        />
      )}
      {positioned.map((child) => {
        const center = centers[child.agent.id]!;
        const delta = center - junction;
        const straight = Math.abs(delta) < 1 || positioned.length === 1;
        const corner = Math.min(radius.menuRow, Math.abs(delta));
        const above = delta < 0;
        return (
          <View
            key={child.agent.id}
            style={{
              position: "absolute",
              left: stem,
              top: 0,
              bottom: 0,
              width: branch,
            }}
          >
            {straight ? (
              <View
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  top: center,
                  borderTopWidth: 1,
                  borderColor: withAlpha(colors.muted, 0.45),
                  borderStyle: child.waiting ? "dashed" : "solid",
                }}
              />
            ) : (
              <View
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  top: above ? center : center - corner,
                  height: corner,
                  borderLeftWidth: 1,
                  borderColor: withAlpha(colors.muted, 0.45),
                  borderStyle: child.waiting ? "dashed" : "solid",
                  ...(above
                    ? { borderTopWidth: 1, borderTopLeftRadius: corner }
                    : { borderBottomWidth: 1, borderBottomLeftRadius: corner }),
                }}
              />
            )}
            {child.live && (
              <>
                {Math.abs(delta) > 0 && (
                  <View
                    style={{
                      position: "absolute",
                      left: 0,
                      top: Math.min(center, junction),
                      height: Math.abs(delta),
                      width: 2,
                    }}
                  >
                    <Dashes flow={flow} layout={layout} color={withAlpha(colors.good, 0.7)} vertical reverse={above} />
                  </View>
                )}
                <View
                  style={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    top: center,
                    height: 2,
                  }}
                >
                  <Dashes flow={flow} layout={layout} color={withAlpha(colors.good, 0.7)} />
                </View>
              </>
            )}
          </View>
        );
      })}
      {positioned.some((child) => child.live) && (
        <View
          style={{
            position: "absolute",
            left: 0,
            top: junction,
            width: stem,
            height: 2,
          }}
        >
          <Dashes flow={flow} layout={layout} color={withAlpha(colors.good, 0.7)} />
        </View>
      )}
      {!still && positioned
        .filter((child) => child.live)
        .map((child) => (
          <CommandPacket
            key={child.agent.id}
            phase={phases[child.agent.id]!}
            junction={junction}
            center={centers[child.agent.id]!}
            layout={layout}
          />
        ))}
    </View>
  );
}

function Tree(props: TreeProps & { root?: boolean; collapseRoot?: boolean }) {
  const { node, flow, packet, still, layout, shows } = props, { colors } = useKit();
  const subagents = useMemo(() => node.children.filter((child) => child.kind === "subagent").length, [node.children]);
  const shown = shows(node.agent.id);
  const visibleChildren = useMemo(() => shown ? node.children : node.children.filter((child) => child.kind !== "subagent"), [shown, node.children]);
  const [height, setHeight] = useState(0);
  const [heights, setHeights] = useState<Record<string, number>>({});
  useEffect(() => {
    const ids = new Set(visibleChildren.map((child) => child.agent.id));
    setHeights((previous) => {
      const entries = Object.entries(previous).filter(([id]) => ids.has(id));
      return entries.length === Object.keys(previous).length
        ? previous
        : Object.fromEntries(entries);
    });
  }, [visibleChildren]);
  const centers: Record<string, number> = {};
  let offset = 0;
  let measured = true;
  for (const child of visibleChildren) {
    const rowHeight = heights[child.agent.id];
    if (rowHeight === undefined) measured = false;
    if (measured && rowHeight !== undefined) {
      centers[child.agent.id] = offset + rowHeight / 2;
      offset += rowHeight;
    }
  }
  const childKey = JSON.stringify(
    visibleChildren.map((child) => child.agent.id),
  );
  const phases = useMemo(() => {
    const ids: string[] = JSON.parse(childKey);
    return Object.fromEntries(
      ids.map((id, index) => [
        id,
        Animated.modulo(
          Animated.add(packet, index / Math.max(1, ids.length)),
          1,
        ),
      ]),
    );
  }, [childKey, packet]);
  const rowPadY = layout.autoWidth ? 3 : layout.showChips ? 6 : 4;
  return (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      <Card {...props} subagents={subagents} />
      {visibleChildren.length > 0 && (
        <View onLayout={(event) => setHeight(event.nativeEvent.layout.height)}>
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              left: 0,
              top: "50%",
              width: layout.stem,
              height: 1,
              backgroundColor: withAlpha(colors.muted, 0.45),
            }}
          />
          <Connector
            flow={flow}
            still={still}
            layout={layout}
            junction={height / 2}
            children={visibleChildren}
            centers={centers}
            phases={phases}
          />
          {visibleChildren.map((child) => (
            <View
              key={child.agent.id}
              onLayout={(event) => {
                const rowHeight = event.nativeEvent.layout.height;
                setHeights((previous) =>
                  previous[child.agent.id] === rowHeight
                    ? previous
                    : { ...previous, [child.agent.id]: rowHeight },
                );
              }}
              style={{
                paddingLeft: layout.stem + layout.branch,
                paddingVertical: rowPadY,
              }}
            >
              <Tree
                {...props}
                root={false}
                collapseRoot={false}
                node={child}
                phase={phases[child.agent.id]}
              />
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

function AnimationAnchor({ value }: { value: Animated.Value }) {
  const opacity = useMemo(
    () =>
      value.interpolate({
        inputRange: [0, 1],
        outputRange: [0, 0],
      }),
    [value],
  );
  return (
    <Animated.View
      pointerEvents="none"
      style={{
        position: "absolute",
        width: 0,
        height: 0,
        opacity,
      }}
    />
  );
}

type AgentDashboardProps = PluginWorkspacePanelProps & { openConfiguration?(): void; openShadow?(): void };
export function AgentDashboard(props: AgentDashboardProps) {
  const query = useResearch({ workspaceId: props.workspaceId });
  if (query.data?.team) return <>
    <PendingLiveSync workspaceId={props.workspaceId} updates={currentLiveUpdates(query)} />
    <SwarmDashboard {...props} data={query.data} />
  </>;
  return <KitProvider colors={props.theme.colors} compact={props.layout.compact}><InfoTipHost><NoSwarm query={query} open={props.openConfiguration} /></InfoTipHost></KitProvider>;
}
function NoSwarm({ query, open }: { query: ReturnType<typeof useResearch>; open?(): void }) {
  const { t } = useTranslation(messages), broken = namesDefinition(query.data?.errors ?? []);
  return <Page title={t("research.ui.activity")}>
    {query.isLoading ? <Notice tone="info" text={t("loading")} /> : query.error ? <Notice tone="danger" text={String(query.error)} /> : <>
      {query.data?.errors.map(error => <Notice key={error} tone="danger" text={error} />)}
      <EmptyState title={t(broken ? "overview.brokenFile" : "overview.noSwarm")} text={t(broken ? "overview.brokenFileHint" : "overview.noSwarmHint")}
        action={open && <Button kind="primary" label={broken ? t("research.ui.openConfiguration") : t("research.setup.createConfiguration")} onPress={open} />} />
    </>}
  </Page>;
}
/** Shared dashboard data: queries, subscriptions, animations and the archive mutation. Use once per screen or panel. */
export function useDashboardData(showClosed: boolean) {
  const paseo = usePaseo();
  const client = useQueryClient();
  const archived = useMutation({
    mutationFn: (id: string) => paseo.agents.ref(id).archive(),
    onSuccess: () => void client.invalidateQueries({ queryKey: ["dashboard", "agents"] }),
  });
  const [live, setLive] = useState<Record<string, ProviderSubagent>>({});
  useProviderSubagentEvents(payload => setLive(current => applySubagentUpdate(current, payload)));
  const flow = useRef(new Animated.Value(0)).current;
  const glow = useRef(new Animated.Value(0)).current;
  const packet = useRef(new Animated.Value(0)).current;
  const still = useReducedMotion() !== false;
  useEffect(() => {
    if (still) { packet.setValue(0); return; }
    const animation = Animated.loop(
      Animated.timing(packet, {
        toValue: 1,
        duration: 1600,
        easing: Easing.linear,
        useNativeDriver: Platform.OS !== "web",
      }),
    );
    animation.start();
    return () => animation.stop();
  }, [packet, still]);
  useEffect(() => {
    if (still) { glow.setValue(0); return; }
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(glow, {
          toValue: 1,
          duration: 700,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: Platform.OS !== "web",
        }),
        Animated.timing(glow, {
          toValue: 0,
          duration: 700,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: Platform.OS !== "web",
        }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [glow, still]);
  useEffect(() => {
    if (still) { flow.setValue(0); return; }
    const animation = Animated.loop(
      Animated.timing(flow, {
        toValue: 1,
        duration: 900,
        useNativeDriver: Platform.OS !== "web",
      }),
    );
    animation.start();
    return () => animation.stop();
  }, [flow, still]);
  useEffect(() => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const coalesce = (fn: () => void) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      return () => {
        if (timer !== null) return;
        timer = setTimeout(() => {
          timers.delete(timer!);
          timer = null;
          fn();
        }, 1000);
        timers.add(timer);
      };
    };
    const invalidate = (key: string) =>
      void client.invalidateQueries(
        { queryKey: ["dashboard", key] },
        { cancelRefetch: false },
      );
    const refreshAgents = coalesce(() => invalidate("agents"));
    const refreshWorkspaces = coalesce(() => {
      invalidate("workspaces");
      invalidate("roster");
    });
    const refreshProviders = coalesce(() => invalidate("providers"));
    const off = [
      paseo.agents.subscribe(refreshAgents),
      paseo.workspaces.subscribe(refreshWorkspaces),
      paseo.projects.subscribe(refreshWorkspaces),
      paseo.providers.subscribe(refreshProviders),
    ];
    let active = true;
    const releases: Array<() => void> = [];
    void paseo.agents
      .list({ subscribe: {} })
      .then(({ subscription }) => {
        if (active)
          releases.push(() => {
            void subscription.release();
          });
        else void subscription.release();
      })
      .catch(() => {});
    void paseo.workspaces
      .list({ subscribe: {} })
      .then(({ subscription }) => {
        if (active)
          releases.push(() => {
            void subscription.release();
          });
        else void subscription.release();
      })
      .catch(() => {});
    return () => {
      active = false;
      timers.forEach(clearTimeout);
      off.forEach((f) => f());
      releases.forEach((f) => f());
    };
  }, [paseo, client]);
  const agents = useQuery({
    queryKey: ["dashboard", "agents", showClosed],
    queryFn: () =>
      paseo.agents.list(
        showClosed ? { filter: { includeArchived: true } } : {},
      ),
  });
  const workspaces = useQuery({
    queryKey: ["dashboard", "workspaces"],
    queryFn: () => paseo.workspaces.list(),
  });
  const providers = useQuery({
    queryKey: ["dashboard", "providers"],
    queryFn: () => paseo.providers.snapshot(),
  });
  const providerEntries = useMemo(() => providerCatalogEntries(providers.data), [providers.data]);
  const defaultEfforts = useMemo(() => {
    const defaults: Record<string, string> = {};
    for (const entry of providerEntries) {
      for (const model of entry.models ?? []) {
        if (model.defaultThinkingOptionId) {
          defaults[`${entry.provider}/${model.id}`] =
            model.defaultThinkingOptionId;
        }
      }
    }
    return defaults;
  }, [providerEntries]);
  const icons = useMemo(
    () => new Map(providerEntries.map((p) => [p.provider, p.iconSvg])),
    [providerEntries],
  );
  return { paseo, agents, workspaces, archived, live, flow, glow, packet, still, defaultEfforts, icons };
}

export type DashboardData = ReturnType<typeof useDashboardData>;

/** The agent trees of the given workspaces. `embedded` drops the inner vertical scroller so it can sit inside another scroll view. */
export function AgentDashboardView(props: {
  data: DashboardData;
  workspaceIds: string[];
  state: DashboardState;
  setState: (next: DashboardState) => void;
  open?: (id: string) => void;
  embedded?: boolean;
  /** Called with the dismissible session ids whenever they change. */
  reportClosed?: (ids: string[]) => void;
  /** Only trees with an agent of this activity are shown; the unfiltered forest is reported through reportForest. */
  activityFilter?: ActivityFilter;
  reportForest?: (forest: AgentForest) => void;
}) {
  const { data, workspaceIds, state, setState } = props, { colors, compact } = useKit();
  const { paseo, agents, workspaces, archived, live, flow, glow, packet, still, defaultEfforts, icons } = data;
  const { t } = useTranslation(messages);
  const unarchivedIds = useMemo(() => {
    const scope = new Set(workspaceIds);
    return (agents.data?.entries ?? [])
      .map((entry) => entry.agent)
      .filter((agent) => scope.has(agent.workspaceId ?? "") && !agent.archivedAt)
      .map((agent) => agent.id);
  }, [agents.data, workspaceIds]);
  const subagents = useQuery({
    queryKey: ["dashboard", "subagents", unarchivedIds],
    queryFn: async () => {
      const results = await Promise.allSettled(
        unarchivedIds.map(async (id) => {
          const page = await paseo.agents
            .ref(id)
            .timeline.refetch({ direction: "tail", limit: 200 });
          return subagentsFromTimeline(id, page.entries);
        }),
      );
      return results.flatMap((result) =>
        result.status === "fulfilled" ? result.value : [],
      );
    },
  });
  const fullForest = useMemo(() => {
    const parentAgents =
      agents.data?.entries.map((entry) => entry.agent) ?? [];
    const merged = mergeSubagents(subagents.data ?? [], live);
    return buildAgentForest(
      [...parentAgents, ...subagentAgents(merged, parentAgents)],
      workspaceIds,
      { ...state, defaultEfforts },
    );
  }, [
    agents.data,
    subagents.data,
    live,
    workspaceIds,
    state,
    defaultEfforts,
  ]);
  const { reportForest, activityFilter = "all" } = props;
  useEffect(() => {
    reportForest?.(fullForest);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fullForest]);
  const forest = useMemo(() => filterForest(fullForest, activityFilter), [fullForest, activityFilter]);
  const closedIds = dismissibleIds(fullForest);
  const closedKey = closedIds.join("\n");
  const { reportClosed } = props;
  useEffect(() => {
    reportClosed?.(closedIds);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closedKey]);
  const pad = compact || props.embedded ? space.lg : space.xxl;
  const [panelWidth, setPanelWidth] = useState(0);
  // Brief folds the sub-agents at first. What the user opens there does not fold them in the other levels, and the other way round.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set()), [asked, setAsked] = useState<AgentNode>();
  const layout = useMemo(() => densityLayout(state.density), [state.density]);
  const toggleKey = (id: string) => `${layout.collapseSubagents}:${id}`;
  const shows = useCallback((id: string) => layout.collapseSubagents === toggled.has(`${layout.collapseSubagents}:${id}`), [layout, toggled]);
  const widestTree = useMemo(
    () => forest.trees.reduce((max, node) => Math.max(max, expandedTreeWidth(node, compact, layout, shows)), 0),
    [forest.trees, compact, layout, shows],
  );
  const collapseRoot =
    panelWidth > 0 && widestTree > panelWidth - (pad + TREE_PAD_X) * 2;
  const treeProps = {
    layout,
    icons,
    flow,
    glow,
    packet,
    still,
    open: props.open,
    caption: (node: AgentNode) =>
      node.role ||
      (node.kind === "orchestrator"
        ? t("orchestrator")
        : node.kind === "planner"
          ? t("planner")
          : node.kind === "subagent"
            ? node.agent.subagentType
              ? `${t("subagent")} · ${node.agent.subagentType}`
              : t("subagent")
            : node.agent.provider),
    archive: { pending: archived.isPending, errorId: archived.isError ? archived.variables ?? null : null, ask: setAsked },
    dismiss: state.showClosed ? (id: string) => setState({ ...state, dismissed: state.dismissed.includes(id) ? state.dismissed : [...state.dismissed, id] }) : undefined,
    shows,
    toggleSubagents: (id: string) => setToggled(current => { const next = new Set(current), key = toggleKey(id); if (!next.delete(key)) next.add(key); return next; }),
  };
  const dismissTipOnScroll = useDismissInfoTipOnScroll();
  const content = (
    <>
          {agents.isLoading || workspaces.isLoading ? (
            <Loading />
          ) : agents.error || workspaces.error ? (
            <Notice inCard tone="danger" text={t("dashboardError")} />
          ) : !forest.trees.length && !forest.solo.length ? (
            <Text style={{ ...type.body, color: colors.muted }}>
              {t("emptyDashboard")}
            </Text>
          ) : (
            <>
              {forest.trees.length > 0 && (
                <View
                  style={{
                    paddingHorizontal: TREE_PAD_X,
                    paddingVertical: space.md,
                    gap: space.xxl,
                    alignItems: "flex-start",
                  }}
                >
                  {forest.trees.map((node) => (
                    <Tree
                      key={node.agent.id}
                      {...treeProps}
                      node={node}
                      root
                      collapseRoot={collapseRoot}
                    />
                  ))}
                </View>
              )}
              {forest.solo.length > 0 && (
                <View style={{ width: panelWidth > 0 ? Math.max(0, panelWidth - pad * 2) : undefined }}>
                  <Section title={t("soloAgents")}><View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
                    {forest.solo.map((node) => <Card key={node.agent.id} {...treeProps} node={node} />)}
                  </View></Section>
                </View>
              )}
            </>
          )}
    </>
  );
  return (
    <>
      <AnimationAnchor value={flow} />
      <AnimationAnchor value={glow} />
      <AnimationAnchor value={packet} />
      <ScrollView
        onScroll={dismissTipOnScroll}
        horizontal
        style={props.embedded ? undefined : { flex: 1 }}
        contentContainerStyle={{ flexGrow: 1 }}
        onLayout={(event) => setPanelWidth(event.nativeEvent.layout.width)}
      >
        {props.embedded ? (
          <View style={{ flexGrow: 1, flexShrink: 0, padding: pad, gap: space.lg }}>{content}</View>
        ) : (
          <ScrollView
            onScroll={dismissTipOnScroll}
            style={{ flexGrow: 1, flexShrink: 0 }}
            contentContainerStyle={{
              padding: pad,
              gap: space.xxl,
            }}
          >
            {content}
          </ScrollView>
        )}
      </ScrollView>
      <Dialog title={t("archiveTitle", { name: asked?.title ?? "" })} open={!!asked} onClose={() => setAsked(undefined)} cancel={t("review.cancel")}
        action={{ kind: "danger", label: t("archiveAgent"), onPress: () => { if (!asked) return; setAsked(undefined); archived.mutate(asked.agent.id); } }}>
        <Text style={{ ...type.body, color: colors.text }}>{t("archiveBody")}</Text>
      </Dialog>
    </>
  );
}
