import { Icon } from "@getpaseo/plugin/client/ui";
import { Children, isValidElement, type ReactNode, type Ref, useMemo, useState } from "react";
import { ScrollView, type ScrollViewProps, Text, View } from "react-native";
import { withAlpha } from "../../shared/color";
import { InfoTip } from "../InfoTip";
import { useDismissInfoTipOnScroll } from "../InfoTipHost";
import { a11yState } from "./a11y";
import { Knob } from "./controls";
import { Press } from "./Press";
import { hairline, KitValue, radius, space, type, useKit } from "./theme";

export function Page({ title, subtitle, action, children, ...scroll }: { title: string; subtitle?: string; action?: ReactNode; children: ReactNode } & Pick<ScrollViewProps, "testID">) {
  const { colors, compact } = useKit(), closeLayers = useDismissInfoTipOnScroll();
  return <ScrollView {...scroll} onScroll={closeLayers} scrollEventThrottle={100} style={{ flex: 1, backgroundColor: colors.page }} contentContainerStyle={{ padding: compact ? space.lg : space.xl, gap: space.xl }}>
    {/* As high as a button, so that the title stands in one place with and without an action. */}
    <View style={{ minHeight: compact ? 44 : 36, flexDirection: "row", flexWrap: "wrap", alignItems: "center", alignContent: "center", gap: space.md }}>
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 180, gap: space.xs }}>
        <Text accessibilityRole="header" style={{ ...type.page, color: colors.text }}>{title}</Text>
        {!!subtitle && <Text style={{ ...type.body, color: colors.muted }}>{subtitle}</Text>}
      </View>
      {action}
    </View>
    {children}
  </ScrollView>;
}

export function Section({ title, count, tip, action, part, children }: { title: string; /** A part of the section above it. Below an open entry it stands one level lower. */ part?: boolean; count?: number; /** What the section is for, beside the title. */ tip?: string; action?: ReactNode; children: ReactNode }) {
  const { colors, inside } = useKit(), group = inside && !part;
  const head = <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.xs, ...(inside && { paddingLeft: space.lg, paddingRight: space.sm }) }}>
    <Text accessibilityRole="header" style={{ ...(group ? type.strong : type.smallStrong), flexShrink: 1, color: group ? colors.text : colors.muted }}>{title}</Text>
    {count !== undefined && <Text style={{ ...type.small, color: colors.muted }}>{count}</Text>}
    {!!tip && <View style={{ marginVertical: -space.xs }}><InfoTip label={title} text={tip} colors={colors.raw} /></View>}
    {/* A button is taller than the title. Without the margin the titles of two sections side by side do not line up. */}
    {action && <View style={{ marginLeft: "auto", marginVertical: -space.sm }}>{action}</View>}
  </View>;
  if (!inside) return <View style={{ gap: space.sm }}>{head}{children}</View>;
  return <View style={{ minWidth: 0, paddingBottom: space.sm }}><Line kind={part ? "row" : "group"} /><View style={{ paddingTop: space.lg, paddingBottom: space.xs }}>{head}</View><Inside where="section">{children}</Inside></View>;
}

/** One subject. Never draw a card in a card: below an open entry (`OpenEntry`) the same parts stand without a frame. `rows` draws a line between the children, `flush` leaves the padding to them. */
export function Card({ children, rows, open, flush, grow, more }: { children: ReactNode; rows?: boolean; /** The row that is an `OpenEntry`, counted from 0. */ open?: number; flush?: boolean; grow?: boolean; /** It follows another card of the same section. Below an open entry a line sets it apart. */ more?: boolean }) {
  const { colors, inside } = useKit(), list = Children.toArray(children);
  const content = rows ? list.map((child, index) => <View key={isValidElement(child) ? child.key : index}>{index > 0 && <Line kind={index - 1 === open ? "entry" : "row"} />}{child}</View>) : children;
  const padding = !rows && !flush && { padding: space.lg, gap: space.sm };
  // The title above it has the space already.
  if (inside) return <View style={{ minWidth: 0, ...(inside === "entry" && { paddingBottom: space.sm }) }}>{more && <View style={{ paddingVertical: space.sm }}><Line kind="group" /></View>}<View style={{ ...padding, ...(padding && inside === "section" && { paddingTop: space.xs }) }}>{content}</View></View>;
  return <View style={{ minWidth: 0, flexGrow: grow ? 1 : 0, borderRadius: radius.card, borderWidth: hairline, borderColor: withAlpha(colors.text, 0.1), backgroundColor: colors.card, overflow: "hidden", ...padding }}>{content}</View>;
}

