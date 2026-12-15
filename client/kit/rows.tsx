import { Icon } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { a11yState } from "./a11y";
import { type MenuEntry, type MenuExtra, useMenu } from "./Menu";
import { Press } from "./Press";
import { radius, space, type, useKit } from "./theme";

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

export function Field({ label, value, placeholder, disabled, lines, plain, onChange }: {
  label: string; value: string; placeholder?: string; disabled?: boolean; lines?: number; /** For an ID or a duration: no capital letters. */ plain?: boolean; onChange(value: string): void;
}) {
  const { colors, compact } = useKit(), [focused, setFocused] = useState(false);
  return <TextInput accessibilityLabel={label} multiline={!!lines} editable={!disabled} value={value} onChangeText={onChange} placeholder={placeholder} placeholderTextColor={colors.muted} autoCorrect={false} autoCapitalize={plain ? "none" : undefined}
    onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
    style={{ ...type.body, minWidth: 0, width: "100%", minHeight: lines ? lines * type.body.lineHeight + 2 * space.sm : compact ? 44 : 36, ...(lines && { textAlignVertical: "top" }), paddingHorizontal: space.md, paddingVertical: lines ? space.sm : space.xs, borderRadius: radius.control, borderWidth: 1,
      borderColor: focused ? colors.focus : "transparent", backgroundColor: colors.fill, color: disabled ? colors.muted : colors.text, outlineWidth: focused ? 1 : 0, outlineStyle: "solid", outlineColor: colors.focus }} />;
}

/** A row of a card with a text that can be changed in place, or only read when `locked` gives the reason. */
export function FieldRow({ label, value, placeholder, locked, plain, onChange }: { label: string; value: string; placeholder?: string; locked?: string; plain?: boolean; onChange(value: string): void }) {
  const { colors } = useKit();
  return <View style={[inside, { paddingVertical: locked ? space.sm : space.xs }]}>
    <View style={{ flex: 1, minWidth: 0 }}>
      <View style={pair}>
        <Text style={{ ...type.body, flexGrow: 1, flexShrink: 1, color: colors.text }}>{label}</Text>
        {locked ? <Text selectable style={{ ...type.body, flexShrink: 1, color: colors.muted }}>{value}</Text>
          : <View style={{ width: "62%", maxWidth: 360, minWidth: 0 }}><Field label={label} value={value} onChange={onChange} placeholder={placeholder} plain={plain} /></View>}
      </View>
      {!!locked && <Text style={{ ...type.small, color: colors.muted }}>{locked}</Text>}
    </View>
  </View>;
}

/** A row that opens more rows below it in the same card. */
export function ExpandRow({ label, value, open, onPress, children }: { label: string; value?: string; open: boolean; onPress(): void; children: ReactNode }) {
  const { colors } = useKit();
  return <View>
    <Press accessibilityLabel={value ? `${label}, ${value}` : label} {...a11yState({ expanded: open })} onPress={onPress}
      style={({ hovered, pressed }) => [inside, { backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" }]}>
      <View style={[pair, { flex: 1, minWidth: 0 }]}>
        <Text style={{ ...type.body, flexGrow: 1, color: colors.text }}>{label}</Text>
        {!!value && <Text style={{ ...type.body, color: colors.muted }}>{value}</Text>}
      </View>
      <Icon name={open ? "ChevronDown" : "ChevronRight"} size={16} color={colors.muted} />
    </Press>
    {open && children}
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

/** Free content of a card with rows, with the padding of a row. */
export function CardText({ children }: { children: ReactNode }) {
  return <View style={{ gap: space.sm, paddingVertical: space.md, paddingHorizontal: space.lg }}>{children}</View>;
}
