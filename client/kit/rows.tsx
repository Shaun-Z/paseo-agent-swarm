import { Icon, TextInput as DialogInput } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { a11yState } from "./a11y";
import { Badge } from "./controls";
import { type MenuEntry, type MenuExtra, useMenu } from "./Menu";
import { Press } from "./Press";
import { radius, space, type Tone, type, useKit } from "./theme";

const inside = { minHeight: 48, flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm, paddingHorizontal: space.lg } as const;
// The value stands at the right. When both do not fit in one line, it goes below the label and is never cut.
const pair = { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.md } as const;

/** A row of a card that shows a value and opens a menu to change it. */
export function MenuRow({ label, value, placeholder, detail, swatch, entries, extra, disabled }: {
  label: string; value?: string; /** Stands there while there is no value. */ placeholder?: string; detail?: string; swatch?: string; entries: readonly MenuEntry[]; extra?: MenuExtra; disabled?: boolean;
}) {
  const { colors } = useKit(), { control } = useMenu(label, entries, { atEnd: true, ...extra }), shown = value || placeholder || "";
  return <Press {...control} disabled={disabled} accessibilityLabel={[label, shown, detail].filter(Boolean).join(", ")} {...a11yState({ ...control.accessibilityState, disabled: !!disabled })}
    style={({ hovered, pressed }) => [inside, { backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" }]}>
    <View style={{ flex: 1, minWidth: 0 }}>
      <View style={pair}>
        <Text style={{ ...type.body, flexGrow: 1, flexShrink: 1, color: disabled ? colors.muted : colors.text }}>{label}</Text>
        <View style={{ flexShrink: 1, flexDirection: "row", alignItems: "center", gap: space.sm }}>
          {swatch && <View style={{ width: 12, height: 12, borderRadius: radius.round, backgroundColor: swatch }} />}
          <Text style={{ ...type.body, flexShrink: 1, color: colors.muted }}>{shown}</Text>
        </View>
      </View>
      {!!detail && <Text style={{ ...type.small, color: colors.muted }}>{detail}</Text>}
    </View>
    <Icon name="ChevronsUpDown" size={16} color={colors.muted} />
  </Press>;
}

export function Field({ label, value, placeholder, disabled, lines, plain, mono, number, onChange, onSubmit }: {
  label: string; /** The content of a file. */ mono?: boolean; value: string; placeholder?: string; disabled?: boolean; lines?: number; number?: boolean; onSubmit?(): void; /** For an ID or a duration: no capital letters. */ plain?: boolean; onChange(value: string): void;
}) {
  const { colors, compact, dialog } = useKit(), [focused, setFocused] = useState(false), Input = dialog ? DialogInput : TextInput;
  return <Input accessibilityLabel={label} {...(number && { keyboardType: "number-pad" as const })} onSubmitEditing={onSubmit} multiline={!!lines} editable={!disabled} value={value} onChangeText={onChange} placeholder={placeholder} placeholderTextColor={colors.muted} autoCorrect={false} autoCapitalize={plain ? "none" : undefined}
    onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
    style={{ ...(mono ? type.mono : type.body), minWidth: 0, width: "100%", minHeight: lines ? lines * type.body.lineHeight + 2 * space.sm : compact ? 44 : 36, ...(lines && { textAlignVertical: "top" }), paddingHorizontal: space.md, paddingVertical: lines ? space.sm : space.xs, borderRadius: radius.control, borderWidth: 1,
      borderColor: focused ? colors.focus : "transparent", backgroundColor: colors.fill, color: disabled ? colors.muted : colors.text, outlineWidth: focused ? 1 : 0, outlineStyle: "solid", outlineColor: colors.focus }} />;
}

/** A row of a card with a text that can be changed in place, or only read when `locked` gives the reason. */
export function FieldRow({ label, value, placeholder, locked, plain, number, name, detail, disabled, stacked, onChange }: { /** The label stands above a field of the full width. */ stacked?: boolean; label: string; value: string; placeholder?: string; locked?: string; plain?: boolean; /** A short field for a whole number. */ number?: boolean;
  /** What a screen reader says when the label alone is not clear. */ name?: string; detail?: string; disabled?: boolean; onChange(value: string): void }) {
  // On a phone a dialog has no room for a label and a field side by side.
  const { colors, compact, dialog } = useKit(), above = !locked && !number && (stacked || !!dialog && compact);
  return <View style={[inside, { paddingVertical: locked ? space.sm : space.xs }]}>
    <View style={{ flex: 1, minWidth: 0 }}>
      <View style={above ? { gap: space.xs, paddingVertical: space.xs } : pair}>
        <View style={{ ...(!above && { flexGrow: 1 }), flexShrink: 1, ...(number && { flexBasis: 0 }) }}>
          <Text style={{ ...type.body, color: colors.text }}>{label}</Text>
          {!!detail && <Text style={{ ...type.small, color: colors.muted }}>{detail}</Text>}
        </View>
        {locked ? <Text selectable style={{ ...type.body, flexShrink: 1, color: colors.muted }}>{value}</Text>
          : <View style={number ? { width: 112 } : above ? { width: "100%" } : { width: "62%", maxWidth: 360, minWidth: 0 }}><Field label={name ?? label} number={number} disabled={disabled} value={value} onChange={onChange} placeholder={placeholder} plain={plain} /></View>}
      </View>
      {!!locked && <Text style={{ ...type.small, color: colors.muted }}>{locked}</Text>}
    </View>
  </View>;
}

/** A row that opens more rows below it in the same card. */
export function ExpandRow({ label, value, mark, name, leading, detail, warning, open, onPress, children }: { label: string; /** A word about the row, at the right. */ mark?: { label: string; tone: Tone }; value?: string; /** For a screen reader, when the label alone is not clear. */ name?: string; leading?: ReactNode; detail?: string; warning?: string; open: boolean; onPress(): void; children: ReactNode }) {
  const { colors } = useKit();
  return <View>
    <Press accessibilityLabel={[name ?? label, value, mark?.label, detail, warning].filter(Boolean).join(", ")} {...a11yState({ expanded: open })} onPress={onPress}
      style={({ hovered, pressed }) => [inside, { ...(leading ? { gap: space.md } : {}), backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" }]}>
      {leading}
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={pair}>
          <Text style={{ ...(leading ? type.strong : type.body), flexGrow: 1, flexShrink: 1, color: colors.text }}>{label}</Text>
          {!!value && <Text style={{ ...type.body, flexShrink: 1, color: colors.muted }}>{value}</Text>}
          {mark && <Badge dot={false} {...mark} />}
        </View>
        {!!detail && <Text style={{ ...type.small, color: colors.muted }}>{detail}</Text>}
        {!!warning && <Text style={{ ...type.small, color: colors.warning }}>{warning}</Text>}
      </View>
      <Icon name={open ? "ChevronDown" : "ChevronRight"} size={16} color={colors.muted} />
    </Press>
    {open && children}
  </View>;
}

/** One of several things that can be chosen together. The mark is a square; a single choice has a round one. */
export function CheckRow({ label, name, detail, warning, checked, disabled, beside, children, onPress }: { label: string; /** For a screen reader, when the label alone is not clear. */ name?: string; detail?: string; warning?: string; checked: boolean; disabled?: boolean;
  /** A control of its own at the right. */ beside?: ReactNode; /** Below the row, for example what belongs to a checked entry. */ children?: ReactNode; onPress(): void }) {
  const { colors } = useKit();
  return <View>
    <View style={{ flexDirection: "row", alignItems: "center", ...(beside && { paddingRight: space.sm }) }}>
      <Press accessibilityRole="checkbox" accessibilityLabel={name ?? label} accessibilityHint={warning ?? detail} {...a11yState({ checked, disabled: !!disabled })} disabled={disabled} onPress={onPress}
        style={({ hovered, pressed }) => [inside, { flex: 1, minWidth: 0, gap: space.md, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" }]}>
        <View style={{ width: 20, height: 20, flexShrink: 0, alignItems: "center", justifyContent: "center", borderRadius: space.xs, borderWidth: checked ? 0 : 1, borderColor: colors.muted, backgroundColor: checked ? colors.primary.ground : "transparent" }}>
          {checked && <Icon name="Check" size={14} color={colors.primary.text} />}
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ ...type.body, color: disabled ? colors.muted : colors.text }}>{label}</Text>
          {!!detail && <Text style={{ ...type.small, color: colors.muted }}>{detail}</Text>}
          {!!warning && <Text style={{ ...type.small, color: colors.warning }}>{warning}</Text>}
        </View>
      </Press>
      {beside}
    </View>
    {children}
  </View>;
}

/** One of several choices. The mark, not only the color, says which one is taken. */
export function ChoiceRow({ label, hint, checked, disabled, onPress }: { label: string; hint?: string; checked: boolean; disabled?: boolean; onPress(): void }) {
  const { colors } = useKit();
  return <Press accessibilityRole="radio" accessibilityLabel={label} accessibilityHint={hint} {...a11yState({ checked, disabled: !!disabled })} disabled={disabled} onPress={onPress}
    style={({ hovered, pressed }) => [inside, { gap: space.md, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" }]}>
    <View style={{ width: 20, height: 20, flexShrink: 0, alignItems: "center", justifyContent: "center", borderRadius: radius.round, borderWidth: checked ? 0 : 1, borderColor: colors.muted, backgroundColor: checked ? colors.primary.ground : "transparent" }}>
      {checked && <Icon name="Check" size={14} color={colors.primary.text} />}
    </View>
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text style={{ ...type.body, color: disabled ? colors.muted : colors.text }}>{label}</Text>
      {!!hint && <Text style={{ ...type.small, color: colors.muted }}>{hint}</Text>}
    </View>
  </Press>;
}

/** A fact: its name at the left, its value at the right. A long value goes below the name. */
export function FactRow({ label, value, detail, dense }: { label: string; value: string; detail?: string; /** Inside a step or another block that has its own padding. */ dense?: boolean }) {
  const { colors } = useKit();
  return <View style={dense ? { gap: space.line } : [inside, { flexDirection: "column", alignItems: "stretch", justifyContent: "center", gap: space.line }]}>
    <View style={pair}>
      <Text style={{ ...type.body, flexGrow: 1, flexShrink: 1, color: colors.muted }}>{label}</Text>
      <Text selectable style={{ ...type.body, flexShrink: 1, color: colors.text }}>{value}</Text>
    </View>
    {!!detail && <Text style={{ ...type.small, color: colors.muted }}>{detail}</Text>}
  </View>;
}

/** Free content of a card with rows, with the padding of a row. */
export function CardText({ children }: { children: ReactNode }) {
  return <View style={{ gap: space.sm, paddingVertical: space.md, paddingHorizontal: space.lg }}>{children}</View>;
}