/** Between rows; between the groups of an open entry; and, over the full width, where the open part starts and ends. */
function Line({ kind }: { kind: "row" | "group" | "entry" }) {
  const { colors, inside } = useKit();
  return <View style={{ height: hairline, ...(kind !== "entry" && { marginLeft: space.lg, ...(inside && { marginRight: space.lg }) }), backgroundColor: withAlpha(colors.text, kind === "entry" ? 0.18 : kind === "group" ? 0.14 : inside ? 0.07 : 0.1) }} />;
}

/** A row of a `Card` that is open in place. Its name stays where the closed row has it, and all that belongs to it follows on a ground of its own. */
export function OpenEntry({ head, headRef, children }: { head: ReactNode; headRef?: Ref<View>; children: ReactNode }) {
  const { colors } = useKit();
  return <View>
    {/* As high as a closed row with a name and one more line. */}
    <View ref={headRef} style={{ minHeight: 62, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.sm }}>{head}</View>
    <Line kind="entry" />
    <View style={{ backgroundColor: colors.sunken }}><Inside where="entry">{children}</Inside></View>
  </View>;
}
function Inside({ where, children }: { where: "entry" | "section"; children: ReactNode }) {
  const outer = useKit(), kit = useMemo(() => ({ ...outer, inside: where }), [outer, where]);
  return <KitValue value={kit}>{children}</KitValue>;
}

/** Buttons below the card of a section. */
export function SectionActions({ children }: { children: ReactNode }) {
  const { inside } = useKit();
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, ...(inside && { paddingHorizontal: space.lg, paddingVertical: space.sm }) }}>{children}</View>;
}

