import { Icon } from "@getpaseo/plugin/client/ui";
import { Children, type ReactNode, useState } from "react";
import { ScrollView, type ScrollViewProps, Text, View } from "react-native";
import { withAlpha } from "../../shared/color";
import { InfoTip } from "../InfoTip";
import { useDismissInfoTipOnScroll } from "../InfoTipHost";
import { a11yState } from "./a11y";
import { Knob } from "./controls";
import { Press } from "./Press";
import { hairline, radius, space, type, useKit } from "./theme";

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

export function Section({ title, count, tip, action, children }: { title: string; count?: number; /** What the section is for, beside the title. */ tip?: string; action?: ReactNode; children: ReactNode }) {
  const { colors } = useKit();
  return <View style={{ gap: space.sm }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.xs }}>
      <Text accessibilityRole="header" style={{ ...type.smallStrong, flexShrink: 1, color: colors.muted }}>{title}</Text>
      {count !== undefined && <Text style={{ ...type.small, color: colors.muted }}>{count}</Text>}
      {!!tip && <View style={{ marginVertical: -space.xs }}><InfoTip label={title} text={tip} colors={colors.raw} /></View>}
      {/* A button is taller than the title. Without the margin the titles of two sections side by side do not line up. */}
      {action && <View style={{ marginLeft: "auto", marginVertical: -space.sm }}>{action}</View>}
    </View>
    {children}
  </View>;
}

/** One subject. Never put a card into a card; use rows and `Disclosure`. `rows` draws a line between the children, `flush` leaves the padding to them. */
export function Card({ children, rows, flush, grow }: { children: ReactNode; rows?: boolean; flush?: boolean; grow?: boolean }) {
  const { colors } = useKit(), list = Children.toArray(children);
  return <View style={{ minWidth: 0, flexGrow: grow ? 1 : 0, borderRadius: radius.card, borderWidth: hairline, borderColor: withAlpha(colors.text, 0.1), backgroundColor: colors.card, overflow: "hidden", ...(!rows && !flush && { padding: space.lg, gap: space.sm }) }}>
    {rows ? list.map((child, index) => <View key={index}>{index > 0 && <Line />}{child}</View>) : children}
  </View>;
}
const Line = () => <View style={{ height: hairline, marginLeft: space.lg, backgroundColor: withAlpha(useKit().colors.text, 0.1) }} />;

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
