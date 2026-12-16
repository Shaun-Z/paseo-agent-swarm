import { Icon } from "@getpaseo/plugin/client/ui";
import { useContext, useEffect, useId, useRef } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { InfoTipContext } from "../InfoTipHost";
import { withAlpha } from "../../shared/color";
import { a11yState } from "./a11y";
import { type MenuEntry, useMenu } from "./Menu";
import { Press, type PressProps } from "./Press";
import { radius, space, type Tone, type, useKit } from "./theme";

type Control = Pick<PressProps, "ref"> & { onPress(): void };
type ButtonProps = {
  label: string; kind?: "primary" | "secondary" | "plain" | "danger"; /** The danger color for the words only. The filled `danger` is for the dialog that confirms. */ warns?: boolean; /** The words may take two lines. Otherwise they are shortened. */ wrap?: boolean; icon?: string; trailingIcon?: string; busy?: boolean; disabled?: boolean;
  /** What a screen reader says when the label alone is not clear, for example in a list. */
  accessibilityLabel?: string;
} & Control;

/** At most one `primary` per view or dialog. */
export function Button({ label, kind = "secondary", icon, trailingIcon, busy, disabled, warns, wrap, accessibilityLabel, ...control }: ButtonProps) {
  const { colors, compact } = useKit(), off = !!disabled || !!busy;
  const filled = !off && (kind === "primary" ? colors.primary : kind === "danger" ? colors.destructive : undefined);
  const ink = off ? colors.muted : filled ? filled.text : warns ? colors.danger : colors.text;
  return <Press {...control} accessibilityLabel={accessibilityLabel ?? label} {...a11yState({ ...(control as { accessibilityState?: object }).accessibilityState, disabled: off, ...(busy !== undefined && { busy }) })} disabled={off}
    style={({ hovered, pressed }) => ({
      minHeight: compact ? 44 : 36, flexShrink: 1, maxWidth: "100%", flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm, paddingHorizontal: kind === "plain" ? space.sm : space.lg, borderRadius: radius.control, ...(wrap && { paddingVertical: space.sm }),
      backgroundColor: filled ? filled.ground : pressed ? colors.fillPress : hovered ? colors.fillHover : kind === "plain" ? "transparent" : colors.fill,
      opacity: filled && (pressed || hovered) ? 0.88 : 1,
    })}>
    {busy ? <ActivityIndicator size="small" color={ink} /> : icon ? <View style={{ flexShrink: 0 }}><Icon name={icon} size={16} color={ink} /></View> : null}
    <Text numberOfLines={wrap ? 2 : 1} style={{ ...type.strong, flexShrink: 1, color: ink }}>{label}</Text>
    {trailingIcon && <View style={{ flexShrink: 0 }}><Icon name={trailingIcon} size={16} color={ink} /></View>}
  </Press>;
}

export function MenuButton({ label, entries, menuLabel, ...button }: Omit<ButtonProps, "onPress" | "ref" | "trailingIcon"> & { entries: readonly MenuEntry[]; menuLabel?: string }) {
  const { control } = useMenu(menuLabel ?? label, entries);
  return <Button label={label} {...button} {...control} trailingIcon="ChevronDown" />;
}

/** Shows the name of a control that has no word of its own, while the pointer or the keyboard is on it. */
export function useNameTip(label: string, ref: React.RefObject<View | null>) {
  const { colors } = useKit(), host = useContext(InfoTipContext), id = useId(), hovered = useRef(false), focused = useRef(false), closeTip = host?.close;
  useEffect(() => () => closeTip?.(id), [closeTip, id]);
  const tip = () => {
    if (!hovered.current && !focused.current) closeTip?.(id);
    else if (ref.current) host?.open({ id, text: label, colors: colors.raw, anchor: ref.current, tapped: false, controlAlign: "end" });
  };
  return { close: () => closeTip?.(id), onHover: (inside: boolean) => { hovered.current = inside; tip(); }, onFocusVisible: (inside: boolean) => { focused.current = inside; tip(); } };
}