/** The trailing part is its own control and lies beside the pressable text, not inside it. */
export function Row({ title, detail, leading, trailing, onPress, disabled, selectable }: { title: string; detail?: string; leading?: ReactNode; trailing?: ReactNode; onPress?(): void; disabled?: boolean; selectable?: boolean }) {
  const { colors } = useKit();
  const inside = { flex: 1, minWidth: 0, minHeight: 48, flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.sm, paddingHorizontal: space.lg } as const;
  const content = <>
    {leading}
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text style={{ ...type.body, color: disabled ? colors.muted : colors.text }}>{title}</Text>
      {!!detail && <Text selectable={selectable} style={{ ...type.small, color: colors.muted }}>{detail}</Text>}
    </View>
  </>;
  return <View style={{ flexDirection: "row", alignItems: "center" }}>
    {onPress ? <Press accessibilityLabel={detail ? `${title}, ${detail}` : title} {...a11yState({ disabled: !!disabled })} disabled={disabled} onPress={onPress} style={({ hovered, pressed }) => [inside, { backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" }]}>{content}</Press>
      : <View style={inside}>{content}</View>}
    {trailing && <View style={{ flexShrink: 0, maxWidth: "60%", paddingRight: space.lg, paddingVertical: space.sm }}>{trailing}</View>}
  </View>;
}

/** A row that opens in place. The closed row says how much is inside. */
export function Disclosure({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  const { colors } = useKit(), [open, setOpen] = useState(false);
  return <View>
    <Press accessibilityLabel={count === undefined ? title : `${title}, ${count}`} {...a11yState({ expanded: open })} onPress={() => setOpen(value => !value)}
      style={({ hovered, pressed }) => ({ minHeight: 48, flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm, paddingHorizontal: space.lg, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" })}>
      <Text style={{ ...type.body, flex: 1, minWidth: 0, color: colors.text }}>{title}</Text>
      {count !== undefined && <Text style={{ ...type.body, color: colors.muted }}>{count}</Text>}
      <Icon name={open ? "ChevronDown" : "ChevronRight"} size={16} color={colors.muted} />
    </Press>
    {open && <View style={{ gap: space.xs, paddingHorizontal: space.lg, paddingTop: space.xs, paddingBottom: space.md }}>{children}</View>}
  </View>;
}

/** The whole row is the switch. `beside` is a control of its own between the words and the knob. */
export function SwitchRow({ label, hint, value, onValueChange, disabled, beside, warning }: { beside?: ReactNode; /** Below the hint, for as long as it matters. */ warning?: string; label: string; hint?: string; value: boolean; onValueChange(value: boolean): void; disabled?: boolean }) {
  const { colors } = useKit(), change = () => onValueChange(!value);
  const press = <Press accessibilityRole="switch" accessibilityLabel={label} accessibilityHint={hint} {...a11yState({ checked: value, disabled: !!disabled })} disabled={disabled} onPress={change}
    style={({ hovered, pressed }) => ({ ...(beside && { flex: 1, minWidth: 0 }), minHeight: 48, flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.sm, paddingHorizontal: space.lg, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" })}>
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text style={{ ...type.body, color: disabled ? colors.muted : colors.text }}>{label}</Text>
      {!!hint && <Text style={{ ...type.small, color: colors.muted }}>{hint}</Text>}
      {!!warning && <Text style={{ ...type.small, color: colors.warning }}>{warning}</Text>}
    </View>
    {!beside && <Knob value={value} disabled={disabled} />}
  </Press>;
  // The knob can be pressed too, but for the keyboard and a screen reader the words are the switch.
  return beside ? <View style={{ flexDirection: "row", alignItems: "center" }}>
    {press}<View style={{ marginHorizontal: space.xs }}>{beside}</View>
    <Press accessible={false} aria-hidden tabIndex={-1} disabled={disabled} onPress={change} style={() => ({ minHeight: 48, justifyContent: "center", paddingHorizontal: space.lg })}><Knob value={value} disabled={disabled} /></Press>
  </View> : press;
}

const noticeIcon = { info: "Info", warning: "TriangleAlert", danger: "CircleAlert" } as const;
/** Always on the page itself, never only in a tip or a menu. */
export function Notice({ tone, title, text, detail, action, inCard, standing }: {
  tone: "info" | "warning" | "danger"; title?: string; text: string; detail?: string; action?: ReactNode;
  /** Inside a card or a dialog it has no frame of its own. */
  inCard?: boolean;
  /** It is a remark about what is there, and nothing that just happened. A screen reader does not interrupt for it. */
  standing?: boolean;
}) {
  const { colors } = useKit(), ink = tone === "info" ? colors.muted : colors[tone];
  const body = <View accessibilityRole={tone === "info" || standing ? undefined : "alert"} style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
    <View style={{ paddingTop: 2 }}><Icon name={noticeIcon[tone]} size={16} color={ink} /></View>
    <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
      {!!title && <Text style={{ ...type.strong, color: tone === "info" ? colors.text : ink }}>{title}</Text>}
      <Text selectable style={{ ...type.body, color: title || tone === "info" ? colors.text : ink }}>{text}</Text>
      {!!detail && <Text selectable style={{ ...type.small, color: colors.muted }}>{detail}</Text>}
      {action && <View style={{ flexDirection: "row", paddingTop: space.xs }}>{action}</View>}
    </View>
  </View>;
  return inCard ? body : <Card>{body}</Card>;
}

export function EmptyState({ title, text, action }: { title: string; text: string; action?: ReactNode }) {
  const { colors } = useKit();
  return <Card><View style={{ alignItems: "center", gap: space.sm, paddingVertical: space.xxl }}>
    <Text style={{ ...type.card, color: colors.text, textAlign: "center" }}>{title}</Text>
    <Text style={{ ...type.body, maxWidth: 440, color: colors.muted, textAlign: "center" }}>{text}</Text>
    {action && <View style={{ paddingTop: space.sm }}>{action}</View>}
  </View></Card>;
}