type IconButtonProps = { label: string; icon: string; disabled?: boolean; /** In a place with many of them. On a phone it has the usual size. */ small?: boolean } & Control;
/** A button without a word. Its name is shown as a tip. */
export function IconButton({ label, icon, disabled, small, ref: given, ...control }: Omit<IconButtonProps, "ref"> & { ref?: React.RefObject<View | null> }) {
  const { colors, compact } = useKit(), own = useRef<View>(null), ref = given ?? own, tip = useNameTip(label, ref), size = compact ? 44 : small ? 24 : 36;
  return <Press {...control} ref={ref} accessibilityLabel={label} disabled={disabled} {...a11yState({ ...(control as { accessibilityState?: object }).accessibilityState, disabled: !!disabled })}
    onPress={() => { tip.close(); control.onPress(); }} onHover={tip.onHover} onFocusVisible={tip.onFocusVisible}
    style={({ hovered: over, pressed }) => ({ width: size, height: size, alignItems: "center", justifyContent: "center", borderRadius: radius.control, backgroundColor: pressed ? colors.fillPress : over ? colors.fill : "transparent" })}>
    <Icon name={icon} size={small ? 16 : 18} color={disabled ? colors.muted : colors.text} />
  </Press>;
}
export function MenuIconButton({ label, icon = "Ellipsis", small, entries }: { label: string; icon?: string; small?: boolean; entries: readonly MenuEntry[] }) {
  return <IconButton label={label} icon={icon} small={small} {...useMenu(label, entries).control} />;
}

export function Badge({ label, tone = "neutral", dot = true }: { label: string; tone?: Tone; /** A state has a dot. A word that only sorts things has none. */ dot?: boolean }) {
  const { ground, text } = useKit().colors.soft(tone);
  return <View style={{ flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: space.xs, paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.round, backgroundColor: ground }}>
    {dot && <View style={{ width: 6, height: 6, borderRadius: radius.round, backgroundColor: text }} />}
    <Text style={{ ...type.smallStrong, color: text }}>{label}</Text>
  </View>;
}

/** Two to five views of one surface. */
export function Segmented<Value extends string>({ label, value, options, onChange }: { label: string; /** None while something else than these views is shown. */ value: Value | undefined; options: readonly { value: Value; label: string; /** Something waits in this view. It is said in words and shown as a dot. */ waiting?: string }[]; onChange(value: Value): void }) {
  const { colors, compact } = useKit();
  return <View accessibilityRole="tablist" accessibilityLabel={label} style={{ flexDirection: "row", alignSelf: compact ? "stretch" : "flex-start", maxWidth: "100%", padding: 2, borderRadius: radius.control, backgroundColor: colors.fill }}>
    {options.map(option => {
      const selected = option.value === value;
      return <Press key={option.value} accessibilityRole="tab" accessibilityLabel={option.waiting ? `${option.label}, ${option.waiting}` : option.label} {...a11yState({ selected })} onPress={() => onChange(option.value)}
        style={({ hovered, pressed }) => ({ minHeight: compact ? 40 : 32, flexGrow: compact ? 1 : 0, flexShrink: 1, flexDirection: "row", gap: space.xs, alignItems: "center", justifyContent: "center", paddingHorizontal: compact ? space.sm : space.lg, borderRadius: radius.menuRow,
          backgroundColor: selected ? (colors.dark ? colors.fillPress : colors.card) : pressed ? colors.fill : hovered ? withAlpha(colors.text, 0.04) : "transparent" })}>
        <Text numberOfLines={1} style={{ ...type.strong, fontWeight: selected ? "600" : "400", color: selected ? colors.text : colors.muted }}>{option.label}</Text>
        {option.waiting && <View style={{ width: 8, height: 8, flexShrink: 0, borderRadius: radius.round, backgroundColor: colors.accent }} />}
      </Press>;
    })}
  </View>;
}

/** On and off differ by the place of the knob too, not only by colour. */
export function Knob({ value, disabled }: { value: boolean; disabled?: boolean }) {
  const { colors } = useKit();
  return <View style={{ width: 40, height: 24, flexShrink: 0, borderRadius: radius.round, padding: 2, alignItems: value ? "flex-end" : "flex-start", backgroundColor: value ? colors.primary.ground : withAlpha(colors.text, 0.3), opacity: disabled ? 0.5 : 1 }}>
    <View style={{ width: 20, height: 20, borderRadius: radius.round, backgroundColor: value ? colors.primary.text : colors.raw.surface0 }} />
  </View>;
}
/** A switch with its word, for a row of controls. In a list use `SwitchRow`. */
export function Toggle({ label, value, onValueChange }: { label: string; value: boolean; onValueChange(value: boolean): void }) {
  const { colors, compact } = useKit();
  return <Press accessibilityRole="switch" accessibilityLabel={label} {...a11yState({ checked: value })} onPress={() => onValueChange(!value)}
    style={({ hovered, pressed }) => ({ minHeight: compact ? 44 : 36, flexShrink: 1, maxWidth: "100%", flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, borderRadius: radius.control, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" })}>
    <Text style={{ ...type.body, flexShrink: 1, color: colors.text }}>{label}</Text>
    <Knob value={value} />
  </Press>;
}
